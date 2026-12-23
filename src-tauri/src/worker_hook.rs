//! `worker-hook`: asks the local listener whether the orchestrator left a message for this worker.
//! Claude and Grok run it from a `PostToolUse` hook. Without the worker variables it exits at once,
//! because the same hook file is also loaded by the person's own sessions.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

pub const SUBCOMMAND: &str = "worker-hook";
const INPUT_LIMIT: u64 = 1024 * 1024;
const TOTAL_LIMIT: Duration = Duration::from_secs(2);
const PORT_ENV: &str = "ONETHO_WORKER_HOOK_PORT";
const TOKEN_ENV: &str = "ONETHO_WORKER_HOOK_TOKEN";

fn configured(port: Option<&str>, token: Option<&str>) -> Option<(u16, String)> {
    let port = port?.parse().ok()?;
    let token = token.filter(|token| !token.is_empty())?;
    Some((port, token.to_string()))
}

/// Runs the hook when the process was started as one, before anything of the app starts.
pub fn run_if_requested() -> Option<i32> {
    let mut args = std::env::args();
    let _ = args.next();
    if args.next().as_deref() != Some(SUBCOMMAND) {
        return None;
    }
    let Some((port, token)) = configured(
        std::env::var(PORT_ENV).ok().as_deref(),
        std::env::var(TOKEN_ENV).ok().as_deref(),
    ) else {
        return Some(0);
    };
    let mut input = Vec::new();
    let _ = std::io::stdin().take(INPUT_LIMIT).read_to_end(&mut input);
    if let Some(body) = ask(port, &token, &input) {
        let mut stdout = std::io::stdout();
        let _ = stdout.write_all(&body).and_then(|()| stdout.flush());
    }
    Some(0)
}

fn ask(port: u16, token: &str, body: &[u8]) -> Option<Vec<u8>> {
    let deadline = Instant::now() + TOTAL_LIMIT;
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, remaining(deadline)?).ok()?;
    stream.set_write_timeout(remaining(deadline)).ok()?;
    stream.set_read_timeout(remaining(deadline)).ok()?;
    let head = format!(
        "POST /worker-inbox HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Onetho-Job: {token}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).ok()?;
    stream.write_all(body).ok()?;
    read_response(&mut stream, deadline)
}

fn remaining(deadline: Instant) -> Option<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|left| !left.is_zero())
}

fn read_response(stream: &mut TcpStream, deadline: Instant) -> Option<Vec<u8>> {
    let mut raw = Vec::new();
    let mut buf = [0_u8; 1024];
    let header_end = loop {
        if let Some(end) = find_header_end(&raw) {
            break end;
        }
        stream.set_read_timeout(remaining(deadline)).ok()?;
        let read = stream.read(&mut buf).ok()?;
        if read == 0 {
            return None;
        }
        raw.extend_from_slice(&buf[..read]);
        if raw.len() > INPUT_LIMIT as usize + 4096 {
            return None;
        }
    };
    let header = std::str::from_utf8(&raw[..header_end]).ok()?;
    let mut lines = header.split("\r\n");
    let status = lines.next()?.split_whitespace().nth(1)?;
    if status != "200" {
        return None;
    }
    let length = lines.find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("content-length")
            .then(|| value.trim().parse::<usize>().ok())
            .flatten()
    })?;
    if length == 0 {
        return Some(Vec::new());
    }
    let mut body = raw[header_end + 4..].to_vec();
    while body.len() < length {
        stream.set_read_timeout(remaining(deadline)).ok()?;
        let read = stream.read(&mut buf).ok()?;
        if read == 0 {
            return None;
        }
        body.extend_from_slice(&buf[..read]);
    }
    body.truncate(length);
    Some(body)
}

fn find_header_end(raw: &[u8]) -> Option<usize> {
    raw.windows(4).position(|window| window == b"\r\n\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::thread;

    #[test]
    fn missing_variables_do_not_configure_the_hook() {
        assert!(configured(None, Some("token")).is_none());
        assert!(configured(Some("9123"), None).is_none());
        assert!(configured(Some("9123"), Some("")).is_none());
        assert_eq!(
            configured(Some("9123"), Some("token")),
            Some((9123, "token".into()))
        );
    }

    #[test]
    fn a_stopped_server_returns_nothing() {
        let started = Instant::now();
        assert!(ask(1, "token", b"{}").is_none());
        assert!(started.elapsed() < TOTAL_LIMIT + Duration::from_millis(500));
    }

    #[test]
    fn a_server_that_never_answers_returns_within_the_limit() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (ready, wait) = mpsc::channel();
        thread::spawn(move || {
            let _held = listener.accept();
            let _ = ready.send(());
            thread::park();
        });
        let started = Instant::now();
        assert!(ask(port, "token", b"{}").is_none());
        assert!(started.elapsed() < TOTAL_LIMIT + Duration::from_millis(500));
        let _ = wait.recv_timeout(Duration::from_secs(1));
    }

    #[test]
    fn a_200_body_is_read_through_content_length() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0_u8; 512];
            let _ = stream.read(&mut buf);
            let body = b"{\"ok\":true}";
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(reply.as_bytes());
            let _ = stream.write_all(body);
            let _ = stream.flush();
            // Keep the socket open until the client has read the body.
            let _ = stream.read(&mut buf);
        });
        assert_eq!(
            ask(port, "token", b"{}").as_deref(),
            Some(&b"{\"ok\":true}"[..])
        );
    }
}
