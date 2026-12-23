//! Read-only OpenAgentLink contract v1 integration for managed jobs.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

const CONFIG_FILE: &str = "openagentlink.json";
const LINKS_FILE: &str = "openagentlink-links.json";
const PAGE_SIZE: usize = 100;
const MAX_PAGES: usize = 10;
const TIMEOUT: Duration = Duration::from_secs(30);
const ACCESS_ERROR: &str =
    "The OpenAgentLink launcher failed. Check the installation and Hub configuration.";
const INVALID_PAGE: &str = "OpenAgentLink returned an invalid timeline page.";

static LINKS_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Link {
    room_id: String,
    question_id: String,
    /// Master participant (OAL role `master`). Accepts legacy `architectId` on read.
    #[serde(alias = "architectId")]
    master_id: String,
    /// Slave participant (OAL role `slave`). Accepts legacy `developerId` on read.
    #[serde(alias = "developerId")]
    slave_id: String,
}

impl Link {
    fn validate(&self) -> Result<(), String> {
        if self.master_id == self.slave_id
            || ![
                &self.room_id,
                &self.question_id,
                &self.master_id,
                &self.slave_id,
            ]
            .into_iter()
            .all(|id| valid_id(id))
        {
            return Err(
                "OpenAgentLink requires valid room, question and distinct participant IDs.".into(),
            );
        }
        Ok(())
    }
}

// OAL's UUID contract is case-insensitive, but its stored identifiers are lowercase.
fn valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    b.len() == 36
        && matches!(b[14], b'1'..=b'8')
        && matches!(b[19], b'8' | b'9' | b'a' | b'b')
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => matches!(c, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// Exclusive Hub topology for timeline reads. Omitted in config defaults to `local`.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Topology {
    #[default]
    Local,
    Lan,
    Off,
}

impl Topology {
    fn launcher_arg(self) -> Result<&'static str, String> {
        match self {
            Self::Local => Ok("Local"),
            Self::Lan => Ok("LanHost"),
            Self::Off => Err("OpenAgentLink is disabled for this Onetho profile.".into()),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Config {
    pub(crate) launcher_path: PathBuf,
    pub(crate) state_root: PathBuf,
    #[serde(default)]
    pub(crate) topology: Topology,
    #[cfg(windows)]
    #[serde(default)]
    pub(crate) terminal_roles: crate::openagentlink_terminal::TerminalRoles,
}

impl Config {
    fn read(profile: &Path) -> Result<Self, String> {
        let config = read_json::<Self>(&profile.join(CONFIG_FILE))?
            .ok_or("OpenAgentLink is not configured for this Onetho profile.")?;
        config.topology.launcher_arg()?;
        config.validate()?;
        Ok(config)
    }

    pub(crate) fn read_optional(profile: &Path) -> Result<Option<Self>, String> {
        let config = read_json::<Self>(&profile.join(CONFIG_FILE))?
            .filter(|config| config.topology != Topology::Off);
        if let Some(config) = &config {
            config.validate()?;
        }
        Ok(config)
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        if !self.launcher_path.is_absolute()
            || !self.state_root.is_absolute()
            || !self
                .launcher_path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case("OpenAgentLink.ps1"))
        {
            return Err(
                "OpenAgentLink configuration requires absolute launcher and state root paths."
                    .into(),
            );
        }
        Ok(())
    }

    /// Reads the profile file without treating `off` as disabled or missing.
    pub(crate) fn read_stored(profile: &Path) -> Result<Option<Self>, String> {
        read_json::<Self>(&profile.join(CONFIG_FILE))
    }
}

pub(crate) fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|_| {
            format!(
                "Invalid OpenAgentLink file: {}.",
                path.file_name().unwrap_or_default().to_string_lossy()
            )
        }),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err(format!(
            "Could not read OpenAgentLink file: {}.",
            path.file_name().unwrap_or_default().to_string_lossy()
        )),
    }
}

#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredLink {
    link: Link,
    state_root: PathBuf,
    #[serde(default)]
    topology: Topology,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    validation: Option<Validation>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Decision {
    Accepted,
    Rejected,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ValidationInput {
    reply_id: String,
    decision: Decision,
    evidence: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Validation {
    reply_id: String,
    decision: Decision,
    evidence: String,
    decided_at_ms: u64,
}

#[derive(Deserialize, Serialize)]
struct Links {
    version: u8,
    jobs: BTreeMap<String, StoredLink>,
}

impl Links {
    fn read(profile: &Path) -> Result<Self, String> {
        let links = read_json::<Self>(&profile.join(LINKS_FILE))?.unwrap_or_else(|| Self {
            version: 1,
            jobs: BTreeMap::new(),
        });
        if links.version != 1 {
            return Err("Unsupported OpenAgentLink link store version.".into());
        }
        Ok(links)
    }

    fn save(&self, profile: &Path) -> Result<(), String> {
        let path = profile.join(LINKS_FILE);
        let tmp = path.with_extension("json.tmp");
        let write = || -> std::io::Result<()> {
            let mut file = File::create(&tmp)?;
            let bytes = serde_json::to_vec_pretty(self)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp, &path)
        };
        write().map_err(|_| {
            let _ = fs::remove_file(&tmp);
            "Could not save the OpenAgentLink job record.".into()
        })
    }
}

fn save_link(
    profile: &Path,
    job_id: String,
    entry: StoredLink,
) -> Result<Option<Validation>, String> {
    let _guard = LINKS_LOCK
        .lock()
        .map_err(|_| "OpenAgentLink link store unavailable.")?;
    let mut links = Links::read(profile)?;
    if let Some(saved) = links.jobs.get(&job_id) {
        return if saved.link == entry.link
            && saved.state_root == entry.state_root
            && saved.topology == entry.topology
        {
            Ok(saved.validation.clone())
        } else {
            Err("This job already has a different OpenAgentLink link.".into())
        };
    }
    links.jobs.insert(job_id, entry);
    links.save(profile)?;
    Ok(None)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    items: Vec<Event>,
    next_after: usize,
    has_more: bool,
}

#[derive(Deserialize)]
struct Event {
    id: String,
    timestamp: String,
    #[serde(flatten)]
    data: EventData,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
enum EventData {
    #[serde(rename = "room.joined")]
    Join {
        participant_id: String,
        role: String,
    },
    #[serde(rename = "message.sent")]
    Send {
        message_id: String,
        kind: String,
        sender_id: String,
        recipient_id: Option<String>,
        recipient_role: Option<String>,
        in_reply_to: Option<String>,
        sequence: u64,
    },
    #[serde(rename = "message.acknowledged")]
    Ack {
        message_id: String,
        participant_id: String,
    },
    #[serde(other)]
    Other,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    event_id: String,
    participant_id: String,
    timestamp: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    event_id: String,
    message_id: String,
    sender_id: String,
    recipient_id: Option<String>,
    recipient_role: Option<String>,
    timestamp: String,
    sequence: u64,
    receipt: Option<Receipt>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Timeline {
    link: Link,
    question: Message,
    replies: Vec<Message>,
    validation: Option<Validation>,
}

async fn collect_pages<F, Fut>(mut read: F) -> Result<Vec<Event>, String>
where
    F: FnMut(usize) -> Fut,
    Fut: std::future::Future<Output = Result<Page, String>>,
{
    let mut events = Vec::new();
    let mut seen = HashSet::new();
    let mut after = 0;
    for _ in 0..MAX_PAGES {
        let page = read(after).await?;
        let len = page.items.len();
        if len > PAGE_SIZE || page.next_after != after + len || (page.has_more && len == 0) {
            return Err(INVALID_PAGE.into());
        }
        events.extend(
            page.items
                .into_iter()
                .filter(|event| seen.insert(event.id.clone())),
        );
        if !page.has_more {
            return Ok(events);
        }
        after = page.next_after;
    }
    Err("OpenAgentLink pilot timeline exceeded its page limit.".into())
}

// Rooms created before the Hub renamed its roles keep the old names in their events.
fn is_master(role: &str) -> bool {
    matches!(role, "master" | "architect")
}

fn is_slave(role: &str) -> bool {
    matches!(role, "slave" | "developer")
}

fn correlate(link: Link, events: Vec<Event>) -> Result<Timeline, String> {
    let mut master_joined = false;
    let mut slave_joined = false;
    let mut receipts = HashMap::new();
    let mut question = None;
    let mut replies = Vec::new();
    let mut reply_ids = HashSet::new();
    for Event {
        id,
        timestamp,
        data,
    } in events
    {
        match data {
            EventData::Join {
                participant_id,
                role,
            } => {
                master_joined |= participant_id == link.master_id && is_master(&role);
                slave_joined |= participant_id == link.slave_id && is_slave(&role);
            }
            EventData::Send {
                message_id,
                kind,
                sender_id,
                recipient_id,
                recipient_role,
                in_reply_to,
                sequence,
            } => {
                let addresses_slave = match recipient_id.as_deref() {
                    Some(id) => id == link.slave_id,
                    None => recipient_role.as_deref().is_some_and(is_slave),
                };
                let is_question = kind == "question"
                    && message_id == link.question_id
                    && sender_id == link.master_id
                    && addresses_slave;
                let is_reply = kind == "reply"
                    && in_reply_to.as_deref() == Some(link.question_id.as_str())
                    && sender_id == link.slave_id
                    && recipient_id.as_deref() == Some(link.master_id.as_str())
                    && valid_id(&message_id);
                let message = Message {
                    event_id: id,
                    message_id,
                    sender_id,
                    recipient_id,
                    recipient_role,
                    timestamp,
                    sequence,
                    receipt: None,
                };
                if is_question && question.is_none() {
                    question = Some(message);
                } else if is_reply && reply_ids.insert(message.message_id.clone()) {
                    replies.push(message);
                }
            }
            EventData::Ack {
                message_id,
                participant_id,
            } => {
                receipts
                    .entry((message_id, participant_id.clone()))
                    .or_insert(Receipt {
                        event_id: id,
                        participant_id,
                        timestamp,
                    });
            }
            _ => {}
        }
    }
    let mut question = question
        .filter(|_| master_joined && slave_joined)
        .ok_or("The linked OpenAgentLink question or participants were not found in this room.")?;
    question.receipt = receipts.remove(&(question.message_id.clone(), link.slave_id.clone()));
    for reply in &mut replies {
        reply.receipt = receipts.remove(&(reply.message_id.clone(), link.master_id.clone()));
    }
    Ok(Timeline {
        link,
        question,
        replies,
        validation: None,
    })
}

#[cfg(windows)]
async fn run_launcher<T: serde::de::DeserializeOwned>(
    config: &Config,
    mode: &str,
    args: &[&str],
) -> Result<T, String> {
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const MAX_OUTPUT: u64 = 256 * 1024;
    let powershell = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .ok_or("Windows PowerShell is unavailable.")?
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let mut child = tokio::process::Command::new(powershell)
        .args(["-NoProfile", "-NonInteractive", "-File"])
        .arg(&config.launcher_path)
        .args([
            "-Mode",
            mode,
            "-Topology",
            config.topology.launcher_arg()?,
            "-StateRoot",
        ])
        .arg(&config.state_root)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| ACCESS_ERROR)?;

    async fn read_output(
        stream: impl tokio::io::AsyncRead + Unpin,
        limit: u64,
    ) -> Result<Vec<u8>, String> {
        let mut bytes = Vec::new();
        stream
            .take(limit + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| ACCESS_ERROR)?;
        if bytes.len() as u64 > limit {
            return Err(ACCESS_ERROR.into());
        }
        Ok(bytes)
    }
    let (stdout, stderr) = tokio::try_join!(
        read_output(child.stdout.take().ok_or(ACCESS_ERROR)?, MAX_OUTPUT),
        read_output(child.stderr.take().ok_or(ACCESS_ERROR)?, 8192),
    )?;
    if !child.wait().await.map_err(|_| ACCESS_ERROR)?.success() {
        return Err(launcher_error(&stderr).into());
    }
    serde_json::from_slice(&stdout).map_err(|_| {
        if mode == "Timeline" {
            INVALID_PAGE.into()
        } else {
            CONTRACT_ERROR.into()
        }
    })
}

pub(crate) const HUB_UNAVAILABLE: &str = "The OpenAgentLink Hub is unavailable.";
pub(crate) const CONTRACT_ERROR: &str = "The OpenAgentLink launcher does not satisfy contract v1.";

fn launcher_error(bytes: &[u8]) -> &'static str {
    #[derive(Deserialize)]
    struct Failure {
        code: String,
    }
    let failure = serde_json::from_slice::<Failure>(bytes).ok();
    match failure.as_ref().map(|failure| failure.code.as_str()) {
        Some("HUB_UNAVAILABLE") => HUB_UNAVAILABLE,
        Some("INVALID_CREDENTIAL") => "The OpenAgentLink credential could not be used.",
        Some("ROOM_NOT_FOUND") => "The OpenAgentLink room was not found.",
        Some("ROOM_FORBIDDEN") => "The OpenAgentLink participant cannot access this room.",
        Some("CONTRACT_MISMATCH") => CONTRACT_ERROR,
        _ => ACCESS_ERROR,
    }
}

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Diagnosis {
    pub(crate) contract_version: u32,
    pub(crate) ok: bool,
    pub(crate) topology: String,
    pub(crate) state_root: PathBuf,
    pub(crate) running: bool,
    pub(crate) capabilities: Capabilities,
    pub(crate) roles: Vec<String>,
    pub(crate) launcher: Launcher,
}

#[cfg(windows)]
#[derive(Deserialize)]
pub(crate) struct Capabilities {
    pub(crate) timeline: bool,
}

#[cfg(windows)]
#[derive(Deserialize)]
pub(crate) struct Launcher {
    pub(crate) connector: PathBuf,
}

/// Runs Diagnose and returns the launcher payload without checking contract or Hub state.
#[cfg(windows)]
pub(crate) async fn read_diagnosis(config: &Config) -> Result<Diagnosis, String> {
    tokio::time::timeout(TIMEOUT, run_launcher(config, "Diagnose", &[]))
        .await
        .map_err(|_| "OpenAgentLink diagnosis timed out.".to_string())?
}

#[cfg(windows)]
pub(crate) fn diagnosis_matches_contract(diagnosis: &Diagnosis, config: &Config) -> bool {
    diagnosis.contract_version == 1
        && diagnosis.ok
        && config
            .topology
            .launcher_arg()
            .is_ok_and(|expected| diagnosis.topology == expected)
        && same_state_root(&diagnosis.state_root, &config.state_root)
        && diagnosis.capabilities.timeline
}

#[cfg(windows)]
pub(crate) async fn diagnose(config: &Config) -> Result<Diagnosis, String> {
    let diagnosis = read_diagnosis(config).await?;
    if !diagnosis_matches_contract(&diagnosis, config) {
        return Err(CONTRACT_ERROR.into());
    }
    if !diagnosis.running {
        return Err(HUB_UNAVAILABLE.into());
    }
    Ok(diagnosis)
}

#[cfg(windows)]
fn same_state_root(reported: &Path, configured: &Path) -> bool {
    reported == configured
        || reported
            .canonicalize()
            .ok()
            .zip(configured.canonicalize().ok())
            .is_some_and(|(reported, configured)| reported == configured)
}

#[cfg(windows)]
async fn read_page(config: &Config, room_id: &str, after: usize) -> Result<Page, String> {
    run_launcher(
        config,
        "Timeline",
        &[
            "-Role",
            "master",
            "-RoomId",
            room_id,
            "-After",
            &after.to_string(),
            "-Limit",
            &PAGE_SIZE.to_string(),
        ],
    )
    .await
}

#[cfg(not(windows))]
async fn read_page(_: &Config, _: &str, _: usize) -> Result<Page, String> {
    Err("The OpenAgentLink local pilot requires Windows.".into())
}

async fn load_timeline(config: &Config, link: Link) -> Result<Timeline, String> {
    link.validate()?;
    #[cfg(windows)]
    diagnose(config).await?;
    let events = tokio::time::timeout(
        TIMEOUT,
        collect_pages(|after| read_page(config, &link.room_id, after)),
    )
    .await
    .map_err(|_| "OpenAgentLink timeline request timed out.")??;
    correlate(link, events)
}

pub(crate) async fn validate_link(profile: &Path, link: Link) -> Result<ValidatedLink, String> {
    let config = Config::read(profile)?;
    let timeline = load_timeline(&config, link).await?;
    Ok(ValidatedLink {
        timeline,
        state_root: config.state_root,
        topology: config.topology,
    })
}

pub(crate) struct ValidatedLink {
    timeline: Timeline,
    state_root: PathBuf,
    topology: Topology,
}

impl ValidatedLink {
    pub(crate) fn save(mut self, profile: &Path, job_id: String) -> Result<Timeline, String> {
        let config = Config::read(profile)?;
        if config.state_root != self.state_root || config.topology != self.topology {
            return Err("OpenAgentLink configuration changed during the request.".into());
        }
        self.timeline.validation = save_link(
            profile,
            job_id,
            StoredLink {
                link: self.timeline.link.clone(),
                state_root: self.state_root,
                topology: self.topology,
                validation: None,
            },
        )?;
        Ok(self.timeline)
    }
}

async fn linked_timeline(profile: &Path, job_id: &str) -> Result<Option<ValidatedLink>, String> {
    let Some(stored) = Links::read(profile)?.jobs.remove(job_id) else {
        return Ok(None);
    };
    let config = Config::read(profile)?;
    if stored.state_root != config.state_root || stored.topology != config.topology {
        return Err("This job is linked to a different OpenAgentLink Hub configuration.".into());
    }
    let mut timeline = load_timeline(&config, stored.link).await?;
    timeline.validation = stored.validation;
    Ok(Some(ValidatedLink {
        timeline,
        state_root: stored.state_root,
        topology: stored.topology,
    }))
}

pub(crate) async fn timeline(profile: &Path, job_id: &str) -> Result<Option<Timeline>, String> {
    let linked = linked_timeline(profile, job_id).await?;
    #[cfg(windows)]
    if linked.is_none() {
        if let Some(config) = Config::read_optional(profile)? {
            diagnose(&config).await?;
        }
    }
    Ok(linked.map(|linked| linked.timeline))
}

pub(crate) async fn prepare_validation(
    profile: &Path,
    job_id: &str,
    input: ValidationInput,
) -> Result<PendingValidation, String> {
    let evidence = input.evidence.trim();
    if evidence.is_empty() || evidence.chars().count() > 1000 || !valid_id(&input.reply_id) {
        return Err("OpenAgentLink validation requires a reply and an evidence reference.".into());
    }
    let linked = linked_timeline(profile, job_id)
        .await?
        .ok_or("This job does not have an OpenAgentLink link.")?;
    if !linked
        .timeline
        .replies
        .iter()
        .any(|reply| reply.message_id == input.reply_id)
    {
        return Err("The selected reply is no longer available for validation.".into());
    }
    Ok(PendingValidation {
        linked,
        reply_id: input.reply_id,
        decision: input.decision,
        evidence: evidence.to_owned(),
    })
}

pub(crate) struct PendingValidation {
    linked: ValidatedLink,
    reply_id: String,
    decision: Decision,
    evidence: String,
}

impl PendingValidation {
    pub(crate) fn save(
        mut self,
        profile: &Path,
        job_id: &str,
        now_ms: u64,
    ) -> Result<Timeline, String> {
        let config = Config::read(profile)?;
        if config.state_root != self.linked.state_root || config.topology != self.linked.topology {
            return Err("OpenAgentLink configuration changed during the request.".into());
        }
        let _guard = LINKS_LOCK
            .lock()
            .map_err(|_| "OpenAgentLink link store unavailable.")?;
        let mut links = Links::read(profile)?;
        let stored = links
            .jobs
            .get_mut(job_id)
            .ok_or("This job does not have an OpenAgentLink link.")?;
        if stored.link != self.linked.timeline.link
            || stored.state_root != self.linked.state_root
            || stored.topology != self.linked.topology
        {
            return Err("The OpenAgentLink job link changed during the request.".into());
        }
        let validation = Validation {
            reply_id: self.reply_id,
            decision: self.decision,
            evidence: self.evidence,
            decided_at_ms: now_ms,
        };
        stored.validation = Some(validation.clone());
        links.save(profile)?;
        self.linked.timeline.validation = Some(validation);
        Ok(self.linked.timeline)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::future::ready;

    fn uuid(number: u32) -> String {
        format!("12345678-0000-4000-8000-{number:012}")
    }

    fn link() -> Link {
        Link {
            room_id: uuid(1),
            question_id: uuid(2),
            master_id: uuid(3),
            slave_id: uuid(4),
        }
    }

    fn item(id: u32, kind: &str, data: serde_json::Value) -> serde_json::Value {
        let mut item =
            json!({"id": uuid(id), "type": kind, "timestamp": "2026-12-10T12:00:00.000Z"});
        item.as_object_mut()
            .unwrap()
            .extend(data.as_object().unwrap().clone());
        item
    }

    fn send(
        id: u32,
        message: u32,
        sender: u32,
        recipient: u32,
        reply_to: u32,
    ) -> serde_json::Value {
        item(
            id,
            "message.sent",
            json!({
                "messageId": uuid(message), "kind": "reply", "senderId": uuid(sender),
                "recipientId": uuid(recipient), "inReplyTo": uuid(reply_to), "sequence": message,
                "text": "should never be projected",
            }),
        )
    }

    fn ack(id: u32, message: u32, participant: u32) -> serde_json::Value {
        item(
            id,
            "message.acknowledged",
            json!({"messageId": uuid(message), "participantId": uuid(participant)}),
        )
    }

    fn question_items() -> Vec<serde_json::Value> {
        vec![
            item(100, "room.created", json!({})),
            item(
                101,
                "room.joined",
                json!({"participantId": uuid(3), "role": "master"}),
            ),
            item(
                102,
                "message.sent",
                json!({
                    "messageId": uuid(2), "kind": "question", "senderId": uuid(3),
                    "recipientId": null, "recipientRole": "slave", "sequence": 1,
                }),
            ),
            item(
                103,
                "room.joined",
                json!({"participantId": uuid(4), "role": "slave"}),
            ),
        ]
    }

    fn page(after: usize, items: Vec<serde_json::Value>, has_more: bool) -> Page {
        serde_json::from_value(json!({
            "nextAfter": after + items.len(), "items": items, "hasMore": has_more,
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn projects_only_correlated_messages_and_recipient_receipts_across_replayed_pages() {
        let mut pages = [
            (0, page(0, question_items(), true)),
            (4, page(4, question_items(), true)),
            (
                8,
                page(
                    8,
                    vec![
                        send(104, 5, 4, 3, 2),
                        send(104, 5, 4, 3, 2),
                        send(105, 5, 4, 3, 2),
                        send(106, 6, 9, 3, 2),
                        send(107, 7, 4, 3, 8),
                        send(108, 8, 4, 9, 2),
                        send(109, 9, 4, 3, 2),
                        ack(110, 5, 4),
                        ack(111, 2, 4),
                        ack(112, 5, 3),
                    ],
                    false,
                ),
            ),
        ]
        .into_iter();
        let events = collect_pages(|after| {
            let (expected, page) = pages.next().unwrap();
            assert_eq!(after, expected);
            ready(Ok(page))
        })
        .await
        .unwrap();
        let mut result = correlate(link(), events).unwrap();
        assert_eq!(result.question.receipt.take().unwrap().event_id, uuid(111));
        assert_eq!(result.replies.len(), 2);
        assert_eq!(result.replies[0].event_id, uuid(104));
        assert_eq!(
            result.replies[0].receipt.as_ref().unwrap().event_id,
            uuid(112)
        );
        assert!(result.replies[1].receipt.is_none());
        assert!(!serde_json::to_string(&result)
            .unwrap()
            .contains("should never be projected"));
    }

    #[tokio::test]
    async fn denied_and_malformed_pages_do_not_return_partial_results() {
        let error = collect_pages(|after| {
            ready(if after == 0 {
                Ok(page(0, question_items(), true))
            } else {
                Err(ACCESS_ERROR.into())
            })
        })
        .await
        .err()
        .unwrap();
        assert_eq!(error, ACCESS_ERROR);
        let invalid = collect_pages(|_| ready(Ok(page(0, vec![], true)))).await;
        assert!(matches!(invalid, Err(error) if error == INVALID_PAGE));
    }

    #[test]
    fn requires_both_participants_and_the_right_question() {
        let events = page(0, question_items(), false).items;
        let mut unrelated = link();
        unrelated.slave_id = uuid(9);
        assert!(correlate(unrelated, events).is_err());
        let events = page(0, question_items(), false).items;
        let mut unrelated = link();
        unrelated.question_id = uuid(9);
        assert!(correlate(unrelated, events).is_err());
    }

    #[test]
    fn maps_launcher_codes_without_disclosing_stderr() {
        assert_eq!(
            launcher_error(br#"{"code":"ROOM_FORBIDDEN","message":"private detail"}"#),
            "The OpenAgentLink participant cannot access this room."
        );
        assert_eq!(launcher_error(b"PowerShell startup failed"), ACCESS_ERROR);
        assert_eq!(launcher_error(br#"{"code":"UNKNOWN"}"#), ACCESS_ERROR);
    }

    #[test]
    fn correlates_rooms_recorded_with_the_old_role_names() {
        let raw = serde_json::to_string(&question_items())
            .unwrap()
            .replace("\"master\"", "\"architect\"")
            .replace("\"slave\"", "\"developer\"");
        let items = serde_json::from_str(&raw).unwrap();
        let timeline = correlate(link(), page(0, items, false).items).unwrap();
        assert_eq!(
            timeline.question.recipient_role.as_deref(),
            Some("developer")
        );
    }

    #[test]
    fn reads_the_topology_and_tells_disabled_from_not_configured() {
        let profile = std::env::temp_dir().join(format!(
            "onetho-oal-topology-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        fs::create_dir(&profile).unwrap();
        assert!(Config::read(&profile)
            .unwrap_err()
            .contains("not configured"));
        let write = |topology: Option<&str>| {
            let mut config = json!({
                "launcherPath": profile.join("OpenAgentLink.ps1"),
                "stateRoot": profile.join("oal"),
            });
            if let Some(topology) = topology {
                config["topology"] = json!(topology);
            }
            fs::write(profile.join(CONFIG_FILE), config.to_string()).unwrap();
        };
        for (topology, argument) in [
            (None, "Local"),
            (Some("local"), "Local"),
            (Some("lan"), "LanHost"),
        ] {
            write(topology);
            let config = Config::read(&profile).unwrap();
            assert_eq!(config.topology.launcher_arg().unwrap(), argument);
            assert!(Config::read_optional(&profile).unwrap().is_some());
        }
        write(Some("off"));
        assert!(Config::read_optional(&profile).unwrap().is_none());
        assert!(Config::read(&profile).unwrap_err().contains("disabled"));

        fs::remove_file(profile.join(CONFIG_FILE)).unwrap();
        fs::remove_dir(profile).unwrap();
    }

    #[test]
    fn accepts_legacy_architect_developer_link_keys() {
        let legacy: Link = serde_json::from_value(json!({
            "roomId": uuid(1),
            "questionId": uuid(2),
            "architectId": uuid(3),
            "developerId": uuid(4),
        }))
        .unwrap();
        assert_eq!(legacy, link());
        let written = serde_json::to_value(&legacy).unwrap();
        assert!(written.get("masterId").is_some());
        assert!(written.get("slaveId").is_some());
        assert!(written.get("architectId").is_none());
    }

    #[test]
    fn persists_only_the_link_and_refuses_conflicting_or_failed_writes() {
        let profile = std::env::temp_dir().join(format!(
            "onetho-oal-links-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        fs::create_dir(&profile).unwrap();
        let path = profile.join(LINKS_FILE);
        let entry = || StoredLink {
            link: link(),
            state_root: profile.join("oal"),
            topology: Topology::Local,
            validation: None,
        };
        fs::create_dir(path.with_extension("json.tmp")).unwrap();
        assert!(save_link(&profile, "job-1".into(), entry()).is_err());
        assert!(!path.exists());
        fs::remove_dir(path.with_extension("json.tmp")).unwrap();
        save_link(&profile, "job-1".into(), entry()).unwrap();
        save_link(&profile, "job-1".into(), entry()).unwrap();
        assert_eq!(Links::read(&profile).unwrap().jobs["job-1"], entry());
        let mut other = entry();
        other.link.room_id = uuid(10);
        assert!(save_link(&profile, "job-1".into(), other).is_err());
        let raw = fs::read_to_string(&path).unwrap();
        assert!(!raw.contains("replies") && !raw.contains("timestamp") && !raw.contains("receipt"));
        assert_eq!(Links::read(&profile).unwrap().jobs["job-1"], entry());
        fs::write(&path, "broken JSON").unwrap();
        assert!(save_link(&profile, "job-2".into(), entry()).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "broken JSON");
        fs::remove_file(path).unwrap();
        fs::remove_dir(profile).unwrap();
    }

    #[test]
    fn saves_a_decision_with_evidence_and_recovers_it_when_relinking() {
        let profile = std::env::temp_dir().join(format!(
            "onetho-oal-validation-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        fs::create_dir(&profile).unwrap();
        let state_root = profile.join("oal");
        fs::write(
            profile.join(CONFIG_FILE),
            serde_json::to_vec(&json!({
                "launcherPath": profile.join("OpenAgentLink.ps1"),
                "stateRoot": state_root,
            }))
            .unwrap(),
        )
        .unwrap();

        let mut events = question_items();
        events.push(send(104, 5, 4, 3, 2));
        events.push(ack(105, 5, 3));
        let timeline = correlate(link(), page(0, events, false).items).unwrap();
        assert!(timeline.validation.is_none());
        let linked = ValidatedLink {
            timeline,
            state_root: state_root.clone(),
            topology: Topology::Local,
        };
        save_link(
            &profile,
            "job-1".into(),
            StoredLink {
                link: link(),
                state_root: state_root.clone(),
                topology: Topology::Local,
                validation: None,
            },
        )
        .unwrap();
        let pending = PendingValidation {
            linked,
            reply_id: uuid(5),
            decision: Decision::Accepted,
            evidence: "npm test".into(),
        };
        let saved = pending.save(&profile, "job-1", 42).unwrap();
        let relinked = ValidatedLink {
            timeline: saved,
            state_root,
            topology: Topology::Local,
        }
        .save(&profile, "job-1".into())
        .unwrap();
        let decision = relinked.validation.unwrap();
        assert_eq!(decision.reply_id, uuid(5));
        assert_eq!(decision.decision, Decision::Accepted);
        assert_eq!(decision.evidence, "npm test");
        assert_eq!(decision.decided_at_ms, 42);
        assert_eq!(
            Links::read(&profile).unwrap().jobs["job-1"].validation,
            Some(decision)
        );

        fs::remove_file(profile.join(CONFIG_FILE)).unwrap();
        fs::remove_file(profile.join(LINKS_FILE)).unwrap();
        fs::remove_dir(profile).unwrap();
    }
}
