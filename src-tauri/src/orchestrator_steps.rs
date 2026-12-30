//! The checklist a Claude worker keeps with its task tools, read from its message stream.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Enables `TaskCreate` and `TaskUpdate` for models that start without them. Older Claude Code
/// versions ignore it.
pub const STEPS_ENV: &str = "CLAUDE_CODE_ENABLE_TODO_TOOLS";

const MAX_STEPS: usize = 50;
const TEXT_CHARS: usize = 200;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StepState {
    Pending,
    Running,
    Done,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Step {
    id: String,
    text: String,
    state: StepState,
}

enum Change {
    Create(String),
    Update {
        id: String,
        state: Option<StepState>,
        text: Option<String>,
        deleted: bool,
    },
    Replace(Vec<Step>),
}

pub struct Steps {
    list: Vec<Step>,
    /// Calls the worker made, by tool use id. A change counts only when its result arrives.
    waiting: HashMap<String, Change>,
    /// The turn is over: the next new step starts another list if this one is complete.
    closed: bool,
}

impl Default for Steps {
    fn default() -> Self {
        Self::restored(Vec::new())
    }
}

impl Steps {
    fn restored(list: Vec<Step>) -> Self {
        Self {
            list,
            waiting: HashMap::new(),
            closed: true,
        }
    }

    /// A record without steps, or with steps this version cannot read, gives an empty list.
    pub fn from_value(value: Option<&Value>) -> Self {
        let mut list: Vec<Step> = value
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|step| serde_json::from_value(step.clone()).ok())
            .collect();
        list.truncate(MAX_STEPS);
        Self::restored(list)
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(&self.list).unwrap_or_else(|_| Value::Array(Vec::new()))
    }

    /// Reads one message of the worker. True when the list changed.
    pub fn observe(&mut self, message: &Value) -> bool {
        // A subagent keeps its own list.
        if message
            .get("parent_tool_use_id")
            .is_some_and(|parent| !parent.is_null())
        {
            return false;
        }
        match text(message, "type") {
            "assistant" => {
                for block in blocks(message) {
                    if text(block, "type") != "tool_use" {
                        continue;
                    }
                    let input = block.get("input").unwrap_or(&Value::Null);
                    if let Some(change) = change_of(text(block, "name"), input) {
                        self.waiting.insert(text(block, "id").to_string(), change);
                    }
                }
                false
            }
            "user" => {
                let mut changed = false;
                for block in blocks(message) {
                    if text(block, "type") != "tool_result" {
                        continue;
                    }
                    let Some(change) = self.waiting.remove(text(block, "tool_use_id")) else {
                        continue;
                    };
                    let result = message.get("tool_use_result").unwrap_or(&Value::Null);
                    let refused = block.get("is_error").and_then(Value::as_bool) == Some(true)
                        || result.get("success").and_then(Value::as_bool) == Some(false);
                    if !refused {
                        changed |= self.apply(change, result);
                    }
                }
                changed
            }
            "result" => {
                self.waiting.clear();
                self.closed = true;
                false
            }
            _ => false,
        }
    }

    fn apply(&mut self, change: Change, result: &Value) -> bool {
        match change {
            Change::Create(text) => {
                let Some(id) = result.get("task").and_then(|task| id_of(task, "id")) else {
                    return false;
                };
                if self.closed && self.list.iter().all(|step| step.state == StepState::Done) {
                    self.list.clear();
                }
                self.closed = false;
                self.list.retain(|step| step.id != id);
                if self.list.len() >= MAX_STEPS {
                    return false;
                }
                self.list.push(Step {
                    id,
                    text,
                    state: StepState::Pending,
                });
                true
            }
            Change::Update {
                id,
                state,
                text,
                deleted,
            } => {
                let Some(at) = self.list.iter().position(|step| step.id == id) else {
                    return false;
                };
                if deleted {
                    self.list.remove(at);
                    return true;
                }
                let step = &mut self.list[at];
                let before = step.clone();
                step.state = state.unwrap_or(step.state);
                if let Some(text) = text {
                    step.text = text;
                }
                *step != before
            }
            Change::Replace(list) => {
                let changed = self.list != list;
                self.list = list;
                changed
            }
        }
    }
}

fn change_of(name: &str, input: &Value) -> Option<Change> {
    match name {
        "TaskCreate" => Some(Change::Create(short(text(input, "subject"))?)),
        "TaskUpdate" => Some(Change::Update {
            id: id_of(input, "taskId")?,
            state: state_of(text(input, "status")),
            text: short(text(input, "subject")),
            deleted: text(input, "status") == "deleted",
        }),
        // The tool of Claude Code versions without TaskCreate; it always sends the whole list.
        "TodoWrite" => Some(Change::Replace(
            input
                .get("todos")
                .and_then(Value::as_array)?
                .iter()
                .take(MAX_STEPS)
                .enumerate()
                .filter_map(|(index, todo)| {
                    Some(Step {
                        id: (index + 1).to_string(),
                        text: short(text(todo, "content"))?,
                        state: state_of(text(todo, "status")).unwrap_or(StepState::Pending),
                    })
                })
                .collect(),
        )),
        _ => None,
    }
}

fn state_of(status: &str) -> Option<StepState> {
    match status {
        "pending" => Some(StepState::Pending),
        "in_progress" => Some(StepState::Running),
        "completed" => Some(StepState::Done),
        _ => None,
    }
}

fn blocks(message: &Value) -> impl Iterator<Item = &Value> {
    message
        .get("message")
        .and_then(|body| body.get("content"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn id_of(value: &Value, key: &str) -> Option<String> {
    match value.get(key)? {
        Value::String(id) if !id.is_empty() => Some(id.clone()),
        Value::Number(id) => Some(id.to_string()),
        _ => None,
    }
}

fn short(text: &str) -> Option<String> {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    (!line.is_empty()).then(|| line.chars().take(TEXT_CHARS).collect())
}

/// What the task says about the checklist. None for other agents, and for a role that turned the
/// task tools off.
pub fn steps_brief(agent: &str, role_env: &[(String, String)]) -> Option<&'static str> {
    let off = role_env.iter().any(|(key, value)| {
        key.eq_ignore_ascii_case(STEPS_ENV)
            && matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "" | "0" | "false" | "no" | "off"
            )
    });
    (agent == "claude" && !off).then_some(
        "If this work has three or more steps, keep a checklist with your task list tools (TaskCreate, TaskUpdate). Before you start, record one task per step, with a short title in the language of the task. Mark each one in_progress when you start it and completed when it is done, and change the list when the plan changes. With fewer steps, or without those tools, do not keep one and do not mention it.",
    )
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn call(id: &str, name: &str, input: Value) -> Value {
        json!({ "type": "assistant", "parent_tool_use_id": null, "message": { "content": [
            { "type": "tool_use", "id": id, "name": name, "input": input }
        ] } })
    }

    fn answer(id: &str, result: Value) -> Value {
        json!({ "type": "user", "parent_tool_use_id": null, "tool_use_result": result,
            "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": "ok" }] } })
    }

    fn create(steps: &mut Steps, id: &str, subject: &str) {
        let use_id = format!("create-{id}");
        steps.observe(&call(
            &use_id,
            "TaskCreate",
            json!({ "subject": subject, "description": "d" }),
        ));
        steps.observe(&answer(
            &use_id,
            json!({ "task": { "id": id, "subject": subject } }),
        ));
    }

    fn update(steps: &mut Steps, id: &str, status: &str) -> bool {
        let use_id = format!("update-{id}-{status}");
        steps.observe(&call(
            &use_id,
            "TaskUpdate",
            json!({ "taskId": id, "status": status }),
        ));
        steps.observe(&answer(&use_id, json!({ "success": true, "taskId": id })))
    }

    fn shown(steps: &Steps) -> Vec<String> {
        steps
            .list
            .iter()
            .map(|step| format!("{} {:?}", step.text, step.state))
            .collect()
    }

    #[test]
    fn steps_follow_the_task_tools_through_their_three_states() {
        let mut steps = Steps::default();
        create(&mut steps, "1", "Read the  files");
        create(&mut steps, "2", "Write the fix");
        create(&mut steps, "3", "Run the tests");
        assert!(update(&mut steps, "1", "completed"));
        assert!(update(&mut steps, "2", "in_progress"));
        assert!(!update(&mut steps, "2", "in_progress"));
        assert_eq!(
            shown(&steps),
            [
                "Read the files Done",
                "Write the fix Running",
                "Run the tests Pending"
            ]
        );
        assert!(update(&mut steps, "3", "deleted"));
        assert_eq!(steps.list.len(), 2);
    }

    #[test]
    fn a_refused_call_and_a_subagent_change_nothing() {
        let mut steps = Steps::default();
        create(&mut steps, "1", "Read");
        steps.observe(&call(
            "u",
            "TaskUpdate",
            json!({ "taskId": "1", "status": "completed" }),
        ));
        assert!(!steps.observe(&json!({ "type": "user", "tool_use_result": "Error: denied",
            "message": { "content": [{ "type": "tool_result", "tool_use_id": "u", "is_error": true }] } })));

        let mut nested = call("n", "TaskCreate", json!({ "subject": "Nested" }));
        nested["parent_tool_use_id"] = json!("toolu_agent");
        steps.observe(&nested);
        let mut result = answer("n", json!({ "task": { "id": "9" } }));
        result["parent_tool_use_id"] = json!("toolu_agent");
        assert!(!steps.observe(&result));
        assert_eq!(shown(&steps), ["Read Pending"]);
    }

    #[test]
    fn a_later_turn_starts_a_new_list_only_after_a_complete_one() {
        let mut steps = Steps::default();
        create(&mut steps, "1", "Read");
        update(&mut steps, "1", "completed");
        // Same turn: the finished step stays while the worker adds the next one.
        create(&mut steps, "2", "Write");
        assert_eq!(shown(&steps), ["Read Done", "Write Pending"]);

        steps.observe(&json!({ "type": "result" }));
        create(&mut steps, "3", "Check");
        assert_eq!(steps.list.len(), 3);

        update(&mut steps, "2", "completed");
        update(&mut steps, "3", "completed");
        steps.observe(&json!({ "type": "result" }));
        create(&mut steps, "4", "Follow up");
        assert_eq!(shown(&steps), ["Follow up Pending"]);
    }

    #[test]
    fn todo_write_replaces_the_list() {
        let mut steps = Steps::default();
        steps.observe(&call(
            "t",
            "TodoWrite",
            json!({ "todos": [
            { "content": "Read", "status": "completed" },
            { "content": "Fix", "status": "in_progress" }
        ] }),
        ));
        assert!(steps.observe(&answer("t", json!({ "oldTodos": [] }))));
        assert_eq!(shown(&steps), ["Read Done", "Fix Running"]);
    }

    #[test]
    fn saved_steps_come_back_and_unreadable_ones_are_dropped() {
        let mut steps = Steps::default();
        create(&mut steps, "1", "Read");
        update(&mut steps, "1", "in_progress");
        let saved = steps.to_value();
        assert_eq!(
            saved,
            json!([{ "id": "1", "text": "Read", "state": "running" }])
        );
        assert_eq!(Steps::from_value(Some(&saved)).list, steps.list);
        assert!(Steps::from_value(None).list.is_empty());
        assert!(Steps::from_value(Some(&json!("x"))).list.is_empty());
        let mixed = json!([{ "id": "1" }, { "id": "2", "text": "Fix", "state": "done" }]);
        assert_eq!(shown(&Steps::from_value(Some(&mixed))), ["Fix Done"]);
    }

    #[test]
    fn a_long_list_and_a_long_title_are_cut() {
        let mut steps = Steps::default();
        for id in 0..MAX_STEPS + 5 {
            create(&mut steps, &id.to_string(), &"x".repeat(TEXT_CHARS + 50));
        }
        assert_eq!(steps.list.len(), MAX_STEPS);
        assert_eq!(steps.list[0].text.chars().count(), TEXT_CHARS);
    }

    #[test]
    fn only_a_claude_worker_with_the_tools_is_asked_for_a_checklist() {
        let env = |value: &str| vec![(STEPS_ENV.to_string(), value.to_string())];
        assert!(steps_brief("claude", &[]).is_some());
        assert!(steps_brief("claude", &env("1")).is_some());
        assert!(steps_brief("claude", &env("0")).is_none());
        assert!(steps_brief("codex", &[]).is_none());
        assert!(steps_brief("grok", &[]).is_none());
    }
}
