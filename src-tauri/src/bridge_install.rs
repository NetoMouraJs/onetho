use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const BRIDGE_NAME: &str = "onetho-orchestrator-mcp";
const LEGACY_BRIDGE_NAME: &str = "alethe-orchestrator-mcp";
#[cfg(windows)]
pub(super) const SOURCE_NAME: &str = "onetho-orchestrator-mcp.exe";
#[cfg(not(windows))]
pub(super) const SOURCE_NAME: &str = BRIDGE_NAME;

fn copy_file_name(bridge_name: &str, tag: &str) -> String {
    format!("{bridge_name}-{tag}{}", std::env::consts::EXE_SUFFIX)
}

pub(super) fn copy_path(local_data: &Path, tag: &str) -> PathBuf {
    local_data
        .join("onetho-shared")
        .join("bridge")
        .join(copy_file_name(BRIDGE_NAME, tag))
}

pub(super) fn legacy_copy_path(local_data: &Path, tag: &str) -> PathBuf {
    local_data
        .join("onetho-shared")
        .join("bridge")
        .join(copy_file_name(LEGACY_BRIDGE_NAME, tag))
}

pub(super) fn refresh_legacy_if_present(source: &Path, destination: &Path) -> io::Result<()> {
    if destination.is_file() {
        refresh(source, destination)
    } else {
        Ok(())
    }
}

fn old_prefix(destination: &Path) -> String {
    format!(
        "{}.old-",
        destination.file_name().unwrap().to_string_lossy()
    )
}

pub(super) fn refresh(source: &Path, destination: &Path) -> io::Result<()> {
    let source_bytes = match fs::read(source) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let dir = destination.parent().expect("bridge has a parent directory");
    #[cfg(unix)]
    super::ensure_private_dir(dir).map_err(io::Error::other)?;
    #[cfg(not(unix))]
    fs::create_dir_all(dir)?;

    let prefix = old_prefix(destination);
    let retired = fs::read_dir(dir)?
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(&prefix))
        .map(|entry| entry.path())
        .collect::<Vec<_>>();

    let matches = match fs::read(destination) {
        Ok(bytes) => bytes == source_bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => return Err(error),
    };
    if !matches {
        let staging = dir.join(format!(".bridge-{}.tmp", nanoid::nanoid!(12)));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o700);
        }
        let mut file = options.open(&staging)?;
        let written = (|| {
            file.write_all(&source_bytes)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                file.set_permissions(fs::Permissions::from_mode(0o700))?;
            }
            file.sync_all()
        })();
        drop(file);
        let installed = written.and_then(|()| replace(&staging, destination));
        if installed.is_err() {
            let _ = fs::remove_file(&staging);
        }
        installed?;
    }

    // Only retirements from earlier starts belong in this cleanup pass.
    for path in retired {
        if let Err(error) = fs::remove_file(path) {
            if error.kind() != io::ErrorKind::NotFound && !in_use(&error) {
                eprintln!("[bridge] failed to remove a retired executable: {error}");
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn in_use(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(5 | 32 | 33 | 1224))
}

#[cfg(not(windows))]
fn in_use(_: &io::Error) -> bool {
    false
}

fn replace(staging: &Path, destination: &Path) -> io::Result<()> {
    let result = fs::rename(staging, destination);
    #[cfg(windows)]
    if result.as_ref().is_err_and(in_use) && destination.is_file() {
        // Windows allows a running image to be renamed, but refuses replacing it in place.
        // Prepare the complete new image first, keeping the fixed name absent only for the moves.
        let retired = destination.with_file_name(format!(
            "{}{}",
            old_prefix(destination),
            nanoid::nanoid!(12)
        ));
        fs::rename(destination, &retired)?;
        if let Err(error) = fs::rename(staging, destination) {
            if let Err(rollback) = fs::rename(&retired, destination) {
                eprintln!("[bridge] failed to restore the previous executable: {rollback}");
            }
            return Err(error);
        }
        return Ok(());
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        root: PathBuf,
        source: PathBuf,
        destination: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("bridge-copy-{}", nanoid::nanoid!(12)));
            fs::create_dir(&root).unwrap();
            let source = root.join(SOURCE_NAME);
            let destination = copy_path(&root, "12345678");
            Self {
                root,
                source,
                destination,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn bridge_copy_is_stable_and_only_rewritten_when_content_changes() {
        use std::time::SystemTime;
        let fixture = Fixture::new();
        fs::write(&fixture.source, b"version one").unwrap();
        refresh(&fixture.source, &fixture.destination).unwrap();
        assert_eq!(fs::read(&fixture.destination).unwrap(), b"version one");
        assert_ne!(fixture.destination, copy_path(&fixture.root, "87654321"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&fixture.destination)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
        }
        let stamp = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000);
        fs::File::options()
            .write(true)
            .open(&fixture.destination)
            .unwrap()
            .set_modified(stamp)
            .unwrap();
        refresh(&fixture.source, &fixture.destination).unwrap();
        assert_eq!(
            fs::metadata(&fixture.destination)
                .unwrap()
                .modified()
                .unwrap(),
            stamp
        );

        fs::write(&fixture.source, b"version two").unwrap();
        refresh(&fixture.source, &fixture.destination).unwrap();
        assert_eq!(fs::read(&fixture.destination).unwrap(), b"version two");
        assert_eq!(
            fs::read_dir(fixture.destination.parent().unwrap())
                .unwrap()
                .count(),
            1
        );
    }

    #[test]
    fn bridge_copy_with_missing_source_has_no_effect() {
        let fixture = Fixture::new();
        refresh(&fixture.source, &fixture.destination).unwrap();
        assert!(!fixture.destination.parent().unwrap().exists());
        fs::write(&fixture.source, b"old version").unwrap();
        refresh(&fixture.source, &fixture.destination).unwrap();
        fs::remove_file(&fixture.source).unwrap();
        refresh(&fixture.source, &fixture.destination).unwrap();
        assert_eq!(fs::read(&fixture.destination).unwrap(), b"old version");
    }

    #[test]
    fn legacy_bridge_copy_is_refreshed_only_when_it_already_exists() {
        let fixture = Fixture::new();
        let legacy = legacy_copy_path(&fixture.root, "12345678");
        fs::write(&fixture.source, b"fresh").unwrap();
        refresh_legacy_if_present(&fixture.source, &legacy).unwrap();
        assert!(!legacy.exists());
        fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        fs::write(&legacy, b"stale").unwrap();
        refresh_legacy_if_present(&fixture.source, &legacy).unwrap();
        assert_eq!(fs::read(&legacy).unwrap(), b"fresh");
    }

    #[cfg(windows)]
    #[test]
    fn bridge_copy_replaces_a_running_executable_and_cleans_up_after_exit() {
        use std::io::{BufRead, BufReader};
        use std::os::windows::process::CommandExt;
        use std::process::{Child, Command, Stdio};
        use std::time::Duration;

        struct Running(Child);
        impl Drop for Running {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let fixture = Fixture::new();
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        fs::copy(system.join("cmd.exe"), &fixture.source).unwrap();
        refresh(&fixture.source, &fixture.destination).unwrap();
        let mut child = Running(
            Command::new(&fixture.destination)
                .args(["/d", "/q", "/c", "echo READY & set /p hold="])
                .creation_flags(0x08000000) // CREATE_NO_WINDOW
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let stdout = child.0.stdout.take().unwrap();
        let (ready, received) = std::sync::mpsc::channel();
        let reader = std::thread::spawn(move || {
            let mut line = String::new();
            BufReader::new(stdout).read_line(&mut line).unwrap();
            let _ = ready.send(line);
        });
        assert_eq!(
            received
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .trim(),
            "READY"
        );
        reader.join().unwrap();
        assert!(child.0.try_wait().unwrap().is_none());

        let old_bytes = fs::read(&fixture.source).unwrap();
        fs::copy(system.join("whoami.exe"), &fixture.source).unwrap();
        refresh(&fixture.source, &fixture.destination).unwrap();
        assert_eq!(
            fs::read(&fixture.destination).unwrap(),
            fs::read(&fixture.source).unwrap()
        );
        let dir = fixture.destination.parent().unwrap();
        let retired = fs::read_dir(dir)
            .unwrap()
            .map(Result::unwrap)
            .find(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(&old_prefix(&fixture.destination))
            })
            .expect("running image was renamed")
            .path();
        assert_eq!(fs::read(&retired).unwrap(), old_bytes);
        refresh(&fixture.source, &fixture.destination).unwrap();
        assert!(retired.exists());

        drop(child);
        refresh(&fixture.source, &fixture.destination).unwrap();
        assert!(!retired.exists());
        assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
    }
}
