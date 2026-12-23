use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::Duration;

const OIDC_SCOPE_PREFIX: &str = "https://auth.x.ai::";
const LEGACY_SESSION_SCOPE: &str = "https://accounts.x.ai/sign-in";
const CLI_PROXY_DEFAULT: &str = "https://cli-chat-proxy.grok.com/v1";
const TOKEN_AUTH_HEADER: &str = "xai-grok-cli";
const FALLBACK_CLIENT_VERSION: &str = "1.0.0";
const DEFAULT_OIDC_ISSUER: &str = "https://auth.x.ai";
const DEFAULT_OIDC_CLIENT_ID: &str = "b1a00492-073a-47ea-816f-4c329264a828";
/// Match Grok CLI early invalidation (five minutes before `expires_at`).
const REFRESH_MARGIN_MS: i64 = 300_000;

#[derive(Debug, Clone, Serialize)]
pub struct GrokUsageWindow {
    pub label: String,
    pub used_percent: f64,
    pub resets_at: String,
}

#[derive(Debug, Serialize)]
pub struct GrokUsage {
    pub status: String,
    pub subscription_tier: String,
    pub rate_limited: bool,
    pub windows: Vec<GrokUsageWindow>,
}

#[derive(Debug, Clone)]
struct GrokAuth {
    key: String,
    user_id: String,
}

#[derive(Debug, Clone)]
struct AuthSelection {
    scope: String,
    entry: Value,
}

fn empty(status: &str) -> GrokUsage {
    GrokUsage {
        status: status.into(),
        subscription_tier: String::new(),
        rate_limited: status == "rate_limited",
        windows: vec![],
    }
}

fn grok_home() -> Option<PathBuf> {
    if let Some(custom) = std::env::var_os("GROK_HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(custom));
    }
    dirs_next::home_dir().map(|home| home.join(".grok"))
}

fn auth_json_path(home: &Path) -> PathBuf {
    std::env::var_os("GROK_AUTH_PATH")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join("auth.json"))
}

fn non_empty(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn entry_expires_ms(entry: &Value) -> Option<i64> {
    let raw = entry.get("expires_at")?.as_str()?;
    chrono::DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn is_entry_expired(entry: &Value, now_ms: i64) -> bool {
    entry_expires_ms(entry)
        .is_some_and(|expires| now_ms >= expires)
}

fn entry_needs_refresh(entry: &Value, now_ms: i64) -> bool {
    entry_expires_ms(entry)
        .is_some_and(|expires| now_ms + REFRESH_MARGIN_MS >= expires)
}

fn oidc_client_id(scope: &str, entry: &Value) -> String {
    if let Some(id) = entry
        .get("oidc_client_id")
        .and_then(Value::as_str)
        .and_then(non_empty)
    {
        return id.into();
    }
    if let Some(id) = scope.strip_prefix(OIDC_SCOPE_PREFIX).and_then(non_empty) {
        return id.into();
    }
    DEFAULT_OIDC_CLIENT_ID.into()
}

fn oidc_issuer(entry: &Value) -> String {
    entry
        .get("oidc_issuer")
        .and_then(Value::as_str)
        .and_then(non_empty)
        .unwrap_or(DEFAULT_OIDC_ISSUER)
        .into()
}

fn oidc_token_url(issuer: &str) -> String {
    format!("{}/oauth2/token", issuer.trim_end_matches('/'))
}

fn auth_from_entry(entry: &Value) -> Option<GrokAuth> {
    let key = non_empty(entry.get("key").and_then(Value::as_str).unwrap_or_default())?;
    let user_id = non_empty(
        entry
            .get("user_id")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    )?;
    Some(GrokAuth {
        key: key.into(),
        user_id: user_id.into(),
    })
}

fn select_auth_selection(root: &Value) -> Option<AuthSelection> {
    let object = root.as_object()?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    let mut oidc: Vec<(&str, &Value)> = Vec::new();
    let mut legacy: Vec<(&str, &Value)> = Vec::new();

    for (scope, value) in object {
        let entry = value.as_object()?;
        if entry.get("key").and_then(Value::as_str).is_none() {
            continue;
        }
        if scope.starts_with(OIDC_SCOPE_PREFIX) {
            oidc.push((scope.as_str(), value));
        } else if scope == LEGACY_SESSION_SCOPE || scope.contains("/sign-in") {
            legacy.push((scope.as_str(), value));
        }
    }

    let rank = |candidates: &[(&str, &Value)]| -> Option<AuthSelection> {
        let mut sorted = candidates.to_vec();
        sorted.sort_by(|a, b| {
            let a_expired = is_entry_expired(a.1, now_ms);
            let b_expired = is_entry_expired(b.1, now_ms);
            a_expired
                .cmp(&b_expired)
                .then_with(|| {
                    let a_ms = entry_expires_ms(a.1).unwrap_or(i64::MIN);
                    let b_ms = entry_expires_ms(b.1).unwrap_or(i64::MIN);
                    b_ms.cmp(&a_ms)
                })
                .then_with(|| a.0.cmp(b.0))
        });
        sorted.first().map(|(scope, entry)| AuthSelection {
            scope: (*scope).into(),
            entry: (*entry).clone(),
        })
    };

    rank(&oidc).or_else(|| rank(&legacy))
}

fn apply_token_refresh(entry: &mut Value, body: &Value) -> bool {
    let Some(object) = entry.as_object_mut() else {
        return false;
    };
    let Some(access) = body
        .get("access_token")
        .and_then(Value::as_str)
        .and_then(non_empty)
    else {
        return false;
    };
    object.insert("key".into(), Value::String(access.into()));
    if let Some(refresh) = body
        .get("refresh_token")
        .and_then(Value::as_str)
        .and_then(non_empty)
    {
        object.insert("refresh_token".into(), Value::String(refresh.into()));
    }
    let expires_in = body.get("expires_in").and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()))
    });
    if let Some(expires_in) = expires_in {
        if expires_in > 0 {
            let expires = chrono::Utc::now() + chrono::Duration::seconds(expires_in);
            object.insert(
                "expires_at".into(),
                Value::String(expires.to_rfc3339()),
            );
        }
    }
    true
}

async fn refresh_auth_entry(
    client: &reqwest::Client,
    scope: &str,
    entry: &mut Value,
) -> Result<(), ()> {
    let refresh_token = entry
        .get("refresh_token")
        .and_then(Value::as_str)
        .and_then(non_empty)
        .ok_or(())?;
    let client_id = oidc_client_id(scope, entry);
    let issuer = oidc_issuer(entry);
    let token_url = oidc_token_url(&issuer);
    let mut form = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
        ("client_id", client_id.as_str()),
    ];
    let principal_type = entry
        .get("principal_type")
        .and_then(Value::as_str)
        .and_then(non_empty);
    let principal_id = entry
        .get("principal_id")
        .and_then(Value::as_str)
        .and_then(non_empty);
    if let (Some(kind), Some(id)) = (principal_type, principal_id) {
        form.push(("principal_type", kind));
        form.push(("principal_id", id));
    }
    let response = client
        .post(token_url)
        .form(&form)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| ())?;
    if !response.status().is_success() {
        return Err(());
    }
    let body: Value = response.json().await.map_err(|_| ())?;
    apply_token_refresh(entry, &body)
        .then_some(())
        .ok_or(())
}

async fn write_auth_json_atomically(path: &Path, json: &str) -> Result<(), String> {
    let tmp = path.with_extension(format!("onetho-{}.tmp", std::process::id()));
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|_| "Grok credential update failed")?;
        file.write_all(json.as_bytes())
            .map_err(|_| "Grok credential update failed")?;
    }
    #[cfg(not(unix))]
    {
        tokio::fs::write(&tmp, json)
            .await
            .map_err(|_| "Grok credential update failed")?;
    }
    tokio::fs::rename(&tmp, path)
        .await
        .map_err(|_| "Grok credential replacement failed")?;
    Ok(())
}

async fn persist_auth_root(
    path: &Path,
    root: &Value,
    original_on_disk: &str,
) -> Result<(), String> {
    if tokio::fs::read_to_string(path).await.ok().as_deref() != Some(original_on_disk) {
        return Ok(());
    }
    let json = serde_json::to_string_pretty(root).map_err(|_| "Grok credential serialization failed")?;
    write_auth_json_atomically(path, &format!("{json}\n")).await
}

async fn load_fresh_auth(
    home: &Path,
    client: &reqwest::Client,
) -> Result<GrokAuth, String> {
    let path = auth_json_path(home);
    let original = tokio::fs::read_to_string(&path)
        .await
        .map_err(|_| "Grok auth unavailable")?;
    let mut root: Value =
        serde_json::from_str(&original).map_err(|_| "Grok auth unavailable")?;
    let Some(mut selection) = select_auth_selection(&root) else {
        return Err("no_auth".into());
    };
    let now_ms = chrono::Utc::now().timestamp_millis();
    let can_refresh = selection
        .entry
        .get("refresh_token")
        .and_then(Value::as_str)
        .is_some_and(|v| !v.trim().is_empty());

    if can_refresh
        && (entry_needs_refresh(&selection.entry, now_ms) || is_entry_expired(&selection.entry, now_ms))
    {
        match refresh_auth_entry(client, &selection.scope, &mut selection.entry).await {
            Ok(()) => {
                if let Some(object) = root.as_object_mut() {
                    object.insert(selection.scope.clone(), selection.entry.clone());
                }
                let _ = persist_auth_root(&path, &root, &original).await;
            }
            Err(()) if is_entry_expired(&selection.entry, now_ms) => {
                return Err("no_auth".into());
            }
            Err(()) => {
                // Keep using the existing access token until it is rejected upstream.
            }
        }
    }

    auth_from_entry(&selection.entry).ok_or_else(|| "no_auth".into())
}

fn read_client_version(home: &Path) -> String {
    if let Ok(raw) = std::fs::read_to_string(home.join("version.json")) {
        if let Ok(json) = serde_json::from_str::<Value>(&raw) {
            for key in ["version", "stable_version"] {
                if let Some(version) = json.get(key).and_then(Value::as_str) {
                    if !version.trim().is_empty() {
                        return version.trim().into();
                    }
                }
            }
        }
    }
    FALLBACK_CLIENT_VERSION.into()
}

fn cent_value(value: Option<&Value>) -> Option<i64> {
    value?.get("val").and_then(Value::as_i64)
}

fn window_label(period_type: Option<&str>) -> &'static str {
    match period_type.unwrap_or("") {
        "USAGE_PERIOD_TYPE_WEEKLY" => "week",
        "USAGE_PERIOD_TYPE_MONTHLY" => "month",
        _ => "period",
    }
}

fn parse_billing(payload: &Value) -> GrokUsage {
    let config = payload.get("config");
    let subscription_tier = payload
        .get("subscriptionTier")
        .or_else(|| payload.get("subscription_tier"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();

    let mut windows = Vec::new();

    if let Some(percent) = config
        .and_then(|c| c.get("creditUsagePercent").or_else(|| c.get("credit_usage_percent")))
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)
    {
        let period = config
            .and_then(|c| c.get("currentPeriod").or_else(|| c.get("current_period")));
        let label = window_label(
            period
                .and_then(|p| p.get("type").or_else(|| p.get("period_type")))
                .and_then(Value::as_str),
        )
        .to_owned();
        let resets_at = period
            .and_then(|p| p.get("end").and_then(Value::as_str))
            .unwrap_or_default()
            .to_owned();
        windows.push(GrokUsageWindow {
            label,
            used_percent: percent,
            resets_at,
        });
    } else if let Some(config) = config {
        let limit = cent_value(config.get("monthlyLimit").or_else(|| config.get("monthly_limit")));
        let used = cent_value(config.get("used"));
        if let (Some(limit), Some(used)) = (limit, used) {
            if limit > 0 {
                let percent = (used as f64 / limit as f64) * 100.0;
                let resets_at = config
                    .get("billingPeriodEnd")
                    .or_else(|| config.get("billing_period_end"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                windows.push(GrokUsageWindow {
                    label: "month".into(),
                    used_percent: percent,
                    resets_at,
                });
            }
        }
    }

    if windows.is_empty() {
        return empty("unavailable");
    }

    GrokUsage {
        status: "ready".into(),
        subscription_tier,
        rate_limited: false,
        windows,
    }
}

fn proxy_base(home: &Path) -> String {
    let config_path = home.join("config.toml");
    if let Ok(raw) = std::fs::read_to_string(&config_path) {
        if let Ok(doc) = raw.parse::<toml_edit::DocumentMut>() {
            if let Some(url) = doc
                .get("grok_com_config")
                .and_then(|v| v.get("cli_chat_proxy_base_url"))
                .and_then(toml_edit::Item::as_str)
            {
                if let Some(trimmed) = non_empty(url) {
                    return trimmed.trim_end_matches('/').into();
                }
            }
        }
    }
    CLI_PROXY_DEFAULT.into()
}

async fn fetch_billing(client: &reqwest::Client, auth: &GrokAuth, home: &Path) -> GrokUsage {
    let base = proxy_base(home);
    let url = format!("{base}/billing?format=credits");
    let version = read_client_version(home);
    let response = match client
        .get(url)
        .header("Authorization", format!("Bearer {}", auth.key))
        .header("X-XAI-Token-Auth", TOKEN_AUTH_HEADER)
        .header("x-userid", &auth.user_id)
        .header("x-grok-client-version", version)
        .header("x-grok-client-surface", "grok-build")
        .send()
        .await
    {
        Ok(response) => response,
        Err(_) => return empty("unavailable"),
    };

    if response.status() == reqwest::StatusCode::UNAUTHORIZED
        || response.status() == reqwest::StatusCode::FORBIDDEN
    {
        return empty("no_auth");
    }
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return empty("rate_limited");
    }
    if !response.status().is_success() {
        return empty("unavailable");
    }

    match response.json::<Value>().await {
        Ok(payload) => parse_billing(&payload),
        Err(_) => empty("unavailable"),
    }
}

async fn refresh_and_retry_billing(
    home: &Path,
    client: &reqwest::Client,
) -> Option<GrokUsage> {
    let path = auth_json_path(home);
    let original = tokio::fs::read_to_string(&path).await.ok()?;
    let mut root: Value = serde_json::from_str(&original).ok()?;
    let mut selection = select_auth_selection(&root)?;
    refresh_auth_entry(client, &selection.scope, &mut selection.entry)
        .await
        .ok()?;
    let object = root.as_object_mut()?;
    object.insert(selection.scope.clone(), selection.entry.clone());
    persist_auth_root(&path, &root, &original).await.ok()?;
    let auth = auth_from_entry(&selection.entry)?;
    let usage = fetch_billing(client, &auth, home).await;
    if usage.status == "ready" {
        Some(usage)
    } else {
        None
    }
}

const CLI_USAGE_TIMEOUT: Duration = Duration::from_secs(15);

/// Reads what `grok usage --json` printed. `None` means the CLI could not say (too old, a route
/// without plan usage, an unknown shape), so the direct read is tried instead.
fn parse_cli_usage(success: bool, stdout: &str, stderr: &str) -> Option<GrokUsage> {
    if !success {
        return stderr
            .to_ascii_lowercase()
            .contains("not signed in")
            .then(|| empty("no_auth"));
    }
    let Ok(payload) = serde_json::from_str::<Value>(stdout.trim()) else {
        // A deployment that meters its own turns answers in prose and has no plan quota.
        return stdout
            .contains("managed by your team")
            .then(|| empty("unavailable"));
    };
    if payload.get("status").and_then(Value::as_str) != Some("ok") {
        return None;
    }
    let used_percent = payload
        .get("usedPercent")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)?;
    let label = match payload.get("period").and_then(Value::as_str) {
        Some("weekly") => "week",
        Some("monthly") => "month",
        _ => "period",
    };
    let text = |key: &str| {
        payload
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    Some(GrokUsage {
        status: "ready".into(),
        subscription_tier: text("plan"),
        rate_limited: false,
        windows: vec![GrokUsageWindow {
            label: label.into(),
            used_percent,
            resets_at: text("resetsAt"),
        }],
    })
}

/// Asks the installed Grok CLI, which reads the plan usage with its own sign-in.
async fn usage_from_cli() -> Option<GrokUsage> {
    tokio::task::spawn_blocking(|| {
        let launcher = crate::cli_resolver::find_windows_cli_launcher("grok")?;
        let mut command = std::process::Command::new(launcher);
        command.args(["usage", "--json"]);
        let output = crate::cli_resolver::output_with_timeout(command, CLI_USAGE_TIMEOUT)?;
        parse_cli_usage(
            output.success,
            &String::from_utf8_lossy(&output.stdout),
            &String::from_utf8_lossy(&output.stderr),
        )
    })
    .await
    .ok()
    .flatten()
}

#[tauri::command]
pub async fn get_grok_usage() -> Result<GrokUsage, String> {
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = LOCK.lock().await;
    if let Some(usage) = usage_from_cli().await {
        return Ok(usage);
    }
    let home = match grok_home() {
        Some(home) => home,
        None => return Ok(empty("no_auth")),
    };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Grok HTTP client unavailable")?;

    let auth = match load_fresh_auth(&home, &client).await {
        Ok(auth) => auth,
        Err(code) if code == "no_auth" => return Ok(empty("no_auth")),
        Err(_) => return Ok(empty("no_auth")),
    };

    let mut usage = fetch_billing(&client, &auth, &home).await;
    if usage.status == "no_auth" {
        if let Some(retry) = refresh_and_retry_billing(&home, &client).await {
            usage = retry;
        } else {
            return Ok(empty("no_auth"));
        }
    }
    Ok(usage)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_credit_percent_and_period() {
        let usage = parse_billing(&serde_json::json!({
            "subscriptionTier": "SuperGrok",
            "config": {
                "creditUsagePercent": 75.0,
                "currentPeriod": {
                    "type": "USAGE_PERIOD_TYPE_WEEKLY",
                    "end": "2026-07-14T10:46:52.885620+00:00"
                }
            }
        }));
        assert_eq!(usage.status, "ready");
        assert_eq!(usage.subscription_tier, "SuperGrok");
        assert_eq!(usage.windows.len(), 1);
        assert_eq!(usage.windows[0].label, "week");
        assert_eq!(usage.windows[0].used_percent, 75.0);
    }

    #[test]
    fn falls_back_to_monthly_cents() {
        let usage = parse_billing(&serde_json::json!({
            "config": {
                "monthlyLimit": { "val": 10000 },
                "used": { "val": 2500 },
                "billingPeriodEnd": "2026-08-01T00:00:00+00:00"
            }
        }));
        assert_eq!(usage.status, "ready");
        assert_eq!(usage.windows[0].label, "month");
        assert_eq!(usage.windows[0].used_percent, 25.0);
    }

    #[test]
    fn reads_the_plan_usage_the_cli_prints() {
        let stdout = r#"{
  "status": "ok",
  "plan": "Premium",
  "period": "weekly",
  "usedPercent": 18.85,
  "resetsAt": "2026-12-25T20:09:03Z",
  "payAsYouGo": { "mode": "unlimited", "usedCents": 0 },
  "partialFailure": null
}
"#;
        let usage = parse_cli_usage(true, stdout, "").unwrap();
        assert_eq!(usage.status, "ready");
        assert_eq!(usage.subscription_tier, "Premium");
        assert_eq!(usage.windows.len(), 1);
        assert_eq!(usage.windows[0].label, "week");
        assert_eq!(usage.windows[0].used_percent, 18.85);
        assert_eq!(usage.windows[0].resets_at, "2026-12-25T20:09:03Z");

        let monthly = r#"{"status":"ok","period":"monthly","usedPercent":0}"#;
        assert_eq!(
            parse_cli_usage(true, monthly, "").unwrap().windows[0].label,
            "month"
        );
    }

    #[test]
    fn a_signed_out_cli_is_no_auth_and_an_unsure_one_defers() {
        let signed_out = parse_cli_usage(false, "", "Error: You are not signed in.\n").unwrap();
        assert_eq!(signed_out.status, "no_auth");
        let team = parse_cli_usage(true, "Usage limits are managed by your team.\n", "").unwrap();
        assert_eq!(team.status, "unavailable");

        // Each of these leaves the answer to the direct read.
        let too_old = "Grok's background service can't report usage yet.";
        assert!(parse_cli_usage(false, "", too_old).is_none());
        assert!(parse_cli_usage(true, "not json", "").is_none());
        assert!(parse_cli_usage(true, r#"{"status":"error"}"#, "").is_none());
        assert!(parse_cli_usage(true, r#"{"status":"ok"}"#, "").is_none());
        assert!(parse_cli_usage(true, r#"{"status":"ok","usedPercent":-1}"#, "").is_none());
    }

    #[test]
    fn missing_quota_is_unavailable() {
        assert_eq!(parse_billing(&serde_json::json!({})).status, "unavailable");
    }

    #[test]
    fn prefers_non_expired_oidc_entry() {
        let selection = select_auth_selection(&serde_json::json!({
            "https://auth.x.ai::client-a": {
                "key": "old",
                "user_id": "u1",
                "expires_at": "2020-01-01T00:00:00Z"
            },
            "https://auth.x.ai::client-b": {
                "key": "fresh",
                "user_id": "u2",
                "expires_at": "2099-01-01T00:00:00Z"
            }
        }))
        .expect("auth");
        let auth = auth_from_entry(&selection.entry).expect("credentials");
        assert_eq!(auth.key, "fresh");
        assert_eq!(auth.user_id, "u2");
    }

    #[test]
    fn client_id_comes_from_scope_when_missing_on_entry() {
        let entry = serde_json::json!({ "key": "k" });
        assert_eq!(
            oidc_client_id("https://auth.x.ai::from-scope", &entry),
            "from-scope"
        );
    }

    #[test]
    fn refresh_window_starts_five_minutes_before_expiry() {
        let entry = serde_json::json!({
            "expires_at": "2030-01-01T12:00:00Z"
        });
        let expires = entry_expires_ms(&entry).expect("expires");
        assert!(!entry_needs_refresh(&entry, expires - REFRESH_MARGIN_MS - 1));
        assert!(entry_needs_refresh(&entry, expires - REFRESH_MARGIN_MS));
    }

    #[test]
    fn apply_refresh_updates_key_refresh_and_expiry() {
        let mut entry = serde_json::json!({
            "key": "old",
            "refresh_token": "rt",
            "user_id": "u"
        });
        assert!(apply_token_refresh(
            &mut entry,
            &serde_json::json!({
                "access_token": "new",
                "refresh_token": "rt2",
                "expires_in": 3600
            })
        ));
        assert_eq!(entry["key"], "new");
        assert_eq!(entry["refresh_token"], "rt2");
        assert!(entry.get("expires_at").and_then(Value::as_str).is_some());
    }

    #[test]
    fn token_endpoint_matches_xai_default() {
        assert_eq!(
            oidc_token_url("https://auth.x.ai"),
            "https://auth.x.ai/oauth2/token"
        );
    }
}