//! `worker-wait`: stays connected until a job of this planner finishes or blocks.
//! The planner runs it in the background. It prints job ids and states, never the report or the token.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

pub const SUBCOMMAND: &str = "worker-wait";
const SILENCE: Duration = Duration::from_secs(45);
const NOTHING: &str = "Nothing to wait for.";
const READ: &str = "Read the result with oc_check.";
const CLOSED: &str = "Onetho closed or stopped responding.";
const REFUSED: &str = "The wait token was refused.";

/// Runs the wait when the process was started as one, before anything of the app starts.
pub fn run_if_requested() -> Option<i32> {
    let mut args = std::env::args();
    let _ = args.next();
    if args.next().as_deref() != Some(SUBCOMMAND) {
        return None;
    }
    let port = args.next().and_then(|port| port.parse().ok());
    let token = args.next().filter(|token| !token.is_empty());
    let (Some(port), Some(token)) = (port, token) else {
        println!("{REFUSED}");
        return Some(1);
    };
    Some(run(port, &token, SILENCE))
}

fn run(port: u16, token: &str, silence: Duration) -> i32 {
    let (lines, code) = match follow(port, token, silence) {
        Ok(lines) => (lines, 0),
        Err(line) => (vec![line.to_string()], 1),
    };
    let mut stdout = std::io::stdout();
    let _ = writeln!(stdout, "{}", lines.join("\n")).and_then(|()| stdout.flush());
    code
}

fn follow(port: u16, token: &str, silence: Duration) -> Result<Vec<String>, &'static str> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream =
        TcpStream::connect_timeout(&address, Duration::from_secs(2)).map_err(|_| CLOSED)?;
    let head = format!(
        "POST /worker-wait HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Onetho-Wait: {token}\r\n\
         Content-Length: 0\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(head.as_bytes()).map_err(|_| CLOSED)?;
    let mut raw = Vec::new();
    let mut buf = [0_u8; 512];
    let header_end = loop {
        if let Some(end) = find_header_end(&raw) {
            break end;
        }
        stream.set_read_timeout(Some(silence)).map_err(|_| CLOSED)?;
        let read = stream.read(&mut buf).map_err(|_| CLOSED)?;
        if read == 0 {
            return Err(CLOSED);
        }
        raw.extend_from_slice(&buf[..read]);
    };
    let header = std::str::from_utf8(&raw[..header_end]).map_err(|_| CLOSED)?;
    let status = header
        .split("\r\n")
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("");
    if status == "401" {
        return Err(REFUSED);
    }
    if status != "200" {
        return Err(CLOSED);
    }
    let mut pending = raw[header_end + 4..].to_vec();
    let mut lines = Vec::new();
    let mut last = Instant::now();
    loop {
        while let Some(at) = pending.iter().position(|byte| *byte == b'\n') {
            let mut line = pending.drain(..=at).collect::<Vec<_>>();
            if line.last() == Some(&b'\n') {
                line.pop();
            }
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            let line = String::from_utf8(line).map_err(|_| CLOSED)?;
            last = Instant::now();
            if line == "alive" {
                continue;
            }
            if line == NOTHING {
                return Ok(vec![NOTHING.to_string()]);
            }
            lines.push(line.clone());
            if line == READ {
                return Ok(lines);
            }
        }
        let left = silence.saturating_sub(last.elapsed());
        if left.is_zero() {
            return Err(CLOSED);
        }
        stream.set_read_timeout(Some(left)).map_err(|_| CLOSED)?;
        match stream.read(&mut buf) {
            Ok(0) => return Err(CLOSED),
            Ok(read) => pending.extend_from_slice(&buf[..read]),
            Err(_) => return Err(CLOSED),
        }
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
            let mut buf = [0_u8; 512];
            let _ = stream.read(&mut buf);
            reply(stream);
        });
        port
    }

    fn ok_head() -> &'static str {
        "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n"
    }

    #[test]
    fn a_result_is_printed_without_the_report() {
        let port = serve(|mut stream| {
            let _ = stream.write_all(ok_head().as_bytes());
            let _ = stream.write_all(b"job-01 done\nRead the result with oc_check.\n");
            let _ = stream.flush();
        });
        let lines = follow(port, "secret-token", Duration::from_secs(2)).expect("result");
        assert_eq!(lines, ["job-01 done", READ]);
        assert!(!lines.iter().any(|line| line.contains("secret-token")));
    }

    #[test]
    fn a_close_before_the_result_fails() {
        let port = serve(|mut stream| {
            let _ = stream.write_all(ok_head().as_bytes());
            let _ = stream.write_all(b"alive\n");
        });
        assert_eq!(follow(port, "token", Duration::from_secs(2)), Err(CLOSED));
    }

    #[test]
    fn silence_past_the_limit_fails() {
        let port = serve(|mut stream| {
            let _ = stream.write_all(ok_head().as_bytes());
            let _ = stream.flush();
            thread::sleep(Duration::from_millis(400));
        });
        let started = Instant::now();
        assert_eq!(
            follow(port, "token", Duration::from_millis(150)),
            Err(CLOSED)
        );
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_refused_token_fails() {
        let port = serve(|mut stream| {
            let _ = stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        });
        assert_eq!(follow(port, "token", Duration::from_secs(2)), Err(REFUSED));
    }

    #[test]
    fn a_closed_port_fails() {
        assert_eq!(follow(1, "token", Duration::from_secs(2)), Err(CLOSED));
    }

    #[test]
    fn nothing_to_wait_for_is_one_line() {
        let port = serve(|mut stream| {
            let _ = stream.write_all(ok_head().as_bytes());
            let _ = stream.write_all(b"Nothing to wait for.\n");
        });
        assert_eq!(
            follow(port, "token", Duration::from_secs(2)).unwrap(),
            [NOTHING]
        );
    }
}
