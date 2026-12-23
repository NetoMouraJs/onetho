//! Prepares the local OpenAgentLink connector for explicitly assigned terminal roles.

use serde::Deserialize;
use tauri::AppHandle;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum TerminalRuntime {
    Codex,
    Grok,
}

#[cfg(windows)]
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct TerminalRoles {
    codex: Option<Role>,
    grok: Option<Role>,
}

#[cfg(windows)]
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    #[serde(alias = "architect")]
    Master,
    #[serde(alias = "developer")]
    Slave,
}

#[cfg(windows)]
impl Role {
    fn name(self) -> &'static str {
        match self {
            Self::Master => "master",
            Self::Slave => "slave",
        }
    }
}

#[tauri::command]
pub(crate) async fn openagentlink_terminal_setup(
    app: AppHandle,
    runtime: TerminalRuntime,
    cwd: String,
    enabled: bool,
) -> Result<Vec<String>, String> {
    #[cfg(windows)]
    {
        if crate::wsl::parse_wsl_unc(&cwd).is_some() {
            return Ok(Vec::new());
        }
        let profile = crate::paths::profile_data_dir(&app)?;
        tauri::async_runtime::spawn_blocking(move || {
            windows::setup(&profile, runtime, &cwd, enabled)
        })
        .await
        .map_err(|_| "OpenAgentLink terminal preparation failed.")?
    }
    #[cfg(not(windows))]
    {
        let _ = (app, runtime, cwd, enabled);
        Ok(Vec::new())
    }
}

/// Worker rooms reuse the terminal connector resolution (node + packaged bridge).
#[cfg(windows)]
pub(crate) use windows::{connector_script, resolve_node};

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::agent_events::{GROK_PROJECT_CONFIG, GROK_PROJECT_CONFIG_LOCK};
    use crate::openagentlink::{diagnose, Config};
    use std::fs;
    use std::io::{ErrorKind, Write};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use toml_edit::{Array, DocumentMut, InlineTable, Item, Table, Value};

    const SERVER: &str = "openagentlink";
    const MANAGED: &str = "# Managed by Onetho (OpenAgentLink)";
    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

    struct Connector {
        command: String,
        args: Array,
    }

    impl Connector {
        fn new(config: Config, role: Role) -> Result<Self, String> {
            let role = role.name();
            let diagnosis = tauri::async_runtime::block_on(diagnose(&config))?;
            if !diagnosis
                .roles
                .iter()
                .any(|provisioned| provisioned == role)
            {
                return Err(
                    "The requested role is not provisioned in the OpenAgentLink Hub.".into(),
                );
            }
            let bridge = connector_script(&config.launcher_path, &diagnosis.launcher.connector)?;
            let node = resolve_node()?;
            let mut args = Array::new();
            args.push(bridge.to_string_lossy().as_ref());
            args.push(config.state_root.to_string_lossy().as_ref());
            args.push(role);
            Ok(Self {
                command: node.to_string_lossy().into_owned(),
                args,
            })
        }

        fn codex_args(self) -> Vec<String> {
            let mut server = InlineTable::new();
            server.insert("command", Value::from(self.command));
            server.insert("args", Value::Array(self.args));
            vec!["-c".into(), format!("mcp_servers.{SERVER}={server}")]
        }

        fn grok_table(self) -> Table {
            let mut table = Table::new();
            table.decor_mut().set_prefix(format!("\n{MANAGED}\n"));
            table.insert("command", Item::Value(Value::from(self.command)));
            table.insert("args", Item::Value(Value::Array(self.args)));
            table
        }
    }

    pub(crate) fn resolve_node() -> Result<PathBuf, String> {
        let current_dir = std::env::current_dir()
            .map_err(|_| "Could not resolve the working directory for Node.js.")?;
        which::which_in(
            "node.exe",
            Some(crate::cli_resolver::rebuilt_path()),
            current_dir,
        )
        .map_err(|_| "Node.js is required to launch the OpenAgentLink connector.".into())
    }

    /// Resolves the connector inside the OpenAgentLink installation next to the launcher.
    pub(crate) fn connector_script(
        launcher_path: &Path,
        relative: &Path,
    ) -> Result<PathBuf, String> {
        if relative.as_os_str().is_empty()
            || !relative
                .components()
                .all(|part| matches!(part, std::path::Component::Normal(_)))
        {
            return Err("Invalid OpenAgentLink connector path.".into());
        }
        let install_root = launcher_path
            .parent()
            .and_then(|parent| parent.canonicalize().ok())
            .ok_or("The OpenAgentLink installation was not found.")?;
        let bridge = install_root
            .join(relative)
            .canonicalize()
            .map_err(|_| "The installed OpenAgentLink connector was not found.")?;
        if !bridge.starts_with(&install_root) || !bridge.is_file() {
            return Err("The installed OpenAgentLink connector was not found.".into());
        }
        // Node.js cannot load a script from a verbatim (`\\?\`) path.
        Ok(crate::cli_launch::strip_verbatim_prefix(bridge))
    }

    fn managed(table: &Table) -> bool {
        table
            .decor()
            .prefix()
            .and_then(|prefix| prefix.as_str())
            .is_some_and(|prefix| prefix.lines().any(|line| line.trim() == MANAGED))
    }

    fn update_grok(raw: &str, connector: Option<Connector>) -> Result<Option<String>, String> {
        let mut document = raw
            .parse::<DocumentMut>()
            .map_err(|_| "Invalid Grok project configuration.")?;
        let existing = document
            .get("mcp_servers")
            .and_then(|servers| servers.get(SERVER));
        if existing.is_some_and(|entry| !entry.as_table().is_some_and(managed)) {
            return if connector.is_some() {
                Err("The Grok project already has its own OpenAgentLink configuration.".into())
            } else {
                Ok(None)
            };
        }

        if let Some(connector) = connector {
            if !document.contains_key("mcp_servers") {
                let mut servers = Table::new();
                servers.set_implicit(true);
                document.insert("mcp_servers", Item::Table(servers));
            }
            let servers = document
                .get_mut("mcp_servers")
                .and_then(Item::as_table_mut)
                .ok_or("The Grok project MCP configuration must use a TOML table.")?;
            servers.insert(SERVER, Item::Table(connector.grok_table()));
        } else if existing.is_some() {
            if let Some(servers) = document.get_mut("mcp_servers").and_then(Item::as_table_mut) {
                servers.remove(SERVER);
            }
        } else {
            return Ok(None);
        }
        let updated = document.to_string();
        Ok((updated != raw).then_some(updated))
    }

    fn managed_path(path: &Path) -> Result<(), String> {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        match fs::symlink_metadata(path) {
            Ok(metadata) if metadata.file_attributes() & REPARSE_POINT != 0 => {
                Err("Grok project configuration cannot be a linked path.".into())
            }
            Ok(_) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err("Could not inspect Grok project configuration.".into()),
        }
    }

    fn write_grok_atomic(path: &Path, updated: &str) -> Result<(), String> {
        let temp = path.with_extension(format!(
            "onetho-{}-{}.tmp",
            std::process::id(),
            NEXT_TEMP.fetch_add(1, Ordering::Relaxed),
        ));
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp)
            .map_err(|_| "Could not write Grok project configuration.")?;
        let written = file
            .write_all(updated.as_bytes())
            .and_then(|_| file.sync_all());
        drop(file);
        written.and_then(|_| fs::rename(&temp, path)).map_err(|_| {
            let _ = fs::remove_file(temp);
            "Could not save Grok project configuration.".into()
        })
    }

    fn configure_grok(cwd: &str, connector: Option<Connector>) -> Result<(), String> {
        let root = match crate::git_control::repository_root(cwd) {
            Ok(root) => root,
            Err(_) if connector.is_none() => return Ok(()),
            Err(_) => return Err("OpenAgentLink for Grok requires a Git project.".into()),
        };
        let _guard = GROK_PROJECT_CONFIG_LOCK
            .lock()
            .map_err(|_| "Grok project configuration unavailable.")?;
        let relative = GROK_PROJECT_CONFIG.trim_start_matches('/');
        let path: PathBuf = root.join(relative);
        let directory = root.join(".grok");
        managed_path(&directory)?;
        managed_path(&path)?;
        let raw = match fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(error) if error.kind() == ErrorKind::NotFound => String::new(),
            Err(_) => return Err("Could not read Grok project configuration.".into()),
        };
        // Avoid parsing unrelated project files on launches that never opted in.
        if connector.is_none() && !raw.lines().any(|line| line.trim() == MANAGED) {
            return Ok(());
        }
        let Some(updated) = update_grok(&raw, connector)? else {
            return Ok(());
        };
        let tracked = crate::git_control::git_command(&root, &["ls-files", "--", relative])?;
        if !tracked.status.success() || !tracked.stdout.is_empty() {
            return Err("OpenAgentLink cannot change a tracked Grok project configuration.".into());
        }
        crate::orchestrator_core::exclude_locally(&root, GROK_PROJECT_CONFIG)?;
        fs::create_dir_all(&directory)
            .map_err(|_| "Could not create Grok project configuration.")?;
        write_grok_atomic(&path, &updated)
    }

    pub(super) fn setup(
        profile: &Path,
        runtime: TerminalRuntime,
        cwd: &str,
        enabled: bool,
    ) -> Result<Vec<String>, String> {
        let connector = || -> Result<Option<Connector>, String> {
            let config = if enabled {
                Config::read_optional(profile)?
            } else {
                None
            };
            let Some(config) = config else {
                return Ok(None);
            };
            let role = match runtime {
                TerminalRuntime::Codex => config.terminal_roles.codex,
                TerminalRuntime::Grok => config.terminal_roles.grok,
            };
            role.map(|role| Connector::new(config, role)).transpose()
        };
        match runtime {
            TerminalRuntime::Codex => {
                Ok(connector()?.map(Connector::codex_args).unwrap_or_default())
            }
            TerminalRuntime::Grok => {
                let prepared = connector();
                if prepared.is_err() {
                    configure_grok(cwd, None)?;
                }
                configure_grok(cwd, prepared?)?;
                Ok(Vec::new())
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn connector(role: &str) -> Connector {
            let mut args = Array::new();
            args.push(r"C:\Program Files\OpenAgentLink\project-connector.mjs");
            args.push(r"C:\Pilot Hub");
            args.push(role);
            Connector {
                command: r"C:\Program Files\nodejs\node.exe".into(),
                args,
            }
        }

        #[test]
        fn connector_script_is_a_plain_path_inside_the_installation() {
            let root = std::env::temp_dir().join(format!(
                "onetho-oal-connector-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            let _ = fs::remove_dir_all(&root);
            let install = root.join("install");
            fs::create_dir_all(install.join("standalone")).unwrap();
            fs::write(install.join("standalone").join("project-connector.mjs"), "").unwrap();
            fs::write(root.join("outside.mjs"), "").unwrap();
            let launcher = install.join("OpenAgentLink.ps1");

            let script =
                connector_script(&launcher, Path::new("standalone/project-connector.mjs")).unwrap();
            let text = script.to_string_lossy();
            assert!(!text.starts_with(r"\\?\"), "verbatim prefix leaked: {text}");
            assert!(script.is_file());
            assert!(text.ends_with(r"standalone\project-connector.mjs"));

            assert!(connector_script(&launcher, Path::new("../outside.mjs")).is_err());
            assert!(connector_script(&launcher, Path::new("")).is_err());
            assert!(connector_script(&launcher, Path::new("standalone/missing.mjs")).is_err());
            let _ = fs::remove_dir_all(&root);
        }

        #[test]
        fn codex_uses_an_inline_launch_override_with_literal_windows_paths() {
            let args = connector("master").codex_args();
            assert_eq!(args[0], "-c");
            let parsed = args[1].parse::<DocumentMut>().unwrap();
            let server = &parsed["mcp_servers"]["openagentlink"];
            assert_eq!(
                server["command"].as_str(),
                Some(r"C:\Program Files\nodejs\node.exe")
            );
            let values = server["args"].as_array().unwrap();
            assert_eq!(values.get(1).and_then(Value::as_str), Some(r"C:\Pilot Hub"));
            assert_eq!(values.get(2).and_then(Value::as_str), Some("master"));
        }

        #[test]
        fn grok_preserves_other_servers_and_clears_the_managed_entry() {
            let original = "# Existing configuration\n[mcp_servers.onetho]\ncommand = \"onetho\"\n";
            let added = update_grok(original, Some(connector("slave")))
                .unwrap()
                .unwrap();
            assert!(added.contains(MANAGED));
            assert!(update_grok(&added, Some(connector("slave")))
                .unwrap()
                .is_none());
            let removed = update_grok(&added, None).unwrap().unwrap();
            assert_eq!(removed, original);
        }

        #[test]
        fn grok_does_not_replace_or_remove_an_unmanaged_connector() {
            let personal = "[mcp_servers.openagentlink]\ncommand = \"my-connector\"\n";
            assert!(update_grok(personal, Some(connector("slave"))).is_err());
            assert!(update_grok(personal, None).unwrap().is_none());
        }
    }
}
