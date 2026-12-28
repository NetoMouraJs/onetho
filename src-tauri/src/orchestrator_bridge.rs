//! Stdio transport for a Claude planner connected to the running desktop app.

use crate::orchestrator_core::{
    bridge_instructions, bridge_tools, handle_mcp_body, valid_external_planner_id, Core,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

#[path = "bridge_proof.rs"]
mod bridge_proof;
use bridge_proof::CHALLENGE_LENGTH;

const CLOSED: &str = "Onetho must be open to use its orchestration tools. If a call was sent, check its result with oc_status or oc_check before repeating it.";
const DISABLED: &str =
    "Onetho tools are unavailable without a Claude session ID or inside an Onetho worker.";
const RESTARTED: &str =
    "Onetho restarted. A previous worker-wait command is no longer valid. Saved results and interrupted jobs are visible in oc_status; pending oc_check deliveries were lost.";
const STARTING: &str = "Onetho is starting. The tool call was not sent; try again shortly.";

#[derive(Debug)]
enum PostError {
    Unavailable,
    Starting,
    OrchestrationDisabled,
}

#[derive(Clone, PartialEq, Eq, Deserialize)]
struct Endpoint {
    port: u16,
    token: String,
}

impl Endpoint {
    fn read(path: &Path) -> Option<Self> {
        let endpoint: Self = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
        // The listener's nanoid is safe in an HTTP header. Reject tampered endpoint files.
        (endpoint.port != 0
            && !endpoint.token.is_empty()
            && endpoint
                .token
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')))
        .then_some(endpoint)
    }
}

struct Identity {
    id: String,
    registration: String,
}

impl Identity {
    fn from_env(cwd: &Path, lookup: impl Fn(&str) -> Option<std::ffi::OsString>) -> Option<Self> {
        let session = lookup("CLAUDE_CODE_SESSION_ID").and_then(|value| value.into_string().ok());
        Self::new(session.as_deref(), lookup("ONETHO_WORKER").is_some(), cwd)
    }

    fn new(session: Option<&str>, worker: bool, cwd: &Path) -> Option<Self> {
        if worker {
            return None;
        }
        let session = session?;
        let id = format!("session-{session}");
        if !valid_external_planner_id(&id) {
            return None;
        }
        let folder = cwd.file_name().unwrap_or(cwd.as_os_str()).to_string_lossy();
        let short = &session[..session.len().min(8)];
        let registration = json!({
            "id": id, "label": format!("{folder} ({short})"), "agent": "claude", "cwd": cwd
        })
        .to_string();
        Some(Self { id, registration })
    }
}

#[derive(Default)]
struct ConnectionState {
    endpoint: Option<Endpoint>,
    restart_pending: bool,
}

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);

struct Bridge {
    path: Option<PathBuf>,
    identity: Option<Identity>,
    state: Mutex<ConnectionState>,
    heartbeat_interval: Mutex<Duration>,
    tools_used: AtomicBool,
    stop: Mutex<bool>,
    stop_wake: Condvar,
}

impl Bridge {
    fn new(path: Option<PathBuf>, identity: Option<Identity>) -> Self {
        Self {
            path,
            identity,
            state: Mutex::default(),
            heartbeat_interval: Mutex::new(HEARTBEAT_INTERVAL),
            tools_used: AtomicBool::new(false),
            stop: Mutex::new(false),
            stop_wake: Condvar::new(),
        }
    }

    #[cfg(test)]
    fn set_heartbeat_interval_for_test(&self, interval: Duration) {
        *self.heartbeat_interval.lock().unwrap() = interval;
    }

    fn endpoint(&self) -> Option<Endpoint> {
        let mut state = self.state.lock().unwrap();
        let endpoint = Endpoint::read(self.path.as_ref()?)?;
        if state
            .endpoint
            .as_ref()
            .is_some_and(|previous| previous != &endpoint)
        {
            state.restart_pending = true;
        }
        state.endpoint = Some(endpoint.clone());
        Some(endpoint)
    }

    fn handle(&self, line: &str) -> Option<String> {
        let message: Value = match serde_json::from_str(line) {
            Ok(message) => message,
            Err(_) => return Some(json!({
                "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "parse error" }
            }).to_string()),
        };
        let id = message.get("id")?;
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let Some(identity) = &self.identity else {
            return Some(local_reply(line, id, method, Some(DISABLED)).to_string());
        };
        let Some(endpoint) = self.endpoint() else {
            return Some(local_reply(line, id, method, None).to_string());
        };

        let reply = (|| {
            if method == "tools/call" {
                post(&endpoint, &identity.id, "/planner", &identity.registration)?;
            }
            let body = post(&endpoint, &identity.id, "/mcp", line)?;
            let response: Value = serde_json::from_slice(&body).map_err(|_| PostError::Unavailable)?;
            if response.get("id") != Some(id) {
                return Err(PostError::Unavailable);
            }
            Ok(response)
        })();
        if method == "tools/call" && reply.is_ok() {
            self.tools_used.store(true, Ordering::SeqCst);
            self.stop_wake.notify_all();
        }
        let mut response = reply.unwrap_or_else(|error| match error {
            PostError::Starting => local_reply(line, id, method, Some(STARTING)),
            PostError::OrchestrationDisabled => local_reply(
                line,
                id,
                method,
                Some(crate::orchestrator_core::EXTERNAL_ORCHESTRATION_DISABLED),
            ),
            PostError::Unavailable => local_reply(line, id, method, None),
        });
        {
            let mut state = self.state.lock().unwrap();
            if state.restart_pending && state.endpoint.as_ref() == Some(&endpoint) {
                if method == "tools/call" {
                    if let Some(content) = response
                        .get_mut("result")
                        .and_then(|result| result.get_mut("content"))
                        .and_then(Value::as_array_mut)
                    {
                        content.push(json!({ "type": "text", "text": RESTARTED }));
                    } else if let Some(error) = response
                        .get("error")
                        .and_then(|error| error.get("message"))
                        .and_then(Value::as_str)
                    {
                        response["error"]["message"] = json!(format!("{error} {RESTARTED}"));
                    }
                    state.restart_pending = false;
                } else if let Some(result) =
                    response.get_mut("result").and_then(Value::as_object_mut)
                {
                    let metadata = result.entry("_meta").or_insert_with(|| json!({}));
                    if let Some(metadata) = metadata.as_object_mut() {
                        metadata.insert("onetho/restart".into(), json!(RESTARTED));
                    }
                }
            }
        }
        // Never forward the listener credential, even if a response unexpectedly echoes it.
        Some(response.to_string().replace(&endpoint.token, "[redacted]"))
    }

    fn serve(
        self: &Arc<Self>,
        input: impl Iterator<Item = String>,
        mut output: impl Write + Send + 'static,
    ) {
        let (sender, receiver) = std::sync::mpsc::channel::<String>();
        let replies = Arc::new(Mutex::new(Some(sender)));
        let writer = std::thread::spawn(move || {
            for reply in receiver {
                let _ = writeln!(output, "{reply}").and_then(|()| output.flush());
            }
        });
        if self.identity.is_some() {
            let bridge = Arc::clone(self);
            std::thread::spawn(move || bridge.heartbeat_loop());
        }
        for line in input {
            if line.trim().is_empty() {
                continue;
            }
            let bridge = Arc::clone(self);
            let replies = Arc::clone(&replies);
            std::thread::spawn(move || {
                if let Some(reply) = bridge.handle(&line) {
                    if let Some(sender) = replies.lock().unwrap().as_ref() {
                        let _ = sender.send(reply);
                    }
                }
            });
        }
        // Close the queue at EOF and drain completed replies, without joining pending HTTP calls.
        {
            let mut stop = self.stop.lock().unwrap();
            *stop = true;
            self.stop_wake.notify_all();
        }
        replies.lock().unwrap().take();
        let _ = writer.join();
    }

    fn heartbeat_loop(&self) {
        loop {
            let stop = self.stop.lock().unwrap();
            if *stop {
                return;
            }
            if self.tools_used.load(Ordering::SeqCst) {
                break;
            }
            drop(stop);
            let interval = *self.heartbeat_interval.lock().unwrap();
            let stop = self.stop.lock().unwrap();
            drop(
                self.stop_wake
                    .wait_timeout_while(stop, interval, |stopped| {
                        !*stopped && !self.tools_used.load(Ordering::SeqCst)
                    })
                    .unwrap(),
            );
        }
        loop {
            if !self.wait_heartbeat_interval() {
                return;
            }
            self.pulse();
        }
    }

    fn wait_heartbeat_interval(&self) -> bool {
        let interval = *self.heartbeat_interval.lock().unwrap();
        let stop = self.stop.lock().unwrap();
        // Interval is read first so this never nests the two locks the other way.
        let (stop, _) = self
            .stop_wake
            .wait_timeout_while(stop, interval, |stopped| !*stopped)
            .unwrap();
        !*stop
    }

    fn pulse(&self) {
        let Some(identity) = &self.identity else {
            return;
        };
        // Read the endpoint without keeping `state` across the HTTP call.
        let Some(endpoint) = self.endpoint() else {
            return;
        };
        let _ = post(&endpoint, &identity.id, "/planner", &identity.registration);
    }
}

fn local_reply(line: &str, id: &Value, method: &str, disabled: Option<&str>) -> Value {
    match method {
        "tools/call" => json!({
            "jsonrpc": "2.0", "id": id, "result": {
                "isError": true, "content": [{ "type": "text", "text": disabled.unwrap_or(CLOSED) }]
            }
        }),
        "tools/list" => json!({
            "jsonrpc": "2.0", "id": id, "result": {
                "tools": if disabled.is_some() { json!([]) } else { bridge_tools() }
            }
        }),
        _ => {
            let mut reply: Value = handle_mcp_body(&Core::default(), line, None)
                .and_then(|reply| serde_json::from_str(&reply).ok())
                .unwrap_or_else(|| json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
            if method == "initialize" {
                reply["result"]["instructions"] = json!(match disabled {
                    Some(reason) => reason.to_owned(),
                    None => format!("{CLOSED}\n\n{}", bridge_instructions()),
                });
            }
            reply
        }
    }
}

fn post(endpoint: &Endpoint, planner: &str, route: &str, body: &str) -> Result<Vec<u8>, PostError> {
    let address = SocketAddr::from(([127, 0, 0, 1], endpoint.port));
    let mut stream =
        TcpStream::connect_timeout(&address, Duration::from_secs(2)).map_err(|_| PostError::Unavailable)?;
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .map_err(|_| PostError::Unavailable)?;
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|_| PostError::Unavailable)?;
    let challenge = nanoid::nanoid!(CHALLENGE_LENGTH);
    write!(
        stream,
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n{}: {challenge}\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n",
        bridge_proof::ROUTE, endpoint.port, bridge_proof::CHALLENGE_HEADER,
    )
    .map_err(|_| PostError::Unavailable)?;
    let mut reader = BufReader::new(stream);
    // The proof is 64 hex bytes; also bound the unauthenticated response headers.
    let proof = read_response((&mut reader).take(4096)).map_err(|_| PostError::Unavailable)?;
    if proof != bridge_proof::proof(&endpoint.token, &challenge).as_bytes() {
        return Err(PostError::Unavailable);
    }

    // Keep the verified connection so a new process binding the port cannot receive the secret.
    let stream = reader.get_mut();
    stream
        .set_read_timeout(Some(Duration::from_secs(120)))
        .map_err(|_| PostError::Unavailable)?;
    write!(stream,
        "POST {route} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Alethe-Token: {}\r\nX-Alethe-Planner: {planner}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        endpoint.port, endpoint.token, body.len()
    ).map_err(|_| PostError::Unavailable)?;
    read_response(reader)
}

fn read_response(mut reader: impl BufRead) -> Result<Vec<u8>, PostError> {
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|_| PostError::Unavailable)?;
    match line.split_whitespace().nth(1) {
        Some("200") => {}
        Some("503") => return Err(PostError::Starting),
        Some("403") => return Err(PostError::OrchestrationDisabled),
        _ => return Err(PostError::Unavailable),
    }
    let mut length = None;
    let mut chunked = false;
    loop {
        line.clear();
        if reader.read_line(&mut line).map_err(|_| PostError::Unavailable)? == 0 {
            return Err(PostError::Unavailable);
        }
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = Some(value.trim().parse::<usize>().map_err(|_| PostError::Unavailable)?);
            } else if name.eq_ignore_ascii_case("transfer-encoding") {
                chunked = value.trim().eq_ignore_ascii_case("chunked");
            }
        }
    }
    let mut body = Vec::new();
    if chunked {
        loop {
            line.clear();
            reader.read_line(&mut line).map_err(|_| PostError::Unavailable)?;
            let size = usize::from_str_radix(line.split(';').next().unwrap_or_default().trim(), 16)
                .map_err(|_| PostError::Unavailable)?;
            if size == 0 {
                break;
            }
            read_bytes(&mut reader, &mut body, size)?;
            let mut ending = [0; 2];
            reader.read_exact(&mut ending).map_err(|_| PostError::Unavailable)?;
            if ending != *b"\r\n" {
                return Err(PostError::Unavailable);
            }
        }
    } else if let Some(length) = length {
        read_bytes(&mut reader, &mut body, length)?;
    } else {
        reader.read_to_end(&mut body).map_err(|_| PostError::Unavailable)?;
    }
    Ok(body)
}

fn read_bytes(reader: &mut impl Read, body: &mut Vec<u8>, size: usize) -> Result<(), PostError> {
    let received = reader.take(size as u64).read_to_end(body).map_err(|_| PostError::Unavailable)?;
    (received == size).then_some(()).ok_or(PostError::Unavailable)
}

pub fn run(tag: Option<&str>) {
    let path = tag
        .filter(|tag| tag.len() == 8 && tag.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .and_then(|tag| {
            dirs_next::data_local_dir().map(|dir| {
                dir.join("onetho-shared")
                    .join("bridge")
                    .join(format!("{tag}.json"))
            })
        });
    let identity = std::env::current_dir()
        .ok()
        .and_then(|cwd| Identity::from_env(&cwd, |name| std::env::var_os(name)));
    Arc::new(Bridge::new(path, identity)).serve(
        std::io::stdin().lock().lines().map_while(Result::ok),
        std::io::stdout(),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::thread;
    use tiny_http::{Request, Response, Server, StatusCode};

    const TOKEN: &str = "fixture-secret-token-1234567890";
    const NEW_TOKEN: &str = "fixture-restarted-token-9876543210";

    struct Fixture {
        dir: PathBuf,
        bridge: Arc<Bridge>,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("onetho-bridge-{}", nanoid::nanoid!(12)));
            std::fs::create_dir(&dir).unwrap();
            let identity = Identity::new(Some("abcdef123456"), false, &dir);
            let bridge = Arc::new(Bridge::new(Some(dir.join("endpoint.json")), identity));
            Self { dir, bridge }
        }

        fn open(&self, token: &str) -> Server {
            let server = Server::http("127.0.0.1:0").unwrap();
            let port = server.server_addr().to_ip().unwrap().port();
            std::fs::write(
                self.bridge.path.as_ref().unwrap(),
                json!({
                    "port": port, "token": token
                })
                .to_string(),
            )
            .unwrap();
            server
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn rpc(id: u32, method: &str) -> String {
        json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": { "name": "oc_delegate" } })
            .to_string()
    }

    fn call(bridge: &Bridge, id: u32, method: &str) -> Value {
        let response = bridge.handle(&rpc(id, method)).unwrap();
        assert!(!response.contains(TOKEN));
        assert!(!response.contains(NEW_TOKEN));
        serde_json::from_str(&response).unwrap()
    }

    fn receive(server: &Server, token: &str) -> (Request, Value) {
        let proof = server
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .expect("proof request");
        assert_eq!(proof.url(), bridge_proof::ROUTE);
        assert_eq!(proof.body_length(), Some(0));
        assert!(proof.headers().iter().all(|header| {
            !header.field.equiv("X-Alethe-Token") && !header.field.equiv("X-Alethe-Planner")
        }));
        let peer = *proof.remote_addr().unwrap();
        bridge_proof::answer(proof, token);
        let mut request = server
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .expect("request");
        assert_eq!(request.remote_addr(), Some(&peer));
        let header = |name| {
            request
                .headers()
                .iter()
                .find(|header| header.field.equiv(name))
                .map(|header| header.value.as_str())
        };
        assert_eq!(header("X-Alethe-Token"), Some(token));
        assert_eq!(header("X-Alethe-Planner"), Some("session-abcdef123456"));
        let mut body = String::new();
        request.as_reader().read_to_string(&mut body).unwrap();
        (request, serde_json::from_str(&body).unwrap())
    }

    fn reply(request: Request, id: &Value, result: Value) {
        request
            .respond(Response::from_string(
                json!({
                    "jsonrpc": "2.0", "id": id, "result": result
                })
                .to_string(),
            ))
            .unwrap();
    }

    fn registration(request: Request, body: &Value) {
        assert_eq!(request.url(), "/planner");
        assert_eq!(body["id"], "session-abcdef123456");
        assert_eq!(body["agent"], "claude");
        let cwd = Path::new(body["cwd"].as_str().unwrap());
        assert_eq!(
            body["label"],
            format!("{} (abcdef12)", cwd.file_name().unwrap().to_string_lossy())
        );
        request.respond(Response::empty(200)).unwrap();
    }

    #[test]
    fn a_false_listener_never_receives_the_token_identity_or_tool_arguments() {
        for wrong_token in [false, true] {
            let fixture = Fixture::new();
            let server = Arc::new(fixture.open(TOKEN));
            let listener = Arc::clone(&server);
            let handler = thread::spawn(move || {
                let mut requests = Vec::new();
                for request in listener.incoming_requests() {
                    let only_challenge = request.url() == bridge_proof::ROUTE
                        && request.body_length() == Some(0)
                        && request.headers().iter().all(|header| {
                            !header.field.equiv("X-Alethe-Token")
                                && !header.field.equiv("X-Alethe-Planner")
                        });
                    let challenge = request
                        .headers()
                        .iter()
                        .find(|header| header.field.equiv(bridge_proof::CHALLENGE_HEADER))
                        .map(|header| header.value.as_str().to_owned());
                    requests.push((only_challenge, challenge));
                    if wrong_token {
                        bridge_proof::answer(request, NEW_TOKEN);
                    } else {
                        request.respond(Response::from_string("ok")).unwrap();
                    }
                }
                requests
            });
            for id in 1..=2 {
                let response = call(&fixture.bridge, id, "tools/call");
                assert_eq!(response["result"]["isError"], true);
                assert_eq!(response["result"]["content"][0]["text"], CLOSED);
            }
            server.unblock();
            let requests = handler.join().unwrap();
            assert_eq!(requests.len(), 2);
            assert!(requests.iter().all(|(only_challenge, challenge)| {
                *only_challenge
                    && challenge
                        .as_ref()
                        .is_some_and(|value| value.len() == CHALLENGE_LENGTH)
            }));
            assert_ne!(requests[0].1, requests[1].1);
        }
    }

    #[test]
    fn claude_identity_ignores_the_terminal_planner_and_workers_have_no_tools() {
        let cwd = Path::new("project");
        let lookup = |name: &str| match name {
            "ALETHE_PLANNER" => Some("terminal-owner".into()),
            "CLAUDE_CODE_SESSION_ID" => Some("abcdef123456".into()),
            _ => None,
        };
        assert_eq!(
            Identity::from_env(cwd, lookup).unwrap().id,
            "session-abcdef123456"
        );
        let worker = Identity::from_env(cwd, |name| match name {
            "ONETHO_WORKER" => Some("".into()),
            _ => lookup(name),
        });
        assert!(worker.is_none());
        let missing = Identity::from_env(cwd, |name| {
            (name == "ALETHE_PLANNER").then(|| "terminal-owner".into())
        });
        for identity in [worker, missing] {
            let bridge = Bridge::new(None, identity);
            assert_eq!(
                call(&bridge, 1, "initialize")["result"]["instructions"],
                DISABLED
            );
            assert_eq!(call(&bridge, 2, "tools/list")["result"]["tools"], json!([]));
            let refused = call(&bridge, 3, "tools/call");
            assert_eq!(refused["result"]["isError"], true);
            assert!(refused.to_string().contains(DISABLED));
        }
    }

    fn refused_registration_recovers(status: u16, message: &str) {
        let fixture = Fixture::new();
        let server = fixture.open(TOKEN);
        let (repeat, repeat_rx) = std::sync::mpsc::channel();
        let handler = thread::spawn(move || {
            let (request, body) = receive(&server, TOKEN);
            assert_eq!(request.url(), "/planner");
            assert_eq!(body["id"], "session-abcdef123456");
            request.respond(Response::empty(status)).unwrap();
            repeat_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            let (request, body) = receive(&server, TOKEN);
            registration(request, &body);
            let (request, body) = receive(&server, TOKEN);
            assert_eq!(request.url(), "/mcp");
            assert_eq!(body["id"], 2);
            reply(request, &body["id"], json!({ "content": [{"text": "ok"}] }));
        });
        let refused = call(&fixture.bridge, 1, "tools/call");
        assert_eq!(refused["result"]["isError"], true);
        assert_eq!(refused["result"]["content"][0]["text"], message);
        repeat.send(()).unwrap();
        assert_eq!(call(&fixture.bridge, 2, "tools/call")["result"]["content"][0]["text"], "ok");
        handler.join().unwrap();
    }

    #[test]
    fn starting_bridge_does_not_send_a_tool_call_until_registration_succeeds() {
        refused_registration_recovers(503, STARTING);
    }

    #[test]
    fn disabled_bridge_reports_preferences_and_recovers() {
        refused_registration_recovers(
            403,
            crate::orchestrator_core::EXTERNAL_ORCHESTRATION_DISABLED,
        );
    }

    #[test]
    fn closed_then_open_then_restarted_without_replaying_calls() {
        let fixture = Fixture::new();
        let bridge = &fixture.bridge;
        let initialized = call(bridge, 1, "initialize");
        let instructions = initialized["result"]["instructions"].as_str().unwrap();
        for expected in [CLOSED, "oc_delegate", "oc_check", "oc_open_shell", "oc_playbooks"] {
            assert!(instructions.contains(expected), "missing {expected}");
        }
        assert!(
            call(bridge, 2, "tools/list")["result"]["tools"]
                .as_array()
                .unwrap()
                .len()
                > 10
        );
        let closed = call(bridge, 3, "tools/call");
        assert_eq!(closed["result"]["isError"], true);
        assert!(closed.to_string().contains("Onetho must be open"));

        let server = fixture.open(TOKEN);
        let first = thread::spawn(move || {
            for method in ["initialize", "tools/list"] {
                let (request, body) = receive(&server, TOKEN);
                assert_eq!(request.url(), "/mcp");
                assert_eq!(body["method"], method);
                reply(request, &body["id"], json!({ "live": true }));
            }
            let (request, body) = receive(&server, TOKEN);
            registration(request, &body);
            let (request, body) = receive(&server, TOKEN);
            assert_eq!(request.url(), "/mcp");
            assert_eq!(body["method"], "tools/call");
            reply(
                request,
                &body["id"],
                json!({ "content": [{ "type": "text", "text": TOKEN }] }),
            );
            let (request, body) = receive(&server, TOKEN);
            registration(request, &body);
            let (request, body) = receive(&server, TOKEN);
            assert_eq!(body["id"], 7);
            request.respond(Response::empty(500)).unwrap();
            assert!(server
                .recv_timeout(Duration::from_millis(100))
                .unwrap()
                .is_none());
        });
        for (id, method) in [(4, "initialize"), (5, "tools/list")] {
            assert_eq!(call(bridge, id, method)["result"]["live"], true);
        }
        assert_eq!(
            call(bridge, 6, "tools/call")["result"]["content"][0]["text"],
            "[redacted]"
        );
        assert_eq!(call(bridge, 7, "tools/call")["result"]["isError"], true);
        first.join().unwrap();

        let server = fixture.open(NEW_TOKEN);
        let second = thread::spawn(move || {
            for _ in 0..2 {
                let (request, body) = receive(&server, NEW_TOKEN);
                registration(request, &body);
                let (request, body) = receive(&server, NEW_TOKEN);
                reply(
                    request,
                    &body["id"],
                    json!({ "content": [{ "type": "text", "text": "ok" }] }),
                );
            }
        });
        let restarted = call(bridge, 8, "tools/call").to_string();
        assert!(restarted.contains(RESTARTED));
        assert!(restarted.contains("oc_status"));
        assert!(restarted.contains("oc_check deliveries were lost"));
        assert!(!call(bridge, 9, "tools/call")
            .to_string()
            .contains(RESTARTED));
        second.join().unwrap();
    }

    #[test]
    fn a_large_chunked_utf8_reply_is_read_without_truncation() {
        let fixture = Fixture::new();
        let server = fixture.open(TOKEN);
        let text = "Ação — sessão 你好 ".repeat(3000);
        let expected = text.clone();
        let handler = thread::spawn(move || {
            let (request, body) = receive(&server, TOKEN);
            assert_eq!(request.url(), "/mcp");
            let payload = json!({ "jsonrpc": "2.0", "id": body["id"], "result": { "text": text } })
                .to_string();
            request
                .respond(Response::new(
                    StatusCode(200),
                    vec![],
                    Cursor::new(payload.into_bytes()),
                    None,
                    None,
                ))
                .unwrap();
        });
        assert!(expected.len() > 32_768);
        assert_eq!(
            call(&fixture.bridge, 1, "tools/list")["result"]["text"],
            expected
        );
        handler.join().unwrap();
    }

    struct NotifyingWriter {
        output: Vec<u8>,
        flushed: std::sync::mpsc::Sender<Vec<u8>>,
    }

    impl Write for NotifyingWriter {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.output.write(bytes)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            let _ = self.flushed.send(std::mem::take(&mut self.output));
            Ok(())
        }
    }

    fn exercise_concurrent_calls(finish_slow: bool) {
        let fixture = Fixture::new();
        let server = fixture.open(TOKEN);
        let (send, input) = std::sync::mpsc::channel();
        let (flushed, received) = std::sync::mpsc::channel();
        let (finished, exited) = std::sync::mpsc::channel();
        let bridge = Arc::clone(&fixture.bridge);
        let serve = thread::spawn(move || {
            bridge.serve(
                input.into_iter(),
                NotifyingWriter {
                    output: Vec::new(),
                    flushed,
                },
            );
            finished.send(()).unwrap();
        });
        send.send(rpc(1, "tools/call")).unwrap();
        let (request, body) = receive(&server, TOKEN);
        registration(request, &body);
        let (slow, body) = receive(&server, TOKEN);
        assert_eq!(body["id"], 1);

        send.send(rpc(2, "tools/call")).unwrap();
        let (request, body) = receive(&server, TOKEN);
        registration(request, &body);
        let (fast, body) = receive(&server, TOKEN);
        assert_eq!(body["id"], 2);
        reply(fast, &json!(2), json!({ "content": [] }));

        let read_reply = || {
            let bytes = received.recv_timeout(Duration::from_secs(5)).unwrap();
            let text = String::from_utf8(bytes).unwrap();
            assert!(text.ends_with('\n'));
            assert!(!text.contains(TOKEN));
            assert_eq!(text.lines().count(), 1);
            serde_json::from_str::<Value>(&text).unwrap()
        };
        assert_eq!(read_reply()["id"], 2);
        let mut slow = Some(slow);
        if finish_slow {
            reply(slow.take().unwrap(), &json!(1), json!({ "content": [] }));
            assert_eq!(read_reply()["id"], 1);
        }

        drop(send);
        let result = exited.recv_timeout(Duration::from_secs(5));
        // Release the fixture even if a regression makes EOF join the pending call.
        if let Some(slow) = slow {
            let _ = slow.respond(Response::empty(500));
        }
        result.expect("EOF must return even while the HTTP call is pending");
        serve.join().unwrap();
        assert!(received.try_recv().is_err());
    }

    #[test]
    fn a_slow_call_does_not_block_the_next_response_or_mix_stdout_lines() {
        exercise_concurrent_calls(true);
    }

    #[test]
    fn eof_returns_while_a_call_is_still_pending() {
        exercise_concurrent_calls(false);
    }

    fn serve_with(
        fixture: &Fixture,
        interval: Duration,
    ) -> (
        std::sync::mpsc::Sender<String>,
        std::sync::mpsc::Receiver<Vec<u8>>,
        std::sync::mpsc::Receiver<()>,
        thread::JoinHandle<()>,
    ) {
        fixture.bridge.set_heartbeat_interval_for_test(interval);
        let (send, input) = std::sync::mpsc::channel();
        let (flushed, received) = std::sync::mpsc::channel();
        let (finished, exited) = std::sync::mpsc::channel();
        let bridge = Arc::clone(&fixture.bridge);
        let serve = thread::spawn(move || {
            bridge.serve(
                input.into_iter(),
                NotifyingWriter {
                    output: Vec::new(),
                    flushed,
                },
            );
            finished.send(()).unwrap();
        });
        (send, received, exited, serve)
    }

    fn wait_reply(received: &std::sync::mpsc::Receiver<Vec<u8>>) -> Value {
        let bytes = received.recv_timeout(Duration::from_secs(5)).unwrap();
        serde_json::from_str(&String::from_utf8(bytes).unwrap()).unwrap()
    }

    fn answer_mcp(server: &Server, token: &str) {
        let (request, body) = receive(server, token);
        if request.url() == "/planner" {
            registration(request, &body);
            let (request, body) = receive(server, token);
            reply(request, &body["id"], json!({ "content": [] }));
            return;
        }
        reply(request, &body["id"], json!({ "live": true }));
    }

    #[test]
    fn the_bridge_sends_no_heartbeat_before_the_first_tool_and_one_after_it() {
        let fixture = Fixture::new();
        let server = fixture.open(TOKEN);
        let (send, received, exited, serve) = serve_with(&fixture, Duration::from_millis(80));
        send.send(rpc(1, "initialize")).unwrap();
        answer_mcp(&server, TOKEN);
        assert_eq!(wait_reply(&received)["id"], 1);
        send.send(rpc(2, "tools/list")).unwrap();
        answer_mcp(&server, TOKEN);
        assert_eq!(wait_reply(&received)["id"], 2);
        assert!(
            server
                .recv_timeout(Duration::from_millis(250))
                .unwrap()
                .is_none(),
            "no heartbeat before the first tool"
        );

        send.send(rpc(3, "tools/call")).unwrap();
        answer_mcp(&server, TOKEN);
        assert_eq!(wait_reply(&received)["id"], 3);
        let (request, body) = receive(&server, TOKEN);
        registration(request, &body);

        drop(send);
        exited.recv_timeout(Duration::from_secs(5)).unwrap();
        serve.join().unwrap();
        assert!(
            server
                .recv_timeout(Duration::from_millis(250))
                .unwrap()
                .is_none(),
            "heartbeat stops when stdin ends"
        );
    }

    #[test]
    fn a_heartbeat_survives_onetho_closing_and_returns_when_it_opens() {
        let fixture = Fixture::new();
        let server = fixture.open(TOKEN);
        let (send, received, exited, serve) = serve_with(&fixture, Duration::from_millis(80));
        send.send(rpc(1, "tools/call")).unwrap();
        answer_mcp(&server, TOKEN);
        assert_eq!(wait_reply(&received)["id"], 1);

        server.unblock();
        drop(server);

        let server = fixture.open(TOKEN);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(proof) = server.recv_timeout(Duration::from_millis(50)).unwrap() {
                assert_eq!(proof.url(), bridge_proof::ROUTE);
                let peer = *proof.remote_addr().unwrap();
                bridge_proof::answer(proof, TOKEN);
                let mut request = server
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap()
                    .expect("planner after reopen");
                assert_eq!(request.remote_addr(), Some(&peer));
                let mut body = String::new();
                request.as_reader().read_to_string(&mut body).unwrap();
                registration(request, &serde_json::from_str(&body).unwrap());
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "heartbeat did not return after Onetho opened"
            );
        }

        drop(send);
        exited.recv_timeout(Duration::from_secs(5)).unwrap();
        serve.join().unwrap();
    }
}
