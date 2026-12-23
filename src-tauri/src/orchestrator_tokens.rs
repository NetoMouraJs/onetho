//! Token spend that the job and day limits count.
//!
//! Display totals stay on the job. This counter only tracks the tokens the limits use:
//! input outside the cache, cache creation, and output. Cache reads are left out.

use serde_json::Value;

/// Tokens a limit counts. Codex input includes the cache, so the cached part is subtracted.
pub fn counted_tokens(agent: &str, counts: &Value) -> u64 {
    let input = field(counts, "inputTokens", "input_tokens");
    let output = field(counts, "outputTokens", "output_tokens");
    let cached = field(counts, "cachedInputTokens", "cached_input_tokens")
        .saturating_add(field(
            counts,
            "cacheReadInputTokens",
            "cache_read_input_tokens",
        ))
        .saturating_add(field(counts, "cacheReadTokens", "cache_read_tokens"));
    let created = field(
        counts,
        "cacheCreationInputTokens",
        "cache_creation_input_tokens",
    )
    .saturating_add(field(counts, "cacheWriteTokens", "cache_write_tokens"));
    if agent == "codex" {
        input.saturating_sub(cached).saturating_add(output)
    } else {
        input.saturating_add(created).saturating_add(output)
    }
}

fn field(counts: &Value, camel: &str, snake: &str) -> u64 {
    counts
        .get(camel)
        .or_else(|| counts.get(snake))
        .and_then(Value::as_u64)
        .unwrap_or_default()
}

/// Sum of Claude `modelUsage`, which is the session total and includes subagents.
pub fn model_usage_counts(model_usage: &Value) -> Option<Value> {
    let models = model_usage.as_object()?;
    if models.is_empty() {
        return None;
    }
    let mut input = 0_u64;
    let mut output = 0_u64;
    let mut cached = 0_u64;
    let mut created = 0_u64;
    for usage in models.values() {
        input = input.saturating_add(field(usage, "inputTokens", "input_tokens"));
        output = output.saturating_add(field(usage, "outputTokens", "output_tokens"));
        cached = cached
            .saturating_add(field(
                usage,
                "cacheReadInputTokens",
                "cache_read_input_tokens",
            ))
            .saturating_add(field(usage, "cachedInputTokens", "cached_input_tokens"));
        created = created.saturating_add(field(
            usage,
            "cacheCreationInputTokens",
            "cache_creation_input_tokens",
        ));
    }
    Some(serde_json::json!({
        "totalTokens": input
            .saturating_add(output)
            .saturating_add(cached)
            .saturating_add(created),
        "inputTokens": input,
        "outputTokens": output,
        "cachedInputTokens": cached,
        "cacheCreationInputTokens": created,
    }))
}

/// Spend of one job. Accumulated agent totals are not added twice; a counter that restarts keeps
/// what it had already reached.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct JobTokenCounter {
    base: u64,
    last_raw: u64,
    spent: u64,
    seen: bool,
    /// Spend already closed before the turn whose partials are still arriving.
    committed: u64,
    /// Tokens already on an attached Codex thread before this job started watching it.
    ignore: u64,
}

impl JobTokenCounter {
    pub fn spent(&self) -> u64 {
        self.spent
    }

    /// A job saved before the counter existed starts from the counted total it already stored.
    pub fn seed(spent: u64) -> Self {
        Self {
            last_raw: spent,
            spent,
            committed: spent,
            seen: spent > 0,
            ..Self::default()
        }
    }

    /// The agent reported its accumulated total. Returns how much the spend rose.
    pub fn observe_total(&mut self, raw: u64) -> u64 {
        // Compared with the whole thread, past included: a restart begins a new sequence, which has
        // no past to leave out.
        if self.seen && raw < self.ignore.saturating_add(self.last_raw) {
            self.base = self.base.saturating_add(self.last_raw);
            self.ignore = 0;
        }
        let raw = raw.saturating_sub(self.ignore);
        self.seen = true;
        self.last_raw = raw;
        let rise = self.raise(self.base.saturating_add(raw));
        self.committed = self.spent;
        rise
    }

    /// Tokens of a turn whose total never arrived.
    pub fn open_turn(&self) -> u64 {
        self.spent.saturating_sub(self.committed)
    }

    /// Tokens seen so far in the turn that is still running.
    pub fn observe_partial(&mut self, sum: u64) -> u64 {
        self.raise(self.committed.saturating_add(sum))
    }

    /// A turn whose usage is the turn itself, not a running total. Partials already counted
    /// for this turn are not added again.
    pub fn observe_closed_turn(&mut self, turn: u64) -> u64 {
        let already = self.spent.saturating_sub(self.committed);
        let rise = self.raise(self.committed.saturating_add(turn.max(already)));
        self.committed = self.spent;
        self.seen = true;
        rise
    }

    /// Grok and Cursor report the turn, not a running total.
    pub fn observe_turn(&mut self, turn: u64) -> u64 {
        self.observe_closed_turn(turn)
    }

    /// The first notice of an attached Codex session includes the thread's past. Only `last` counts,
    /// and later totals are measured from the full total of that first notice.
    pub fn observe_attached(&mut self, total: u64, last: u64) -> u64 {
        self.ignore = total.saturating_sub(last);
        self.seen = true;
        self.last_raw = last;
        let rise = self.raise(last);
        self.committed = self.spent;
        rise
    }

    fn raise(&mut self, next: u64) -> u64 {
        if next <= self.spent {
            return 0;
        }
        let rise = next - self.spent;
        self.spent = next;
        rise
    }

    pub fn to_value(&self) -> Value {
        serde_json::json!({
            "base": self.base,
            "lastRaw": self.last_raw,
            "spent": self.spent,
            "seen": self.seen,
            "committed": self.committed,
            "ignore": self.ignore,
        })
    }

    pub fn from_value(value: &Value) -> Option<Self> {
        let spent = value.get("spent").and_then(Value::as_u64)?;
        Some(Self {
            base: value.get("base").and_then(Value::as_u64).unwrap_or(0),
            last_raw: value
                .get("lastRaw")
                .and_then(Value::as_u64)
                .unwrap_or(spent),
            spent,
            seen: value
                .get("seen")
                .and_then(Value::as_bool)
                .unwrap_or(spent > 0),
            committed: value
                .get("committed")
                .and_then(Value::as_u64)
                .unwrap_or(spent),
            ignore: value.get("ignore").and_then(Value::as_u64).unwrap_or(0),
        })
    }
}

/// Session cost that an agent reports as a running total, including after a resume.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CostCounter {
    base: f64,
    last: f64,
    value: f64,
    seen: bool,
}

impl CostCounter {
    pub fn value(&self) -> f64 {
        self.value
    }

    /// A cost saved before the counter existed may be too high, because every turn's running total
    /// was added. It is kept until the reported total passes it, never added to.
    pub fn seed(value: f64) -> Self {
        Self {
            value,
            ..Self::default()
        }
    }

    pub fn observe_total(&mut self, raw: f64) -> f64 {
        if !raw.is_finite() || raw < 0.0 {
            return self.value;
        }
        if self.seen && raw < self.last {
            self.base += self.last;
        }
        self.seen = true;
        self.last = raw;
        let next = self.base + raw;
        if next > self.value {
            self.value = next;
        }
        self.value
    }

    pub fn to_value(&self) -> Value {
        serde_json::json!({
            "base": self.base,
            "last": self.last,
            "value": self.value,
            "seen": self.seen,
        })
    }

    pub fn from_value(value: &Value) -> Option<Self> {
        let current = value.get("value").and_then(Value::as_f64)?;
        Some(Self {
            base: value.get("base").and_then(Value::as_f64).unwrap_or(0.0),
            last: value.get("last").and_then(Value::as_f64).unwrap_or(current),
            value: current,
            seen: value.get("seen").and_then(Value::as_bool).unwrap_or(true),
        })
    }
}

/// 0 means no limit.
pub fn limit_of(value: u64) -> Option<u64> {
    (value > 0).then_some(value)
}

pub fn reached(spent: u64, limit: u64) -> bool {
    spent >= limit
}

/// 80% without overflowing.
pub fn reached_warning(spent: u64, limit: u64) -> bool {
    (spent as u128).saturating_mul(100) >= (limit as u128).saturating_mul(80)
}

pub fn local_day() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

pub fn millis_until_next_local_day() -> u64 {
    let now = chrono::Local::now();
    let tomorrow = now
        .date_naive()
        .succ_opt()
        .and_then(|day| day.and_hms_opt(0, 0, 0))
        .and_then(|midnight| midnight.and_local_timezone(chrono::Local).single());
    let Some(midnight) = tomorrow else {
        return 60_000;
    };
    midnight
        .signed_duration_since(now)
        .to_std()
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(1_000)
        .max(1_000)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accumulated_totals_are_not_added_twice_and_a_restart_keeps_the_earlier_spend() {
        let mut counter = JobTokenCounter::default();
        assert_eq!(counter.observe_total(100), 100);
        assert_eq!(counter.observe_total(140), 40);
        assert_eq!(counter.spent(), 140);
        // The agent counter started over. The spend already counted stays, and the new total adds.
        assert_eq!(counter.observe_total(10), 10);
        assert_eq!(counter.spent(), 150);
        assert_eq!(counter.observe_total(25), 15);
        assert_eq!(counter.spent(), 165);
    }

    #[test]
    fn a_partial_turn_raises_spend_without_moving_the_accumulated_total() {
        let mut counter = JobTokenCounter::default();
        counter.observe_total(100);
        assert_eq!(counter.observe_partial(30), 30);
        assert_eq!(counter.spent(), 130);
        // The finished turn replaces the partial with the accumulated total.
        assert_eq!(counter.observe_total(140), 10);
        assert_eq!(counter.spent(), 140);
    }

    #[test]
    fn a_closed_turn_does_not_add_the_partial_a_second_time() {
        let mut counter = JobTokenCounter::default();
        assert_eq!(counter.observe_partial(50), 50);
        assert_eq!(counter.observe_closed_turn(40), 0);
        assert_eq!(counter.spent(), 50);
        assert_eq!(counter.observe_partial(10), 10);
        assert_eq!(counter.observe_closed_turn(12), 2);
        assert_eq!(counter.spent(), 62);
    }

    #[test]
    fn an_attached_session_whose_counter_restarts_counts_from_the_new_start() {
        let mut counter = JobTokenCounter::default();
        counter.observe_attached(1_000, 40);
        let mut counter = JobTokenCounter::from_value(&counter.to_value()).unwrap();
        assert_eq!(counter.observe_total(10), 10);
        assert_eq!(counter.observe_total(25), 15);
        assert_eq!(counter.spent(), 65);
    }

    #[test]
    fn an_attached_codex_session_counts_only_the_first_last_and_later_growth() {
        let mut counter = JobTokenCounter::default();
        assert_eq!(counter.observe_attached(1_000, 40), 40);
        assert_eq!(counter.spent(), 40);
        // The thread total grew by 15 counted tokens past the first notice.
        assert_eq!(counter.observe_total(1_015), 15);
        assert_eq!(counter.spent(), 55);
    }

    #[test]
    fn grok_and_cursor_turns_add() {
        let mut counter = JobTokenCounter::default();
        assert_eq!(counter.observe_turn(12), 12);
        assert_eq!(counter.observe_turn(8), 8);
        assert_eq!(counter.spent(), 20);
    }

    #[test]
    fn codex_subtracts_cached_input_and_the_others_add_cache_creation() {
        let counts = json!({
            "inputTokens": 100,
            "cachedInputTokens": 40,
            "cacheCreationInputTokens": 7,
            "outputTokens": 5,
            "totalTokens": 999,
        });
        assert_eq!(counted_tokens("codex", &counts), 65);
        assert_eq!(counted_tokens("claude", &counts), 112);
        assert_eq!(counted_tokens("grok", &counts), 112);
    }

    #[test]
    fn claude_cost_follows_the_session_total_instead_of_summing_turns() {
        let mut cost = CostCounter::default();
        assert_eq!(cost.observe_total(0.01), 0.01);
        assert_eq!(cost.observe_total(0.03), 0.03);
        assert_eq!(cost.value(), 0.03);
    }

    #[test]
    fn a_saved_counter_round_trips() {
        let mut counter = JobTokenCounter::default();
        counter.observe_attached(50, 4);
        let restored = JobTokenCounter::from_value(&counter.to_value()).expect("counter");
        assert_eq!(restored, counter);
    }
}
