---
name: opencode-ticketing
description: Use for multi-step or long-lived engineering work — create a ticket to get a ticket number, add a numbered todo item, delegate tickets (with their numbers) to subagents. Tickets survive across sessions and repos.
---

# Ticketing

A ticket is an **immutable record with an append-only comment stream; status
is the only field that ever changes.** The todo list is ephemeral ordering.

## The flow: create, comment, change status

1. New task → `ticket_add todo="one-line summary" md_content=<the full
   spec>` → returns the permanent ticket number **N**. The owner is YOUR
   session id, provided by the harness for every tool call — there is no
   owner parameter. The body is written ONCE, here — there is no rewrite
   action. The database copy is the record; keep the plan file in the
   repo's gitignored `.tmp/tickets/NNN_slug.md` scratch only while
   drafting.
2. `todowrite` — append item **`N: <descriptive name>`** at the END of the
   list. Front-jump only when the user says "do it next" or gives an
   explicit order. Closing the item closes ticket N automatically.
3. Everything after creation is a comment — and a comment is a SHORT
   go/no-go note: done / not done / blocked, 1000 chars max:
   `ticket_comment id=N content="..."`. Long reports NEVER go on the
   ticket: detail lives in the agent's final response (or a gist). One
   comment at a time.
4. Status is the only mutation: `ticket_status id=N session_id=<OWNER session id>
   status=…` (pending|in_progress|completed|cancelled|superseded), or the
   todo mirror does it for you. To supersede: set the status and name the
   replacement ticket in a comment — the old ticket is marked soft-deleted
   (hidden from lists; `include_deleted=true` reveals it). Nothing is ever
   hard-deleted.

## Delegation — the stack/burndown cycle

1. Orchestrator creates the ticket (body self-contained before launch),
   pops it, hands the subagent ONLY the ticket number — never a path.
2. Subagent's first two calls are READS: `ticket_get id=N` (body +
   comments are its full instructions), then `ticket_rules` — obey
   every rule it returns. NO write to the ticket is a prerequisite for
   starting work: read, then work; comments are reports, never setup. It
   never edits the ticket. It returns a report — it does NOT commit,
   branch, push, open PRs, watch/poll CI.
3. Orchestrator, on return: marks the todo done + ticket complete
   (burndown, never delete), then re-runs the gate itself.
   - **Green** → orchestrator commits (and may push).
   - **Red** → orchestrator raises a follow-on todo + ticket, pushes it
     onto the stack, works it next. Iterate until green.
4. No CI monitoring until all tickets are done. AppVeyor orphans ignored.

### One ticket per subagent

A delegatee carries exactly ONE ticket — never multiple. Grouping several
tickets into one subagent couples their gates: one red verdict stalls the
batch, one agent's edits trample another lane's files, and the orchestrator
cannot commit per ticket on green (the cycle's atomic step).

Organize the work so each ticket is a DELIVERABLE AND TESTABLE UNIT:

- One ticket per subagent; the delegatee's `ticket_get` names that ticket
  alone.
- Tickets that touch the same files are SEQUENCED: the next delegation
  launches only after the previous one returned AND landed (gated +
  committed).
- Parallelism is per-lane (different apps/directories as parallel
  single-ticket delegates), never per-batch.
- If two tickets cannot be separated, they are one ticket — merge the body —
  or split until each is deliverable and testable alone.

**Boilerplate reduction.** Every subagent prompt should NOT re-state the
standing rules (no commit/push, no rm/reset/stash, tee clobber files,
bare-env macOS proof, etc.). Instead, the subagent's first actions are to
call `ticket_get id=N` and **`ticket_rules`** and obey the returned
rules. The tool is the single source of truth for delegee rules.

### The MODEL LAW — no launch inherits a default model

A launch NEVER inherits a default model. Each spawn either overrides the
model explicitly (`provider/modelID` — the cheap flash lanes, e.g.
`openai/<flash-model>`, `deepseek/<flash-model>`, `kimi/<flash-model>`) or
names a config agent FIXED to one. Expensive models are launched ONLY on the
user's explicit word, for named work (e.g. mathematics), and the spawned
session is then monitored. A default spawn is a fault, not a shortcut.

Fix the lane in a config profile and launch by profile: the fixed-profile
naming convention is `sub-agent-flash-<lab>` — e.g. `sub-agent-flash-openai`,
`sub-agent-flash-deepseek`, `sub-agent-flash-kimi`. The profile names the
lab; the docs stay generic: whatever model your machine keeps cheap goes in
the profile. Before
trusting a profile, verify the model it actually serves from the session
records — model and provider are recorded per message.

The law binds delegates too: any agent that spawns further agents passes it
down.

## Rules

- `session_id` IS the opencode session id (`ses_…`) — one id, no other. The
  harness provides it on every tool call; `ticket_session_id` returns it.
  `add` fills it in automatically — there is no owner parameter. A delegator
  handing work to a delegatee NAMES the
  session id the delegatee must use (on `ticket_status` and `ticket_list`).
  To adopt another session's tickets: `list session_id=<that session id>`.
  Access is by ticket number everywhere else (`ticket_get id=N`,
  `ticket_comment id=N`). Mutations outside the owner's namespace are refused
  and the error names the owner.
- `list` requires the session id to query (`list session_id=<session id>
  [status=…] [type=|types=] [include_deleted=true]`); `all=true` lists every
  session's. Soft-deleted tickets are hidden unless `include_deleted=true`
  (superseded tickets are marked deleted). An agent must know which session it
  is querying.
- Comments are short go/no-go notes (done / not done / blocked, 1000 chars
  max) — never essays. Long reports live in the agent's final response
  (or a gist), never on the ticket. Any session may append (the author is
  the calling session, stamped automatically); only the owner may change
  status.
- The body (`md_content`) is written once at `add`; it is never rewritten.
  Comments are the record after that — like a Jira issue: description is
  the spec, comment stream is the history.
- Recovery (crashed session): `ticket_list session_id=<your session id>`,
  rebuild the todo list from your pending/in_progress rows (or `all=true`).
- Never read the sqlite file directly — use the `ticket` tools.
- Errors are structured: every failure returns
  `{code, message, corrected_call}` — re-emit `corrected_call` verbatim
  (fill any `<fill: …>` placeholder) and the call succeeds. The legal
  parameter set of each tool is defined by an RFC 8927 (JSON Type
  Definition) schema and validated before the call runs: unknown
  parameters, wrong types and illegal values are rejected outright.

## Setup (once per environment, with the user's permission)

The `ticket` tool comes from this repo's `v2.2.1/ticket.ts`; the companion
`todo-protocol.ts` owns todo-list mechanics. Install per the README, then
confirm the `ticket` tool exists and `todowrite`'s description begins
"Maintain the session todo list."
