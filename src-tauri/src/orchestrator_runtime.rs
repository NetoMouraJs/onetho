use std::process::{ChildStdin, Command};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

#[cfg(test)]
use super::STATUS_DONE;
use super::{
    claude_worker_args, disable_plugins, guard, send_rpc, stage_rpc, stage_turn_start,
    thread_resume_params, thread_start_params, with_question_tool, Core, Inner, Job,
    STATUS_RUNNING,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum WorkerRuntime {
    Codex,
    Claude,
    Cursor,
    Grok,
    #[cfg(test)]
    Fixture,
}

/// What a job (or its runtime) can do from the board / MCP tools (#26).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct JobCapabilities {
    pub send: bool,
    pub resume: bool,
    pub steer: bool,
    pub answer: bool,
    pub read_only: bool,
    pub ask_for_approval: bool,
    pub isolate: bool,
}

impl JobCapabilities {
    pub const NONE: Self = Self {
        send: false,
        resume: false,
        steer: false,
        answer: false,
        read_only: false,
        ask_for_approval: false,
        isolate: false,
    };

    pub fn to_json(self) -> Value {
        json!({
            "send": self.send,
            "resume": self.resume,
            "steer": self.steer,
            "answer": self.answer,
            "readOnly": self.read_only,
            "askForApproval": self.ask_for_approval,
            "isolate": self.isolate,
        })
    }
}

/// Uniform capability refusal for MCP tools (#26).
pub fn unsupported_capability(operation: &str, agent: &str, status: Option<&str>) -> String {
    match status {
        Some(status) => format!("{operation} is not supported for {agent} jobs in state {status}"),
        None => format!("{operation} is not supported for {agent} jobs"),
    }
}

pub(super) struct WorkerOpening<'a> {
    pub cwd: &'a str,
    pub prompt: &'a str,
    pub resume_thread: Option<&'a str>,
    pub approval_policy: &'a str,
    pub sandbox: &'a str,
    pub web_search: bool,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    /// The role's extra arguments, added after the ones the runtime sets (#72).
    pub extra_args: &'a [String],
    /// The role's environment variables, set on the worker process only.
    pub env: &'a [(String, String)],
    /// Whether the worker may use MCP tools (#74). Cursor and writable Claude can enable it.
    pub allow_mcp: bool,
    /// Arguments ai-memory adds for this start. Applied before the role's own (#157).
    pub memory_args: &'a [String],
    /// Environment ai-memory adds for this start. The role's variables are set after these (#157).
    pub memory_env: &'a [(String, String)],
}

type WorkerRequest = (Arc<Mutex<ChildStdin>>, Value);

pub(super) enum WorkerSteer {
    /// The process is still starting; the correction follows its first turn.
    Queued(usize),
    Interrupt(WorkerRequest),
    /// Added to a correction whose interrupt was already sent.
    Joined,
    Direct(WorkerRequest, String),
}

impl WorkerRuntime {
    pub fn for_agent(agent: &str) -> Result<Self, String> {
        match agent {
            "codex" => Ok(Self::Codex),
            "claude" => Ok(Self::Claude),
            "cursor" => Ok(Self::Cursor),
            "grok" => Ok(Self::Grok),
            #[cfg(test)]
            "fixture" => Ok(Self::Fixture),
            _ => Err(format!("unsupported worker runtime: {agent}")),
        }
    }

    /// Cursor and Grok Build workers are one process per turn (no mid-run steer / approvals).
    /// Read-only is the default; writable is an explicit role toggle (#85).
    pub fn is_one_process_shell_worker(self) -> bool {
        matches!(self, Self::Cursor | Self::Grok)
    }

    /// Per-turn manifest capabilities when this runtime is Cursor/Grok (#73).
    pub fn per_turn_capabilities(self) -> Option<super::per_turn::PerTurnCapabilities> {
        match self {
            Self::Cursor => Some(super::per_turn::CURSOR.capabilities),
            Self::Grok => Some(super::per_turn::GROK.capabilities),
            _ => None,
        }
    }

    /// Runtime-level capabilities, before job state narrows send/resume/steer/answer (#26).
    pub fn capabilities(self) -> JobCapabilities {
        if let Some(per_turn) = self.per_turn_capabilities() {
            return JobCapabilities {
                send: per_turn.send,
                resume: per_turn.resume,
                steer: per_turn.steer,
                answer: per_turn.answer,
                read_only: true,
                ask_for_approval: false,
                isolate: true,
            };
        }
        match self {
            Self::Codex => JobCapabilities {
                send: true,
                resume: true,
                steer: true,
                answer: true,
                read_only: true,
                ask_for_approval: true,
                isolate: true,
            },
            Self::Claude => JobCapabilities {
                send: true,
                resume: true,
                steer: true,
                answer: false,
                read_only: true,
                ask_for_approval: false,
                isolate: true,
            },
            #[cfg(test)]
            Self::Fixture => JobCapabilities {
                send: true,
                resume: true,
                steer: false,
                answer: false,
                read_only: true,
                ask_for_approval: false,
                isolate: true,
            },
            Self::Cursor | Self::Grok => JobCapabilities::NONE,
        }
    }

    /// Kept for call sites that still use the older name.
    #[allow(dead_code)]
    pub fn is_read_only_shell_worker(self) -> bool {
        self.is_one_process_shell_worker()
    }

    #[allow(dead_code)]
    pub fn accepts_approvals(self) -> bool {
        self.capabilities().ask_for_approval
    }

    /// Flags the runtime sets itself. A role that passed one could change the output format, the
    /// session or the access the worker runs with, so roles cannot (#72).
    pub fn owned_flags(self) -> &'static [&'static str] {
        match self {
            Self::Codex => &["--stdio", "--listen"],
            Self::Claude => &[
                "-p",
                "--print",
                "--input-format",
                "--output-format",
                "--verbose",
                "--permission-mode",
                "--dangerously-skip-permissions",
                "-r",
                "--resume",
                "-c",
                "--continue",
                "--session-id",
                "--model",
                "--effort",
            ],
            Self::Cursor => &[
                "-p",
                "--print",
                "--output-format",
                "--mode",
                "--trust",
                "--workspace",
                "--resume",
                "--continue",
                "--model",
                "-f",
                "--force",
                "--yolo",
                "--sandbox",
                "--approve-mcps",
            ],
            Self::Grok => &[
                "-p",
                "--single",
                "--output-format",
                "--prompt-file",
                "--prompt-json",
                "-r",
                "--resume",
                "-c",
                "--continue",
                "-s",
                "--session-id",
                "-m",
                "--model",
                "--permission-mode",
                "--always-approve",
                "--yolo",
                "--cwd",
                "--sandbox",
                "--disallowed-tools",
                "--deny",
                "--allow",
                "--tools",
                "--max-turns",
                "--reasoning-effort",
                "--effort",
            ],
            #[cfg(test)]
            Self::Fixture => &[],
        }
    }

    pub fn configure_command(self, command: &mut Command, opening: &WorkerOpening<'_>) {
        match self {
            Self::Codex | Self::Cursor | Self::Grok => {}
            #[cfg(test)]
            Self::Fixture => {}
            Self::Claude => {
                command.args(claude_worker_args(
                    opening.sandbox,
                    opening.resume_thread,
                    opening.model,
                    opening.effort,
                ));
            }
        }
    }

    /// Codex gets the prompt later, once its thread is open; the others get it here.
    pub fn open(
        self,
        core: &Core,
        stdin: &Arc<Mutex<ChildStdin>>,
        opening: &WorkerOpening<'_>,
    ) -> Result<(), String> {
        match self {
            #[cfg(test)]
            Self::Fixture => Ok(()),
            Self::Cursor | Self::Grok => Ok(()),
            Self::Claude => send_rpc(stdin, &claude_turn(opening.prompt)),
            Self::Codex => {
                send_rpc(
                    stdin,
                    &json!({
                        "id": 1,
                        "method": "initialize",
                        "params": {
                            "clientInfo": { "name": "alethe-orchestrator", "title": crate::brand::NAME, "version": "1" },
                            "capabilities": { "experimentalApi": true }
                        },
                    }),
                )?;
                send_rpc(stdin, &json!({ "method": "initialized" }))?;
                let (method, mut params) = match opening.resume_thread {
                    Some(thread_id) => (
                        "thread/resume",
                        thread_resume_params(
                            thread_id,
                            opening.cwd,
                            opening.approval_policy,
                            opening.sandbox,
                            opening.web_search,
                            opening.model,
                            opening.effort,
                        ),
                    ),
                    None => (
                        "thread/start",
                        with_question_tool(thread_start_params(
                            opening.cwd,
                            opening.approval_policy,
                            opening.sandbox,
                            opening.web_search,
                            opening.model,
                            opening.effort,
                        )),
                    ),
                };
                let plugins = guard(&core.inner).worker_disabled_plugins.clone();
                disable_plugins(&mut params, &plugins);
                send_rpc(
                    stdin,
                    &json!({ "id": 2, "method": method, "params": params }),
                )
            }
        }
    }

    pub fn on_message(
        self,
        core: &Core,
        job_id: &str,
        stdin: &Arc<Mutex<ChildStdin>>,
        prompt: &str,
        message: &Value,
    ) {
        match self {
            Self::Codex => core.on_codex_message(job_id, stdin, prompt, message),
            Self::Claude => core.on_claude_message(job_id, message),
            Self::Cursor | Self::Grok => {}
            #[cfg(test)]
            Self::Fixture => {
                if let Some(result) = message.get("fixtureResult").and_then(Value::as_str) {
                    core.finish(
                        job_id,
                        STATUS_DONE,
                        Some("completed".into()),
                        result.into(),
                        true,
                    );
                }
            }
        }
    }

    pub fn stage_turn(
        self,
        inner: &mut Inner,
        job_id: &str,
        thread_id: &str,
        message: String,
    ) -> Result<WorkerRequest, String> {
        match self {
            #[cfg(test)]
            Self::Fixture => Err("fixture workers do not accept follow-ups".into()),
            Self::Cursor => Err("Cursor follow-ups run in a new shell".into()),
            Self::Grok => Err("Grok follow-ups run in a new shell".into()),
            Self::Codex => stage_turn_start(inner, job_id, thread_id, &message),
            Self::Claude => {
                let live = inner.jobs.get_mut(job_id).and_then(|job| {
                    let stdin = job.stdin.clone()?;
                    job.turn_to_write = true;
                    Some(stdin)
                });
                let stdin = live.ok_or_else(|| format!("job {job_id} has no live worker"))?;
                Ok((stdin, claude_turn(&message)))
            }
        }
    }

    pub fn stage_interrupt(
        self,
        inner: &mut Inner,
        job_id: &str,
        cancel: bool,
    ) -> Option<WorkerRequest> {
        let job = inner.jobs.get_mut(job_id)?;
        match self {
            Self::Codex => {
                let thread_id = job.thread_id.clone()?;
                let turn_id = job.active_turn_id.clone()?;
                stage_rpc(
                    inner,
                    job_id,
                    "turn/interrupt",
                    json!({
                        "threadId": thread_id,
                        "turnId": turn_id,
                    }),
                )
                .ok()
            }
            Self::Claude if cancel => {
                job.awaiting_steer = false;
                claude_interrupt(job, true)
            }
            Self::Claude | Self::Cursor | Self::Grok => None,
            #[cfg(test)]
            Self::Fixture => None,
        }
    }

    pub fn stage_steer(
        self,
        inner: &mut Inner,
        job_id: &str,
        message: String,
    ) -> Result<WorkerSteer, String> {
        let job = inner
            .jobs
            .get_mut(job_id)
            .ok_or_else(|| format!("unknown job {job_id}"))?;
        if matches!(self, Self::Cursor | Self::Grok) {
            return Err(unsupported_capability("steer", job.agent.as_str(), None));
        }
        let thread_id = job
            .thread_id
            .clone()
            .ok_or_else(|| format!("job {job_id} has no thread yet"))?;
        match self {
            Self::Codex => {
                let turn_id = job
                    .active_turn_id
                    .clone()
                    .ok_or_else(|| format!("job {job_id} has no running turn to steer"))?;
                let request = stage_rpc(
                    inner,
                    job_id,
                    "turn/steer",
                    json!({
                        "threadId": thread_id,
                        "input": [{ "type": "text", "text": message }],
                        "expectedTurnId": turn_id
                    }),
                )?;
                Ok(WorkerSteer::Direct(request, turn_id))
            }
            Self::Claude => {
                // An interrupt lets the correction run next. Another one before that goes in the same
                // turn: a second interrupt could stop the corrected turn.
                if job.awaiting_steer {
                    job.add_correction(message);
                    Ok(WorkerSteer::Joined)
                } else if job.status == STATUS_RUNNING && job.stdin.is_some() {
                    job.add_correction(message);
                    job.awaiting_steer = true;
                    let request = claude_interrupt(job, false)
                        .ok_or_else(|| format!("job {job_id} has no live worker"))?;
                    Ok(WorkerSteer::Interrupt(request))
                } else {
                    job.add_correction(message);
                    Ok(WorkerSteer::Queued(job.inbox.len()))
                }
            }
            #[cfg(test)]
            Self::Fixture => Err(unsupported_capability("steer", "fixture", None)),
            Self::Cursor | Self::Grok => unreachable!("checked above"),
        }
    }
}

fn claude_interrupt(job: &mut Job, cancel: bool) -> Option<WorkerRequest> {
    job.next_request_id += 1;
    let request_id = format!("{}-interrupt-{}", job.id, job.next_request_id);
    let mut request = json!({ "subtype": "interrupt" });
    if cancel {
        request["cancel_queued"] = json!(true);
    }
    Some((
        job.stdin.clone()?,
        json!({
            "type": "control_request",
            "request_id": request_id,
            "request": request
        }),
    ))
}

fn claude_turn(message: &str) -> Value {
    json!({
        "type": "user",
        "message": { "role": "user", "content": [{ "type": "text", "text": message }] }
    })
}
