//! Grok Build worker: built-in per-turn manifest on the shared transport (#73 / #83 / #85).
//!
//! Permission mapping (#85; verified against `grok --help` permission-mode values):
//! - read-only → `--permission-mode plan` plus `--disallowed-tools Write,StrReplace,Shell`
//! - writable → `--permission-mode bypassPermissions` (edits + shell without an approval channel)
//! Never map either mode to `--yolo` / `--always-approve`.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};

use super::per_turn::{self, PerTurnResult, PerTurnRun, GROK};
use super::{
    guard, Core, WorkerOpening, STATUS_DONE, STATUS_FAILED, STATUS_QUEUED, STATUS_RUNNING,
};

pub(super) const SHELL_PREFIX: &str = GROK.shell_prefix;

pub(super) type GrokRun = PerTurnRun;
pub(super) type GrokTurn = PerTurnResult;

pub(super) struct GrokCompletion {
    pub serial: u64,
    pub turn: Option<GrokTurn>,
}

impl Core {
    pub(super) fn spawn_grok_worker(
        &self,
        job_id: &str,
        program: &Path,
        opening: &WorkerOpening<'_>,
    ) -> Result<(), String> {
        let host = self.shell_host()?;
        if !job_id
            .strip_prefix("job-")
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        {
            return Err("invalid Grok worker identifier".into());
        }
        let run = Arc::new(PerTurnRun::prepare(&GROK, program, opening, None)?);
        let mut started = guard(&run.started);
        {
            let mut inner = guard(&self.inner);
            if !inner
                .jobs
                .get(job_id)
                .is_some_and(|job| job.status == STATUS_RUNNING)
            {
                return Ok(());
            }
            inner.grok_runs.insert(job_id.to_string(), Arc::clone(&run));
            self.notify(&inner);
        }
        self.arm_watchdog(job_id);
        host.open(
            &pty_id(job_id, run.serial),
            run.serial,
            &run.command,
            opening.cwd,
        )?;
        *started = true;
        drop(started);
        Ok(())
    }

    pub(super) fn grok_shell_exited(&self, id: &str, serial: u64, code: Option<i32>) {
        let Some((job_id, launch)) = id.rsplit_once('-') else {
            return;
        };
        if launch.parse().ok() != Some(serial) {
            return;
        }
        let Some(run) = guard(&self.inner)
            .grok_runs
            .get(job_id)
            .filter(|run| run.serial == serial)
            .cloned()
        else {
            return;
        };
        let (status, outcome, text, turn) = match run.read_result(code) {
            Ok(turn) => (STATUS_DONE, "succeeded", turn.reply.clone(), Some(turn)),
            Err(failure) => (STATUS_FAILED, failure.outcome(), failure.message, None),
        };
        self.finish_turn_with_completion(
            job_id,
            status,
            Some(outcome.into()),
            text,
            true,
            true,
            Some(super::OneProcessCompletion::Grok(GrokCompletion { serial, turn })),
        );
    }

    pub(super) fn send_grok(
        &self,
        job_id: &str,
        message: super::InboxItem,
    ) -> Result<Value, String> {
        let response = {
            let mut inner = guard(&self.inner);
            let job = inner
                .jobs
                .get_mut(job_id)
                .ok_or_else(|| format!("unknown job {job_id}"))?;
            let idle = job.settled();
            if idle && (job.status != STATUS_DONE || job.thread_id.is_none()) {
                return Err(format!(
                    "job {job_id} has no completed Grok turn to resume"
                ));
            }
            job.inbox.push_back(message);
            let response = if idle {
                job.status = STATUS_QUEUED.to_string();
                job.outcome = None;
                job.superseded_by = None;
                let response =
                    json!({ "revived": job_id, "resumedThread": job.thread_id, "queued": true });
                inner.enqueue(job_id);
                response
            } else {
                json!({ "queued": job_id, "waiting": job.inbox.len() })
            };
            self.notify(&inner);
            response
        };
        self.persist();
        self.drain_queue();
        Ok(response)
    }
}

pub(super) fn pty_id(job_id: &str, serial: u64) -> String {
    per_turn::pty_id(&GROK, job_id, serial)
}

/// Prefer `~/.grok/bin/agent-host` over a PATH shim such as Cursor's `grok.ps1` wrapper.
pub fn find_worker_program() -> Option<PathBuf> {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    find_worker_program_in(&PathBuf::from(home).join(".grok").join("bin"))
}

/// Same lookup as [`find_worker_program`], against a folder the caller supplies.
pub fn find_worker_program_in(bin: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let host = bin.join("agent-host.exe");
        if host.is_file() {
            return Some(host);
        }
        for name in ["grok.exe", "grok.cmd"] {
            let candidate = bin.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    #[cfg(not(windows))]
    {
        for name in ["agent-host", "grok"] {
            let candidate = bin.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orchestrator_core::{
        call_tool, restart_job, Launcher, Planner, Published, RoomItem, ShellHost, WorkerRooms,
    };
    use std::fs;
    use std::sync::Mutex;

    #[derive(Default)]
    struct RecordingHost {
        opened: Mutex<Vec<(String, u64)>>,
        stopped: Mutex<Vec<String>>,
    }

    impl ShellHost for RecordingHost {
        fn open(&self, id: &str, run: u64, _: &str, _: &str) -> Result<(), String> {
            guard(&self.opened).push((id.into(), run));
            Ok(())
        }

        fn output(&self, _: &str, _: usize) -> Result<String, String> {
            Ok(String::new())
        }

        fn stop(&self, id: &str) -> Result<(), String> {
            guard(&self.stopped).push(id.into());
            Ok(())
        }
    }

    fn call(
        core: &Core,
        planner: Option<&str>,
        tool: &str,
        parameters: Value,
    ) -> Result<Value, String> {
        call_tool(core, tool, parameters.as_object().unwrap(), planner)
    }

    fn shell(core: &Core, id: &str) -> Arc<GrokRun> {
        guard(&core.inner).grok_runs[id].clone()
    }

    fn complete(core: &Core, id: &str, run: &GrokRun, text: &str) {
        let result = json!({
            "type": "result",
            "sessionId": "grok-session",
            "text": text,
            "stopReason": "end_turn"
        });
        fs::write(run.result_path(), format!("{result}\n")).unwrap();
        core.shell_exited(
            &format!("{SHELL_PREFIX}{id}-{}", run.serial),
            run.serial,
            Some(0),
        );
    }

    #[test]
    fn a_grok_role_passes_its_arguments_and_environment_to_the_turn() {
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::grok_headless(PathBuf::from("fake-grok.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{
                    "name": "review",
                    "agent": "grok",
                    "readOnly": true,
                    "extraArgs": ["--add-dir", "../docs"],
                    "env": { "GROK_TEAM": "docs" }
                }]
            }))
            .unwrap(),
        );
        call(
            &core,
            None,
            "oc_delegate",
            json!({ "tasks": ["Read a file"], "role": "review", "cwd": std::env::temp_dir() }),
        )
        .unwrap();

        let run = shell(&core, "job-01");
        #[cfg(windows)]
        {
            let launch: Value =
                serde_json::from_str(&fs::read_to_string(run.dir().join("launch.json")).unwrap())
                    .unwrap();
            let arguments = launch["arguments"].as_array().unwrap();
            assert_eq!(arguments[0], "-p");
            assert!(
                arguments[1].as_str().unwrap().contains("Read a file"),
                "{}",
                arguments[1]
            );
            assert!(arguments.iter().any(|arg| arg == "--permission-mode"));
            assert!(arguments.iter().any(|arg| arg == "plan"));
            assert!(arguments.iter().any(|arg| arg == "--disallowed-tools"));
            assert_eq!(arguments[arguments.len() - 2], "--add-dir");
            assert_eq!(arguments[arguments.len() - 1], "../docs");
            assert_eq!(launch["env"]["GROK_TEAM"], "docs");
            assert!(run.command.contains("Remove-Item"), "{}", run.command);
        }
        #[cfg(not(windows))]
        {
            assert!(
                run.command.contains("'GROK_TEAM=docs'"),
                "{}",
                run.command
            );
            assert!(
                run.command.contains("'--add-dir' '../docs'"),
                "{}",
                run.command
            );
        }
        let snapshot = core.snapshot().to_string();
        assert!(!snapshot.contains("GROK_TEAM"), "{snapshot}");
    }

    /// What the program was given: a file on Windows, the command itself elsewhere.
    fn launched(run: &GrokRun) -> String {
        if cfg!(windows) {
            fs::read_to_string(run.dir().join("launch.json")).unwrap()
        } else {
            run.command.clone()
        }
    }

    fn assert_effort(run: &GrokRun, effort: &str) {
        #[cfg(windows)]
        {
            let launch: Value = serde_json::from_str(&launched(run)).unwrap();
            let args = launch["arguments"].as_array().unwrap();
            assert!(
                args.windows(2).any(|pair| {
                    pair[0] == "--reasoning-effort" && pair[1] == effort
                }),
                "{args:?}"
            );
        }
        #[cfg(not(windows))]
        assert!(
            run.command.contains(&format!("'--reasoning-effort' '{effort}'")),
            "{}",
            run.command
        );
    }

    #[test]
    fn messages_for_a_queued_grok_worker_follow_its_task() {
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::grok_headless(PathBuf::from("fake-grok.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{ "name": "review", "agent": "grok", "readOnly": true }]
            }))
            .unwrap(),
        );
        call(
            &core,
            None,
            "oc_delegate",
            json!({
                "tasks": ["Fill the slot", "Read the manual"],
                "role": "review",
                "cwd": std::env::temp_dir()
            }),
        )
        .unwrap();
        for (message, waiting) in [("First note", 1), ("Second note", 2)] {
            let sent = json!({ "jobId": "job-02", "message": message });
            let sent = call(&core, None, "oc_send", sent).unwrap();
            assert_eq!(sent["waiting"], waiting);
        }
        complete(&core, "job-01", &shell(&core, "job-01"), "slot free");

        let texts = ["Read the manual", "First note", "Second note"];
        for (turn, expected) in texts.into_iter().enumerate() {
            let run = shell(&core, "job-02");
            let given = launched(&run);
            for text in texts {
                assert_eq!(given.contains(text), text == expected, "{turn}: {given}");
            }
            let session = (turn > 0).then_some("grok-session");
            assert_eq!(run.previous_session.as_deref(), session);
            complete(&core, "job-02", &run, "done");
        }
        assert_eq!(core.counts(), (0, 0));
    }

    #[test]
    fn grok_jobs_from_both_planners_share_the_queue_and_resume_the_same_session() {
        let core = Core::default();
        let host = Arc::new(RecordingHost::default());
        core.set_shell_host(host.clone());
        core.set_launcher(Launcher::grok_headless(PathBuf::from("fake-grok.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{ "name": "review", "agent": "grok", "readOnly": true, "effort": "high" }]
            }))
            .unwrap(),
        );
        for agent in ["claude", "codex"] {
            core.register_planner(Planner {
                id: agent.into(),
                label: agent.into(),
                agent: agent.into(),
                cwd: None,
            });
            let receipt = call(
                &core,
                Some(agent),
                "oc_delegate",
                json!({ "tasks": ["Read a file"], "role": "review", "cwd": std::env::temp_dir() }),
            )
            .unwrap();
            assert_eq!(receipt["accepted"], 1);
        }

        assert_eq!(core.counts(), (1, 1));
        let first = shell(&core, "job-01");
        assert_effort(&first, "high");
        assert_eq!(
            call(
                &core,
                Some("claude"),
                "oc_send",
                json!({ "jobId": "job-01", "message": "Follow up" })
            )
            .unwrap()["waiting"],
            1
        );
        complete(&core, "job-01", &first, "first answer");

        let second = shell(&core, "job-02");
        assert_eq!(core.counts(), (1, 1));
        assert_eq!(core.cancel_jobs(&["job-02".into()]), vec!["job-02"]);
        assert!(guard(&host.stopped).contains(&pty_id("job-02", second.serial)));

        let follow_up = shell(&core, "job-01");
        assert_effort(&follow_up, "high");
        assert_ne!(follow_up.serial, first.serial);
        assert_eq!(follow_up.previous_session.as_deref(), Some("grok-session"));
        core.shell_exited(
            &format!("{SHELL_PREFIX}job-01-{}", first.serial),
            first.serial,
            Some(0),
        );
        assert_eq!(core.counts(), (1, 0));
        complete(&core, "job-01", &follow_up, "follow-up answer");

        let jobs = core.snapshot()["jobs"].as_array().unwrap().clone();
        assert_eq!(jobs[0]["agent"], "grok");
        assert_eq!(jobs[0]["threadId"], "grok-session");
        assert_eq!(jobs[0]["summary"], "follow-up answer");
        assert_eq!(jobs[1]["status"], "cancelled");
        let delivery = call(&core, Some("claude"), "oc_check", json!({})).unwrap();
        assert!(delivery["deliveries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["text"] == "follow-up answer"));
    }

    #[test]
    fn grok_refuses_unsupported_permission_and_web_search_options_before_start() {
        let core = Core::default();
        for (parameters, error) in [
            (
                json!({ "tasks": ["test"], "agent": "grok" }),
                "require readOnly",
            ),
            (
                json!({ "tasks": ["test"], "agent": "grok", "readOnly": false }),
                "explicit role",
            ),
            (
                json!({ "tasks": ["test"], "agent": "grok", "readOnly": true, "askForApproval": true }),
                "askForApproval is not supported for grok jobs",
            ),
            (
                json!({ "tasks": ["test"], "agent": "grok", "readOnly": true, "webSearch": true }),
                "Grok workers do not support webSearch overrides",
            ),
        ] {
            assert!(call(&core, None, "oc_delegate", parameters)
                .unwrap_err()
                .contains(error));
        }
        assert!(core.snapshot()["jobs"].as_array().unwrap().is_empty());
    }

    #[test]
    fn direct_grok_effort_survives_restoring_and_repeating_a_job() {
        let dir = grok_bin_fixture("effort-restore");
        let store = dir.join("board.json");
        let core = Core::default();
        core.set_store(store.clone());
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::grok_headless(PathBuf::from("fake-grok.exe")));
        let receipt = call(
            &core,
            None,
            "oc_delegate",
            json!({ "tasks": ["test"], "agent": "grok", "readOnly": true, "effort": "low", "cwd": dir }),
        )
        .unwrap();
        assert_eq!(receipt["accepted"], 1);
        let first = shell(&core, "job-01");
        assert_effort(&first, "low");
        complete(&core, "job-01", &first, "first answer");
        drop(core);

        let restored = Core::default();
        restored.set_store(store);
        restored.restore();
        restored.set_shell_host(Arc::new(RecordingHost::default()));
        restored.set_launcher(Launcher::grok_headless(PathBuf::from("fake-grok.exe")));
        call(
            &restored,
            None,
            "oc_send",
            json!({ "jobId": "job-01", "message": "Follow up" }),
        )
        .unwrap();
        let resumed = shell(&restored, "job-01");
        assert_eq!(resumed.previous_session.as_deref(), Some("grok-session"));
        assert_effort(&resumed, "low");
        complete(&restored, "job-01", &resumed, "second answer");

        restart_job(&restored, "job-01").unwrap();
        let repeated = shell(&restored, "job-02");
        assert_eq!(repeated.previous_session, None);
        assert_effort(&repeated, "low");
        complete(&restored, "job-02", &repeated, "repeated answer");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_writable_grok_role_launches_with_bypass_permissions_not_yolo() {
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::grok_headless(PathBuf::from("fake-grok.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{
                    "name": "writer",
                    "agent": "grok",
                    "readOnly": false
                }]
            }))
            .unwrap(),
        );
        call(
            &core,
            None,
            "oc_delegate",
            json!({ "tasks": ["Edit a file"], "role": "writer", "cwd": std::env::temp_dir() }),
        )
        .unwrap();

        let run = shell(&core, "job-01");
        #[cfg(windows)]
        {
            let launch: Value =
                serde_json::from_str(&fs::read_to_string(run.dir().join("launch.json")).unwrap())
                    .unwrap();
            let arguments = launch["arguments"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>();
            assert!(
                arguments
                    .windows(2)
                    .any(|pair| pair == ["--permission-mode", "bypassPermissions"]),
                "{arguments:?}"
            );
            assert!(!arguments.contains(&"plan"), "{arguments:?}");
            assert!(!arguments.contains(&"--yolo"), "{arguments:?}");
            assert!(!arguments.contains(&"--always-approve"), "{arguments:?}");
            assert!(!arguments.contains(&"--disallowed-tools"), "{arguments:?}");
        }
        let snapshot = core.snapshot();
        let jobs = snapshot["jobs"].as_array().unwrap();
        assert_eq!(jobs[0]["readOnly"], false);
        assert_eq!(jobs[0]["agent"], "grok");
    }

    #[test]
    fn grok_timeout_stops_the_shell_and_releases_the_slot() {
        let core = Core::default();
        let host = Arc::new(RecordingHost::default());
        core.set_shell_host(host.clone());
        core.set_launcher(Launcher::grok_headless(PathBuf::from("fake-grok.exe")));
        call(
            &core,
            None,
            "oc_delegate",
            json!({ "tasks": ["wait"], "agent": "grok", "readOnly": true, "timeoutSeconds": 1 }),
        )
        .unwrap();
        let run = shell(&core, "job-01");
        let checked = call(
            &core,
            None,
            "oc_check",
            json!({
                "wait": true, "untilAllSettled": true, "timeoutMs": 5000
            }),
        )
        .unwrap();
        assert_eq!(checked["deliveries"][0]["outcome"], "timeout");
        assert_eq!(core.counts(), (0, 0));
        assert!(guard(&host.stopped).contains(&pty_id("job-01", run.serial)));
    }

    #[cfg(windows)]
    fn grok_launch_memory(run: &GrokRun) -> (Value, Vec<String>) {
        let launch: Value =
            serde_json::from_str(&fs::read_to_string(run.dir().join("launch.json")).unwrap())
                .unwrap();
        let arguments = launch["arguments"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect();
        (launch["env"].clone(), arguments)
    }

    fn assert_grok_memory_env(run: &GrokRun, role: &str) {
        #[cfg(windows)]
        {
            let (env, _) = grok_launch_memory(run);
            assert_eq!(env["AI_MEMORY_HOOK_INJECT"], "none", "{env}");
            assert_eq!(env["AI_MEMORY_AUTO_HANDOFF"], "off", "{env}");
            assert_eq!(env["AI_MEMORY_SESSION_ROLE"], role, "{env}");
            assert_eq!(env["AI_MEMORY_SESSION_LABEL"], "job-01", "{env}");
        }
        #[cfg(not(windows))]
        {
            let role_pair = format!("AI_MEMORY_SESSION_ROLE={role}");
            for pair in [
                "AI_MEMORY_HOOK_INJECT=none",
                "AI_MEMORY_AUTO_HANDOFF=off",
                role_pair.as_str(),
                "AI_MEMORY_SESSION_LABEL=job-01",
            ] {
                assert!(run.command.contains(pair), "{}", run.command);
            }
        }
    }

    #[test]
    fn a_grok_worker_gets_the_ai_memory_variables_on_the_first_turn_and_the_next() {
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::grok_headless(PathBuf::from("fake-grok.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{
                    "name": "coder-reviewer",
                    "agent": "grok",
                    "readOnly": true,
                    "env": { "GROK_TEAM": "docs" }
                }]
            }))
            .unwrap(),
        );
        call(
            &core,
            None,
            "oc_delegate",
            json!({ "tasks": ["Review"], "role": "coder-reviewer", "cwd": std::env::temp_dir() }),
        )
        .unwrap();

        let first = shell(&core, "job-01");
        assert_grok_memory_env(&first, "reviewer");
        #[cfg(windows)]
        {
            let (env, arguments) = grok_launch_memory(&first);
            assert_eq!(env["GROK_TEAM"], "docs", "{env}");
            assert!(
                arguments
                    .windows(2)
                    .any(|pair| pair == ["--deny", "MCPTool(ai-memory__*)"]),
                "{arguments:?}"
            );
        }
        #[cfg(not(windows))]
        {
            assert!(first.command.contains("GROK_TEAM=docs"), "{}", first.command);
            assert!(
                first.command.contains("'--deny' 'MCPTool(ai-memory__*)'"),
                "{}",
                first.command
            );
        }

        complete(&core, "job-01", &first, "reviewed");
        call(
            &core,
            None,
            "oc_send",
            json!({ "jobId": "job-01", "message": "Again" }),
        )
        .unwrap();
        let second = shell(&core, "job-01");
        assert_ne!(second.serial, first.serial);
        assert_grok_memory_env(&second, "reviewer");
        #[cfg(windows)]
        {
            let (_, arguments) = grok_launch_memory(&second);
            assert!(
                arguments
                    .windows(2)
                    .any(|pair| pair == ["--deny", "MCPTool(ai-memory__*)"]),
                "{arguments:?}"
            );
        }
    }

    #[test]
    fn a_grok_coder_keeps_todays_arguments_and_is_recorded_as_builder() {
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::grok_headless(PathBuf::from("fake-grok.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{ "name": "coder", "agent": "grok", "readOnly": true }]
            }))
            .unwrap(),
        );
        call(
            &core,
            None,
            "oc_delegate",
            json!({ "tasks": ["Write"], "role": "coder", "cwd": std::env::temp_dir() }),
        )
        .unwrap();
        let run = shell(&core, "job-01");
        assert_grok_memory_env(&run, "builder");
        #[cfg(windows)]
        {
            let (_, arguments) = grok_launch_memory(&run);
            assert!(
                !arguments.iter().any(|arg| arg == "MCPTool(ai-memory__*)"),
                "{arguments:?}"
            );
        }
        #[cfg(not(windows))]
        {
            assert!(
                !run.command.contains("MCPTool(ai-memory__*)"),
                "{}",
                run.command
            );
        }
    }

    #[test]
    fn a_grok_follow_up_held_by_the_token_limit_starts_after_a_raise() {
        let settings = |limit: u64| {
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "jobTokenLimit": limit,
                "roles": [{ "name": "review", "agent": "grok", "readOnly": true }]
            }))
            .unwrap()
        };
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::grok_headless(PathBuf::from("fake-grok.exe")));
        core.apply_settings(settings(100));
        call(
            &core,
            None,
            "oc_delegate",
            json!({ "tasks": ["Review"], "role": "review", "cwd": std::env::temp_dir() }),
        )
        .unwrap();
        let send = |text: &str| {
            call(
                &core,
                None,
                "oc_send",
                json!({ "jobId": "job-01", "message": text }),
            )
        };
        send("Follow up").unwrap();

        let first = shell(&core, "job-01");
        let result = json!({
            "type": "result",
            "sessionId": "grok-session",
            "text": "reviewed",
            "usage": { "input_tokens": 90, "cache_read_input_tokens": 5000, "output_tokens": 20 }
        });
        fs::write(first.result_path(), format!("{result}\n")).unwrap();
        core.shell_exited(
            &format!("{SHELL_PREFIX}job-01-{}", first.serial),
            first.serial,
            Some(0),
        );

        let job = core.snapshot()["jobs"][0].clone();
        assert_eq!(job["status"], "done", "{job}");
        assert_eq!(job["tokenSpend"], 110, "{job}");
        assert!(
            job["summary"].as_str().unwrap().contains("is waiting"),
            "{job}"
        );
        assert!(send("More").unwrap_err().contains("110 of 100"));

        core.apply_settings(settings(1_000));
        let second = shell(&core, "job-01");
        assert_ne!(second.serial, first.serial);
        assert_eq!(second.previous_session.as_deref(), Some("grok-session"));
    }

    struct SilentRooms;

    impl WorkerRooms for SilentRooms {
        fn publish(
            &self,
            _room: Option<&str>,
            _job_id: &str,
            _agent: &str,
            _request_id: &str,
            _text: &str,
        ) -> Result<Published, String> {
            Ok(Published {
                room_id: "room-1".into(),
                message_id: "msg-1".into(),
            })
        }

        fn pending(&self, _room_id: &str) -> Result<Vec<RoomItem>, String> {
            Ok(Vec::new())
        }

        fn acknowledge(&self, _room_id: &str, _message_id: &str) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn a_grok_worker_gets_the_ai_memory_and_the_hook_variables_when_rooms_are_on() {
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::grok_headless(PathBuf::from("fake-grok.exe")));
        core.set_worker_rooms(Arc::new(SilentRooms));
        // No Grok home: the hook file in the user's own folder is left alone.
        core.set_worker_hooks(Some(9), None, None);
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{ "name": "plan-reviewer", "agent": "grok", "readOnly": true }]
            }))
            .unwrap(),
        );
        call(
            &core,
            None,
            "oc_delegate",
            json!({ "tasks": ["Review"], "role": "plan-reviewer", "cwd": std::env::temp_dir() }),
        )
        .unwrap();

        let first = shell(&core, "job-01");
        assert_reviewer_with_hook(&first);
        complete(&core, "job-01", &first, "reviewed");
        call(
            &core,
            None,
            "oc_send",
            json!({ "jobId": "job-01", "message": "Again" }),
        )
        .unwrap();
        let second = shell(&core, "job-01");
        assert_ne!(second.serial, first.serial);
        assert_reviewer_with_hook(&second);
    }

    fn assert_reviewer_with_hook(run: &GrokRun) {
        assert_grok_memory_env(run, "reviewer");
        #[cfg(windows)]
        {
            let (env, arguments) = grok_launch_memory(run);
            assert_eq!(env["ONETHO_WORKER_HOOK_PORT"], "9");
            assert!(env["ONETHO_WORKER_HOOK_TOKEN"].is_string());
            assert!(
                arguments
                    .windows(2)
                    .any(|pair| pair == ["--deny", "MCPTool(ai-memory__*)"]),
                "{arguments:?}"
            );
        }
        #[cfg(not(windows))]
        {
            for part in [
                "'ONETHO_WORKER_HOOK_PORT=9'",
                "'ONETHO_WORKER_HOOK_TOKEN=",
                "'--deny' 'MCPTool(ai-memory__*)'",
            ] {
                assert!(run.command.contains(part), "{}", run.command);
            }
        }
    }

    #[test]
    fn grok_json_prefers_text_and_session_id_and_requires_success() {
        let records = concat!(
            "warning: ignore me\n",
            "{\"type\":\"result\",\"sessionId\":\"grok-session\",\"text\":\"final\",\"usage\":{\"inputTokens\":4,\"outputTokens\":2}}\n",
        );
        let result = per_turn::parse_output(&GROK, records.as_bytes()).unwrap();
        assert_eq!(result.session, "grok-session");
        assert_eq!(result.reply, "final");
        assert_eq!(result.usage.unwrap()["inputTokens"], 4);
        assert!(per_turn::parse_output(&GROK, "not-json".as_bytes()).is_err());
        assert!(per_turn::parse_output(&GROK, "{\"type\":\"result\"}".as_bytes()).is_err());
        assert!(per_turn::parse_output(
            &GROK,
            "{\"type\":\"error\",\"error\":\"please run `grok login`\"}".as_bytes()
        )
        .unwrap_err()
        .contains("authentication"));
    }

    fn grok_bin_fixture(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "onetho-grok-bin-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(windows)]
    #[test]
    fn grok_bin_with_only_agent_host_exe_is_chosen() {
        let dir = grok_bin_fixture("host");
        let host = dir.join("agent-host.exe");
        fs::write(&host, []).unwrap();
        assert_eq!(find_worker_program_in(&dir).as_deref(), Some(host.as_path()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(not(windows))]
    #[test]
    fn grok_bin_with_only_agent_host_is_chosen() {
        let dir = grok_bin_fixture("host");
        let host = dir.join("agent-host");
        fs::write(&host, []).unwrap();
        assert_eq!(find_worker_program_in(&dir).as_deref(), Some(host.as_path()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_grok_bin_finds_no_worker_program() {
        let dir = grok_bin_fixture("empty");
        assert!(find_worker_program_in(&dir).is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}
