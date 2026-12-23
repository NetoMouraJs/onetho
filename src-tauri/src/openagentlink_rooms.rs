//! OpenAgentLink room client over the project-connector MCP stdio bridge.
// Only the Windows build links worker rooms.
#![cfg_attr(not(windows), allow(dead_code))]

use std::fmt;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

const PROTOCOL_VERSION: &str = "2025-06-18";
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_LINE_BYTES: usize = 2 * 1024 * 1024;
/// Consecutive timeouts after which the connector counts as stalled and is replaced.
const MAX_TIMEOUTS: u32 = 2;

/// Role passed to `node <connector> <stateRoot> <role>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectorRole {
    Master,
    Slave,
}

impl ConnectorRole {
    fn as_str(self) -> &'static str {
        match self {
            Self::Master => "master",
            Self::Slave => "slave",
        }
    }
}

/// Runtime label accepted by `join_room`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JoinRuntime {
    Claude,
    Codex,
    Grok,
}

impl JoinRuntime {
    fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Grok => "grok",
        }
    }
}

/// Outbound message body for `send_message`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MessageContent {
    #[allow(dead_code)]
    Question {
        text: String,
    },
    Notice {
        text: String,
    },
    #[allow(dead_code)]
    Reply {
        text: String,
        in_reply_to: String,
    },
}

impl MessageContent {
    fn to_value(&self) -> Value {
        match self {
            Self::Question { text } => json!({ "kind": "question", "text": text }),
            Self::Notice { text } => json!({ "kind": "notice", "text": text }),
            Self::Reply { text, in_reply_to } => {
                json!({ "kind": "reply", "text": text, "inReplyTo": in_reply_to })
            }
        }
    }
}

/// One pending room message from `read_messages`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomMessage {
    pub kind: String,
    pub text: String,
    pub id: String,
    pub room_id: String,
    pub sender_id: String,
    pub sequence: u64,
    pub created_at: String,
    pub recipient_id: String,
    #[serde(default)]
    pub in_reply_to: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadMessages {
    pub messages: Vec<RoomMessage>,
    pub has_more: bool,
}

/// Typed failures. Hub message text and connector stderr never appear here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoomsError {
    ServiceUnavailable,
    HubRejected { code: String, retryable: bool },
    Timeout,
    ProcessExited,
    InvalidResponse,
}

impl fmt::Display for RoomsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ServiceUnavailable => write!(f, "openagentlink hub unavailable"),
            Self::HubRejected { code, retryable } => {
                write!(
                    f,
                    "openagentlink hub rejected ({code}, retryable={retryable})"
                )
            }
            Self::Timeout => write!(f, "openagentlink call timed out"),
            Self::ProcessExited => write!(f, "openagentlink connector exited"),
            Self::InvalidResponse => write!(f, "openagentlink invalid response"),
        }
    }
}

impl std::error::Error for RoomsError {}

/// Line-oriented MCP transport. Tests inject a fake; production uses a child process.
pub trait LineTransport: Send {
    fn write_line(&mut self, line: &str) -> Result<(), RoomsError>;
    fn read_line(&mut self, timeout: Duration) -> Result<String, RoomsError>;
    fn shutdown(&mut self);
}

type TransportFactory = Box<dyn Fn() -> Result<Box<dyn LineTransport>, RoomsError> + Send>;

/// One long-lived connector client for a single role (master or slave).
pub struct RoomsClient {
    factory: TransportFactory,
    transport: Option<Box<dyn LineTransport>>,
    next_id: u64,
    timeout: Duration,
    timeouts: u32,
    role: ConnectorRole,
}

impl RoomsClient {
    pub fn connect(
        node: impl Into<PathBuf>,
        connector: impl Into<PathBuf>,
        state_root: impl Into<PathBuf>,
        role: ConnectorRole,
    ) -> Self {
        Self::connect_with_timeout(node, connector, state_root, role, DEFAULT_TIMEOUT)
    }

    pub fn connect_with_timeout(
        node: impl Into<PathBuf>,
        connector: impl Into<PathBuf>,
        state_root: impl Into<PathBuf>,
        role: ConnectorRole,
        timeout: Duration,
    ) -> Self {
        let node = node.into();
        let connector = connector.into();
        let state_root = state_root.into();
        Self::with_factory(
            Box::new(move || {
                ProcessTransport::spawn(&node, &connector, &state_root, role)
                    .map(|t| Box::new(t) as Box<dyn LineTransport>)
            }),
            role,
            timeout,
        )
    }

    /// Test seam: each start (and restart) calls `factory`.
    pub fn with_factory(factory: TransportFactory, role: ConnectorRole, timeout: Duration) -> Self {
        Self {
            factory,
            transport: None,
            next_id: 0,
            timeout,
            timeouts: 0,
            role,
        }
    }

    pub fn create_room(&mut self, request_id: &str, name: &str) -> Result<String, RoomsError> {
        let value = self.call_tool(
            "create_room",
            json!({ "requestId": request_id, "name": name }),
        )?;
        value
            .get("room")
            .and_then(|room| room.get("id"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or(RoomsError::InvalidResponse)
    }

    pub fn join_room(
        &mut self,
        room_id: &str,
        runtime: JoinRuntime,
        session_id: &str,
    ) -> Result<(), RoomsError> {
        self.call_tool(
            "join_room",
            json!({
                "roomId": room_id,
                "role": self.role.as_str(),
                "runtime": runtime.as_str(),
                "sessionId": session_id,
            }),
        )?;
        Ok(())
    }

    pub fn send(
        &mut self,
        room_id: &str,
        request_id: &str,
        recipient_role: ConnectorRole,
        content: MessageContent,
    ) -> Result<String, RoomsError> {
        let value = self.call_tool(
            "send_message",
            json!({
                "roomId": room_id,
                "requestId": request_id,
                "recipient": { "role": recipient_role.as_str() },
                "content": content.to_value(),
            }),
        )?;
        value
            .get("message")
            .and_then(|message| message.get("id"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or(RoomsError::InvalidResponse)
    }

    pub fn read(&mut self, room_id: &str) -> Result<ReadMessages, RoomsError> {
        let value = self.call_tool("read_messages", json!({ "roomId": room_id }))?;
        let messages = value
            .get("messages")
            .cloned()
            .ok_or(RoomsError::InvalidResponse)?;
        let messages: Vec<RoomMessage> =
            serde_json::from_value(messages).map_err(|_| RoomsError::InvalidResponse)?;
        let has_more = value
            .get("hasMore")
            .and_then(Value::as_bool)
            .ok_or(RoomsError::InvalidResponse)?;
        Ok(ReadMessages { messages, has_more })
    }

    pub fn ack(&mut self, room_id: &str, message_id: &str) -> Result<(), RoomsError> {
        self.call_tool(
            "ack_message",
            json!({ "roomId": room_id, "messageId": message_id }),
        )?;
        Ok(())
    }

    fn call_tool(&mut self, name: &str, arguments: Value) -> Result<Value, RoomsError> {
        self.ensure_connected()?;
        let id = self.alloc_id();
        let params = json!({ "name": name, "arguments": arguments });
        let exchange = self
            .write_request(id, "tools/call", params)
            .and_then(|()| self.wait_response(id));
        let response = match exchange {
            Ok(response) => {
                self.timeouts = 0;
                response
            }
            Err(error) => {
                // One late reply is skipped by id. Repeated timeouts mean a stalled connector, and
                // any other failure an unreadable stream: the next call then starts a new one.
                if error == RoomsError::Timeout {
                    self.timeouts += 1;
                }
                if error != RoomsError::Timeout || self.timeouts >= MAX_TIMEOUTS {
                    self.drop_transport();
                }
                return Err(error);
            }
        };
        let result = response.get("result").ok_or(RoomsError::InvalidResponse)?;
        parse_tool_result(result)
    }

    fn ensure_connected(&mut self) -> Result<(), RoomsError> {
        if self.transport.is_some() {
            return Ok(());
        }
        let mut transport = (self.factory)()?;
        if let Err(error) = handshake(&mut *transport, &mut self.next_id, self.timeout) {
            transport.shutdown();
            return Err(error);
        }
        self.transport = Some(transport);
        Ok(())
    }

    fn drop_transport(&mut self) {
        self.timeouts = 0;
        if let Some(mut transport) = self.transport.take() {
            transport.shutdown();
        }
    }

    fn alloc_id(&mut self) -> u64 {
        self.next_id = self.next_id.saturating_add(1);
        self.next_id
    }

    fn write_request(&mut self, id: u64, method: &str, params: Value) -> Result<(), RoomsError> {
        let line = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        })
        .to_string();
        self.transport
            .as_mut()
            .ok_or(RoomsError::ProcessExited)?
            .write_line(&line)
    }

    fn wait_response(&mut self, expect_id: u64) -> Result<Value, RoomsError> {
        let deadline = Instant::now() + self.timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(RoomsError::Timeout);
            }
            let line = self
                .transport
                .as_mut()
                .ok_or(RoomsError::ProcessExited)?
                .read_line(remaining)?;
            let message: Value =
                serde_json::from_str(&line).map_err(|_| RoomsError::InvalidResponse)?;
            if message.get("method").is_some() {
                continue;
            }
            match message_id(&message) {
                Some(id) if id == expect_id => return Ok(message),
                Some(_) => continue,
                None => continue,
            }
        }
    }
}

impl Drop for RoomsClient {
    fn drop(&mut self) {
        self.drop_transport();
    }
}

fn handshake(
    transport: &mut dyn LineTransport,
    next_id: &mut u64,
    timeout: Duration,
) -> Result<(), RoomsError> {
    *next_id = next_id.saturating_add(1);
    let id = *next_id;
    let init = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "initialize",
        "params": {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {
                "name": "onetho",
                "version": env!("CARGO_PKG_VERSION"),
            }
        }
    })
    .to_string();
    transport.write_line(&init)?;
    let deadline = Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(RoomsError::Timeout);
        }
        let line = transport.read_line(remaining)?;
        let message: Value =
            serde_json::from_str(&line).map_err(|_| RoomsError::InvalidResponse)?;
        if message.get("method").is_some() {
            continue;
        }
        match message_id(&message) {
            Some(got) if got == id => {
                if message.get("error").is_some() || message.get("result").is_none() {
                    return Err(RoomsError::InvalidResponse);
                }
                break;
            }
            Some(_) => continue,
            None => continue,
        }
    }
    let initialized = json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized",
    })
    .to_string();
    transport.write_line(&initialized)
}

fn message_id(message: &Value) -> Option<u64> {
    let id = message.get("id")?;
    id.as_u64()
        .or_else(|| id.as_i64().and_then(|n| u64::try_from(n).ok()))
}

fn parse_tool_result(result: &Value) -> Result<Value, RoomsError> {
    // The connector also sets `isError` on typed Hub errors, so the JSON body decides.
    let is_error = result.get("isError").and_then(Value::as_bool) == Some(true);
    let text = result
        .pointer("/content/0/text")
        .and_then(Value::as_str)
        .ok_or(RoomsError::InvalidResponse)?;
    let body: Value = serde_json::from_str(text).map_err(|_| RoomsError::InvalidResponse)?;
    match body.get("ok").and_then(Value::as_bool) {
        Some(true) if !is_error => Ok(body.get("value").cloned().unwrap_or(Value::Null)),
        Some(false) => {
            let code = body
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let retryable = body
                .get("retryable")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if code == "service_unavailable" {
                Err(RoomsError::ServiceUnavailable)
            } else {
                Err(RoomsError::HubRejected { code, retryable })
            }
        }
        _ => Err(RoomsError::InvalidResponse),
    }
}

struct ProcessTransport {
    child: Child,
    writes: Sender<String>,
    lines: Receiver<Result<String, RoomsError>>,
    stop: Arc<Mutex<bool>>,
}

impl ProcessTransport {
    fn spawn(
        node: &Path,
        connector: &Path,
        state_root: &Path,
        role: ConnectorRole,
    ) -> Result<Self, RoomsError> {
        let mut command = Command::new(node);
        command
            .arg(connector)
            .arg(state_root)
            .arg(role.as_str())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::git_control::hide_console(&mut command);
        let mut child = command.spawn().map_err(|_| RoomsError::ProcessExited)?;
        let mut stdin = child.stdin.take().ok_or(RoomsError::ProcessExited)?;
        let stdout = child.stdout.take().ok_or(RoomsError::ProcessExited)?;
        let stderr = child.stderr.take();
        let stop = Arc::new(Mutex::new(false));
        let (tx, lines) = mpsc::channel();
        let stop_reader = Arc::clone(&stop);
        thread::spawn(move || read_stdout_lines(stdout, tx, stop_reader));
        // A stalled connector stops draining stdin; writing here keeps the caller's timeout honest.
        let (writes, pending) = mpsc::channel::<String>();
        thread::spawn(move || {
            for line in pending {
                let written = stdin
                    .write_all(line.as_bytes())
                    .and_then(|()| stdin.write_all(b"\n"))
                    .and_then(|()| stdin.flush());
                if written.is_err() {
                    break;
                }
            }
        });
        if let Some(stderr) = stderr {
            let stop_err = Arc::clone(&stop);
            thread::spawn(move || discard_stderr(stderr, stop_err));
        }
        Ok(Self {
            child,
            writes,
            lines,
            stop,
        })
    }
}

impl LineTransport for ProcessTransport {
    fn write_line(&mut self, line: &str) -> Result<(), RoomsError> {
        self.writes
            .send(line.to_owned())
            .map_err(|_| RoomsError::ProcessExited)
    }

    fn read_line(&mut self, timeout: Duration) -> Result<String, RoomsError> {
        match self.lines.recv_timeout(timeout) {
            Ok(Ok(line)) => Ok(line),
            Ok(Err(error)) => Err(error),
            Err(RecvTimeoutError::Timeout) => Err(RoomsError::Timeout),
            Err(RecvTimeoutError::Disconnected) => Err(RoomsError::ProcessExited),
        }
    }

    fn shutdown(&mut self) {
        let already_stopped = self
            .stop
            .lock()
            .map(|mut stop| {
                let was = *stop;
                *stop = true;
                was
            })
            .unwrap_or(true);
        if already_stopped {
            return;
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for ProcessTransport {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn read_stdout_lines<R: Read + Send + 'static>(
    stdout: R,
    tx: Sender<Result<String, RoomsError>>,
    stop: Arc<Mutex<bool>>,
) {
    let mut reader = BufReader::new(stdout);
    loop {
        if stop.lock().map(|flag| *flag).unwrap_or(true) {
            break;
        }
        match read_capped_line(&mut reader, MAX_LINE_BYTES) {
            Ok(Some(line)) => {
                if tx.send(Ok(line)).is_err() {
                    break;
                }
            }
            Ok(None) => {
                let _ = tx.send(Err(RoomsError::ProcessExited));
                break;
            }
            Err(error) => {
                let _ = tx.send(Err(error));
                break;
            }
        }
    }
}

fn discard_stderr<R: Read>(stderr: R, stop: Arc<Mutex<bool>>) {
    let mut reader = BufReader::new(stderr);
    let mut buf = [0u8; 4096];
    while !stop.lock().map(|flag| *flag).unwrap_or(true) {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
    }
}

fn read_capped_line<R: BufRead>(reader: &mut R, max: usize) -> Result<Option<String>, RoomsError> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().map_err(|_| RoomsError::ProcessExited)?;
        if available.is_empty() {
            return if buf.is_empty() {
                Ok(None)
            } else {
                Err(RoomsError::ProcessExited)
            };
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            buf.extend_from_slice(&available[..=pos]);
            reader.consume(pos + 1);
            if buf.len() > max + 1 {
                return Err(RoomsError::InvalidResponse);
            }
            if buf.last() == Some(&b'\n') {
                buf.pop();
            }
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            let line = String::from_utf8(buf).map_err(|_| RoomsError::InvalidResponse)?;
            return Ok(Some(line));
        }
        if buf.len() + available.len() > max {
            return Err(RoomsError::InvalidResponse);
        }
        buf.extend_from_slice(available);
        let consumed = available.len();
        reader.consume(consumed);
    }
}

#[cfg(test)]
mod rooms_tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex as StdMutex;

    struct PipeTransport {
        to_server: Sender<String>,
        from_server: Receiver<Result<String, RoomsError>>,
        closed: Arc<StdMutex<bool>>,
    }

    impl LineTransport for PipeTransport {
        fn write_line(&mut self, line: &str) -> Result<(), RoomsError> {
            if *self.closed.lock().unwrap() {
                return Err(RoomsError::ProcessExited);
            }
            self.to_server
                .send(line.to_owned())
                .map_err(|_| RoomsError::ProcessExited)
        }

        fn read_line(&mut self, timeout: Duration) -> Result<String, RoomsError> {
            match self.from_server.recv_timeout(timeout) {
                Ok(Ok(line)) => Ok(line),
                Ok(Err(error)) => Err(error),
                Err(RecvTimeoutError::Timeout) => Err(RoomsError::Timeout),
                Err(RecvTimeoutError::Disconnected) => Err(RoomsError::ProcessExited),
            }
        }

        fn shutdown(&mut self) {
            *self.closed.lock().unwrap() = true;
        }
    }

    #[derive(Clone)]
    enum Behavior {
        OkValue(Value),
        HubError {
            code: &'static str,
            message: &'static str,
            retryable: bool,
        },
        IsErrorText(&'static str),
        WrongIdThenOk(Value),
        RequestWithSameId(Value),
        DelayThen(Duration, Box<Behavior>),
        ExitProcess,
        EchoRequestId,
        /// Pretend the reader hit the 2 MiB line cap.
        LineTooLarge,
    }

    fn tool_result_line(id: u64, body: Value) -> String {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "content": [{ "type": "text", "text": body.to_string() }]
            }
        })
        .to_string()
    }

    fn tool_is_error_line(id: u64, text: &str) -> String {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "content": [{ "type": "text", "text": text }],
                "isError": true
            }
        })
        .to_string()
    }

    fn apply_behavior(
        tx: &Sender<Result<String, RoomsError>>,
        id: u64,
        behavior: Behavior,
        last_request_id: &str,
    ) -> bool {
        match behavior {
            Behavior::OkValue(value) => {
                let _ = tx.send(Ok(tool_result_line(
                    id,
                    json!({ "ok": true, "value": value }),
                )));
                true
            }
            Behavior::HubError {
                code,
                message,
                retryable,
            } => {
                let _ = tx.send(Ok(tool_result_line(
                    id,
                    json!({
                        "ok": false,
                        "code": code,
                        "message": message,
                        "retryable": retryable
                    }),
                )));
                true
            }
            Behavior::IsErrorText(text) => {
                let _ = tx.send(Ok(tool_is_error_line(id, text)));
                true
            }
            Behavior::WrongIdThenOk(value) => {
                let _ = tx.send(Ok(tool_result_line(
                    id.wrapping_add(99),
                    json!({ "ok": true, "value": { "noise": true } }),
                )));
                let _ = tx.send(Ok(tool_result_line(
                    id,
                    json!({ "ok": true, "value": value }),
                )));
                true
            }
            Behavior::RequestWithSameId(value) => {
                let ping = json!({ "jsonrpc": "2.0", "id": id, "method": "ping" });
                let _ = tx.send(Ok(ping.to_string()));
                apply_behavior(tx, id, Behavior::OkValue(value), last_request_id)
            }
            Behavior::DelayThen(delay, next) => {
                thread::sleep(delay);
                apply_behavior(tx, id, *next, last_request_id)
            }
            Behavior::ExitProcess => {
                let _ = tx.send(Err(RoomsError::ProcessExited));
                false
            }
            Behavior::EchoRequestId => {
                let _ = tx.send(Ok(tool_result_line(
                    id,
                    json!({
                        "ok": true,
                        "value": { "echoRequestId": last_request_id }
                    }),
                )));
                true
            }
            Behavior::LineTooLarge => {
                let _ = tx.send(Err(RoomsError::InvalidResponse));
                true
            }
        }
    }

    fn open_client(
        behaviors: Vec<Behavior>,
        timeout: Duration,
    ) -> (RoomsClient, Arc<StdMutex<Vec<Value>>>, Arc<AtomicUsize>) {
        let captured = Arc::new(StdMutex::new(Vec::new()));
        let queue = Arc::new(StdMutex::new(VecDeque::from(behaviors)));
        let starts = Arc::new(AtomicUsize::new(0));
        let captured_f = Arc::clone(&captured);
        let queue_f = Arc::clone(&queue);
        let starts_f = Arc::clone(&starts);
        let client = RoomsClient::with_factory(
            Box::new(move || {
                starts_f.fetch_add(1, Ordering::SeqCst);
                let (to_server_tx, to_server_rx) = mpsc::channel::<String>();
                let (from_server_tx, from_server_rx) =
                    mpsc::channel::<Result<String, RoomsError>>();
                let closed = Arc::new(StdMutex::new(false));
                let closed_s = Arc::clone(&closed);
                let captured_s = Arc::clone(&captured_f);
                let queue_s = Arc::clone(&queue_f);
                thread::spawn(move || {
                    let mut ready = false;
                    while !*closed_s.lock().unwrap() {
                        let line = match to_server_rx.recv_timeout(Duration::from_millis(250)) {
                            Ok(line) => line,
                            Err(_) => continue,
                        };
                        let Ok(message) = serde_json::from_str::<Value>(&line) else {
                            continue;
                        };
                        let method = message.get("method").and_then(Value::as_str).unwrap_or("");
                        if method == "notifications/initialized" {
                            ready = true;
                            continue;
                        }
                        let Some(id) = message_id(&message) else {
                            continue;
                        };
                        if method == "initialize" {
                            let _ = from_server_tx.send(Ok(json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "protocolVersion": PROTOCOL_VERSION,
                                    "capabilities": {},
                                    "serverInfo": { "name": "fake", "version": "1" }
                                }
                            })
                            .to_string()));
                            continue;
                        }
                        if method != "tools/call" || !ready {
                            let _ = from_server_tx.send(Ok(json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32601, "message": "unexpected" }
                            })
                            .to_string()));
                            continue;
                        }
                        let name = message
                            .pointer("/params/name")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        let arguments = message
                            .pointer("/params/arguments")
                            .cloned()
                            .unwrap_or(Value::Null);
                        let request_id = arguments
                            .get("requestId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        captured_s
                            .lock()
                            .unwrap()
                            .push(json!({ "name": name, "arguments": arguments }));
                        let behavior = queue_s.lock().unwrap().pop_front();
                        let Some(behavior) = behavior else {
                            let _ = from_server_tx
                                .send(Ok(tool_result_line(id, json!({ "ok": true, "value": {} }))));
                            continue;
                        };
                        if !apply_behavior(&from_server_tx, id, behavior, &request_id) {
                            break;
                        }
                    }
                });
                Ok(Box::new(PipeTransport {
                    to_server: to_server_tx,
                    from_server: from_server_rx,
                    closed,
                }) as Box<dyn LineTransport>)
            }),
            ConnectorRole::Master,
            timeout,
        );
        (client, captured, starts)
    }

    #[test]
    fn starts_and_runs_five_operations() {
        let room = json!({ "room": { "id": "room-1" } });
        let message = json!({ "message": { "id": "msg-1" } });
        let read = json!({
            "messages": [{
                "kind": "notice",
                "text": "hello",
                "id": "msg-1",
                "roomId": "room-1",
                "senderId": "s1",
                "sequence": 1,
                "createdAt": "2026-01-01T00:00:00Z",
                "recipientId": "r1",
                "unknownField": true
            }],
            "hasMore": false
        });
        let (mut client, captured, starts) = open_client(
            vec![
                Behavior::OkValue(room),
                Behavior::OkValue(json!({})),
                Behavior::OkValue(message),
                Behavior::OkValue(read),
                Behavior::OkValue(json!({})),
            ],
            Duration::from_secs(5),
        );

        assert_eq!(client.create_room("req-a", "demo").unwrap(), "room-1");
        client
            .join_room("room-1", JoinRuntime::Grok, "sess-1")
            .unwrap();
        assert_eq!(
            client
                .send(
                    "room-1",
                    "req-b",
                    ConnectorRole::Slave,
                    MessageContent::Notice {
                        text: "hello".into()
                    }
                )
                .unwrap(),
            "msg-1"
        );
        let read = client.read("room-1").unwrap();
        assert_eq!(read.messages.len(), 1);
        assert_eq!(read.messages[0].id, "msg-1");
        assert!(!read.has_more);
        client.ack("room-1", "msg-1").unwrap();
        assert_eq!(starts.load(Ordering::SeqCst), 1);

        let names: Vec<String> = captured
            .lock()
            .unwrap()
            .iter()
            .map(|item| item["name"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(
            names,
            vec![
                "create_room",
                "join_room",
                "send_message",
                "read_messages",
                "ack_message"
            ]
        );
    }

    #[test]
    fn hub_error_with_and_without_retryable() {
        let (mut client, _, _) = open_client(
            vec![
                Behavior::HubError {
                    code: "service_unavailable",
                    message: "SECRET_HUB_TEXT",
                    retryable: true,
                },
                Behavior::HubError {
                    code: "forbidden",
                    message: "SECRET_HUB_TEXT",
                    retryable: false,
                },
            ],
            Duration::from_secs(5),
        );
        assert_eq!(
            client.create_room("r1", "n").unwrap_err(),
            RoomsError::ServiceUnavailable
        );
        let err = client.create_room("r2", "n").unwrap_err();
        assert_eq!(
            err,
            RoomsError::HubRejected {
                code: "forbidden".into(),
                retryable: false
            }
        );
        assert!(!err.to_string().contains("SECRET_HUB_TEXT"));
    }

    #[test]
    fn is_error_plain_text_is_invalid_response() {
        let (mut client, _, _) = open_client(
            vec![Behavior::IsErrorText("SECRET_PLAIN")],
            Duration::from_secs(5),
        );
        let err = client.create_room("r", "n").unwrap_err();
        assert_eq!(err, RoomsError::InvalidResponse);
        assert!(!err.to_string().contains("SECRET_PLAIN"));
        assert!(!format!("{err:?}").contains("SECRET_PLAIN"));
    }

    #[test]
    fn hub_unavailable_is_recognised_when_sent_as_is_error() {
        let body = r#"{"ok":false,"code":"service_unavailable","message":"x","retryable":true}"#;
        let (mut client, _, starts) = open_client(
            vec![Behavior::IsErrorText(body), Behavior::IsErrorText(body)],
            Duration::from_secs(5),
        );
        for _ in 0..2 {
            assert_eq!(
                client.read("room").unwrap_err(),
                RoomsError::ServiceUnavailable
            );
        }
        assert_eq!(starts.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn ignores_wrong_response_id() {
        let (mut client, _, _) = open_client(
            vec![Behavior::WrongIdThenOk(
                json!({ "room": { "id": "room-x" } }),
            )],
            Duration::from_secs(5),
        );
        assert_eq!(client.create_room("r", "n").unwrap(), "room-x");
    }

    #[test]
    fn timeout_and_late_response_do_not_poison_next_call() {
        let (mut client, _, _) = open_client(
            vec![
                Behavior::DelayThen(
                    Duration::from_millis(900),
                    Box::new(Behavior::OkValue(json!({ "room": { "id": "late" } }))),
                ),
                Behavior::OkValue(json!({ "room": { "id": "next" } })),
            ],
            Duration::from_millis(500),
        );
        assert_eq!(
            client.create_room("r1", "n").unwrap_err(),
            RoomsError::Timeout
        );
        // Give the late reply time to arrive and be discarded by id mismatch on the next wait.
        thread::sleep(Duration::from_millis(600));
        client.timeout = Duration::from_secs(5);
        assert_eq!(client.create_room("r2", "n").unwrap(), "next");
    }

    #[test]
    fn repeated_timeouts_replace_the_connector() {
        let slow = || {
            Behavior::DelayThen(
                Duration::from_millis(900),
                Box::new(Behavior::OkValue(json!({}))),
            )
        };
        let (mut client, _, starts) = open_client(
            vec![
                slow(),
                slow(),
                Behavior::OkValue(json!({ "room": { "id": "fresh" } })),
            ],
            Duration::from_secs(5),
        );
        client.ack("room", "warm-up").unwrap_or_default();
        assert_eq!(starts.load(Ordering::SeqCst), 1);
        client.timeout = Duration::from_millis(100);
        for _ in 0..2 {
            assert_eq!(client.ack("room", "m").unwrap_err(), RoomsError::Timeout);
        }
        client.timeout = Duration::from_secs(5);
        assert_eq!(client.create_room("r", "n").unwrap(), "fresh");
        assert_eq!(starts.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_request_from_the_connector_is_not_taken_as_the_reply() {
        let (mut client, _, _) = open_client(
            vec![Behavior::RequestWithSameId(
                json!({ "room": { "id": "real" } }),
            )],
            Duration::from_secs(5),
        );
        assert_eq!(client.create_room("r", "n").unwrap(), "real");
    }

    #[test]
    fn process_exit_returns_error_and_next_call_restarts_once() {
        let (mut client, _, starts) = open_client(
            vec![
                Behavior::ExitProcess,
                Behavior::OkValue(json!({ "room": { "id": "after-restart" } })),
            ],
            Duration::from_secs(5),
        );
        assert_eq!(
            client.create_room("r1", "n").unwrap_err(),
            RoomsError::ProcessExited
        );
        assert_eq!(starts.load(Ordering::SeqCst), 1);
        assert_eq!(client.create_room("r2", "n").unwrap(), "after-restart");
        assert_eq!(starts.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn request_id_is_passed_through_unchanged() {
        let (mut client, captured, _) = open_client(
            vec![Behavior::EchoRequestId, Behavior::EchoRequestId],
            Duration::from_secs(5),
        );
        let first = client
            .call_tool(
                "send_message",
                json!({ "requestId": "same-id", "roomId": "r" }),
            )
            .unwrap();
        let second = client
            .call_tool(
                "send_message",
                json!({ "requestId": "same-id", "roomId": "r" }),
            )
            .unwrap();
        assert_eq!(first["echoRequestId"], "same-id");
        assert_eq!(second["echoRequestId"], "same-id");
        let ids: Vec<_> = captured
            .lock()
            .unwrap()
            .iter()
            .map(|item| item["arguments"]["requestId"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ids, vec!["same-id", "same-id"]);
    }

    #[test]
    fn oversized_line_is_invalid_response() {
        let (mut client, _, starts) = open_client(
            vec![
                Behavior::LineTooLarge,
                Behavior::OkValue(json!({ "room": { "id": "after" } })),
            ],
            Duration::from_secs(5),
        );
        assert_eq!(
            client.create_room("r", "n").unwrap_err(),
            RoomsError::InvalidResponse
        );
        assert_eq!(client.create_room("r", "n").unwrap(), "after");
        assert_eq!(starts.load(Ordering::SeqCst), 2);

        let mut input = "x".repeat(MAX_LINE_BYTES + 8);
        input.push('\n');
        let mut reader = BufReader::new(input.as_bytes());
        assert_eq!(
            read_capped_line(&mut reader, MAX_LINE_BYTES).unwrap_err(),
            RoomsError::InvalidResponse
        );
    }

    #[test]
    fn message_text_never_appears_in_error_display() {
        let secret = "UNIQUE_MESSAGE_BODY_DO_NOT_LEAK";
        let (mut client, _, _) = open_client(
            vec![Behavior::HubError {
                code: "invalid_request",
                message: secret,
                retryable: false,
            }],
            Duration::from_secs(5),
        );
        let err = client
            .send(
                "room",
                "req",
                ConnectorRole::Slave,
                MessageContent::Question {
                    text: secret.into(),
                },
            )
            .unwrap_err();
        let shown = format!("{err} {err:?}");
        assert!(!shown.contains(secret));
    }

    /// Live Hub smoke test. Set `ONETHO_TEST_OAL_CONNECTOR` and `ONETHO_TEST_OAL_STATE_ROOT`.
    #[test]
    #[ignore]
    fn live_hub_round_trip() {
        let connector = std::env::var_os("ONETHO_TEST_OAL_CONNECTOR")
            .map(PathBuf::from)
            .expect("ONETHO_TEST_OAL_CONNECTOR");
        let state_root = std::env::var_os("ONETHO_TEST_OAL_STATE_ROOT")
            .map(PathBuf::from)
            .expect("ONETHO_TEST_OAL_STATE_ROOT");
        let node = which::which("node").expect("node");
        let run = nanoid::nanoid!(8);

        let mut master =
            RoomsClient::connect(&node, &connector, &state_root, ConnectorRole::Master);
        let mut slave = RoomsClient::connect(&node, &connector, &state_root, ConnectorRole::Slave);

        let room_id = master
            .create_room(&format!("live-req-1-{run}"), "onetho-rooms-live")
            .expect("create_room");
        master
            .join_room(&room_id, JoinRuntime::Grok, "master-sess")
            .expect("master join");
        slave
            .join_room(&room_id, JoinRuntime::Grok, "slave-sess")
            .expect("slave join");

        let notice_id = master
            .send(
                &room_id,
                &format!("live-notice-{run}"),
                ConnectorRole::Slave,
                MessageContent::Notice {
                    text: "ping".into(),
                },
            )
            .expect("notice");
        let pending = slave.read(&room_id).expect("slave read notice");
        assert!(pending.messages.iter().any(|m| m.id == notice_id));
        slave.ack(&room_id, &notice_id).expect("ack notice");

        let question_id = slave
            .send(
                &room_id,
                &format!("live-q-{run}"),
                ConnectorRole::Master,
                MessageContent::Question {
                    text: "colour?".into(),
                },
            )
            .expect("question");
        let asked = master.read(&room_id).expect("master read question");
        assert!(asked.messages.iter().any(|m| m.id == question_id));
        let reply_id = master
            .send(
                &room_id,
                &format!("live-r-{run}"),
                ConnectorRole::Slave,
                MessageContent::Reply {
                    text: "blue".into(),
                    in_reply_to: question_id.clone(),
                },
            )
            .expect("reply");
        master.ack(&room_id, &question_id).expect("ack question");
        let replied = slave.read(&room_id).expect("slave read reply");
        assert!(replied.messages.iter().any(|m| m.id == reply_id));
        slave.ack(&room_id, &reply_id).expect("ack reply");

        let left_master = master.read(&room_id).expect("master final read");
        let left_slave = slave.read(&room_id).expect("slave final read");
        assert!(left_master.messages.is_empty());
        assert!(left_slave.messages.is_empty());
    }

    /// Same variables as the round trip, with that Hub stopped.
    #[test]
    #[ignore]
    fn live_hub_down_is_service_unavailable() {
        let connector = std::env::var_os("ONETHO_TEST_OAL_CONNECTOR").expect("connector");
        let state_root = std::env::var_os("ONETHO_TEST_OAL_STATE_ROOT").expect("state root");
        let node = which::which("node").expect("node");
        let mut slave = RoomsClient::connect(node, connector, state_root, ConnectorRole::Slave);
        assert_eq!(
            slave
                .read("00000000-0000-4000-8000-000000000000")
                .unwrap_err(),
            RoomsError::ServiceUnavailable
        );
    }
}
