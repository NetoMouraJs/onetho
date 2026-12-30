use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::mcp_agents::{adapter, McpSource};
use crate::mcp_model::{
    capability, is_alethe_managed, EnvEntry, EnvMap, McpAgent, McpAgentSnapshot, McpCapability,
    McpScope, McpServer, McpServerRecord, McpSourceKind, McpSourceState, McpTimeouts, McpTransport,
    ALL_MCP_AGENTS,
};
use crate::provider_common::file_modified_ms;

type CacheKey = (McpAgent, McpSourceKind, PathBuf, Option<String>);

struct CacheEntry {
    mtime_ms: u64,
    len: u64,
    servers: Vec<McpServer>,
}

static SCAN_CACHE: OnceLock<Mutex<HashMap<CacheKey, CacheEntry>>> = OnceLock::new();
// Serialize writes, including the bridge ownership check, across the MCP manager.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

fn cache() -> &'static Mutex<HashMap<CacheKey, CacheEntry>> {
    SCAN_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_key(agent: McpAgent, source: &McpSource) -> CacheKey {
    (
        agent,
        source.kind,
        source.path.clone(),
        source.project_key.clone(),
    )
}

fn invalidate(agent: McpAgent, source: &McpSource) {
    if let Ok(mut guard) = cache().lock() {
        guard.remove(&cache_key(agent, source));
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigPath {
    pub agent: McpAgent,
    pub scope: McpScope,
    pub kind: McpSourceKind,
    pub path: String,
    pub exists: bool,
}

fn requested_agents(agents: Option<Vec<String>>) -> Vec<McpAgent> {
    match agents {
        Some(list) => {
            let picked: Vec<McpAgent> =
                list.iter().filter_map(|raw| McpAgent::parse(raw)).collect();
            if picked.is_empty() {
                ALL_MCP_AGENTS.to_vec()
            } else {
                picked
            }
        }
        None => ALL_MCP_AGENTS.to_vec(),
    }
}

fn repo_path(repo: Option<String>) -> Option<PathBuf> {
    let raw = repo?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

fn is_writable(path: &Path) -> bool {
    match fs::metadata(path) {
        Ok(metadata) => !metadata.permissions().readonly(),
        Err(_) => path.parent().map(|parent| parent.is_dir()).unwrap_or(false),
    }
}

fn same_dir(left: &Path, right: &Path) -> bool {
    let normal = |path: &Path| {
        path.to_string_lossy()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_ascii_lowercase()
    };
    normal(left) == normal(right)
}

// The home dir and the repo root exist for every agent, so they prove nothing about an install.
fn source_is_present(path: &Path, shared_roots: &[PathBuf]) -> bool {
    if path.is_file() {
        return true;
    }
    path.parent().is_some_and(|parent| {
        parent.is_dir() && !shared_roots.iter().any(|root| same_dir(root, parent))
    })
}

fn agent_is_present(agent: McpAgent, scope: McpScope, repo: Option<&Path>) -> bool {
    let mut shared_roots: Vec<PathBuf> = crate::mcp_agents::mcp_home(&[]).into_iter().collect();
    if let Some(root) = repo {
        shared_roots.push(root.to_path_buf());
    }
    let mut sources = adapter(agent).config_sources(scope, repo);
    if scope == McpScope::Project {
        sources.extend(adapter(agent).config_sources(McpScope::Global, None));
    }
    sources
        .iter()
        .any(|source| source_is_present(&source.path, &shared_roots))
}

/// Antigravity records plugin-contributed configuration in an import manifest but does
/// not name the servers it added, so a contributed server is matched by name prefix.
fn antigravity_imports() -> Vec<String> {
    let Some(path) = adapter(McpAgent::Antigravity)
        .config_sources(McpScope::Global, None)
        .first()
        .and_then(|source| {
            source
                .path
                .parent()
                .map(|dir| dir.join("import_manifest.json"))
        })
    else {
        return Vec::new();
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    value
        .get("imports")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("name").and_then(Value::as_str))
                .filter(|name| !name.trim().is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn import_owner(imports: &[String], server_name: &str) -> Option<String> {
    let needle = server_name.to_ascii_lowercase();
    imports
        .iter()
        .find(|import| needle.starts_with(&import.to_ascii_lowercase()))
        .cloned()
}

fn read_servers(
    agent: McpAgent,
    source: &McpSource,
    mtime_ms: u64,
    len: u64,
) -> Result<Vec<McpServer>, String> {
    let key = cache_key(agent, source);
    if let Ok(guard) = cache().lock() {
        if let Some(entry) = guard.get(&key) {
            if entry.mtime_ms == mtime_ms && entry.len == len {
                return Ok(entry.servers.clone());
            }
        }
    }
    let raw = fs::read_to_string(&source.path).map_err(|_| "unreadable".to_string())?;
    let servers = adapter(agent).parse(&raw, source)?;
    if let Ok(mut guard) = cache().lock() {
        guard.insert(
            key,
            CacheEntry {
                mtime_ms,
                len,
                servers: servers.clone(),
            },
        );
    }
    Ok(servers)
}

fn scan_agent(
    agent: McpAgent,
    scope: McpScope,
    repo: Option<&Path>,
    imports: &[String],
) -> McpAgentSnapshot {
    let mut snapshot = McpAgentSnapshot {
        agent,
        scope,
        sources: Vec::new(),
        servers: Vec::new(),
        installed: agent_is_present(agent, scope, repo),
    };

    for source in adapter(agent).config_sources(scope, repo) {
        let display_path = source.path.to_string_lossy().to_string();
        let Ok(metadata) = fs::metadata(&source.path) else {
            snapshot.sources.push(McpSourceState {
                kind: source.kind,
                path: display_path,
                exists: false,
                writable: is_writable(&source.path),
                parse_error: None,
                mtime_ms: 0,
            });
            continue;
        };

        let mtime_ms = file_modified_ms(&metadata) as u64;
        let mut state = McpSourceState {
            kind: source.kind,
            path: display_path.clone(),
            exists: true,
            writable: !metadata.permissions().readonly(),
            parse_error: None,
            mtime_ms,
        };

        match read_servers(agent, &source, mtime_ms, metadata.len()) {
            Ok(servers) => {
                for server in servers {
                    let managed_by_import = if agent == McpAgent::Antigravity {
                        import_owner(imports, &server.name)
                    } else {
                        None
                    };
                    snapshot.servers.push(
                        McpServerRecord {
                            server,
                            agent,
                            scope,
                            source_kind: source.kind,
                            source_path: display_path.clone(),
                            managed_by_import,
                        }
                        .view(),
                    );
                }
            }
            Err(error) => {
                state.parse_error = Some(error);
                state.writable = false;
            }
        }
        snapshot.sources.push(state);
    }

    snapshot
}

fn scan_inner(
    scope: McpScope,
    repo: Option<String>,
    agents: Option<Vec<String>>,
) -> Vec<McpAgentSnapshot> {
    let repo = repo_path(repo);
    let repo_ref = repo.as_deref();
    let picked = requested_agents(agents);
    let imports = if picked.contains(&McpAgent::Antigravity) {
        antigravity_imports()
    } else {
        Vec::new()
    };
    picked
        .into_iter()
        .map(|agent| scan_agent(agent, scope, repo_ref, &imports))
        .collect()
}

fn config_paths_inner(scope: McpScope, repo: Option<String>) -> Vec<McpConfigPath> {
    let repo = repo_path(repo);
    let repo_ref = repo.as_deref();
    ALL_MCP_AGENTS
        .iter()
        .flat_map(|agent| {
            adapter(*agent)
                .config_sources(scope, repo_ref)
                .into_iter()
                .map(move |source| McpConfigPath {
                    agent: *agent,
                    scope,
                    kind: source.kind,
                    exists: source.path.is_file(),
                    path: source.path.to_string_lossy().to_string(),
                })
        })
        .collect()
}

#[tauri::command]
pub async fn mcp_scan(
    scope: McpScope,
    repo: Option<String>,
    agents: Option<Vec<String>>,
) -> Result<Vec<McpAgentSnapshot>, String> {
    tokio::task::spawn_blocking(move || scan_inner(scope, repo, agents))
        .await
        .map_err(|error| format!("mcp_scan:{error}"))
}

#[tauri::command]
pub async fn mcp_config_paths(
    scope: McpScope,
    repo: Option<String>,
) -> Result<Vec<McpConfigPath>, String> {
    tokio::task::spawn_blocking(move || config_paths_inner(scope, repo))
        .await
        .map_err(|error| format!("mcp_config_paths:{error}"))
}

#[tauri::command]
pub fn mcp_capabilities() -> Vec<McpCapability> {
    ALL_MCP_AGENTS
        .iter()
        .map(|agent| capability(*agent))
        .collect()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpEnvInput {
    pub key: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub passthrough_from: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum McpTransportInput {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        cwd: Option<String>,
    },
    Http {
        url: String,
        #[serde(default)]
        headers: Vec<McpEnvInput>,
    },
    Sse {
        url: String,
        #[serde(default)]
        headers: Vec<McpEnvInput>,
    },
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerInput {
    pub name: String,
    pub transport: McpTransportInput,
    #[serde(default)]
    pub env: Vec<McpEnvInput>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub timeouts: McpTimeouts,
    #[serde(default)]
    pub bearer_token_env_var: Option<String>,
}

fn env_map(inputs: &[McpEnvInput]) -> EnvMap {
    inputs
        .iter()
        .filter(|input| !input.key.trim().is_empty())
        .map(|input| {
            (
                input.key.trim().to_string(),
                EnvEntry {
                    literal: input.value.clone(),
                    passthrough_from: input.passthrough_from.clone(),
                },
            )
        })
        .collect()
}

fn to_server(input: McpServerInput) -> Result<McpServer, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() || name.contains(['/', '\\', '"', '\n']) {
        return Err("invalid_name".to_string());
    }
    let transport = match input.transport {
        McpTransportInput::Stdio { command, args, cwd } => {
            if command.trim().is_empty() {
                return Err("invalid_command".to_string());
            }
            McpTransport::Stdio {
                command: command.trim().to_string(),
                args,
                cwd,
            }
        }
        McpTransportInput::Http { url, headers } => {
            if url.trim().is_empty() {
                return Err("invalid_url".to_string());
            }
            McpTransport::Http {
                url: url.trim().to_string(),
                headers: env_map(&headers),
            }
        }
        McpTransportInput::Sse { url, headers } => {
            if url.trim().is_empty() {
                return Err("invalid_url".to_string());
            }
            McpTransport::Sse {
                url: url.trim().to_string(),
                headers: env_map(&headers),
            }
        }
    };
    Ok(McpServer {
        name,
        transport,
        env: env_map(&input.env),
        enabled: input.enabled,
        timeouts: input.timeouts,
        bearer_token_env_var: input.bearer_token_env_var,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpWriteReport {
    pub path: String,
    pub kind: McpSourceKind,
    pub backup_path: Option<String>,
    pub changed: Vec<String>,
    pub warnings: Vec<String>,
}

enum Mutation {
    Upsert(Box<McpServer>),
    Remove(String),
    SetEnabled(String, bool),
}

impl Mutation {
    fn target(&self) -> &str {
        match self {
            Mutation::Upsert(server) => &server.name,
            Mutation::Remove(name) | Mutation::SetEnabled(name, _) => name,
        }
    }

    fn creates(&self) -> bool {
        matches!(self, Mutation::Upsert(_))
    }
}

const MAX_BACKUPS: usize = 10;

fn backup_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    Some(
        crate::paths::profile_data_dir(app)
            .ok()?
            .join("mcp")
            .join("backups"),
    )
}

fn backup(dir: &Path, agent: McpAgent, kind: McpSourceKind, path: &Path) -> Option<String> {
    fs::create_dir_all(dir).ok()?;
    let extension = path
        .extension()
        .map(|ext| ext.to_string_lossy().to_string())
        .unwrap_or_else(|| "bak".to_string());
    let prefix = format!("{}-{}-", agent.as_str(), kind.as_str());
    let target = dir.join(format!(
        "{prefix}{}.{extension}",
        crate::provider_common::now_ms()
    ));
    fs::copy(path, &target).ok()?;
    prune_backups(dir, &prefix);
    Some(target.to_string_lossy().to_string())
}

fn prune_backups(dir: &Path, prefix: &str) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut matching: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().starts_with(prefix))
                .unwrap_or(false)
        })
        .collect();
    if matching.len() <= MAX_BACKUPS {
        return;
    }
    matching.sort();
    for stale in &matching[..matching.len() - MAX_BACKUPS] {
        let _ = fs::remove_file(stale);
    }
}

fn atomic_write(path: &Path, contents: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("mkdir_failed:{error}"))?;
    }
    let mut tmp = path.as_os_str().to_os_string();
    tmp.push(".alethe-tmp");
    let tmp = PathBuf::from(tmp);
    fs::write(&tmp, contents).map_err(|error| format!("write_failed:{error}"))?;
    // A fresh temp file is created with the default mode, which would widen a config the
    // user deliberately locked down to 0600.
    #[cfg(unix)]
    if let Ok(metadata) = fs::metadata(path) {
        let _ = fs::set_permissions(&tmp, metadata.permissions());
    }
    fs::rename(&tmp, path).map_err(|error| {
        let _ = fs::remove_file(&tmp);
        format!("write_failed:{error}")
    })
}

fn other_names(servers: &[McpServer], target: &str) -> Vec<String> {
    let mut names: Vec<String> = servers
        .iter()
        .map(|server| server.name.clone())
        .filter(|name| name != target)
        .collect();
    names.sort();
    names
}

/// Picks which file the mutation lands in. An existing server is edited where it already
/// lives; a new one goes to the agent's first source, which for Claude at project scope is
/// the `local` entry inside `~/.claude.json` — the same place `claude mcp add` writes.
fn pick_source(
    agent: McpAgent,
    scope: McpScope,
    repo: Option<&Path>,
    name: &str,
    wanted: Option<McpSourceKind>,
    creating: bool,
) -> Result<McpSource, String> {
    let sources = adapter(agent).config_sources(scope, repo);
    if sources.is_empty() {
        return Err("unsupported_scope".to_string());
    }
    if let Some(kind) = wanted {
        return sources
            .into_iter()
            .find(|source| source.kind == kind)
            .ok_or_else(|| "unsupported_scope".to_string());
    }
    for source in &sources {
        let Ok(raw) = fs::read_to_string(&source.path) else {
            continue;
        };
        let Ok(servers) = adapter(agent).parse(&raw, source) else {
            continue;
        };
        if servers.iter().any(|server| server.name == name) {
            return Ok(source.clone());
        }
    }
    if creating {
        Ok(sources.into_iter().next().expect("sources is not empty"))
    } else {
        Err("not_found".to_string())
    }
}

/// The whole dangerous part: parse, guard, generate, re-validate, back up, write atomically.
/// Takes an explicit source so it can be exercised against a scratch file.
fn apply_to_source(
    agent: McpAgent,
    source: &McpSource,
    mutation: Mutation,
    backups: Option<&Path>,
) -> Result<McpWriteReport, String> {
    let _guard = WRITE_LOCK.lock().map_err(|_| "write_lock_failed")?;
    let path = source.path.as_path();
    if path.extension().map(|ext| ext == "jsonc").unwrap_or(false) {
        return Err("jsonc_unsupported".to_string());
    }

    let exists = path.is_file();
    let raw = if exists {
        fs::read_to_string(path).map_err(|_| "unreadable".to_string())?
    } else {
        if !mutation.creates() {
            return Err("not_found".to_string());
        }
        String::new()
    };

    write_mutation(agent, source, mutation, backups, exists, &raw)
}

fn write_mutation(
    agent: McpAgent,
    source: &McpSource,
    mutation: Mutation,
    backups: Option<&Path>,
    exists: bool,
    raw: &str,
) -> Result<McpWriteReport, String> {
    let path = source.path.as_path();
    let before = adapter(agent).parse(raw, source)?;
    let target = mutation.target().to_string();
    let expected_others = other_names(&before, &target);

    if let Mutation::Upsert(server) = &mutation {
        let blocked = crate::mcp_model::unsupported_fields(agent, server);
        if !blocked.is_empty() {
            let fields: Vec<String> = blocked.into_iter().map(|item| item.field).collect();
            return Err(format!("unsupported_fields:{}", fields.join(",")));
        }
    }

    let next = match &mutation {
        Mutation::Upsert(server) => adapter(agent).upsert(raw, source, server)?,
        Mutation::Remove(name) => adapter(agent).remove(raw, source, name)?,
        Mutation::SetEnabled(name, on) => adapter(agent).set_enabled(raw, source, name, *on)?,
    };

    let after = adapter(agent)
        .parse(&next, source)
        .map_err(|_| "self_check_failed".to_string())?;
    if other_names(&after, &target) != expected_others {
        return Err("self_check_failed".to_string());
    }

    let backup_path = match (exists, backups) {
        (true, Some(dir)) => backup(dir, agent, source.kind, path),
        _ => None,
    };
    ensure_configuration_unchanged(path, exists.then_some(raw))?;
    atomic_write(path, &next)?;
    invalidate(agent, source);

    Ok(McpWriteReport {
        path: path.to_string_lossy().to_string(),
        kind: source.kind,
        backup_path,
        changed: vec![target],
        warnings: Vec::new(),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ExternalBridgeStatus {
    Disabled,
    Enabled,
    OtherInstallation,
    Foreign,
}

const EXTERNAL_BRIDGE_NAME: &str = "onetho";

fn ensure_configuration_unchanged(path: &Path, raw: Option<&str>) -> Result<(), String> {
    match fs::read_to_string(path) {
        Ok(current) if raw == Some(current.as_str()) => Ok(()),
        Err(error) if raw.is_none() && error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err("configuration_changed".into()),
    }
}

fn bridge_root(raw: Option<&str>) -> Result<Value, String> {
    let root: Value = match raw {
        Some(raw) => serde_json::from_str(raw).map_err(|error| {
            format!(
                "unparsable:json line {} column {}",
                error.line(),
                error.column()
            )
        })?,
        None => serde_json::json!({}),
    };
    if !root.is_object()
        || root
            .get("projects")
            .is_some_and(|projects| !projects.is_object())
    {
        return Err("unparsable:projects".into());
    }
    Ok(root)
}

fn bridge_entries<'a>(
    root: &'a Value,
    wanted: &str,
) -> Result<Vec<(&'a str, Option<&'a Value>)>, String> {
    let mut entries = Vec::new();
    if let Some(projects) = root.get("projects").and_then(Value::as_object) {
        let needle = crate::mcp_agents::normalized_project_key(wanted);
        for (key, project) in projects {
            if crate::mcp_agents::normalized_project_key(key) != needle {
                continue;
            }
            let project = project.as_object().ok_or("unparsable:project_entry")?;
            let entry = match project.get("mcpServers") {
                Some(servers) => servers
                    .as_object()
                    .ok_or("unparsable:mcpServers")?
                    .get(EXTERNAL_BRIDGE_NAME),
                None => None,
            };
            entries.push((key.as_str(), entry));
        }
    }
    Ok(entries)
}

fn external_bridge_status(
    raw: Option<&str>,
    source: &McpSource,
    command: &Path,
    args: &[String],
) -> Result<ExternalBridgeStatus, String> {
    use ExternalBridgeStatus::*;
    let root = bridge_root(raw)?;
    let wanted = source.project_key.as_deref().ok_or("unsupported_scope")?;
    let mut status = Disabled;
    let copy = is_onetho_task_folder(wanted);
    for (key, entry) in bridge_entries(&root, wanted)? {
        let Some(entry) = entry else { continue };
        match bridge_entry_status(entry, command, args) {
            Foreign => return Ok(Foreign),
            // `bridge_entries` only returns spellings of this folder. A copy can only be turned
            // off, so any of them counts; Claude itself reads the exact key.
            Enabled if copy || key == wanted => status = Enabled,
            OtherInstallation if status != Enabled => status = OtherInstallation,
            _ => {}
        }
    }
    Ok(status)
}

fn bridge_entry_status(entry: &Value, command: &Path, args: &[String]) -> ExternalBridgeStatus {
    use ExternalBridgeStatus::*;
    let (Some(existing), Some(existing_args)) = (
        entry.get("command").and_then(Value::as_str),
        entry.get("args").and_then(Value::as_array),
    ) else {
        return Foreign;
    };
    if entry.get("type").is_some_and(|kind| kind != "stdio") {
        return Foreign;
    }
    let [mode, tag] = existing_args.as_slice() else {
        return Foreign;
    };
    let Some(tag) = tag.as_str() else {
        return Foreign;
    };
    if mode != "--connect" || tag.len() != 8 || !tag.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Foreign;
    }
    let Some(parent) = command.parent() else {
        return Foreign;
    };
    let expected = [
        bridge_copy_file_name(BRIDGE_COPY_NAME, tag),
        bridge_copy_file_name(LEGACY_BRIDGE_COPY_NAME, tag),
    ];
    if !expected.iter().any(|name| {
        bridge_path_normal(existing) == bridge_path_normal(&parent.join(name).to_string_lossy())
    }) {
        return Foreign;
    }
    if args.get(1).is_some_and(|current| current == tag) {
        Enabled
    } else {
        OtherInstallation
    }
}

const BRIDGE_COPY_NAME: &str = "onetho-orchestrator-mcp";
const LEGACY_BRIDGE_COPY_NAME: &str = "alethe-orchestrator-mcp";
const BRIDGE_REWRITE_ATTEMPTS: usize = 5;

fn bridge_copy_file_name(bridge_name: &str, tag: &str) -> String {
    format!("{bridge_name}-{tag}{}", std::env::consts::EXE_SUFFIX)
}

fn bridge_path_normal(path: &str) -> String {
    if cfg!(windows) {
        path.replace('\\', "/").to_ascii_lowercase()
    } else {
        path.to_string()
    }
}

fn rewrite_legacy_bridge_entry(entry: &mut Value, legacy: &Path, command: &Path, tag: &str) -> bool {
    let Some(fields) = entry.as_object_mut() else {
        return false;
    };
    if fields.get("type").is_some_and(|kind| kind != "stdio") {
        return false;
    }
    let Some(existing) = fields.get("command").and_then(Value::as_str) else {
        return false;
    };
    if bridge_path_normal(existing) != bridge_path_normal(&legacy.to_string_lossy()) {
        return false;
    }
    let Some(args) = fields.get("args").and_then(Value::as_array) else {
        return false;
    };
    if args.len() != 2 || args[0] != "--connect" || args[1].as_str() != Some(tag) {
        return false;
    }
    fields.insert(
        "command".into(),
        Value::String(command.to_string_lossy().into_owned()),
    );
    true
}

fn rewrite_legacy_bridge_commands_in(root: &mut Value, legacy: &Path, command: &Path, tag: &str) -> bool {
    let mut changed = false;
    if let Some(entry) = root
        .get_mut("mcpServers")
        .and_then(Value::as_object_mut)
        .and_then(|servers| servers.get_mut(EXTERNAL_BRIDGE_NAME))
    {
        changed |= rewrite_legacy_bridge_entry(entry, legacy, command, tag);
    }
    if let Some(projects) = root.get_mut("projects").and_then(Value::as_object_mut) {
        for project in projects.values_mut() {
            if let Some(entry) = project
                .get_mut("mcpServers")
                .and_then(Value::as_object_mut)
                .and_then(|servers| servers.get_mut(EXTERNAL_BRIDGE_NAME))
            {
                changed |= rewrite_legacy_bridge_entry(entry, legacy, command, tag);
            }
        }
    }
    changed
}

fn rewrite_legacy_external_bridge_commands_with(
    path: &Path,
    command: &Path,
    args: &[String],
    backups: Option<&Path>,
    mut before_write: impl FnMut(),
) -> Result<bool, String> {
    let Some(tag) = args.get(1).map(String::as_str) else {
        return Ok(false);
    };
    let Some(parent) = command.parent() else {
        return Ok(false);
    };
    let legacy = parent.join(bridge_copy_file_name(LEGACY_BRIDGE_COPY_NAME, tag));
    for _ in 0..BRIDGE_REWRITE_ATTEMPTS {
        let _guard = WRITE_LOCK.lock().map_err(|_| "write_lock_failed")?;
        let raw = match fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(_) => return Ok(false),
        };
        let mut root: Value = match serde_json::from_str(&raw) {
            Ok(root) => root,
            Err(_) => return Ok(false),
        };
        if !root.is_object() {
            return Ok(false);
        }
        if !rewrite_legacy_bridge_commands_in(&mut root, &legacy, command, tag) {
            return Ok(false);
        }
        let next = serde_json::to_string_pretty(&root).map_err(|error| error.to_string())?;
        if let Some(dir) = backups {
            backup(dir, McpAgent::Claude, McpSourceKind::User, path);
        }
        before_write();
        if ensure_configuration_unchanged(path, Some(&raw)).is_err() {
            continue;
        }
        atomic_write(path, &next)?;
        if let Ok(mut guard) = cache().lock() {
            guard.retain(|(agent, _, cached, _), _| {
                *agent != McpAgent::Claude || cached != path
            });
        }
        return Ok(true);
    }
    Err("configuration_changed".into())
}

pub(crate) fn rewrite_legacy_external_bridge_commands(
    path: &Path,
    command: &Path,
    args: &[String],
    backups: Option<&Path>,
) -> Result<bool, String> {
    rewrite_legacy_external_bridge_commands_with(path, command, args, backups, || {})
}

pub(crate) fn rewrite_saved_bridge_commands(
    app: &tauri::AppHandle,
    command: &Path,
    args: &[String],
) -> Result<(), String> {
    // Dev builds share the installed Claude config; leave its saved paths alone.
    if cfg!(debug_assertions) {
        return Ok(());
    }
    let path = external_bridge_config()?;
    rewrite_legacy_external_bridge_commands(&path, command, args, backup_dir(app).as_deref())?;
    Ok(())
}

fn read_bridge_source(source: &McpSource) -> Result<Option<String>, String> {
    match fs::read_to_string(&source.path) {
        Ok(raw) => Ok(Some(raw)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("unreadable".into()),
    }
}

fn set_external_bridge(
    source: &McpSource,
    command: &Path,
    args: &[String],
    enabled: bool,
    backups: Option<&Path>,
) -> Result<ExternalBridgeStatus, String> {
    set_external_bridge_checked(source, command, args, enabled, backups, None, None)
}

fn set_external_bridge_checked(
    source: &McpSource,
    command: &Path,
    args: &[String],
    enabled: bool,
    backups: Option<&Path>,
    repo: Option<&str>,
    expected_root: Option<&str>,
) -> Result<ExternalBridgeStatus, String> {
    use ExternalBridgeStatus::*;
    let _guard = WRITE_LOCK.lock().map_err(|_| "write_lock_failed")?;
    let raw = read_bridge_source(source)?;
    let mut root = bridge_root(raw.as_deref())?;
    let wanted = source.project_key.as_deref().ok_or("unsupported_scope")?;
    let mut keys = Vec::new();
    let mut has_other = false;
    for (key, entry) in bridge_entries(&root, wanted)? {
        let status = entry.map_or(Disabled, |entry| bridge_entry_status(entry, command, args));
        if status == Foreign {
            return Err("external_bridge_foreign".into());
        }
        has_other |= status == OtherInstallation;
        if enabled || status == Enabled {
            keys.push(key.to_string());
        }
    }
    if enabled {
        if !command.is_file() {
            return Err("external_bridge_missing".into());
        }
        if !keys.iter().any(|key| key == wanted) {
            keys.push(wanted.to_string());
        }
    } else if keys.is_empty() && has_other {
        return Err("external_bridge_foreign".into());
    }
    let original = root.clone();
    for key in keys {
        if enabled {
            let entry = &mut root["projects"][&key]["mcpServers"][EXTERNAL_BRIDGE_NAME];
            if let Some(fields) = entry.as_object_mut() {
                for field in ["cwd", "env", "url", "headers", "disabled"] {
                    fields.shift_remove(field);
                }
            }
            entry["type"] = Value::String("stdio".into());
            entry["command"] = Value::String(command.to_string_lossy().into_owned());
            entry["args"] = serde_json::json!(args);
        } else {
            root["projects"][&key]["mcpServers"]
                .as_object_mut()
                .expect("validated server map")
                .shift_remove(EXTERNAL_BRIDGE_NAME);
        }
    }
    let next = serde_json::to_string_pretty(&root).map_err(|error| error.to_string())?;
    let status = external_bridge_status(Some(&next), source, command, args)?;
    if original != root {
        if let (Some(_), Some(dir)) = (&raw, backups) {
            backup(dir, McpAgent::Claude, source.kind, &source.path);
        }
        if let (Some(repo), Some(expected_root)) = (repo, expected_root) {
            let current = crate::git_control::external_project_key(repo)?;
            if current != expected_root {
                return Err("external_bridge_root_changed".into());
            }
        }
        // Last, because Claude writes this file too and the Git check above takes time.
        ensure_configuration_unchanged(&source.path, raw.as_deref())?;
        atomic_write(&source.path, &next)?;
        if let Ok(mut guard) = cache().lock() {
            guard.retain(|(agent, _, path, _), _| {
                *agent != McpAgent::Claude || path != &source.path
            });
        }
    }
    Ok(status)
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct ExternalBridgeState {
    status: ExternalBridgeStatus,
    root: String,
}

struct ExternalBridgeChange<'a> {
    expected_root: &'a str,
    enabled: bool,
    backups: Option<&'a Path>,
}

fn collapse_path_separators(path: &str) -> String {
    let unc = path.starts_with("//") || path.starts_with("\\\\");
    let mut collapsed = String::with_capacity(path.len());
    let mut chars = path.chars().peekable();
    if unc {
        collapsed.push(chars.next().unwrap_or('/'));
        collapsed.push(chars.next().unwrap_or('/'));
    }
    let mut previous_separator = false;
    for ch in chars {
        let separator = ch == '/' || ch == '\\';
        if separator && previous_separator {
            continue;
        }
        collapsed.push(if separator { '/' } else { ch });
        previous_separator = separator;
    }
    collapsed
}

fn is_onetho_task_folder(root: &str) -> bool {
    let path = collapse_path_separators(&root.replace('\\', "/")).to_ascii_lowercase();
    path.contains("/.alethe/worktrees/") || path.contains("/.alethe/merge-envs/")
}

fn external_bridge_request(
    repo: String,
    config: PathBuf,
    command: &Path,
    args: &[String],
    change: Option<ExternalBridgeChange<'_>>,
) -> Result<ExternalBridgeState, String> {
    let repo = repo_path(Some(repo))
        .filter(|path| path.is_absolute())
        .ok_or("unsupported_scope")?;
    if matches!(repo.try_exists(), Ok(false)) {
        return Err("external_bridge_folder_missing".into());
    }
    let repo_text = repo.to_string_lossy().into_owned();
    let root = crate::git_control::external_project_key(&repo_text)?;
    let source = McpSource {
        path: config,
        kind: McpSourceKind::Local,
        project_key: Some(root.clone()),
    };
    let status = if let Some(change) = change {
        if root != change.expected_root {
            return Err("external_bridge_root_changed".into());
        }
        if change.enabled && is_onetho_task_folder(&root) {
            return Err("external_bridge_task_copy".into());
        }
        set_external_bridge_checked(
            &source,
            command,
            args,
            change.enabled,
            change.backups,
            Some(&repo_text),
            Some(change.expected_root),
        )?
    } else {
        let raw = read_bridge_source(&source)?;
        external_bridge_status(raw.as_deref(), &source, command, args)?
    };
    Ok(ExternalBridgeState { status, root })
}

fn external_bridge_config() -> Result<PathBuf, String> {
    crate::mcp_agents::mcp_home(&[".claude.json"]).ok_or_else(|| "unsupported_scope".into())
}

#[tauri::command]
pub async fn mcp_external_bridge_status(
    app: tauri::AppHandle,
    repo: String,
) -> Result<ExternalBridgeState, String> {
    let (command, args) = crate::agent_events::external_bridge_command(&app)?;
    tokio::task::spawn_blocking(move || {
        external_bridge_request(repo, external_bridge_config()?, &command, &args, None)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn mcp_set_external_bridge(
    app: tauri::AppHandle,
    repo: String,
    enabled: bool,
    expected_root: String,
) -> Result<ExternalBridgeState, String> {
    let (command, args) = crate::agent_events::external_bridge_command(&app)?;
    tokio::task::spawn_blocking(move || {
        external_bridge_request(
            repo,
            external_bridge_config()?,
            &command,
            &args,
            Some(ExternalBridgeChange {
                expected_root: &expected_root,
                enabled,
                backups: backup_dir(&app).as_deref(),
            }),
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

fn mutate(
    app: &tauri::AppHandle,
    agent: McpAgent,
    scope: McpScope,
    repo: Option<String>,
    source_kind: Option<McpSourceKind>,
    mutation: Mutation,
) -> Result<McpWriteReport, String> {
    let repo = repo_path(repo);
    let target = mutation.target().to_string();
    refuse_managed(&target)?;
    let source = pick_source(
        agent,
        scope,
        repo.as_deref(),
        &target,
        source_kind,
        mutation.creates(),
    )?;

    let mut warnings = Vec::new();
    if agent == McpAgent::Antigravity {
        if let Some(owner) = import_owner(&antigravity_imports(), &target) {
            warnings.push(format!("managed_by_import:{owner}"));
        }
    }

    let mut report = apply_to_source(agent, &source, mutation, backup_dir(app).as_deref())?;
    report.warnings = warnings;
    Ok(report)
}

fn parse_source_kind(raw: Option<String>) -> Result<Option<McpSourceKind>, String> {
    match raw {
        None => Ok(None),
        Some(value) => McpSourceKind::parse(&value)
            .map(Some)
            .ok_or_else(|| "unsupported_scope".to_string()),
    }
}

#[tauri::command]
pub async fn mcp_upsert(
    app: tauri::AppHandle,
    agent: String,
    scope: McpScope,
    repo: Option<String>,
    server: McpServerInput,
    source_kind: Option<String>,
) -> Result<McpWriteReport, String> {
    let agent = McpAgent::parse(&agent).ok_or_else(|| "unknown_agent".to_string())?;
    let kind = parse_source_kind(source_kind)?;
    let server = to_server(server)?;
    tokio::task::spawn_blocking(move || {
        mutate(
            &app,
            agent,
            scope,
            repo,
            kind,
            Mutation::Upsert(Box::new(server)),
        )
    })
    .await
    .map_err(|error| format!("mcp_upsert:{error}"))?
}

#[tauri::command]
pub async fn mcp_remove(
    app: tauri::AppHandle,
    agent: String,
    scope: McpScope,
    repo: Option<String>,
    name: String,
    source_kind: Option<String>,
) -> Result<McpWriteReport, String> {
    let agent = McpAgent::parse(&agent).ok_or_else(|| "unknown_agent".to_string())?;
    let kind = parse_source_kind(source_kind)?;
    tokio::task::spawn_blocking(move || {
        mutate(&app, agent, scope, repo, kind, Mutation::Remove(name))
    })
    .await
    .map_err(|error| format!("mcp_remove:{error}"))?
}

#[tauri::command]
pub async fn mcp_set_enabled(
    app: tauri::AppHandle,
    agent: String,
    scope: McpScope,
    repo: Option<String>,
    name: String,
    enabled: bool,
    source_kind: Option<String>,
) -> Result<McpWriteReport, String> {
    let agent = McpAgent::parse(&agent).ok_or_else(|| "unknown_agent".to_string())?;
    let kind = parse_source_kind(source_kind)?;
    tokio::task::spawn_blocking(move || {
        mutate(
            &app,
            agent,
            scope,
            repo,
            kind,
            Mutation::SetEnabled(name, enabled),
        )
    })
    .await
    .map_err(|error| format!("mcp_set_enabled:{error}"))?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSyncOutcome {
    pub agent: McpAgent,
    pub status: &'static str,
    pub unsupported: Vec<crate::mcp_model::UnsupportedField>,
    pub error: Option<String>,
    pub path: Option<String>,
}

fn read_server(
    agent: McpAgent,
    scope: McpScope,
    repo: Option<&Path>,
    name: &str,
) -> Result<McpServer, String> {
    let sources = adapter(agent).config_sources(scope, repo);
    if sources.is_empty() {
        return Err("unsupported_scope".to_string());
    }
    find_server(agent, &sources, name)
}

fn find_server(agent: McpAgent, sources: &[McpSource], name: &str) -> Result<McpServer, String> {
    for source in sources {
        let Ok(raw) = fs::read_to_string(&source.path) else {
            continue;
        };
        let Ok(servers) = adapter(agent).parse(&raw, source) else {
            continue;
        };
        if let Some(server) = servers.into_iter().find(|server| server.name == name) {
            return Ok(server);
        }
    }
    Err("not_found".to_string())
}

fn refuse_managed(name: &str) -> Result<(), String> {
    if is_alethe_managed(name) {
        Err("alethe_managed".to_string())
    } else {
        Ok(())
    }
}

fn sync_target_ready(agent: McpAgent, scope: McpScope, repo: Option<&Path>) -> Result<(), String> {
    let snapshot = scan_agent(agent, scope, repo, &[]);
    if !snapshot.installed {
        return Err("not_installed".to_string());
    }
    if !snapshot
        .sources
        .iter()
        .any(|source| source.parse_error.is_none() && source.writable)
    {
        return Err("not_writable".to_string());
    }
    Ok(())
}

/// Copies one server between agents entirely inside the backend, so a stored secret is
/// never round-tripped through the webview to be written somewhere else.
fn sync_inner(
    app: &tauri::AppHandle,
    from: McpAgent,
    targets: Vec<McpAgent>,
    scope: McpScope,
    repo: Option<String>,
    name: String,
    overwrite: bool,
) -> Result<Vec<McpSyncOutcome>, String> {
    refuse_managed(&name)?;
    let repo = repo_path(repo);
    let source = read_server(from, scope, repo.as_deref(), &name)?;
    let backups = backup_dir(app);

    let outcomes = targets
        .into_iter()
        .filter(|agent| *agent != from)
        .map(|agent| {
            if let Err(error) = sync_target_ready(agent, scope, repo.as_deref()) {
                return McpSyncOutcome {
                    agent,
                    status: "skipped",
                    unsupported: Vec::new(),
                    error: Some(error),
                    path: None,
                };
            }
            let unsupported = crate::mcp_model::unsupported_fields(agent, &source);
            if !unsupported.is_empty() {
                return McpSyncOutcome {
                    agent,
                    status: "blocked",
                    unsupported,
                    error: None,
                    path: None,
                };
            }
            if !overwrite && read_server(agent, scope, repo.as_deref(), &name).is_ok() {
                return McpSyncOutcome {
                    agent,
                    status: "skipped",
                    unsupported: Vec::new(),
                    error: None,
                    path: None,
                };
            }
            let target = match pick_source(agent, scope, repo.as_deref(), &name, None, true) {
                Ok(target) => target,
                Err(error) => {
                    return McpSyncOutcome {
                        agent,
                        status: "failed",
                        unsupported: Vec::new(),
                        error: Some(error),
                        path: None,
                    }
                }
            };
            match apply_to_source(
                agent,
                &target,
                Mutation::Upsert(Box::new(source.clone())),
                backups.as_deref(),
            ) {
                Ok(report) => McpSyncOutcome {
                    agent,
                    status: "written",
                    unsupported: Vec::new(),
                    error: None,
                    path: Some(report.path),
                },
                Err(error) => McpSyncOutcome {
                    agent,
                    status: "failed",
                    unsupported: Vec::new(),
                    error: Some(error),
                    path: None,
                },
            }
        })
        .collect();

    Ok(outcomes)
}

#[tauri::command]
pub async fn mcp_sync(
    app: tauri::AppHandle,
    from: String,
    to: Vec<String>,
    scope: McpScope,
    repo: Option<String>,
    name: String,
    overwrite: Option<bool>,
) -> Result<Vec<McpSyncOutcome>, String> {
    let from = McpAgent::parse(&from).ok_or_else(|| "unknown_agent".to_string())?;
    let targets: Vec<McpAgent> = to.iter().filter_map(|raw| McpAgent::parse(raw)).collect();
    if targets.is_empty() {
        return Err("unknown_agent".to_string());
    }
    tokio::task::spawn_blocking(move || {
        sync_inner(
            &app,
            from,
            targets,
            scope,
            repo,
            name,
            overwrite.unwrap_or(false),
        )
    })
    .await
    .map_err(|error| format!("mcp_sync:{error}"))?
}

fn reveal_inner(
    agent: McpAgent,
    scope: McpScope,
    repo: Option<String>,
    source_kind: Option<McpSourceKind>,
    name: String,
    key: String,
    header: bool,
) -> Result<String, String> {
    let repo = repo_path(repo);
    let sources: Vec<McpSource> = adapter(agent)
        .config_sources(scope, repo.as_deref())
        .into_iter()
        .filter(|source| source_kind.is_none_or(|kind| source.kind == kind))
        .collect();
    if sources.is_empty() {
        return Err("unsupported_scope".to_string());
    }
    reveal_from(agent, &sources, &name, &key, header)
}

fn reveal_from(
    agent: McpAgent,
    sources: &[McpSource],
    name: &str,
    key: &str,
    header: bool,
) -> Result<String, String> {
    let server = find_server(agent, sources, name)?;
    let source = if header {
        server
            .transport
            .headers()
            .cloned()
            .ok_or_else(|| "not_found".to_string())?
    } else {
        server.env
    };
    source
        .get(key)
        .and_then(|entry| entry.literal.clone())
        .ok_or_else(|| "not_found".to_string())
}

/// The only path by which a stored value reaches the webview, one key per click.
#[tauri::command]
pub async fn mcp_reveal_env(
    agent: String,
    scope: McpScope,
    repo: Option<String>,
    name: String,
    key: String,
    header: Option<bool>,
    source_kind: Option<String>,
) -> Result<String, String> {
    let agent = McpAgent::parse(&agent).ok_or_else(|| "unknown_agent".to_string())?;
    let kind = parse_source_kind(source_kind)?;
    tokio::task::spawn_blocking(move || {
        reveal_inner(agent, scope, repo, kind, name, key, header.unwrap_or(false))
    })
    .await
    .map_err(|error| format!("mcp_reveal_env:{error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    const CODEX_REAL_SHAPE: &str = r#"# hand written
model = "gpt-5.6-sol"

[projects."D:\\repo\\one"]
trust_level = "trusted"

[mcp_servers.discord]
command = "npx"
args = ["-y", "@quadslab.io/discord-mcp"]

[mcp_servers.discord.env]
DISCORD_TOKEN = "a-live-secret-token-value"

[[hooks.PreToolUse]]
name = "gate"
"#;

    /// The real `~/.claude.json` shape: `claude mcp add` writes to `projects.<cwd>.mcpServers`,
    /// not to the top-level `mcpServers`.
    const CLAUDE_REAL_SHAPE: &str = r#"{
  "numStartups": 1871,
  "mcpServers": {
    "higgsfield": { "type": "http", "url": "https://mcp.higgsfield.ai/mcp" }
  },
  "projects": {
    "D:/kauam/Documents/Github/Verzel/Retaguarda/Ret-Campanhas": {
      "allowedTools": [],
      "mcpServers": {
        "azure-devops": {
          "type": "stdio",
          "command": "npx",
          "args": ["-y", "@azure-devops/mcp", "GrupoAvenida"],
          "env": {}
        }
      },
      "hasTrustDialogAccepted": true
    }
  }
}"#;

    fn scratch(name: &str) -> PathBuf {
        static COUNTER: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let index = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "alethe-mcp-test-{}-{index}-{name}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    fn probe_server(name: &str) -> McpServer {
        McpServer {
            name: name.to_string(),
            transport: McpTransport::Stdio {
                command: "node".to_string(),
                args: vec!["-e".to_string(), "0".to_string()],
                cwd: None,
            },
            env: EnvMap::new(),
            enabled: true,
            timeouts: McpTimeouts::default(),
            bearer_token_env_var: None,
        }
    }

    fn file_source(path: PathBuf, kind: McpSourceKind) -> McpSource {
        McpSource {
            path,
            kind,
            project_key: None,
        }
    }

    fn local_source(path: PathBuf, key: &str) -> McpSource {
        McpSource {
            path,
            kind: McpSourceKind::Local,
            project_key: Some(key.to_string()),
        }
    }

    fn bridge_command(dir: &Path, tag: &str) -> (PathBuf, Vec<String>) {
        let command = dir.join(format!(
            "onetho-orchestrator-mcp-{tag}{}",
            std::env::consts::EXE_SUFFIX
        ));
        fs::write(&command, b"fixture").unwrap();
        (command, vec!["--connect".into(), tag.into()])
    }

    #[test]
    fn mcp_external_bridge_status_accepts_the_legacy_copy_name() {
        use ExternalBridgeStatus::*;
        let dir = scratch("external-legacy-name");
        let source = local_source(dir.join(".claude.json"), "C:/Work/Project");
        let tag = "1234abcd";
        let new_command = dir.join(format!(
            "onetho-orchestrator-mcp-{tag}{}",
            std::env::consts::EXE_SUFFIX
        ));
        let old_command = dir.join(format!(
            "alethe-orchestrator-mcp-{tag}{}",
            std::env::consts::EXE_SUFFIX
        ));
        fs::write(&new_command, b"fixture").unwrap();
        let args = vec!["--connect".into(), tag.into()];
        let raw = serde_json::json!({
            "projects": {
                "C:/Work/Project": {
                    "mcpServers": {
                        "onetho": {
                            "type": "stdio",
                            "command": old_command,
                            "args": args
                        }
                    }
                }
            }
        })
        .to_string();
        assert_eq!(
            external_bridge_status(Some(&raw), &source, &new_command, &args),
            Ok(Enabled)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mcp_external_bridge_rejects_a_changed_root_before_writing() {
        use crate::git_control::checked_output;
        let dir = scratch("external-root-change");
        let a = dir.join("A");
        let b = a.join("B");
        fs::create_dir_all(&b).unwrap();
        checked_output(&a, &["init"]).unwrap();
        let config = dir.join(".claude.json");
        let (command, args) = bridge_command(&dir, "1234abcd");
        let request = |change| {
            external_bridge_request(
                b.to_string_lossy().into_owned(),
                config.clone(),
                &command,
                &args,
                change,
            )
        };
        let shown = request(None).unwrap();
        assert_eq!(
            shown.root,
            crate::git_control::external_project_key(a.to_str().unwrap()).unwrap()
        );
        checked_output(&b, &["init"]).unwrap();
        let current = request(None).unwrap();
        assert_ne!(shown.root, current.root);
        let original = serde_json::json!({
            "projects": {
                (&shown.root): {"trusted": true},
                (&current.root): {"trusted": false}
            }
        })
        .to_string();
        fs::write(&config, &original).unwrap();
        let backups = dir.join("backups");
        let change = |root| {
            Some(ExternalBridgeChange {
                expected_root: root,
                enabled: true,
                backups: Some(&backups),
            })
        };
        assert_eq!(
            request(change(&shown.root)),
            Err("external_bridge_root_changed".into())
        );
        assert_eq!(fs::read_to_string(&config).unwrap(), original);
        assert!(!backups.exists());
        let enabled = request(change(&current.root)).unwrap();
        assert_eq!(enabled.status, ExternalBridgeStatus::Enabled);
        assert_eq!(enabled, request(None).unwrap());
        let updated: Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
        assert_eq!(updated["projects"][&shown.root]["trusted"], true);
        assert!(updated["projects"][&shown.root].get("mcpServers").is_none());
    }

    #[test]
    fn mcp_external_bridge_uses_the_main_root_for_a_saved_worktree() {
        use crate::git_control::checked_output;
        let dir = scratch("external-linked");
        checked_output(&dir, &["init"]).unwrap();
        checked_output(
            &dir,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "--allow-empty",
                "-m",
                "base",
            ],
        )
        .unwrap();
        let saved = dir.join(".alethe/worktrees/task");
        fs::create_dir_all(saved.parent().unwrap()).unwrap();
        checked_output(
            &dir,
            &[
                "worktree",
                "add",
                "--detach",
                ".alethe/worktrees/task",
                "HEAD",
            ],
        )
        .unwrap();
        let (command, args) = bridge_command(&dir, "1234abcd");
        let request = |change| {
            external_bridge_request(
                saved.to_string_lossy().into_owned(),
                dir.join(".claude.json"),
                &command,
                &args,
                change,
            )
        };
        let shown = request(None).unwrap();
        assert_eq!(
            shown.root,
            crate::git_control::external_project_key(dir.to_str().unwrap()).unwrap()
        );
        let enabled = request(Some(ExternalBridgeChange {
            expected_root: &shown.root,
            enabled: true,
            backups: None,
        }))
        .unwrap();
        assert_eq!(enabled.status, ExternalBridgeStatus::Enabled);
        let config: Value =
            serde_json::from_slice(&fs::read(dir.join(".claude.json")).unwrap()).unwrap();
        assert_eq!(config["projects"].as_object().unwrap().len(), 1);
        assert!(config["projects"][&shown.root]["mcpServers"]["onetho"].is_object());
    }

    #[test]
    fn mcp_external_bridge_blocks_task_copies_but_allows_removal_and_normal_clones() {
        use crate::git_control::checked_output;
        let dir = scratch("external-local-copy");
        let main = dir.join("main");
        fs::create_dir(&main).unwrap();
        checked_output(&main, &["init"]).unwrap();
        let config = dir.join(".claude.json");
        let (command, args) = bridge_command(&dir, "1234abcd");
        let request = |folder: &Path, change: Option<ExternalBridgeChange<'_>>| {
            external_bridge_request(
                folder.to_string_lossy().into_owned(),
                config.clone(),
                &command,
                &args,
                change,
            )
        };
        for segment in ["worktrees", "merge-envs"] {
            let copies = main.join(".alethe").join(segment);
            fs::create_dir_all(&copies).unwrap();
            checked_output(&copies, &["clone", "--local", "../..", "copy"]).unwrap();
            let copy = copies.join("copy");
            let shown = request(&copy, None).unwrap();
            let expected = crate::filesystem::strip_extended_prefix(
                &copy.canonicalize().unwrap().to_string_lossy(),
            )
            .replace('\\', "/");
            assert_eq!(shown.root, expected);
            assert_eq!(shown.status, ExternalBridgeStatus::Disabled);
            let change = |enabled| {
                Some(ExternalBridgeChange {
                    expected_root: &shown.root,
                    enabled,
                    backups: None,
                })
            };
            let original = r#"{"projects":{},"unchanged":true}"#;
            fs::write(&config, original).unwrap();
            assert_eq!(
                request(&copy, change(true)),
                Err("external_bridge_task_copy".into())
            );
            assert_eq!(fs::read_to_string(&config).unwrap(), original);

            // Simulate a connection saved before task copies were blocked.
            let source = local_source(config.clone(), &shown.root);
            set_external_bridge(&source, &command, &args, true, None).unwrap();
            assert_eq!(
                request(&copy, None).unwrap().status,
                ExternalBridgeStatus::Enabled
            );
            assert_eq!(request(&copy, change(false)).unwrap(), shown);
        }
        checked_output(&dir, &["clone", "--local", "main", "normal"]).unwrap();
        let normal = dir.join("normal");
        let shown = request(&normal, None).unwrap();
        let enabled = request(
            &normal,
            Some(ExternalBridgeChange {
                expected_root: &shown.root,
                enabled: true,
                backups: None,
            }),
        )
        .unwrap();
        assert_eq!(enabled.status, ExternalBridgeStatus::Enabled);
    }

    #[test]
    fn mcp_external_bridge_reports_a_missing_folder_before_reading_config() {
        let dir = scratch("external-folder-missing");
        let (command, args) = bridge_command(&dir, "1234abcd");
        let config = dir.join(".claude.json");
        fs::write(&config, "{").unwrap();
        let missing = dir.join("missing").to_string_lossy().into_owned();
        for change in [
            None,
            Some(ExternalBridgeChange {
                expected_root: &missing,
                enabled: true,
                backups: None,
            }),
        ] {
            assert_eq!(
                external_bridge_request(missing.clone(), config.clone(), &command, &args, change),
                Err("external_bridge_folder_missing".into())
            );
        }
        assert_eq!(fs::read_to_string(&config).unwrap(), "{");
    }

    #[test]
    fn mcp_external_bridge_preserves_projects_and_updates_all_keys() {
        use ExternalBridgeStatus::*;
        let dir = scratch("external-bridge");
        let source = local_source(dir.join(".claude.json"), "C:/Work/PROJECT");
        let alias = local_source(source.path.clone(), "c:/work/project/");
        let (command, args) = bridge_command(&dir, "1234abcd");
        let original = serde_json::json!({
            "mcpServers": { "global": { "command": "global.exe" } },
            "projects": {
                "c:/work/project": { "trusted": true, "mcpServers": { "other": { "command": "node", "args": ["test"] } } },
                "c:/work/another": { "mcpServers": { "onetho": { "command": "custom" } } }
            }
        });
        fs::write(&source.path, original.to_string()).unwrap();
        let backups = dir.join("backups");
        assert_eq!(
            set_external_bridge(&source, &command, &args, true, Some(&backups)),
            Ok(Enabled)
        );
        let mut written: Value = serde_json::from_slice(&fs::read(&source.path).unwrap()).unwrap();
        assert_eq!(written["projects"].as_object().unwrap().len(), 3);
        let entry = written["projects"]["c:/work/project"]["mcpServers"]
            .as_object_mut()
            .unwrap()
            .shift_remove("onetho")
            .unwrap();
        assert_eq!(entry["command"], command.to_string_lossy().as_ref());
        assert_eq!(
            written["projects"]["C:/Work/PROJECT"]["mcpServers"]["onetho"],
            entry
        );
        written["projects"]
            .as_object_mut()
            .unwrap()
            .shift_remove("C:/Work/PROJECT");
        assert_eq!(written, original);
        assert_eq!(fs::read_dir(&backups).unwrap().count(), 1);
        let mut conflict: Value = serde_json::from_slice(&fs::read(&source.path).unwrap()).unwrap();
        conflict["projects"]["c:/work/project"]["mcpServers"]["onetho"] =
            serde_json::json!({"command": "custom"});
        let conflict = conflict.to_string();
        fs::write(&source.path, &conflict).unwrap();
        assert_eq!(
            external_bridge_status(Some(&conflict), &source, &command, &args),
            Ok(Foreign)
        );
        for enabled in [true, false] {
            assert_eq!(
                set_external_bridge(&source, &command, &args, enabled, None),
                Err("external_bridge_foreign".into())
            );
            assert_eq!(fs::read_to_string(&source.path).unwrap(), conflict);
        }
        fs::write(&source.path, original.to_string()).unwrap();
        assert_eq!(
            set_external_bridge(&source, &command, &args, true, None),
            Ok(Enabled)
        );
        assert_eq!(
            set_external_bridge(&alias, &command, &args, false, Some(&backups)),
            Ok(Disabled)
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&source.path).unwrap()).unwrap()["projects"]
                ["C:/Work/PROJECT"]["mcpServers"],
            serde_json::json!({})
        );
    }

    #[test]
    fn mcp_external_bridge_linux_project_case_is_significant() {
        let dir = scratch("external-linux");
        let source = local_source(dir.join(".claude.json"), "/home/u/Repo");
        let lower = local_source(source.path.clone(), "/home/u/repo");
        let (command, args) = bridge_command(&dir, "1234abcd");
        fs::write(
            &source.path,
            r#"{"projects":{"/home/u/repo":{"mcpServers":{"onetho":{"command":"foreign"}}}}}"#,
        )
        .unwrap();
        assert_eq!(
            set_external_bridge(&source, &command, &args, true, None),
            Ok(ExternalBridgeStatus::Enabled)
        );
        let raw = fs::read_to_string(&source.path).unwrap();
        assert_eq!(
            external_bridge_status(Some(&raw), &lower, &command, &args),
            Ok(ExternalBridgeStatus::Foreign)
        );
        assert_eq!(
            set_external_bridge(&source, &command, &args, false, None),
            Ok(ExternalBridgeStatus::Disabled)
        );
        let written: Value =
            serde_json::from_str(&fs::read_to_string(&source.path).unwrap()).unwrap();
        assert_eq!(
            written["projects"]["/home/u/repo"]["mcpServers"]["onetho"]["command"],
            "foreign"
        );
    }

    #[test]
    fn mcp_external_bridge_missing_and_invalid_configs() {
        use ExternalBridgeStatus::*;
        let dir = scratch("external-missing");
        let source = local_source(dir.join(".claude.json"), "C:/Work/Project");
        let (command, args) = bridge_command(&dir, "1234abcd");
        assert_eq!(
            set_external_bridge(&source, &command, &args, false, None),
            Ok(Disabled)
        );
        assert!(!source.path.exists());
        assert_eq!(
            set_external_bridge(&source, &command, &args, true, None),
            Ok(Enabled)
        );
        let written: Value = serde_json::from_slice(&fs::read(&source.path).unwrap()).unwrap();
        assert!(written["projects"]["C:/Work/Project"]["mcpServers"]["onetho"].is_object());
        fs::remove_file(&command).unwrap();
        let before = fs::read_to_string(&source.path).unwrap();
        assert_eq!(
            set_external_bridge(&source, &command, &args, true, None),
            Err("external_bridge_missing".into())
        );
        assert_eq!(fs::read_to_string(&source.path).unwrap(), before);
        assert_eq!(
            set_external_bridge(&source, &command, &args, false, None),
            Ok(Disabled)
        );
        for invalid in ["{", "", "[]", r#"{"projects":false}"#] {
            fs::write(&source.path, invalid).unwrap();
            assert!(set_external_bridge(&source, &command, &args, true, None).is_err());
            assert!(set_external_bridge(&source, &command, &args, false, None).is_err());
            assert_eq!(fs::read_to_string(&source.path).unwrap(), invalid);
        }
    }

    #[test]
    fn mcp_external_bridge_refuses_foreign_and_only_replaces_other_installation_on_enable() {
        use ExternalBridgeStatus::*;
        let dir = scratch("external-ownership");
        let source = local_source(dir.join(".claude.json"), "C:/Work/Project");
        let (command, args) = bridge_command(&dir, "1234abcd");
        let (old_command, old_args) = bridge_command(&dir, "abcd1234");
        for foreign in [serde_json::json!({"command":"custom"}), Value::Null] {
            let raw = serde_json::json!({"projects":{"C:/Work/Project":{"mcpServers":{"onetho":foreign}}}}).to_string();
            fs::write(&source.path, &raw).unwrap();
            assert_eq!(
                external_bridge_status(Some(&raw), &source, &command, &args),
                Ok(Foreign)
            );
            for enabled in [false, true] {
                assert!(set_external_bridge(&source, &command, &args, enabled, None).is_err());
                assert_eq!(fs::read_to_string(&source.path).unwrap(), raw);
            }
        }
        assert_eq!(
            set_external_bridge(&source, &command, &args, true, None),
            Err("external_bridge_foreign".into())
        );
        fs::remove_file(&source.path).unwrap();
        assert_eq!(
            set_external_bridge(&source, &old_command, &old_args, true, None),
            Ok(Enabled)
        );
        let old_raw = fs::read_to_string(&source.path).unwrap();
        assert_eq!(
            external_bridge_status(Some(&old_raw), &source, &command, &args),
            Ok(OtherInstallation)
        );
        assert!(set_external_bridge(&source, &command, &args, false, None).is_err());
        assert_eq!(fs::read_to_string(&source.path).unwrap(), old_raw);
        assert_eq!(
            set_external_bridge(&source, &command, &args, true, None),
            Ok(Enabled)
        );
        let raw = fs::read_to_string(&source.path).unwrap();
        assert_eq!(
            external_bridge_status(Some(&raw), &source, &command, &args),
            Ok(Enabled)
        );
    }

    #[test]
    fn mcp_external_bridge_removes_only_its_installation_across_aliases() {
        use ExternalBridgeStatus::*;
        let dir = scratch("external-mixed");
        let source = local_source(dir.join(".claude.json"), "C:/Work/Project");
        let alias = local_source(source.path.clone(), "c:/work/project");
        let (command, args) = bridge_command(&dir, "1234abcd");
        let (old_command, old_args) = bridge_command(&dir, "abcd1234");
        let original = serde_json::json!({
            "projects": {
                "C:/Work/Project": {"mcpServers": {"onetho": {"command": command, "args": args}}},
                "c:/work/project": {"mcpServers": {"onetho": {"command": old_command, "args": old_args}}}
            }
        });
        fs::write(&source.path, original.to_string()).unwrap();
        assert_eq!(
            set_external_bridge(&source, &command, &args, false, None),
            Ok(OtherInstallation)
        );
        let disabled: Value = serde_json::from_slice(&fs::read(&source.path).unwrap()).unwrap();
        assert!(disabled["projects"]["C:/Work/Project"]["mcpServers"]
            .get("onetho")
            .is_none());
        assert_eq!(
            disabled["projects"]["c:/work/project"],
            original["projects"]["c:/work/project"]
        );
        assert_eq!(
            set_external_bridge(&source, &command, &args, true, None),
            Ok(Enabled)
        );
        let raw = fs::read_to_string(&source.path).unwrap();
        for key in [&source, &alias] {
            assert_eq!(
                external_bridge_status(Some(&raw), key, &command, &args),
                Ok(Enabled)
            );
        }
    }

    #[test]
    fn mcp_external_bridge_copy_status_accepts_another_spelling_of_the_key() {
        use crate::git_control::checked_output;
        let dir = scratch("external-copy-case");
        let main = dir.join("main");
        fs::create_dir(&main).unwrap();
        checked_output(&main, &["init"]).unwrap();
        let copies = main.join(".alethe").join("worktrees");
        fs::create_dir_all(&copies).unwrap();
        checked_output(&copies, &["clone", "--local", "../..", "copy"]).unwrap();
        let copy = copies.join("copy");
        let (command, args) = bridge_command(&dir, "1234abcd");
        let shown = external_bridge_request(
            copy.to_string_lossy().into_owned(),
            dir.join(".claude.json"),
            &command,
            &args,
            None,
        )
        .unwrap();
        let alias_key = if cfg!(windows) {
            shown.root.to_ascii_lowercase()
        } else {
            shown.root.clone()
        };
        if alias_key == shown.root && !cfg!(windows) {
            return;
        }
        let connected = serde_json::json!({
            "projects": {
                alias_key: { "mcpServers": { "onetho": { "type": "stdio", "command": command, "args": args } } }
            }
        })
        .to_string();
        fs::write(dir.join(".claude.json"), &connected).unwrap();
        let source = local_source(dir.join(".claude.json"), &shown.root);
        assert_eq!(
            external_bridge_status(Some(&connected), &source, &command, &args),
            Ok(ExternalBridgeStatus::Enabled)
        );
        assert_eq!(
            set_external_bridge(&source, &command, &args, false, None),
            Ok(ExternalBridgeStatus::Disabled)
        );
    }

    #[test]
    fn mcp_external_bridge_normal_folder_status_still_requires_the_exact_key() {
        let dir = scratch("external-normal-case");
        let (command, args) = bridge_command(&dir, "1234abcd");
        let source = local_source(dir.join(".claude.json"), "C:/Work/Project");
        let raw = serde_json::json!({
            "projects": {
                "c:/work/project": { "mcpServers": { "onetho": { "type": "stdio", "command": command, "args": args } } }
            }
        })
        .to_string();
        assert_eq!(
            external_bridge_status(Some(&raw), &source, &command, &args),
            Ok(ExternalBridgeStatus::Disabled)
        );
    }

    #[test]
    fn is_onetho_task_folder_accepts_repeated_separators() {
        assert!(is_onetho_task_folder("D:/Lab/.alethe//worktrees/Client"));
        assert!(is_onetho_task_folder("D:\\Lab\\.alethe\\\\worktrees\\Client"));
        assert!(is_onetho_task_folder("D:/Lab/.alethe//merge-envs/task"));
        assert!(!is_onetho_task_folder("\\\\server\\share\\repo"));
    }

    #[test]
    fn claude_local_scope_reads_servers_from_the_projects_map() {
        let dir = scratch("claude-local-read");
        let config = dir.join(".claude.json");
        fs::write(&config, CLAUDE_REAL_SHAPE).expect("fixture");

        let source = local_source(
            config,
            r"D:\kauam\Documents\Github\Verzel\Retaguarda\Ret-Campanhas",
        );
        let servers = adapter(McpAgent::Claude)
            .parse(CLAUDE_REAL_SHAPE, &source)
            .expect("parses");

        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].name, "azure-devops");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn claude_global_scope_ignores_the_projects_map() {
        let source = file_source(PathBuf::from("x/.claude.json"), McpSourceKind::User);
        let servers = adapter(McpAgent::Claude)
            .parse(CLAUDE_REAL_SHAPE, &source)
            .expect("parses");
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].name, "higgsfield");
    }

    #[test]
    fn claude_local_lookup_is_slash_and_case_insensitive() {
        let source = local_source(
            PathBuf::from("x/.claude.json"),
            r"d:\KAUAM\Documents\Github\Verzel\Retaguarda\Ret-Campanhas\",
        );
        let servers = adapter(McpAgent::Claude)
            .parse(CLAUDE_REAL_SHAPE, &source)
            .expect("parses");
        assert_eq!(servers.len(), 1);
    }

    #[test]
    fn claude_local_write_lands_in_the_matching_project_entry() {
        let dir = scratch("claude-local-write");
        let config = dir.join(".claude.json");
        fs::write(&config, CLAUDE_REAL_SHAPE).expect("fixture");
        let source = local_source(
            config.clone(),
            r"D:\kauam\Documents\Github\Verzel\Retaguarda\Ret-Campanhas",
        );

        apply_to_source(
            McpAgent::Claude,
            &source,
            Mutation::Upsert(Box::new(probe_server("alethe-probe"))),
            None,
        )
        .expect("writes");

        let written = fs::read_to_string(&config).expect("written");
        assert!(written.contains("azure-devops"));
        assert!(written.contains("alethe-probe"));
        assert!(written.contains("hasTrustDialogAccepted"));
        assert!(written.contains("numStartups"));

        let global = file_source(config.clone(), McpSourceKind::User);
        let global_servers = adapter(McpAgent::Claude)
            .parse(&written, &global)
            .expect("parses");
        assert_eq!(global_servers.len(), 1);
        assert_eq!(global_servers[0].name, "higgsfield");

        let local_servers = adapter(McpAgent::Claude)
            .parse(&written, &source)
            .expect("parses");
        assert_eq!(local_servers.len(), 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn claude_local_write_creates_the_project_entry_when_absent() {
        let dir = scratch("claude-local-new");
        let config = dir.join(".claude.json");
        fs::write(&config, "{\"numStartups\": 3}").expect("fixture");
        let source = local_source(config.clone(), r"D:\some\new\repo");

        apply_to_source(
            McpAgent::Claude,
            &source,
            Mutation::Upsert(Box::new(probe_server("alethe-probe"))),
            None,
        )
        .expect("writes");

        let written = fs::read_to_string(&config).expect("written");
        assert!(written.contains("\"D:/some/new/repo\""));
        assert!(written.contains("numStartups"));
        assert_eq!(
            adapter(McpAgent::Claude)
                .parse(&written, &source)
                .expect("parses")
                .len(),
            1
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn claude_project_scope_exposes_both_the_local_and_the_shared_file() {
        let repo = PathBuf::from("D:/repo");
        let sources = adapter(McpAgent::Claude).config_sources(McpScope::Project, Some(&repo));
        assert_eq!(sources.len(), 2);
        assert_eq!(sources[0].kind, McpSourceKind::Local);
        assert!(sources[0].path.ends_with(".claude.json"));
        assert_eq!(sources[1].kind, McpSourceKind::Project);
        assert!(sources[1].path.ends_with(".mcp.json"));
    }

    #[test]
    fn writing_backs_up_and_leaves_the_rest_of_the_file_alone() {
        let dir = scratch("codex-write");
        let config = dir.join("config.toml");
        let backups = dir.join("backups");
        fs::write(&config, CODEX_REAL_SHAPE).expect("fixture");

        let report = apply_to_source(
            McpAgent::Codex,
            &file_source(config.clone(), McpSourceKind::User),
            Mutation::Upsert(Box::new(probe_server("alethe-probe"))),
            Some(&backups),
        )
        .expect("writes");

        assert_eq!(report.changed, vec!["alethe-probe".to_string()]);
        let backup_path = report.backup_path.expect("backed up");
        assert_eq!(
            fs::read_to_string(&backup_path).expect("backup readable"),
            CODEX_REAL_SHAPE
        );

        let written = fs::read_to_string(&config).expect("written");
        assert!(written.contains("# hand written"));
        assert!(written.contains("[projects.\"D:\\\\repo\\\\one\"]"));
        assert!(written.contains("[[hooks.PreToolUse]]"));
        assert!(written.contains("[mcp_servers.discord.env]"));
        assert!(written.contains("alethe-probe"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn removing_drops_the_server_and_its_subtable_only() {
        let dir = scratch("codex-remove");
        let config = dir.join("config.toml");
        fs::write(&config, CODEX_REAL_SHAPE).expect("fixture");

        apply_to_source(
            McpAgent::Codex,
            &file_source(config.clone(), McpSourceKind::User),
            Mutation::Remove("discord".to_string()),
            None,
        )
        .expect("removes");

        let written = fs::read_to_string(&config).expect("written");
        assert!(!written.contains("a-live-secret-token-value"));
        assert!(!written.contains("[mcp_servers.discord"));
        assert!(written.contains("[[hooks.PreToolUse]]"));
        assert!(written.contains("trust_level"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_upsert_creates_a_missing_project_config() {
        let dir = scratch("claude-create");
        let config = dir.join(".mcp.json");

        apply_to_source(
            McpAgent::Claude,
            &file_source(config.clone(), McpSourceKind::Project),
            Mutation::Upsert(Box::new(probe_server("alethe-probe"))),
            None,
        )
        .expect("writes");

        let written = fs::read_to_string(&config).expect("written");
        assert!(written.contains("\"mcpServers\""));
        assert!(written.contains("alethe-probe"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_field_the_agent_cannot_express_blocks_the_write() {
        let dir = scratch("claude-block");
        let config = dir.join(".mcp.json");
        fs::write(&config, "{}").expect("fixture");

        let mut server = probe_server("alethe-probe");
        server
            .env
            .insert("TOKEN".to_string(), EnvEntry::passthrough("TOKEN"));

        let error = apply_to_source(
            McpAgent::Claude,
            &file_source(config.clone(), McpSourceKind::Project),
            Mutation::Upsert(Box::new(server)),
            None,
        )
        .unwrap_err();

        assert_eq!(error, "unsupported_fields:env.TOKEN");
        assert_eq!(fs::read_to_string(&config).expect("unchanged"), "{}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unparsable_config_is_never_written_to() {
        let dir = scratch("broken");
        let config = dir.join("opencode.json");
        fs::write(&config, "{\"mcp\":{}}}}").expect("fixture");

        let error = apply_to_source(
            McpAgent::Opencode,
            &file_source(config.clone(), McpSourceKind::User),
            Mutation::Upsert(Box::new(probe_server("alethe-probe"))),
            None,
        )
        .unwrap_err();

        assert!(error.starts_with("unparsable"));
        assert_eq!(
            fs::read_to_string(&config).expect("unchanged"),
            "{\"mcp\":{}}}}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn jsonc_is_refused_rather_than_stripped() {
        let dir = scratch("jsonc");
        let config = dir.join("opencode.jsonc");
        fs::write(&config, "// keep me\n{\"mcp\":{}}").expect("fixture");

        let error = apply_to_source(
            McpAgent::Opencode,
            &file_source(config.clone(), McpSourceKind::User),
            Mutation::Upsert(Box::new(probe_server("alethe-probe"))),
            None,
        )
        .unwrap_err();

        assert_eq!(error, "jsonc_unsupported");
        assert!(fs::read_to_string(&config)
            .expect("unchanged")
            .contains("// keep me"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mutating_a_missing_file_reports_not_found() {
        let dir = scratch("absent");
        let config = dir.join("config.toml");
        let error = apply_to_source(
            McpAgent::Codex,
            &file_source(config, McpSourceKind::User),
            Mutation::Remove("ghost".to_string()),
            None,
        )
        .unwrap_err();
        assert_eq!(error, "not_found");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backups_are_capped() {
        let dir = scratch("prune");
        let backups = dir.join("backups");
        fs::create_dir_all(&backups).expect("dir");
        for index in 0..(MAX_BACKUPS + 4) {
            fs::write(backups.join(format!("codex-user-{index:04}.toml")), "x").expect("write");
        }
        prune_backups(&backups, "codex-user-");
        let kept = fs::read_dir(&backups).expect("read").count();
        assert_eq!(kept, MAX_BACKUPS);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_owner_matches_a_prefixed_server_name() {
        let imports = vec!["codeagentswarm".to_string()];
        assert_eq!(
            import_owner(&imports, "codeagentswarm-tasks"),
            Some("codeagentswarm".to_string())
        );
        assert_eq!(import_owner(&imports, "figma"), None);
    }

    #[test]
    fn requested_agents_falls_back_to_every_agent() {
        assert_eq!(requested_agents(None).len(), ALL_MCP_AGENTS.len());
        assert_eq!(
            requested_agents(Some(vec!["nonsense".into()])).len(),
            ALL_MCP_AGENTS.len()
        );
        assert_eq!(
            requested_agents(Some(vec!["codex".into()])),
            vec![McpAgent::Codex]
        );
        assert_eq!(
            requested_agents(Some(vec!["agy".into()])),
            vec![McpAgent::Antigravity]
        );
    }

    #[test]
    fn repo_path_ignores_blank_input() {
        assert!(repo_path(None).is_none());
        assert!(repo_path(Some("   ".to_string())).is_none());
        assert!(repo_path(Some("D:/repo".to_string())).is_some());
    }

    #[test]
    fn scanning_global_scope_returns_one_snapshot_per_agent_without_panicking() {
        let snapshots = scan_inner(McpScope::Global, None, None);
        assert_eq!(snapshots.len(), ALL_MCP_AGENTS.len());
        for snapshot in &snapshots {
            assert_eq!(snapshot.scope, McpScope::Global);
        }
    }

    #[test]
    fn a_missing_config_is_not_an_error() {
        let snapshot = scan_agent(
            McpAgent::Codex,
            McpScope::Project,
            Some(Path::new("D:/definitely/not/a/repo")),
            &[],
        );
        assert_eq!(snapshot.sources.len(), 1);
        assert!(!snapshot.sources[0].exists);
        assert!(snapshot.sources[0].parse_error.is_none());
        assert!(snapshot.servers.is_empty());
    }

    #[test]
    fn a_missing_file_counts_only_when_its_own_folder_exists() {
        let home = scratch("presence-home");
        let agent_dir = home.join(".codex");
        fs::create_dir_all(&agent_dir).expect("agent dir");
        let roots = vec![home.clone()];

        assert!(source_is_present(&agent_dir.join("config.toml"), &roots));
        assert!(!source_is_present(
            &home.join(".cursor").join("mcp.json"),
            &roots
        ));
        assert!(!source_is_present(&home.join(".claude.json"), &roots));

        fs::write(home.join(".claude.json"), "{}").expect("claude config");
        assert!(source_is_present(&home.join(".claude.json"), &roots));
    }

    #[test]
    fn shared_roots_compare_across_slash_styles() {
        assert!(same_dir(
            Path::new("D:\\Repo\\one\\"),
            Path::new("d:/repo/one")
        ));
        assert!(!same_dir(
            Path::new("D:/repo/one"),
            Path::new("D:/repo/two")
        ));
    }

    #[test]
    fn reveal_reads_the_value_from_the_requested_source() {
        let dir = scratch("reveal-source");
        let user = dir.join("user.toml");
        let project = dir.join("project.toml");
        fs::write(
            &user,
            "[mcp_servers.discord]
command = \"npx\"

[mcp_servers.discord.env]
TOKEN = \"user-value\"
",
        )
        .expect("user config");
        fs::write(
            &project,
            "[mcp_servers.discord]
command = \"npx\"

[mcp_servers.discord.env]
TOKEN = \"project-value\"
",
        )
        .expect("project config");
        let user_source = file_source(user, McpSourceKind::User);
        let project_source = file_source(project, McpSourceKind::Project);

        let both = vec![user_source.clone(), project_source.clone()];
        assert_eq!(
            reveal_from(McpAgent::Codex, &both, "discord", "TOKEN", false).as_deref(),
            Ok("user-value")
        );
        assert_eq!(
            reveal_from(
                McpAgent::Codex,
                &[project_source],
                "discord",
                "TOKEN",
                false
            )
            .as_deref(),
            Ok("project-value")
        );
    }

    #[test]
    fn alethe_managed_servers_are_refused_by_the_manager() {
        assert_eq!(
            refuse_managed("graphify"),
            Err("alethe_managed".to_string())
        );
        assert_eq!(
            refuse_managed("ai-memory"),
            Err("alethe_managed".to_string())
        );
        assert_eq!(refuse_managed("alethe"), Err("alethe_managed".to_string()));
        assert_eq!(refuse_managed("figma"), Ok(()));
    }

    #[test]
    fn a_target_without_any_install_is_not_ready_for_sync() {
        let repo = scratch("sync-target");
        let ready = sync_target_ready(McpAgent::Antigravity, McpScope::Project, Some(&repo));
        assert!(ready.is_err());
    }

    #[test]
    fn antigravity_reports_no_project_config() {
        let snapshot = scan_agent(
            McpAgent::Antigravity,
            McpScope::Project,
            Some(Path::new("D:/repo")),
            &[],
        );
        assert!(snapshot.sources.is_empty());
        assert!(snapshot.servers.is_empty());
    }

    fn legacy_bridge_command(dir: &Path, tag: &str) -> PathBuf {
        dir.join(format!(
            "alethe-orchestrator-mcp-{tag}{}",
            std::env::consts::EXE_SUFFIX
        ))
    }

    fn bridge_entry(command: &Path, tag: &str) -> Value {
        serde_json::json!({
            "type": "stdio",
            "command": command,
            "args": ["--connect", tag],
            "env": { "KEEP": "1" }
        })
    }

    #[test]
    fn rewrite_legacy_bridge_commands_updates_projects_and_user_scope() {
        let dir = scratch("rewrite-legacy");
        let config = dir.join(".claude.json");
        let (command, args) = bridge_command(&dir, "1234abcd");
        let legacy = legacy_bridge_command(&dir, "1234abcd");
        let original = serde_json::json!({
            "numStartups": 3,
            "mcpServers": {
                "onetho": bridge_entry(&legacy, "1234abcd"),
                "other": { "command": "node" }
            },
            "projects": {
                "C:/Work/Project": {
                    "trusted": true,
                    "mcpServers": { "onetho": bridge_entry(&legacy, "1234abcd") }
                }
            }
        });
        fs::write(&config, original.to_string()).unwrap();
        let backups = dir.join("backups");
        assert_eq!(
            rewrite_legacy_external_bridge_commands(&config, &command, &args, Some(&backups)),
            Ok(true)
        );
        let written: Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
        assert_eq!(written["numStartups"], 3);
        assert_eq!(written["mcpServers"]["other"]["command"], "node");
        assert_eq!(
            written["mcpServers"]["onetho"]["command"],
            command.to_string_lossy().as_ref()
        );
        assert_eq!(written["mcpServers"]["onetho"]["env"]["KEEP"], "1");
        assert_eq!(
            written["projects"]["C:/Work/Project"]["mcpServers"]["onetho"]["command"],
            command.to_string_lossy().as_ref()
        );
        assert_eq!(written["projects"]["C:/Work/Project"]["trusted"], true);
        assert_eq!(fs::read_dir(&backups).unwrap().count(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rewrite_legacy_bridge_commands_leaves_foreign_and_other_installs() {
        let dir = scratch("rewrite-leave");
        let config = dir.join(".claude.json");
        let (command, args) = bridge_command(&dir, "1234abcd");
        let other = legacy_bridge_command(&dir, "abcd1234");
        let original = serde_json::json!({
            "mcpServers": {
                "onetho": bridge_entry(&command, "1234abcd"),
                "custom": { "command": "custom.exe" }
            },
            "projects": {
                "C:/Other": { "mcpServers": { "onetho": bridge_entry(&other, "abcd1234") } },
                "C:/Strange": { "mcpServers": { "onetho": { "command": "foreign" } } }
            }
        });
        let raw = original.to_string();
        fs::write(&config, &raw).unwrap();
        let backups = dir.join("backups");
        assert_eq!(
            rewrite_legacy_external_bridge_commands(&config, &command, &args, Some(&backups)),
            Ok(false)
        );
        assert_eq!(fs::read_to_string(&config).unwrap(), raw);
        assert!(!backups.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rewrite_legacy_bridge_commands_second_run_writes_nothing() {
        let dir = scratch("rewrite-second");
        let config = dir.join(".claude.json");
        let (command, args) = bridge_command(&dir, "1234abcd");
        let legacy = legacy_bridge_command(&dir, "1234abcd");
        fs::write(
            &config,
            serde_json::json!({
                "projects": {
                    "C:/Work/Project": { "mcpServers": { "onetho": bridge_entry(&legacy, "1234abcd") } }
                }
            })
            .to_string(),
        )
        .unwrap();
        let backups = dir.join("backups");
        assert_eq!(
            rewrite_legacy_external_bridge_commands(&config, &command, &args, Some(&backups)),
            Ok(true)
        );
        let after_first = fs::read_to_string(&config).unwrap();
        assert_eq!(
            rewrite_legacy_external_bridge_commands(&config, &command, &args, Some(&backups)),
            Ok(false)
        );
        assert_eq!(fs::read_to_string(&config).unwrap(), after_first);
        assert_eq!(fs::read_dir(&backups).unwrap().count(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rewrite_legacy_bridge_commands_retries_when_the_file_changes() {
        let dir = scratch("rewrite-race");
        let config = dir.join(".claude.json");
        let (command, args) = bridge_command(&dir, "1234abcd");
        let legacy = legacy_bridge_command(&dir, "1234abcd");
        fs::write(
            &config,
            serde_json::json!({
                "projects": {
                    "C:/Work/Project": { "mcpServers": { "onetho": bridge_entry(&legacy, "1234abcd") } }
                }
            })
            .to_string(),
        )
        .unwrap();
        let mut attempts = 0;
        let result = rewrite_legacy_external_bridge_commands_with(
            &config,
            &command,
            &args,
            None,
            || {
                attempts += 1;
                let mut current: Value =
                    serde_json::from_str(&fs::read_to_string(&config).unwrap()).unwrap();
                current["touched"] = Value::from(attempts);
                fs::write(&config, current.to_string()).unwrap();
            },
        );
        assert_eq!(result, Err("configuration_changed".into()));
        let written: Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
        assert_eq!(
            written["projects"]["C:/Work/Project"]["mcpServers"]["onetho"]["command"],
            legacy.to_string_lossy().as_ref()
        );
        assert_eq!(attempts, BRIDGE_REWRITE_ATTEMPTS);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rewrite_legacy_bridge_commands_leaves_invalid_or_missing_files() {
        let dir = scratch("rewrite-invalid");
        let config = dir.join(".claude.json");
        let (command, args) = bridge_command(&dir, "1234abcd");
        assert_eq!(
            rewrite_legacy_external_bridge_commands(&config, &command, &args, None),
            Ok(false)
        );
        assert!(!config.exists());
        fs::write(&config, "{").unwrap();
        assert_eq!(
            rewrite_legacy_external_bridge_commands(&config, &command, &args, None),
            Ok(false)
        );
        assert_eq!(fs::read_to_string(&config).unwrap(), "{");
        let _ = fs::remove_dir_all(&dir);
    }
}
