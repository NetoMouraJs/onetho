//! `worker-ask`: asks the planner a question and waits for the answer.
//! Claude and Grok run it in the foreground. Port and token come from the same variables as
//! `worker-hook`. Without them the command refuses and asks nothing.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

pub const SUBCOMMAND: &str = "worker-ask";
const PORT_ENV: &str = "ONETHO_WORKER_HOOK_PORT";
const TOKEN_ENV: &str = "ONETHO_WORKER_HOOK_TOKEN";
const WAIT: Duration = Duration::from_secs(9 * 60);
const SILENCE: Duration = Duration::from_secs(45);
const KEEP_WAITING: &str =
    "No answer yet. Run worker-ask again, without a question, to keep waiting.";
const CLOSED: &str = "Onetho closed or stopped responding.";
const MISSING: &str = "The worker variables are not set.";
const REFUSED: &str = "The worker token was refused.";
const GONE: &str = "The question is closed, or another worker-ask is waiting for its answer.";
/// Above the core's own limit, so a long question is refused there with the reason.
const INPUT_LIMIT: u64 = 64 * 1024;

/// An answer and the id of the question it belongs to, or nothing yet.
#[derive(Debug, PartialEq, Eq)]
enum Reply {
    Answer { question_id: String, text: String },
    KeepWaiting,
}

/// Runs the ask when the process was started as one, before anything of the app starts.
pub fn run_if_requested() -> Option<i32> {
    let mut args = std::env::args();
    let _ = args.next();
    if args.next().as_deref() != Some(SUBCOMMAND) {
        return None;
    }
    let question = match args.next() {
        None => None,
        Some(flag) if flag == "-" => match read_stdin() {
            Ok(text) => Some(text),
            Err(line) => {
                print(line);
                return Some(1);
            }
        },
        Some(text) => Some(text),
    };
    let port = std::env::var(PORT_ENV).ok();
    let token = std::env::var(TOKEN_ENV).ok();
    Some(run(
        port.as_deref(),
        token.as_deref(),
        question.as_deref(),
        WAIT,
        SILENCE,
    ))
}

/// Whether the shell took the line.
fn print(line: &str) -> bool {
    let mut stdout = std::io::stdout();
    writeln!(stdout, "{line}")
        .and_then(|()| stdout.flush())
        .is_ok()
}

fn read_stdin() -> Result<String, &'static str> {
    let mut text = String::new();
    std::io::stdin()
        .take(INPUT_LIMIT)
        .read_to_string(&mut text)
        .map_err(|_| "The question could not be read.")?;
    Ok(text)
}

fn run(
    port: Option<&str>,
    token: Option<&str>,
    question: Option<&str>,
    wait: Duration,
    silence: Duration,
) -> i32 {
    let Some((port, token)) = configured(port, token) else {
        print(MISSING);
        return 1;
    };
    match ask(port, &token, question, wait, silence) {
        Ok(Reply::Answer { question_id, text }) => {
            // Until this arrives Onetho keeps the answer, so a command its shell has killed loses
            // nothing.
            if print(&text) {
                confirm(port, &token, &question_id);
            }
            0
        }
        Ok(Reply::KeepWaiting) => {
            print(KEEP_WAITING);
            0
        }
        Err(line) => {
            print(&line);
            1
        }
    }
}

fn configured(port: Option<&str>, token: Option<&str>) -> Option<(u16, String)> {
    let port = port?.parse().ok()?;
    let token = token.filter(|token| !token.is_empty())?;
    Some((port, token.to_string()))
}

/// An answer left unconfirmed is given again, so a confirmation that fails is repeated.
fn confirm(port: u16, token: &str, question_id: &str) {
    let body = serde_json::json!({ "received": question_id });
    for _ in 0..3 {
        let reply = send(port, token, &body).and_then(|mut stream| {
            stream.set_read_timeout(Some(Duration::from_secs(2)))?;
            stream.read(&mut [0_u8; 64])
        });
        if matches!(reply, Ok(read) if read > 0) {
            return;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn send(port: u16, token: &str, body: &serde_json::Value) -> std::io::Result<TcpStream> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2))?;
    let body = body.to_string();
    let head = format!(
        "POST /worker-ask HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Onetho-Job: {token}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body.as_bytes())?;
    Ok(stream)
}

fn ask(
    port: u16,
    token: &str,
    question: Option<&str>,
    wait: Duration,
    silence: Duration,
) -> Result<Reply, String> {
    let body = match question {
        Some(question) => serde_json::json!({ "question": question }),
        None => serde_json::json!({}),
    };
    let mut stream = send(port, token, &body).map_err(|_| CLOSED.to_string())?;
    let deadline = Instant::now() + wait;
    let mut raw = Vec::new();
    let mut buf = [0_u8; 512];
    let header_end = loop {
        if let Some(end) = find_header_end(&raw) {
            break end;
        }
        let Some(left) = remaining(deadline, silence) else {
            return Ok(Reply::KeepWaiting);
        };
        stream
            .set_read_timeout(Some(left))
            .map_err(|_| CLOSED.to_string())?;
        match stream.read(&mut buf) {
            Ok(0) => return Err(CLOSED.into()),
            Ok(read) => raw.extend_from_slice(&buf[..read]),
            // A read can give up a moment early, so the clock cannot tell which limit ended it.
            Err(_) if left < silence => return Ok(Reply::KeepWaiting),
            Err(_) => return Err(CLOSED.into()),
        }
    };
    let header = std::str::from_utf8(&raw[..header_end]).map_err(|_| CLOSED.to_string())?;
    let status = header
        .split("\r\n")
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("");
    if status == "401" {
        return Err(REFUSED.into());
    }
    let mut pending = raw[header_end + 4..].to_vec();
    if status != "200" {
        let line = read_refusal(&mut stream, &mut pending, silence)?;
        return Err(line);
    }
    loop {
        if let Some(answer) = take_answer(&mut pending)? {
            return Ok(answer);
        }
        let Some(left) = remaining(deadline, silence) else {
            return Ok(Reply::KeepWaiting);
        };
        stream
            .set_read_timeout(Some(left))
            .map_err(|_| CLOSED.to_string())?;
        match stream.read(&mut buf) {
            Ok(0) => return Err(CLOSED.into()),
            Ok(read) => pending.extend_from_slice(&buf[..read]),
            Err(_) if left < silence => return Ok(Reply::KeepWaiting),
            Err(_) => return Err(CLOSED.into()),
        }
    }
}

fn remaining(deadline: Instant, silence: Duration) -> Option<Duration> {
    let until_deadline = deadline.saturating_duration_since(Instant::now());
    if until_deadline.is_zero() {
        return None;
    }
    Some(silence.min(until_deadline).max(Duration::from_millis(1)))
}

fn read_refusal(
    stream: &mut TcpStream,
    pending: &mut Vec<u8>,
    silence: Duration,
) -> Result<String, String> {
    let mut buf = [0_u8; 256];
    let started = Instant::now();
    loop {
        if let Some(at) = pending.iter().position(|byte| *byte == b'\n') {
            let line = String::from_utf8_lossy(&pending[..at]).trim().to_string();
            if !line.is_empty() {
                return Ok(line);
            }
        }
        if started.elapsed() >= silence {
            return Err(CLOSED.into());
        }
        stream
            .set_read_timeout(Some(silence.saturating_sub(started.elapsed())))
            .map_err(|_| CLOSED.to_string())?;
        match stream.read(&mut buf) {
            Ok(0) => {
                let line = String::from_utf8_lossy(pending).trim().to_string();
                return if line.is_empty() {
                    Err(CLOSED.into())
                } else {
                    Ok(line)
                };
            }
            Ok(read) => pending.extend_from_slice(&buf[..read]),
            Err(_) => return Err(CLOSED.into()),
        }
    }
}

/// Heartbeats are `alive` lines and `gone` closes the question. The answer is
/// `answer <bytes> <question id>` and then exactly those bytes.
fn take_answer(pending: &mut Vec<u8>) -> Result<Option<Reply>, String> {
    loop {
        let Some(at) = pending.iter().position(|byte| *byte == b'\n') else {
            return Ok(None);
        };
        let line = String::from_utf8(pending[..at].to_vec()).map_err(|_| CLOSED.to_string())?;
        let line = line.trim_end_matches('\r').to_string();
        if line == "alive" {
            pending.drain(..=at);
            continue;
        }
        if line == "gone" {
            return Err(GONE.into());
        }
        let Some((length, question_id)) = line
            .strip_prefix("answer ")
            .and_then(|rest| rest.split_once(' '))
            .and_then(|(length, id)| Some((length.parse::<usize>().ok()?, id.to_string())))
        else {
            return Err(CLOSED.into());
        };
        if pending.len() < at + 1 + length {
            return Ok(None);
        }
        let bytes = pending[at + 1..at + 1 + length].to_vec();
        pending.drain(..at + 1 + length);
        let text = String::from_utf8(bytes).map_err(|_| CLOSED.to_string())?;
        return Ok(Some(Reply::Answer { question_id, text }));
    }
}

fn find_header_end(raw: &[u8]) -> Option<usize> {
    raw.windows(4).position(|window| window == b"\r\n\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    fn serve(reply: impl FnOnce(TcpStream) + Send + 'static) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut raw = Vec::new();
            let mut buf = [0_u8; 512];
            loop {
                let read = stream.read(&mut buf).unwrap_or(0);
                if read == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..read]);
                let Some(end) = find_header_end(&raw) else {
                    continue;
                };
                let header = String::from_utf8_lossy(&raw[..end]);
                let length = header
                    .lines()
                    .find_map(|line| line.strip_prefix("Content-Length: "))
                    .and_then(|value| value.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if raw.len() >= end + 4 + length {
                    break;
                }
            }
            reply(stream);
        });
        port
    }

    fn ok_answer(text: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nalive\nanswer {} q-1\n{text}",
            text.len()
        )
    }

    fn answered(text: &str) -> Reply {
        Reply::Answer {
            question_id: "q-1".into(),
            text: text.into(),
        }
    }

    #[test]
    fn missing_variables_refuse_the_ask() {
        assert_eq!(run(None, Some("token"), Some("why"), WAIT, SILENCE), 1);
        assert!(configured(None, Some("token")).is_none());
    }

    #[test]
    fn an_answer_is_printed_alone() {
        let port = serve(|mut stream| {
            let _ = stream.write_all(ok_answer("use the second folder").as_bytes());
        });
        let answer = ask(
            port,
            "token",
            Some("which folder?"),
            Duration::from_secs(2),
            Duration::from_secs(2),
        )
        .expect("answer");
        assert_eq!(answer, answered("use the second folder"));
    }

    #[test]
    fn waiting_again_collects_an_answer_already_given() {
        let port = serve(|mut stream| {
            let _ = stream.write_all(ok_answer("already decided").as_bytes());
        });
        let answer = ask(
            port,
            "token",
            None,
            Duration::from_secs(2),
            Duration::from_secs(2),
        )
        .expect("answer");
        assert_eq!(answer, answered("already decided"));
    }

    #[test]
    fn no_open_question_is_one_line() {
        let port = serve(|mut stream| {
            let _ = stream.write_all(
                b"HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\nNo question is open.\n",
            );
        });
        let error = ask(
            port,
            "token",
            None,
            Duration::from_secs(2),
            Duration::from_secs(2),
        )
        .expect_err("refused");
        assert_eq!(error, "No question is open.");
    }

    #[test]
    fn a_printed_answer_is_confirmed() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port().to_string();
        let server = thread::spawn(move || {
            let mut buf = [0_u8; 1024];
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut buf);
            let _ = stream.write_all(ok_answer("the second").as_bytes());
            // The first confirmation is dropped without a reply.
            drop(listener.accept().unwrap());
            let (mut stream, _) = listener.accept().unwrap();
            let mut raw = Vec::new();
            while !raw.ends_with(b"}") {
                let read = stream.read(&mut buf).unwrap();
                raw.extend_from_slice(&buf[..read]);
            }
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
            String::from_utf8(raw).unwrap()
        });
        let wait = Duration::from_secs(2);
        assert_eq!(
            run(Some(&port), Some("token"), Some("which?"), wait, wait),
            0
        );
        assert!(server.join().unwrap().ends_with(r#"{"received":"q-1"}"#));
    }

    #[test]
    fn a_question_that_closed_says_so() {
        let port = serve(|mut stream| {
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\ngone\n");
        });
        let wait = Duration::from_secs(2);
        assert_eq!(ask(port, "token", None, wait, wait), Err(GONE.into()));
    }

    #[test]
    fn a_refused_token_fails() {
        let port = serve(|mut stream| {
            let _ = stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        });
        let error = ask(
            port,
            "token",
            Some("why"),
            Duration::from_secs(2),
            Duration::from_secs(2),
        )
        .expect_err("refused");
        assert_eq!(error, REFUSED);
    }

    #[test]
    fn a_closed_port_fails() {
        let error = ask(
            1,
            "token",
            Some("why"),
            Duration::from_secs(2),
            Duration::from_secs(2),
        )
        .expect_err("closed");
        assert_eq!(error, CLOSED);
    }

    #[test]
    fn run_returns_zero_for_an_answer_and_one_for_a_refusal() {
        let port = serve(|mut stream| {
            let _ = stream.write_all(ok_answer("use the second folder").as_bytes());
        });
        assert_eq!(
            run(
                Some(&port.to_string()),
                Some("token"),
                Some("which folder?"),
                Duration::from_secs(2),
                Duration::from_secs(2),
            ),
            0
        );
        let port = serve(|mut stream| {
            let _ = stream.write_all(
                b"HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\nNo question is open.\n",
            );
        });
        assert_eq!(
            run(
                Some(&port.to_string()),
                Some("token"),
                None,
                Duration::from_secs(2),
                Duration::from_secs(2),
            ),
            1
        );
    }

    #[test]
    fn a_wait_that_runs_out_asks_to_wait_again() {
        let port = serve(|mut stream| {
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nalive\n");
            thread::sleep(Duration::from_millis(400));
        });
        let answer = ask(
            port,
            "token",
            Some("why"),
            Duration::from_millis(150),
            Duration::from_secs(2),
        )
        .expect("keep waiting");
        assert_eq!(answer, Reply::KeepWaiting);
    }
}
