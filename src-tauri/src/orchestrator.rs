//! Tauri glue for the delegation core in `orchestrator_core`.
//!
//! The MCP server is hosted in-process over HTTP on the `agent_events` listener, so worker state
//! lives next to the UI instead of in a sidecar.

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::cli_resolver;
use crate::codex_sessions;
use crate::openagentlink::{self, Link as OalLink, Timeline as OalTimeline, ValidationInput};
use crate::orchestrator_core::{Core, Launcher, OrchestrationSettings, Planner};
use crate::provider_common::normalize_cwd;

const JOBS_EVENT: &str = "orchestrator://jobs";
const JOB_ACTIVITY_EVENT: &str = "orchestrator://job-activity";
// The skill reads these names (`default_policy_path` in its orchestrate.py); keep them in step.
#[cfg(windows)]
const SKILL_POLICY_FILE: &str = "alethe-orchestrate.json";
#[cfg(not(windows))]
const SKILL_POLICY_FILE: &str = "orchestrate.json";
const SKILL_POLICY_ENV: &str = "ALETHE_ORCHESTRATE_POLICY";
// `user_playbooks_path` in the skill's orchestrate.py reads the same name and variable.
const SKILL_PLAYBOOKS_FILE: &str = "alethe-playbooks.yaml";
const SKILL_PLAYBOOKS_ENV: &str = "ALETHE_ORCHESTRATE_PLAYBOOKS";
const BUNDLED_PLAYBOOKS: &str = include_str!("../assets/skills/alethe/playbooks.yaml");
const MAX_PLAYBOOKS_BYTES: usize = 1 << 20;

#[derive(Default)]
pub struct OrchestratorState {
    core: Core,
    prepared: OnceLock<()>,
    restored: OnceLock<()>,
}

impl OrchestratorState {
    pub fn core(&self) -> &Core {
        &self.core
    }

    fn prepare_once(&self, prepare: impl FnOnce()) {
        self.prepared.get_or_init(prepare);
    }
}

fn grok_home() -> Option<PathBuf> {
    if let Some(custom) = std::env::var_os("GROK_HOME").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(custom));
    }
    dirs_next::home_dir().map(|home| home.join(".grok"))
}

// Cheap enough for app start, unlike resolving the launchers: settings applied at load need it.
pub(crate) fn restore(app: &AppHandle, state: &OrchestratorState) {
    state.restored.get_or_init(|| restore_state(app, state));
}

fn restore_state(app: &AppHandle, state: &OrchestratorState) {
    let core = state.core.clone();
    // History outlives the app: what each worker was asked and reported is kept, and Codex keeps
    // the thread itself, so a worker can be started again with its context intact.
    if let Ok(path) = crate::paths::orchestrator_store_path(app) {
        core.set_store(path);
        core.restore();
    }
    // Rooms are not linked yet, so this also removes the Grok hook file an earlier run left behind.
    // The listener adds its port when it binds.
    core.set_worker_hooks(
        crate::agent_events::listener_port(),
        std::env::current_exe().ok(),
        grok_home(),
    );
    // Asks the OpenAgentLink launcher, so it stays off this thread.
    #[cfg(windows)]
    if let Ok(profile) = crate::paths::profile_data_dir(app) {
        let core = core.clone();
        std::thread::spawn(move || {
            if let Some(rooms) = crate::openagentlink_workers::try_attach(&profile) {
                core.set_worker_rooms(rooms);
                core.restore_worker_rooms();
            }
        });
    }
    let handle = app.clone();
    core.set_observer(Arc::new(move |snapshot: Value| {
        let _ = handle.emit(JOBS_EVENT, snapshot);
    }));
    let handle = app.clone();
    core.set_activity_observer(Arc::new(move |activity: Value| {
        let _ = handle.emit(JOB_ACTIVITY_EVENT, activity);
    }));
}

fn oal_job_profile(
    app: &AppHandle,
    state: &OrchestratorState,
    job_id: &str,
) -> Result<PathBuf, String> {
    let path = crate::paths::orchestrator_store_path(app)?;
    if !state.core.has_stored_job(&path, job_id) {
        return Err("The job is not available in the active Onetho orchestrator profile.".into());
    }
    path.parent().map(Path::to_path_buf).ok_or("Onetho profile directory unavailable.".into())
}

#[tauri::command]
pub(crate) async fn orchestrator_oal_link(
    app: AppHandle,
    state: tauri::State<'_, OrchestratorState>,
    job_id: String,
    link: OalLink,
) -> Result<OalTimeline, String> {
    restore(&app, &state);
    let profile = oal_job_profile(&app, &state, &job_id)?;
    let validated = openagentlink::validate_link(&profile, link).await?;
    if profile != oal_job_profile(&app, &state, &job_id)? {
        return Err("The active Onetho profile changed during the request.".into());
    }
    validated.save(&profile, job_id)
}

#[tauri::command]
pub(crate) async fn orchestrator_oal_timeline(
    app: AppHandle,
    state: tauri::State<'_, OrchestratorState>,
    job_id: String,
) -> Result<Option<OalTimeline>, String> {
    restore(&app, &state);
    let profile = oal_job_profile(&app, &state, &job_id)?;
    let timeline = openagentlink::timeline(&profile, &job_id).await?;
    if profile != oal_job_profile(&app, &state, &job_id)? {
        return Err("The active Onetho profile changed during the request.".into());
    }
    Ok(timeline)
}

#[tauri::command]
pub(crate) async fn orchestrator_oal_validate(
    app: AppHandle,
    state: tauri::State<'_, OrchestratorState>,
    job_id: String,
    input: ValidationInput,
) -> Result<OalTimeline, String> {
    restore(&app, &state);
    let profile = oal_job_profile(&app, &state, &job_id)?;
    let pending = openagentlink::prepare_validation(&profile, &job_id, input).await?;
    if profile != oal_job_profile(&app, &state, &job_id)? {
        return Err("The active Onetho profile changed during the request.".into());
    }
    state.core.save_oal_decision(&job_id, |now_ms| pending.save(&profile, &job_id, now_ms))
}

/// Resolving the launcher lazily keeps a missing Codex install from blocking app start; the
/// failure then surfaces as a delivery on the job that needed it. Resolving it scans PATH, so it
/// happens once rather than on every request.
pub(crate) fn prepare_shells(app: &AppHandle, state: &OrchestratorState) {
    prepare(app, state);
}

fn prepare(app: &AppHandle, state: &OrchestratorState) {
    restore(app, state);
    state.prepare_once(|| prepare_state(app, state));
}

fn prepare_state(app: &AppHandle, state: &OrchestratorState) {
    let core = state.core.clone();
    if let Some(program) = cli_resolver::find_windows_cli_launcher("codex") {
        let mut launcher = Launcher::codex_app_server(PathBuf::from(program));
        #[cfg(windows)]
        launcher.env.push((
            "Path".to_string(),
            crate::orchestrator_core::path_without_store_aliases(&cli_resolver::rebuilt_path()),
        ));
        core.set_launcher(launcher);
    }
    if let Some(program) = cli_resolver::find_windows_cli_launcher("claude") {
        core.set_launcher(Launcher::claude_headless(PathBuf::from(program)));
    }
    if let Some(program) = cli_resolver::find_windows_cli_launcher("cursor-agent") {
        core.set_launcher(Launcher::cursor_headless(program));
    }
    // Prefer ~/.grok/bin/agent-host over a PATH shim such as Cursor's grok.ps1 wrapper (#83).
    if let Some(program) = cli_resolver::find_grok_program() {
        core.set_launcher(Launcher::grok_headless(program));
    }
    core.set_shell_host(Arc::new(crate::orchestrator_shell_host::PtyShellHost::new(
        app.clone(),
    )));
}

pub fn handle_mcp_body(
    app: Option<&AppHandle>,
    state: &OrchestratorState,
    body: &str,
    planner: Option<&str>,
) -> Option<String> {
    if let Some(app) = app {
        prepare(app, state);
    }
    crate::orchestrator_core::handle_mcp_body(&state.core, body, planner)
}

#[tauri::command]
pub fn orchestrator_mcp_config_path(
    app: AppHandle,
    planner_id: String,
    planner_label: String,
    planner_agent: String,
    planner_cwd: Option<String>,
) -> Result<String, String> {
    let state = app.state::<OrchestratorState>();
    prepare(&app, &state);
    state.core.register_planner(Planner {
        id: planner_id.clone(),
        label: planner_label,
        agent: planner_agent,
        cwd: planner_cwd,
    });
    let endpoint = crate::agent_events::agent_hooks_endpoint()?;
    let token = crate::agent_events::agent_hooks_token();
    let config = json!({
        "mcpServers": {
            (crate::orchestrator_core::MCP_SERVER_NAME): {
                "type": "http",
                "url": format!("{endpoint}/mcp"),
                "headers": {
                    "X-Alethe-Token": token,
                    // One config per terminal, so a request says which session it came from.
                    "X-Alethe-Planner": planner_id
                }
            }
        }
    });
    // Namespaced by port, like the agent hooks file: two instances writing one shared path would
    // leave whichever started last owning it, pointing the other one's terminals at the wrong app.
    let port = endpoint.rsplit(':').next().unwrap_or("0");
    let safe: String = planner_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let path = std::env::temp_dir().join(format!("alethe-orchestrator-mcp-{port}-{safe}.json"));
    let body = serde_json::to_string_pretty(&config).map_err(|error| error.to_string())?;
    std::fs::write(&path, body).map_err(|error| format!("write_failed:{error}"))?;
    Ok(path.to_string_lossy().into_owned())
}

impl OrchestratorState {
    /// The board as `orchestrator_jobs` returns it, for the remote control view.
    pub(crate) fn board(&self) -> Value {
        self.core.snapshot()
    }
}

#[tauri::command]
pub fn orchestrator_jobs(app: AppHandle, state: tauri::State<'_, OrchestratorState>) -> Value {
    restore(&app, &state);
    state.core.snapshot()
}

#[tauri::command]
pub fn orchestrator_set_concurrency(
    app: AppHandle,
    state: tauri::State<'_, OrchestratorState>,
    limit: usize,
) {
    restore(&app, &state);
    state.core.set_concurrency_limit(limit);
}

fn skill_policy_path() -> Result<PathBuf, String> {
    if let Some(configured) = std::env::var_os(SKILL_POLICY_ENV).filter(|value| !value.is_empty()) {
        return Ok(PathBuf::from(configured));
    }
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .map(PathBuf::from)
                .map(|path| path.join("AppData").join("Roaming"))
        })
        .ok_or_else(|| "orchestrator_skill_policy_home_missing".to_string())?
        .join("Alethe");

    #[cfg(not(windows))]
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .map(|path| path.join(".config"))
        })
        .ok_or_else(|| "orchestrator_skill_policy_home_missing".to_string())?
        .join("alethe");

    Ok(base.join(SKILL_POLICY_FILE))
}

const SKILL_PROVIDERS: [&str; 4] = ["codex", "claude", "agy", "kimi"];

// The skill's `policy set` writes this file too, so keys the app does not show must survive.
fn skill_policy_value(settings: &OrchestrationSettings, saved: &Value) -> Value {
    let mut provider_order: Vec<&str> = Vec::new();
    for provider in saved
        .get("providerOrder")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if SKILL_PROVIDERS.contains(&provider) && !provider_order.contains(&provider) {
            provider_order.push(provider);
        }
    }
    if provider_order.is_empty() {
        provider_order = SKILL_PROVIDERS.to_vec();
    }
    if let Some(preferred) = settings.skill.preferred_provider.as_deref() {
        provider_order.retain(|provider| *provider != preferred);
        provider_order.insert(0, preferred);
    }
    let conserve = settings
        .skill
        .conserve_provider
        .as_ref()
        .map(|provider| vec![provider.as_str()])
        .unwrap_or_default();
    let max_workers = saved
        .get("maxWorkers")
        .and_then(Value::as_u64)
        .filter(|count| (1..=16).contains(count))
        .unwrap_or(16);
    let mut policy = match saved {
        Value::Object(fields) => fields.clone(),
        _ => serde_json::Map::new(),
    };
    policy.extend([
        ("version".to_string(), json!(1)),
        (
            "onboarded".to_string(),
            json!(saved
                .get("onboarded")
                .and_then(Value::as_bool)
                .unwrap_or(false)),
        ),
        ("backend".to_string(), json!(settings.skill.backend)),
        (
            "defaultStrategy".to_string(),
            json!(settings.skill.default_strategy),
        ),
        (
            "providerSwitch".to_string(),
            json!(settings.skill.provider_switch),
        ),
        ("providerOrder".to_string(), json!(provider_order)),
        ("conserveProviders".to_string(), json!(conserve)),
        ("maxWorkers".to_string(), json!(max_workers)),
        (
            "maxConcurrent".to_string(),
            json!(settings.max_concurrent.clamp(1, 16)),
        ),
    ]);
    Value::Object(policy)
}

fn write_skill_policy(settings: &OrchestrationSettings) -> Result<(), String> {
    if !matches!(settings.skill.backend.as_str(), "auto" | "skill" | "mcp")
        || !matches!(
            settings.skill.default_strategy.as_str(),
            "auto" | "economy" | "balanced" | "quality" | "research" | "parallel" | "rescue"
        )
        || !matches!(
            settings.skill.provider_switch.as_str(),
            "ask" | "automatic" | "never"
        )
        || settings
            .skill
            .conserve_provider
            .as_deref()
            .is_some_and(|provider| !matches!(provider, "codex" | "claude" | "agy" | "kimi"))
        || settings
            .skill
            .preferred_provider
            .as_deref()
            .is_some_and(|provider| !matches!(provider, "codex" | "claude" | "agy" | "kimi"))
    {
        return Err("invalid_orchestrator_skill_policy".to_string());
    }
    write_skill_policy_at(settings, &skill_policy_path()?)
}

fn write_skill_policy_at(settings: &OrchestrationSettings, path: &Path) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "orchestrator_skill_policy_parent_missing".to_string())?;
    std::fs::create_dir_all(parent).map_err(|error| format!("mkdir_failed:{error}"))?;

    let saved = std::fs::read(path)
        .ok()
        .and_then(|body| serde_json::from_slice::<Value>(&body).ok())
        .unwrap_or(Value::Null);
    let policy = skill_policy_value(settings, &saved);
    let body = serde_json::to_vec_pretty(&policy).map_err(|error| error.to_string())?;
    std::fs::write(path, body).map_err(|error| format!("write_failed:{error}"))
}

/// The Orchestration settings from Preferences, sent when the app loads and whenever they change.
#[tauri::command]
pub fn orchestrator_apply_settings(
    app: AppHandle,
    state: tauri::State<'_, OrchestratorState>,
    settings: OrchestrationSettings,
) -> Result<(), String> {
    // Restored first, so the stored limit never overwrites the one being applied.
    restore(&app, &state);
    apply_settings_and_write_policy(&state.core, settings, write_skill_policy)
}

fn apply_settings_and_write_policy(
    core: &Core,
    settings: OrchestrationSettings,
    write_policy: impl FnOnce(&OrchestrationSettings) -> Result<(), String>,
) -> Result<(), String> {
    core.apply_settings(settings.clone());
    write_policy(&settings)
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillPlaybooks {
    text: String,
    path: String,
    custom: bool,
}

fn skill_playbooks_path() -> Result<PathBuf, String> {
    if let Some(configured) =
        std::env::var_os(SKILL_PLAYBOOKS_ENV).filter(|value| !value.is_empty())
    {
        return Ok(PathBuf::from(configured));
    }
    Ok(skill_policy_path()?.with_file_name(SKILL_PLAYBOOKS_FILE))
}

fn read_playbooks(path: &Path) -> Result<SkillPlaybooks, String> {
    let shown = path.display().to_string();
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(SkillPlaybooks {
            text,
            path: shown,
            custom: true,
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(SkillPlaybooks {
            text: BUNDLED_PLAYBOOKS.to_string(),
            path: shown,
            custom: false,
        }),
        Err(error) => Err(format!("read_failed:{error}")),
    }
}

fn write_playbooks(path: &Path, text: &str) -> Result<SkillPlaybooks, String> {
    if text.trim().is_empty() || text.len() > MAX_PLAYBOOKS_BYTES {
        return Err("invalid_playbooks".to_string());
    }
    let parent = path
        .parent()
        .ok_or_else(|| "orchestrator_playbooks_parent_missing".to_string())?;
    std::fs::create_dir_all(parent).map_err(|error| format!("mkdir_failed:{error}"))?;
    let staging = path.with_extension("yaml.tmp");
    std::fs::write(&staging, text).map_err(|error| format!("write_failed:{error}"))?;
    if let Err(error) = std::fs::rename(&staging, path) {
        let _ = std::fs::remove_file(&staging);
        return Err(format!("write_failed:{error}"));
    }
    read_playbooks(path)
}

// The person's copy is moved aside, never deleted: a file that no longer parses may still be fixable.
fn reset_playbooks(path: &Path) -> Result<SkillPlaybooks, String> {
    if path.exists() {
        std::fs::rename(path, path.with_extension("yaml.bak"))
            .map_err(|error| format!("backup_failed:{error}"))?;
    }
    write_playbooks(path, BUNDLED_PLAYBOOKS)
}

#[tauri::command]
pub fn orchestrator_reset_playbooks() -> Result<SkillPlaybooks, String> {
    reset_playbooks(&skill_playbooks_path()?)
}

/// The playbooks the skill plans with: the person's copy, or the bundled file until they save one.
#[tauri::command]
pub fn orchestrator_playbooks() -> Result<SkillPlaybooks, String> {
    read_playbooks(&skill_playbooks_path()?)
}

#[tauri::command]
pub fn orchestrator_save_playbooks(text: String) -> Result<SkillPlaybooks, String> {
    write_playbooks(&skill_playbooks_path()?, &text)
}

#[tauri::command]
pub fn orchestrator_set_playbooks(state: tauri::State<'_, OrchestratorState>, document: Value) {
    state.core.set_playbooks(document);
}

/// The Codex models and efforts the Orchestration settings offer for a role.
#[tauri::command]
pub async fn orchestrator_codex_models(
    app: AppHandle,
    state: tauri::State<'_, OrchestratorState>,
) -> Result<Value, String> {
    prepare(&app, &state);
    let core = state.core.clone();
    tauri::async_runtime::spawn_blocking(move || core.list_codex_models())
        .await
        .map_err(|error| error.to_string())?
}

/// Fed by the same usage poll that drives the warning chip, so the planner and the person read the
/// same numbers at the same cadence.
#[tauri::command]
pub fn orchestrator_set_agent_fitness(
    state: tauri::State<'_, OrchestratorState>,
    agent: String,
    snapshot: Value,
) {
    state.core.set_agent_fitness(&agent, snapshot);
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleSetInput {
    pub id: String,
    pub name: String,
    pub text: String,
}

/// The person's sets, pushed from the frontend whenever they change. An empty list is a real
/// choice ("I removed them all") and is stored as such.
#[tauri::command]
pub fn orchestrator_set_rule_sets(
    state: tauri::State<'_, OrchestratorState>,
    sets: Vec<RuleSetInput>,
) {
    state.core.set_rule_sets(
        sets.into_iter()
            .map(|set| crate::orchestrator_core::RuleSet {
                id: set.id,
                name: set.name,
                text: set.text,
            })
            .collect(),
    );
}

/// What ships with Alethe, so the editor can show ours and restore one.
#[tauri::command]
pub fn orchestrator_default_rule_sets() -> Value {
    json!(crate::orchestrator_core::default_rule_sets()
        .into_iter()
        .map(|set| json!({ "id": set.id, "name": set.name, "text": set.text }))
        .collect::<Vec<_>>())
}

/// The pane answers a blocked worker directly: the person is already looking at the question.
#[tauri::command]
pub fn orchestrator_answer(
    state: tauri::State<'_, OrchestratorState>,
    job_id: String,
    decision: String,
) -> Result<Value, String> {
    state.core.answer(&job_id, &decision)
}

/// Answers a worker's question. Approvals stay on `orchestrator_answer`.
#[tauri::command]
pub fn orchestrator_reply(
    state: tauri::State<'_, OrchestratorState>,
    job_id: String,
    question_id: String,
    text: String,
) -> Result<Value, String> {
    state.core.reply_question(&job_id, &question_id, &text)
}

#[tauri::command]
pub fn orchestrator_job_diff(
    state: tauri::State<'_, OrchestratorState>,
    job_id: String,
) -> Result<String, String> {
    state.core.job_diff(&job_id)
}

#[tauri::command]
pub fn orchestrator_job_activity(
    state: tauri::State<'_, OrchestratorState>,
    job_id: String,
) -> Value {
    state.core.job_activity(&job_id)
}

/// Interrupts a running worker and settles it as cancelled — the same path `oc_cancel` takes.
#[tauri::command]
pub fn orchestrator_cancel_job(
    state: tauri::State<'_, OrchestratorState>,
    job_id: String,
) -> Value {
    json!({ "cancelled": state.core.cancel_jobs(&[job_id]) })
}

#[tauri::command]
pub fn orchestrator_clear_finished(
    state: tauri::State<'_, OrchestratorState>,
    planner_id: Option<String>,
) -> Value {
    json!({ "removed": state.core.clear_settled_jobs(planner_id.as_deref()) })
}

/// Links an idle Codex session from disk to a new board job without starting a turn (#18).
#[tauri::command]
pub fn orchestrator_attach_codex_session(
    state: tauri::State<'_, OrchestratorState>,
    session_id: String,
    cwd: String,
    label: Option<String>,
    planner_id: Option<String>,
) -> Result<Value, String> {
    attach_codex_session(
        &state.core,
        &session_id,
        &cwd,
        label.as_deref(),
        planner_id.as_deref(),
    )
}

/// Finds the session on disk and checks that it belongs to the board's project. This lives here
/// because `orchestrator_core` is also compiled on its own, without the rest of the crate.
fn attach_codex_session(
    core: &Core,
    session_id: &str,
    project_cwd: &str,
    label: Option<&str>,
    planner_id: Option<&str>,
) -> Result<Value, String> {
    let session_id = session_id.trim();
    if session_id.is_empty() {
        return Err("sessionId is required".into());
    }
    let project_cwd = normalize_cwd(project_cwd);
    if project_cwd.is_empty() {
        return Err("cwd is required".into());
    }

    let path = codex_sessions::find_codex_session_file(session_id)
        .ok_or_else(|| format!("Codex session {session_id} was not found under CODEX_HOME"))?;
    let metadata = std::fs::metadata(&path).map_err(|error| error.to_string())?;
    let session = codex_sessions::parse_codex_session(&path, &metadata)
        .ok_or_else(|| format!("Codex session {session_id} could not be read"))?;

    let scope = codex_sessions::codex_provider_scope(&project_cwd)
        .ok_or_else(|| "Could not resolve the Codex sessions folder for this project".to_string())?;
    if scope.normalize(&session.cwd) != scope.match_key() {
        return Err(
            "That Codex session belongs to a different project folder than this board".into(),
        );
    }

    core.attach_codex_session(session_id, &session.cwd, label, planner_id)
}

/// The label of the detached board window for one orchestration pane. The frontend reads the pane
/// back from it, and `capabilities/orchestration-window.json` covers exactly `orchestration-*`.
fn orchestration_window_label(terminal_id: &str) -> String {
    let safe: String = terminal_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("orchestration-{safe}")
}

/// Opens an orchestration pane's board in its own window, or brings back the one already open.
/// Async on purpose: building a window from a synchronous command can deadlock on Windows.
#[tauri::command]
pub async fn open_orchestration_window(app: AppHandle, terminal_id: String) -> Result<(), String> {
    let label = orchestration_window_label(&terminal_id);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        return window.set_focus().map_err(|error| error.to_string());
    }
    tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App("index.html".into()))
        .title(crate::brand::NAME)
        .inner_size(1180.0, 780.0)
        .min_inner_size(640.0, 420.0)
        .build()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Lets the pane talk to one worker without going through the lead. A worker mid-turn is steered so
/// the correction lands on what it is doing now; an idle one gets the message as a new turn.
#[tauri::command]
pub fn orchestrator_message(
    state: tauri::State<'_, OrchestratorState>,
    job_id: String,
    message: String,
    steer: bool,
) -> Result<Value, String> {
    let mut arguments = serde_json::Map::new();
    arguments.insert("jobId".into(), Value::String(job_id));
    arguments.insert("message".into(), Value::String(message));
    let tool = if steer { "oc_steer" } else { "oc_send" };
    crate::orchestrator_core::call_tool(&state.core, tool, &arguments, None)
}

/// The board's shell controls. Stopping waits up to five seconds for Ctrl+C to land, so the work
/// runs off the thread that received the command.
async fn on_shells<F>(app: AppHandle, work: F) -> Result<Value, String>
where
    F: FnOnce(&Core) -> Result<Value, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<OrchestratorState>();
        prepare(&app, &state);
        work(state.core())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn orchestrator_shell_output(
    app: AppHandle,
    shell_id: String,
    lines: usize,
) -> Result<Value, String> {
    on_shells(app, move |core| core.shell_output(&shell_id, lines)).await
}

#[tauri::command]
pub async fn orchestrator_shell_stop(app: AppHandle, shell_id: String) -> Result<Value, String> {
    on_shells(app, move |core| core.stop_shell(&shell_id)).await
}

#[tauri::command]
pub async fn orchestrator_shell_restart(app: AppHandle, shell_id: String) -> Result<Value, String> {
    on_shells(app, move |core| core.restart_shell(&shell_id)).await
}

#[tauri::command]
pub async fn orchestrator_shell_remove(app: AppHandle, shell_id: String) -> Result<Value, String> {
    on_shells(app, move |core| core.remove_shell(&shell_id)).await
}

/// The board's Restart: the same request again as a new worker under the same planner.
#[tauri::command]
pub fn orchestrator_restart(
    state: tauri::State<'_, OrchestratorState>,
    job_id: String,
) -> Result<Value, String> {
    crate::orchestrator_core::restart_job(&state.core, &job_id)
}

#[cfg(test)]
mod tests {
    use super::{
        orchestration_window_label, read_playbooks, reset_playbooks, skill_policy_value,
        write_playbooks, write_skill_policy, OrchestrationSettings, BUNDLED_PLAYBOOKS,
    };
    use serde_json::{json, Value};

    #[test]
    fn concurrent_preparation_waits_for_the_first_preparation_to_finish() {
        use std::sync::mpsc;
        use std::time::Duration;

        let state = super::OrchestratorState::default();
        let limit = Duration::from_secs(5);
        let (entered, entered_rx) = mpsc::channel();
        let (release, release_rx) = mpsc::channel();
        let (attempted, attempted_rx) = mpsc::channel();
        let (done, done_rx) = mpsc::channel();
        std::thread::scope(|scope| {
            let state = &state;
            scope.spawn(move || {
                state.prepare_once(|| {
                    entered.send(()).unwrap();
                    release_rx.recv_timeout(limit).unwrap();
                });
            });
            entered_rx.recv_timeout(limit).unwrap();
            scope.spawn(move || {
                attempted.send(()).unwrap();
                state.prepare_once(|| panic!("preparation ran twice"));
                done.send(()).unwrap();
            });
            attempted_rx.recv_timeout(limit).unwrap();
            let early = done_rx.recv_timeout(Duration::from_millis(200));
            release.send(()).unwrap();
            assert!(matches!(early, Err(mpsc::RecvTimeoutError::Timeout)));
            done_rx.recv_timeout(limit).unwrap();
        });
        assert!(state.prepared.get().is_some());
    }

    // One detached board window per orchestration pane, with a label the capability matches (#247).
    #[test]
    fn a_board_window_label_is_safe_and_matches_its_capability() {
        assert_eq!(
            orchestration_window_label("orchestrator-mWHJe7AX_ilh-tn"),
            "orchestration-orchestrator-mWHJe7AX_ilh-tn"
        );
        assert_eq!(
            orchestration_window_label("../pane id?"),
            "orchestration-___pane_id_"
        );
    }

    #[test]
    fn the_local_skill_policy_carries_preferences_without_mcp() {
        let settings: OrchestrationSettings = serde_json::from_value(json!({
            "maxConcurrent": 3,
            "defaultTimeoutSeconds": 900,
            "skill": {
                "backend": "skill",
                "defaultStrategy": "economy",
                "providerSwitch": "automatic",
                "conserveProvider": "claude",
                "preferredProvider": "kimi"
            }
        }))
        .expect("settings");

        let policy = skill_policy_value(&settings, &Value::Null);
        assert_eq!(policy["backend"], json!("skill"));
        assert_eq!(policy["defaultStrategy"], json!("economy"));
        assert_eq!(policy["conserveProviders"], json!(["claude"]));
        assert_eq!(
            policy["providerOrder"],
            json!(["kimi", "codex", "claude", "agy"])
        );
        assert_eq!(policy["maxConcurrent"], json!(3));
        assert_eq!(policy["onboarded"], json!(false));
    }

    #[test]
    fn the_app_keeps_the_skill_settings_it_does_not_show() {
        let settings: OrchestrationSettings = serde_json::from_value(json!({
            "maxConcurrent": 3,
            "defaultTimeoutSeconds": 900,
            "skill": {
                "backend": "auto",
                "defaultStrategy": "auto",
                "providerSwitch": "ask",
                "preferredProvider": "claude"
            }
        }))
        .expect("settings");
        let saved = json!({
            "version": 1,
            "onboarded": true,
            "backend": "skill",
            "providerOrder": ["agy", "kimi", "claude", "antigravity"],
            "maxWorkers": 6,
            "budget": { "maxCalls": 4 },
            "modelTiers": { "cheap": { "codex": { "effort": "low" } } }
        });

        let policy = skill_policy_value(&settings, &saved);
        assert_eq!(policy["providerOrder"], json!(["claude", "agy", "kimi"]));
        assert_eq!(policy["budget"], json!({ "maxCalls": 4 }));
        assert_eq!(policy["modelTiers"], saved["modelTiers"]);
        assert_eq!(policy["maxWorkers"], json!(6));
        assert_eq!(policy["onboarded"], json!(true));
        assert_eq!(policy["backend"], json!("auto"));
        assert_eq!(policy["maxConcurrent"], json!(3));
    }

    #[test]
    fn an_invalid_local_skill_policy_is_refused_before_writing() {
        let settings: OrchestrationSettings = serde_json::from_value(json!({
            "maxConcurrent": 3,
            "defaultTimeoutSeconds": 900,
            "skill": { "backend": "remote" }
        }))
        .expect("settings");

        assert_eq!(
            write_skill_policy(&settings).unwrap_err(),
            "invalid_orchestrator_skill_policy"
        );
    }
    #[test]
    fn preferences_reach_the_core_even_when_writing_the_skill_policy_fails() {
        let core = super::Core::default();
        let settings: OrchestrationSettings = serde_json::from_value(json!({
            "maxConcurrent": 3,
            "defaultTimeoutSeconds": 900,
            "dayTokenLimit": 1234,
            "roles": [{ "name": "reviewer", "agent": "codex" }]
        }))
        .unwrap();
        let path = std::env::temp_dir().join(format!("skill-policy-{}", nanoid::nanoid!(12)));
        std::fs::create_dir(&path).unwrap();
        let result = super::apply_settings_and_write_policy(&core, settings, |settings| {
            assert!(core.settings_applied());
            super::write_skill_policy_at(settings, &path)
        });
        std::fs::remove_dir(&path).unwrap();
        assert!(result.unwrap_err().starts_with("write_failed:"));
        let snapshot = core.snapshot();
        assert_eq!(snapshot["concurrencyLimit"], 3);
        assert_eq!(snapshot["dayTokenLimit"], 1234);
        assert_eq!(snapshot["roles"][0]["name"], "reviewer");
        assert!(core.settings_applied());
    }

    fn scratch_playbooks() -> std::path::PathBuf {
        std::env::temp_dir()
            .join(format!("alethe-playbooks-{}", nanoid::nanoid!(8)))
            .join("alethe-playbooks.yaml")
    }

    #[test]
    fn the_bundled_playbooks_stand_in_until_the_person_saves_a_copy() {
        let path = scratch_playbooks();
        let read = read_playbooks(&path).expect("read");
        assert!(!read.custom);
        assert_eq!(read.text, BUNDLED_PLAYBOOKS);

        let saved = write_playbooks(&path, "version: 1\nplaybooks: {}\n").expect("save");
        assert!(saved.custom);
        assert_eq!(saved.text, "version: 1\nplaybooks: {}\n");
        assert!(!path.with_extension("yaml.tmp").exists());

        let again = write_playbooks(&path, "version: 1\nplaybooks: { a: {} }\n").expect("save");
        assert_eq!(again.text, "version: 1\nplaybooks: { a: {} }\n");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn resetting_playbooks_keeps_the_broken_copy_aside() {
        let path = scratch_playbooks();
        write_playbooks(&path, "playbooks: [unclosed\n").expect("save");

        let reset = reset_playbooks(&path).expect("reset");
        assert_eq!(reset.text, BUNDLED_PLAYBOOKS);
        assert_eq!(
            std::fs::read_to_string(path.with_extension("yaml.bak")).expect("backup"),
            "playbooks: [unclosed\n"
        );

        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn empty_or_oversized_playbooks_are_refused() {
        let path = scratch_playbooks();
        assert_eq!(
            write_playbooks(&path, "  \n").unwrap_err(),
            "invalid_playbooks"
        );
        assert_eq!(
            write_playbooks(&path, &"a".repeat((1 << 20) + 1)).unwrap_err(),
            "invalid_playbooks"
        );
        assert!(!path.exists());
    }
}

#[cfg(test)]
mod attach_codex_tests {
    use super::*;
    use std::ffi::OsString;
    use std::fs;
    use std::sync::Mutex;

    static ATTACH_ENV_LOCK: Mutex<()> = Mutex::new(());

    struct EnvGuard {
        key: &'static str,
        previous: Option<OsString>,
    }

    impl EnvGuard {
        fn set(key: &'static str, value: &Path) -> Self {
            let previous = std::env::var_os(key);
            std::env::set_var(key, value);
            Self { key, previous }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            match &self.previous {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }

    fn codex_home(name: &str) -> PathBuf {
        codex_sessions::reset_codex_session_file_cache();
        let home = std::env::temp_dir().join(format!("alethe-attach-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(home.join("sessions")).expect("codex home");
        home
    }

    fn write_session(codex_home: &Path, session_id: &str, cwd: &str) {
        let dir = codex_home.join("sessions").join("2099").join("12").join("31");
        fs::create_dir_all(&dir).expect("session dir");
        let line = json!({
            "type": "session_meta",
            "payload": {
                "id": session_id,
                "cwd": cwd,
                "originator": "codex-tui",
                "source": "cli",
                "timestamp": "2099-12-31T00:00:00.000Z"
            }
        });
        let path = dir.join(format!("rollout-2099-12-31T00-00-00-{session_id}.jsonl"));
        fs::write(path, format!("{line}\n")).expect("session file");
    }

    #[test]
    fn attach_rejects_an_empty_session_id() {
        let error = attach_codex_session(&Core::default(), "", "/tmp/project", None, None)
            .expect_err("empty id");
        assert_eq!(error, "sessionId is required");
    }

    #[test]
    fn attach_rejects_an_empty_cwd() {
        let session_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let error = attach_codex_session(&Core::default(), session_id, "  ", None, None)
            .expect_err("empty cwd");
        assert_eq!(error, "cwd is required");
    }

    #[test]
    fn attach_rejects_a_missing_session() {
        let _lock = ATTACH_ENV_LOCK.lock().expect("env lock");
        let home = codex_home("missing");
        let _codex_home = EnvGuard::set("CODEX_HOME", &home);

        let session_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let cwd = home.to_string_lossy();
        let error = attach_codex_session(&Core::default(), session_id, &cwd, None, None)
            .expect_err("missing session");
        assert!(
            error.contains("was not found"),
            "unexpected error: {error}"
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn attach_links_only_a_session_of_the_same_project() {
        let _lock = ATTACH_ENV_LOCK.lock().expect("env lock");
        let home = codex_home("project");
        let _codex_home = EnvGuard::set("CODEX_HOME", &home);
        let cwd = home.join("project").to_string_lossy().replace('\\', "/");
        let other = home.join("other").to_string_lossy().replace('\\', "/");
        let session_id = "cccccccc-dddd-eeee-ffff-000000000002";
        write_session(&home, session_id, &cwd);

        let core = Core::default();
        let error = attach_codex_session(&core, session_id, &other, None, None)
            .expect_err("other project");
        assert!(
            error.contains("different project folder"),
            "unexpected error: {error}"
        );

        let snapshot = attach_codex_session(&core, session_id, &cwd, None, Some("planner-1"))
            .expect("attach");
        assert_eq!(snapshot["threadId"], json!(session_id));
        assert_eq!(snapshot["cwd"], json!(cwd));
        assert_eq!(snapshot["plannerId"], json!("planner-1"));
        let _ = fs::remove_dir_all(&home);
    }
}
