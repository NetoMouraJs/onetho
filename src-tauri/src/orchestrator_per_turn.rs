//! Generic one-process-per-turn worker transport, driven by a built-in runtime manifest (#73).
//!
//! Cursor and Grok share the same spawn path: structured argv (never a shell-interpolated prompt),
//! a launch-parameter file on Windows, stdout/stderr capture, and JSON/JSONL result parsing.
//! Manifests stay built-in until the format settles; user-defined manifests are a later step.

use std::fs;
use std::io::{BufRead, BufReader, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde_json::{json, Value};

use super::WorkerOpening;

static NEXT_RUN: AtomicU64 = AtomicU64::new(1);

/// What a per-turn runtime can do from the board / MCP tools (#26 consumes this later).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PerTurnCapabilities {
    pub send: bool,
    pub resume: bool,
    pub steer: bool,
    pub answer: bool,
}

impl PerTurnCapabilities {
    pub const PER_TURN: Self = Self {
        send: true,
        resume: true,
        steer: false,
        answer: false,
    };
}

/// One argv slot while expanding a manifest into a structured argument list.
#[derive(Clone, Copy, Debug)]
pub enum ArgSlot {
    Lit(&'static str),
    /// Flag name, then the job cwd.
    Cwd(&'static str),
    /// Flag name, then the model; omitted when the opening has no model.
    Model(&'static str),
    /// Flag name, then the effort; omitted when the opening has no effort.
    Effort(&'static str),
    /// Flag name, then the session to resume; omitted on the first turn.
    Resume(&'static str),
    /// The prompt as its own argv element (never concatenated into a shell string).
    Prompt,
    /// Role `extraArgs`, appended in order.
    Extra,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OutputKind {
    /// Cursor `stream-json`: one JSON object per line, terminal `result` event.
    Jsonl,
    /// Grok `--output-format json`: a single JSON object (possibly after warnings).
    Json,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OutputParse {
    CursorJsonl,
    GrokJson,
}

/// How the runtime enforces read-only / writable before the process starts.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PermissionPrep {
    None,
    /// Write a per-job `cli-config.json` and pass `CURSOR_CONFIG_DIR` (#85).
    CursorCliConfig,
}

/// Extra checks when resolving the on-disk launcher.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LauncherCheck {
    None,
    /// Refuse a PATH shim the Grok installer rewrote toward `agent-host` (#85).
    RejectGrokRedirect,
}

/// Built-in description of a headless CLI that runs one process per turn.
#[derive(Clone, Copy, Debug)]
pub struct PerTurnManifest {
    pub agent: &'static str,
    pub label: &'static str,
    pub shell_prefix: &'static str,
    pub output_file: &'static str,
    /// Declares whether the CLI streams JSONL or a single JSON object (informs parse choice).
    #[allow(dead_code)]
    pub output_kind: OutputKind,
    pub parse: OutputParse,
    pub capabilities: PerTurnCapabilities,
    pub args_read_only: &'static [ArgSlot],
    pub args_writable: &'static [ArgSlot],
    pub permission_prep: PermissionPrep,
    pub launcher_check: LauncherCheck,
    /// Lowercase needles matched against captured stderr (and sometimes the JSON body).
    pub auth_stderr: &'static [&'static str],
    pub auth_message: &'static str,
    pub missing_output_message: &'static str,
    pub bad_session_message: &'static str,
    pub exit_code_message: &'static str,
    pub no_exit_code_message: &'static str,
}

pub const CURSOR: PerTurnManifest = PerTurnManifest {
    agent: "cursor",
    label: "Cursor",
    shell_prefix: "cursor-worker-",
    output_file: "turn.jsonl",
    output_kind: OutputKind::Jsonl,
    parse: OutputParse::CursorJsonl,
    capabilities: PerTurnCapabilities::PER_TURN,
    args_read_only: &[
        ArgSlot::Lit("-p"),
        ArgSlot::Lit("--output-format"),
        ArgSlot::Lit("stream-json"),
        ArgSlot::Lit("--mode"),
        ArgSlot::Lit("ask"),
        ArgSlot::Lit("--trust"),
        ArgSlot::Cwd("--workspace"),
        ArgSlot::Model("--model"),
        ArgSlot::Resume("--resume"),
        ArgSlot::Extra,
        ArgSlot::Lit("--"),
        ArgSlot::Prompt,
    ],
    args_writable: &[
        ArgSlot::Lit("-p"),
        ArgSlot::Lit("--output-format"),
        ArgSlot::Lit("stream-json"),
        // Explicit writable switch. --yolo is an alias; never pass it by default (#85).
        ArgSlot::Lit("--force"),
        ArgSlot::Lit("--trust"),
        ArgSlot::Cwd("--workspace"),
        ArgSlot::Model("--model"),
        ArgSlot::Resume("--resume"),
        ArgSlot::Extra,
        ArgSlot::Lit("--"),
        ArgSlot::Prompt,
    ],
    permission_prep: PermissionPrep::CursorCliConfig,
    launcher_check: LauncherCheck::RejectGrokRedirect,
    auth_stderr: &[
        "not authenticated",
        "not logged in",
        "authentication required",
        "agent login",
    ],
    auth_message: "Cursor needs authentication. Run cursor-agent status and cursor-agent login.",
    missing_output_message: "Cursor CLI exited without a JSONL result",
    bad_session_message: "Cursor CLI returned a different session when resuming",
    exit_code_message: "Cursor CLI exited with code {code}. Run cursor-agent status to check the installation and login.",
    no_exit_code_message: "Cursor CLI stopped without an exit code",
};

pub const GROK: PerTurnManifest = PerTurnManifest {
    agent: "grok",
    label: "Grok",
    shell_prefix: "grok-worker-",
    output_file: "turn.json",
    output_kind: OutputKind::Json,
    parse: OutputParse::GrokJson,
    capabilities: PerTurnCapabilities::PER_TURN,
    args_read_only: &[
        ArgSlot::Lit("-p"),
        ArgSlot::Prompt,
        ArgSlot::Lit("--output-format"),
        ArgSlot::Lit("json"),
        ArgSlot::Lit("--permission-mode"),
        ArgSlot::Lit("plan"),
        ArgSlot::Lit("--disallowed-tools"),
        ArgSlot::Lit("Write,StrReplace,Shell"),
        ArgSlot::Cwd("--cwd"),
        ArgSlot::Model("--model"),
        ArgSlot::Effort("--reasoning-effort"),
        ArgSlot::Resume("--resume"),
        ArgSlot::Extra,
    ],
    args_writable: &[
        ArgSlot::Lit("-p"),
        ArgSlot::Prompt,
        ArgSlot::Lit("--output-format"),
        ArgSlot::Lit("json"),
        ArgSlot::Lit("--permission-mode"),
        ArgSlot::Lit("bypassPermissions"),
        ArgSlot::Lit("--deny"),
        ArgSlot::Lit("Shell(git push*)"),
        ArgSlot::Lit("--deny"),
        ArgSlot::Lit("Shell(git reset --hard*)"),
        ArgSlot::Cwd("--cwd"),
        ArgSlot::Model("--model"),
        ArgSlot::Effort("--reasoning-effort"),
        ArgSlot::Resume("--resume"),
        ArgSlot::Extra,
    ],
    permission_prep: PermissionPrep::None,
    launcher_check: LauncherCheck::None,
    auth_stderr: &[
        "not authenticated",
        "not logged in",
        "authentication required",
        "please run `grok login`",
        "grok login",
        "unauthorized",
    ],
    auth_message: "Grok needs authentication. Run grok login and grok about.",
    missing_output_message: "Grok CLI exited without a JSON result",
    bad_session_message: "Grok CLI returned a different session when resuming",
    exit_code_message: "Grok CLI exited with code {code}. Run grok --version and grok about to check the installation and login.",
    no_exit_code_message: "Grok CLI stopped without an exit code",
};

const BUILTINS: &[PerTurnManifest] = &[CURSOR, GROK];

pub fn builtins() -> &'static [PerTurnManifest] {
    BUILTINS
}

pub fn builtin(agent: &str) -> Option<&'static PerTurnManifest> {
    BUILTINS.iter().find(|manifest| manifest.agent == agent)
}

/// One headless turn: temp dir, structured launch parameters, and the shell command the host runs.
pub struct PerTurnRun {
    pub serial: u64,
    pub command: String,
    pub previous_session: Option<String>,
    pub started: Mutex<bool>,
    pub dir: PathBuf,
    pub manifest: &'static PerTurnManifest,
}

#[derive(Debug)]
pub struct PerTurnResult {
    pub session: String,
    pub reply: String,
    pub usage: Option<Value>,
}

impl PerTurnRun {
    pub fn prepare(
        manifest: &'static PerTurnManifest,
        program: &Path,
        opening: &WorkerOpening<'_>,
        config_dir: Option<&Path>,
    ) -> Result<Self, String> {
        let serial = NEXT_RUN.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "alethe-{}-{}-{}-{serial}",
            manifest.agent,
            std::process::id(),
            super::now_ms(),
        ));
        fs::create_dir(&dir).map_err(|error| {
            format!(
                "cannot create {} run directory: {error}",
                manifest.label
            )
        })?;
        let mut run = Self {
            serial,
            command: String::new(),
            previous_session: opening.resume_thread.map(str::to_owned),
            started: Mutex::new(false),
            dir,
            manifest,
        };
        run.command = run.prepare_command(program, opening, config_dir)?;
        Ok(run)
    }

    fn prepare_command(
        &self,
        program: &Path,
        opening: &WorkerOpening<'_>,
        config_dir: Option<&Path>,
    ) -> Result<String, String> {
        let output = self.dir.join(self.manifest.output_file);
        let stderr = self.dir.join("stderr.txt");
        let read_only = opening.sandbox == "read-only";
        // Same order as `worker_command`: ai-memory first, then the role, so the role wins a clash.
        let mut env: Vec<(String, String)> = opening
            .memory_env
            .iter()
            .chain(opening.env.iter())
            .cloned()
            .collect();
        env.push((super::WORKER_ENV.into(), "1".into()));

        if self.manifest.permission_prep == PermissionPrep::CursorCliConfig {
            let config_dir = config_dir.ok_or("Cursor permission configuration directory missing")?;
            fs::create_dir_all(config_dir).map_err(|error| {
                format!("cannot create the Cursor session directory: {error}")
            })?;
            let config = config_dir.join("cli-config.json");
            let config_value =
                cursor_permission_config(read_only, opening.allow_mcp, ai_memory_no_recall(opening))?;
            fs::write(&config, config_value.to_string())
                .map_err(|error| format!("cannot write Cursor permission configuration: {error}"))?;
            env.push((
                "CURSOR_CONFIG_DIR".into(),
                config_dir.to_string_lossy().into_owned(),
            ));
        }

        let mut args = expand_args(
            if read_only {
                self.manifest.args_read_only
            } else {
                self.manifest.args_writable
            },
            opening,
            self.previous_session.as_deref(),
        );
        // Cursor owns --approve-mcps; roles cannot pass it (#72). Inject it only when the role
        // explicitly allows MCP tools (#74).
        if opening.allow_mcp && self.manifest.agent == "cursor" {
            if let Some(pos) = args.iter().position(|arg| arg == "--") {
                args.insert(pos, "--approve-mcps".into());
            } else {
                args.push("--approve-mcps".into());
            }
        }

        #[cfg(windows)]
        {
            let executable = resolve_windows_launcher(program, self.manifest)?;
            let manifest_path = self.dir.join("launch.json");
            let env_map = env
                .iter()
                .map(|(key, value)| (key.clone(), Value::String(value.clone())))
                .collect::<serde_json::Map<_, _>>();
            let mut spec = json!({
                "program": executable,
                "arguments": args,
                "env": env_map,
                "output": output,
                "stderr": stderr
            });
            if let Some(config_dir) = config_dir {
                if self.manifest.permission_prep == PermissionPrep::CursorCliConfig {
                    spec["configDir"] = json!(config_dir);
                }
            }
            fs::write(&manifest_path, spec.to_string()).map_err(|error| {
                format!(
                    "cannot write {} launch parameters: {error}",
                    self.manifest.label
                )
            })?;
            // Launch parameters hold the role environment; the wrapper deletes them once read so
            // the prompt and secrets never linger as a shell-interpolated string.
            let set_config = if self.manifest.permission_prep == PermissionPrep::CursorCliConfig {
                "$env:CURSOR_CONFIG_DIR = $s.configDir; "
            } else {
                ""
            };
            Ok(format!(
                "$s = Get-Content -Raw -Encoding UTF8 -LiteralPath {0} | ConvertFrom-Json; \
                 Remove-Item -LiteralPath {0}; \
                 foreach ($e in $s.env.PSObject.Properties) {{ Set-Item -LiteralPath \"env:$($e.Name)\" -Value $e.Value }}; \
                 {set_config}$a = @($s.arguments); \
                 $PSNativeCommandArgumentPassing = 'Standard'; \
                 [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
                 $writer = [IO.StreamWriter]::new($s.output); \
                 try {{ & $s.program @a 2> $s.stderr | ForEach-Object {{ $writer.WriteLine([string]$_) }} }} \
                 finally {{ $writer.Dispose() }}; exit $LASTEXITCODE",
                quote_powershell(&manifest_path.to_string_lossy()),
            ))
        }
        #[cfg(not(windows))]
        {
            let _ = config_dir;
            let args = args
                .iter()
                .map(|arg| quote_sh(arg))
                .collect::<Vec<_>>()
                .join(" ");
            let env = env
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

    pub fn read_result(&self, code: Option<i32>) -> Result<PerTurnResult, TurnFailure> {
        let stderr = read_text(&self.dir.join("stderr.txt"));
        let reported = (code != Some(0))
            .then(|| {
                reported_error(&read_text(&self.dir.join(self.manifest.output_file)))
                    .or_else(|| stderr_error(&stderr))
            })
            .flatten();
        let said = format!("{stderr}\n{}", reported.as_deref().unwrap_or_default());
        let said = said.to_ascii_lowercase();
        if self
            .manifest
            .auth_stderr
            .iter()
            .any(|needle| said.contains(*needle))
        {
            return Err(self.manifest.auth_message.to_string().into());
        }
        if let Some(reason) = reported {
            let exit = code.map_or_else(
                || format!("{} CLI stopped", self.manifest.label),
                |code| format!("{} CLI exited with code {code}", self.manifest.label),
            );
            return Err(self.failure(&exit, &reason));
        }
        if code != Some(0) {
            return Err(TurnFailure::from(match code {
                Some(code) => self
                    .manifest
                    .exit_code_message
                    .replace("{code}", &code.to_string()),
                None => self.manifest.no_exit_code_message.into(),
            }));
        }
        let path = self.dir.join(self.manifest.output_file);
        let file = fs::File::open(&path)
            .map_err(|_| self.manifest.missing_output_message.to_string())?;
        let turn = parse_output(self.manifest, BufReader::new(file)).map_err(|error| {
            if is_usage_limit(&error) {
                self.failure("", &error)
            } else {
                error.into()
            }
        })?;
        if self
            .previous_session
            .as_ref()
            .is_some_and(|expected| expected != &turn.session)
        {
            return Err(self.manifest.bad_session_message.to_string().into());
        }
        Ok(turn)
    }

    /// What the CLI said went wrong, after `exit` unless it is the usage limit, which needs no
    /// exit code to be understood.
    fn failure(&self, exit: &str, reason: &str) -> TurnFailure {
        let reason = shown_reason(reason);
        if !is_usage_limit(&reason) {
            return format!("{exit}: {reason}").into();
        }
        // Grok adds an offer to buy credits after ".: ".
        let limit = reason
            .split_once(".: ")
            .map_or_else(|| reason.clone(), |(limit, _)| format!("{limit}."));
        TurnFailure {
            message: format!("{} has no quota left: {limit}", self.manifest.label),
            usage_limit: true,
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn result_path(&self) -> PathBuf {
        self.dir.join(self.manifest.output_file)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn dir(&self) -> &Path {
        &self.dir
    }
}

impl Drop for PerTurnRun {
    fn drop(&mut self) {
        for name in [self.manifest.output_file, "stderr.txt", "launch.json"] {
            let _ = fs::remove_file(self.dir.join(name));
        }
        let _ = fs::remove_dir(&self.dir);
    }
}

pub fn expand_args(
    slots: &[ArgSlot],
    opening: &WorkerOpening<'_>,
    previous_session: Option<&str>,
) -> Vec<String> {
    let mut args = Vec::new();
    for slot in slots {
        match slot {
            ArgSlot::Lit(value) => args.push((*value).into()),
            ArgSlot::Cwd(flag) => {
                args.push((*flag).into());
                args.push(opening.cwd.into());
            }
            ArgSlot::Model(flag) => {
                if let Some(model) = opening.model {
                    args.push((*flag).into());
                    args.push(model.into());
                }
            }
            ArgSlot::Effort(flag) => {
                if let Some(effort) = opening.effort {
                    args.push((*flag).into());
                    args.push(effort.into());
                }
            }
            ArgSlot::Resume(flag) => {
                if let Some(session) = previous_session {
                    args.push((*flag).into());
                    args.push(session.into());
                }
            }
            ArgSlot::Prompt => args.push(opening.prompt.into()),
            ArgSlot::Extra => {
                args.extend(opening.memory_args.iter().cloned());
                args.extend(opening.extra_args.iter().cloned());
            }
        }
    }
    args
}

pub fn parse_output(
    manifest: &PerTurnManifest,
    reader: impl BufRead,
) -> Result<PerTurnResult, String> {
    match manifest.parse {
        OutputParse::CursorJsonl => parse_cursor_jsonl(reader),
        OutputParse::GrokJson => parse_grok_json(reader),
    }
}

fn parse_cursor_jsonl(reader: impl BufRead) -> Result<PerTurnResult, String> {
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
    Ok(PerTurnResult {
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

fn parse_grok_json(reader: impl BufRead) -> Result<PerTurnResult, String> {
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
    let start = trimmed.find('{').ok_or("Grok returned malformed JSON")?;
    let end = trimmed.rfind('}').ok_or("Grok returned malformed JSON")?;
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
    Ok(PerTurnResult {
        session,
        reply,
        usage,
    })
}

/// Why a turn failed, for the board and the planner.
#[derive(Debug)]
pub struct TurnFailure {
    pub message: String,
    /// The account has no quota left, so the same agent fails again until it resets.
    pub usage_limit: bool,
}

impl TurnFailure {
    pub fn outcome(&self) -> &'static str {
        if self.usage_limit {
            super::OUTCOME_USAGE_LIMIT
        } else {
            "failed"
        }
    }
}

impl From<String> for TurnFailure {
    fn from(message: String) -> Self {
        Self {
            message,
            usage_limit: false,
        }
    }
}

impl std::fmt::Display for TurnFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// Enough for the error after a warning per unsupported rule, which Grok writes first.
const OUTPUT_READ_LIMIT: u64 = 256 * 1024;
const REASON_LIMIT: usize = 300;

fn read_text(path: &Path) -> String {
    fs::File::open(path)
        .ok()
        .map(|file| {
            use std::io::Read;
            let mut bytes = Vec::new();
            let _ = file.take(OUTPUT_READ_LIMIT).read_to_end(&mut bytes);
            decode_stderr(&bytes)
        })
        .unwrap_or_default()
}

fn is_usage_limit(text: &str) -> bool {
    text.to_ascii_lowercase().contains("usage limit")
}

/// The error a CLI wrote as JSON where its reply goes, before it exited with a failure.
fn reported_error(output: &str) -> Option<String> {
    let output = output.trim_start_matches('\u{feff}').trim();
    let failed = |event: &Value| {
        event["type"] == "error" || event["is_error"] == true || !event["error"].is_null()
    };
    let event = serde_json::from_str::<Value>(output).ok().or_else(|| {
        output
            .lines()
            .rev()
            .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
            .find(|event| failed(event))
    })?;
    if !failed(&event) {
        return None;
    }
    for text in [
        &event["error"]["message"],
        &event["error"],
        &event["message"],
        &event["result"],
    ] {
        let text = text.as_str().unwrap_or_default().trim();
        if !text.is_empty() {
            return Some(text.to_string());
        }
    }
    None
}

/// The last error on stderr. Windows PowerShell wraps long lines, so what follows it belongs to it
/// until a blank line.
fn stderr_error(stderr: &str) -> Option<String> {
    let lines: Vec<&str> = stderr.lines().map(str::trim).collect();
    let at = lines.iter().rposition(|line| {
        line.get(..6)
            .is_some_and(|start| start.eq_ignore_ascii_case("error:"))
    })?;
    let text = lines[at..]
        .iter()
        .take_while(|line| !line.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(" ");
    let text = text[6..].trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// One short line without anything that looks like a key.
fn shown_reason(reason: &str) -> String {
    let words: Vec<&str> = reason
        .split_whitespace()
        .map(|word| if looks_secret(word) { "[hidden]" } else { word })
        .collect();
    super::head(&words.join(" "), REASON_LIMIT)
}

fn looks_secret(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    let named = ["sk-", "xai-", "token=", "key=", "eyj"]
        .iter()
        .any(|mark| lower.contains(mark));
    named
        || word
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .any(|part| part.len() >= 32)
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

#[cfg(windows)]
fn resolve_windows_launcher(
    program: &Path,
    manifest: &PerTurnManifest,
) -> Result<PathBuf, String> {
    let executable = match program.extension().and_then(|value| value.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat") => {
            let ps1 = program.with_extension("ps1");
            if !ps1.is_file() {
                return Err(format!(
                    "{} requires its PowerShell or native executable launcher on Windows",
                    manifest.label
                ));
            }
            ps1
        }
        _ => program.to_owned(),
    };
    if manifest.launcher_check == LauncherCheck::RejectGrokRedirect {
        reject_redirected_cursor_launcher(&executable)?;
    }
    Ok(executable)
}

/// Refuse a PATH shim that the Grok installer rewrote to launch `agent-host` (#85).
pub fn reject_redirected_cursor_launcher(program: &Path) -> Result<(), String> {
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

/// Reviewer and QA lose ai-memory recall. The role recorded for the session is the mapped name.
fn ai_memory_no_recall(opening: &WorkerOpening<'_>) -> bool {
    opening.memory_env.iter().any(|(key, value)| {
        key == "AI_MEMORY_SESSION_ROLE" && (value == "reviewer" || value == "qa")
    })
}

pub fn cursor_permission_config(
    read_only: bool,
    allow_mcp: bool,
    no_recall: bool,
) -> Result<Value, String> {
    let existing = std::env::var_os("CURSOR_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("XDG_CONFIG_HOME").map(|root| PathBuf::from(root).join("cursor"))
        })
        .or_else(|| {
            std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .map(|root| PathBuf::from(root).join(".cursor"))
        });
    let mut permissions = None;
    if let Some(path) = existing {
        match fs::read_to_string(path.join("cli-config.json")) {
            Ok(contents) => {
                let current: Value = serde_json::from_str(contents.trim_start_matches('\u{feff}'))
                    .map_err(|_| "Cursor permission configuration is malformed")?;
                permissions = current.get("permissions").cloned();
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(_) => return Err("cannot read existing Cursor permissions".into()),
        }
    }
    cursor_worker_permissions(permissions, read_only, allow_mcp, no_recall)
}

/// The user's own Cursor permissions with the worker's deny rules added.
fn cursor_worker_permissions(
    existing: Option<Value>,
    read_only: bool,
    allow_mcp: bool,
    no_recall: bool,
) -> Result<Value, String> {
    let mut permissions = existing
        .filter(|value| !value.is_null())
        .unwrap_or_else(|| json!({ "allow": [], "deny": [] }));
    let object = permissions
        .as_object_mut()
        .ok_or("invalid Cursor permissions")?;
    let deny = object
        .entry("deny")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or("invalid Cursor deny rules")?;
    let mut rules: Vec<&str> = if read_only {
        vec!["Write(**)", "Write(**/*)", "Shell(*)"]
    } else {
        // Writable workers still refuse the most damaging shell patterns; finer allow/deny
        // editors and named MCP servers remain a follow-up for #74.
        vec![
            "Shell(git push*)",
            "Shell(git push *)",
            "Shell(git push --force*)",
            "Shell(git reset --hard*)",
            "Shell(git clean*)",
        ]
    };
    if !allow_mcp {
        rules.push("Mcp(*:*)");
    }
    if no_recall {
        rules.push("Mcp(ai-memory:*)");
    }
    for rule in rules {
        let rule = json!(rule);
        if !deny.contains(&rule) {
            deny.push(rule);
        }
    }
    Ok(json!({
        "version": 1,
        "editor": { "vimMode": false },
        "permissions": permissions,
    }))
}

pub fn pty_id(manifest: &PerTurnManifest, job_id: &str, serial: u64) -> String {
    format!("orchestrator-{}{job_id}-{serial}", manifest.shell_prefix)
}

pub fn cursor_config_root() -> PathBuf {
    std::env::temp_dir().join(format!(
        "alethe-cursor-workers-{}-{}",
        std::process::id(),
        NEXT_RUN.fetch_add(1, Ordering::Relaxed),
    ))
}

#[cfg(windows)]
fn quote_powershell(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

#[cfg(not(windows))]
fn quote_sh(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtins_include_cursor_and_grok_with_send_not_steer() {
        let agents: Vec<_> = builtins().iter().map(|m| m.agent).collect();
        assert_eq!(agents, ["cursor", "grok"]);
        assert_eq!(builtin("cursor").map(|m| m.agent), Some("cursor"));
        assert_eq!(builtin("grok").map(|m| m.agent), Some("grok"));
        assert!(builtin("opencode").is_none());
        for manifest in builtins() {
            assert!(manifest.capabilities.send);
            assert!(manifest.capabilities.resume);
            assert!(!manifest.capabilities.steer);
            assert!(!manifest.capabilities.answer);
        }
    }

    #[test]
    fn expand_args_keeps_prompt_as_its_own_element() {
        let opening = WorkerOpening {
            cwd: r"C:\repo",
            prompt: "say hi; rm -rf /",
            resume_thread: Some("sess-1"),
            approval_policy: "never",
            sandbox: "read-only",
            web_search: false,
            model: Some("gpt"),
            effort: None,
            extra_args: &["--add-dir".into(), "../docs".into()],
            env: &[],
            allow_mcp: false,
            memory_args: &[],
            memory_env: &[],
        };
        let cursor = expand_args(CURSOR.args_read_only, &opening, opening.resume_thread);
        let sep = cursor.iter().position(|arg| arg == "--").unwrap();
        assert_eq!(cursor[sep + 1], "say hi; rm -rf /");
        assert!(cursor.windows(2).any(|pair| pair == ["--resume", "sess-1"]));
        assert!(cursor.windows(2).any(|pair| pair == ["--model", "gpt"]));
        assert_eq!(&cursor[sep - 2..sep], ["--add-dir", "../docs"]);

        let grok = expand_args(GROK.args_read_only, &opening, opening.resume_thread);
        assert_eq!(grok[0], "-p");
        assert_eq!(grok[1], "say hi; rm -rf /");
        assert!(grok.windows(2).any(|pair| pair == ["--permission-mode", "plan"]));
        assert!(grok.windows(2).any(|pair| pair == ["--cwd", r"C:\repo"]));
    }

    /// One of the warnings Grok writes first, wrapped as Windows PowerShell does.
    const GROK_WARNING: &str = "warning: Deny rule `PowerShell(*example*)` in settings.json isn't enforced: Grok has no \ntool named PowerShell. Fix or remove it.\n";
    /// What Grok says without quota, seen on 2026-12-24.
    const GROK_LIMIT: &str = "Weekly usage limit reached. It resets in 2 days.: Buy credits to keep going now, or upgrade your plan for more weekly usage.";

    fn failed_turn(manifest: &'static PerTurnManifest, output: &str, stderr: &str) -> TurnFailure {
        let dir = std::env::temp_dir().join(format!("onetho-173-{}", nanoid::nanoid!(8)));
        fs::create_dir_all(&dir).expect("dir");
        fs::write(dir.join(manifest.output_file), output).expect("output");
        fs::write(dir.join("stderr.txt"), stderr).expect("stderr");
        let run = PerTurnRun {
            manifest,
            serial: 1,
            dir,
            command: String::new(),
            previous_session: None,
            started: Default::default(),
        };
        run.read_result(Some(1)).expect_err("a failure")
    }

    #[test]
    fn a_grok_usage_limit_is_named_with_its_reset() {
        let json = json!({ "type": "error", "message": GROK_LIMIT }).to_string();
        let wrapped = GROK_LIMIT.replace("more weekly", "more \nweekly");
        let stderr = format!("{}Error: {wrapped}\n\n", GROK_WARNING.repeat(120));
        for (output, stderr) in [(json.as_str(), ""), ("", stderr.as_str())] {
            let failure = failed_turn(&GROK, output, stderr);
            assert_eq!(
                failure.message,
                "Grok has no quota left: Weekly usage limit reached. It resets in 2 days."
            );
            assert_eq!(failure.outcome(), "usage_limit");
        }
    }

    #[test]
    fn another_failure_shows_what_the_cli_said_and_a_login_keeps_its_help() {
        let stderr = format!("{GROK_WARNING}Error: model not found\n");
        let failure = failed_turn(&GROK, "", &stderr);
        assert_eq!(
            failure.message,
            "Grok CLI exited with code 1: model not found"
        );
        assert_eq!(failure.outcome(), "failed");

        let login = json!({ "type": "error", "message": "Not logged in" }).to_string();
        assert_eq!(failed_turn(&GROK, &login, "").message, GROK.auth_message);

        // Warnings alone say nothing about the failure.
        let unknown = failed_turn(&GROK, "", GROK_WARNING).message;
        assert!(unknown.contains("grok --version"), "{unknown}");

        let lines = "{\"type\":\"system\"}\n{\"type\":\"result\",\"is_error\":true,\"result\":\"no such model\"}\n";
        assert_eq!(
            failed_turn(&CURSOR, lines, "").message,
            "Cursor CLI exited with code 1: no such model"
        );
    }

    #[test]
    fn a_reason_is_short_and_hides_what_looks_like_a_key() {
        let key = "a1".repeat(20);
        let said = format!(
            "Error: request with xai-abc and {key} failed {}",
            "x ".repeat(400)
        );
        let message = failed_turn(&GROK, "", &said).message;
        assert!(
            message.contains("with [hidden] and [hidden] failed"),
            "{message}"
        );
        assert!(message.chars().count() < 400, "{message}");
    }

    #[test]
    fn grok_arguments_keep_exact_order_with_or_without_effort_and_resume() {
        let mut opening = WorkerOpening {
            cwd: ".",
            prompt: "task",
            resume_thread: None,
            approval_policy: "never",
            sandbox: "read-only",
            web_search: false,
            model: Some("grok-4.7"),
            effort: None,
            extra_args: &["--add-dir".into(), "docs".into()],
            env: &[],
            allow_mcp: false,
            memory_args: &[],
            memory_env: &[],
        };
        for (slots, permissions) in [
            (
                GROK.args_read_only,
                vec!["--permission-mode", "plan", "--disallowed-tools", "Write,StrReplace,Shell"],
            ),
            (
                GROK.args_writable,
                vec![
                    "--permission-mode",
                    "bypassPermissions",
                    "--deny",
                    "Shell(git push*)",
                    "--deny",
                    "Shell(git reset --hard*)",
                ],
            ),
        ] {
            for effort in [None, Some("high")] {
                opening.effort = effort;
                for session in [None, Some("sess-1")] {
                    let mut expected = vec!["-p", "task", "--output-format", "json"];
                    expected.extend(permissions.iter().copied());
                    expected.extend(["--cwd", ".", "--model", "grok-4.7"]);
                    if let Some(effort) = effort {
                        expected.extend(["--reasoning-effort", effort]);
                    }
                    if let Some(session) = session {
                        expected.extend(["--resume", session]);
                    }
                    expected.extend(["--add-dir", "docs"]);
                    assert_eq!(expand_args(slots, &opening, session), expected);
                }
            }
        }
        for slots in [CURSOR.args_read_only, CURSOR.args_writable] {
            opening.effort = None;
            let without = expand_args(slots, &opening, Some("sess-1"));
            opening.effort = Some("high");
            assert_eq!(expand_args(slots, &opening, Some("sess-1")), without);
        }
    }

    #[test]
    fn a_refused_grok_effort_names_the_levels_and_is_not_a_usage_limit() {
        let reason = "--effort/--reasoning-effort: unknown effort level 'max'; use one of: low, medium, high, xhigh";
        let json = json!({ "type": "error", "message": reason }).to_string();
        let stderr = format!("{}Error: {reason}\n", GROK_WARNING.repeat(120));
        for (output, stderr) in [(json.as_str(), stderr.as_str()), ("", stderr.as_str())] {
            let failure = failed_turn(&GROK, output, stderr);
            assert_eq!(
                failure.message,
                format!("Grok CLI exited with code 1: {reason}")
            );
            assert_eq!(failure.outcome(), "failed");
        }
    }

    #[test]
    fn cursor_jsonl_and_grok_json_parsers_match_prior_behavior() {
        let records = concat!(
            "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"cursor-session\"}\n",
            "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"progress\"}]}}\n",
            "{\"type\":\"future_event\"}\n",
            "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"final\"}]}}\n",
            "{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"progress final\",\"usage\":{\"inputTokens\":4}}\n",
        );
        let cursor = parse_output(&CURSOR, records.as_bytes()).unwrap();
        assert_eq!(cursor.session, "cursor-session");
        assert_eq!(cursor.reply, "final");
        assert_eq!(cursor.usage.unwrap()["inputTokens"], 4);

        let grok_body = concat!(
            "warning: ignore me\n",
            "{\"type\":\"result\",\"sessionId\":\"grok-session\",\"text\":\"final\",\"usage\":{\"inputTokens\":4,\"outputTokens\":2}}\n",
        );
        let grok = parse_output(&GROK, grok_body.as_bytes()).unwrap();
        assert_eq!(grok.session, "grok-session");
        assert_eq!(grok.reply, "final");
        assert_eq!(grok.usage.unwrap()["inputTokens"], 4);
        assert!(parse_output(&GROK, "{\"type\":\"error\",\"error\":\"please run `grok login`\"}".as_bytes())
            .unwrap_err()
            .contains("authentication"));
    }

    #[test]
    fn cursor_permission_config_denies_mcp_unless_allowed() {
        let denied = cursor_worker_permissions(None, true, false, false).unwrap();
        let deny = denied["permissions"]["deny"].as_array().unwrap();
        assert!(deny.iter().any(|rule| rule == "Mcp(*:*)"), "{deny:?}");
        assert!(deny.iter().any(|rule| rule == "Shell(*)"), "{deny:?}");

        let allowed = cursor_worker_permissions(None, true, true, false).unwrap();
        let deny = allowed["permissions"]["deny"].as_array().unwrap();
        assert!(!deny.iter().any(|rule| rule == "Mcp(*:*)"), "{deny:?}");
        assert!(deny.iter().any(|rule| rule == "Write(**)"), "{deny:?}");

        let writable = cursor_worker_permissions(None, false, false, false).unwrap();
        let deny = writable["permissions"]["deny"].as_array().unwrap();
        assert!(deny.iter().any(|rule| rule == "Mcp(*:*)"), "{deny:?}");
        assert!(
            deny.iter()
                .any(|rule| rule.as_str() == Some("Shell(git push*)")),
            "{deny:?}"
        );
        assert!(
            !deny.iter().any(|rule| rule == "Mcp(ai-memory:*)"),
            "{deny:?}"
        );
    }

    #[test]
    fn cursor_permission_config_denies_ai_memory_for_reviewer_and_qa_and_keeps_existing_rules() {
        let own = json!({ "allow": ["Shell(ls)"], "deny": ["Read(.env)", "Shell(*)"] });

        let cut = cursor_worker_permissions(Some(own.clone()), true, true, true).unwrap();
        assert_eq!(
            cut["permissions"],
            json!({
                "allow": ["Shell(ls)"],
                "deny": ["Read(.env)", "Shell(*)", "Write(**)", "Write(**/*)", "Mcp(ai-memory:*)"]
            })
        );

        let allowed = cursor_worker_permissions(Some(own), true, true, false).unwrap();
        assert_eq!(
            allowed["permissions"]["deny"],
            json!(["Read(.env)", "Shell(*)", "Write(**)", "Write(**/*)"])
        );

        let already = json!({ "deny": ["Mcp(ai-memory:*)"] });
        let once = cursor_worker_permissions(Some(already), true, true, true).unwrap();
        assert_eq!(
            once["permissions"]["deny"],
            json!(["Mcp(ai-memory:*)", "Write(**)", "Write(**/*)", "Shell(*)"])
        );
    }

    #[test]
    fn a_per_turn_launch_sets_ai_memory_before_the_role_environment() {
        let memory_env = [
            ("AI_MEMORY_SESSION_ROLE".into(), "reviewer".into()),
            ("SHARED".into(), "memory".into()),
        ];
        let role_env = [("SHARED".into(), "role".into())];
        let memory_args = ["--deny".into(), "MCPTool(ai-memory__*)".into()];
        let opening = WorkerOpening {
            cwd: ".",
            prompt: "p",
            resume_thread: None,
            approval_policy: "never",
            sandbox: "read-only",
            web_search: false,
            model: None,
            effort: None,
            extra_args: &[],
            env: &role_env,
            allow_mcp: false,
            memory_args: &memory_args,
            memory_env: &memory_env,
        };
        let run = PerTurnRun::prepare(&GROK, Path::new("fake-grok.exe"), &opening, None).unwrap();
        #[cfg(windows)]
        {
            let launch: Value =
                serde_json::from_str(&fs::read_to_string(run.dir().join("launch.json")).unwrap())
                    .unwrap();
            assert_eq!(launch["env"]["AI_MEMORY_SESSION_ROLE"], "reviewer");
            assert_eq!(launch["env"]["SHARED"], "role");
            let arguments = launch["arguments"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>();
            assert!(
                arguments
                    .windows(2)
                    .any(|pair| pair == ["--deny", "MCPTool(ai-memory__*)"]),
                "{arguments:?}"
            );
        }
        #[cfg(not(windows))]
        {
            let memory_at = run.command.find("'SHARED=memory'").expect("memory env");
            let role_at = run.command.find("'SHARED=role'").expect("role env");
            assert!(memory_at < role_at, "{}", run.command);
            assert!(
                run.command.contains("'--deny' 'MCPTool(ai-memory__*)'"),
                "{}",
                run.command
            );
        }
    }

    /// Runs a prepared turn in a real shell, as the app does, from a parent that carries ai-memory
    /// settings of its own.
    fn run_turn(run: &PerTurnRun) -> (std::process::ExitStatus, String) {
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        const WAIT: Duration = Duration::from_secs(60);

        #[cfg(windows)]
        let mut command = {
            use std::os::windows::process::CommandExt;
            // A fresh windowless console uses the OEM code page, which is where UTF-8 replies break.
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let mut command = Command::new("powershell.exe");
            command
                .args(["-NoProfile", "-NonInteractive", "-Command", &run.command])
                .creation_flags(CREATE_NO_WINDOW);
            command
        };
        #[cfg(not(windows))]
        let mut command = {
            let mut command = Command::new("sh");
            command.args(["-c", &run.command]);
            command
        };
        let mut child = command
            .env("AI_MEMORY_HOOK_INJECT", "inherited")
            .env("AI_MEMORY_SESSION_ROLE", "inherited")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("start the shell");

        let started = Instant::now();
        let status = loop {
            if let Some(status) = child.try_wait().expect("wait for the shell") {
                break status;
            }
            if started.elapsed() > WAIT {
                let _ = child.kill();
                let _ = child.wait();
                panic!("the shell did not finish within {}s", WAIT.as_secs());
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        let mut stderr = String::new();
        if let Some(mut pipe) = child.stderr.take() {
            let _ = std::io::Read::read_to_string(&mut pipe, &mut stderr);
        }
        (status, stderr)
    }

    /// A worker CLI that answers with the environment and the arguments it received.
    fn echo_cli(dir: &Path) -> PathBuf {
        #[cfg(windows)]
        {
            let script = dir.join("echo-cli.ps1");
            fs::write(
                &script,
                "$text = @($env:AI_MEMORY_HOOK_INJECT, $env:AI_MEMORY_AUTO_HANDOFF, \
                $env:AI_MEMORY_SESSION_ROLE, $env:AI_MEMORY_SESSION_LABEL, $env:SHARED, $env:ONETHO_WORKER, \
                 ($args -join ' ')) -join '|'\r\n\
                 @{ type = 'result'; subtype = 'success'; sessionId = 'echo'; session_id = 'echo'; \
                 text = $text; result = $text } | ConvertTo-Json -Compress\r\n\
                 exit 0\r\n",
            )
            .expect("write the fake CLI");
            script
        }
        #[cfg(not(windows))]
        {
            let script = dir.join("echo-cli");
            let body = r#"#!/bin/sh
text="$AI_MEMORY_HOOK_INJECT|$AI_MEMORY_AUTO_HANDOFF|$AI_MEMORY_SESSION_ROLE|$AI_MEMORY_SESSION_LABEL|$SHARED|$ONETHO_WORKER|$*"
printf '{"type":"result","subtype":"success","sessionId":"echo","session_id":"echo","text":"%s","result":"%s"}\n' "$text" "$text"
"#;
            // Written by another process: a script this one still held open for writing, through a
            // child forked by a parallel test, could not be executed.
            let status = std::process::Command::new("sh")
                .args(["-c", r#"printf '%s' "$1" > "$0" && chmod 755 "$0""#])
                .arg(&script)
                .arg(body)
                .status()
                .expect("write the fake CLI");
            assert!(status.success());
            script
        }
    }

    #[test]
    fn the_worker_process_receives_the_ai_memory_settings_on_the_first_turn_and_the_next() {
        let dir = std::env::temp_dir().join(format!(
            "alethe-echo-{}-{}",
            std::process::id(),
            NEXT_RUN.fetch_add(1, Ordering::Relaxed),
        ));
        fs::create_dir_all(&dir).expect("script directory");
        let cli = echo_cli(&dir);
        let cwd = dir.to_string_lossy();
        let memory_env = [
            ("AI_MEMORY_HOOK_INJECT".into(), "none".into()),
            ("AI_MEMORY_AUTO_HANDOFF".into(), "off".into()),
            ("AI_MEMORY_SESSION_ROLE".into(), "reviewer".into()),
            ("AI_MEMORY_SESSION_LABEL".into(), "job-01".into()),
            ("SHARED".into(), "memory".into()),
        ];
        let role_env = [("SHARED".into(), "role".into())];
        let grok_args = ["--deny".into(), "MCPTool(ai-memory__*)".into()];

        for manifest in [&GROK, &CURSOR] {
            for resume_thread in [None, Some("echo")] {
                let opening = WorkerOpening {
                    cwd: cwd.as_ref(),
                    prompt: "say hi",
                    resume_thread,
                    approval_policy: "never",
                    sandbox: "read-only",
                    web_search: false,
                    model: None,
                    effort: None,
                    extra_args: &[],
                    env: &role_env,
                    allow_mcp: false,
                    memory_args: if manifest.agent == "grok" {
                        &grok_args
                    } else {
                        &[]
                    },
                    memory_env: &memory_env,
                };
                let run = PerTurnRun::prepare(manifest, &cli, &opening, Some(&dir.join("config")))
                    .expect("prepare the turn");
                let (status, stderr) = run_turn(&run);
                let reply = run
                    .read_result(status.code())
                    .unwrap_or_else(|error| panic!("{}: {error}; {stderr}", manifest.agent))
                    .reply;
                assert!(
                    reply.starts_with("none|off|reviewer|job-01|role|1|"),
                    "{}: {reply}",
                    manifest.agent
                );
                if manifest.agent == "grok" {
                    assert!(reply.contains("--deny MCPTool(ai-memory__*)"), "{reply}");
                }
                assert_eq!(
                    reply.contains("--resume echo"),
                    resume_thread.is_some(),
                    "{reply}"
                );
            }
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_powershell_keeps_utf8_accents_in_the_grok_reply() {
        let script_dir = std::env::temp_dir().join(format!(
            "alethe-grok-utf8-{}-{}",
            std::process::id(),
            NEXT_RUN.fetch_add(1, Ordering::Relaxed),
        ));
        fs::create_dir_all(&script_dir).expect("script directory");
        let script = script_dir.join("emit-grok-json.ps1");
        let payload = "{\"type\":\"result\",\"sessionId\":\"grok-utf8\",\"text\":\"Saída ação\"}";
        let byte_list = payload
            .as_bytes()
            .iter()
            .map(u8::to_string)
            .collect::<Vec<_>>()
            .join(",");
        // The child writes the raw UTF-8 bytes so the parent PowerShell has to decode the pipe.
        let script_body = format!(
            "$bytes = [byte[]]({byte_list})\r\n\
             $b64 = [Convert]::ToBase64String($bytes)\r\n\
             $inner = '$out = [Console]::OpenStandardOutput(); $bytes = [Convert]::FromBase64String(''' + $b64 + '''); $out.Write($bytes, 0, $bytes.Length); $out.Flush()'\r\n\
             & powershell.exe -NoProfile -NonInteractive -Command $inner\r\n\
             exit $LASTEXITCODE\r\n"
        );
        fs::write(&script, script_body).expect("write fake Grok CLI");

        let cwd = script_dir.to_string_lossy();
        let opening = WorkerOpening {
            cwd: cwd.as_ref(),
            prompt: "say hi",
            resume_thread: None,
            approval_policy: "never",
            sandbox: "read-only",
            web_search: false,
            model: None,
            effort: None,
            extra_args: &[],
            env: &[],
            allow_mcp: false,
            memory_args: &[],
            memory_env: &[],
        };
        let run = PerTurnRun::prepare(&GROK, &script, &opening, None).expect("prepare grok turn");

        let (status, stderr) = run_turn(&run);
        assert!(
            status.success(),
            "powershell.exe exited with {status}: {stderr}"
        );

        let turn = run
            .read_result(status.code())
            .unwrap_or_else(|error| panic!("read_result failed: {error}; stderr: {stderr}"));
        assert_eq!(turn.reply, "Saída ação");
        assert_eq!(turn.session, "grok-utf8");

        let _ = fs::remove_dir_all(&script_dir);
    }
}
