//! Starts, stops and checks the OpenAgentLink Hub that Onetho itself runs.
#![cfg_attr(not(windows), allow(dead_code, unused_imports))]

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::openagentlink::{Config, Topology};
use crate::orchestrator::OrchestratorState;
use crate::orchestrator_core::SHELL_RUNNING;

const UNSUPPORTED: &str = "OpenAgentLink is only supported on Windows.";
pub(crate) const HUB_OWNER_ID: &str = "openagentlink-hub";
const HUB_SHELL_NAME: &str = "OpenAgentLink Hub";
const DEFAULT_LOCAL: &str = r"C:\ProgramData\OwnerCode\OpenAgentLink";
const DEFAULT_LAN: &str = r"C:\ProgramData\OwnerCode\OpenAgentLink-LAN";
const STATUS_TIMEOUT: Duration = Duration::from_secs(15);
/// One start at a time: a second one would restart the terminal the first has just opened.
static START_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum HubRunState {
    Running,
    Stopped,
    Stale,
    Unknown,
}

impl HubRunState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Stopped => "stopped",
            Self::Stale => "stale",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HubStatusReport {
    state: &'static str,
    owned_by_app: bool,
    shell_id: Option<String>,
    shell_status: Option<String>,
    exit_code: Option<i32>,
    can_start: bool,
    cannot_start_reason: Option<&'static str>,
}

#[tauri::command]
pub(crate) async fn openagentlink_hub_status(app: AppHandle) -> Result<HubStatusReport, String> {
    #[cfg(not(windows))]
    {
        let _ = app;
        Err(UNSUPPORTED.into())
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || hub_status(&app))
            .await
            .map_err(|_| "OpenAgentLink Hub status check failed.".to_string())?
    }
}

#[tauri::command]
pub(crate) async fn openagentlink_hub_start(app: AppHandle) -> Result<HubStatusReport, String> {
    #[cfg(not(windows))]
    {
        let _ = app;
        Err(UNSUPPORTED.into())
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || hub_start(&app))
            .await
            .map_err(|_| "OpenAgentLink Hub start failed.".to_string())?
    }
}

#[tauri::command]
pub(crate) async fn openagentlink_hub_stop(app: AppHandle) -> Result<HubStatusReport, String> {
    #[cfg(not(windows))]
    {
        let _ = app;
        Err(UNSUPPORTED.into())
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || hub_stop(&app))
            .await
            .map_err(|_| "OpenAgentLink Hub stop failed.".to_string())?
    }
}

/// Ctrl+C on the Hub terminal Onetho started, then the usual exit; the shell host gives it 5 s.
/// Not prepared yet means this run started no Hub, so the exit does not prepare the core for it.
pub(crate) fn stop_owned_hub_before_exit(app: &AppHandle) {
    let state = app.state::<OrchestratorState>();
    let Some(shell_id) = running_app_shell(state.core()) else {
        return;
    };
    // An updater restart skips `quit_app`, so the windows would sit frozen during the wait.
    for window in app.webview_windows().values() {
        let _ = window.hide();
    }
    let _ = state.core().stop_shell(&shell_id);
}

fn running_app_shell(core: &crate::orchestrator_core::Core) -> Option<String> {
    core.snapshot()["shells"]
        .as_array()?
        .iter()
        .find_map(|shell| {
            let owner = shell.get("owner")?;
            if owner.get("kind")?.as_str()? != "app" || owner.get("id")?.as_str()? != HUB_OWNER_ID {
                return None;
            }
            if shell.get("status")?.as_str()? != SHELL_RUNNING {
                return None;
            }
            shell.get("id")?.as_str().map(str::to_owned)
        })
}

fn app_shell(core: &crate::orchestrator_core::Core) -> Option<Value> {
    core.snapshot()["shells"]
        .as_array()?
        .iter()
        .find_map(|shell| {
            let owner = shell.get("owner")?;
            if owner.get("kind")?.as_str()? == "app" && owner.get("id")?.as_str()? == HUB_OWNER_ID {
                Some(shell.clone())
            } else {
                None
            }
        })
}

#[cfg(windows)]
fn hub_status(app: &AppHandle) -> Result<HubStatusReport, String> {
    let profile = crate::paths::profile_data_dir(app)?;
    let state = app.state::<OrchestratorState>();
    crate::orchestrator::prepare_shells(app, &state);
    Ok(report(&profile, state.core()))
}

#[cfg(windows)]
fn hub_start(app: &AppHandle) -> Result<HubStatusReport, String> {
    let _starting = START_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let profile = crate::paths::profile_data_dir(app)?;
    let state = app.state::<OrchestratorState>();
    crate::orchestrator::prepare_shells(app, &state);
    let current = report(&profile, state.core());
    if !current.can_start {
        return Err(start_refusal(current.cannot_start_reason));
    }
    let config = Config::read_stored(&profile)?
        .ok_or_else(|| "OpenAgentLink is not configured for this Onetho profile.".to_string())?;
    let install = install_dir(&config.launcher_path)?;
    let script = oal_script(&install);
    let command = hub_start_command(&script, config.topology == Topology::Lan);
    let cwd = install.to_string_lossy();
    state
        .core()
        .open_app_shell(HUB_OWNER_ID, &command, HUB_SHELL_NAME, &cwd)?;
    Ok(report(&profile, state.core()))
}

#[cfg(windows)]
fn hub_stop(app: &AppHandle) -> Result<HubStatusReport, String> {
    let profile = crate::paths::profile_data_dir(app)?;
    let state = app.state::<OrchestratorState>();
    crate::orchestrator::prepare_shells(app, &state);
    let Some(shell_id) = running_app_shell(state.core()) else {
        return Err("Onetho did not start this Hub.".into());
    };
    state.core().stop_shell(&shell_id)?;
    Ok(report(&profile, state.core()))
}

fn start_refusal(reason: Option<&str>) -> String {
    match reason {
        Some("not_configured") => "OpenAgentLink is not configured.".into(),
        Some("off") => "OpenAgentLink is off.".into(),
        Some("state_root_not_default") => {
            "The Hub data folder is not the default folder for this topology.".into()
        }
        Some("already_running") => "The OpenAgentLink Hub is already running.".into(),
        Some("unsupported") => UNSUPPORTED.into(),
        _ => "The OpenAgentLink Hub cannot be started.".into(),
    }
}

#[cfg(windows)]
fn report(profile: &Path, core: &crate::orchestrator_core::Core) -> HubStatusReport {
    let shell = app_shell(core);
    let owned_by_app = shell
        .as_ref()
        .and_then(|shell| shell.get("status"))
        .and_then(Value::as_str)
        == Some(SHELL_RUNNING);
    let shell_id = shell
        .as_ref()
        .and_then(|shell| shell.get("id"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let shell_status = shell
        .as_ref()
        .and_then(|shell| shell.get("status"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let exit_code = shell
        .as_ref()
        .and_then(|shell| shell.get("exitCode"))
        .and_then(Value::as_i64)
        .map(|code| code as i32);

    let (run, reason) = start_gate(profile);
    HubStatusReport {
        state: run.as_str(),
        owned_by_app,
        shell_id,
        shell_status,
        exit_code,
        can_start: reason.is_none(),
        cannot_start_reason: reason,
    }
}

#[cfg(windows)]
fn start_gate(profile: &Path) -> (HubRunState, Option<&'static str>) {
    let stored = match Config::read_stored(profile) {
        Ok(stored) => stored,
        Err(_) => return (HubRunState::Unknown, Some("not_configured")),
    };
    let Some(config) = stored else {
        return (HubRunState::Unknown, Some("not_configured"));
    };
    if config.topology == Topology::Off {
        return (HubRunState::Unknown, Some("off"));
    }
    if config.validate().is_err() || !oal_script_ready(&config) {
        return (HubRunState::Unknown, Some("not_configured"));
    }
    if !state_root_is_default(&config) {
        return (probe(&config), Some("state_root_not_default"));
    }
    let run = probe(&config);
    let reason = cannot_start_reason(true, true, false, true, run == HubRunState::Running);
    (run, reason)
}

/// `None` means the Hub may be started. The checks run in the order the page explains them.
pub(crate) fn cannot_start_reason(
    windows: bool,
    configured: bool,
    off: bool,
    default_state_root: bool,
    already_running: bool,
) -> Option<&'static str> {
    if !windows {
        return Some("unsupported");
    }
    if !configured {
        return Some("not_configured");
    }
    if off {
        return Some("off");
    }
    if !default_state_root {
        return Some("state_root_not_default");
    }
    if already_running {
        return Some("already_running");
    }
    None
}

fn state_root_is_default(config: &Config) -> bool {
    let expected = match config.topology {
        Topology::Local => DEFAULT_LOCAL,
        Topology::Lan => DEFAULT_LAN,
        Topology::Off => return false,
    };
    same_folder(&config.state_root.to_string_lossy(), expected)
}

pub(crate) fn same_folder(left: &str, right: &str) -> bool {
    normalize_folder(left) == normalize_folder(right)
}

fn normalize_folder(path: &str) -> String {
    let mut normalized = path.replace('/', "\\");
    while normalized.ends_with('\\') && normalized.len() > 3 {
        normalized.pop();
    }
    normalized.to_lowercase()
}

fn install_dir(launcher: &Path) -> Result<PathBuf, String> {
    launcher
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "The OpenAgentLink launcher has no installation folder.".to_string())
}

fn oal_script(install: &Path) -> PathBuf {
    install.join("standalone").join("oal").join("oal.mjs")
}

fn oal_script_ready(config: &Config) -> bool {
    install_dir(&config.launcher_path)
        .map(|install| oal_script(&install).is_file())
        .unwrap_or(false)
}

pub(crate) fn hub_start_command(script: &Path, lan: bool) -> String {
    let quoted = powershell_quote(&script.to_string_lossy());
    if lan {
        format!("& node {quoted} host on --lan")
    } else {
        format!("& node {quoted} host on")
    }
}

fn powershell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

#[cfg(windows)]
pub(crate) fn probe(config: &Config) -> HubRunState {
    let Ok(install) = install_dir(&config.launcher_path) else {
        return HubRunState::Unknown;
    };
    let script = oal_script(&install);
    if !script.is_file() {
        return HubRunState::Unknown;
    }
    match tauri::async_runtime::block_on(run_host_status(&script, &config.state_root)) {
        Ok(stdout) => parse_host_status(&stdout),
        Err(()) => {
            let _ = crate::logging::record_app_event(
                "openagentlink.hub_status_failed".to_string(),
                "oal host status gave no usable answer".to_string(),
            );
            HubRunState::Unknown
        }
    }
}

#[cfg(windows)]
async fn run_host_status(script: &Path, state_root: &Path) -> Result<Vec<u8>, ()> {
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const MAX_OUTPUT: u64 = 256 * 1024;
    let mut child = tokio::process::Command::new("node")
        .arg(script)
        .args(["host", "status", "--state-root"])
        .arg(state_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| ())?;
    let stdout_pipe = child.stdout.take().ok_or(())?;
    let mut stdout = Vec::new();
    tokio::time::timeout(STATUS_TIMEOUT, async {
        stdout_pipe
            .take(MAX_OUTPUT + 1)
            .read_to_end(&mut stdout)
            .await
            .map_err(|_| ())?;
        if stdout.len() as u64 > MAX_OUTPUT {
            return Err(());
        }
        let status = child.wait().await.map_err(|_| ())?;
        if status.success() {
            Ok(stdout)
        } else {
            Err(())
        }
    })
    .await
    .map_err(|_| ())?
}

/// Reads only `running` and `staleMarker`. The rest of the payload is ignored.
pub(crate) fn parse_host_status(stdout: &[u8]) -> HubRunState {
    let Ok(value) = serde_json::from_slice::<Value>(stdout) else {
        return HubRunState::Unknown;
    };
    let Some(running) = value.get("running").and_then(Value::as_bool) else {
        return HubRunState::Unknown;
    };
    if running {
        return HubRunState::Running;
    }
    if value.get("staleMarker").and_then(Value::as_bool) == Some(true) {
        return HubRunState::Stale;
    }
    HubRunState::Stopped
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn reads_running_stopped_stale_and_unexpected_host_status() {
        assert_eq!(
            parse_host_status(br#"{"running":true,"active":{"pid":42},"machines":["secret"]}"#),
            HubRunState::Running
        );
        assert_eq!(
            parse_host_status(br#"{"running":false}"#),
            HubRunState::Stopped
        );
        assert_eq!(
            parse_host_status(br#"{"running":false,"staleMarker":true}"#),
            HubRunState::Stale
        );
        assert_eq!(parse_host_status(br#"{"ok":true}"#), HubRunState::Unknown);
        assert_eq!(parse_host_status(b"not json"), HubRunState::Unknown);
    }

    #[test]
    fn can_start_reports_each_refusal() {
        assert_eq!(
            cannot_start_reason(false, true, false, true, false),
            Some("unsupported")
        );
        assert_eq!(
            cannot_start_reason(true, false, false, true, false),
            Some("not_configured")
        );
        assert_eq!(
            cannot_start_reason(true, true, true, true, false),
            Some("off")
        );
        assert_eq!(
            cannot_start_reason(true, true, false, false, false),
            Some("state_root_not_default")
        );
        assert_eq!(
            cannot_start_reason(true, true, false, true, true),
            Some("already_running")
        );
        assert_eq!(cannot_start_reason(true, true, false, true, false), None);
    }

    #[test]
    fn builds_the_powershell_line_for_local_lan_quotes_and_spaces() {
        assert_eq!(
            hub_start_command(Path::new(r"C:\OAL\standalone\oal\oal.mjs"), false),
            r"& node 'C:\OAL\standalone\oal\oal.mjs' host on"
        );
        assert_eq!(
            hub_start_command(Path::new(r"C:\OAL\standalone\oal\oal.mjs"), true),
            r"& node 'C:\OAL\standalone\oal\oal.mjs' host on --lan"
        );
        assert_eq!(
            hub_start_command(Path::new(r"C:\OAL Tools\it's\oal.mjs"), false),
            r"& node 'C:\OAL Tools\it''s\oal.mjs' host on"
        );
    }

    #[test]
    fn compares_state_roots_without_case_slash_or_trailing_separator() {
        assert!(same_folder(
            r"C:\ProgramData\OwnerCode\OpenAgentLink\",
            "c:/programdata/ownercode/openagentlink"
        ));
        assert!(!same_folder(
            r"C:\ProgramData\OwnerCode\OpenAgentLink-LAN",
            DEFAULT_LOCAL
        ));
    }
}
