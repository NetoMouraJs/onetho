//! Cursor's one-process-per-turn transport. Completion is reported by the shell host.
//!
//! Permission mapping (#85):
//! - read-only → `--mode ask` plus cli-config deny of Write/Shell/Mcp
//! - writable → omit ask mode, pass `--force` (never `--yolo`), keep a narrow Shell deny list
//! Interactive approvals are unsupported (no ACP answer path).
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use super::{
    guard, Core, WorkerOpening, STATUS_DONE, STATUS_FAILED, STATUS_QUEUED, STATUS_RUNNING,
};

use serde_json::{json, Value};

static NEXT_RUN: AtomicU64 = AtomicU64::new(1);
pub(super) const SHELL_PREFIX: &str = "cursor-worker-";

pub(super) struct CursorRun {
    pub serial: u64,
    pub command: String,
    pub previous_session: Option<String>,
    pub started: Mutex<bool>,
    dir: PathBuf,
}

pub(super) struct CursorTurn {
    pub session: String,
    pub reply: String,
    pub usage: Option<Value>,
}

impl CursorRun {
    pub fn prepare(
        program: &Path,
        config_dir: &Path,
        opening: &WorkerOpening<'_>,
    ) -> Result<Self, String> {
        let serial = NEXT_RUN.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "alethe-cursor-{}-{}-{serial}",
            std::process::id(),
            super::now_ms(),
        ));
        fs::create_dir(&dir)
            .map_err(|error| format!("cannot create Cursor run directory: {error}"))?;
        let mut run = Self {
            serial,
            command: String::new(),
            previous_session: opening.resume_thread.map(str::to_owned),
            started: Mutex::new(false),
            dir,
        };
        run.command = run.prepare_command(program, config_dir, opening)?;
        Ok(run)
    }

    fn prepare_command(
        &self,
        program: &Path,
        config_dir: &Path,
        opening: &WorkerOpening<'_>,
    ) -> Result<String, String> {
        let prompt = opening.prompt;
        let output = self.dir.join("turn.jsonl");
        let stderr = self.dir.join("stderr.txt");
        fs::create_dir_all(config_dir)
            .map_err(|error| format!("cannot create the Cursor session directory: {error}"))?;
        let config = config_dir.join("cli-config.json");
        let read_only = opening.sandbox == "read-only";
        let args = self.args(opening.cwd, opening.model, opening.extra_args, read_only);
        let config_value = permission_config(read_only)?;
        fs::write(&config, config_value.to_string())
            .map_err(|error| format!("cannot write Cursor permission configuration: {error}"))?;
        #[cfg(windows)]
        {
            // The official Windows CMD launcher uses delayed expansion. Invoke its PowerShell
            // sibling with structured arguments so prompts are never interpreted as a command.
            // The parameters file holds the role's environment, so it is removed once read.
            let executable = match program.extension().and_then(|value| value.to_str()) {
                Some(ext) if ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat") => {
                    let ps1 = program.with_extension("ps1");
                    if !ps1.is_file() {
                        return Err("Cursor requires its PowerShell or native executable launcher on Windows".into());
                    }
                    reject_redirected_cursor_launcher(&ps1)?;
                    ps1
                }
                _ => {
                    reject_redirected_cursor_launcher(program)?;
                    program.to_owned()
                }
            };
            let manifest = self.dir.join("launch.json");
            let env = opening
                .env
                .iter()
                .map(|(key, value)| (key.clone(), Value::String(value.clone())))
                .collect::<serde_json::Map<_, _>>();
            let spec = json!({
                "program": executable,
                "arguments": args.into_iter().chain([prompt.to_string()]).collect::<Vec<_>>(),
                "configDir": config_dir,
                "env": env,
                "output": output,
                "stderr": stderr
            });
            fs::write(&manifest, spec.to_string())
                .map_err(|error| format!("cannot write Cursor launch parameters: {error}"))?;
            Ok(format!(
                "$s = Get-Content -Raw -Encoding UTF8 -LiteralPath {0} | ConvertFrom-Json; \
                 Remove-Item -LiteralPath {0}; \
                 foreach ($e in $s.env.PSObject.Properties) {{ Set-Item -LiteralPath \"env:$($e.Name)\" -Value $e.Value }}; \
                 $env:CURSOR_CONFIG_DIR = $s.configDir; $a = @($s.arguments); \
                 $PSNativeCommandArgumentPassing = 'Standard'; \
                 $writer = [IO.StreamWriter]::new($s.output); \
                 try {{ & $s.program @a 2> $s.stderr | ForEach-Object {{ $writer.WriteLine([string]$_) }} }} \
                 finally {{ $writer.Dispose() }}; exit $LASTEXITCODE",
                quote_powershell(&manifest.to_string_lossy()),
            ))
        }
        #[cfg(not(windows))]
        {
            let args = args
                .iter()
                .map(|arg| quote_sh(arg))
                .collect::<Vec<_>>()
                .join(" ");
            let env = opening
                .env
                .iter()
                .map(|(key, value)| quote_sh(&format!("{key}={value}")))
                .collect::<Vec<_>>()
                .join(" ");
            Ok(format!(
                "env {env} CURSOR_CONFIG_DIR={} {} {args} {} > {} 2> {}",
                quote_sh(&config_dir.to_string_lossy()),
                quote_sh(&program.to_string_lossy()),
                quote_sh(prompt),
                quote_sh(&output.to_string_lossy()),
                quote_sh(&stderr.to_string_lossy()),
            ))
        }
    }

    fn args(
        &self,
        cwd: &str,
        model: Option<&str>,
        extra_args: &[String],
        read_only: bool,
    ) -> Vec<String> {
        let mut args = vec![
            "-p".into(),
            "--output-format".into(),
            "stream-json".into(),
        ];
        if read_only {
            // Ask mode is Q&A / read-only; writable headless turns use agent mode (CLI default)
            // plus --force so print mode may apply edits.
            args.extend(["--mode".into(), "ask".into()]);
        } else {
            // Explicit writable switch. --yolo is an alias; never pass it by default (#85).
            args.push("--force".into());
        }
        // The planner already chose this folder; without it a folder Cursor has never seen
        // stops at an interactive trust prompt that a headless turn cannot answer.
        args.extend([
            "--trust".into(),
            "--workspace".into(),
            cwd.into(),
        ]);
        if let Some(model) = model {
            args.extend(["--model".into(), model.into()]);
        }
        if let Some(session) = &self.previous_session {
            args.extend(["--resume".into(), session.clone()]);
        }
        args.extend(extra_args.iter().cloned());
        args.push("--".into());
        args
    }

    pub fn read_result(&self, code: Option<i32>) -> Result<CursorTurn, String> {
        if code != Some(0) {
            let stderr = fs::File::open(self.dir.join("stderr.txt"))
                .ok()
                .map(|file| {
                    use std::io::Read;
                    let mut prefix = Vec::new();
                    let _ = file.take(8192).read_to_end(&mut prefix);
                    decode_stderr(&prefix).to_ascii_lowercase()
                })
                .unwrap_or_default();
            if [
                "not authenticated",
                "not logged in",
                "authentication required",
                "agent login",
            ]
            .iter()
            .any(|needle| stderr.contains(*needle))
            {
                return Err(
                    "Cursor needs authentication. Run cursor-agent status and cursor-agent login."
                        .into(),
                );
            }
            return Err(match code {
                Some(code) => format!("Cursor CLI exited with code {code}. Run cursor-agent status to check the installation and login."),
                None => "Cursor CLI stopped without an exit code".into(),
            });
        }
        let file = fs::File::open(self.dir.join("turn.jsonl"))
            .map_err(|_| "Cursor CLI exited without a JSONL result".to_string())?;
        let turn = parse_turn(BufReader::new(file))?;
        if self
            .previous_session
            .as_ref()
            .is_some_and(|expected| expected != &turn.session)
        {
            return Err("Cursor CLI returned a different session when resuming".into());
        }
        Ok(turn)
    }

    #[cfg(test)]
    pub fn result_path(&self) -> PathBuf {
        self.dir.join("turn.jsonl")
    }
}

impl Drop for CursorRun {
    fn drop(&mut self) {
        for name in ["turn.jsonl", "stderr.txt", "launch.json"] {
            let _ = fs::remove_file(self.dir.join(name));
        }
        let _ = fs::remove_dir(&self.dir);
    }
}

fn decode_stderr(bytes: &[u8]) -> String {
    if let Some(utf16) = bytes.strip_prefix(&[0xff, 0xfe]) {
        let units: Vec<u16> = utf16
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    String::from_utf8_lossy(bytes).into_owned()
}

/// Refuse a PATH shim that the Grok installer rewrote to launch `agent-host` (#85).
fn reject_redirected_cursor_launcher(program: &Path) -> Result<(), String> {
    let Ok(contents) = fs::read_to_string(program) else {
        return Ok(());
    };
    let lower = contents.to_ascii_lowercase();
    if lower.contains("cursor-agent-host-switch")
        || lower.contains(".grok\\bin\\agent-host")
        || lower.contains(".grok/bin/agent-host")
        || (lower.contains("agent-host.exe") && lower.contains("grok"))
    {
        return Err(
            "Cursor worker launcher was redirected to Grok (agent-host). Reinstall the Cursor CLI \
             (https://cursor.com/install) so cursor-agent points at Cursor again."
                .into(),
        );
    }
    Ok(())
}

fn permission_config(read_only: bool) -> Result<Value, String> {
    let existing = std::env::var_os("CURSOR_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("XDG_CONFIG_HOME").map(|root| PathBuf::from(root).join("cursor"))
        })
        .or_else(|| {
            std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .map(|root| PathBuf::from(root).join(".cursor"))
        });
    let mut config = json!({ "version": 1, "editor": { "vimMode": false } });
    if let Some(path) = existing {
        match fs::read_to_string(path.join("cli-config.json")) {
            Ok(contents) => {
                let current: Value = serde_json::from_str(contents.trim_start_matches('\u{feff}'))
                    .map_err(|_| "Cursor permission configuration is malformed")?;
                if let Some(permissions) = current.get("permissions") {
                    config["permissions"] = permissions.clone();
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(_) => return Err("cannot read existing Cursor permissions".into()),
        }
    }
    let permissions = &mut config["permissions"];
    if permissions.is_null() {
        *permissions = json!({ "allow": [], "deny": [] });
    }
    let object = permissions
        .as_object_mut()
        .ok_or("invalid Cursor permissions")?;
    let deny = object
        .entry("deny")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or("invalid Cursor deny rules")?;
    let rules: &[&str] = if read_only {
        &["Write(**)", "Write(**/*)", "Shell(*)", "Mcp(*:*)"]
    } else {
        // Writable workers still refuse the most damaging shell patterns until per-job rules (#74).
        &[
            "Shell(git push*)",
            "Shell(git push *)",
            "Shell(git push --force*)",
            "Shell(git reset --hard*)",
            "Shell(git clean*)",
        ]
    };
    for rule in rules {
        let rule = json!(rule);
        if !deny.contains(&rule) {
            deny.push(rule);
        }
    }
    Ok(config)
}

fn parse_turn(reader: impl BufRead) -> Result<CursorTurn, String> {
    let mut session = None;
    let mut last_message = None;
    let mut result = None;
    for line in reader.lines() {
        let line = line.map_err(|_| "could not read Cursor JSONL output")?;
        let line = line.trim_start_matches('\u{feff}').trim();
        if line.is_empty() {
            continue;
        }
        let event: Value =
            serde_json::from_str(line).map_err(|_| "Cursor returned malformed JSONL")?;
        match event["type"].as_str() {
            Some("system") if event["subtype"] == "init" => {
                session = event["session_id"].as_str().map(str::to_owned);
            }
            Some("assistant") => {
                let text = event["message"]["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|part| part["type"] == "text")
                    .filter_map(|part| part["text"].as_str())
                    .collect::<String>();
                if !text.trim().is_empty() {
                    last_message = Some(super::tail(&text, super::REPLY_LIMIT));
                }
            }
            Some("result") => result = Some(event),
            _ => {}
        }
    }
    let result = result.ok_or("Cursor JSONL ended without a terminal result")?;
    if result["is_error"].as_bool() == Some(true) || result["subtype"] != "success" {
        return Err(
            "Cursor reported a failed turn. Run cursor-agent status to check the account.".into(),
        );
    }
    Ok(CursorTurn {
        session: result["session_id"]
            .as_str()
            .map(str::to_owned)
            .or(session)
            .filter(|id| !id.is_empty())
            .ok_or("Cursor did not return a session ID")?,
        reply: last_message
            .or_else(|| {
                result["result"]
                    .as_str()
                    .map(|text| super::tail(text, super::REPLY_LIMIT))
            })
            .ok_or("Cursor did not return a response")?,
        usage: result.get("usage").filter(|value| value.is_object()).map(|usage| {
            let count = |key| usage[key].as_u64().unwrap_or_default();
            let input = count("inputTokens");
            let output = count("outputTokens");
            let cache_read = count("cacheReadTokens");
            let cache_written = count("cacheWriteTokens");
            json!({
                "totalTokens": input.saturating_add(output).saturating_add(cache_read).saturating_add(cache_written),
                "inputTokens": input,
                "outputTokens": output,
                "cachedInputTokens": cache_read,
                "cacheCreationInputTokens": cache_written,
                "reasoningOutputTokens": count("reasoningTokens"),
            })
        }),
    })
}

#[cfg(windows)]
fn quote_powershell(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

#[cfg(not(windows))]
fn quote_sh(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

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
        let run = Arc::new(CursorRun::prepare(program, &config_dir, opening)?);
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
            Err(error) => (STATUS_FAILED, "failed", error, None),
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

    pub(super) fn send_cursor(&self, job_id: &str, message: String) -> Result<Value, String> {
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
    format!("orchestrator-{SHELL_PREFIX}{job_id}-{serial}")
}

pub(super) fn config_root() -> PathBuf {
    std::env::temp_dir().join(format!(
        "alethe-cursor-workers-{}-{}",
        std::process::id(),
        NEXT_RUN.fetch_add(1, Ordering::Relaxed),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orchestrator_core::{call_tool, Launcher, Planner, ShellHost};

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
                serde_json::from_str(&fs::read_to_string(run.dir.join("launch.json")).unwrap())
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
                "interactive approvals",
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
                serde_json::from_str(&fs::read_to_string(run.dir.join("launch.json")).unwrap())
                    .unwrap();
            let arguments = launch["arguments"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>();
            assert!(arguments.contains(&"--force"), "{arguments:?}");
            assert!(!arguments.contains(&"--yolo"), "{arguments:?}");
            assert!(!arguments.windows(2).any(|pair| pair == ["--mode", "ask"]), "{arguments:?}");
            let config: Value = serde_json::from_str(
                &fs::read_to_string(
                    PathBuf::from(launch["configDir"].as_str().unwrap()).join("cli-config.json"),
                )
                .unwrap(),
            )
            .unwrap();
            let deny = config["permissions"]["deny"].as_array().unwrap();
            assert!(
                !deny.iter().any(|rule| rule == "Shell(*)"),
                "{deny:?}"
            );
            assert!(
                deny.iter().any(|rule| rule.as_str() == Some("Shell(git push*)")),
                "{deny:?}"
            );
        }
        let snapshot = core.snapshot();
        let jobs = snapshot["jobs"].as_array().unwrap();
        assert_eq!(jobs[0]["readOnly"], false);
        assert_eq!(jobs[0]["agent"], "cursor");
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

    #[test]
    fn cursor_jsonl_prefers_the_last_assistant_message_and_requires_success() {
        let records = concat!(
            "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"cursor-session\"}\n",
            "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"progress\"}]}}\n",
            "{\"type\":\"future_event\"}\n",
            "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"final\"}]}}\n",
            "{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"progress final\",\"usage\":{\"inputTokens\":4}}\n",
        );
        let result = parse_turn(records.as_bytes()).unwrap();
        assert_eq!(result.session, "cursor-session");
        assert_eq!(result.reply, "final");
        assert_eq!(result.usage.unwrap()["inputTokens"], 4);
        assert!(parse_turn("not-json".as_bytes()).is_err());
        assert!(parse_turn("{\"type\":\"assistant\"}".as_bytes()).is_err());
        assert!(parse_turn(
            "{\"type\":\"result\",\"subtype\":\"error\",\"is_error\":true}".as_bytes()
        )
        .is_err());
    }
}
