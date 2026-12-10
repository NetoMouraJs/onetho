use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::Duration;

const OIDC_SCOPE_PREFIX: &str = "https://auth.x.ai::";
const LEGACY_SESSION_SCOPE: &str = "https://accounts.x.ai/sign-in";
const CLI_PROXY_DEFAULT: &str = "https://cli-chat-proxy.grok.com/v1";
const TOKEN_AUTH_HEADER: &str = "xai-grok-cli";
const FALLBACK_CLIENT_VERSION: &str = "1.0.0";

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

fn select_auth_entry(root: &Value) -> Option<GrokAuth> {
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

    let rank = |candidates: &[(&str, &Value)]| -> Option<GrokAuth> {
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
        sorted.first().and_then(|(_, entry)| auth_from_entry(entry))
    };

    rank(&oidc).or_else(|| rank(&legacy))
}

fn read_auth() -> Option<GrokAuth> {
    let home = grok_home()?;
    let raw = std::fs::read_to_string(home.join("auth.json")).ok()?;
    let root: Value = serde_json::from_str(&raw).ok()?;
    select_auth_entry(&root)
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

async fn fetch_billing(auth: &GrokAuth, home: &Path) -> Result<GrokUsage, String> {
    let base = proxy_base(home);
    let url = format!("{base}/billing?format=credits");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Grok HTTP client unavailable")?;
    let version = read_client_version(home);
    let response = client
        .get(url)
        .header("Authorization", format!("Bearer {}", auth.key))
        .header("X-XAI-Token-Auth", TOKEN_AUTH_HEADER)
        .header("x-userid", &auth.user_id)
        .header("x-grok-client-version", version)
        .header("x-grok-client-surface", "grok-build")
        .send()
        .await
        .map_err(|_| "Grok usage request failed")?;

    if response.status() == reqwest::StatusCode::UNAUTHORIZED
        || response.status() == reqwest::StatusCode::FORBIDDEN
    {
        return Ok(empty("no_auth"));
    }
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Ok(empty("rate_limited"));
    }
    if !response.status().is_success() {
        return Ok(empty("unavailable"));
    }

    let payload: Value = response
        .json()
        .await
        .map_err(|_| "Invalid Grok usage response")?;
    Ok(parse_billing(&payload))
}

#[tauri::command]
pub async fn get_grok_usage() -> Result<GrokUsage, String> {
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = LOCK.lock().await;
    let home = match grok_home() {
        Some(home) => home,
        None => return Ok(empty("no_auth")),
    };
    let Some(auth) = read_auth() else {
        return Ok(empty("no_auth"));
    };
    fetch_billing(&auth, &home).await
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
    fn missing_quota_is_unavailable() {
        assert_eq!(parse_billing(&serde_json::json!({})).status, "unavailable");
    }

    #[test]
    fn prefers_non_expired_oidc_entry() {
        let auth = select_auth_entry(&serde_json::json!({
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
        assert_eq!(auth.key, "fresh");
        assert_eq!(auth.user_id, "u2");
    }
}