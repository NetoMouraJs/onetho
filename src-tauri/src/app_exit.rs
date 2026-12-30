use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager};

use crate::pty::PtySessions;
use crate::{
    agent_events, ai_memory, browser_session, crash_watch, logging, openagentlink_hub, pty, router9,
};

/// Set while an update tore the app down and the installer has not taken over yet.
static UPDATE_EXIT_PREPARED: AtomicBool = AtomicBool::new(false);

/// The Hub goes first: it closes its rooms while the other terminals are still there.
pub fn tear_down(app: &AppHandle) {
    agent_events::release_all_permissions(app);
    agent_events::cleanup_settings_files();
    openagentlink_hub::stop_owned_hub_before_exit(app);
    pty::kill_all_sessions_background(&app.state::<PtySessions>());
    browser_session::kill_running_session(&app.state::<browser_session::BrowserSessionState>());
    router9::stop_managed(&app.state::<router9::Router9Process>());
    ai_memory::stop_managed(&app.state::<ai_memory::AiMemoryProcess>());
}

// The updater calls std::process::exit right after starting the installer, so no RunEvent fires
pub fn before_update_exit(app: &AppHandle) {
    UPDATE_EXIT_PREPARED.store(true, Ordering::SeqCst);
    // Hidden first, as in `quit_app`: a window on screen during the teardown looks frozen (#275).
    for window in app.webview_windows().values() {
        let _ = window.hide();
    }
    let _ = logging::record_app_event("app.update_install".to_string(), String::new());
    tear_down(app);
    set_new_children_leave_job(true);
    crash_watch::mark_clean_exit();
    app.cleanup_before_exit();
}

/// Undoes what can be undone when the installer did not start: the app is still running, hidden
/// and without its terminals. Returns whether it had been torn down at all.
pub fn recover_from_failed_update(app: &AppHandle) -> bool {
    if !UPDATE_EXIT_PREPARED.swap(false, Ordering::SeqCst) {
        return false;
    }
    set_new_children_leave_job(false);
    crash_watch::mark_still_running();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
    true
}

// Without this the installer joins the kill-on-close job and dies as soon as the app exits
#[cfg(windows)]
fn set_new_children_leave_job(leave: bool) {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
    };

    let Some(&job) = pty::PTY_JOB_HANDLE.get() else {
        return;
    };
    let mut flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if leave {
        flags |= JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
    }
    let applied = unsafe {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        info.BasicLimitInformation.LimitFlags = flags;
        SetInformationJobObject(
            job as HANDLE,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) != 0
    };
    if !applied {
        eprintln!("[update] SetInformationJobObject failed (new children leave the job: {leave})");
    }
}

#[cfg(not(windows))]
fn set_new_children_leave_job(_leave: bool) {}

#[cfg(test)]
mod tests {
    /// The body of a function of this file, without the tests.
    fn body_of(name: &str) -> &'static str {
        let source = include_str!("app_exit.rs");
        let source = &source[..source.find("#[cfg(test)]").expect("tests come last")];
        let body = source
            .split(&format!("fn {name}("))
            .nth(1)
            .unwrap_or_else(|| panic!("{name} exists"));
        &body[..body.find("\n}").expect("the function ends")]
    }

    fn assert_in_order(body: &str, steps: &[&str]) {
        let mut last = 0;
        for step in steps {
            let at = body.find(step).unwrap_or_else(|| panic!("missing: {step}"));
            assert!(at >= last, "out of order: {step}");
            last = at;
        }
    }

    #[test]
    fn the_teardown_stops_the_owned_hub_before_killing_sessions() {
        assert_in_order(
            body_of("tear_down"),
            &[
                "agent_events::release_all_permissions(",
                "agent_events::cleanup_settings_files(",
                "openagentlink_hub::stop_owned_hub_before_exit(",
                "pty::kill_all_sessions_background(",
                "browser_session::kill_running_session(",
                "router9::stop_managed(",
                "ai_memory::stop_managed(",
            ],
        );
    }

    #[test]
    fn an_update_hides_the_windows_and_tears_down_before_letting_the_installer_out() {
        assert_in_order(
            body_of("before_update_exit"),
            &[
                ".hide()",
                "\"app.update_install\"",
                "tear_down(app)",
                "set_new_children_leave_job(true)",
                "mark_clean_exit()",
                "cleanup_before_exit()",
            ],
        );
    }

    #[test]
    fn a_failed_update_closes_the_job_again_and_shows_the_window() {
        assert_in_order(
            body_of("recover_from_failed_update"),
            &[
                "set_new_children_leave_job(false)",
                "mark_still_running()",
                ".show()",
            ],
        );
    }

    /// Runs this same test in a child process that stands in for the app: it joins the real job,
    /// starts one process before the update, one as the installer and one after a failed update,
    /// then exits.
    #[cfg(windows)]
    #[test]
    fn only_the_installer_outlives_the_app() {
        use std::process::{Command, Stdio};
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0, WAIT_TIMEOUT};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
            PROCESS_TERMINATE,
        };

        const PIDS_FILE: &str = "ONETHO_TEST_JOB_PIDS";

        if let Some(path) = std::env::var_os(PIDS_FILE) {
            let start = || {
                Command::new("ping")
                    .args(["-n", "60", "127.0.0.1"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .expect("ping starts")
            };
            crate::pty::install_kill_on_close_guard();
            assert!(crate::pty::job_guard_active());
            let mut terminal = start();
            super::set_new_children_leave_job(true);
            let mut installer = start();
            super::set_new_children_leave_job(false);
            let mut later = start();
            for child in [&mut terminal, &mut installer, &mut later] {
                assert!(child.try_wait().unwrap().is_none(), "still running");
            }
            let pids = format!("{} {} {}", terminal.id(), installer.id(), later.id());
            std::fs::write(path, pids).unwrap();
            std::process::exit(0);
        }

        let path = std::env::temp_dir().join(format!("onetho-job-{}", nanoid::nanoid!(12)));
        let status = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "app_exit::tests::only_the_installer_outlives_the_app",
            ])
            .env(PIDS_FILE, &path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
        let pids = std::fs::read_to_string(&path).expect("the child wrote its pids");
        let _ = std::fs::remove_file(&path);
        let pids: Vec<u32> = pids.split(' ').map(|pid| pid.parse().unwrap()).collect();

        let ended = |pid: u32, wait_ms: u32| unsafe {
            let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if process.is_null() {
                return true;
            }
            let result = WaitForSingleObject(process, wait_ms);
            CloseHandle(process);
            assert!(result == WAIT_OBJECT_0 || result == WAIT_TIMEOUT);
            result == WAIT_OBJECT_0
        };
        let terminal_ended = ended(pids[0], 10_000);
        let later_ended = ended(pids[2], 10_000);
        let installer_ended = ended(pids[1], 1_000);
        if !installer_ended {
            unsafe {
                let process = OpenProcess(PROCESS_TERMINATE, 0, pids[1]);
                if !process.is_null() {
                    TerminateProcess(process, 0);
                    CloseHandle(process);
                }
            }
        }
        assert!(terminal_ended, "a terminal dies with the app");
        assert!(!installer_ended, "the installer outlives the app");
        assert!(
            later_ended,
            "after a failed update, terminals die with the app again"
        );
    }
}
