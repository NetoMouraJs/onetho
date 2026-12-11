use std::process::{ChildStdin, Command};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

#[cfg(test)]
use super::STATUS_DONE;
use super::{
    claude_worker_args, disable_plugins, guard, send_rpc, stage_rpc, stage_turn_start,
    thread_resume_params, thread_start_params, Core, Inner, Job, STATUS_RUNNING,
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
    /// Whether the worker may use MCP tools (#74). Cursor/Claude enforce; others reject enable.
    pub allow_mcp: bool,
}

type WorkerRequest = (Arc<Mutex<ChildStdin>>, Value);

pub(super) enum WorkerSteer {
    Queued(usize),
    Interrupt(WorkerRequest),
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

    /// Capabilities for board / MCP gating (#26). Per-turn manifests advertise send/resume only (#73).
    #[allow(dead_code)] // Wired for #26; not yet published on job snapshots.
    pub fn per_turn_capabilities(self) -> Option<super::per_turn::PerTurnCapabilities> {
        match self {
            Self::Cursor => Some(super::per_turn::CURSOR.capabilities),
            Self::Grok => Some(super::per_turn::GROK.capabilities),
            _ => None,
        }
    }

    /// Kept for call sites that still use the older name.
    pub fn is_read_only_shell_worker(self) -> bool {
        self.is_one_process_shell_worker()
    }

    pub fn accepts_approvals(self) -> bool {
        self == Self::Codex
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
                    opening.resume_thread,
                    opening.model,
                    opening.effort,
                ));
            }
        }
    }

    pub fn open(self, core: &Core, stdin: &Arc<Mutex<ChildStdin>>, opening: &WorkerOpening<'_>) {
        match self {
            #[cfg(test)]
            Self::Fixture => {}
            Self::Cursor | Self::Grok => {}
            Self::Claude => {
                let _ = send_rpc(stdin, &claude_turn(opening.prompt));
            }
            Self::Codex => {
                let _ = send_rpc(
                    stdin,
                    &json!({
                        "id": 1,
                        "method": "initialize",
                        "params": {
                            "clientInfo": { "name": "alethe-orchestrator", "title": "Alethe", "version": "1" },
                            "capabilities": { "experimentalApi": true }
                        },
                    }),
                );
                let _ = send_rpc(stdin, &json!({ "method": "initialized" }));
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
                        thread_start_params(
                            opening.cwd,
                            opening.approval_policy,
                            opening.sandbox,
                            opening.web_search,
                            opening.model,
                            opening.effort,
                        ),
                    ),
                };
                let plugins = guard(&core.inner).worker_disabled_plugins.clone();
                disable_plugins(&mut params, &plugins);
                let _ = send_rpc(
                    stdin,
                    &json!({ "id": 2, "method": method, "params": params }),
                );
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
                let stdin = inner
                    .jobs
                    .get(job_id)
                    .and_then(|job| job.stdin.clone())
                    .ok_or_else(|| format!("job {job_id} has no live worker"))?;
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
        if self == Self::Cursor {
            return Err(
                "Cursor workers cannot be steered mid-turn. Use oc_send to queue a follow-up."
                    .into(),
            );
        }
        if self == Self::Grok {
            return Err(
                "Grok workers cannot be steered mid-turn. Use oc_send to queue a follow-up."
                    .into(),
            );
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
                // An interrupt lets the correction at the front of the inbox run next.
                if job.status == STATUS_RUNNING && job.stdin.is_some() {
                    job.inbox.push_front(message);
                    job.awaiting_steer = true;
                    let request = claude_interrupt(job, false)
                        .ok_or_else(|| format!("job {job_id} has no live worker"))?;
                    Ok(WorkerSteer::Interrupt(request))
                } else {
                    job.inbox.push_back(message);
                    Ok(WorkerSteer::Queued(job.inbox.len()))
                }
            }
            #[cfg(test)]
            Self::Fixture => Err("fixture workers cannot be steered".into()),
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
