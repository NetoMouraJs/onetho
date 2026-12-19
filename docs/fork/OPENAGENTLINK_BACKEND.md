# OpenAgentLink pilot backend

The pilot uses an existing OpenAgentLink v0.2.0 installation and its local Windows
profile. Add `openagentlink.json` next to `orchestrator-jobs.json` in the active Onetho
profile. Use the trusted OAL launcher installed on this machine and the state root of the
local Hub that hosts the room.

```json
{
  "launcherPath": "C:/Tools/OpenAgentLink/OpenAgentLink.ps1",
  "stateRoot": "C:/ProgramData/OwnerCode/OpenAgentLink"
}
```

The launcher uses the local Architect credential. The Windows account running Onetho
must be the account that can decrypt it, and that Architect must belong to the room.
The stock launcher reports an unavailable Hub, invalid credentials and inaccessible
rooms through the same error.

## Terminal roles

To load the connector when an agent terminal starts or resumes, enable the
OpenAgentLink feature and add `terminalRoles` to the profile's existing
`openagentlink.json`:

```json
{
  "launcherPath": "C:/Tools/OpenAgentLink/OpenAgentLink.ps1",
  "stateRoot": "C:/ProgramData/OwnerCode/OpenAgentLink",
  "terminalRoles": {
    "codex": "architect",
    "grok": "developer"
  }
}
```

An agent without an assigned role starts without a managed connector. Codex
receives the connector for its current launch. Grok loads it from a managed
entry in the Git project's local `.grok/config.toml`, so terminals in that
project share the configured Grok role. The app preserves any user-owned
OpenAgentLink entry. If you disable the feature or remove the Grok role, the
next Grok launch removes the managed entry. Restart existing terminals to
apply changes. The connector uses the installed OAL package and the local
Hub profile's Windows-protected credentials.

## Job report

Enable **OpenAgentLink** in **Preferences → Features → Agents** for the active profile.
The option is off by default. Open the managed job's report and expand **OpenAgentLink**.
Paste the room, question, Architect and Developer IDs from the existing exchange
to link it to the job. The section refreshes every 20 seconds while open, with
**Refresh** available on demand.
If a refresh fails, the last successful timeline stays visible with a stale notice.
Select a reply and record an acceptance or rejection with an evidence reference.

- `orchestrator_oal_link` takes the managed `jobId` and a `link` containing the
  lowercase OAL identifiers `roomId`, `questionId`, `architectId` and `developerId`.
  The question can target this Developer directly or address the Developer role. The
  backend verifies the question and both memberships before saving the link.
- `orchestrator_oal_timeline` takes the managed `jobId` and returns the linked
  question and matching replies with recipient ACKs. It returns `null` for an unlinked
  job. The read scans up to 1,000 events.
- `orchestrator_oal_validate` takes `jobId` and an `input` with `replyId`, `decision`
  (`accepted` or `rejected`) and `evidence`. The backend rereads authenticated
  timeline metadata and checks the reply before recording the decision.

The Onetho profile stores the identifiers, state root and latest decision in `openagentlink-links.json`.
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

## Phase 4: Windows pilot run

Run it on an installer built from this branch, with the OAL v0.2.0 Hub installed on the same
machine. Record each ID and result in the pilot issue.

1. **Prepare the room.** Start the Hub. In one room, join the Architect (Claude Code) and the
   Developer (Cursor) through their MCP configuration. Note the room ID and both participant IDs.
2. **Configure Onetho.** Add `openagentlink.json` to the active profile, as above, and open
   Onetho on that profile.
3. **Start a job.** In an orchestration session, delegate one small task and wait for its report.
4. **Ask through OAL.** From Claude, send the Developer a question about that task in the room.
   Note the question ID.
5. **Link.** Open the job's report, expand **OpenAgentLink**, paste the room, question, Architect
   and Developer IDs and link. Expected: the question appears with no reply yet.
6. **Reply.** From Cursor, read the question, reply to it and acknowledge it. Expected after a
   refresh: the reply appears with its ACK, and validation is still pending.
7. **Validate.** Select the reply and record **Accepted** with an evidence reference, such as the
   job's test result. Expected: the decision is shown next to the reply.
8. **Restart the Hub.** Stop and start it. Expected: during downtime the section keeps the last
   timeline with a stale notice; afterwards the same IDs, ACK and decision are back.
9. **Restart Onetho.** Close and reopen it. Expected: the job, its link, the timeline and the
   decision return, and the worker keeps its own execution status.
10. **Edge cases.**
    - Link a room the Architect does not belong to: access error, no contents shown.
    - Cancel a linked job, then reply again from Cursor: the late reply is listed and no new
      decision can be recorded.
    - Refresh several times in a row: each reply appears once.

The pilot passes when every expected result above holds; then phase 5, forwarding one reply to a
reviewer session, can start.
