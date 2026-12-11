//! Grok Build's one-process-per-turn transport. Completion is reported by the shell host.
//!
//! Permission mapping (#85; verified against `grok --help` permission-mode values):
//! - read-only → `--permission-mode plan` plus `--disallowed-tools Write,StrReplace,Shell`
//! - writable → `--permission-mode bypassPermissions` (edits + shell without an approval channel)
//! Never map either mode to `--yolo` / `--always-approve`.

use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use super::{
    guard, Core, WorkerOpening, STATUS_DONE, STATUS_FAILED, STATUS_QUEUED, STATUS_RUNNING,
};

use serde_json::{json, Value};

static NEXT_RUN: AtomicU64 = AtomicU64::new(1);
pub(super) const SHELL_PREFIX: &str = "grok-worker-";

pub(super) struct GrokRun {
    pub serial: u64,
    pub command: String,
    pub previous_session: Option<String>,
    pub started: Mutex<bool>,
    dir: PathBuf,
}

#[derive(Debug)]
pub(super) struct GrokTurn {
    pub session: String,
    pub reply: String,
    pub usage: Option<Value>,
}

impl GrokRun {
    pub fn prepare(program: &Path, opening: &WorkerOpening<'_>) -> Result<Self, String> {
        let serial = NEXT_RUN.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "alethe-grok-{}-{}-{serial}",
            std::process::id(),
            super::now_ms(),
        ));
        fs::create_dir(&dir).map_err(|error| format!("cannot create Grok run directory: {error}"))?;
        let mut run = Self {
            serial,
            command: String::new(),
            previous_session: opening.resume_thread.map(str::to_owned),
            started: Mutex::new(false),
            dir,
        };
        run.command = run.prepare_command(program, opening)?;
        Ok(run)
    }

    fn prepare_command(&self, program: &Path, opening: &WorkerOpening<'_>) -> Result<String, String> {
        let prompt = opening.prompt;
        let output = self.dir.join("turn.json");
        let stderr = self.dir.join("stderr.txt");
        let read_only = opening.sandbox == "read-only";
        let args = self.args(opening.cwd, opening.model, opening.extra_args, prompt, read_only);
        #[cfg(windows)]
        {
            // Prefer a native executable. A `.cmd` / `.bat` PATH shim may be Cursor's grok wrapper;
            // use its PowerShell sibling with structured arguments so the prompt is never
            // interpolated by a shell.
            let executable = match program.extension().and_then(|value| value.to_str()) {
                Some(ext) if ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat") => {
                    let ps1 = program.with_extension("ps1");
                    if !ps1.is_file() {
                        return Err(
                            "Grok requires its PowerShell or native executable launcher on Windows"
                                .into(),
                        );
                    }
                    ps1
                }
                _ => program.to_owned(),
            };
            let manifest = self.dir.join("launch.json");
            let env = opening
                .env
                .iter()
                .map(|(key, value)| (key.clone(), Value::String(value.clone())))
                .collect::<serde_json::Map<_, _>>();
            let spec = json!({
                "program": executable,
                "arguments": args,
                "env": env,
                "output": output,
                "stderr": stderr
            });
            fs::write(&manifest, spec.to_string())
                .map_err(|error| format!("cannot write Grok launch parameters: {error}"))?;
            Ok(format!(
                "$s = Get-Content -Raw -Encoding UTF8 -LiteralPath {0} | ConvertFrom-Json; \
                 Remove-Item -LiteralPath {0}; \
                 foreach ($e in $s.env.PSObject.Properties) {{ Set-Item -LiteralPath \"env:$($e.Name)\" -Value $e.Value }}; \
                 $a = @($s.arguments); \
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
                "env {env} {} {args} > {} 2> {}",
                quote_sh(&program.to_string_lossy()),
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
        prompt: &str,
        read_only: bool,
    ) -> Vec<String> {
        // `-p` + prompt first so the rest of the argv is only flags Onetho owns or the role adds.
        let mut args = vec![
            "-p".into(),
            prompt.into(),
            "--output-format".into(),
            "json".into(),
        ];
        if read_only {
            // Plan mode blocks writes (verified). Also strip the write/shell tools so a role cannot
            // re-enable them with a conflicting flag Onetho does not own.
            args.extend([
                "--permission-mode".into(),
                "plan".into(),
                "--disallowed-tools".into(),
                "Write,StrReplace,Shell".into(),
            ]);
        } else {
            // Headless writable: bypassPermissions covers edits + shell without an ACP answer path.
            // Do not use --yolo / --always-approve (#85).
            args.extend(["--permission-mode".into(), "bypassPermissions".into()]);
            args.extend([
                "--deny".into(),
                "Shell(git push*)".into(),
                "--deny".into(),
                "Shell(git reset --hard*)".into(),
            ]);
        }
        args.extend(["--cwd".into(), cwd.into()]);
        if let Some(model) = model {
            args.extend(["--model".into(), model.into()]);
        }
        if let Some(session) = &self.previous_session {
            args.extend(["--resume".into(), session.clone()]);
        }
        args.extend(extra_args.iter().cloned());
        args
    }

    pub fn read_result(&self, code: Option<i32>) -> Result<GrokTurn, String> {
        let stderr = fs::File::open(self.dir.join("stderr.txt"))
            .ok()
            .map(|file| {
                use std::io::Read;
                let mut prefix = Vec::new();
                let _ = file.take(8192).read_to_end(&mut prefix);
                String::from_utf8_lossy(&prefix).to_ascii_lowercase()
            })
            .unwrap_or_default();
        if [
            "not authenticated",
            "not logged in",
            "authentication required",
            "please run `grok login`",
            "grok login",
            "unauthorized",
        ]
        .iter()
        .any(|needle| stderr.contains(*needle))
        {
            return Err("Grok needs authentication. Run grok login and grok about.".into());
        }
        if code != Some(0) {
            return Err(match code {
                Some(code) => format!(
                    "Grok CLI exited with code {code}. Run grok --version and grok about to check the installation and login."
                ),
                None => "Grok CLI stopped without an exit code".into(),
            });
        }
        let file = fs::File::open(self.dir.join("turn.json"))
            .map_err(|_| "Grok CLI exited without a JSON result".to_string())?;
        let turn = parse_turn(BufReader::new(file))?;
        if self
            .previous_session
            .as_ref()
            .is_some_and(|expected| expected != &turn.session)
        {
            return Err("Grok CLI returned a different session when resuming".into());
        }
        Ok(turn)
    }

    #[cfg(test)]
    pub fn result_path(&self) -> PathBuf {
        self.dir.join("turn.json")
    }

    #[cfg(test)]
    pub fn dir(&self) -> &Path {
        &self.dir
    }
}

impl Drop for GrokRun {
    fn drop(&mut self) {
        for name in ["turn.json", "stderr.txt", "launch.json"] {
            let _ = fs::remove_file(self.dir.join(name));
        }
        let _ = fs::remove_dir(&self.dir);
    }
}

fn parse_turn(reader: impl BufRead) -> Result<GrokTurn, String> {
    let mut body = String::new();
    for line in reader.lines() {
        let line = line.map_err(|_| "could not read Grok JSON output")?;
        body.push_str(line.trim_start_matches('\u{feff}'));
        body.push('\n');
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Err("Grok CLI exited without a JSON result".into());
    }
    // Warnings can appear before the object; take the first `{` … last `}` span.
    let start = trimmed
        .find('{')
        .ok_or("Grok returned malformed JSON")?;
    let end = trimmed
        .rfind('}')
        .ok_or("Grok returned malformed JSON")?;
    let event: Value = serde_json::from_str(&trimmed[start..=end])
        .map_err(|_| "Grok returned malformed JSON")?;
    if event["is_error"].as_bool() == Some(true)
        || event["type"].as_str() == Some("error")
        || event["error"].is_object()
        || event["error"].is_string()
    {
        let detail = event["error"]
            .as_str()
            .or_else(|| event["text"].as_str())
            .or_else(|| event["message"].as_str())
            .unwrap_or("Grok reported a failed turn");
        if detail.to_ascii_lowercase().contains("auth")
            || detail.to_ascii_lowercase().contains("login")
        {
            return Err("Grok needs authentication. Run grok login and grok about.".into());
        }
        return Err(format!("Grok reported a failed turn: {detail}"));
    }
    let session = event["sessionId"]
        .as_str()
        .or_else(|| event["session_id"].as_str())
        .map(str::to_owned)
        .filter(|id| !id.is_empty())
        .ok_or("Grok did not return a session ID")?;
    let reply = event["text"]
        .as_str()
        .map(|text| super::tail(text, super::REPLY_LIMIT))
        .filter(|text| !text.trim().is_empty())
        .ok_or("Grok did not return a response")?;
    let usage = event.get("usage").filter(|value| value.is_object()).map(|usage| {
        let count = |camel: &str, snake: &str| {
            usage[camel]
                .as_u64()
                .or_else(|| usage[snake].as_u64())
                .unwrap_or_default()
        };
        let input = count("inputTokens", "input_tokens");
        let output = count("outputTokens", "output_tokens");
        let cache_read = count("cacheReadTokens", "cache_read_input_tokens");
        let cache_written = count("cacheWriteTokens", "cache_creation_input_tokens");
        json!({
            "totalTokens": input.saturating_add(output).saturating_add(cache_read).saturating_add(cache_written),
            "inputTokens": input,
            "outputTokens": output,
            "cachedInputTokens": cache_read,
            "cacheCreationInputTokens": cache_written,
            "reasoningOutputTokens": count("reasoningTokens", "reasoning_tokens"),
        })
    });
    Ok(GrokTurn {
        session,
        reply,
        usage,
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
        let run = Arc::new(GrokRun::prepare(program, opening)?);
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
            Err(error) => (STATUS_FAILED, "failed", error, None),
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

    pub(super) fn send_grok(&self, job_id: &str, message: String) -> Result<Value, String> {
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
    format!("orchestrator-{SHELL_PREFIX}{job_id}-{serial}")
}

/// Prefer `~/.grok/bin/agent-host` over a PATH shim such as Cursor's `grok.ps1` wrapper.
pub fn find_worker_program() -> Option<PathBuf> {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    let bin = PathBuf::from(home).join(".grok").join("bin");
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
            assert!(run.command.contains("'--add-dir' '../docs'"), "{}", run.command);
        }
        let snapshot = core.snapshot().to_string();
        assert!(!snapshot.contains("GROK_TEAM"), "{snapshot}");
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
                "roles": [{ "name": "review", "agent": "grok", "readOnly": true }]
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
    fn grok_refuses_unsupported_permission_and_effort_options_before_start() {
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
                "interactive approvals",
            ),
            (
                json!({ "tasks": ["test"], "agent": "grok", "readOnly": true, "effort": "low" }),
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

    #[test]
    fn grok_json_prefers_text_and_session_id_and_requires_success() {
        let records = concat!(
            "warning: ignore me\n",
            "{\"type\":\"result\",\"sessionId\":\"grok-session\",\"text\":\"final\",\"usage\":{\"inputTokens\":4,\"outputTokens\":2}}\n",
        );
        let result = parse_turn(records.as_bytes()).unwrap();
        assert_eq!(result.session, "grok-session");
        assert_eq!(result.reply, "final");
        assert_eq!(result.usage.unwrap()["inputTokens"], 4);
        assert!(parse_turn("not-json".as_bytes()).is_err());
        assert!(parse_turn("{\"type\":\"result\"}".as_bytes()).is_err());
        assert!(parse_turn(
            "{\"type\":\"error\",\"error\":\"please run `grok login`\"}".as_bytes()
        )
        .unwrap_err()
        .contains("authentication"));
    }
}
