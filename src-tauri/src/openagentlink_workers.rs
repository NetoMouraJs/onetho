//! OpenAgentLink room transport for orchestrator workers (`oc_send`).
//!
//! Enabled by the `workers` key in `openagentlink.json`. Independent of the main
//! Hub topology (including `off`). Disabled by default.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::Value;

use crate::openagentlink::{Config, Topology};
use crate::openagentlink_rooms::{
    ConnectorRole, JoinRuntime, MessageContent, RoomsClient, RoomsError,
};
use crate::orchestrator_core::{Published, RoomItem, WorkerRooms};

const CONFIG_FILE: &str = "openagentlink.json";
const MAX_PUBLISH_CHARS: usize = 100_000;
const DEFAULT_COOLDOWN: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkersKey {
    #[serde(default)]
    enabled: bool,
    state_root: PathBuf,
}

/// Clock seam so cooldown tests avoid sleeping.
pub(crate) trait Clock: Send + Sync {
    fn now(&self) -> Instant;
}

struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
}

struct WorkerRoomsBridge {
    master: Mutex<RoomsClient>,
    slave: Mutex<RoomsClient>,
    cooldown_until: Mutex<Option<Instant>>,
    cooldown: Duration,
    clock: Arc<dyn Clock>,
}

impl WorkerRoomsBridge {
    /// Each client starts its connector on first use.
    fn new(
        master: RoomsClient,
        slave: RoomsClient,
        cooldown: Duration,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Self {
            master: Mutex::new(master),
            slave: Mutex::new(slave),
            cooldown_until: Mutex::new(None),
            cooldown,
            clock,
        }
    }

    fn in_cooldown(&self) -> bool {
        let guard = self
            .cooldown_until
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.is_some_and(|until| self.clock.now() < until)
    }

    fn trip_cooldown(&self) {
        let mut guard = self
            .cooldown_until
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(self.clock.now() + self.cooldown);
    }

    fn master(&self) -> MutexGuard<'_, RoomsClient> {
        self.master.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn slave(&self) -> MutexGuard<'_, RoomsClient> {
        self.slave.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Creates the job's room and joins it on both sides. Each lock is held for one call only.
    fn open_room(&self, job_id: &str, agent: &str, request_id: &str) -> Result<String, RoomsError> {
        let runtime = join_runtime(agent);
        let room = {
            let mut master = self.master();
            let room = master.create_room(&format!("{request_id}-room"), job_id)?;
            master.join_room(&room, runtime, &format!("{job_id}-master"))?;
            room
        };
        self.slave()
            .join_room(&room, runtime, &format!("{job_id}-slave"))?;
        Ok(room)
    }

    fn send(&self, room: &str, request_id: &str, text: &str) -> Result<Published, RoomsError> {
        let content = MessageContent::Notice { text: text.into() };
        let message_id = self
            .master()
            .send(room, request_id, ConnectorRole::Slave, content)?;
        Ok(Published {
            room_id: room.into(),
            message_id,
        })
    }

    fn map_error(&self, error: RoomsError) -> String {
        match error {
            RoomsError::ServiceUnavailable
            | RoomsError::Timeout
            | RoomsError::ProcessExited
            | RoomsError::InvalidResponse => {
                self.trip_cooldown();
            }
            RoomsError::HubRejected { retryable, .. } if retryable => {
                self.trip_cooldown();
            }
            RoomsError::HubRejected { .. } => {}
        }
        error.to_string()
    }
}

/// Codes the Hub answers with when a stored room can no longer be used, for example after the
/// workers Hub was set up again.
fn room_is_gone(code: &str) -> bool {
    matches!(
        code,
        "room_not_found" | "room_closed" | "participant_not_found" | "forbidden"
    )
}

fn join_runtime(agent: &str) -> JoinRuntime {
    match agent {
        "claude" => JoinRuntime::Claude,
        "grok" => JoinRuntime::Grok,
        _ => JoinRuntime::Codex,
    }
}

impl WorkerRooms for WorkerRoomsBridge {
    fn publish(
        &self,
        room: Option<&str>,
        job_id: &str,
        agent: &str,
        request_id: &str,
        text: &str,
    ) -> Result<Published, String> {
        if text.chars().count() > MAX_PUBLISH_CHARS {
            return Err("worker room message exceeds size limit".into());
        }
        if self.in_cooldown() {
            return Err("worker rooms cooling down after a hub failure".into());
        }
        if let Some(room) = room {
            match self.send(room, request_id, text) {
                Err(RoomsError::HubRejected { code, .. }) if room_is_gone(&code) => {}
                sent => return sent.map_err(|error| self.map_error(error)),
            }
        }
        self.open_room(job_id, agent, request_id)
            .and_then(|room| self.send(&room, request_id, text))
            .map_err(|error| self.map_error(error))
    }

    fn pending(&self, room_id: &str) -> Result<Vec<RoomItem>, String> {
        if self.in_cooldown() {
            return Err("worker rooms cooling down after a hub failure".into());
        }
        let read = match self.slave().read(room_id) {
            // Nothing will ever come back from it; the next send opens a new room.
            Err(RoomsError::HubRejected { code, .. }) if room_is_gone(&code) => {
                return Ok(Vec::new())
            }
            read => read.map_err(|error| self.map_error(error))?,
        };
        Ok(read
            .messages
            .into_iter()
            .map(|message| RoomItem {
                id: message.id,
                text: message.text,
            })
            .collect())
    }

    fn acknowledge(&self, room_id: &str, message_id: &str) -> Result<(), String> {
        if self.in_cooldown() {
            return Err("worker rooms cooling down after a hub failure".into());
        }
        self.slave()
            .ack(room_id, message_id)
            .map_err(|e| self.map_error(e))
    }
}

fn read_workers_key(profile: &Path) -> Result<Option<WorkersKey>, String> {
    let path = profile.join(CONFIG_FILE);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Could not read OpenAgentLink configuration.".into()),
    };
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "Invalid OpenAgentLink configuration.".to_string())?;
    let Some(workers) = value.get("workers") else {
        return Ok(None);
    };
    serde_json::from_value(workers.clone())
        .map(Some)
        .map_err(|_| "Invalid OpenAgentLink workers configuration.".into())
}

/// Validates and, when enabled, builds the worker room transport. Returns `None` when
/// disabled or absent. Invalid config logs a warning without paths or message text.
pub(crate) fn try_attach(profile: &Path) -> Option<Arc<dyn WorkerRooms>> {
    let workers = match read_workers_key(profile) {
        Ok(Some(workers)) if workers.enabled => workers,
        Ok(_) => return None,
        Err(_) => {
            eprintln!("[openagentlink] worker rooms config invalid; leaving disabled");
            return None;
        }
    };
    if !workers.state_root.is_absolute() {
        eprintln!("[openagentlink] worker rooms state root must be absolute; leaving disabled");
        return None;
    }
    let stored = match Config::read_stored(profile) {
        Ok(Some(config)) => config,
        Ok(None) => {
            eprintln!("[openagentlink] worker rooms need a launcher path; leaving disabled");
            return None;
        }
        Err(_) => {
            eprintln!("[openagentlink] worker rooms config invalid; leaving disabled");
            return None;
        }
    };
    if same_state_root(&workers.state_root, &stored.state_root) {
        eprintln!(
            "[openagentlink] worker rooms state root must differ from the main hub; leaving disabled"
        );
        return None;
    }
    let diagnose_config = Config {
        launcher_path: stored.launcher_path.clone(),
        state_root: workers.state_root.clone(),
        topology: Topology::Lan,
        terminal_roles: Default::default(),
    };
    // Resolve the connector without requiring the workers Hub to be up yet; clients open lazily.
    let diagnosis = match tauri::async_runtime::block_on(crate::openagentlink::read_diagnosis(
        &diagnose_config,
    )) {
        Ok(diagnosis) => diagnosis,
        Err(_) => {
            eprintln!("[openagentlink] worker rooms diagnose failed; leaving disabled");
            return None;
        }
    };
    let connector = match crate::openagentlink_terminal::connector_script(
        &stored.launcher_path,
        &diagnosis.launcher.connector,
    ) {
        Ok(path) => path,
        Err(_) => {
            eprintln!("[openagentlink] worker rooms connector missing; leaving disabled");
            return None;
        }
    };
    let node = match crate::openagentlink_terminal::resolve_node() {
        Ok(path) => path,
        Err(_) => {
            eprintln!("[openagentlink] worker rooms need Node.js; leaving disabled");
            return None;
        }
    };
    let client = |role| RoomsClient::connect(&node, &connector, &workers.state_root, role);
    Some(Arc::new(WorkerRoomsBridge::new(
        client(ConnectorRole::Master),
        client(ConnectorRole::Slave),
        DEFAULT_COOLDOWN,
        Arc::new(SystemClock),
    )))
}

fn same_state_root(left: &Path, right: &Path) -> bool {
    fn normalize(path: &Path) -> String {
        path.to_string_lossy()
            .trim_end_matches(['/', '\\'])
            .replace('\\', "/")
            .to_ascii_lowercase()
    }
    normalize(left) == normalize(right)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::openagentlink_rooms::LineTransport;
    use serde_json::json;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "onetho-oal-workers-{}-{}-{}",
            label,
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn workers_key_absent_or_disabled_is_none() {
        let profile = temp_dir("absent");
        assert!(read_workers_key(&profile).unwrap().is_none());
        fs::write(
            profile.join(CONFIG_FILE),
            json!({
                "launcherPath": "C:/Tools/OpenAgentLink/OpenAgentLink.ps1",
                "stateRoot": "C:/ProgramData/OwnerCode/OpenAgentLink",
                "workers": { "enabled": false, "stateRoot": "C:/ProgramData/OwnerCode/OpenAgentLink-Workers" }
            })
            .to_string(),
        )
        .unwrap();
        let key = read_workers_key(&profile).unwrap().unwrap();
        assert!(!key.enabled);
        let _ = fs::remove_dir_all(&profile);
    }

    #[test]
    fn workers_key_requires_absolute_state_root_shape() {
        let profile = temp_dir("shape");
        fs::write(
            profile.join(CONFIG_FILE),
            json!({
                "workers": { "enabled": true, "stateRoot": "relative/path" }
            })
            .to_string(),
        )
        .unwrap();
        let key = read_workers_key(&profile).unwrap().unwrap();
        assert!(key.enabled);
        assert!(!key.state_root.is_absolute());
        let _ = fs::remove_dir_all(&profile);
    }

    struct FakeClock {
        offset_ms: AtomicU64,
        start: Instant,
    }

    impl FakeClock {
        fn new() -> Self {
            Self {
                offset_ms: AtomicU64::new(0),
                start: Instant::now(),
            }
        }

        fn advance(&self, by: Duration) {
            self.offset_ms
                .fetch_add(by.as_millis() as u64, Ordering::SeqCst);
        }
    }

    impl Clock for FakeClock {
        fn now(&self) -> Instant {
            self.start + Duration::from_millis(self.offset_ms.load(Ordering::SeqCst))
        }
    }

    /// Answers each tool call with whatever the script says for it.
    struct Scripted {
        role: ConnectorRole,
        calls: Arc<Mutex<Vec<String>>>,
        reply: fn(&str, &Value) -> Value,
        next: Option<String>,
    }

    impl LineTransport for Scripted {
        fn write_line(&mut self, line: &str) -> Result<(), RoomsError> {
            let request: Value = serde_json::from_str(line).unwrap();
            let Some(id) = request.get("id") else {
                return Ok(());
            };
            let result = match request["method"].as_str() {
                Some("tools/call") => {
                    let name = request["params"]["name"].as_str().unwrap();
                    let side = if self.role == ConnectorRole::Master {
                        "master"
                    } else {
                        "slave"
                    };
                    self.calls.lock().unwrap().push(format!("{side} {name}"));
                    let body = (self.reply)(name, &request["params"]["arguments"]);
                    json!({ "content": [{ "type": "text", "text": body.to_string() }] })
                }
                _ => json!({}),
            };
            self.next = Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string());
            Ok(())
        }

        fn read_line(&mut self, _timeout: Duration) -> Result<String, RoomsError> {
            self.next.take().ok_or(RoomsError::ProcessExited)
        }

        fn shutdown(&mut self) {}
    }

    fn bridge(
        clock: Arc<dyn Clock>,
        reply: fn(&str, &Value) -> Value,
    ) -> (WorkerRoomsBridge, Arc<Mutex<Vec<String>>>) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let client = |role| {
            let calls = Arc::clone(&calls);
            RoomsClient::with_factory(
                Box::new(move || {
                    Ok(Box::new(Scripted {
                        role,
                        calls: Arc::clone(&calls),
                        reply,
                        next: None,
                    }))
                }),
                role,
                Duration::from_secs(5),
            )
        };
        let bridge = WorkerRoomsBridge::new(
            client(ConnectorRole::Master),
            client(ConnectorRole::Slave),
            Duration::from_secs(30),
            clock,
        );
        (bridge, calls)
    }

    fn hub(name: &str, arguments: &Value) -> Value {
        match name {
            "create_room" => json!({ "ok": true, "value": { "room": { "id": "fresh" } } }),
            "send_message" | "read_messages" if arguments["roomId"] == "gone" => {
                json!({ "ok": false, "code": "room_not_found", "message": "x", "retryable": false })
            }
            "send_message" => json!({ "ok": true, "value": { "message": { "id": "m-1" } } }),
            _ => json!({ "ok": true, "value": {} }),
        }
    }

    fn down(_: &str, _: &Value) -> Value {
        json!({ "ok": false, "code": "service_unavailable", "message": "x", "retryable": true })
    }

    #[test]
    fn first_message_opens_a_room_joined_on_both_sides() {
        let (bridge, calls) = bridge(Arc::new(SystemClock), hub);
        let sent = bridge
            .publish(None, "job-1", "grok", "req-1", "hi")
            .unwrap();
        assert_eq!(
            (sent.room_id.as_str(), sent.message_id.as_str()),
            ("fresh", "m-1")
        );
        assert_eq!(
            *calls.lock().unwrap(),
            [
                "master create_room",
                "master join_room",
                "slave join_room",
                "master send_message"
            ]
        );
    }

    #[test]
    fn a_room_that_is_gone_is_replaced() {
        let (bridge, _) = bridge(Arc::new(SystemClock), hub);
        let sent = bridge
            .publish(Some("gone"), "job-1", "codex", "req-1", "hi")
            .unwrap();
        assert_eq!(sent.room_id, "fresh");
        let sent = bridge
            .publish(Some("kept"), "job-1", "codex", "req-2", "hi")
            .unwrap();
        assert_eq!(sent.room_id, "kept");
    }

    #[test]
    fn a_room_that_is_gone_has_nothing_pending() {
        let (bridge, _) = bridge(Arc::new(SystemClock), hub);
        assert!(bridge.pending("gone").unwrap().is_empty());
    }

    #[test]
    fn a_stopped_hub_is_not_asked_again_until_the_pause_ends() {
        let clock = Arc::new(FakeClock::new());
        let (bridge, calls) = bridge(clock.clone(), down);
        for _ in 0..3 {
            assert!(bridge
                .publish(Some("r"), "job-1", "codex", "req-1", "hi")
                .is_err());
        }
        assert_eq!(calls.lock().unwrap().len(), 1);
        clock.advance(Duration::from_secs(31));
        assert!(bridge
            .publish(Some("r"), "job-1", "codex", "req-1", "hi")
            .is_err());
        assert_eq!(calls.lock().unwrap().len(), 2);
    }

    #[test]
    fn oversized_text_is_rejected_before_the_hub() {
        let (bridge, calls) = bridge(Arc::new(SystemClock), hub);
        let text = "a".repeat(MAX_PUBLISH_CHARS + 1);
        let err = bridge
            .publish(None, "job-1", "codex", "req-1", &text)
            .unwrap_err();
        assert!(err.contains("size limit"), "{err}");
        assert!(calls.lock().unwrap().is_empty());
    }

    /// Live run against the Hub of `openagentlink_rooms`' ignored tests, with a real child process
    /// as the worker: what one run could not deliver reaches the worker once, after a restart.
    #[test]
    #[ignore]
    fn live_undelivered_message_survives_a_restart() {
        use crate::orchestrator_core::{call_tool, Core, Launcher};

        fn until(what: &str, ready: impl Fn() -> bool) {
            let deadline = Instant::now() + Duration::from_secs(20);
            while !ready() {
                assert!(Instant::now() < deadline, "timed out waiting: {what}");
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        let connector = std::env::var_os("ONETHO_TEST_OAL_CONNECTOR").expect("connector");
        let state_root = std::env::var_os("ONETHO_TEST_OAL_STATE_ROOT").expect("state root");
        let node = which::which("node").expect("node");
        let dir = temp_dir("live");
        let store = dir.join("jobs.json");
        let heard = dir.join("heard.log");
        let script = dir.join("worker.mjs");
        fs::write(
            &script,
            r#"import { appendFileSync } from 'node:fs'; import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line); if (m.type !== 'user') continue;
  const c = m.message.content; appendFileSync(process.env.HEARD, JSON.stringify(typeof c === 'string' ? c : c[0].text) + '\n');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'session-1' }));
}"#,
        )
        .unwrap();
        fs::write(
            &store,
            json!({ "version": 2, "jobs": [{
                "id": "job-01", "agent": "claude", "runId": "run-01", "spec": "task", "status": "done",
                "threadId": "session-1", "cwd": dir, "approvalPolicy": "\"never\"",
                "sandbox": "workspace-write", "timeoutMs": 60000
            }] })
            .to_string(),
        )
        .unwrap();
        let run = |with_worker: bool| {
            let client = |role| RoomsClient::connect(&node, &connector, &state_root, role);
            let rooms = Arc::new(WorkerRoomsBridge::new(
                client(ConnectorRole::Master),
                client(ConnectorRole::Slave),
                Duration::from_secs(30),
                Arc::new(SystemClock),
            ));
            let core = Core::default();
            core.set_store(store.clone());
            core.restore();
            if with_worker {
                core.set_launcher(Launcher {
                    kind: "claude".into(),
                    program: node.clone(),
                    args: vec![script.to_string_lossy().into_owned()],
                    env: vec![("HEARD".into(), heard.to_string_lossy().into_owned())],
                });
            }
            core.set_worker_rooms(rooms.clone());
            core.restore_worker_rooms();
            (core, rooms)
        };
        let send = |core: &Core, text: &str| {
            let arguments = json!({ "jobId": "job-01", "message": text });
            call_tool(core, "oc_send", arguments.as_object().unwrap(), None).expect("oc_send")
        };
        let saved = || -> Value { serde_json::from_slice(&fs::read(&store).unwrap()).unwrap() };

        // No launcher: the message is stored and cannot be delivered.
        let (core, rooms) = run(false);
        assert_eq!(send(&core, "first")["room"], "stored");
        let room = saved()["jobs"][0]["roomId"]
            .as_str()
            .expect("room")
            .to_string();
        until("the worker fails to start", || {
            saved()["jobs"][0]["status"] == "failed"
        });
        assert_eq!(rooms.pending(&room).unwrap().len(), 1);
        drop((core, rooms));

        let (core, rooms) = run(true);
        std::thread::sleep(Duration::from_secs(2));
        assert!(!heard.exists(), "a restart never starts a worker");
        assert_eq!(send(&core, "second")["room"], "stored");
        until("both confirmed", || {
            rooms.pending(&room).unwrap().is_empty()
        });
        until("nothing owed", || {
            saved()["jobs"][0]["roomUnacked"] == json!([])
        });
        drop((core, rooms));

        let (_core, rooms) = run(true);
        std::thread::sleep(Duration::from_secs(2));
        assert!(rooms.pending(&room).unwrap().is_empty());
        let heard = fs::read_to_string(&heard).unwrap();
        assert_eq!(heard.lines().count(), 1, "{heard}");
        assert!(heard.contains(r"first\n\nsecond"), "{heard}");
    }
}
