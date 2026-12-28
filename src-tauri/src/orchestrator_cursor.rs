//! Cursor worker: built-in per-turn manifest on the shared transport (#73 / #11 / #85).
//!
//! Permission mapping (#85):
//! - read-only → `--mode ask` plus cli-config deny of Write/Shell/Mcp
//! - writable → omit ask mode, pass `--force` (never `--yolo`), keep a narrow Shell deny list
//! Interactive approvals are unsupported (no ACP answer path).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};

use super::per_turn::{self, PerTurnResult, PerTurnRun, CURSOR};
#[cfg(test)]
use super::per_turn::reject_redirected_cursor_launcher;
use super::{
    guard, Core, WorkerOpening, STATUS_DONE, STATUS_FAILED, STATUS_QUEUED, STATUS_RUNNING,
};

pub(super) const SHELL_PREFIX: &str = CURSOR.shell_prefix;

pub(super) type CursorRun = PerTurnRun;
pub(super) type CursorTurn = PerTurnResult;

pub(super) struct CursorCompletion {
    pub serial: u64,
    pub turn: Option<CursorTurn>,
}

impl Core {
    pub(super) fn spawn_cursor_worker(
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
            return Err("invalid Cursor worker identifier".into());
        }
        let config_dir = {
            let store = guard(&self.store);
            store
                .as_deref()
                .and_then(Path::parent)
                .map_or_else(
                    || self.cursor_config_root.clone(),
                    |parent| parent.join("cursor-workers"),
                )
                .join(job_id)
        };
        let run = Arc::new(PerTurnRun::prepare(
            &CURSOR,
            program,
            opening,
            Some(&config_dir),
        )?);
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
            inner
                .cursor_runs
                .insert(job_id.to_string(), Arc::clone(&run));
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

    pub(super) fn cursor_shell_exited(&self, id: &str, serial: u64, code: Option<i32>) {
        let Some((job_id, launch)) = id.rsplit_once('-') else {
            return;
        };
        if launch.parse().ok() != Some(serial) {
            return;
        }
        let Some(run) = guard(&self.inner)
            .cursor_runs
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
            Some(super::OneProcessCompletion::Cursor(CursorCompletion { serial, turn })),
        );
    }

    pub(super) fn send_cursor(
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
                    "job {job_id} has no completed Cursor turn to resume"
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
    per_turn::pty_id(&CURSOR, job_id, serial)
}

pub(super) fn config_root() -> PathBuf {
    per_turn::cursor_config_root()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orchestrator_core::{call_tool, Launcher, Planner, ShellHost};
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

    fn shell(core: &Core, id: &str) -> Arc<CursorRun> {
        guard(&core.inner).cursor_runs[id].clone()
    }

    fn complete(core: &Core, id: &str, run: &CursorRun, text: &str) {
        let result = json!({
            "type": "result",
            "subtype": "success",
            "session_id": "cursor-session",
            "result": text
        });
        fs::write(run.result_path(), format!("{result}\n")).unwrap();
        core.shell_exited(
            &format!("{SHELL_PREFIX}{id}-{}", run.serial),
            run.serial,
            Some(0),
        );
    }

    #[test]
    fn a_cursor_role_passes_its_arguments_before_the_prompt_and_its_environment_to_the_turn() {
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::cursor_headless(PathBuf::from("fake-cursor.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{
                    "name": "review",
                    "agent": "cursor",
                    "readOnly": true,
                    "extraArgs": ["--add-dir", "../docs"],
                    "env": { "CURSOR_TEAM": "docs" }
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
            let separator = arguments.iter().position(|arg| arg == "--").unwrap();
            assert_eq!(arguments[separator - 2], "--add-dir");
            assert_eq!(arguments[separator - 1], "../docs");
            assert_eq!(launch["env"]["CURSOR_TEAM"], "docs");
            assert!(run.command.contains("Remove-Item"), "{}", run.command);
        }
        #[cfg(not(windows))]
        {
            assert!(
                run.command.contains("'CURSOR_TEAM=docs'"),
                "{}",
                run.command
            );
            assert!(
                run.command.contains("'--add-dir' '../docs' '--'"),
                "{}",
                run.command
            );
        }
        let snapshot = core.snapshot().to_string();
        assert!(!snapshot.contains("CURSOR_TEAM"), "{snapshot}");
    }

    /// What the program was given: a file on Windows, the command itself elsewhere.
    fn launched(run: &CursorRun) -> String {
        if cfg!(windows) {
            fs::read_to_string(run.dir().join("launch.json")).unwrap()
        } else {
            run.command.clone()
        }
    }

    #[test]
    fn messages_for_a_queued_cursor_worker_follow_its_task() {
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::cursor_headless(PathBuf::from("fake-cursor.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{ "name": "review", "agent": "cursor", "readOnly": true }]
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
            let session = (turn > 0).then_some("cursor-session");
            assert_eq!(run.previous_session.as_deref(), session);
            complete(&core, "job-02", &run, "done");
        }
        assert_eq!(core.counts(), (0, 0));
    }

    #[test]
    fn cursor_jobs_from_both_planners_share_the_queue_and_resume_the_same_session() {
        let core = Core::default();
        let host = Arc::new(RecordingHost::default());
        core.set_shell_host(host.clone());
        core.set_launcher(Launcher::cursor_headless(PathBuf::from("fake-cursor.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{ "name": "review", "agent": "cursor", "readOnly": true }]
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
        assert_ne!(follow_up.serial, first.serial);
        assert_eq!(
            follow_up.previous_session.as_deref(),
            Some("cursor-session")
        );
        core.shell_exited(
            &format!("{SHELL_PREFIX}job-01-{}", first.serial),
            first.serial,
            Some(0),
        );
        assert_eq!(core.counts(), (1, 0));
        complete(&core, "job-01", &follow_up, "follow-up answer");

        let jobs = core.snapshot()["jobs"].as_array().unwrap().clone();
        assert_eq!(jobs[0]["agent"], "cursor");
        assert_eq!(jobs[0]["threadId"], "cursor-session");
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
    fn cursor_refuses_unsupported_permission_and_effort_options_before_start() {
        let core = Core::default();
        for (parameters, error) in [
            (
                json!({ "tasks": ["test"], "agent": "cursor" }),
                "require readOnly",
            ),
            (
                json!({ "tasks": ["test"], "agent": "cursor", "readOnly": false }),
                "explicit role",
            ),
            (
                json!({ "tasks": ["test"], "agent": "cursor", "readOnly": true, "askForApproval": true }),
                "askForApproval is not supported for cursor jobs",
            ),
            (
                json!({ "tasks": ["test"], "agent": "cursor", "readOnly": true, "effort": "low" }),
                "effort",
            ),
        ] {
            assert!(call(&core, None, "oc_delegate", parameters)
                .unwrap_err()
                .contains(error));
        }
        assert!(core.snapshot()["jobs"].as_array().unwrap().is_empty());
    }

    #[test]
    fn a_writable_cursor_role_launches_with_force_and_without_ask_mode() {
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::cursor_headless(PathBuf::from("fake-cursor.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{
                    "name": "writer",
                    "agent": "cursor",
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
            assert!(arguments.contains(&"--force"), "{arguments:?}");
            assert!(!arguments.contains(&"--yolo"), "{arguments:?}");
            assert!(
                !arguments.windows(2).any(|pair| pair == ["--mode", "ask"]),
                "{arguments:?}"
            );
            let config: Value = serde_json::from_str(
                &fs::read_to_string(
                    PathBuf::from(launch["configDir"].as_str().unwrap()).join("cli-config.json"),
                )
                .unwrap(),
            )
            .unwrap();
            let deny = config["permissions"]["deny"].as_array().unwrap();
            assert!(!deny.iter().any(|rule| rule == "Shell(*)"), "{deny:?}");
            assert!(
                deny.iter()
                    .any(|rule| rule.as_str() == Some("Shell(git push*)")),
                "{deny:?}"
            );
            // Writable still denies MCP until the role opts in (#74).
            assert!(
                deny.iter().any(|rule| rule.as_str() == Some("Mcp(*:*)")),
                "{deny:?}"
            );
            assert!(!arguments.contains(&"--approve-mcps"), "{arguments:?}");
        }
        let snapshot = core.snapshot();
        let jobs = snapshot["jobs"].as_array().unwrap();
        assert_eq!(jobs[0]["readOnly"], false);
        assert_eq!(jobs[0]["agent"], "cursor");
    }

    #[test]
    fn a_cursor_role_with_allow_mcp_approves_mcp_and_drops_the_deny() {
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::cursor_headless(PathBuf::from("fake-cursor.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{
                    "name": "mcp-reader",
                    "agent": "cursor",
                    "readOnly": true,
                    "allowMcp": true
                }]
            }))
            .unwrap(),
        );
        call(
            &core,
            None,
            "oc_delegate",
            json!({ "tasks": ["Use an MCP tool"], "role": "mcp-reader", "cwd": std::env::temp_dir() }),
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
            assert!(arguments.contains(&"--approve-mcps"), "{arguments:?}");
            assert!(
                arguments.windows(2).any(|pair| pair == ["--mode", "ask"]),
                "{arguments:?}"
            );
            let config: Value = serde_json::from_str(
                &fs::read_to_string(
                    PathBuf::from(launch["configDir"].as_str().unwrap()).join("cli-config.json"),
                )
                .unwrap(),
            )
            .unwrap();
            let deny = config["permissions"]["deny"].as_array().unwrap();
            assert!(!deny.iter().any(|rule| rule == "Mcp(*:*)"), "{deny:?}");
            assert!(deny.iter().any(|rule| rule == "Shell(*)"), "{deny:?}");
        }
        #[cfg(not(windows))]
        {
            let _ = run;
        }
    }

    #[test]
    fn a_grok_role_cannot_enable_mcp_access() {
        let core = Core::default();
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{
                    "name": "grok-mcp",
                    "agent": "grok",
                    "readOnly": true,
                    "allowMcp": true
                }]
            }))
            .unwrap(),
        );
        let err = call(
            &core,
            None,
            "oc_delegate",
            json!({ "tasks": ["x"], "role": "grok-mcp", "cwd": std::env::temp_dir() }),
        )
        .unwrap_err();
        assert!(
            err.contains("cannot enable MCP access") && err.contains("grok"),
            "{err}"
        );
    }

    #[test]
    fn cursor_rejects_a_launcher_redirected_to_grok_agent_host() {
        let dir = std::env::temp_dir().join(format!(
            "alethe-cursor-redirect-{}-{}",
            std::process::id(),
            super::super::now_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        let ps1 = dir.join("cursor-agent.ps1");
        fs::write(
            &ps1,
            "# cursor-agent-host-switch\n$exe = 'C:\\Users\\x\\.grok\\bin\\agent-host.exe'\n& $exe @args\n",
        )
        .unwrap();
        let err = reject_redirected_cursor_launcher(&ps1).unwrap_err();
        assert!(err.contains("redirected to Grok"), "{err}");
        let _ = fs::remove_file(&ps1);
        let _ = fs::remove_dir(&dir);
    }

    #[test]
    fn cursor_timeout_stops_the_shell_and_releases_the_slot() {
        let core = Core::default();
        let host = Arc::new(RecordingHost::default());
        core.set_shell_host(host.clone());
        core.set_launcher(Launcher::cursor_headless(PathBuf::from("fake-cursor.exe")));
        call(
            &core,
            None,
            "oc_delegate",
            json!({ "tasks": ["wait"], "agent": "cursor", "readOnly": true, "timeoutSeconds": 1 }),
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
    fn cursor_launch(run: &CursorRun) -> Value {
        serde_json::from_str(&fs::read_to_string(run.dir().join("launch.json")).unwrap()).unwrap()
    }

    fn assert_cursor_memory_env(run: &CursorRun, role: &str) {
        #[cfg(windows)]
        {
            let launch = cursor_launch(run);
            let env = &launch["env"];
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

    #[cfg(windows)]
    fn cursor_deny(run: &CursorRun) -> Vec<String> {
        let launch = cursor_launch(run);
        let config: Value = serde_json::from_str(
            &fs::read_to_string(
                PathBuf::from(launch["configDir"].as_str().unwrap()).join("cli-config.json"),
            )
            .unwrap(),
        )
        .unwrap();
        config["permissions"]["deny"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    }

    #[test]
    fn a_cursor_worker_gets_the_ai_memory_variables_on_the_first_turn_and_the_next() {
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::cursor_headless(PathBuf::from("fake-cursor.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{
                    "name": "plan-tester",
                    "agent": "cursor",
                    "readOnly": true,
                    "allowMcp": true,
                    "env": { "CURSOR_TEAM": "docs" }
                }]
            }))
            .unwrap(),
        );
        call(
            &core,
            None,
            "oc_delegate",
            json!({ "tasks": ["Test"], "role": "plan-tester", "cwd": std::env::temp_dir() }),
        )
        .unwrap();

        let first = shell(&core, "job-01");
        assert_cursor_memory_env(&first, "qa");
        #[cfg(windows)]
        {
            let launch = cursor_launch(&first);
            assert_eq!(launch["env"]["CURSOR_TEAM"], "docs", "{}", launch["env"]);
            let deny = cursor_deny(&first);
            assert!(deny.iter().any(|rule| rule == "Mcp(ai-memory:*)"), "{deny:?}");
        }

        complete(&core, "job-01", &first, "tested");
        call(
            &core,
            None,
            "oc_send",
            json!({ "jobId": "job-01", "message": "Again" }),
        )
        .unwrap();
        let second = shell(&core, "job-01");
        assert_ne!(second.serial, first.serial);
        assert_cursor_memory_env(&second, "qa");
        #[cfg(windows)]
        {
            let deny = cursor_deny(&second);
            assert!(deny.iter().any(|rule| rule == "Mcp(ai-memory:*)"), "{deny:?}");
        }
    }

    #[test]
    fn a_cursor_coder_keeps_todays_deny_rules_and_is_recorded_as_builder() {
        let core = Core::default();
        core.set_shell_host(Arc::new(RecordingHost::default()));
        core.set_launcher(Launcher::cursor_headless(PathBuf::from("fake-cursor.exe")));
        core.apply_settings(
            serde_json::from_value(json!({
                "maxConcurrent": 1,
                "defaultTimeoutSeconds": 0,
                "roles": [{
                    "name": "coder",
                    "agent": "cursor",
                    "readOnly": true,
                    "allowMcp": true
                }]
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
        assert_cursor_memory_env(&run, "builder");
        #[cfg(windows)]
        {
            // Compared with today's rules: the user's own Cursor file may already deny these.
            let today = per_turn::cursor_permission_config(true, true, false).unwrap();
            assert_eq!(json!(cursor_deny(&run)), today["permissions"]["deny"]);
        }
    }

    #[test]
    fn cursor_jsonl_prefers_the_last_assistant_message_and_requires_success() {
        let records = concat!(
            "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"cursor-session\"}\n",
            "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"progress\"}]}}\n",
            "{\"type\":\"future_event\"}\n",
            "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"final\"}]}}\n",
            "{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"progress final\",\"usage\":{\"inputTokens\":4}}\n",
        );
        let result = per_turn::parse_output(&CURSOR, records.as_bytes()).unwrap();
        assert_eq!(result.session, "cursor-session");
        assert_eq!(result.reply, "final");
        assert_eq!(result.usage.unwrap()["inputTokens"], 4);
        assert!(per_turn::parse_output(&CURSOR, "not-json".as_bytes()).is_err());
        assert!(per_turn::parse_output(&CURSOR, "{\"type\":\"assistant\"}".as_bytes()).is_err());
        assert!(per_turn::parse_output(
            &CURSOR,
            "{\"type\":\"result\",\"subtype\":\"error\",\"is_error\":true}".as_bytes()
        )
        .is_err());
    }
}
