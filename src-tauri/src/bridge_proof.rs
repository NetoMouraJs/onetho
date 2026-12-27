use sha2::{Digest, Sha256};

pub const ROUTE: &str = "/bridge-proof";
pub const CHALLENGE_HEADER: &str = "X-Onetho-Challenge";
pub const CHALLENGE_LENGTH: usize = 32;

pub fn proof(token: &str, challenge: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(b"onetho-bridge-proof-v1:");
    hash.update(token.as_bytes());
    hash.update(challenge.as_bytes());
    format!("{:x}", hash.finalize())
}

// The standalone bridge compiles this module too, but only serves proofs in its tests.
#[allow(dead_code)]
pub fn answer(request: tiny_http::Request, token: &str) {
    let mut challenges = request
        .headers()
        .iter()
        .filter(|header| header.field.equiv(CHALLENGE_HEADER));
    let challenge = challenges.next().map(|header| header.value.as_str());
    let valid = challenge.filter(|value| {
        value.len() == CHALLENGE_LENGTH
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    });
    if let Some(challenge) =
        valid.filter(|_| challenges.next().is_none() && request.body_length() == Some(0))
    {
        let response = proof(token, challenge);
        let _ = request.respond(tiny_http::Response::from_string(response));
    } else {
        let _ = request.respond(tiny_http::Response::empty(400));
    }
}
