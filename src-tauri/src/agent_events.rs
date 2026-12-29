// Receives agent hooks and orchestration requests over authenticated local HTTP.

use crate::provider_common::run_blocking;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

#[path = "bridge_install.rs"]
mod bridge_install;

#[path = "bridge_proof.rs"]
mod bridge_proof;

const HOST: &str = "127.0.0.1";
const DEFAULT_PORT: u16 = 9123;
const MAX_PORT: u16 = 9143;
const BODY_LIMIT: u64 = 1024 * 1024; // 1 MB
static LISTENER_PORT: AtomicU16 = AtomicU16::new(0);
static LISTENER_TOKEN: OnceLock<String> = OnceLock::new();

fn init_token() -> &'static str {
    LISTENER_TOKEN.get_or_init(|| nanoid::nanoid!(32))
}

fn check_token(request: &tiny_http::Request) -> bool {
    let expected = init_token();
    // Header names are case-insensitive, and clients do send them lowercased.
    request
        .headers()
        .iter()
        .any(|h| h.field.equiv("X-Alethe-Token") && h.value.as_str() == expected)
}

fn listener_addr(port: u16) -> String {
    format!("{HOST}:{port}")
}

fn listener_endpoint(port: u16) -> String {
    format!("http://{HOST}:{port}")
}

fn current_listener_port() -> Option<u16> {
    let port = LISTENER_PORT.load(Ordering::SeqCst);
    (port != 0).then_some(port)
}

/// Port of the local listener, once it is bound.
pub fn listener_port() -> Option<u16> {
    current_listener_port()
}

fn wait_for_listener_port() -> Option<u16> {
    let start = Instant::now();
    loop {
        if let Some(port) = current_listener_port() {
            return Some(port);
        }
        if start.elapsed() >= Duration::from_secs(2) {
            return None;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[tauri::command]
pub fn agent_hooks_endpoint() -> Result<String, String> {
    let port = wait_for_listener_port()
        .ok_or_else(|| "the agent listener is not available yet".to_string())?;
    Ok(listener_endpoint(port))
}

#[tauri::command]
pub fn agent_hooks_token() -> String {
    init_token().to_string()
}

/// The main window's subagent canvas, as it last published it. A detached orchestration board has
/// its own, empty store and only sees hook events from the moment it opens, so it shows this
/// instead (#247).
static CANVAS_MIRROR: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
const CANVAS_MIRROR_EVENT: &str = "agent-canvas://mirror";
const CANVAS_REMOVE_EVENT: &str = "agent-canvas://remove";

#[tauri::command]
pub fn set_agent_canvas_mirror(app: AppHandle, snapshot: String) {
    if let Ok(mut slot) = CANVAS_MIRROR.lock() {
        *slot = Some(snapshot.clone());
    }
    let _ = app.emit(CANVAS_MIRROR_EVENT, snapshot);
}

#[tauri::command]
pub fn agent_canvas_mirror() -> Option<String> {
    CANVAS_MIRROR.lock().ok().and_then(|slot| slot.clone())
}

/// A detached board removes cards through the main window, which owns the canvas. It goes through a
/// command because that window is not allowed to emit events.
#[tauri::command]
pub fn request_agent_canvas_removal(app: AppHandle, ids: Vec<String>) {
    let _ = app.emit_to("main", CANVAS_REMOVE_EVENT, ids);
}

const HOOK_TIMEOUT_SECS: u64 = 5;
/// Claude waits on this hook while a voice conversation decides; Alethe answers it itself at
/// `PERMISSION_HOLD` (290 s), before this timeout, because what Claude does on a hook timeout is
/// undocumented.
const PERMISSION_HOOK_TIMEOUT_SECS: u64 = 300;

const ORCHESTRATOR_EVENTS: [&str; 8] = [
    "SubagentStart",
    "SubagentStop",
    "PreToolUse",
    "PostToolUse",
    "TeammateIdle",
    "TaskCreated",
    "TaskCompleted",
    // Lists what is still running when a turn ends, which is how the board notices a background
    // worker whose own end event never came. `/hook` answers with an empty body, so this never
    // blocks the agent from stopping.
    "Stop",
];

const VOICE_EVENTS: [&str; 4] = ["PreToolUse", "PostToolUse", "Stop", "PermissionRequest"];

fn planner_id_is_header_safe(planner_id: &str) -> bool {
    !planner_id.is_empty()
        && planner_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
}

/// The hook entries for one Claude terminal. Events present only because of `voice` carry
/// `X-Alethe-Voice-Only`, so the orchestrator board can ignore them.
fn build_hooks(
    endpoint: &str,
    token: &str,
    planner_id: &str,
    orchestrator: bool,
    voice: bool,
) -> serde_json::Map<String, serde_json::Value> {
    let url = format!("{endpoint}/hook");
    let entry = |timeout: u64, voice_only: bool| {
        let mut headers = serde_json::json!({
            "X-Alethe-Token": token,
            "X-Alethe-Planner": planner_id,
        });
        if voice_only {
            headers["X-Alethe-Voice-Only"] = serde_json::Value::String("1".to_string());
        }
        serde_json::json!([
            { "hooks": [ {
                "type": "http",
                "url": url,
                "timeout": timeout,
                "headers": headers
            } ] }
        ])
    };

    let mut hooks = serde_json::Map::new();
    // Claude Code skips http handlers on SessionStart, so curl posts the same stdin payload.
    if planner_id_is_header_safe(planner_id) {
        let (curl, sink) = if cfg!(windows) {
            ("curl.exe", "NUL")
        } else {
            ("curl", "/dev/null")
        };
        hooks.insert(
            "SessionStart".to_string(),
            serde_json::json!([
                { "hooks": [ {
                    "type": "command",
                    "command": curl,
                    "args": [
                        "-s", "-m", "4", "--noproxy", "*", "-o", sink,
                        "-H", "Content-Type:application/json",
                        "-H", "Expect:",
                        "-H", format!("X-Alethe-Token:{token}"),
                        "-H", format!("X-Alethe-Planner:{planner_id}"),
                        "--data-binary", "@-",
                        url
                    ],
                    "timeout": HOOK_TIMEOUT_SECS
                } ] }
            ]),
        );
    }
    hooks.insert(
        "UserPromptSubmit".to_string(),
        entry(HOOK_TIMEOUT_SECS, false),
    );
    if orchestrator {
        for event in ORCHESTRATOR_EVENTS {
            hooks.insert(event.to_string(), entry(HOOK_TIMEOUT_SECS, false));
        }
    }
    if voice {
        for event in VOICE_EVENTS {
            if hooks.contains_key(event) {
                continue;
            }
            let timeout = if event == "PermissionRequest" {
                PERMISSION_HOOK_TIMEOUT_SECS
            } else {
                HOOK_TIMEOUT_SECS
            };
            hooks.insert(event.to_string(), entry(timeout, true));
        }
    }
    hooks
}

fn claude_hooks_settings(
    endpoint: &str,
    token: &str,
    planner_id: &str,
    orchestrator: bool,
    voice: bool,
) -> serde_json::Value {
    let hooks = build_hooks(endpoint, token, planner_id, orchestrator, voice);
    let mut settings = serde_json::Map::new();
    if orchestrator {
        settings.insert(
            "teammateMode".to_string(),
            serde_json::Value::String("in-process".to_string()),
        );
    }
    settings.insert("hooks".to_string(), serde_json::Value::Object(hooks));
    serde_json::Value::Object(settings)
}

// Hook fields are untrusted too, so diagnostics retain only the received byte count.
fn hook_log_line(body: &str) -> String {
    format!(
        "[agent_events] hook received ({} bytes; payload redacted)",
        body.len()
    )
}

/// How long a `PermissionRequest` is held for a voice answer before Alethe answers it with no
/// decision, which makes Claude show its own prompt.
const PERMISSION_HOLD: Duration = Duration::from_secs(290);
const PERMISSION_RELEASED_EVENT: &str = "agent-permission://released";

/// Answers a held hook request. `None` is an empty 200: no decision.
pub(crate) trait PermissionResponder: Send {
    fn answer(self: Box<Self>, body: Option<String>);
}

impl PermissionResponder for tiny_http::Request {
    fn answer(self: Box<Self>, body: Option<String>) {
        let result = match body {
            Some(body) => {
                let header = tiny_http::Header::from_bytes("Content-Type", "application/json")
                    .expect("static header");
                (*self).respond(tiny_http::Response::from_string(body).with_header(header))
            }
            None => (*self).respond(tiny_http::Response::empty(200)),
        };
        if let Err(error) = result {
            eprintln!("[agent_events] permission answer failed: {error}");
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PermissionBehavior {
    Allow,
    Deny,
    Defer,
}

impl PermissionBehavior {
    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "allow" => Ok(Self::Allow),
            "deny" => Ok(Self::Deny),
            "defer" => Ok(Self::Defer),
            other => Err(format!("unknown permission behavior: {other}")),
        }
    }
}

/// The `PermissionRequest` hook output Claude Code reads (code.claude.com/docs/en/hooks).
fn permission_decision_body(behavior: PermissionBehavior, message: Option<&str>) -> Option<String> {
    let mut decision = match behavior {
        PermissionBehavior::Defer => return None,
        PermissionBehavior::Allow => serde_json::json!({ "behavior": "allow" }),
        PermissionBehavior::Deny => serde_json::json!({ "behavior": "deny" }),
    };
    if behavior == PermissionBehavior::Deny {
        if let Some(message) = message.map(str::trim).filter(|m| !m.is_empty()) {
            decision["message"] = serde_json::Value::String(message.to_string());
        }
    }
    Some(
        serde_json::json!({
            "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": decision }
        })
        .to_string(),
    )
}

struct HeldPermission {
    planner: String,
    deadline: Instant,
    responder: Box<dyn PermissionResponder>,
}

/// Permission requests waiting for a voice or panel answer. The listener loop is serial, so a
/// request is parked here instead of blocking every other hook while the person decides.
#[derive(Default)]
pub(crate) struct PendingPermissions {
    held: std::sync::Mutex<std::collections::HashMap<String, HeldPermission>>,
    targets: std::sync::Mutex<std::collections::HashSet<String>>,
    expiry_wake: std::sync::Condvar,
}

impl PendingPermissions {
    pub(crate) fn is_target(&self, planner: &str) -> bool {
        self.targets
            .lock()
            .map(|targets| targets.contains(planner))
            .unwrap_or(false)
    }

    /// Replaces the voice targets and releases what was held for a terminal that left them.
    pub(crate) fn set_targets(&self, planners: Vec<String>) -> Vec<String> {
        let next: std::collections::HashSet<String> = planners.into_iter().collect();
        if let Ok(mut targets) = self.targets.lock() {
            *targets = next.clone();
        }
        self.release_where(|held| !next.contains(&held.planner))
    }

    pub(crate) fn hold(
        &self,
        planner: String,
        responder: Box<dyn PermissionResponder>,
        now: Instant,
    ) -> String {
        let id = nanoid::nanoid!(16);
        let held = HeldPermission {
            planner,
            deadline: now + PERMISSION_HOLD,
            responder,
        };
        match self.held.lock() {
            Ok(mut map) => {
                map.insert(id.clone(), held);
                self.expiry_wake.notify_all();
            }
            Err(_) => held.responder.answer(None),
        }
        id
    }

    /// Blocks until the earliest held request reaches its deadline.
    pub(crate) fn wait_for_expiry(&self) {
        let Ok(mut map) = self.held.lock() else {
            std::thread::sleep(Duration::from_secs(1));
            return;
        };
        loop {
            let now = Instant::now();
            let next = map.values().map(|held| held.deadline).min();
            map = match next {
                Some(deadline) if deadline <= now => return,
                Some(deadline) => match self.expiry_wake.wait_timeout(map, deadline - now) {
                    Ok((map, _)) => map,
                    Err(_) => return,
                },
                None => match self.expiry_wake.wait(map) {
                    Ok(map) => map,
                    Err(_) => return,
                },
            };
        }
    }

    pub(crate) fn decide(
        &self,
        id: &str,
        behavior: PermissionBehavior,
        message: Option<&str>,
    ) -> Result<(), String> {
        let held = self
            .held
            .lock()
            .map_err(|_| "the permission map is poisoned".to_string())?
            .remove(id)
            .ok_or_else(|| format!("no pending permission request {id}"))?;
        held.responder
            .answer(permission_decision_body(behavior, message));
        Ok(())
    }

    pub(crate) fn release_expired(&self, now: Instant) -> Vec<String> {
        self.release_where(|held| held.deadline <= now)
    }

    pub(crate) fn release_all(&self) -> Vec<String> {
        self.release_where(|_| true)
    }

    /// Answers outside the lock, so a slow socket never blocks a concurrent decide.
    fn release_where(&self, mut predicate: impl FnMut(&HeldPermission) -> bool) -> Vec<String> {
        let released: Vec<(String, HeldPermission)> = match self.held.lock() {
            Ok(mut map) => {
                let ids: Vec<String> = map
                    .iter()
                    .filter(|(_, held)| predicate(held))
                    .map(|(id, _)| id.clone())
                    .collect();
                ids.into_iter()
                    .filter_map(|id| map.remove(&id).map(|held| (id, held)))
                    .collect()
            }
            Err(_) => Vec::new(),
        };
        released
            .into_iter()
            .map(|(id, held)| {
                held.responder.answer(None);
                id
            })
            .collect()
    }
}

fn pending_permissions() -> &'static PendingPermissions {
    static PENDING: OnceLock<PendingPermissions> = OnceLock::new();
    PENDING.get_or_init(PendingPermissions::default)
}

fn emit_released(app: &AppHandle, ids: &[String], reason: &str) {
    for id in ids {
        let _ = app.emit(
            PERMISSION_RELEASED_EVENT,
            serde_json::json!({ "requestId": id, "reason": reason }),
        );
    }
}

/// Every window can call every custom command (no app manifest in build.rs), so commands that
/// answer for the person check who is calling.
fn require_main_window(label: &str) -> Result<(), String> {
    if label == "main" {
        Ok(())
    } else {
        Err(format!("window {label} may not answer agent permissions"))
    }
}

#[tauri::command]
pub fn agent_permission_decide(
    webview: tauri::WebviewWindow,
    request_id: String,
    behavior: String,
    message: Option<String>,
) -> Result<(), String> {
    require_main_window(webview.label())?;
    let behavior = PermissionBehavior::parse(&behavior)?;
    pending_permissions().decide(&request_id, behavior, message.as_deref())
}

#[tauri::command]
pub fn voice_set_targets(
    app: AppHandle,
    webview: tauri::WebviewWindow,
    pty_ids: Vec<String>,
) -> Result<(), String> {
    require_main_window(webview.label())?;
    let released = pending_permissions().set_targets(pty_ids);
    emit_released(&app, &released, "untargeted");
    Ok(())
}

/// The PTYs whose last hook settings file carried the voice hooks. A Claude launched before voice
/// was turned on has no PermissionRequest/Stop hooks, so voice must not target it. Lives in Rust so
/// it survives a webview reload.
#[derive(Default)]
pub(crate) struct VoiceHookedPtys {
    planners: std::sync::Mutex<std::collections::HashSet<String>>,
}

impl VoiceHookedPtys {
    pub(crate) fn note(&self, planner: &str, voice: bool) {
        if let Ok(mut planners) = self.planners.lock() {
            if voice {
                planners.insert(planner.to_string());
            } else {
                planners.remove(planner);
            }
        }
    }

    pub(crate) fn list(&self) -> Vec<String> {
        let mut planners: Vec<String> = self
            .planners
            .lock()
            .map(|planners| planners.iter().cloned().collect())
            .unwrap_or_default();
        planners.sort();
        planners
    }
}

fn voice_hooked_ptys() -> &'static VoiceHookedPtys {
    static HOOKED: OnceLock<VoiceHookedPtys> = OnceLock::new();
    HOOKED.get_or_init(VoiceHookedPtys::default)
}

#[tauri::command]
pub fn agent_voice_hooked_ptys() -> Vec<String> {
    voice_hooked_ptys().list()
}

/// Called on exit: Claude shows its own prompt instead of waiting on a closed app.
pub fn release_all_permissions(app: &AppHandle) {
    emit_released(app, &pending_permissions().release_all(), "shutdown");
}

const HOOK_SETTINGS_PREFIX: &str = "alethe-agent-hooks-";
/// What a settings file holds once its app has closed.
const EMPTY_HOOK_SETTINGS: &[u8] = b"{}";
const EMPTY_HOOK_SETTINGS_KEEP: Duration = Duration::from_secs(30 * 24 * 60 * 60);

#[derive(Default)]
struct HookSettingsFiles {
    paths: std::collections::HashSet<PathBuf>,
    closing: bool,
}

impl HookSettingsFiles {
    fn write(&mut self, path: &Path, body: &[u8]) -> Result<(), String> {
        if self.closing {
            return Err("the agent hook settings are shutting down".to_string());
        }
        write_private_file(path, body)?;
        self.paths.insert(path.to_path_buf());
        Ok(())
    }

    /// Empties the files instead of deleting them: Claude Code keeps `--settings <path>` with the
    /// session and refuses to resume it when the file is gone (#159).
    fn cleanup(&mut self) -> Result<(), String> {
        self.closing = true;
        self.paths.retain(|path| {
            write_private_file(path, EMPTY_HOOK_SETTINGS).is_err()
                && !path
                    .parent()
                    .is_some_and(|dir| matches!(dir.try_exists(), Ok(false)))
        });
        if self.paths.is_empty() {
            return Ok(());
        }
        Err(format!(
            "could not empty {} agent hook settings files",
            self.paths.len()
        ))
    }

    /// Removes files emptied long ago, only for the port this app listens on: no other running app
    /// writes those. Takes `self` so a terminal starting now cannot write a file between the check
    /// and the removal.
    fn prune_emptied(&self, dir: &Path, port: u16, now: std::time::SystemTime) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let ours = format!("{HOOK_SETTINGS_PREFIX}{port}-");
        for entry in entries.flatten() {
            let name = entry.file_name();
            let written_here = name
                .to_str()
                .and_then(|name| name.strip_prefix(&ours)?.strip_suffix(".json"))
                .is_some_and(|rest| rest.starts_with("full-") || rest.starts_with("session-"));
            if !written_here {
                continue;
            }
            let path = entry.path();
            // Not `entry.metadata()`: Windows may answer that from a stale directory listing.
            let Ok(metadata) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            let old = metadata
                .modified()
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .is_some_and(|age| age > EMPTY_HOOK_SETTINGS_KEEP);
            if metadata.is_file()
                && old
                && metadata.len() == EMPTY_HOOK_SETTINGS.len() as u64
                && std::fs::read(&path).is_ok_and(|body| body == EMPTY_HOOK_SETTINGS)
            {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

fn hook_settings_files() -> &'static std::sync::Mutex<HookSettingsFiles> {
    static FILES: OnceLock<std::sync::Mutex<HookSettingsFiles>> = OnceLock::new();
    FILES.get_or_init(|| std::sync::Mutex::new(HookSettingsFiles::default()))
}

// Exit touches only this process's files; ADR-013 explains why, and what the start may remove.
pub fn cleanup_settings_files() {
    let result = hook_settings_files()
        .lock()
        .map_err(|_| "the agent hook settings lock is poisoned".to_string())
        .and_then(|mut files| files.cleanup());
    if let Err(error) = result {
        let _ = crate::logging::record_app_event("agent.hooks.cleanup".to_string(), error);
    }
}

fn prune_emptied_settings_files(port: u16) {
    let Ok(dir) = hook_settings_dir() else {
        return;
    };
    if let Ok(files) = hook_settings_files().lock() {
        files.prune_emptied(&dir, port, std::time::SystemTime::now());
    }
}

#[tauri::command]
pub fn agent_hooks_settings_path(
    app: AppHandle,
    planner_id: String,
    orchestrator: Option<bool>,
    ai_memory_enabled: Option<bool>,
    ai_memory_port: Option<u16>,
    claude_usage: Option<bool>,
    voice: Option<bool>,
) -> Result<String, String> {
    let orchestrator = orchestrator.unwrap_or(true);
    let port = wait_for_listener_port()
        .ok_or_else(|| "the agent listener is not available yet".to_string())?;
    let endpoint = listener_endpoint(port);
    // Namespaced by port and planner so each Claude terminal gets its own file and its hooks carry
    // the id back, the same way the orchestrator MCP config does per terminal.
    let safe_planner: String = planner_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    let voice = voice.unwrap_or(false);
    let variant = match (orchestrator, voice) {
        (true, false) => "full",
        (true, true) => "full-voice",
        (false, false) => "session",
        (false, true) => "session-voice",
    };
    let path = hook_settings_dir()?.join(format!(
        "{HOOK_SETTINGS_PREFIX}{port}-{variant}-{safe_planner}.json"
    ));
    let mut settings =
        claude_hooks_settings(&endpoint, init_token(), &planner_id, orchestrator, voice);
    // Capture rides in the same file, so one writer owns it and the scope is this terminal.
    // `merge_hooks` refuses an unfamiliar shape rather than writing a broken file.
    let ai_port = ai_memory_port.unwrap_or(crate::ai_memory::DEFAULT_PORT);
    let ai_on = ai_memory_enabled.unwrap_or(false);
    if let Some(theirs) = crate::ai_memory::claude_hooks(&app, ai_on, ai_port) {
        if let Some(hooks) = settings
            .get_mut("hooks")
            .and_then(|value| value.as_object_mut())
        {
            if let Err(error) = crate::ai_memory_hooks::merge_hooks(hooks, &theirs) {
                eprintln!("[ai_memory] hooks not merged: {error}");
            }
        }
    }
    // With Claude usage reading on, the session's status line reports its rate limits here.
    if claude_usage.unwrap_or(false) {
        if let (Some(status_line), Some(object)) = (
            crate::statusline_bridge::status_line_setting(port, init_token()),
            settings.as_object_mut(),
        ) {
            object.insert("statusLine".to_string(), status_line);
        }
    }
    let body = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    hook_settings_files()
        .lock()
        .map_err(|_| "the agent hook settings lock is poisoned".to_string())?
        .write(&path, body.as_bytes())?;
    voice_hooked_ptys().note(&planner_id, voice);
    eprintln!(
        "[agent_events] hooks settings written to {}",
        path.display()
    );
    Ok(path.to_string_lossy().to_string())
}

/// Where the Claude hook settings go. They carry the listener token, so on Unix they live in the
/// user's own runtime folder, or a private cache folder, never in the shared temp folder, where
/// another user could read the token or plant a symlink at the predictable name (#116). Windows'
/// temp folder is already the user's own.
fn hook_settings_dir() -> Result<PathBuf, String> {
    #[cfg(unix)]
    {
        let dir = std::env::var_os("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join("alethe"))
            .or_else(|| dirs_next::cache_dir().map(|dir| dir.join("alethe").join("runtime")))
            .ok_or_else(|| "no private folder for the agent hook settings".to_string())?;
        ensure_private_dir(&dir)?;
        Ok(dir)
    }
    #[cfg(not(unix))]
    Ok(std::env::temp_dir())
}

#[cfg(unix)]
fn ensure_private_dir(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(path).map_err(|e| e.to_string())?;
    let metadata = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(format!("{} is not a private folder", path.display()));
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
        .map_err(|e| e.to_string())
}

/// Written next to its final name and moved over it, so the file is never half-written and never
/// readable by anyone else, not even for a moment.
fn write_private_file(path: &Path, body: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let parent = path
        .parent()
        .ok_or_else(|| format!("{} has no folder", path.display()))?;
    let temporary = parent.join(format!(".alethe-agent-hooks-{}.tmp", nanoid::nanoid!(12)));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options
        .open(&temporary)
        .and_then(|mut file| {
            file.write_all(body)?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(&temporary, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    written.map_err(|e| e.to_string())
}

#[cfg(test)]
mod settings_cleanup_tests {
    use super::{HookSettingsFiles, EMPTY_HOOK_SETTINGS_KEEP};
    use std::path::PathBuf;
    use std::time::{Duration, SystemTime};

    fn scratch() -> PathBuf {
        let directory =
            std::env::temp_dir().join(format!("alethe-hooks-cleanup-{}", nanoid::nanoid!(8)));
        std::fs::create_dir(&directory).unwrap();
        directory
    }

    #[test]
    fn shutdown_empties_all_owned_variants_and_preserves_other_files() {
        let directory = scratch();
        let mut files = HookSettingsFiles::default();
        let paths: Vec<_> = [
            "full-planner1.json",
            "session-planner2.json",
            "full-voice-planner1.json",
        ]
        .iter()
        .map(|name| directory.join(name))
        .collect();
        for path in &paths {
            files.write(path, b"first").unwrap();
        }
        files.write(&paths[0], b"updated").unwrap();
        assert_eq!(std::fs::read(&paths[0]).unwrap(), b"updated");
        let unrelated = directory.join("another-process.json");
        std::fs::write(&unrelated, b"keep").unwrap();
        std::fs::remove_file(&paths[1]).unwrap();

        files.cleanup().unwrap();
        files.cleanup().unwrap();

        // A session keeps the path, so the file stays, without the token.
        for path in &paths {
            assert_eq!(std::fs::read(path).unwrap(), b"{}");
        }
        assert!(files.paths.is_empty());
        assert_eq!(std::fs::read(&unrelated).unwrap(), b"keep");
        assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 4);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn cleanup_retries_failed_files_on_the_next_exit_event() {
        let directory = scratch();
        let path = directory.join("settings.json");
        let mut files = HookSettingsFiles::default();
        files.write(&path, b"settings").unwrap();
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("inside"), b"").unwrap();

        assert!(files.cleanup().is_err());
        assert!(files.paths.contains(&path));
        std::fs::remove_dir_all(&path).unwrap();
        std::fs::write(&path, b"settings").unwrap();
        files.cleanup().unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), b"{}");
        assert!(files.paths.is_empty());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn cleanup_has_nothing_to_retry_when_the_folder_is_gone() {
        let directory = scratch();
        let mut files = HookSettingsFiles::default();
        files
            .write(&directory.join("settings.json"), b"settings")
            .unwrap();
        std::fs::remove_dir_all(&directory).unwrap();

        files.cleanup().unwrap();
        assert!(files.paths.is_empty());
        assert!(!directory.exists());
    }

    #[test]
    fn start_removes_only_settings_emptied_long_ago() {
        let directory = scratch();
        let emptied = directory.join("alethe-agent-hooks-9123-full-a.json");
        let in_use = directory.join("alethe-agent-hooks-9123-session-b.json");
        let kept_files = [
            "alethe-agent-hooks-9124-full-a.json",
            "alethe-agent-hooks-9123-backup.json",
            "alethe-agent-hooks-backup.json",
            "someone-else.json",
        ]
        .map(|name| directory.join(name));
        let folder = directory.join("alethe-agent-hooks-9123-full-c.json");
        std::fs::write(&emptied, b"{}").unwrap();
        std::fs::write(&in_use, b"{\"hooks\":{}}").unwrap();
        for path in &kept_files {
            std::fs::write(path, b"{}").unwrap();
        }
        std::fs::create_dir(&folder).unwrap();
        let files = HookSettingsFiles::default();
        let kept = SystemTime::now() + EMPTY_HOOK_SETTINGS_KEEP;

        files.prune_emptied(&directory, 9123, kept - Duration::from_secs(60 * 60));
        assert!(emptied.exists());

        files.prune_emptied(&directory, 9123, kept + Duration::from_secs(60 * 60));
        assert!(!emptied.exists());
        assert!(in_use.exists() && folder.exists());
        assert!(kept_files.iter().all(|path| path.exists()));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn failed_and_late_writes_do_not_leave_untracked_settings() {
        let directory = scratch();
        let mut files = HookSettingsFiles::default();
        let missing_parent = directory.join("missing").join("settings.json");
        assert!(files.write(&missing_parent, b"settings").is_err());
        assert!(files.paths.is_empty());
        assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 0);

        files.cleanup().unwrap();
        let late = directory.join("late.json");
        assert!(files.write(&late, b"settings").is_err());
        assert!(!late.exists());
        std::fs::remove_dir(directory).unwrap();
    }
}

#[cfg(all(test, unix))]
mod private_file_tests {
    use super::{ensure_private_dir, write_private_file};
    use std::os::unix::fs::PermissionsExt;

    fn scratch(label: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("alethe-hooks-{label}-{}", nanoid::nanoid!(8)))
    }

    // The hook settings carry the listener token: only their owner may read them (#116).
    #[test]
    fn hook_settings_are_readable_only_by_their_owner() {
        let dir = scratch("private");
        ensure_private_dir(&dir).unwrap();
        let path = dir.join("settings.json");
        write_private_file(&path, b"first").unwrap();
        write_private_file(&path, b"second").unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), b"second");
        let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(&dir), 0o700);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Someone else's symlink at the folder's name must not redirect where the token is written.
    #[test]
    fn a_symlinked_hook_folder_is_refused() {
        let target = scratch("target");
        std::fs::create_dir_all(&target).unwrap();
        let link = scratch("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        assert!(ensure_private_dir(&link).is_err());
        let _ = std::fs::remove_file(&link);
        let _ = std::fs::remove_dir_all(&target);
    }
}

const CODEX_HOOKS_MARK_START: &str = "# alethe-managed-hooks-start";
const CODEX_HOOKS_MARK_END: &str = "# alethe-managed-hooks-end";

// The listener port moves between runs, so it must not reach the filename: Codex would read a
// changed command and ask to trust the hooks again. The exe path keeps dev and prod apart.
fn install_tag() -> &'static str {
    static TAG: OnceLock<String> = OnceLock::new();
    TAG.get_or_init(|| bridge_tag_for_paths(std::env::current_exe().ok().as_deref(), None))
}

fn toml_string(value: &str) -> String {
    toml_edit::Value::from(value).to_string()
}

/// Codex CLI hooks only run `command`/`commandWindows` handlers — there is no built-in http type
/// like Claude Code's, so a PowerShell forwarder is piped Codex's hook JSON on stdin. One script
/// per install, never per terminal or per port: Codex asks to trust .codex/config.toml again
/// whenever it changes, so the endpoint lives inside the script and the terminal identifies itself
/// through ALETHE_PLANNER at run time. A failed delivery still exits 0: the hooks stay in the
/// repo's config, and Codex would report a hook error for every subagent while the app is closed.
///
/// The script lives in the app's local data folder, not the temp folder, and holds neither the
/// token nor the endpoint: it reads both from `listener.json` beside it on every run (#50).
fn write_codex_hook_forwarder(dir: &Path, port: u16) -> Result<PathBuf, String> {
    write_codex_listener_file(dir, port)?;
    let script = "try {\r\n\
         \x20\x20$listener = Get-Content -Raw -ErrorAction Stop -LiteralPath (Join-Path $PSScriptRoot 'listener.json') | ConvertFrom-Json\r\n\
         } catch {\r\n\
         \x20\x20[Console]::Error.WriteLine('[alethe-hook] __BRAND__ is not running: ' + $_.Exception.Message)\r\n\
         \x20\x20exit 0\r\n\
         }\r\n\
         $body = [Console]::In.ReadToEnd()\r\n\
         $planner = $env:ALETHE_PLANNER\r\n\
         $uri = $listener.endpoint + '/hook'\r\n\
         $headers = @{ 'X-Alethe-Token' = $listener.token; 'X-Alethe-Planner' = $planner; 'X-Alethe-Agent' = 'codex' }\r\n\
         for ($attempt = 0; $attempt -lt 3; $attempt++) {\r\n\
         \x20\x20try {\r\n\
         \x20\x20\x20\x20Invoke-RestMethod -Uri $uri -Method Post -Body $body -ContentType 'application/json' -Headers $headers | Out-Null\r\n\
         \x20\x20\x20\x20exit 0\r\n\
         \x20\x20} catch {\r\n\
         \x20\x20\x20\x20if ($attempt -eq 2) {\r\n\
         \x20\x20\x20\x20\x20\x20[Console]::Error.WriteLine('[alethe-hook] request failed: ' + $_.Exception.Message)\r\n\
         \x20\x20\x20\x20\x20\x20exit 0\r\n\
         \x20\x20\x20\x20}\r\n\
         \x20\x20\x20\x20Start-Sleep -Milliseconds 200\r\n\
         \x20\x20}\r\n\
         }\r\n";
    let name = format!("{CODEX_HOOK_FORWARDER}{}.ps1", install_tag());
    let path = dir.join(&name);
    let script = script.replace("__BRAND__", crate::brand::NAME);
    std::fs::write(&path, script).map_err(|e| format!("write_failed:{e}"))?;
    // Copies earlier versions left in the temp folder still carry a token.
    let _ = std::fs::remove_file(std::env::temp_dir().join(name));
    Ok(path)
}

/// Where the Codex forwarder and bridge live: the app's local data folder (one per install, so dev
/// and prod stay apart), never the temp folder, which cleaners empty under a live config.
fn codex_scripts_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("codex");
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir_failed:{e}"))?;
    Ok(dir)
}

/// The endpoint and token of this run, read by the Codex scripts at run time. Written whole through
/// a temporary file, so a script never reads half of it.
fn write_codex_listener_file(dir: &Path, port: u16) -> Result<(), String> {
    let body = serde_json::json!({ "endpoint": listener_endpoint(port), "token": init_token() });
    let path = dir.join("listener.json");
    let tmp = dir.join("listener.json.tmp");
    std::fs::write(&tmp, body.to_string()).map_err(|e| format!("write_failed:{e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("write_failed:{e}"))
}

/// The in-repo Codex config the planner blocks live in, as an `info/exclude` pattern.
pub(crate) const CODEX_PROJECT_CONFIG: &str = "/.codex/config.toml";

const CODEX_MCP_MARK_START: &str = "# alethe-managed-mcp-start";
const CODEX_MCP_MARK_END: &str = "# alethe-managed-mcp-end";

const INSTANCE_ENV: &str = "ALETHE_INSTANCE";
const PLANNER_ENV: &str = "ALETHE_PLANNER";
const CODEX_MCP_BRIDGE_FILE: &str = "alethe-codex-mcp-bridge.ps1";
const CODEX_MCP_DEFAULT_FILE: &str = "alethe-codex-mcp-default.txt";

fn codex_mcp_endpoint_file(tag: &str) -> String {
    format!("alethe-codex-mcp-{tag}.json")
}

fn codex_mcp_bridge_script() -> String {
    CODEX_MCP_BRIDGE_SCRIPT.replace("__BRAND__", crate::brand::NAME)
}

// Must stay ASCII: Windows PowerShell 5.1 reads a BOM-less script in the ANSI code page.
const CODEX_MCP_BRIDGE_SCRIPT: &str = r#"$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
try { [Console]::InputEncoding = $utf8 } catch {}
try { [Console]::OutputEncoding = $utf8 } catch {}
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$stdout = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$stdout.NewLine = "`n"
$planner = $env:ALETHE_PLANNER
$here = $PSScriptRoot

function Send-Message([string]$json) {
  $stdout.WriteLine($json)
  $stdout.Flush()
}

function Send-RpcError($id, [int]$code, [string]$message) {
  if ($null -eq $id) { return }
  Send-Message ('{"jsonrpc":"2.0","id":' + $id + ',"error":{"code":' + $code + ',"message":' + (ConvertTo-Json -InputObject $message -Compress) + '}}')
}

function Get-Endpoint {
  $tag = $env:ALETHE_INSTANCE
  if ($tag -notmatch '^[0-9a-f]{8}$') {
    $tag = [IO.File]::ReadAllText((Join-Path $here 'alethe-codex-mcp-default.txt')).Trim()
  }
  [IO.File]::ReadAllText((Join-Path $here ('alethe-codex-mcp-' + $tag + '.json')), $utf8) | ConvertFrom-Json
}

function Send-LocalAnswer($id, $msg, [string]$method) {
  if ($null -eq $id) { return }
  if ($method -eq 'initialize') {
    $version = '2025-06-18'
    if ($msg.params -and $msg.params.protocolVersion) { $version = [string]$msg.params.protocolVersion }
    Send-Message ('{"jsonrpc":"2.0","id":' + $id + ',"result":{"protocolVersion":' + (ConvertTo-Json -InputObject $version -Compress) + ',"capabilities":{"tools":{}},"serverInfo":{"name":"onetho","version":"1"}}}')
  } elseif ($method -eq 'tools/list') {
    Send-Message ('{"jsonrpc":"2.0","id":' + $id + ',"result":{"tools":[]}}')
  } elseif ($method -eq 'ping') {
    Send-Message ('{"jsonrpc":"2.0","id":' + $id + ',"result":{}}')
  } else {
    Send-RpcError $id -32601 'Onetho planner tools are only available in a planner terminal opened by Onetho.'
  }
}

while ($true) {
  $line = $stdin.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $id = $null
  $msg = $null
  $method = ''
  try {
    $msg = ConvertFrom-Json -InputObject $line
    if ($msg.PSObject.Properties['id'] -and $null -ne $msg.id) { $id = ConvertTo-Json -InputObject $msg.id -Compress }
    $method = [string]$msg.method
  } catch {}
  if (-not $planner) {
    Send-LocalAnswer $id $msg $method
    continue
  }
  try {
    $endpoint = Get-Endpoint
  } catch {
    $reason = '__BRAND__ planner endpoint not found; reopen this Codex terminal from __BRAND__: ' + $_.Exception.Message
    [Console]::Error.WriteLine('[alethe-mcp] ' + $reason)
    Send-RpcError $id -32000 $reason
    continue
  }
  try {
    $req = [System.Net.HttpWebRequest]::Create('http://127.0.0.1:' + $endpoint.port + '/mcp')
    $req.Method = 'POST'
    $req.Proxy = $null
    $req.Timeout = 900000
    $req.ReadWriteTimeout = 900000
    $req.ContentType = 'application/json; charset=utf-8'
    $req.Accept = 'application/json'
    $req.Headers.Add('X-Alethe-Token', [string]$endpoint.token)
    $req.Headers.Add('X-Alethe-Planner', $planner)
    $bytes = $utf8.GetBytes($line)
    $req.ContentLength = $bytes.Length
    $requestStream = $req.GetRequestStream()
    $requestStream.Write($bytes, 0, $bytes.Length)
    $requestStream.Close()
    $resp = $req.GetResponse()
    try {
      $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), $utf8)
      $text = $reader.ReadToEnd()
    } finally {
      $resp.Close()
    }
    if (-not [string]::IsNullOrWhiteSpace($text)) { Send-Message $text.Trim() }
  } catch {
    $status = 0
    $webError = $_.Exception
    while ($webError -and -not ($webError -is [System.Net.WebException])) { $webError = $webError.InnerException }
    if ($webError -and $webError.Response) {
      $status = [int]$webError.Response.StatusCode
      $webError.Response.Close()
    }
    if ($status -eq 401) {
      $reason = '__BRAND__ rejected this planner token. Another __BRAND__ instance (for example a dev build next to the installed app) owns this repository''s Codex planner config; reopen this Codex terminal from the __BRAND__ window that should run it.'
    } elseif ($status -ne 0) {
      $reason = '__BRAND__ answered HTTP ' + $status + ' to the planner request.'
    } else {
      $reason = '__BRAND__ is not reachable on port ' + $endpoint.port + ': ' + $_.Exception.Message
    }
    [Console]::Error.WriteLine('[alethe-mcp] ' + $reason)
    Send-RpcError $id -32000 $reason
  }
}
"#;

fn write_file_if_changed(path: &Path, contents: &[u8]) -> Result<(), String> {
    if std::fs::read(path).is_ok_and(|current| current == contents) {
        return Ok(());
    }
    let staging = path.with_extension(format!("tmp-{}", nanoid::nanoid!(6)));
    std::fs::write(&staging, contents).map_err(|e| format!("write_failed:{e}"))?;
    std::fs::rename(&staging, path).map_err(|e| {
        let _ = std::fs::remove_file(&staging);
        format!("write_failed:{e}")
    })
}

/// Codex's MCP client only declares servers via `command`/`args` (stdio), unlike Claude Code's
/// remote `http` support — this script bridges stdin/stdout JSON-RPC to Alethe's `/mcp` endpoint.
/// It holds neither the token nor the endpoint: each request reads them from this instance's
/// endpoint file beside it, so a bridge that outlives an app restart picks up the new run.
fn write_codex_mcp_bridge(
    dir: &Path,
    tag: &str,
    port: u16,
    token: &str,
) -> Result<PathBuf, String> {
    let endpoint = serde_json::json!({ "port": port, "token": token }).to_string();
    write_file_if_changed(&dir.join(codex_mcp_endpoint_file(tag)), endpoint.as_bytes())?;
    write_file_if_changed(&dir.join(CODEX_MCP_DEFAULT_FILE), tag.as_bytes())?;
    let path = dir.join(CODEX_MCP_BRIDGE_FILE);
    write_file_if_changed(&path, codex_mcp_bridge_script().as_bytes())?;
    let _ = std::fs::remove_file(dir.join(format!("alethe-codex-mcp-bridge-{tag}.ps1")));
    Ok(path)
}

/// Where the Codex MCP bridge lives. Unlike the hook forwarder, one folder for every install: the
/// repository's config names a single script, and each terminal picks its own instance's endpoint
/// through ALETHE_INSTANCE, so a dev build and the installed app can both run planners in one
/// repository. Never the temp folder, which cleaners empty under a live config (#50).
fn codex_mcp_shared_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .local_data_dir()
        .map_err(|error| error.to_string())?
        .join("onetho-shared")
        .join("codex");
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir_failed:{e}"))?;
    Ok(dir)
}

fn codex_mcp_server_block(script_path: &Path) -> String {
    let script_toml = toml_string(&script_path.to_string_lossy());
    let server = crate::orchestrator_core::MCP_SERVER_NAME;
    format!(
        "\n{CODEX_MCP_MARK_START}\n[mcp_servers.{server}]\ncommand = \"powershell.exe\"\nargs = [\"-NoProfile\", \"-ExecutionPolicy\", \"Bypass\", \"-File\", {script_toml}]\nenv_vars = [\"{PLANNER_ENV}\", \"{INSTANCE_ENV}\"]\n{CODEX_MCP_MARK_END}\n",
    )
}

fn codex_mcp_config_write_inner(
    dir: &Path,
    repo: String,
    _planner_id: String,
) -> Result<(), String> {
    let port = wait_for_listener_port()
        .ok_or_else(|| "the agent listener is not available yet".to_string())?;
    let script_path = write_codex_mcp_bridge(dir, install_tag(), port, init_token())?;

    let root = crate::git_control::repository_root(&repo)?;
    let codex_dir = root.join(".codex");
    std::fs::create_dir_all(&codex_dir).map_err(|e| format!("mkdir_failed:{e}"))?;
    let path = codex_dir.join("config.toml");

    let existing = if path.is_file() {
        std::fs::read_to_string(&path).map_err(|e| format!("read_failed:{e}"))?
    } else {
        String::new()
    };

    let body = update_codex_mcp_config(&existing, &script_path)?;

    // Keep the generated project config out of the repository's status.
    let _ = crate::orchestrator_core::exclude_locally(&root, CODEX_PROJECT_CONFIG);
    std::fs::write(&path, body).map_err(|e| format!("write_failed:{e}"))
}

fn update_codex_mcp_config(existing: &str, script_path: &Path) -> Result<String, String> {
    let mut kept_lines: Vec<&str> = Vec::new();
    let mut skipping = false;
    for line in existing.lines() {
        let trimmed = line.trim();
        if trimmed == CODEX_MCP_MARK_START {
            skipping = true;
            continue;
        }
        if trimmed == CODEX_MCP_MARK_END {
            skipping = false;
            continue;
        }
        if !skipping {
            kept_lines.push(line);
        }
    }
    let kept = kept_lines.join("\n");
    let config = kept
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| "invalid Codex project configuration".to_string())?;
    let server = crate::orchestrator_core::MCP_SERVER_NAME;
    if config
        .get("mcp_servers")
        .and_then(|servers| servers.get(server))
        .is_some()
    {
        return Err(format!("the Codex MCP server '{server}' is already configured outside Onetho's managed block"));
    }

    let mut body = kept.trim_end_matches('\n').to_string();
    body.push_str(&codex_mcp_server_block(script_path));
    Ok(body)
}

/// Writes the `[mcp_servers.onetho]` section, replacing only the existing managed block, and
/// registers the terminal as an orchestrator planner.
#[tauri::command]
pub async fn codex_mcp_config_write(
    app: tauri::AppHandle,
    repo: String,
    planner_id: String,
    planner_label: String,
    planner_agent: String,
) -> Result<(), String> {
    let state = app.state::<crate::orchestrator::OrchestratorState>();
    state
        .core()
        .register_planner(crate::orchestrator_core::Planner {
            id: planner_id.clone(),
            label: planner_label,
            agent: planner_agent,
            cwd: Some(repo.clone()),
        });
    // The per-install bridge earlier versions wrote; the config now names the shared one.
    if let Ok(legacy) = codex_scripts_dir(&app) {
        let _ = std::fs::remove_file(legacy.join(format!("alethe-codex-mcp-bridge-{}.ps1", install_tag())));
    }
    let dir = codex_mcp_shared_dir(&app)?;
    run_blocking("codex_mcp_config_write", move || {
        codex_mcp_config_write_inner(&dir, repo, planner_id)
    })
    .await
}

/// Project Grok MCP file Onetho merges the planner bridge into (`<repo>/.grok/config.toml`).
pub(crate) const GROK_PROJECT_CONFIG: &str = "/.grok/config.toml";
pub(crate) static GROK_PROJECT_CONFIG_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn safe_planner_file_id(planner_id: &str) -> String {
    planner_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn cursor_server_is_onetho_managed(server: &serde_json::Value) -> bool {
    let command = server.get("command").and_then(|value| value.as_str());
    if command != Some("powershell.exe") && command != Some("powershell") {
        return false;
    }
    server
        .get("args")
        .and_then(|value| value.as_array())
        .is_some_and(|args| {
            args.iter().filter_map(|value| value.as_str()).any(|arg| {
                arg.contains("onetho-mcp-") || arg.contains("alethe-codex-mcp-bridge")
            })
        })
}

/// A tiny PowerShell wrapper that pins `ALETHE_PLANNER` / `ALETHE_INSTANCE` before the shared
/// stdio bridge runs. Cursor and Grok MCP clients often spawn stdio servers with a whitelisted
/// environment, so the planner id must live in the script (or in config `env`) rather than relying
/// on inheritance from the pane. One wrapper per planner keeps concurrent panes attributed correctly
/// even when the project config entry is overwritten by a later spawn.
fn write_planner_mcp_wrapper(
    dir: &Path,
    planner_id: &str,
    bridge_path: &Path,
) -> Result<PathBuf, String> {
    if !planner_id_is_header_safe(planner_id) {
        return Err("planner id has characters the MCP bridge cannot carry".to_string());
    }
    let wrappers = dir.join("planner-wrappers");
    std::fs::create_dir_all(&wrappers).map_err(|e| format!("mkdir_failed:{e}"))?;
    let path = wrappers.join(format!(
        "onetho-mcp-{}.ps1",
        safe_planner_file_id(planner_id)
    ));
    let bridge = bridge_path.to_string_lossy().replace('\'', "''");
    let instance = install_tag();
    let body = format!(
        "$ErrorActionPreference = 'Stop'\r\n\
         $env:ALETHE_PLANNER = '{planner_id}'\r\n\
         $env:ALETHE_INSTANCE = '{instance}'\r\n\
         & '{bridge}'\r\n"
    );
    write_file_if_changed(&path, body.as_bytes())?;
    Ok(path)
}

fn cursor_mcp_server_value(wrapper_path: &Path) -> serde_json::Value {
    serde_json::json!({
        "command": "powershell.exe",
        "args": [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            wrapper_path.to_string_lossy().to_string()
        ]
    })
}

fn update_cursor_mcp_config(existing: &str, wrapper_path: &Path) -> Result<String, String> {
    let server = crate::orchestrator_core::MCP_SERVER_NAME;
    let mut root: serde_json::Value = if existing.trim().is_empty() {
        serde_json::json!({ "mcpServers": {} })
    } else {
        serde_json::from_str(existing.trim_start_matches('\u{feff}'))
            .map_err(|_| "invalid Cursor MCP configuration".to_string())?
    };
    let servers = root
        .as_object_mut()
        .ok_or_else(|| "invalid Cursor MCP configuration".to_string())?
        .entry("mcpServers")
        .or_insert_with(|| serde_json::json!({}));
    let map = servers
        .as_object_mut()
        .ok_or_else(|| "invalid Cursor MCP mcpServers map".to_string())?;
    if let Some(existing_server) = map.get(server) {
        if !cursor_server_is_onetho_managed(existing_server) {
            return Err(format!(
                "the Cursor MCP server '{server}' is already configured outside Onetho's managed entry"
            ));
        }
    }
    map.insert(server.to_string(), cursor_mcp_server_value(wrapper_path));
    serde_json::to_string_pretty(&root).map_err(|error| error.to_string())
}

fn cursor_mcp_config_write_inner(
    dir: &Path,
    repo: String,
    planner_id: String,
) -> Result<(), String> {
    let port = wait_for_listener_port()
        .ok_or_else(|| "the agent listener is not available yet".to_string())?;
    let bridge_path = write_codex_mcp_bridge(dir, install_tag(), port, init_token())?;
    let wrapper_path = write_planner_mcp_wrapper(dir, &planner_id, &bridge_path)?;

    let root = crate::git_control::repository_root(&repo)?;
    let cursor_dir = root.join(".cursor");
    std::fs::create_dir_all(&cursor_dir).map_err(|e| format!("mkdir_failed:{e}"))?;
    let path = cursor_dir.join("mcp.json");
    let existing = if path.is_file() {
        std::fs::read_to_string(&path).map_err(|e| format!("read_failed:{e}"))?
    } else {
        String::new()
    };
    let body = update_cursor_mcp_config(&existing, &wrapper_path)?;
    std::fs::write(&path, body).map_err(|e| format!("write_failed:{e}"))
}

/// Registers this Cursor terminal as an orchestrator planner via the shared stdio→HTTP bridge,
/// writing a managed `onetho` entry into the project's `.cursor/mcp.json`.
#[tauri::command]
pub async fn cursor_mcp_config_write(
    app: tauri::AppHandle,
    repo: String,
    planner_id: String,
    planner_label: String,
    planner_agent: String,
) -> Result<(), String> {
    let state = app.state::<crate::orchestrator::OrchestratorState>();
    state
        .core()
        .register_planner(crate::orchestrator_core::Planner {
            id: planner_id.clone(),
            label: planner_label,
            agent: planner_agent,
            cwd: Some(repo.clone()),
        });
    let dir = codex_mcp_shared_dir(&app)?;
    run_blocking("cursor_mcp_config_write", move || {
        cursor_mcp_config_write_inner(&dir, repo, planner_id)
    })
    .await
}

fn grok_mcp_server_block(wrapper_path: &Path) -> String {
    let script_toml = toml_string(&wrapper_path.to_string_lossy());
    let server = crate::orchestrator_core::MCP_SERVER_NAME;
    format!(
        "\n{CODEX_MCP_MARK_START}\n[mcp_servers.{server}]\ncommand = \"powershell.exe\"\nargs = [\"-NoProfile\", \"-ExecutionPolicy\", \"Bypass\", \"-File\", {script_toml}]\n{CODEX_MCP_MARK_END}\n",
    )
}

fn update_grok_mcp_config(existing: &str, wrapper_path: &Path) -> Result<String, String> {
    let mut kept_lines: Vec<&str> = Vec::new();
    let mut skipping = false;
    for line in existing.lines() {
        let trimmed = line.trim();
        if trimmed == CODEX_MCP_MARK_START {
            skipping = true;
            continue;
        }
        if trimmed == CODEX_MCP_MARK_END {
            skipping = false;
            continue;
        }
        if !skipping {
            kept_lines.push(line);
        }
    }
    let kept = kept_lines.join("\n");
    let config = kept
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| "invalid Grok project configuration".to_string())?;
    let server = crate::orchestrator_core::MCP_SERVER_NAME;
    if config
        .get("mcp_servers")
        .and_then(|servers| servers.get(server))
        .is_some()
    {
        return Err(format!(
            "the Grok MCP server '{server}' is already configured outside Onetho's managed block"
        ));
    }

    let mut body = kept.trim_end_matches('\n').to_string();
    body.push_str(&grok_mcp_server_block(wrapper_path));
    Ok(body)
}

fn grok_mcp_config_write_inner(
    dir: &Path,
    repo: String,
    planner_id: String,
) -> Result<(), String> {
    let port = wait_for_listener_port()
        .ok_or_else(|| "the agent listener is not available yet".to_string())?;
    let bridge_path = write_codex_mcp_bridge(dir, install_tag(), port, init_token())?;
    let wrapper_path = write_planner_mcp_wrapper(dir, &planner_id, &bridge_path)?;

    let root = crate::git_control::repository_root(&repo)?;
    let _guard = GROK_PROJECT_CONFIG_LOCK
        .lock()
        .map_err(|_| "Grok project configuration unavailable.")?;
    let grok_dir = root.join(".grok");
    std::fs::create_dir_all(&grok_dir).map_err(|e| format!("mkdir_failed:{e}"))?;
    let path = grok_dir.join("config.toml");
    let existing = if path.is_file() {
        std::fs::read_to_string(&path).map_err(|e| format!("read_failed:{e}"))?
    } else {
        String::new()
    };
    let body = update_grok_mcp_config(&existing, &wrapper_path)?;
    let _ = crate::orchestrator_core::exclude_locally(&root, GROK_PROJECT_CONFIG);
    std::fs::write(&path, body).map_err(|e| format!("write_failed:{e}"))
}

/// Registers this Grok Build terminal as an orchestrator planner via the shared stdio→HTTP bridge,
/// writing a managed `onetho` entry into the project's `.grok/config.toml`.
#[tauri::command]
pub async fn grok_mcp_config_write(
    app: tauri::AppHandle,
    repo: String,
    planner_id: String,
    planner_label: String,
    planner_agent: String,
) -> Result<(), String> {
    let state = app.state::<crate::orchestrator::OrchestratorState>();
    state
        .core()
        .register_planner(crate::orchestrator_core::Planner {
            id: planner_id.clone(),
            label: planner_label,
            agent: planner_agent,
            cwd: Some(repo.clone()),
        });
    let dir = codex_mcp_shared_dir(&app)?;
    run_blocking("grok_mcp_config_write", move || {
        grok_mcp_config_write_inner(&dir, repo, planner_id)
    })
    .await
}

const CODEX_HOOK_FORWARDER: &str = "alethe-codex-hook-forward-";

struct TomlSection<'a> {
    header: Option<&'a str>,
    lines: Vec<&'a str>,
}

fn split_toml_sections(body: &str) -> Vec<TomlSection<'_>> {
    let mut sections = vec![TomlSection {
        header: None,
        lines: Vec::new(),
    }];
    for line in body.lines() {
        if !line.trim_start().starts_with('[') {
            sections.last_mut().expect("one section").lines.push(line);
            continue;
        }
        let current = sections.last_mut().expect("one section");
        let mut carried = Vec::new();
        if current.header.is_some() {
            let content_end = current
                .lines
                .iter()
                .rposition(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
                .map_or(0, |index| index + 1);
            if let Some(comment_start) = current.lines[content_end..]
                .iter()
                .position(|l| l.trim_start().starts_with('#'))
            {
                carried = current.lines.split_off(content_end + comment_start);
            }
        }
        carried.push(line);
        sections.push(TomlSection {
            header: Some(line.trim()),
            lines: carried,
        });
    }
    sections
}

// Releases before the managed markers appended a fresh hooks block on every Codex launch.
fn strip_legacy_codex_hooks(body: &str) -> String {
    let sections = split_toml_sections(body);
    let mut kept: Vec<&str> = Vec::new();
    let mut dropped = false;
    let mut index = 0;
    while index < sections.len() {
        let event = sections[index]
            .header
            .and_then(|header| header.strip_prefix("[[hooks."))
            .and_then(|rest| rest.strip_suffix("]]"))
            .filter(|event| !event.contains('.'));
        let Some(event) = event else {
            kept.extend(&sections[index].lines);
            index += 1;
            continue;
        };
        let handler_header = format!("[[hooks.{event}.hooks]]");
        let group_end = sections[index + 1..]
            .iter()
            .position(|section| {
                !section
                    .header
                    .is_some_and(|header| header.starts_with(&format!("[[hooks.{event}.")))
            })
            .map_or(sections.len(), |offset| index + 1 + offset);
        let handlers: Vec<&TomlSection> = sections[index + 1..group_end]
            .iter()
            .filter(|section| section.header == Some(handler_header.as_str()))
            .collect();
        let legacy = !handlers.is_empty()
            && handlers.iter().all(|section| {
                section
                    .lines
                    .iter()
                    .any(|l| l.contains(CODEX_HOOK_FORWARDER))
            });
        if legacy {
            dropped = true;
        } else {
            for section in &sections[index..group_end] {
                kept.extend(&section.lines);
            }
        }
        index = group_end;
    }
    let mut output = kept.join("\n");
    if dropped {
        while output.contains("\n\n\n") {
            output = output.replace("\n\n\n", "\n\n");
        }
    }
    output
}

fn codex_hooks_config_write_inner(
    dir: &Path,
    repo: String,
    _planner_id: String,
) -> Result<(), String> {
    let port = wait_for_listener_port()
        .ok_or_else(|| "the agent listener is not available yet".to_string())?;
    let script_path = write_codex_hook_forwarder(dir, port)?;

    let root = crate::git_control::repository_root(&repo)?;
    let codex_dir = root.join(".codex");
    std::fs::create_dir_all(&codex_dir).map_err(|e| format!("mkdir_failed:{e}"))?;
    let path = codex_dir.join("config.toml");

    let existing = if path.is_file() {
        std::fs::read_to_string(&path).map_err(|e| format!("read_failed:{e}"))?
    } else {
        String::new()
    };

    let mut kept_lines: Vec<&str> = Vec::new();
    let mut skipping = false;
    for line in existing.lines() {
        let trimmed = line.trim();
        if trimmed == CODEX_HOOKS_MARK_START {
            skipping = true;
            continue;
        }
        if trimmed == CODEX_HOOKS_MARK_END {
            skipping = false;
            continue;
        }
        if !skipping {
            kept_lines.push(line);
        }
    }
    let mut body = strip_legacy_codex_hooks(&kept_lines.join("\n"));
    if !body.is_empty() && !body.ends_with('\n') {
        body.push('\n');
    }

    let command_toml = format!(
        "powershell.exe -NoProfile -ExecutionPolicy Bypass -File \"{script_path}\"",
        script_path = script_path.to_string_lossy()
    );
    let mut block = String::new();
    block.push_str(&format!("\n{CODEX_HOOKS_MARK_START}\n"));
    for event in ["SubagentStart", "SubagentStop"] {
        block.push_str(&format!(
            "[[hooks.{event}]]\nmatcher = \".*\"\n\n[[hooks.{event}.hooks]]\ntype = \"command\"\ncommand = \"true\"\ncommandWindows = '{command_toml}'\ntimeout = 5\n\n",
        ));
    }
    block.push_str(&format!("{CODEX_HOOKS_MARK_END}\n"));
    body.push_str(&block);

    let _ = crate::orchestrator_core::exclude_locally(&root, CODEX_PROJECT_CONFIG);
    std::fs::write(&path, body).map_err(|e| format!("write_failed:{e}"))
}

/// Writes (idempotently, replacing its own prior block) the `[hooks]` section that reports this
/// Codex terminal's own subagents back to Alethe, tagged with `planner_id` so the orchestrator
/// canvas can hang them off the terminal that spawned them.
#[tauri::command]
pub async fn codex_hooks_config_write(
    app: tauri::AppHandle,
    repo: String,
    planner_id: String,
) -> Result<(), String> {
    let dir = codex_scripts_dir(&app)?;
    run_blocking("codex_hooks_config_write", move || {
        codex_hooks_config_write_inner(&dir, repo, planner_id)
    })
    .await
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HookRoute {
    BridgeProof,
    Mcp,
    Planner,
    Spawn,
    Codex,
    OpenCodeStatus,
    Hook,
    UsageClaude,
    WorkerInbox,
    WorkerWait,
    WorkerAsk,
}

fn hook_route(method: &tiny_http::Method, url: &str) -> Result<HookRoute, u16> {
    if method != &tiny_http::Method::Post {
        return Err(405);
    }
    match url {
        bridge_proof::ROUTE => Ok(HookRoute::BridgeProof),
        "/mcp" => Ok(HookRoute::Mcp),
        "/planner" => Ok(HookRoute::Planner),
        "/spawn" => Ok(HookRoute::Spawn),
        "/codex" => Ok(HookRoute::Codex),
        "/opencode-status" => Ok(HookRoute::OpenCodeStatus),
        "/hook" => Ok(HookRoute::Hook),
        "/usage/claude" => Ok(HookRoute::UsageClaude),
        "/worker-inbox" => Ok(HookRoute::WorkerInbox),
        "/worker-wait" => Ok(HookRoute::WorkerWait),
        "/worker-ask" => Ok(HookRoute::WorkerAsk),
        _ => Err(404),
    }
}

fn job_token(request: &tiny_http::Request) -> Option<String> {
    request
        .headers()
        .iter()
        .find(|header| header.field.equiv("X-Onetho-Job"))
        .map(|header| header.value.as_str().to_string())
        .filter(|token| !token.is_empty())
}

fn wait_token(request: &tiny_http::Request) -> Option<String> {
    request
        .headers()
        .iter()
        .find(|header| header.field.equiv("X-Onetho-Wait"))
        .map(|header| header.value.as_str().to_string())
        .filter(|token| !token.is_empty())
}

fn accept_hook_request(request: tiny_http::Request) -> Option<(tiny_http::Request, HookRoute)> {
    let route = match hook_route(request.method(), request.url()) {
        Ok(route) => route,
        Err(status) => {
            let _ = request.respond(tiny_http::Response::empty(status));
            return None;
        }
    };
    if route == HookRoute::BridgeProof {
        bridge_proof::answer(request, init_token());
        return None;
    }
    // The general token opens neither worker route. A job token or a wait token opens only its own.
    let allowed = match route {
        HookRoute::WorkerInbox | HookRoute::WorkerAsk => job_token(&request).is_some(),
        HookRoute::WorkerWait => wait_token(&request).is_some(),
        _ => check_token(&request),
    };
    if !allowed {
        let _ = request.respond(tiny_http::Response::empty(401));
        return None;
    }
    Some((request, route))
}

fn hook_field<'a>(payload: &'a serde_json::Value, snake: &str, camel: &str) -> Option<&'a str> {
    payload
        .get(snake)
        .and_then(serde_json::Value::as_str)
        .or_else(|| payload.get(camel).and_then(serde_json::Value::as_str))
        .filter(|value| !value.is_empty())
}

fn answer_planner(
    core: &crate::orchestrator_core::Core,
    request: tiny_http::Request,
    body: &str,
    restore: impl FnOnce(),
) {
    if !core.settings_applied() {
        let _ = request.respond(tiny_http::Response::empty(503));
        return;
    }
    if !core.external_enabled() {
        let _ = request.respond(tiny_http::Response::empty(403));
        return;
    }
    let status = match serde_json::from_str::<crate::orchestrator_core::Planner>(body) {
        Ok(planner) => {
            restore();
            match core.register_external_planner(planner) {
                Ok(()) => 200,
                Err(crate::orchestrator_core::EXTERNAL_ORCHESTRATION_DISABLED) => 403,
                Err(_) => 400,
            }
        }
        Err(_) => 400,
    };
    let _ = request.respond(tiny_http::Response::empty(status));
}

fn answer_mcp(
    core: &crate::orchestrator_core::Core,
    request: tiny_http::Request,
    body: &str,
    planner: Option<&str>,
    handle: impl FnOnce() -> Option<String>,
) {
    if planner.is_some_and(|id| id.starts_with("session-"))
        && serde_json::from_str::<serde_json::Value>(body)
            .is_ok_and(|message| message["method"] == "tools/call")
    {
        if !core.settings_applied() {
            let _ = request.respond(tiny_http::Response::empty(503));
            return;
        }
        if !core.external_enabled() {
            let _ = request.respond(tiny_http::Response::empty(403));
            return;
        }
    }
    match handle() {
        Some(payload) => {
            let header = tiny_http::Header::from_bytes(
                "Content-Type",
                "application/json; charset=utf-8",
            )
            .expect("static header");
            let _ = request.respond(tiny_http::Response::from_string(payload).with_header(header));
        }
        None => {
            let _ = request.respond(tiny_http::Response::empty(202));
        }
    }
}

const WAIT_HEARTBEAT: Duration = Duration::from_secs(15);

/// Holds the wait open, writing a heartbeat until there is news or nothing left to wait for.
/// The core lock is not held while the connection is written.
fn answer_worker_wait(
    core: &crate::orchestrator_core::Core,
    request: tiny_http::Request,
    token: &str,
) {
    if core.planner_for_wait(token).is_none() {
        let _ = request.respond(tiny_http::Response::empty(401));
        return;
    }
    let mut writer = request.into_writer();
    let head =
        "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n";
    if writer
        .write_all(head.as_bytes())
        .and_then(|()| writer.flush())
        .is_err()
    {
        return;
    }
    loop {
        match core.wait_for_planner_news(token, WAIT_HEARTBEAT) {
            Err(_) => return,
            Ok(crate::orchestrator_core::PlannerWait::Idle) => {
                if writer
                    .write_all(b"alive\n")
                    .and_then(|()| writer.flush())
                    .is_err()
                {
                    return;
                }
            }
            Ok(crate::orchestrator_core::PlannerWait::Nothing) => {
                let _ = writer
                    .write_all(b"Nothing to wait for.\n")
                    .and_then(|()| writer.flush());
                return;
            }
            Ok(crate::orchestrator_core::PlannerWait::News(jobs)) => {
                let mut body = String::new();
                for (id, status) in jobs {
                    body.push_str(&id);
                    body.push(' ');
                    body.push_str(&status);
                    body.push('\n');
                }
                body.push_str("Read the result with oc_check.\n");
                let _ = writer
                    .write_all(body.as_bytes())
                    .and_then(|()| writer.flush());
                return;
            }
        }
    }
}

/// Holds the ask open until the planner answers. The core lock is not held while writing.
fn answer_worker_ask(
    core: &crate::orchestrator_core::Core,
    request: tiny_http::Request,
    body: &str,
    token: &str,
) {
    if !core.worker_ask_token_known(token) {
        let _ = request.respond(tiny_http::Response::empty(401));
        return;
    }
    let payload = serde_json::from_str::<serde_json::Value>(body).unwrap_or_default();
    let field = |name: &str| payload.get(name).and_then(serde_json::Value::as_str);
    // Writing to a command its shell has just killed still succeeds, so only the command itself can
    // say that the answer arrived.
    if let Some(question_id) = field("received") {
        core.confirm_worker_ask(token, question_id);
        let _ = request.respond(tiny_http::Response::empty(200));
        return;
    }
    let started = match core.begin_worker_ask(token, field("question")) {
        Ok(started) => started,
        Err(reason) => {
            let response =
                tiny_http::Response::from_string(format!("{reason}\n")).with_status_code(409);
            let _ = request.respond(response);
            return;
        }
    };
    let (question_id, waiter, ready) = match started {
        crate::orchestrator_core::AskStart::Ready { question_id, text } => {
            (question_id, 0, Some(text))
        }
        crate::orchestrator_core::AskStart::Waiting {
            question_id,
            waiter,
        } => (question_id, waiter, None),
    };
    let mut writer = request.into_writer();
    let head =
        "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n";
    if writer
        .write_all(head.as_bytes())
        .and_then(|()| writer.flush())
        .is_err()
    {
        return;
    }
    let answer = |text: String| format!("answer {} {question_id}\n{text}", text.len());
    if let Some(text) = ready {
        let _ = writer
            .write_all(answer(text).as_bytes())
            .and_then(|()| writer.flush());
        return;
    }
    loop {
        match core.wait_worker_ask(token, &question_id, waiter, WAIT_HEARTBEAT) {
            crate::orchestrator_core::AskWait::Idle => {
                if writer
                    .write_all(b"alive\n")
                    .and_then(|()| writer.flush())
                    .is_err()
                {
                    return;
                }
            }
            crate::orchestrator_core::AskWait::Answer(text) => {
                let _ = writer
                    .write_all(answer(text).as_bytes())
                    .and_then(|()| writer.flush());
                return;
            }
            crate::orchestrator_core::AskWait::Gone => {
                let _ = writer.write_all(b"gone\n").and_then(|()| writer.flush());
                return;
            }
        }
    }
}

/// Answers one worker hook. The body and the message text are not logged.
fn answer_worker_inbox(
    core: &crate::orchestrator_core::Core,
    request: tiny_http::Request,
    body: &str,
    token: &str,
) {
    let payload = serde_json::from_str::<serde_json::Value>(body).ok();
    // Claude names events in CamelCase and Grok in snake_case; both read the first in the answer.
    let event = match payload
        .as_ref()
        .and_then(|payload| hook_field(payload, "hook_event_name", "hookEventName"))
    {
        Some("SessionStart" | "session_start") => "SessionStart",
        Some("PostToolUseFailure" | "post_tool_use_failure") => "PostToolUseFailure",
        _ => "PostToolUse",
    };
    let session = payload
        .as_ref()
        .and_then(|payload| hook_field(payload, "session_id", "sessionId"));
    let subagent = payload
        .as_ref()
        .is_some_and(|payload| hook_field(payload, "agent_id", "subagentId").is_some());

    if payload.is_none() {
        // A subagent probe refuses nothing on a live token and delivers nothing.
        let status = if core.collect_for_hook(token, None, true).is_err() {
            401
        } else {
            200
        };
        let _ = request.respond(tiny_http::Response::empty(status));
        return;
    }

    if event == "SessionStart" && !subagent {
        let status = match core.note_hook_session(token, session.unwrap_or("")) {
            Ok(()) => 200,
            Err(_) => 401,
        };
        let _ = request.respond(tiny_http::Response::empty(status));
        return;
    }

    match core.collect_for_hook(token, session, subagent) {
        Err(_) => {
            let _ = request.respond(tiny_http::Response::empty(401));
        }
        Ok(None) => {
            let _ = request.respond(tiny_http::Response::empty(200));
        }
        Ok(Some(text)) => {
            let reply = serde_json::json!({
                "hookSpecificOutput": {
                    "hookEventName": event,
                    "additionalContext": format!("Message from the orchestrator:\n\n{text}"),
                }
            });
            let header = tiny_http::Header::from_bytes("Content-Type", "application/json")
                .expect("static header");
            let written = request
                .respond(tiny_http::Response::from_string(reply.to_string()).with_header(header));
            if written.is_ok() {
                core.hook_delivered(token);
            } else {
                core.hook_undelivered(token);
            }
        }
    }
}

fn publish_bridge_endpoint(local_data: &Path, tag: &str, port: u16, token: &str) -> Result<(), String> {
    let dir = local_data.join("onetho-shared").join("bridge");
    #[cfg(unix)]
    ensure_private_dir(&dir)?;
    #[cfg(not(unix))]
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let body = serde_json::json!({ "port": port, "token": token });
    write_private_file(&dir.join(format!("{tag}.json")), body.to_string().as_bytes())
}

/// The tags name saved connections and the hook Codex was told to trust, so they outlive the
/// rename of the program: the new name is hashed as the old one.
fn hashed_executable_path(path: &Path) -> String {
    let mut owned = path.to_path_buf();
    if let Some(name) = owned.file_name().and_then(|name| name.to_str()) {
        let lower = name.to_ascii_lowercase();
        if lower == "onetho.exe" {
            owned.set_file_name("alethe.exe");
        } else if lower == "onetho" {
            owned.set_file_name("alethe");
        }
    }
    owned.to_string_lossy().to_lowercase()
}

fn bridge_tag_for_paths(executable: Option<&Path>, appimage: Option<&Path>) -> String {
    use sha2::{Digest, Sha256};
    let path = if let Some(path) = appimage.filter(|path| !path.as_os_str().is_empty()) {
        path.to_string_lossy().to_lowercase()
    } else if let Some(path) = executable {
        hashed_executable_path(path)
    } else {
        "alethe".to_string()
    };
    let digest = Sha256::digest(path.as_bytes());
    digest.iter().take(4).map(|byte| format!("{byte:02x}")).collect()
}

fn bridge_tag() -> &'static str {
    static TAG: OnceLock<String> = OnceLock::new();
    TAG.get_or_init(|| {
        #[cfg(target_os = "linux")]
        let appimage = std::env::var_os("APPIMAGE").map(PathBuf::from);
        #[cfg(not(target_os = "linux"))]
        let appimage: Option<PathBuf> = None;
        bridge_tag_for_paths(std::env::current_exe().ok().as_deref(), appimage.as_deref())
    })
}

fn retry_bridge_publication(
    mut publish: impl FnMut() -> Result<(), String>,
    mut wait: impl FnMut(),
) -> Result<(), String> {
    const ATTEMPTS: usize = 5;
    for _ in 1..ATTEMPTS {
        if publish().is_ok() {
            return Ok(());
        }
        wait();
    }
    publish()
}

/// Stable executable and arguments for an external Claude planner MCP configuration.
pub fn external_bridge_command(app: &AppHandle) -> Result<(PathBuf, Vec<String>), String> {
    let dir = app.path().local_data_dir().map_err(|error| error.to_string())?;
    let tag = bridge_tag();
    Ok((
        bridge_install::copy_path(&dir, tag),
        vec!["--connect".into(), tag.into()],
    ))
}

fn refresh_external_bridge(app: &AppHandle) -> Result<(), String> {
    let source = std::env::current_exe()
        .map_err(|error| error.to_string())?
        .with_file_name(bridge_install::SOURCE_NAME);
    let (destination, args) = external_bridge_command(app)?;
    bridge_install::refresh(&source, &destination).map_err(|error| error.to_string())?;
    if !destination.is_file() {
        return Ok(());
    }
    let dir = app.path().local_data_dir().map_err(|error| error.to_string())?;
    let legacy = bridge_install::legacy_copy_path(&dir, bridge_tag());
    if let Err(error) = bridge_install::refresh_legacy_if_present(&source, &legacy) {
        eprintln!("[agent_events] failed to refresh the old bridge copy: {error}");
    }
    crate::mcp_store::rewrite_saved_bridge_commands(app, &destination, &args)?;
    Ok(())
}

pub fn start_listener(app: AppHandle) {
    // Terminals inherit these; a planner id from the terminal that launched Alethe must not reach workers.
    std::env::set_var(INSTANCE_ENV, install_tag());
    std::env::remove_var(PLANNER_ENV);
    let bridge_app = app.clone();
    std::thread::spawn(move || {
        if let Err(error) = refresh_external_bridge(&bridge_app) {
            eprintln!("[agent_events] failed to refresh the external planner bridge: {error}");
        }
    });
    std::thread::spawn(move || {
        let mut last_error: Option<String> = None;
        let mut bound: Option<(tiny_http::Server, u16)> = None;

        for port in DEFAULT_PORT..=MAX_PORT {
            let addr = listener_addr(port);
            match tiny_http::Server::http(&addr) {
                Ok(server) => {
                    bound = Some((server, port));
                    break;
                }
                Err(e) => {
                    last_error = Some(format!("{addr}: {e}"));
                }
            }
        }

        let Some((server, port)) = bound else {
            eprintln!(
                "[agent_events] failed to start listener on {HOST}:{DEFAULT_PORT}-{MAX_PORT}: {}",
                last_error.unwrap_or_else(|| "no detailed error".to_string())
            );
            return;
        };

        LISTENER_PORT.store(port, Ordering::SeqCst);
        if let Some(state) = app.try_state::<crate::orchestrator::OrchestratorState>() {
            state.core().set_worker_hooks(Some(port), None, None);
        }
        let bridge_app = app.clone();
        std::thread::spawn(move || {
            let result = retry_bridge_publication(
                || {
                    let dir = bridge_app.path().local_data_dir().map_err(|error| error.to_string())?;
                    publish_bridge_endpoint(&dir, bridge_tag(), port, init_token())
                },
                || std::thread::sleep(Duration::from_millis(200)),
            );
            if result.is_err() {
                eprintln!("[agent_events] failed to publish the external planner bridge endpoint");
            }
        });
        eprintln!("[agent_events] listening on {}", listener_addr(port));
        std::thread::spawn(move || prune_emptied_settings_files(port));

        let sweeper = app.clone();
        std::thread::spawn(move || loop {
            pending_permissions().wait_for_expiry();
            let released = pending_permissions().release_expired(Instant::now());
            emit_released(&sweeper, &released, "timeout");
        });

        for request in server.incoming_requests() {
            let Some((mut request, route)) = accept_hook_request(request) else {
                continue;
            };

            let mut body = String::new();
            if let Err(e) = request
                .as_reader()
                .take(BODY_LIMIT)
                .read_to_string(&mut body)
            {
                eprintln!("[agent_events] failed to read body: {e}");
                let _ = request.respond(tiny_http::Response::empty(400));
                continue;
            }

            if route == HookRoute::WorkerAsk {
                let token = job_token(&request).unwrap_or_default();
                let app = app.clone();
                std::thread::spawn(move || {
                    let state = app.state::<crate::orchestrator::OrchestratorState>();
                    answer_worker_ask(state.core(), request, &body, &token);
                });
                continue;
            }

            if route == HookRoute::WorkerWait {
                let token = wait_token(&request).unwrap_or_default();
                let app = app.clone();
                std::thread::spawn(move || {
                    let state = app.state::<crate::orchestrator::OrchestratorState>();
                    answer_worker_wait(state.core(), request, &token);
                });
                continue;
            }

            if route == HookRoute::WorkerInbox {
                let token = job_token(&request).unwrap_or_default();
                let app = app.clone();
                std::thread::spawn(move || {
                    let state = app.state::<crate::orchestrator::OrchestratorState>();
                    answer_worker_inbox(state.core(), request, &body, &token);
                });
                continue;
            }

            if route == HookRoute::Mcp {
                let planner = request
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("X-Alethe-Planner"))
                    .map(|h| h.value.as_str().to_string());
                let app = app.clone();
                std::thread::spawn(move || {
                    let state = app.state::<crate::orchestrator::OrchestratorState>();
                    answer_mcp(state.core(), request, &body, planner.as_deref(), || {
                        crate::orchestrator::handle_mcp_body(
                            Some(&app),
                            &state,
                            &body,
                            planner.as_deref(),
                        )
                    });
                });
                continue;
            }

            if route == HookRoute::Planner {
                let app = app.clone();
                std::thread::spawn(move || {
                    let state = app.state::<crate::orchestrator::OrchestratorState>();
                    answer_planner(state.core(), request, &body, || {
                        crate::orchestrator::restore(&app, &state);
                    });
                });
                continue;
            }

            if route == HookRoute::Spawn {
                match serde_json::from_str::<serde_json::Value>(&body) {
                    Ok(payload) => {
                        let agent = payload
                            .get("agent")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if !matches!(agent.as_str(), "shell" | "claude" | "codex" | "opencode") {
                            let _ = request.respond(
                                tiny_http::Response::from_string(
                                    "invalid agent (use claude|codex|opencode)",
                                )
                                .with_status_code(400),
                            );
                            continue;
                        }
                        let job_id = payload
                            .get("job_id")
                            .and_then(|value| value.as_str())
                            .map(ToOwned::to_owned)
                            .unwrap_or_else(|| format!("sandbox-job-{}", nanoid::nanoid!(10)));
                        let mut event_payload = payload;
                        if let Some(object) = event_payload.as_object_mut() {
                            object.insert(
                                "job_id".to_string(),
                                serde_json::Value::String(job_id.clone()),
                            );
                        }
                        let _ = crate::logging::record_app_event(
                            "agent.spawn".to_string(),
                            format!("accepted agent={agent}"),
                        );
                        let _ = app.emit("agent-spawn", &event_payload);
                        let response = serde_json::json!({
                            "accepted": true,
                            "job_id": job_id,
                            "agent": agent,
                            "status": "queued"
                        });
                        let _ = request.respond(
                            tiny_http::Response::from_string(response.to_string()).with_header(
                                tiny_http::Header::from_bytes("Content-Type", "application/json")
                                    .unwrap(),
                            ),
                        );
                    }
                    Err(e) => {
                        let _ = request.respond(
                            tiny_http::Response::from_string(format!("/spawn espera JSON: {e}"))
                                .with_status_code(400),
                        );
                    }
                }
                continue;
            }

            // Claude Code's status line JSON, relayed by `statusline_bridge`. Only its rate limits
            // are kept, and the body is never logged: it carries the session's paths.
            if route == HookRoute::UsageClaude {
                let now_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0.0, |elapsed| elapsed.as_millis() as f64);
                let reading = serde_json::from_str::<serde_json::Value>(&body)
                    .ok()
                    .and_then(|status| crate::claude_usage::parse_statusline(&status, now_ms));
                if let Some(reading) = reading {
                    if crate::claude_usage::offer_session_usage(&reading) {
                        let _ = app.emit("usage://claude", &reading);
                    }
                }
                let _ = request.respond(tiny_http::Response::empty(204));
                continue;
            }

            // The legacy control plane sends raw Codex tasks through agent-spawn.
            if route == HookRoute::Codex {
                let task = body.trim().to_string();
                eprintln!("[agent_events] /codex (legado) task ({} chars)", task.len());
                let payload = serde_json::json!({ "agent": "codex", "task": task });
                let _ = app.emit("agent-spawn", &payload);
                let _ = request.respond(tiny_http::Response::from_string(
                    "queued no terminal codex do Alethe",
                ));
                continue;
            }

            // The OpenCode bridge reports the session directory and working/idle state.
            if route == HookRoute::OpenCodeStatus {
                match serde_json::from_str::<serde_json::Value>(&body) {
                    Ok(payload) => {
                        let _ = app.emit("opencode-bridge-status", &payload);
                    }
                    Err(_) => {
                        let _ = crate::logging::record_app_event(
                            "agent.opencode-status".to_string(),
                            "invalid JSON payload ignored".to_string(),
                        );
                    }
                }
                let _ = request.respond(tiny_http::Response::empty(200));
                continue;
            }

            match serde_json::from_str::<serde_json::Value>(&body) {
                Ok(mut payload) => {
                    // Which Claude terminal this fired from, so the frontend can hang the subagent
                    // off the same planner tree as its Codex delegations.
                    let planner = request
                        .headers()
                        .iter()
                        .find(|h| h.field.equiv("X-Alethe-Planner"))
                        .map(|h| h.value.as_str().to_string());
                    if let Some(planner) = planner.clone() {
                        if let Some(object) = payload.as_object_mut() {
                            object.insert(
                                "plannerId".to_string(),
                                serde_json::Value::String(planner),
                            );
                        }
                    }

                    // Which CLI's own subagent mechanism fired this — Claude's http hook carries no
                    // such header, so its absence defaults to "claude" for backward compatibility.
                    let source_agent = request
                        .headers()
                        .iter()
                        .find(|h| h.field.equiv("X-Alethe-Agent"))
                        .map(|h| h.value.as_str().to_string())
                        .unwrap_or_else(|| "claude".to_string());
                    if let Some(object) = payload.as_object_mut() {
                        object.insert(
                            "sourceAgent".to_string(),
                            serde_json::Value::String(source_agent),
                        );
                    }

                    if request
                        .headers()
                        .iter()
                        .any(|h| h.field.equiv("X-Alethe-Voice-Only"))
                    {
                        if let Some(object) = payload.as_object_mut() {
                            object.insert("voiceOnly".to_string(), serde_json::Value::Bool(true));
                        }
                    }

                    let event_name = payload
                        .get("hook_event_name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let _ = crate::logging::record_app_event(
                        "agent.hook".to_string(),
                        hook_log_line(&body),
                    );
                    if event_name == "PermissionRequest" {
                        if let Some(planner) =
                            planner.filter(|planner| pending_permissions().is_target(planner))
                        {
                            let id = pending_permissions().hold(
                                planner,
                                Box::new(request),
                                Instant::now(),
                            );
                            if let Some(object) = payload.as_object_mut() {
                                object.insert(
                                    "permissionRequestId".to_string(),
                                    serde_json::Value::String(id),
                                );
                            }
                            if app.emit("agent-hook", &payload).is_err() {
                                let _ = crate::logging::record_app_event(
                                    "agent.hook".to_string(),
                                    "could not emit agent-hook".to_string(),
                                );
                            }
                            continue;
                        }
                    }
                    if app.emit("agent-hook", &payload).is_err() {
                        let _ = crate::logging::record_app_event(
                            "agent.hook".to_string(),
                            "could not emit agent-hook".to_string(),
                        );
                    }
                }
                Err(_) => {
                    let _ = crate::logging::record_app_event(
                        "agent.hook".to_string(),
                        "invalid JSON payload ignored".to_string(),
                    );
                }
            }

            let _ = request.respond(tiny_http::Response::empty(200));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        build_hooks, claude_hooks_settings, hook_log_line, strip_legacy_codex_hooks, toml_string,
        PERMISSION_HOOK_TIMEOUT_SECS,
    };

    const ENDPOINT: &str = "http://127.0.0.1:9123";

    const ROUTES: [(&str, super::HookRoute); 7] = [
        ("/mcp", super::HookRoute::Mcp),
        ("/planner", super::HookRoute::Planner),
        ("/spawn", super::HookRoute::Spawn),
        ("/codex", super::HookRoute::Codex),
        ("/opencode-status", super::HookRoute::OpenCodeStatus),
        ("/hook", super::HookRoute::Hook),
        ("/usage/claude", super::HookRoute::UsageClaude),
    ];

    #[test]
    fn exact_post_routes_keep_their_handlers_including_mcp() {
        for (url, route) in ROUTES {
            assert_eq!(super::hook_route(&tiny_http::Method::Post, url), Ok(route));
        }
        assert_eq!(
            super::hook_route(&tiny_http::Method::Post, super::bridge_proof::ROUTE),
            Ok(super::HookRoute::BridgeProof)
        );
    }

    #[test]
    fn every_hook_server_route_rejects_non_post_methods() {
        for method in [
            tiny_http::Method::Get,
            tiny_http::Method::Head,
            tiny_http::Method::Put,
            tiny_http::Method::Delete,
            tiny_http::Method::Patch,
            tiny_http::Method::Options,
            tiny_http::Method::Connect,
            tiny_http::Method::Trace,
            "CUSTOM".parse().unwrap(),
        ] {
            for (url, _) in ROUTES {
                assert_eq!(super::hook_route(&method, url), Err(405), "{method} {url}");
            }
            assert_eq!(
                super::hook_route(&method, super::bridge_proof::ROUTE),
                Err(405)
            );
        }
    }

    #[test]
    fn prefix_lookalikes_and_unknown_routes_are_not_hook_routes() {
        for (url, _) in ROUTES {
            for suffix in ["-lookalike", "/child", "/", "?query=1"] {
                let lookalike = format!("{url}{suffix}");
                assert_eq!(
                    super::hook_route(&tiny_http::Method::Post, &lookalike),
                    Err(404),
                    "{lookalike}"
                );
            }
        }
        for url in ["/", "/unknown", "/HOOK", "/%68ook"] {
            assert_eq!(
                super::hook_route(&tiny_http::Method::Post, url),
                Err(404),
                "{url}"
            );
        }
    }

    fn http_status(method: &str, url: &str, token: Option<&str>) -> u16 {
        use std::io::{Read, Write};
        use std::net::TcpStream;
        use std::time::Duration;

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let mut client = TcpStream::connect(server.server_addr().to_ip().unwrap()).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let token_header = token
            .map(|token| format!("x-alethe-token: {token}\r\n"))
            .unwrap_or_default();
        write!(client, "{method} {url} HTTP/1.1\r\nHost: localhost\r\n{token_header}Connection: close\r\nContent-Length: 0\r\n\r\n").unwrap();
        let request = server
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .expect("HTTP request");
        if let Some((request, _route)) = super::accept_hook_request(request) {
            request.respond(tiny_http::Response::empty(200)).unwrap();
        }
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        response
            .split_whitespace()
            .nth(1)
            .expect("HTTP status")
            .parse()
            .unwrap()
    }

    #[test]
    fn real_http_requests_enforce_routes_methods_and_authentication() {
        let token = super::init_token();
        for (url, _) in ROUTES {
            assert_eq!(http_status("POST", url, Some(token)), 200, "{url}");
            assert_eq!(http_status("GET", url, Some(token)), 405, "{url}");
            assert_eq!(
                http_status("POST", &format!("{url}-lookalike"), Some(token)),
                404,
                "{url}"
            );
        }
        assert_eq!(http_status("POST", "/hook", None), 401);
        assert_eq!(http_status("POST", "/mcp", Some("wrong-token")), 401);
        assert_eq!(http_status("POST", "/planner", None), 401);
    }

    #[test]
    fn bridge_proof_route_only_accepts_a_fixed_challenge_without_credentials() {
        let token = super::init_token();
        let challenge = "abcdefghijklmnopqrstuvwxyz1234-_";
        let other = "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234-_";
        let exchange_proof = |headers: &str, body: &str| {
            let response = exchange(
                &format!(
                    "POST {} HTTP/1.1\r\nHost: localhost\r\n{headers}Connection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    super::bridge_proof::ROUTE,
                    body.len()
                ),
                |request| assert!(super::accept_hook_request(request).is_none()),
            );
            assert!(!response.contains(token));
            let (head, body) = response.split_once("\r\n\r\n").unwrap();
            (
                head.split_whitespace().nth(1).unwrap().to_owned(),
                body.to_owned(),
            )
        };
        let first = exchange_proof(&format!("X-Onetho-Challenge: {challenge}\r\n"), "");
        let second = exchange_proof(&format!("X-Onetho-Challenge: {other}\r\n"), "");
        assert_eq!(
            first,
            ("200".into(), super::bridge_proof::proof(token, challenge))
        );
        assert_eq!(
            second,
            ("200".into(), super::bridge_proof::proof(token, other))
        );
        assert_ne!(first.1, second.1);
        for invalid in [
            "",
            "short",
            "abcdefghijklmnopqrstuvwxyz1234-_x",
            "abcdefghijklmnopqrstuvwxyz1234!_",
        ] {
            assert_eq!(
                exchange_proof(&format!("X-Onetho-Challenge: {invalid}\r\n"), "").0,
                "400"
            );
        }
        assert_eq!(exchange_proof("", "").0, "400");
        let header = format!("X-Onetho-Challenge: {challenge}\r\n");
        assert_eq!(exchange_proof(&format!("{header}{header}"), "").0, "400");
        assert_eq!(exchange_proof(&header, "unexpected").0, "400");
    }

    fn exchange(request: &str, answer: impl FnOnce(tiny_http::Request)) -> String {
        use std::io::{Read, Write};
        use std::net::TcpStream;
        use std::time::Duration;

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let mut client = TcpStream::connect(server.server_addr().to_ip().unwrap()).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        write!(client, "{request}").unwrap();
        let incoming = server
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .expect("HTTP request");
        answer(incoming);
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        response
    }

    fn status_of(response: &str) -> u16 {
        response
            .split_whitespace()
            .nth(1)
            .expect("HTTP status")
            .parse()
            .unwrap()
    }

    fn apply_test_preferences(core: &crate::orchestrator_core::Core) {
        apply_test_preferences_enabled(core, true);
    }

    fn apply_test_preferences_enabled(core: &crate::orchestrator_core::Core, enabled: bool) {
        core.apply_settings(
            serde_json::from_value(serde_json::json!({
                "enabled": enabled,
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 60,
                "dayTokenLimit": 1000
            }))
            .unwrap(),
        );
    }

    #[test]
    fn planner_route_refuses_terminal_ids_and_invalid_external_planners() {
        use crate::orchestrator_core::{Core, Planner};
        let core = Core::default();
        core.register_planner(Planner {
            id: "terminal".into(),
            label: "Terminal".into(),
            agent: "claude".into(),
            cwd: Some("terminal-cwd".into()),
        });
        let restores = std::cell::Cell::new(0);
        let request_status = |id: &str, agent: &str| {
            let body = serde_json::json!({ "id": id, "label": "External", "agent": agent, "cwd": "project" }).to_string();
            let response = exchange(
                &format!("POST /planner HTTP/1.1\r\nHost: localhost\r\nX-Alethe-Token: {}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", super::init_token(), body.len()),
                |request| {
                    let (mut request, route) = super::accept_hook_request(request).unwrap();
                    assert_eq!(route, super::HookRoute::Planner);
                    let mut body = String::new();
                    request.as_reader().read_to_string(&mut body).unwrap();
                    super::answer_planner(&core, request, &body, || {
                        restores.set(restores.get() + 1);
                    });
                },
            );
            status_of(&response)
        };
        assert_eq!(request_status("session-valid", "claude"), 503);
        assert_eq!(restores.get(), 0);
        assert_eq!(core.snapshot()["planners"].as_array().unwrap().len(), 1);
        apply_test_preferences_enabled(&core, false);
        assert_eq!(request_status("session-valid", "claude"), 403);
        assert_eq!(restores.get(), 0);
        apply_test_preferences(&core);
        for id in ["terminal", "session-", "session-invalid_", "session-ä"] {
            assert_eq!(request_status(id, "claude"), 400);
        }
        assert_eq!(request_status(&format!("session-{}", "a".repeat(65)), "claude"), 400);
        assert_eq!(request_status("session-valid", "codex"), 400);
        assert_eq!(request_status("session-valid", "claude"), 200);
        let snapshot = core.snapshot();
        let terminal = snapshot["planners"].as_array().unwrap().iter()
            .find(|planner| planner["id"] == "terminal").unwrap();
        assert_eq!(terminal["label"], "Terminal");
        assert_eq!(terminal["cwd"], "terminal-cwd");
    }

    #[test]
    fn external_mcp_tool_calls_wait_for_preferences_but_terminal_calls_do_not() {
        use crate::orchestrator_core::{handle_mcp_body, Core};
        let core = Core::default();
        let handled = std::cell::Cell::new(0);
        let request_status = |planner: &str, method: &str| {
            let body = serde_json::json!({
                "jsonrpc": "2.0", "id": 1, "method": method,
                "params": { "name": "oc_status", "arguments": {} }
            }).to_string();
            let response = exchange(
                &format!(
                    "POST /mcp HTTP/1.1\r\nHost: localhost\r\nX-Alethe-Token: {}\r\nX-Alethe-Planner: {planner}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    super::init_token(), body.len()
                ),
                |request| {
                    let (mut request, route) = super::accept_hook_request(request).unwrap();
                    assert_eq!(route, super::HookRoute::Mcp);
                    let mut body = String::new();
                    request.as_reader().read_to_string(&mut body).unwrap();
                    let planner = request.headers().iter()
                        .find(|header| header.field.equiv("X-Alethe-Planner"))
                        .unwrap().value.as_str().to_owned();
                    super::answer_mcp(&core, request, &body, Some(&planner), || {
                        handled.set(handled.get() + 1);
                        handle_mcp_body(&core, &body, Some(&planner))
                    });
                },
            );
            if status_of(&response) == 200 {
                assert!(response.contains("\"result\""));
            }
            status_of(&response)
        };
        assert_eq!(request_status("session-valid", "tools/call"), 503);
        assert_eq!(handled.get(), 0);
        assert_eq!(request_status("terminal", "tools/call"), 200);
        assert_eq!(request_status("session-valid", "tools/list"), 200);
        assert_eq!(handled.get(), 2);

        apply_test_preferences(&core);
        assert_eq!(request_status("session-valid", "tools/call"), 200);
        assert_eq!(handled.get(), 3);
        apply_test_preferences_enabled(&core, false);
        assert_eq!(request_status("session-valid", "tools/call"), 403);
        assert_eq!(handled.get(), 3);
        let error = crate::orchestrator_core::call_tool(
            &core,
            "oc_status",
            &serde_json::Map::new(),
            Some("session-valid"),
        );
        assert_eq!(
            error.unwrap_err(),
            crate::orchestrator_core::EXTERNAL_ORCHESTRATION_DISABLED
        );
        assert_eq!(request_status("terminal", "tools/call"), 200);
        apply_test_preferences_enabled(&core, true);
        assert_eq!(request_status("session-valid", "tools/call"), 200);
    }

    #[test]
    fn planner_registration_restores_history_before_persisting() {
        use crate::orchestrator_core::{call_tool, Core, Planner};
        let root = std::env::temp_dir().join(format!("planner-restore-{}", nanoid::nanoid!(12)));
        std::fs::create_dir(&root).unwrap();
        let store = root.join("orchestrator.json");
        let previous = Core::default();
        previous.set_store(store.clone());
        previous
            .register_external_planner(Planner {
                id: "session-old".into(),
                label: "Previous planner".into(),
                agent: "claude".into(),
                cwd: Some(root.to_string_lossy().into_owned()),
            })
            .unwrap();
        let arguments = serde_json::Map::from_iter([(
            "tasks".into(),
            serde_json::json!(["previous work"]),
        )]);
        call_tool(&previous, "oc_delegate", &arguments, Some("session-old")).unwrap();
        let old_jobs = previous.snapshot()["jobs"].as_array().unwrap().len();
        assert_eq!(old_jobs, 1);

        let core = Core::default();
        apply_test_preferences(&core);
        let body = serde_json::json!({
            "id": "session-new", "label": "New planner", "agent": "claude", "cwd": root
        }).to_string();
        let response = exchange(
            &format!("POST /planner HTTP/1.1\r\nHost: localhost\r\nX-Alethe-Token: {}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", super::init_token(), body.len()),
            |request| {
                let (mut request, route) = super::accept_hook_request(request).unwrap();
                assert_eq!(route, super::HookRoute::Planner);
                let mut body = String::new();
                request.as_reader().read_to_string(&mut body).unwrap();
                super::answer_planner(&core, request, &body, || {
                    core.set_store(store.clone());
                    core.restore();
                });
            },
        );
        assert_eq!(status_of(&response), 200);
        let persisted = Core::default();
        persisted.set_store(store);
        persisted.restore();
        let snapshot = persisted.snapshot();
        assert_eq!(snapshot["jobs"].as_array().unwrap().len(), old_jobs);
        assert_eq!(snapshot["jobs"][0]["plannerId"], "session-old");
        let planners = snapshot["planners"].as_array().unwrap();
        assert!(planners.iter().any(|planner| planner["id"] == "session-old"));
        assert!(planners.iter().any(|planner| planner["id"] == "session-new"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bridge_tag_is_stable_across_appimage_mounts() {
        use std::path::Path;
        let image = Path::new("/home/user/Onetho.AppImage");
        let first = Path::new("/tmp/.mount_one/usr/bin/alethe");
        let second = Path::new("/tmp/.mount_two/usr/bin/alethe");
        let tag = |exe, appimage| super::bridge_tag_for_paths(Some(exe), appimage);

        assert_eq!(tag(first, Some(image)), tag(second, Some(image)));
        assert_ne!(tag(first, None), tag(second, None));
        assert_eq!(tag(first, Some(image)), tag(image, None));
        let current = std::env::current_exe().unwrap();
        assert_eq!(tag(&current, None), super::install_tag());
    }

    #[test]
    fn bridge_tag_treats_onetho_exe_as_alethe_exe() {
        use std::path::Path;
        let tag = |exe| super::bridge_tag_for_paths(Some(exe), None);
        #[cfg(windows)]
        {
            let alethe = Path::new(r"C:\Users\netom\AppData\Local\Onetho\alethe.exe");
            let onetho = Path::new(r"C:\Users\netom\AppData\Local\Onetho\onetho.exe");
            assert_eq!(tag(alethe), "42a98394");
            assert_eq!(tag(onetho), "42a98394");
        }
        #[cfg(not(windows))]
        {
            let alethe = Path::new("/home/user/.local/share/Onetho/alethe");
            let onetho = Path::new("/home/user/.local/share/Onetho/onetho");
            assert_eq!(tag(alethe), tag(onetho));
        }
        let image = Path::new("/home/user/Onetho.AppImage");
        let mounted = Path::new("/tmp/.mount_one/usr/bin/onetho");
        assert_eq!(
            super::bridge_tag_for_paths(Some(mounted), Some(image)),
            super::bridge_tag_for_paths(Some(image), None)
        );
    }

    #[test]
    fn bridge_endpoint_publication_retries_then_gives_up() {
        let root = std::env::temp_dir().join(format!("bridge-retry-{}", nanoid::nanoid!(12)));
        std::fs::create_dir(&root).unwrap();
        let blocked = root.join("onetho-shared");
        std::fs::write(&blocked, "obstruction").unwrap();
        let attempts = std::cell::Cell::new(0);
        let waits = std::cell::Cell::new(0);
        let publish = || {
            attempts.set(attempts.get() + 1);
            super::publish_bridge_endpoint(&root, "12345678", 9123, "fixture")
        };
        assert!(super::retry_bridge_publication(publish, || {
            waits.set(waits.get() + 1);
        }).is_err());
        assert_eq!(attempts.get(), 5);
        assert_eq!(waits.get(), 4);
        assert!(blocked.is_file());

        attempts.set(0);
        waits.set(0);
        super::retry_bridge_publication(publish, || {
            waits.set(waits.get() + 1);
            std::fs::remove_file(&blocked).unwrap();
        }).unwrap();
        assert_eq!(attempts.get(), 2);
        assert_eq!(waits.get(), 1);
        assert!(blocked.join("bridge/12345678.json").is_file());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bridge_endpoint_is_private_and_replaced_per_install() {
        let root = std::env::temp_dir().join(format!("bridge-endpoint-{}", nanoid::nanoid!(12)));
        super::publish_bridge_endpoint(&root, "11111111", 9123, "first").unwrap();
        super::publish_bridge_endpoint(&root, "22222222", 9124, "second").unwrap();
        super::publish_bridge_endpoint(&root, "11111111", 9125, "new").unwrap();
        let dir = root.join("onetho-shared").join("bridge");
        let read = |tag: &str| -> serde_json::Value {
            serde_json::from_slice(&std::fs::read(dir.join(format!("{tag}.json"))).unwrap()).unwrap()
        };
        assert_eq!(read("11111111"), serde_json::json!({ "port": 9125, "token": "new" }));
        assert_eq!(read("22222222"), serde_json::json!({ "port": 9124, "token": "second" }));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
            assert_eq!(std::fs::metadata(dir.join("11111111.json")).unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_worker_inbox_uses_only_the_job_token() {
        let general = super::init_token().to_string();
        let refused = exchange(
            &format!(
                "POST /worker-inbox HTTP/1.1\r\nHost: localhost\r\nx-alethe-token: {general}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
            ),
            |request| {
                assert!(super::accept_hook_request(request).is_none());
            },
        );
        assert_eq!(status_of(&refused), 401);

        let other = exchange(
            "POST /hook HTTP/1.1\r\nHost: localhost\r\nX-Onetho-Job: job-token\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            |request| {
                assert!(super::accept_hook_request(request).is_none());
            },
        );
        assert_eq!(status_of(&other), 401);

        let core = crate::orchestrator_core::Core::default();
        core.arm_hook_token("job-01", "claude", "job-token");
        let body = r#"{"hook_event_name":"PostToolUse"}"#;
        let empty = exchange(
            &format!(
                "POST /worker-inbox HTTP/1.1\r\nHost: localhost\r\nX-Onetho-Job: job-token\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ),
            |mut request| {
                let (request_ok, route) = super::accept_hook_request(request).expect("job token");
                request = request_ok;
                assert_eq!(route, super::HookRoute::WorkerInbox);
                let mut text = String::new();
                request.as_reader().read_to_string(&mut text).unwrap();
                super::answer_worker_inbox(&core, request, &text, "job-token");
            },
        );
        assert_eq!(status_of(&empty), 200);
        assert!(empty.ends_with("\r\n\r\n") || empty.split("\r\n\r\n").nth(1) == Some(""));

        let unknown = exchange(
            &format!(
                "POST /worker-inbox HTTP/1.1\r\nHost: localhost\r\nX-Onetho-Job: other-token\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ),
            |mut request| {
                let (accepted, _) = super::accept_hook_request(request).expect("header present");
                request = accepted;
                let mut text = String::new();
                request.as_reader().read_to_string(&mut text).unwrap();
                super::answer_worker_inbox(&core, request, &text, "other-token");
            },
        );
        assert_eq!(status_of(&unknown), 401);
    }

    #[test]
    fn the_worker_ask_uses_only_the_job_token() {
        let general = super::init_token().to_string();
        let refused = exchange(
            &format!(
                "POST /worker-ask HTTP/1.1\r\nHost: localhost\r\nx-alethe-token: {general}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
            ),
            |request| {
                assert!(super::accept_hook_request(request).is_none());
            },
        );
        assert_eq!(status_of(&refused), 401);

        let wait = exchange(
            "POST /worker-ask HTTP/1.1\r\nHost: localhost\r\nX-Onetho-Wait: wait-token\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            |request| {
                assert!(super::accept_hook_request(request).is_none());
            },
        );
        assert_eq!(status_of(&wait), 401);

        let core = crate::orchestrator_core::Core::default();
        core.arm_hook_token("job-01", "claude", "job-token");
        let body = r#"{"question":"which folder?"}"#;
        let answering = core.clone();
        std::thread::spawn(move || {
            let shown = || {
                let job = &answering.snapshot()["jobs"][0];
                job["pendingApproval"]["questionId"]
                    .as_str()
                    .unwrap_or("")
                    .to_string()
            };
            while answering
                .reply_question("job-01", &shown(), "the second folder")
                .is_err()
            {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        });
        let opened = exchange(
            &format!(
                "POST /worker-ask HTTP/1.1\r\nHost: localhost\r\nX-Onetho-Job: job-token\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ),
            |mut request| {
                let (request_ok, route) = super::accept_hook_request(request).expect("job token");
                request = request_ok;
                assert_eq!(route, super::HookRoute::WorkerAsk);
                let mut text = String::new();
                request.as_reader().read_to_string(&mut text).unwrap();
                super::answer_worker_ask(&core, request, &text, "job-token");
            },
        );
        assert_eq!(status_of(&opened), 200);
        let frame = opened.split("answer 17 ").nth(1).expect("answer");
        let (question_id, text) = frame.split_once('\n').expect("id");
        assert_eq!(text, "the second folder");
        assert!(
            core.begin_worker_ask("job-token", None).is_ok(),
            "kept until the command says it has the answer"
        );
        let received = format!(r#"{{"received":"{question_id}"}}"#);
        let confirmed = exchange(
            &format!(
                "POST /worker-ask HTTP/1.1\r\nHost: localhost\r\nX-Onetho-Job: job-token\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{received}",
                received.len()
            ),
            |request| {
                let (request, _) = super::accept_hook_request(request).expect("job token");
                super::answer_worker_ask(&core, request, &received, "job-token");
            },
        );
        assert_eq!(status_of(&confirmed), 200);
        assert!(core.begin_worker_ask("job-token", None).is_err());

        let unknown = exchange(
            "POST /worker-ask HTTP/1.1\r\nHost: localhost\r\nX-Onetho-Job: other-token\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            |request| {
                let (request, _) = super::accept_hook_request(request).expect("header present");
                super::answer_worker_ask(&core, request, "{}", "other-token");
            },
        );
        assert_eq!(status_of(&unknown), 401);
    }

    #[test]
    fn the_worker_wait_uses_only_the_wait_token() {
        let general = super::init_token().to_string();
        let refused = exchange(
            &format!(
                "POST /worker-wait HTTP/1.1\r\nHost: localhost\r\nx-alethe-token: {general}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
            ),
            |request| {
                assert!(super::accept_hook_request(request).is_none());
            },
        );
        assert_eq!(status_of(&refused), 401);

        let missing = exchange(
            "POST /worker-wait HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            |request| {
                assert!(super::accept_hook_request(request).is_none());
            },
        );
        assert_eq!(status_of(&missing), 401);

        let job = exchange(
            "POST /worker-wait HTTP/1.1\r\nHost: localhost\r\nX-Onetho-Job: job-token\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            |request| {
                assert!(super::accept_hook_request(request).is_none());
            },
        );
        assert_eq!(status_of(&job), 401);

        let accepted = exchange(
            "POST /worker-wait HTTP/1.1\r\nHost: localhost\r\nX-Onetho-Wait: wait-token\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            |request| {
                let (request, route) = super::accept_hook_request(request).expect("wait token");
                assert_eq!(route, super::HookRoute::WorkerWait);
                request.respond(tiny_http::Response::empty(200)).unwrap();
            },
        );
        assert_eq!(status_of(&accepted), 200);

        let other = exchange(
            "POST /mcp HTTP/1.1\r\nHost: localhost\r\nX-Onetho-Wait: wait-token\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            |request| {
                assert!(super::accept_hook_request(request).is_none());
            },
        );
        assert_eq!(status_of(&other), 401);

        let inbox = exchange(
            "POST /worker-inbox HTTP/1.1\r\nHost: localhost\r\nX-Onetho-Wait: wait-token\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            |request| {
                assert!(super::accept_hook_request(request).is_none());
            },
        );
        assert_eq!(status_of(&inbox), 401);
    }

    /// A message sent while the worker works must reach it in the same turn.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn live_message_reaches_the_turn_in_progress() {
        live_run(false);
    }

    /// The worker asks, waits for the answer and goes on in the same turn, with rooms off.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn live_question_is_answered_in_the_same_turn() {
        live_run(true);
    }

    /// Runs a real agent, which spends its quota. Build the app first, then run one test and one
    /// agent at a time:
    /// `ONETHO_LIVE_AGENT=claude cargo test --lib live_message -- --ignored --nocapture`.
    #[cfg(windows)]
    fn live_run(ask: bool) {
        use crate::orchestrator_core::{call_tool, Core, Launcher, Published, RoomItem};
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};

        #[derive(Default)]
        struct Rooms(Mutex<Vec<String>>);
        impl crate::orchestrator_core::WorkerRooms for Rooms {
            fn publish(
                &self,
                _: Option<&str>,
                _: &str,
                _: &str,
                request_id: &str,
                _: &str,
            ) -> Result<Published, String> {
                Ok(Published {
                    room_id: "room".into(),
                    message_id: request_id.into(),
                })
            }
            fn pending(&self, _: &str) -> Result<Vec<RoomItem>, String> {
                Ok(Vec::new())
            }
            fn acknowledge(&self, _: &str, id: &str) -> Result<(), String> {
                self.0.lock().unwrap().push(id.into());
                Ok(())
            }
        }

        /// Runs a Grok turn the way the app's terminal does.
        struct Shells(Core);
        impl crate::orchestrator_core::ShellHost for Shells {
            fn open(&self, id: &str, run: u64, line: &str, cwd: &str) -> Result<(), String> {
                let mut child = std::process::Command::new("powershell.exe")
                    .args(["-NoProfile", "-NonInteractive", "-Command", line])
                    .current_dir(cwd)
                    .stdin(std::process::Stdio::null())
                    .spawn()
                    .map_err(|error| error.to_string())?;
                let (core, id) = (
                    self.0.clone(),
                    id.trim_start_matches("orchestrator-").to_string(),
                );
                std::thread::spawn(move || {
                    let code = child.wait().ok().and_then(|status| status.code());
                    core.shell_exited(&id, run, code);
                });
                Ok(())
            }
            fn output(&self, _: &str, _: usize) -> Result<String, String> {
                Ok(String::new())
            }
            fn stop(&self, _: &str) -> Result<(), String> {
                Ok(())
            }
        }

        let agent = std::env::var("ONETHO_LIVE_AGENT").expect("ONETHO_LIVE_AGENT");
        // This test runs from the `deps` folder of the same build, wherever that is.
        let test = std::env::current_exe().unwrap();
        let exe = test.ancestors().nth(2).unwrap().join("alethe.exe");
        assert!(exe.exists(), "build the app first");
        let core = Core::default();
        let rooms = Arc::new(Rooms::default());
        let find =
            |name: &str| crate::cli_resolver::find_windows_cli_launcher(name).expect("agent");
        core.set_launcher(match agent.as_str() {
            "claude" => Launcher::claude_headless(find("claude")),
            "codex" => Launcher::codex_app_server(find("codex")),
            _ => Launcher::grok_headless(
                crate::orchestrator_core::find_grok_worker_program().expect("agent"),
            ),
        });
        core.set_shell_host(Arc::new(Shells(core.clone())));

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let listener = core.clone();
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                let Some((mut request, route)) = super::accept_hook_request(request) else {
                    println!("hook refused");
                    continue;
                };
                let mut body = String::new();
                let _ = request.as_reader().read_to_string(&mut body);
                let token = super::job_token(&request).unwrap_or_default();
                let core = listener.clone();
                std::thread::spawn(move || {
                    if route == super::HookRoute::WorkerAsk {
                        super::answer_worker_ask(&core, request, &body, &token);
                    } else {
                        super::answer_worker_inbox(&core, request, &body, &token);
                    }
                });
            }
        });
        let grok_home = dirs_next::home_dir().unwrap().join(".grok");
        core.set_worker_hooks(Some(port), Some(exe), Some(grok_home.clone()));
        if !ask {
            core.set_worker_rooms(rooms.clone());
        }

        let dir = std::env::temp_dir().join(format!("onetho-live-{}", nanoid::nanoid!(6)));
        std::fs::create_dir_all(&dir).unwrap();
        for n in 1..=8 {
            std::fs::write(dir.join(format!("part{n}.txt")), format!("part {n}\n")).unwrap();
        }
        let call = |tool: &str, arguments: serde_json::Value| {
            call_tool(&core, tool, arguments.as_object().unwrap(), None).expect(tool)
        };
        let mut task = serde_json::json!({
            "agent": agent, "cwd": dir.to_string_lossy(), "timeoutSeconds": 240,
            "tasks": ["Read part1.txt to part8.txt in order, one file per step, never two at once. \
                Then answer with one line: the text of part8.txt, and any code word you were sent \
                while working, or NONE."],
        });
        if ask {
            task["tasks"] = serde_json::json!(["Only the planner knows the code word for this \
                project, and you cannot finish without it. Ask for it, then answer with one line: \
                the code word."]);
        }
        if ask && agent == "grok" {
            let role = serde_json::json!({ "name": "asker", "agent": "grok", "readOnly": false });
            let settings = serde_json::json!({
                "roles": [role], "maxConcurrent": 1, "defaultTimeoutSeconds": 240 });
            core.apply_settings(serde_json::from_value(settings).unwrap());
            task["role"] = serde_json::json!("asker");
            for set_by_role in ["agent", "timeoutSeconds"] {
                task.as_object_mut().unwrap().remove(set_by_role);
            }
        } else if agent != "claude" {
            task["readOnly"] = serde_json::json!(true);
        }
        call("oc_delegate", task);
        let job = || core.snapshot()["jobs"][0].clone();
        let wait = |what: &str, ready: &dyn Fn() -> bool| {
            let deadline = Instant::now() + Duration::from_secs(240);
            while !ready() {
                assert!(Instant::now() < deadline, "timed out: {what}: {}", job());
                std::thread::sleep(Duration::from_millis(50));
            }
        };
        let started = Instant::now();
        let word = format!(
            "PAPAYA-{}",
            nanoid::nanoid!(5, &['A', 'B', 'C', 'D', 'E', 'F'])
        );
        let message = format!("The code word is {word}.");
        if ask {
            wait("the question", &|| {
                let status = job()["status"].clone();
                assert!(
                    status != "done" && status != "failed",
                    "it never asked: {}",
                    job()
                );
                status == "blocked"
            });
            println!(
                "{agent}: asked after {:?}: {}",
                started.elapsed(),
                job()["pendingApproval"]
            );
            // Longer than Claude's own two-minute limit for a command that names none.
            let hold = std::env::var("ONETHO_LIVE_HOLD").map_or(20, |hold| hold.parse().unwrap());
            std::thread::sleep(Duration::from_secs(hold));
            assert_eq!(job()["status"], "blocked", "still waiting: {}", job());
        } else {
        wait("the turn", &|| {
            job()["status"] == "running" && (agent == "grok" || job()["threadId"].is_string())
        });
        if agent == "codex" {
            // The turn id follows the thread by a moment.
            std::thread::sleep(Duration::from_secs(3));
        }
        }
        let id = job()["id"].clone();
        let sent = call(
            "oc_send",
            serde_json::json!({ "jobId": id, "message": message }),
        );
        println!("{agent}: sent after {:?}: {sent}", started.elapsed());
        wait("the end", &|| {
            job()["status"] != "running" && job()["status"] != "queued"
        });
        std::thread::sleep(Duration::from_secs(1));
        let end = job();
        println!(
            "{agent}: {:?} {} {}",
            started.elapsed(),
            end["status"],
            end["summary"]
        );
        // Each turn that ends is one delivery, so a message that had to wait would make two.
        let check = call("oc_check", serde_json::json!({ "waitMs": 0 }));
        let turns = check["deliveries"].as_array().map_or(0, Vec::len);
        println!("turns {turns} confirmed {}", rooms.0.lock().unwrap().len());
        core.cancel_jobs(&[id.as_str().unwrap().to_string()]);
        if !ask {
            let _ = std::fs::remove_file(grok_home.join("hooks/onetho-worker.json"));
        }
        let _ = std::fs::remove_dir_all(&dir);
        assert!(end["summary"].as_str().unwrap().contains(&word));
        assert_eq!(
            (turns, rooms.0.lock().unwrap().len()),
            (1, usize::from(!ask))
        );
    }

    /// Runs a real Claude or Codex worker (`ONETHO_LIVE_AGENT`), which spends its quota.
    #[test]
    #[ignore]
    fn live_token_limit_warns_stops_and_refuses() {
        use crate::orchestrator_core::{call_tool, Core, Launcher};
        use std::time::{Duration, Instant};

        let agent = std::env::var("ONETHO_LIVE_AGENT").expect("ONETHO_LIVE_AGENT");
        let program = crate::cli_resolver::find_windows_cli_launcher(&agent).expect("agent");
        let core = Core::default();
        core.set_launcher(match agent.as_str() {
            "claude" => Launcher::claude_headless(program),
            _ => Launcher::codex_app_server(program),
        });
        let limit = |job: u64, day: u64| {
            let settings = serde_json::json!({ "roles": [], "maxConcurrent": 1,
                "defaultTimeoutSeconds": 240, "jobTokenLimit": job, "dayTokenLimit": day });
            core.apply_settings(serde_json::from_value(settings).unwrap());
        };
        let dir = std::env::temp_dir().join(format!("onetho-live-{}", nanoid::nanoid!(6)));
        std::fs::create_dir_all(&dir).unwrap();
        for n in 1..=8 {
            std::fs::write(dir.join(format!("part{n}.txt")), format!("part {n}\n")).unwrap();
        }
        let call = |tool: &str, arguments: serde_json::Value| {
            call_tool(&core, tool, arguments.as_object().unwrap(), None)
        };
        let job = || core.snapshot()["jobs"][0].clone();
        let ended = |what: &str| {
            let deadline = Instant::now() + Duration::from_secs(240);
            while ["running", "queued"].contains(&job()["status"].as_str().unwrap()) {
                assert!(Instant::now() < deadline, "timed out: {what}: {}", job());
                std::thread::sleep(Duration::from_millis(50));
            }
            let end = job();
            println!(
                "{agent} {what}: {} {} spent {} cost {} last {}",
                end["status"], end["outcome"], end["tokenSpend"], end["costUsd"], end["tokens"]
            );
            end
        };

        limit(100_000_000, 0);
        let mut task = serde_json::json!({ "agent": agent, "cwd": dir.to_string_lossy(),
            "tasks": ["Answer with the single word one."] });
        if agent != "claude" {
            task["readOnly"] = serde_json::json!(true);
        }
        call("oc_delegate", task).unwrap();
        let spent = ended("first turn")["tokenSpend"].as_u64().unwrap();
        assert!(spent > 0);

        // The limit lands so that the next turn crosses 80% but not the limit.
        limit(spent * 5 / 4 + 1, 0);
        let send = |text: &str| {
            call(
                "oc_send",
                serde_json::json!({ "jobId": "job-01", "message": text }),
            )
        };
        send("Answer with the single word two.").unwrap();
        ended("second turn");
        let check = call("oc_check", serde_json::json!({})).unwrap();
        let kinds: Vec<_> = check["deliveries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|delivery| delivery["type"].to_string())
            .collect();
        println!("{agent} deliveries: {kinds:?}");

        limit(1, 0);
        println!("{agent} refused: {}", send("More.").unwrap_err());
        limit(0, 1);
        println!("{agent} day: {}", send("More.").unwrap_err());

        limit(100_000_000, 0);
        send(
            "Read part1.txt to part8.txt in order, one file per step, never two at once. Then \
            answer with the text of part8.txt.",
        )
        .unwrap();
        limit(1, 0);
        let stopped = ended("stopped turn");
        println!("{agent} report: {}", stopped["summary"]);
        core.cancel_jobs(&["job-01".into()]);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(kinds
            .iter()
            .any(|kind| kind.contains("worker_token_warning")));
        assert_eq!(stopped["outcome"], "token_limit");
    }

    #[test]
    fn session_start_runs_curl_directly_because_claude_skips_http_there() {
        let settings = claude_hooks_settings(ENDPOINT, "tok_en-1", "pty-1", false, false);
        let handler = &settings["hooks"]["SessionStart"][0]["hooks"][0];
        let args: Vec<&str> = handler["args"]
            .as_array()
            .expect("exec form needs an argument list")
            .iter()
            .filter_map(|arg| arg.as_str())
            .collect();

        assert_eq!(handler["type"], "command");
        assert!(args.contains(&"X-Alethe-Token:tok_en-1"));
        assert!(args.contains(&"X-Alethe-Planner:pty-1"));
        assert!(args.contains(&"@-"));
        assert_eq!(args.last(), Some(&"http://127.0.0.1:9123/hook"));
    }

    #[test]
    fn every_other_event_keeps_the_http_handler() {
        let settings = claude_hooks_settings(ENDPOINT, "token", "pty-1", true, false);
        let hooks = settings["hooks"].as_object().expect("hooks object");

        assert_eq!(settings["teammateMode"], "in-process");
        for (event, handlers) in hooks {
            if event == "SessionStart" {
                continue;
            }
            assert_eq!(handlers[0]["hooks"][0]["type"], "http", "{event}");
        }
        assert!(hooks.contains_key("UserPromptSubmit"));
        assert!(hooks.contains_key("SubagentStart"));
    }

    #[test]
    fn a_planner_id_unsafe_for_a_header_drops_only_session_start() {
        let settings = claude_hooks_settings(ENDPOINT, "token", "pty 1\r\nX-Evil: 1", false, false);
        let hooks = settings["hooks"].as_object().expect("hooks object");

        assert!(!hooks.contains_key("SessionStart"));
        assert!(hooks.contains_key("UserPromptSubmit"));
    }

    fn events(hooks: &serde_json::Map<String, serde_json::Value>) -> Vec<String> {
        let mut names: Vec<String> = hooks.keys().cloned().collect();
        names.sort();
        names
    }

    fn entry<'a>(
        hooks: &'a serde_json::Map<String, serde_json::Value>,
        event: &str,
    ) -> &'a serde_json::Value {
        &hooks[event][0]["hooks"][0]
    }

    #[test]
    fn session_variant_without_voice_only_tracks_the_session() {
        let hooks = build_hooks("http://127.0.0.1:9123", "tok", "pty-1", false, false);
        assert_eq!(events(&hooks), vec!["SessionStart", "UserPromptSubmit"]);
    }

    #[test]
    fn voice_adds_tool_stop_and_permission_events_to_the_session_variant() {
        let hooks = build_hooks("http://127.0.0.1:9123", "tok", "pty-1", false, true);
        assert_eq!(
            events(&hooks),
            vec![
                "PermissionRequest",
                "PostToolUse",
                "PreToolUse",
                "SessionStart",
                "Stop",
                "UserPromptSubmit"
            ]
        );
        assert_eq!(
            entry(&hooks, "PermissionRequest")["timeout"],
            PERMISSION_HOOK_TIMEOUT_SECS
        );
        assert_eq!(entry(&hooks, "PreToolUse")["timeout"], 5);
        assert_eq!(
            entry(&hooks, "PreToolUse")["headers"]["X-Alethe-Voice-Only"],
            "1"
        );
        assert!(entry(&hooks, "SessionStart")["headers"]
            .get("X-Alethe-Voice-Only")
            .is_none());
    }

    #[test]
    fn voice_on_the_full_variant_registers_no_event_twice() {
        let hooks = build_hooks("http://127.0.0.1:9123", "tok", "pty-1", true, true);
        for event in ["PreToolUse", "PostToolUse", "Stop"] {
            assert_eq!(
                hooks[event].as_array().unwrap().len(),
                1,
                "{event} registered twice"
            );
            assert!(
                entry(&hooks, event)["headers"]
                    .get("X-Alethe-Voice-Only")
                    .is_none(),
                "{event} belongs to the orchestrator variant, so it is not voice-only"
            );
        }
        assert_eq!(
            entry(&hooks, "PermissionRequest")["headers"]["X-Alethe-Voice-Only"],
            "1"
        );
        assert!(hooks.contains_key("SubagentStart"));
    }

    #[test]
    fn every_http_hook_carries_the_token_and_the_planner() {
        let hooks = build_hooks("http://127.0.0.1:9123", "tok", "pty-1", true, true);
        // SessionStart runs curl, which carries both in its arguments (tested above).
        for (event, _) in hooks.iter().filter(|(event, _)| *event != "SessionStart") {
            let headers = &entry(&hooks, event)["headers"];
            assert_eq!(headers["X-Alethe-Token"], "tok", "{event}");
            assert_eq!(headers["X-Alethe-Planner"], "pty-1", "{event}");
            assert_eq!(entry(&hooks, event)["url"], "http://127.0.0.1:9123/hook");
        }
    }

    #[test]
    fn every_hook_event_redacts_payload_content() {
        for event in [
            "SessionStart",
            "UserPromptSubmit",
            "SubagentStart",
            "SubagentStop",
            "PreToolUse",
            "PostToolUse",
            "PermissionRequest",
            "Stop",
            "custom-event",
        ] {
            let body = serde_json::json!({
                "hook_event_name": event,
                "prompt": "secret-prompt",
                "tool_input": { "command": "secret-command" },
                "tool_response": "secret-file-contents",
                "transcript_path": "secret-path",
            })
            .to_string();
            let line = hook_log_line(&body);
            assert!(!line.contains("secret-"), "{event} leaked payload content");
        }
    }

    #[test]
    fn hook_logs_redact_untrusted_event_and_tool_names() {
        let body = serde_json::json!({
            "hook_event_name": "secret-event\nforged-log",
            "tool_name": "secret-tool",
            "agent_id": "secret-agent",
            "agent_type": "secret-type",
        })
        .to_string();
        let line = hook_log_line(&body);
        assert!(!line.contains("secret-"));
        assert!(!line.contains('\n'));
    }

    #[test]
    fn toml_string_escapes_windows_paths() {
        let path = r#"C:\Users\kauam\AppData\Local\Temp\alethe-\"bridge\".ps1"#;
        let document = format!("path = {}", toml_string(path))
            .parse::<toml_edit::DocumentMut>()
            .expect("generated path should be valid TOML");

        assert_eq!(document["path"].as_str(), Some(path));
    }

    /// A private folder per test, standing in for the app's local data folder.
    fn scripts_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("alethe-codex-scripts-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn codex_scripts_carry_neither_the_token_nor_the_endpoint() {
        let dir = scripts_dir("token");
        let token = super::init_token();
        let forwarder = super::write_codex_hook_forwarder(&dir, 8125).unwrap();
        let bridge = super::write_codex_mcp_bridge(&dir, "0a1b2c3d", 8125, token).unwrap();
        for path in [&forwarder, &bridge] {
            let script = std::fs::read_to_string(path).unwrap();
            assert!(!script.contains(token), "{}", path.display());
            assert!(!script.contains("8125"), "{}", path.display());
            assert!(path.starts_with(&dir), "{}", path.display());
        }
        assert!(std::fs::read_to_string(&forwarder).unwrap().contains("listener.json"));
        let listener: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("listener.json")).unwrap()).unwrap();
        assert_eq!(listener["token"], token);
        assert_eq!(listener["endpoint"], "http://127.0.0.1:8125");
        assert!(!dir.join("listener.json.tmp").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn codex_hook_forwarder_retries_and_reports_failures() {
        let dir = scripts_dir("forwarder");
        let path = super::write_codex_hook_forwarder(&dir, 8124).expect("hook forwarder should be written");
        let script = std::fs::read_to_string(&path).expect("hook forwarder should be readable");
        let removed = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir_all(&dir);

        assert!(
            !script.contains("catch {}"),
            "hook forwarder should not swallow request failures"
        );
        assert!(
            script.contains("[Console]::Error.WriteLine("),
            "hook forwarder should report request failures on stderr"
        );
        assert!(
            script.contains("for ($attempt = 0; $attempt -lt 3; $attempt++)"),
            "hook forwarder should retry transient delivery failures"
        );
        assert!(
            !script.contains("exit 1"),
            "hook forwarder should not fail Codex hooks while the app is closed"
        );
        removed.expect("generated hook forwarder should be removable");
    }

    fn bridge_scratch() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("alethe-bridge-test-{}", nanoid::nanoid!(8)));
        std::fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    #[test]
    fn codex_mcp_bridge_script_speaks_utf8_both_ways() {
        let script = super::codex_mcp_bridge_script();

        assert!(
            script.is_ascii(),
            "Windows PowerShell reads a BOM-less script as ANSI"
        );
        assert!(script.contains("New-Object System.Text.UTF8Encoding $false"));
        assert!(script.contains("[Console]::InputEncoding = $utf8"));
        assert!(script.contains("[Console]::OutputEncoding = $utf8"));
        assert!(script.contains("[Console]::OpenStandardInput(), $utf8"));
        assert!(script.contains("[Console]::OpenStandardOutput(), $utf8"));
        assert!(script.contains("$utf8.GetBytes($line)"));
        assert!(script.contains("'application/json; charset=utf-8'"));
        assert!(script.contains("$resp.GetResponseStream(), $utf8"));
        assert!(!script.contains("Invoke-WebRequest") && !script.contains("Invoke-RestMethod"));
    }

    #[test]
    fn codex_mcp_bridge_script_answers_failures_with_a_json_rpc_error() {
        let script = super::codex_mcp_bridge_script();

        assert!(script.contains("Send-RpcError $id -32000 $reason"));
        assert!(script.contains("if ($null -eq $id) { return }"));
        assert!(script.contains("if ($status -eq 401)"));
        assert!(script.contains("Another Onetho instance"));
        assert!(script.contains("[Console]::Error.WriteLine('[alethe-mcp] ' + $reason)"));
    }

    #[test]
    fn codex_mcp_bridge_keeps_secrets_out_of_the_shared_script() {
        let dir = bridge_scratch();
        let path = super::write_codex_mcp_bridge(&dir, "0a1b2c3d", 8123, "tok'en")
            .expect("bridge should be written");
        let script = std::fs::read_to_string(&path).expect("bridge script should be readable");
        let endpoint: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("alethe-codex-mcp-0a1b2c3d.json")).unwrap(),
        )
        .unwrap();
        let default_tag =
            std::fs::read_to_string(dir.join("alethe-codex-mcp-default.txt")).unwrap();
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(path.file_name().unwrap(), "alethe-codex-mcp-bridge.ps1");
        assert_eq!(script, super::codex_mcp_bridge_script());
        assert!(!script.contains("tok'en") && !script.contains("8123"));
        assert_eq!(endpoint["port"], 8123);
        assert_eq!(endpoint["token"], "tok'en");
        assert_eq!(default_tag, "0a1b2c3d");
    }

    #[test]
    fn codex_mcp_server_block_is_the_same_for_every_instance_and_forwards_the_planner() {
        let dir = bridge_scratch();
        let dev = super::write_codex_mcp_bridge(&dir, "11111111", 9123, "a").unwrap();
        let installed = super::write_codex_mcp_bridge(&dir, "22222222", 9124, "b").unwrap();
        let block = super::codex_mcp_server_block(&installed);
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(super::codex_mcp_server_block(&dev), block);
        let document = block
            .parse::<toml_edit::DocumentMut>()
            .expect("server block should be valid TOML");
        let env_vars: Vec<&str> = document["mcp_servers"]["onetho"]["env_vars"]
            .as_array()
            .expect("env_vars list")
            .iter()
            .filter_map(|value| value.as_str())
            .collect();
        assert_eq!(env_vars, vec!["ALETHE_PLANNER", "ALETHE_INSTANCE"]);
    }

    #[test]
    fn codex_mcp_config_migrates_the_managed_server_and_preserves_user_entries() {
        let existing = r#"[mcp_servers.custom]
command = "custom-server"

# alethe-managed-mcp-start
[mcp_servers.alethe]
command = "old-bridge"
# alethe-managed-mcp-end
"#;
        let script = std::path::Path::new("bridge.ps1");
        let body = super::update_codex_mcp_config(existing, script).expect("migrated config");
        let config = body.parse::<toml_edit::DocumentMut>().expect("valid TOML");
        let servers = &config["mcp_servers"];
        assert!(servers.get("alethe").is_none());
        assert_eq!(servers["custom"]["command"].as_str(), Some("custom-server"));
        assert_eq!(servers["onetho"]["command"].as_str(), Some("powershell.exe"));
        assert_eq!(super::update_codex_mcp_config(&body, script), Ok(body));
    }

    #[test]
    fn codex_mcp_config_rejects_a_user_owned_onetho_registration() {
        let existing = r#"[mcp_servers."onetho"]
command = "custom-server"
"#;
        let script = std::path::Path::new("bridge.ps1");
        assert!(super::update_codex_mcp_config(existing, script).is_err());
    }

    #[test]
    fn cursor_mcp_config_upserts_managed_onetho_and_preserves_others() {
        let existing = r#"{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] }
  }
}"#;
        let wrapper = std::path::Path::new(r"C:\Temp\onetho-mcp-pty-1.ps1");
        let body = super::update_cursor_mcp_config(existing, wrapper).expect("merged");
        let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            parsed["mcpServers"]["playwright"]["command"],
            "npx"
        );
        assert_eq!(
            parsed["mcpServers"]["onetho"]["command"],
            "powershell.exe"
        );
        assert!(super::cursor_server_is_onetho_managed(
            &parsed["mcpServers"]["onetho"]
        ));
        assert!(parsed["mcpServers"]["onetho"]["args"]
            .as_array()
            .unwrap()
            .iter()
            .any(|value| value.as_str() == Some(r"C:\Temp\onetho-mcp-pty-1.ps1")));
        let again = super::update_cursor_mcp_config(&body, wrapper).expect("idempotent");
        assert_eq!(again, body);
    }

    #[test]
    fn cursor_mcp_config_rejects_a_user_owned_onetho_registration() {
        let existing = r#"{
  "mcpServers": {
    "onetho": { "command": "custom-server" }
  }
}"#;
        let wrapper = std::path::Path::new("bridge.ps1");
        assert!(super::update_cursor_mcp_config(existing, wrapper).is_err());
    }

    #[test]
    fn grok_mcp_config_migrates_managed_block_and_preserves_user_entries() {
        let existing = r#"[mcp_servers.custom]
command = "custom-server"

# alethe-managed-mcp-start
[mcp_servers.onetho]
command = "old-bridge"
# alethe-managed-mcp-end
"#;
        let wrapper = std::path::Path::new("wrapper.ps1");
        let body = super::update_grok_mcp_config(existing, wrapper).expect("migrated");
        let config = body.parse::<toml_edit::DocumentMut>().expect("valid TOML");
        assert_eq!(
            config["mcp_servers"]["custom"]["command"].as_str(),
            Some("custom-server")
        );
        assert_eq!(
            config["mcp_servers"]["onetho"]["command"].as_str(),
            Some("powershell.exe")
        );
    }

    #[test]
    fn grok_mcp_config_rejects_a_user_owned_onetho_registration() {
        let existing = r#"[mcp_servers.onetho]
command = "custom-server"
"#;
        let wrapper = std::path::Path::new("wrapper.ps1");
        assert!(super::update_grok_mcp_config(existing, wrapper).is_err());
    }

    #[test]
    fn planner_mcp_wrapper_pins_planner_and_instance() {
        let dir = bridge_scratch();
        let bridge = super::write_codex_mcp_bridge(&dir, "0a1b2c3d", 8123, "tok").unwrap();
        let wrapper =
            super::write_planner_mcp_wrapper(&dir, "pty-planner-1", &bridge).expect("wrapper");
        let body = std::fs::read_to_string(&wrapper).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(body.contains("$env:ALETHE_PLANNER = 'pty-planner-1'"));
        assert!(body.contains("$env:ALETHE_INSTANCE = '"));
        assert!(body.contains(bridge.file_name().unwrap().to_str().unwrap()));
    }

    fn legacy_hooks(script: &str) -> String {
        ["SubagentStart", "SubagentStop"]
            .iter()
            .map(|event| {
                format!(
                    "[[hooks.{event}]]\nmatcher = \".*\"\n\n[[hooks.{event}.hooks]]\ntype = \"command\"\ncommand = \"true\"\ncommandWindows = 'powershell.exe -File \"C:\\Temp\\alethe-codex-hook-forward-{script}.ps1\"'\ntimeout = 5\n\n"
                )
            })
            .collect()
    }

    #[test]
    fn legacy_alethe_hook_blocks_are_removed_and_everything_else_stays() {
        let body = format!(
            "# vault config\n[mcp_servers.obsidian]\ncommand = \"npx\"\n\n{}\n\n{}# my own hook\n[[hooks.Stop]]\nmatcher = \".*\"\n\n[[hooks.Stop.hooks]]\ntype = \"command\"\ncommand = \"notify\"\n",
            legacy_hooks("9123-abc"),
            legacy_hooks("d03793a5"),
        );

        let stripped = strip_legacy_codex_hooks(&body);

        assert!(!stripped.contains("alethe-codex-hook-forward-"));
        assert!(!stripped.contains("SubagentStart"));
        assert!(stripped.starts_with("# vault config\n[mcp_servers.obsidian]\ncommand = \"npx\"\n"));
        assert!(stripped.contains("# my own hook\n[[hooks.Stop]]"));
        assert!(stripped.contains("command = \"notify\""));
        assert!(!stripped.contains("\n\n\n"));
        stripped
            .parse::<toml_edit::DocumentMut>()
            .expect("still valid TOML");
    }

    #[test]
    fn a_hook_group_that_also_runs_the_users_command_is_kept() {
        let body = "[[hooks.SubagentStart]]\nmatcher = \".*\"\n\n[[hooks.SubagentStart.hooks]]\ntype = \"command\"\ncommand = \"true\"\ncommandWindows = 'alethe-codex-hook-forward-1.ps1'\n\n[[hooks.SubagentStart.hooks]]\ntype = \"command\"\ncommand = \"log-subagent\"\n";

        assert_eq!(strip_legacy_codex_hooks(body), body.trim_end_matches('\n'));
    }
}

#[cfg(test)]
mod voice_hooked_tests {
    use super::VoiceHookedPtys;

    #[test]
    fn a_voice_hook_file_records_its_planner_and_a_plain_one_does_not() {
        let hooked = VoiceHookedPtys::default();
        hooked.note("pty-voice", true);
        hooked.note("pty-plain", false);
        assert_eq!(hooked.list(), vec!["pty-voice".to_string()]);
    }

    #[test]
    fn a_plain_rewrite_for_the_same_planner_forgets_it() {
        let hooked = VoiceHookedPtys::default();
        hooked.note("pty-1", true);
        hooked.note("pty-1", false);
        assert!(hooked.list().is_empty());
    }
}

#[cfg(test)]
mod permission_tests {
    use super::{
        permission_decision_body, require_main_window, PendingPermissions, PermissionBehavior,
        PermissionResponder, PERMISSION_HOLD,
    };
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    type Answers = Arc<Mutex<Vec<Option<String>>>>;

    struct Recorder(Answers);

    impl PermissionResponder for Recorder {
        fn answer(self: Box<Self>, body: Option<String>) {
            self.0.lock().unwrap().push(body);
        }
    }

    fn held(
        pending: &PendingPermissions,
        planner: &str,
        answers: &Answers,
        now: Instant,
    ) -> String {
        pending.hold(
            planner.to_string(),
            Box::new(Recorder(answers.clone())),
            now,
        )
    }

    #[test]
    fn allow_answers_with_the_documented_decision_shape() {
        let body = permission_decision_body(PermissionBehavior::Allow, Some("ignored")).unwrap();
        let value: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            value["hookSpecificOutput"]["hookEventName"],
            "PermissionRequest"
        );
        assert_eq!(value["hookSpecificOutput"]["decision"]["behavior"], "allow");
        assert!(value["hookSpecificOutput"]["decision"]
            .get("message")
            .is_none());
    }

    #[test]
    fn deny_carries_the_spoken_reason() {
        let body = permission_decision_body(PermissionBehavior::Deny, Some(" use pnpm ")).unwrap();
        let value: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["hookSpecificOutput"]["decision"]["behavior"], "deny");
        assert_eq!(
            value["hookSpecificOutput"]["decision"]["message"],
            "use pnpm"
        );
    }

    #[test]
    fn defer_answers_with_no_decision() {
        assert_eq!(
            permission_decision_body(PermissionBehavior::Defer, None),
            None
        );
    }

    #[test]
    fn a_decision_answers_the_held_request_once() {
        let pending = PendingPermissions::default();
        let answers: Answers = Arc::default();
        let id = held(&pending, "pty-1", &answers, Instant::now());

        pending
            .decide(&id, PermissionBehavior::Allow, None)
            .unwrap();
        assert_eq!(answers.lock().unwrap().len(), 1);
        assert!(answers.lock().unwrap()[0]
            .as_deref()
            .unwrap()
            .contains("allow"));
        assert!(pending.decide(&id, PermissionBehavior::Deny, None).is_err());
        assert_eq!(answers.lock().unwrap().len(), 1);
    }

    #[test]
    fn an_unknown_id_is_refused() {
        let pending = PendingPermissions::default();
        assert!(pending
            .decide("nope", PermissionBehavior::Allow, None)
            .is_err());
    }

    #[test]
    fn a_request_past_its_deadline_is_released_without_a_decision() {
        let pending = PendingPermissions::default();
        let answers: Answers = Arc::default();
        let start = Instant::now();
        let id = held(&pending, "pty-1", &answers, start);

        assert!(pending
            .release_expired(start + Duration::from_secs(10))
            .is_empty());
        let released = pending.release_expired(start + PERMISSION_HOLD);
        assert_eq!(released, vec![id]);
        assert_eq!(*answers.lock().unwrap(), vec![None]);
    }

    #[test]
    fn hold_is_shorter_than_the_hook_timeout() {
        assert!(PERMISSION_HOLD.as_secs() < super::PERMISSION_HOOK_TIMEOUT_SECS);
    }

    #[test]
    fn only_targeted_terminals_are_held_and_leaving_the_targets_releases() {
        let pending = PendingPermissions::default();
        let answers: Answers = Arc::default();
        assert!(!pending.is_target("pty-1"));
        assert!(pending.set_targets(vec!["pty-1".to_string()]).is_empty());
        assert!(pending.is_target("pty-1"));
        assert!(!pending.is_target("pty-2"));

        let id = held(&pending, "pty-1", &answers, Instant::now());
        let released = pending.set_targets(Vec::new());
        assert_eq!(released, vec![id]);
        assert_eq!(*answers.lock().unwrap(), vec![None]);
        assert!(!pending.is_target("pty-1"));
    }

    #[test]
    fn shutdown_releases_everything() {
        let pending = PendingPermissions::default();
        let answers: Answers = Arc::default();
        held(&pending, "a", &answers, Instant::now());
        held(&pending, "b", &answers, Instant::now());
        assert_eq!(pending.release_all().len(), 2);
        assert_eq!(*answers.lock().unwrap(), vec![None, None]);
    }

    #[test]
    fn only_the_main_window_may_decide() {
        assert!(require_main_window("main").is_ok());
        assert!(require_main_window("orchestration-x").is_err());
        assert!(require_main_window("voice-hud").is_err());
    }

    #[test]
    fn behavior_parsing_refuses_unknown_values() {
        assert_eq!(
            PermissionBehavior::parse("allow").unwrap(),
            PermissionBehavior::Allow
        );
        assert_eq!(
            PermissionBehavior::parse("deny").unwrap(),
            PermissionBehavior::Deny
        );
        assert_eq!(
            PermissionBehavior::parse("defer").unwrap(),
            PermissionBehavior::Defer
        );
        assert!(PermissionBehavior::parse("yes").is_err());
    }
}
