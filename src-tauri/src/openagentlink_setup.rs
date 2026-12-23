//! Detects an OpenAgentLink installation and reads or writes the profile configuration.
#![cfg_attr(not(windows), allow(dead_code, unused_imports))]

use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::AppHandle;

use crate::openagentlink::{Config, Topology, CONTRACT_ERROR, HUB_UNAVAILABLE};

const CONFIG_FILE: &str = "openagentlink.json";
const LAUNCHER_NAME: &str = "OpenAgentLink.ps1";
const PACKAGE_FILE: &str = "openagentlink-package.json";
const SUGGESTED_LOCAL: &str = r"C:\ProgramData\OwnerCode\OpenAgentLink";
const SUGGESTED_LAN: &str = r"C:\ProgramData\OwnerCode\OpenAgentLink-LAN";
#[cfg(not(windows))]
const UNSUPPORTED: &str = "OpenAgentLink is only supported on Windows.";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SetupState {
    #[cfg_attr(windows, allow(dead_code))]
    Unsupported,
    NotConfigured,
    Off,
    InvalidConfig,
    LauncherMissing,
    ContractMismatch,
    /// The launcher gave no usable answer, so nothing is known about the setup.
    CheckFailed,
    HubStopped,
    /// The Hub process is gone and its marker was left behind by a forced close.
    HubStale,
    Ready,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatusReport {
    state: SetupState,
    version: Option<String>,
    topology: Option<String>,
    roles: Vec<String>,
    /// Why the launcher check failed, when the state alone does not tell.
    detail: Option<String>,
}

impl StatusReport {
    fn new(state: SetupState, version: Option<String>, topology: Option<String>) -> Self {
        Self {
            state,
            version,
            topology,
            roles: Vec::new(),
            detail: None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DetectReport {
    launcher_path: Option<String>,
    version: Option<String>,
    suggested_state_root_local: String,
    suggested_state_root_lan: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalRolesInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    codex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    grok: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConfigReport {
    present: bool,
    /// The file exists but is not a JSON object; saving replaces it.
    invalid: bool,
    launcher_path: String,
    state_root: String,
    topology: String,
    terminal_roles: TerminalRolesInput,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConfigInput {
    launcher_path: String,
    state_root: String,
    topology: String,
    #[serde(default)]
    terminal_roles: TerminalRolesInput,
}

#[tauri::command]
pub(crate) async fn openagentlink_status(app: AppHandle) -> Result<StatusReport, String> {
    let profile = crate::paths::profile_data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || status(&profile))
        .await
        .map_err(|_| "OpenAgentLink status check failed.".to_string())?
}

#[tauri::command(async)]
pub(crate) fn openagentlink_detect() -> DetectReport {
    detect()
}

#[tauri::command(async)]
pub(crate) fn openagentlink_config_get(app: AppHandle) -> Result<ConfigReport, String> {
    #[cfg(not(windows))]
    {
        let _ = app;
        Err(UNSUPPORTED.into())
    }
    #[cfg(windows)]
    {
        let profile = crate::paths::profile_data_dir(&app)?;
        config_get(&profile)
    }
}

#[tauri::command(async)]
pub(crate) fn openagentlink_config_set(
    app: AppHandle,
    input: ConfigInput,
) -> Result<ConfigReport, String> {
    #[cfg(not(windows))]
    {
        let _ = (app, input);
        Err(UNSUPPORTED.into())
    }
    #[cfg(windows)]
    {
        let profile = crate::paths::profile_data_dir(&app)?;
        config_set(&profile, input)?;
        config_get(&profile)
    }
}

fn status(profile: &Path) -> Result<StatusReport, String> {
    #[cfg(not(windows))]
    {
        let _ = profile;
        Ok(StatusReport::new(SetupState::Unsupported, None, None))
    }
    #[cfg(windows)]
    {
        status_windows(profile)
    }
}

fn detect() -> DetectReport {
    #[cfg(not(windows))]
    {
        DetectReport {
            launcher_path: None,
            version: None,
            suggested_state_root_local: SUGGESTED_LOCAL.into(),
            suggested_state_root_lan: SUGGESTED_LAN.into(),
        }
    }
    #[cfg(windows)]
    {
        let launcher = detect_launcher(
            crate::cli_resolver::find_windows_cli_launcher("oal").as_deref(),
            default_launcher().as_deref(),
        );
        let version = launcher.as_deref().and_then(read_version);
        DetectReport {
            launcher_path: launcher.map(plain_path),
            version,
            suggested_state_root_local: SUGGESTED_LOCAL.into(),
            suggested_state_root_lan: SUGGESTED_LAN.into(),
        }
    }
}

#[cfg(windows)]
fn default_launcher() -> Option<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA")?;
    let path = PathBuf::from(local)
        .join("Programs")
        .join("OwnerCode")
        .join("OpenAgentLink")
        .join(LAUNCHER_NAME);
    path.is_file().then_some(path)
}

#[cfg(windows)]
fn detect_launcher(oal: Option<&Path>, fallback: Option<&Path>) -> Option<PathBuf> {
    if let Some(oal) = oal {
        if let Some(launcher) = launcher_beside_oal(oal) {
            return Some(launcher);
        }
    }
    fallback
        .filter(|path| path.is_file())
        .map(Path::to_path_buf)
}

/// `oal` lives in `<install>\bin\`; the launcher sits in the installation folder.
#[cfg(windows)]
fn launcher_beside_oal(oal: &Path) -> Option<PathBuf> {
    let bin = oal.parent()?;
    let install = if bin
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("bin"))
    {
        bin.parent()?
    } else {
        bin
    };
    let launcher = install.join(LAUNCHER_NAME);
    launcher.is_file().then_some(launcher)
}

fn read_version(launcher: &Path) -> Option<String> {
    let package = launcher.parent()?.join(PACKAGE_FILE);
    let bytes = fs::read(package).ok()?;
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    let value: Value = serde_json::from_slice(bytes).ok()?;
    value
        .get("version")
        .and_then(Value::as_str)
        .filter(|version| !version.is_empty())
        .map(str::to_owned)
}

fn plain_path(path: PathBuf) -> String {
    crate::cli_launch::strip_verbatim_prefix(path)
        .to_string_lossy()
        .into_owned()
}

fn topology_name(topology: Topology) -> &'static str {
    match topology {
        Topology::Local => "local",
        Topology::Lan => "lan",
        Topology::Off => "off",
    }
}

fn parse_topology(value: &str) -> Result<Topology, String> {
    match value {
        "local" => Ok(Topology::Local),
        "lan" => Ok(Topology::Lan),
        "off" => Ok(Topology::Off),
        _ => Err("OpenAgentLink topology must be local, lan, or off.".into()),
    }
}

fn normalize_role(value: Option<&str>) -> Result<Option<String>, String> {
    match value.map(str::trim).filter(|role| !role.is_empty()) {
        None => Ok(None),
        Some("master" | "architect") => Ok(Some("master".into())),
        Some("slave" | "developer") => Ok(Some("slave".into())),
        Some(_) => Err("OpenAgentLink terminal roles must be master or slave.".into()),
    }
}

fn roles_from_value(value: Option<&Value>) -> TerminalRolesInput {
    let object = value.and_then(Value::as_object);
    let role = |key: &str| {
        object
            .and_then(|roles| roles.get(key))
            .and_then(Value::as_str)
            .and_then(|role| normalize_role(Some(role)).ok().flatten())
    };
    TerminalRolesInput {
        codex: role("codex"),
        grok: role("grok"),
    }
}

enum Stored {
    Missing,
    Invalid,
    Object(Map<String, Value>),
}

fn read_stored_object(path: &Path) -> Result<Stored, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(match serde_json::from_slice(&bytes) {
            Ok(Value::Object(object)) => Stored::Object(object),
            _ => Stored::Invalid,
        }),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Stored::Missing),
        Err(_) => Err("Could not read OpenAgentLink file: openagentlink.json.".into()),
    }
}

#[cfg(windows)]
fn config_get(profile: &Path) -> Result<ConfigReport, String> {
    let stored = read_stored_object(&profile.join(CONFIG_FILE))?;
    let invalid = matches!(stored, Stored::Invalid);
    let Stored::Object(object) = stored else {
        return Ok(ConfigReport {
            present: false,
            invalid,
            launcher_path: String::new(),
            state_root: String::new(),
            topology: "local".into(),
            terminal_roles: TerminalRolesInput::default(),
        });
    };
    let text = |key: &str| {
        object
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    // The form only offers known topologies, so an unknown one starts over from the default.
    let topology = parse_topology(&text("topology")).unwrap_or_default();
    Ok(ConfigReport {
        present: true,
        invalid,
        launcher_path: text("launcherPath"),
        state_root: text("stateRoot"),
        topology: topology_name(topology).into(),
        terminal_roles: roles_from_value(object.get("terminalRoles")),
    })
}

fn validate_input(
    input: &ConfigInput,
) -> Result<(PathBuf, PathBuf, Topology, TerminalRolesInput), String> {
    let topology = parse_topology(input.topology.trim())?;
    let launcher_path = PathBuf::from(input.launcher_path.trim());
    let state_root = PathBuf::from(input.state_root.trim());
    let config = Config {
        launcher_path: launcher_path.clone(),
        state_root: state_root.clone(),
        topology,
        #[cfg(windows)]
        terminal_roles: Default::default(),
    };
    config.validate()?;
    if topology != Topology::Off && !launcher_path.is_file() {
        return Err("The OpenAgentLink launcher was not found.".into());
    }
    let roles = TerminalRolesInput {
        codex: normalize_role(input.terminal_roles.codex.as_deref())?,
        grok: normalize_role(input.terminal_roles.grok.as_deref())?,
    };
    Ok((launcher_path, state_root, topology, roles))
}

#[cfg(windows)]
fn config_set(profile: &Path, input: ConfigInput) -> Result<(), String> {
    let (launcher_path, state_root, topology, roles) = validate_input(&input)?;
    let path = profile.join(CONFIG_FILE);
    let mut root = match read_stored_object(&path)? {
        Stored::Object(object) => object,
        Stored::Missing => Map::new(),
        Stored::Invalid => {
            fs::copy(&path, path.with_extension("json.bak")).map_err(|_| {
                "Could not back up the invalid OpenAgentLink configuration.".to_string()
            })?;
            Map::new()
        }
    };
    root.insert("launcherPath".into(), json!(plain_path(launcher_path)));
    root.insert("stateRoot".into(), json!(plain_path(state_root)));
    root.insert("topology".into(), json!(topology_name(topology)));
    let mut stored_roles = root
        .get("terminalRoles")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    set_role(&mut stored_roles, "codex", roles.codex);
    set_role(&mut stored_roles, "grok", roles.grok);
    if stored_roles.is_empty() {
        root.remove("terminalRoles");
    } else {
        root.insert("terminalRoles".into(), Value::Object(stored_roles));
    }
    write_atomic(&path, &Value::Object(root))
}

fn set_role(roles: &mut Map<String, Value>, key: &str, role: Option<String>) {
    match role {
        Some(role) => {
            roles.insert(key.into(), json!(role));
        }
        None => {
            roles.remove(key);
        }
    }
}

fn write_atomic(path: &Path, value: &Value) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    let write = || -> std::io::Result<()> {
        let mut file = File::create(&tmp)?;
        let bytes = serde_json::to_vec_pretty(value)?;
        file.write_all(&bytes)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)
    };
    write().map_err(|_| {
        let _ = fs::remove_file(&tmp);
        "Could not save the OpenAgentLink configuration.".into()
    })
}

#[cfg(windows)]
fn status_windows(profile: &Path) -> Result<StatusReport, String> {
    let detected = detect().version;
    let config = match Config::read_stored(profile) {
        Ok(Some(config)) => config,
        Ok(None) => {
            return Ok(StatusReport::new(SetupState::NotConfigured, detected, None));
        }
        Err(_) => {
            return Ok(StatusReport::new(SetupState::InvalidConfig, detected, None));
        }
    };
    let version = read_version(&config.launcher_path).or(detected);
    let topology = Some(topology_name(config.topology).to_string());
    let report = |state| StatusReport::new(state, version, topology);
    if config.topology == Topology::Off {
        return Ok(report(SetupState::Off));
    }
    if config.validate().is_err() {
        return Ok(report(SetupState::InvalidConfig));
    }
    if !config.launcher_path.is_file() {
        return Ok(report(SetupState::LauncherMissing));
    }
    let diagnosis = tauri::async_runtime::block_on(crate::openagentlink::read_diagnosis(&config));
    Ok(match diagnosis {
        Ok(diagnosis) => StatusReport {
            roles: diagnosis.roles.clone(),
            ..report(with_hub_state(
                state_from_diagnosis(&config, &diagnosis),
                crate::openagentlink_hub::probe(&config),
            ))
        },
        Err(error) => {
            let state = state_from_error(&error);
            StatusReport {
                detail: (state == SetupState::CheckFailed).then_some(error),
                ..report(state)
            }
        }
    })
}

fn state_from_error(error: &str) -> SetupState {
    match error {
        HUB_UNAVAILABLE => SetupState::HubStopped,
        CONTRACT_ERROR => SetupState::ContractMismatch,
        _ => SetupState::CheckFailed,
    }
}

#[cfg(windows)]
fn with_hub_state(state: SetupState, hub: crate::openagentlink_hub::HubRunState) -> SetupState {
    if state != SetupState::Ready {
        return state;
    }
    match hub {
        crate::openagentlink_hub::HubRunState::Stopped => SetupState::HubStopped,
        crate::openagentlink_hub::HubRunState::Stale => SetupState::HubStale,
        crate::openagentlink_hub::HubRunState::Running
        | crate::openagentlink_hub::HubRunState::Unknown => SetupState::Ready,
    }
}

#[cfg(windows)]
fn state_from_diagnosis(
    config: &Config,
    diagnosis: &crate::openagentlink::Diagnosis,
) -> SetupState {
    if !crate::openagentlink::diagnosis_matches_contract(diagnosis, config) {
        SetupState::ContractMismatch
    } else if !diagnosis.running {
        SetupState::HubStopped
    } else {
        SetupState::Ready
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::openagentlink::read_json;
    use serde_json::json;

    fn temp_dir(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "onetho-oal-setup-{label}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn reads_the_package_version_after_a_utf8_bom() {
        let root = temp_dir("version");
        let launcher = root.join(LAUNCHER_NAME);
        fs::write(&launcher, "").unwrap();
        let mut package = vec![0xEF, 0xBB, 0xBF];
        package.extend(br#"{"version":"0.4.0"}"#);
        fs::write(root.join(PACKAGE_FILE), package).unwrap();
        assert_eq!(read_version(&launcher).as_deref(), Some("0.4.0"));
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn finds_the_launcher_next_to_the_oal_bin_folder() {
        let root = temp_dir("detect");
        let bin = root.join("bin");
        fs::create_dir(&bin).unwrap();
        let oal = bin.join("oal.cmd");
        fs::write(&oal, "").unwrap();
        let launcher = root.join(LAUNCHER_NAME);
        fs::write(&launcher, "").unwrap();
        assert_eq!(
            detect_launcher(Some(&oal), None).as_deref(),
            Some(launcher.as_path())
        );
        let fallback = root.join("fallback").join(LAUNCHER_NAME);
        fs::create_dir(fallback.parent().unwrap()).unwrap();
        fs::write(&fallback, "").unwrap();
        assert_eq!(
            detect_launcher(None, Some(&fallback)).as_deref(),
            Some(fallback.as_path())
        );
        assert!(detect_launcher(None, None).is_none());
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn maps_stored_configuration_before_talking_to_the_hub() {
        let profile = temp_dir("status");
        let missing = status(&profile).unwrap();
        assert_eq!(missing.state, SetupState::NotConfigured);

        fs::write(profile.join(CONFIG_FILE), "{").unwrap();
        assert_eq!(status(&profile).unwrap().state, SetupState::InvalidConfig);

        let launcher = profile.join(LAUNCHER_NAME);
        fs::write(
            profile.join(CONFIG_FILE),
            json!({
                "launcherPath": launcher,
                "stateRoot": profile.join("oal"),
                "topology": "off",
            })
            .to_string(),
        )
        .unwrap();
        let off = status(&profile).unwrap();
        assert_eq!(off.state, SetupState::Off);
        assert_eq!(off.topology.as_deref(), Some("off"));

        fs::write(
            profile.join(CONFIG_FILE),
            json!({
                "launcherPath": "relative\\OpenAgentLink.ps1",
                "stateRoot": profile.join("oal"),
                "topology": "local",
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(status(&profile).unwrap().state, SetupState::InvalidConfig);

        fs::write(
            profile.join(CONFIG_FILE),
            json!({
                "launcherPath": launcher,
                "stateRoot": profile.join("oal"),
                "topology": "local",
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(status(&profile).unwrap().state, SetupState::LauncherMissing);
        let _ = fs::remove_dir_all(&profile);
    }

    #[cfg(windows)]
    #[test]
    fn maps_a_diagnosis_to_contract_hub_and_ready_states() {
        use crate::openagentlink::{Capabilities, Diagnosis, Launcher};

        let profile = temp_dir("diagnosis");
        let config = Config {
            launcher_path: profile.join(LAUNCHER_NAME),
            state_root: profile.join("hub"),
            topology: Topology::Local,
            terminal_roles: Default::default(),
        };
        let diagnosis = |running: bool, ok: bool| Diagnosis {
            contract_version: 1,
            ok,
            topology: "Local".into(),
            state_root: config.state_root.clone(),
            running,
            capabilities: Capabilities { timeline: true },
            roles: vec!["master".into(), "slave".into()],
            launcher: Launcher {
                connector: PathBuf::from("standalone/project-connector.mjs"),
            },
        };
        assert_eq!(
            state_from_diagnosis(&config, &diagnosis(true, true)),
            SetupState::Ready
        );
        assert_eq!(
            state_from_diagnosis(&config, &diagnosis(false, true)),
            SetupState::HubStopped
        );
        assert_eq!(
            state_from_diagnosis(&config, &diagnosis(true, false)),
            SetupState::ContractMismatch
        );
        let _ = fs::remove_dir_all(&profile);
    }

    #[cfg(windows)]
    #[test]
    fn a_ready_diagnosis_follows_the_hub_process() {
        use crate::openagentlink_hub::HubRunState;
        assert_eq!(
            with_hub_state(SetupState::Ready, HubRunState::Stopped),
            SetupState::HubStopped
        );
        assert_eq!(
            with_hub_state(SetupState::Ready, HubRunState::Stale),
            SetupState::HubStale
        );
        assert_eq!(
            with_hub_state(SetupState::Ready, HubRunState::Running),
            SetupState::Ready
        );
        assert_eq!(
            with_hub_state(SetupState::Ready, HubRunState::Unknown),
            SetupState::Ready
        );
        assert_eq!(
            with_hub_state(SetupState::HubStopped, HubRunState::Running),
            SetupState::HubStopped
        );
    }

    #[test]
    fn only_contract_errors_count_as_a_contract_mismatch() {
        assert_eq!(state_from_error(HUB_UNAVAILABLE), SetupState::HubStopped);
        assert_eq!(
            state_from_error(CONTRACT_ERROR),
            SetupState::ContractMismatch
        );
        assert_eq!(
            state_from_error("OpenAgentLink diagnosis timed out."),
            SetupState::CheckFailed
        );
    }

    #[cfg(windows)]
    #[test]
    fn saving_replaces_an_unreadable_file_and_keeps_a_copy() {
        let profile = temp_dir("repair");
        let launcher = profile.join(LAUNCHER_NAME);
        fs::write(&launcher, "").unwrap();
        for broken in ["{", "[]"] {
            fs::write(profile.join(CONFIG_FILE), broken).unwrap();
            let before = config_get(&profile).unwrap();
            assert!(before.invalid && !before.present);

            config_set(
                &profile,
                ConfigInput {
                    launcher_path: launcher.to_string_lossy().into_owned(),
                    state_root: profile.join("hub").to_string_lossy().into_owned(),
                    topology: "local".into(),
                    terminal_roles: TerminalRolesInput::default(),
                },
            )
            .unwrap();

            let after = config_get(&profile).unwrap();
            assert!(after.present && !after.invalid);
            assert_eq!(
                fs::read_to_string(profile.join("openagentlink.json.bak")).unwrap(),
                broken
            );
        }
        let _ = fs::remove_dir_all(&profile);
    }

    #[cfg(windows)]
    #[test]
    fn saves_known_fields_and_keeps_unknown_keys() {
        let profile = temp_dir("save");
        let launcher = profile.join(LAUNCHER_NAME);
        fs::write(&launcher, "").unwrap();
        fs::write(
            profile.join(CONFIG_FILE),
            json!({
                "launcherPath": launcher,
                "stateRoot": profile.join("old"),
                "topology": "local",
                "kept": true,
                "workers": { "enabled": false, "stateRoot": "C:/ProgramData/OwnerCode/OpenAgentLink-Workers" },
                "terminalRoles": { "codex": "architect", "note": "keep" },
            })
            .to_string(),
        )
        .unwrap();

        config_set(
            &profile,
            ConfigInput {
                launcher_path: launcher.to_string_lossy().into_owned(),
                state_root: profile.join("hub").to_string_lossy().into_owned(),
                topology: "lan".into(),
                terminal_roles: TerminalRolesInput {
                    codex: Some("master".into()),
                    grok: Some("slave".into()),
                },
            },
        )
        .unwrap();

        let saved: Value = read_json(&profile.join(CONFIG_FILE)).unwrap().unwrap();
        assert_eq!(saved["kept"], json!(true));
        assert_eq!(
            saved["workers"],
            json!({ "enabled": false, "stateRoot": "C:/ProgramData/OwnerCode/OpenAgentLink-Workers" })
        );
        assert_eq!(saved["topology"], json!("lan"));
        assert_eq!(saved["terminalRoles"]["codex"], json!("master"));
        assert_eq!(saved["terminalRoles"]["grok"], json!("slave"));
        assert_eq!(saved["terminalRoles"]["note"], json!("keep"));
        let report = config_get(&profile).unwrap();
        assert!(report.present);
        assert_eq!(report.topology, "lan");
        assert_eq!(report.terminal_roles.grok.as_deref(), Some("slave"));
        let _ = fs::remove_dir_all(&profile);
    }

    #[cfg(windows)]
    #[test]
    fn offers_the_default_topology_when_the_stored_one_is_unknown() {
        let profile = temp_dir("topology");
        fs::write(profile.join(CONFIG_FILE), r#"{"topology":"mesh"}"#).unwrap();
        assert_eq!(config_get(&profile).unwrap().topology, "local");
        let _ = fs::remove_dir_all(&profile);
    }

    #[cfg(windows)]
    #[test]
    fn rejects_invalid_saves_without_writing() {
        let profile = temp_dir("reject");
        let launcher = profile.join(LAUNCHER_NAME);
        fs::write(&launcher, "").unwrap();
        let original = json!({
            "launcherPath": launcher,
            "stateRoot": profile.join("hub"),
            "topology": "local",
        })
        .to_string();
        fs::write(profile.join(CONFIG_FILE), &original).unwrap();

        let base = || ConfigInput {
            launcher_path: launcher.to_string_lossy().into_owned(),
            state_root: profile.join("hub").to_string_lossy().into_owned(),
            topology: "local".into(),
            terminal_roles: TerminalRolesInput::default(),
        };

        let mut relative = base();
        relative.launcher_path = "OpenAgentLink.ps1".into();
        assert!(config_set(&profile, relative).is_err());

        let mut renamed = base();
        let other = profile.join("launcher.ps1");
        fs::write(&other, "").unwrap();
        renamed.launcher_path = other.to_string_lossy().into_owned();
        assert!(config_set(&profile, renamed).is_err());

        let mut role = base();
        role.terminal_roles.codex = Some("reviewer".into());
        assert!(config_set(&profile, role).is_err());

        assert_eq!(
            fs::read_to_string(profile.join(CONFIG_FILE)).unwrap(),
            original
        );
        let _ = fs::remove_dir_all(&profile);
    }

    #[cfg(not(windows))]
    #[test]
    fn reports_unsupported_outside_windows() {
        let profile = temp_dir("linux");
        assert_eq!(status(&profile).unwrap().state, SetupState::Unsupported);
        let _ = fs::remove_dir_all(&profile);
    }
}
