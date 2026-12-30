---
name: onetho
description: Run a piece of work with Onetho workers through the oc_* MCP tools, from choosing a role to checking the result and releasing the worker. Use only when the user asks for Onetho, its orchestrator, a worker or a role, or types /onetho. Do not start it on your own because a task is large.
metadata:
  version: "1"
---

# Work with Onetho workers

The `onetho` MCP server explains its tools; follow it. This page adds how to take one piece of work
from start to end. The user's instructions and the project's own rules come first.

## 1. Check that the tools are here

Look for `oc_status`. If it is missing, do not replace it with scripts or other command lines. Tell
the user what to check:

1. Onetho is open, with Agent orchestration on in Preferences -> Features.
2. In Preferences -> Orchestration, the switch for Claude sessions outside the app is on, and
   `onetho` is not turned off for this folder in `/mcp`.
3. This Claude session was opened after turning it on.

Only Claude Code can give orders from outside Onetho. If a call says that Onetho must be open, ask
the user to open it, then look at `oc_status` before repeating anything.

## 2. Choose who does it

- Read the roles and the quota in `oc_status`. Pick the role that fits and pass only that role: it
  already sets the agent, the model, the effort and the access.
- If the user named a role or an agent, use it. If it is refused, say why and ask. Never switch
  without saying so.
- If no role fits, say so and propose an agent. Ask for `readOnly` when the work only reads.

## 3. Write a complete request

The worker knows nothing about this conversation. Give it:

- the goal, and why it matters;
- the folder and the files to start from;
- what to do, what to leave alone, and the decisions already made;
- how the result will be checked;
- what to send back, and to stop and say so when something blocks it.

Keep one unit of work per task. Never include passwords, tokens or keys. Say that it must not commit,
push or publish, unless the user asked for that. Then tell the user the job id and who runs it.

## 4. Wait and answer

A slow worker is not a lost one: do not send the same work twice. When a worker asks something,
answer only what the user already decided. Otherwise ask the user.

## 5. Check before you accept

A report is not proof. Read the files it changed and run the checks you named. If something is wrong,
send the exact problem to the same worker. Start a new worker for new work.

## 6. Finish

Release the worker when nothing else is needed from it. Tell the user what was done, what you checked
and what was not checked.
