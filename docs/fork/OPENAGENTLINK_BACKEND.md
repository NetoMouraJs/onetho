# OpenAgentLink pilot backend

The pilot uses an existing OpenAgentLink installation and its Windows Hub
profile. Open **Preferences → OpenAgentLink** to see the current status and save
the launcher, Hub data folder, topology, and Codex or Grok roles. The page fills
the launcher from the installed `oal` command when it can find it, and suggests
the usual local and network data folders. Saving writes `openagentlink.json` next
to `orchestrator-jobs.json` in the active Onetho profile and keeps keys Onetho
does not know.

Editing that file by hand remains available. Use the trusted OAL launcher
installed on this machine and the state root of the Hub that hosts the room.

```json
{
  "launcherPath": "C:/Tools/OpenAgentLink/OpenAgentLink.ps1",
  "stateRoot": "C:/ProgramData/OwnerCode/OpenAgentLink",
  "topology": "local"
}
```

`topology` is exclusive: `local` (default when omitted), `lan`, or `off`.

| topology | Launcher `-Topology` | Typical `stateRoot` |
| --- | --- | --- |
| `local` | `Local` | `C:/ProgramData/OwnerCode/OpenAgentLink` |
| `lan` | `LanHost` (dual-bind Hub from Marco 2.1) | `C:/ProgramData/OwnerCode/OpenAgentLink-LAN` |
| `off` | — | OpenAgentLink treated as disabled for this profile |

The launcher uses the local Master credential. The Windows account running Onetho
must be the account that can decrypt it, and that Master must belong to the room.
Onetho requires launcher contract v1. It runs Diagnose with the configured topology
and state root before reading the timeline or preparing a terminal connector. The
adapter maps known launcher error codes and falls back to a generic launcher error
when the response is unstructured.

## Hub

Onetho can start the Hub for the saved topology from **Preferences → OpenAgentLink**.
It runs `node` on `<installation>\standalone\oal\oal.mjs host on`, adding `--lan`
for the network topology, inside a board terminal owned by Onetho. The command
does not go through `oal.cmd`. Stop sends Ctrl+C to that terminal only. A Hub
started elsewhere is shown as external and has no Stop button.

Status comes from `oal.mjs host status --state-root <folder>`. Onetho reads only
`running`, `staleMarker` and `active.pid`, and does not log the rest of the
output. When the usual diagnosis would say ready, a stopped Hub becomes
`hub_stopped` and a leftover marker becomes `hub_stale`. If that check fails,
the previous diagnosis stands.

`oal host on` always uses the default data folder of the topology
(`C:\ProgramData\OwnerCode\OpenAgentLink` or `...\OpenAgentLink-LAN`). If the
saved folder differs, ignoring case, a trailing slash, and `/` versus `\`,
Start stays unavailable.

Closing Onetho sends Ctrl+C to the Hub terminal it started and waits at most
five seconds before the rest of the shutdown.

## Terminal roles

Managed terminal connector setup supports Local and LanHost profiles and resolves the
packaged connector from Diagnose. To load it when an agent terminal starts or resumes, enable the
OpenAgentLink feature and add `terminalRoles` to the profile's existing
`openagentlink.json`:

```json
{
  "launcherPath": "C:/Tools/OpenAgentLink/OpenAgentLink.ps1",
  "stateRoot": "C:/ProgramData/OwnerCode/OpenAgentLink",
  "topology": "local",
  "terminalRoles": {
    "codex": "master",
    "grok": "slave"
  }
}
```

Legacy values `architect` / `developer` are still accepted when reading config and map to
`master` / `slave`. An agent without an assigned role starts without a managed connector. Codex
receives the connector for its current launch. Grok loads it from a managed
entry in the Git project's local `.grok/config.toml`, so terminals in that
project share the configured Grok role. The app preserves any user-owned
OpenAgentLink entry. If you disable the feature or remove the Grok role, the
next Grok launch removes the managed entry. Restart existing terminals to
apply changes. The connector uses the installed OAL package and the Hub
profile's Windows-protected credentials.

## Worker rooms

`oc_send` can store each message in an OpenAgentLink room before delivering it to the
worker, so a restart does not lose unconfirmed traffic. This uses a **separate Hub**
for workers only: add a `workers` key to the same `openagentlink.json` (kept when
Preferences saves known fields):

```json
{
  "launcherPath": "C:/Tools/OpenAgentLink/OpenAgentLink.ps1",
  "stateRoot": "C:/ProgramData/OwnerCode/OpenAgentLink",
  "topology": "off",
  "workers": {
    "enabled": false,
    "stateRoot": "C:/ProgramData/OwnerCode/OpenAgentLink-Workers"
  }
}
```

`workers.enabled` defaults to off. When off or absent, `oc_send` behaves exactly as
before and the response has no `room` field. When on, `stateRoot` must be absolute and
different from the main Hub folder; the main `topology` (including `off`) does not
apply. Diagnose for the connector uses the network (`LanHost`) profile against that
workers folder.

On success the `oc_send` response includes `"room": "stored"`. If the Hub or connector
fails, the message still goes through the in-memory inbox and the response includes
`"room": "unavailable"`. After a Hub/connector failure, publishes fail fast for 30
seconds so `oc_send` stays responsive. Messages above 100,000 characters are not
published and follow the same fallback.

Confirmation runs only after the worker has received the turn: a worker that fails to start
leaves its messages in the room, and they come back with the next restart. With rooms on, messages
that waited together reach the worker as one turn. After a restart, Onetho puts the
messages that were never delivered back in each job's inbox, without starting workers.
If the Hub is not up yet, it tries again every minute for an hour. A room the Hub no
longer accepts is replaced by a new one with the next message.

Onetho reads the `workers` key when it starts, so a change needs a restart. The Hub for
workers is set up and started by hand for now, with the `LanHost` topology: the `Local`
profile refuses these messages. Worker rooms are Windows only.

With rooms on, a message sent while a worker is busy reaches it during that turn:

- **Claude and Grok** run the `worker-hook` subcommand after each tool. It returns the waiting
  messages, whole and in order, up to 8,000 characters. A longer message waits for the next
  turn, with the ones behind it. A worker that uses no more tools gets them when the turn ends.
- **Codex** receives them through `turn/steer`. When it refuses, because the turn ended first,
  they start the next turn.

Each worker process gets its own token, kept in memory and refused once the process ends. Only
the worker's own session is answered: its subagents, and agents it starts itself, get nothing. A
Claude role that already passes `--settings` keeps the delivery at the end of the turn.
`oc_steer` also works on Grok: the correction goes ahead of the other waiting messages.

Waking the planner does not depend on worker rooms. For a registered Claude or Grok
planner, `oc_delegate` also returns a `worker-wait` command, for Bash and for PowerShell. The
planner runs it in the background; it exits when one of its jobs finishes or blocks, or when
none is left to wait for, and the planner then calls `oc_check`. Jobs that finish within two
seconds come together. The command prints job ids and states only, and says so if Onetho closes.
Its token opens no other route.

Any other planner, such as Codex, is not woken by a command that ends, so Onetho shows a toast
with the planner name, the job id and the state.

Grok reads hooks only from its own folder, so while rooms are on Onetho keeps
`hooks/onetho-worker.json` under `GROK_HOME`, or `~/.grok` when that is unset. It holds no token,
and in sessions Onetho did not start the hook exits at once. Turn rooms off and start Onetho once
to remove it, for example before uninstalling. With rooms off, workers still start
without those hooks. Writable Claude and Grok workers still receive a job token
to ask questions. Read-only workers receive a token only with rooms on, for message delivery.

## Worker questions

A worker that cannot continue without a decision asks the planner and stays
blocked until the answer arrives. The question does not go through a room. The
answer does, when rooms are on, and is confirmed only after the worker has it.

- **Codex** calls `ask_orchestrator`, given on `thread/start`. `thread/resume`
  does not send the tool again; the conversation keeps it.
- **Writable Claude and Grok workers** run `worker-ask` in the foreground. The command
  waits up to nine minutes, then asks to be run again with no question. Without
  a question it waits for the open one, or collects an answer already given.
- **Read-only Claude and Grok workers** end the turn with the question in their final message.

`oc_send` or `oc_steer` to that job is the answer. `oc_answer` stays for
approvals. A planner answers a question it has read in `oc_check` or
`oc_status`; until then its message waits like any other, so a late answer never
lands on a newer question. One question may be open, up to 8,000 characters. Time spent waiting
does not count toward the job timeout. After 30 minutes with no answer, the
worker is told to decide and say so in its report.

## Job report

Enable **OpenAgentLink** in **Preferences → Features → Agents** for the active profile.
The option is off by default. Open the managed job's report and expand **OpenAgentLink**.
Paste the room, question, Master and Slave participant IDs from the existing exchange
to link it to the job. The section refreshes every 20 seconds while open, with
**Refresh** available on demand.
If a refresh fails, the last successful timeline stays visible with a stale notice.
Select a reply and record an acceptance or rejection with an evidence reference.

- `orchestrator_oal_link` takes the managed `jobId` and a `link` containing the
  lowercase OAL identifiers `roomId`, `questionId`, `masterId` and `slaveId`.
  Legacy `architectId` / `developerId` are accepted when reading stored links. The
  question can target this Slave directly or address the Slave role. The
  backend verifies the question and both memberships before saving the link.
- `orchestrator_oal_timeline` takes the managed `jobId` and returns the linked
  question and matching replies with recipient ACKs. It returns `null` for an unlinked
  job. The read scans up to 1,000 events via `OpenAgentLink.ps1 -Mode Timeline -Role master`.
- `orchestrator_oal_validate` takes `jobId` and an `input` with `replyId`, `decision`
  (`accepted` or `rejected`) and `evidence`. The backend rereads authenticated
  timeline metadata and checks the reply before recording the decision.

The Onetho profile stores the identifiers, state root, topology and latest decision in
`openagentlink-links.json`. Existing links without a topology default to local.
Every timeline read uses the Hub, including after a restart. ACKs record receipt.
Validation and job execution have their own states. A cancelled job keeps the
exchange and any decision already recorded. It cannot record a new decision.

Open Onetho with the intended profile active before trying the pilot. If a profile
switch leaves the in-process orchestrator attached to the previous profile, reopen
Onetho to load the intended profile's jobs.

## Phase 2 checks

The Rust tests cover pagination, replayed events, participant and reply correlation,
read errors, failed writes and link recovery from disk. A Windows loopback fixture
exercised the compiled adapter through the v0.2.0 launcher with a protected synthetic
credential. It read two pages, recovered the link in a new adapter process after the
fixture server restarted and rejected HTTP 401, HTTP 404 and unavailable-server cases.
The installed Onetho app and the real Claude and Cursor sessions are covered by the
later Windows acceptance run.

## Windows Local acceptance

The desktop E2E build used an isolated profile, one seeded job, and a real Local Hub
with launcher contract v1. The published stdio connector sent the question, reply
and ACKs. Tauri link, refresh and validation commands exercised the same backend
used by the job report.

| Identifier | Value |
| --- | --- |
| Job | `job-7009` |
| Room | `24338a6a-79c7-4742-90c9-46f97d0e973b` |
| Question | `924231e1-0313-4a4d-b5ee-dc520fe5b805` |
| Reply | `4eae3e4d-be21-413e-a0ae-f2b3a07a7669` |

Standalone Timeline returned the same exchange. Onetho restored the link, message
IDs and accepted decision after the isolated desktop process restarted. Manual
panel interaction, live agent workers and LanHost acceptance were outside this run.

## Phase 4: Windows pilot run

Run it on an installer built from this branch, with the current OAL Hub installed on the same
machine (Local loopback, or LanHost dual-bind when `topology` is `lan`). Record each ID and result in the pilot issue.

1. **Prepare the room.** Start the Hub. In one room, join the Master and the
   Slave through their MCP configuration. Note the room ID and both participant IDs.
2. **Configure Onetho.** Add `openagentlink.json` to the active profile, as above, and open
   Onetho on that profile.
3. **Start a job.** In an orchestration session, delegate one small task and wait for its report.
4. **Ask through OAL.** From the Master session, send the Slave a question about that task in the room.
   Note the question ID.
5. **Link.** Open the job's report, expand **OpenAgentLink**, paste the room, question, Master
   and Slave IDs and link. Expected: the question appears with no reply yet.
6. **Reply.** From the Slave, read the question, reply to it and acknowledge it. Expected after a
   refresh: the reply appears with its ACK, and validation is still pending.
7. **Validate.** Select the reply and record **Accepted** with an evidence reference, such as the
   job's test result. Expected: the decision is shown next to the reply.
8. **Restart the Hub.** Stop and start it. Expected: during downtime the section keeps the last
   timeline with a stale notice; afterwards the same IDs, ACK and decision are back.
9. **Restart Onetho.** Close and reopen it. Expected: the job, its link, the timeline and the
   decision return, and the worker keeps its own execution status.
10. **Edge cases.**
    - Link a room the Master does not belong to: access error, no contents shown.
    - Cancel a linked job, then reply again from the Slave: the late reply is listed and no new
      decision can be recorded.
    - Refresh several times in a row: each reply appears once.

The pilot passes when every expected result above holds; then phase 5, forwarding one reply to a
reviewer session, can start.
