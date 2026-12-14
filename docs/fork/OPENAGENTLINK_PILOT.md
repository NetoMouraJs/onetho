# OpenAgentLink integration pilot

This proposal covers the Onetho pilot for OpenAgentLink (OAL) milestone 3. Start with one
managed job, one existing room and one tracked request on Windows loopback. Use Claude as
Architect and Cursor as Developer. The first release of the pilot shows the exchange and
supports an explicit validation decision. Forwarding to a reviewer is a separate step.
[OAL roadmap, milestone 3](https://github.com/OwnerCode/oc-open-agent-link/blob/v0.2.0/ROADMAP.md#marco-3--integra%C3%A7%C3%A3o-no-onetho)

**Role rename (post Marco 2.1).** OAL Hub roles are now `master` / `slave` / `reviewer`. Onetho
stores `masterId` / `slaveId`, calls Timeline with `-Role master`, and accepts exclusive
`topology: local | lan | off` in `openagentlink.json` (see [OPENAGENTLINK_BACKEND.md](OPENAGENTLINK_BACKEND.md)).
Historical text below may still say Architect/Developer; treat them as Master/Slave.

## User flow

The worker inspector gains an **OpenAgentLink** section for the selected job. **Link room**
selects an accessible room and an existing question once both participants have joined. The
section shows who sent the request, whether a linked reply arrived, who acknowledged receipt
and whether validation is pending. **Refresh** is available alongside automatic refresh while
the inspector is open. An operator who has checked the result records a decision and a
reference to the evidence from the same section.

```mermaid
sequenceDiagram
    actor U as Operator
    participant A as Architect and Developer
    participant H as OAL Hub
    participant O as Onetho job inspector

    A->>H: Send the question through MCP
    U->>O: Link one job to the room and question
    O->>H: Read the authorized room timeline
    H-->>O: Request and participant IDs
    O->>O: Save the job association
    A->>H: Reply with inReplyTo and acknowledge receipt
    O->>H: Refresh the timeline from the last page
    H-->>O: Reply and receipt events
    O-->>U: Show the reply and pending validation
    U->>O: Record the decision with evidence
    O->>O: Persist the decision against the reply ID
```

## Ownership and persistence

| Owner | Records and controls |
| --- | --- |
| Onetho | Job and planner IDs, process and worktree, approvals, cancellation and restart. Store the link and the validation decision in the active profile. |
| OAL Hub | Rooms, memberships, messages, reply links and receipt ACKs. Serve the authenticated timeline from the Hub's persisted state. |

Use a versioned link record containing the job ID, the configured Hub profile reference, room
ID, question message ID, and expected sender and recipient participant IDs. Scope it to the
Onetho profile and the selected job. A validation record contains the selected reply ID,
decision, evidence reference and timestamp. Use serialized writes and report write failures
before the UI confirms a link or decision.

Keep execution status and validation status independent. A finished turn can still be waiting
for a reply or validation. After restart, show the recovered link and timeline next to the
worker's restored execution status. A cancelled job keeps its history. A late reply stays
visible and cannot resume the worker or complete the workflow. A **Restart** that creates a
new job requires an explicit link for that job. [Restore and job records](../../src-tauri/src/orchestrator_core.rs) ·
[Per-profile data paths](../../src-tauri/src/paths.rs)

## Timeline and permissions

- Read the OAL timeline in the Rust backend. Start at offset zero on restart and use
  `nextAfter` and `hasMore` to consume later pages. Deduplicate by event ID and message ID.
  Keep one refresh in flight per room while the inspector is open, with bounded retries.
  Retain the last successful view with a stale indicator if the Hub becomes unavailable.
- Accept a reply for validation when its kind is `reply`, its `inReplyTo` matches the linked
  question and its sender and recipient match the expected participants in that room.
  Present the correlated reply ID, sender, time and ACK state. Select the reply explicitly
  if several eligible replies arrive.
- The v0.2.0 timeline contains metadata. MCP `read_messages` provides the message text to the
  recipient while the message is unacknowledged. The first pilot shows the linked reply
  metadata and uses the job's own report, diff and test evidence for validation. If reopening
  the full reply body in Onetho after ACK is required, add an authorized history read to
  the Hub before enabling that feature.
- A room ID identifies a room. The Hub authorizes reads against an authenticated member
  with an allowed role. For the controlled local pilot, use the existing member's configured
  identity. Resolve its credential in the backend from a protected profile reference and
  restrict the adapter to timeline GETs against that configured Hub. Keep the bearer out of
  IPC, project data and logs. A future general rollout should have an independently scoped
  read credential. LAN trials require the provisioned HTTPS trust configuration.

[OAL timeline projection](https://github.com/OwnerCode/oc-open-agent-link/blob/v0.2.0/POC/agent-hub-poc-v0.2/src/application/room-timeline.js#L17) ·
[OAL inbox and ACK contract](https://github.com/OwnerCode/oc-open-agent-link/blob/v0.2.0/POC/agent-hub-poc-v0.2/src/application/room-service.js#L129) ·
[OAL HTTP authentication](https://github.com/OwnerCode/oc-open-agent-link/blob/v0.2.0/POC/mcp-evaluation/spike/integration/room-endpoint.mjs#L20)

## Implementation plan

| Phase | Work | Exit condition |
| --- | --- | --- |
| 1. Confirm the local contract | Provision a dedicated OAL v0.2.0 loopback profile for the trial. Use one room with joined Architect and Developer identities. Confirm authorized timeline access and choose a managed Onetho job and a concrete validation criterion, such as a named test result. | One question and one reply can be correlated with participant IDs using the standalone OAL tools. |
| 2. Store the link and read the Hub | Add a small backend adapter and the link store. Wire typed Tauri operations into the existing orchestrator boundary. Resolve a job under the active profile and validate the room, question and participant IDs before saving. Handle missing rooms, permission failures, transport failures and write errors. | Fixture tests cover authorization, pagination, duplicate events, failed writes and restart without messages copied into the link store. |
| 3. Add the inspector section | Render message and receipt states from the timeline. Add manual refresh, an error or stale state, and an explicit validation action with an evidence reference. Export localized strings for EN, pt-BR and zh-CN. | One job shows its own request and replies. An ACK alone leaves validation pending. Only a saved positive decision on an eligible reply completes it. |
| 4. Run the Windows pilot | Capture the job and message IDs, participant identities, timeline events, local execution state and decision. Restart the Hub and the test Onetho instance independently. Exercise an interrupted or cancelled job, an unauthorized room and replayed pages. | The same exchange and validation decision remain visible after restart. Unauthorized or unrelated data stays outside the job view. |
| 5. Try review forwarding | After the local pilot passes, test one supported reviewer session. Add manual forwarding before considering automatic delivery. Track the reply ID and target, and reconcile a crash or an ambiguous send before trying again. Evaluate Codex Reviewer and LAN separately. | One reply reaches the intended reviewer once and only an evidence-backed validation decision completes the workflow. |

Primary Onetho integration points are the [Rust orchestrator commands](../../src-tauri/src/orchestrator.rs),
[command registration](../../src-tauri/src/lib.rs), [typed frontend bindings](../../src/lib/tauri/orchestrator.ts)
and the [worker inspector](../../src/components/OrchestratorPane/OrchestratorInspector.tsx).
Leave the existing planner delivery queue and its cumulative ACK in use for Onetho worker
events. The OAL exchange stays in the Hub. Its `requestId` deduplication covers MCP message
writes. The Onetho `alethe_send` operation can reopen a worker and has no equivalent
idempotency key, so forwarding needs its own durable record before it can be automated.
[Worker messaging and restart](../../src-tauri/src/orchestrator_core.rs)

## Acceptance checks

| Scenario | Expected result |
| --- | --- |
| Normal exchange | The Onetho inspector and standalone OAL show the same room, question, reply and receipt IDs. The job still awaits validation after receipt. |
| Replayed data | A repeated page or a refresh across multiple pages produces one visible entry per reply. A reply for a different question or participant stays outside the job's pending items. |
| Hub restart | The existing room, linked messages and ACKs are visible after the Hub returns. During downtime the inspector reports stale or unavailable data. |
| Onetho restart | The same job link, timeline and saved decision return. An interrupted worker keeps its native execution status and stays stopped until explicitly resumed. |
| Denied access | The backend rejects a bad credential or a room the identity cannot read. The panel reports the access error without exposing contents or credentials. |
| Cancellation and validation | A late reply stays in the history of the cancelled job. A finished turn or ACK never completes validation. A positive decision with the agreed evidence does. |

## Phase 1 checkpoint

Four existing OAL tests passed for the timeline and MCP room tools. A Windows loopback
fixture also ran a complete exchange through the OAL v0.2.0 SDK and HTTP endpoints. The
question and linked reply produced seven events across four pages at a page size of two.
Both receipts and all event IDs survived two Hub restarts. The same request ID reused the
original message. The endpoint returned HTTP 401 without authentication and HTTP 404 for
an authenticated non-member. After ACK, the reply left the recipient's inbox and its
metadata remained in the timeline.

The contract check used SDK clients and an isolated SQLite store. It did not launch agent
sessions or establish an Onetho link. The real Claude and Cursor exchange through the
installed launcher and the Onetho restart remain part of the Windows acceptance run.
