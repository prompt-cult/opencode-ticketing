---
name: opencode-ticketing
description: >-
  Use for multi-step or long-lived engineering work — create a ticket to get a ticket number, add a numbered todo item,
  delegate tickets (with their numbers) to subagents. Tickets survive across sessions and repos.
---

# Ticketing

A ticket is an **immutable record with an append-only comment stream; status is the only field that ever changes.** The
todo list is ephemeral ordering.

## The flow: create, comment, change status

1. New task → `ticket_add todo="one-line summary" md_content=<the full spec>` → returns the permanent ticket number
   **N**. The owner is YOUR session id, provided by the harness for every tool call — there is no owner parameter. The
   body is written ONCE, here — there is no rewrite action. The database copy is the record; keep the plan file in the
   repo's gitignored `.tmp/tickets/NNN_slug.md` scratch only while drafting.
2. `todowrite` — append item **`N: <descriptive name>`** at the END of the list. Front-jump only when the user says "do
   it next" or gives an explicit order. Closing the item closes ticket N automatically.
3. Everything after creation is a comment — and a comment is a SHORT go/no-go note: done / not done / blocked, 1000
   chars max: `ticket_comment id=N content="..."`. Long reports NEVER go on the ticket: detail lives in the agent's
   final response (or a gist). One comment at a time.
4. Status is the only mutation: `ticket_status id=N session_id=<OWNER session id> status=…`
   (pending|in_progress|completed|cancelled|superseded), or the todo mirror does it for you. To supersede: set the
   status and name the replacement ticket in a comment — the old ticket is marked soft-deleted (hidden from lists;
   `include_deleted=true` reveals it). Nothing is ever hard-deleted.

## Opening the ticket GUI

When asked to open the ticket GUI after creating tickets, use the embedded browser and the session-scoped route:
`http://127.0.0.1:8099/ui/<session_id>/` (replace the placeholder with the session id whose tickets should be visible;
for coordinated agent work, use the coordinator's session id. Obtain it with `ticket_session_id` or from the known
ticket owner; do not guess). Use the ticket service's configured port if it differs from `8099`. The supported route is
`GET /ui/<session_id>/` (a trailing slash is optional). Do not open `/ui/` for this follow-up: that route lists tickets
from every session. Use it only when the user explicitly asks for the all-session view. Use the focused view to keep the
current queue and progress visible: create tickets as work is accepted, update status and concise progress as work
proceeds, keep batches manageable, use milestones, and surface stalled or attention-needed work. This helps people plan
attention, rebalance work, and decide when to provide input or ship.

## Delegation — the stack/burndown cycle

1. Orchestrator creates the ticket (body self-contained before launch), pops it, hands the subagent ONLY the ticket
   number — never a path.
2. Subagent's first two calls are READS: `ticket_get id=N` (body + comments are its full instructions), then
   `ticket_rules` — obey every rule it returns. NO write to the ticket is a prerequisite for starting work: read, then
   work; comments are reports, never setup. It never edits the ticket. It returns a report — it does NOT commit, branch,
   push, open PRs, watch/poll CI.
3. Orchestrator, on return: marks the todo done + ticket complete (burndown, never delete), then re-runs the gate
   itself. - **Green** → orchestrator commits (and may push). - **Red** → orchestrator raises a follow-on todo + ticket,
   pushes it onto the stack, works it next. Iterate until green.
4. No CI monitoring until all tickets are done. AppVeyor orphans ignored.

### One ticket per subagent

A delegatee carries exactly ONE ticket — never multiple. Grouping several tickets into one subagent couples their gates:
one red verdict stalls the batch, one agent's edits trample another lane's files, and the orchestrator cannot commit per
ticket on green (the cycle's atomic step).

### The MODEL LAW — no launch inherits a default model

Every subagent launch either **overrides the model explicitly** (provider/modelID — the cheap flash lanes, e.g.
`openai/<flash-model>`, `deepseek/<flash-model>`, `kimi/<flash-model>`) or **names a config agent fixed to one**
(the fixed-profile naming convention `sub-agent-flash-<lab>`, e.g. `sub-agent-flash-openai`). A bare spawn is a fault, not a shortcut: an inherited default is how an
ordinary delegation lane lands on an expensive frontier model and burns a monthly quota in an hour of agentic cache
re-sends.

- Expensive models are launched ONLY on the user's explicit word, for named work (e.g. mathematics), and the spawned
  session is then monitored.
- The law binds delegates too: any agent that spawns further agents passes it down.
- Every agent that watches CI uses the gh-actions-monitor skill (`pr-checks` for PRs, `run` for workflow runs), always
  naming `--repo`, blocking until the monitor settles (exit codes 0/2/3/4/5). Never a hand-rolled `gh pr view` loop,
  never `gh pr checks N --watch`, never `gh run watch`. Record the run id, head SHA and monitor log path in the report.
- Keep long-running delegates warm with on-demand compaction at safe boundaries (never mid-work), per the
  subagent-on-demand-compaction skill. When re-tasking a live agent, decide compaction by distance: a closely related
  follow-on ticket keeps its context (compact nothing, rename the title, hand the next ticket); a complete pivot
  compacts first (fresh context for the new lane, the old lane's specifics live in reports and tickets on disk).
- Titles follow the work: when a session's nature changes - it takes a new ticket, its scope is re-cut, or it ships
  something it did not start with - the coordinator renames the session title to name the ticket it is actually on
  (stale titles mislead the operator's console). A compacted or steered session that outlived its original brief gets
  its title updated as part of the steer, never left behind.
- **Write tickets that are specific and rule-reinforcing.** A weak ticket is the standing mistake to avoid. Every ticket
  body carries, explicitly: the deliverable and its done-when; the obligations that bind the delegate (scoped files
  only, no commit/push/branch/stash/worktree unless granted, tees one-writer-per-path in a FRESH number band, wall
  times, `.tmp/report-<N>.md`, ONE ≤1000-char go/no-go comment, two-strike rule, read AGENTS.md/skill docs first, never
  touch other lanes' paths); the standing CI law (gh-actions-monitor, never `--watch`; use it only if the release grant
  covers pushes); the machine conditions and their exact scope (dev lanes vs release gate); and what to do on red (stop
  after two honest attempts, NO-GO comment + report, no improvisation, no workarounds the gate's integrity would
  inherit). Delegatees read `ticket_get` + `ticket_rules` FIRST — make that explicit in the launch prompt. The ticket
  body is self-contained; a delegate should need nothing else but the records it names.
- Release tickets are the deliberate exception to the no-push/no-release default: when the ticket's PURPOSE is the
  release, the body grants the delegate explicit, scoped authority to commit, push, tag and publish (never
  `--no-verify`, no new branches), states the exact artefacts to ship, and the operator's word records the grant.
  Outside a release ticket the default stands: verify, stop, hand back.
- Per-spawn override is honoured (`provider/modelID`, variant optional) and config profiles are honoured once two
  conditions hold: the profiles live under the config's `agents` key, and a profile intended for delegation carries
  `mode: "subagent"`. The legacy `agent` key is silently ignored for model resolution — a launch pinned there falls
  through to the runner default. A reloaded session serves profile spawns on the pinned model. Verify a profile at
  launch from the session records before trusting it.

### Deliverable and testable
Organize the work so each ticket is a DELIVERABLE AND TESTABLE UNIT:

- One ticket per subagent; the delegatee's `ticket_get` names that ticket alone.
- Tickets that touch the same files are SEQUENCED: the next delegation launches only after the previous one returned AND
  landed (gated + committed).
- Parallelism is per-lane (different apps/directories as parallel single-ticket delegates), never per-batch.
- If two tickets cannot be separated, they are one ticket — merge the body — or split until each is deliverable and
  testable alone.

**Boilerplate reduction.** Every subagent prompt should NOT re-state the standing rules (no commit/push, no
rm/reset/stash, tee clobber files, bare-env macOS proof, etc.). Instead, the subagent's first actions are to call
`ticket_get id=N` and **`ticket_rules`** and obey the returned rules. The tool is the single source of truth for delegee
rules.

**Delegation relay — no editorialising.** Delegation relay carries the delegator's exact words and nothing more — if the
user did not say it, it is not to be said; relaying more borrows the user's authority and is insubordination. When
unsure what was meant: say you do not know. The art is what is not said.

## In-flight thinking review

In-flight thinking review is an optional coordinator technique for catching a material approach error while a build
delegate is still working. It is not a required ceremony, a second acceptance gate or permission to micromanage.

### Delegation tone

The coordinator supplies the definition of done, constraints, evidence and faithful user intent, not an implementation
script. The delegate holds the pen: it may choose a better approach, change its mind, improve adjacent code, or push
back on ambiguity and contradiction. An off-hand prescriptive phrase silently turns a coordinator guess into a
requirement; the resulting churn, corrections and context pollution compound as N-squared drag. Use clear targets and
rigorous review with minimal prescription. Iterate quickly, apply the Boy Scout rule, and treat informed pushback as a
feature rather than disobedience.

A delegate normally finishes its ticket, but may stop before or during work when a material ambiguity or contradiction
in the requirements, code, tests or related modules would send it down the wrong path. It must cite the exact
conflicting evidence and the decision needed. Adjacent inconsistencies that do not block the outcome are observations
to report, not permission to expand scope silently. The coordinator routes material challenges to the user or
Designer; rapid human-on-the-loop feedback replaces the legacy assumption that a delegate must execute a
contradictory prompt without question.

A delegate steer has four parts: outcome, authoritative facts and constraints, user steers with their strength markers intact, and review criteria. The delegate keeps sequence, design and implementation choice. Scope a skill citation to the step it governs and reconcile any apparent conflict before sending. Keep one authority per fact: point at the document rather than restating it into a second spec-of-record.

### Delegation examples

These are sender-side checks for the Coordinator, not scripts the delegate must follow.

#### Scope a skill citation to the step it governs

**Before:** "First load `deleting-dead-code` and delete the stale logic. Then port the corrected logic and run the full gates."

**After:** "Ticket N's acceptance contract is the outcome. The user asked that stale logic actually be removed, not preserved; load `deleting-dead-code` for that removal step. It governs the deletion only, not the rest of your task. You choose the sequence that delivers the outcome. If the skill and this message seem to conflict, cite the conflict and stop."

**Protects:** two opposing process authorities must not reach the delegate unreconciled. A skill citation scopes one step; it is not a task-level implementation mandate.

#### Preserve the strength of a user steer

**Before:** "CURRENT IMPLEMENTATION STEER: before product edits, validate the maths in a sidecar."

**After:** "Operator steer, relayed with its original strength: sidecar validation is a suggestion for how to work, not an acceptance gate. Use it if it helps; the acceptance contract is unchanged."

**Protects:** never upgrade a tip into a precondition, downgrade a mandate into a hint, or add sequencing the user did not give. Strength markers are part of the intent.

#### Point at the authority; do not re-list it

**Before:** "Pay particular attention to the report's ten points: <ten-item restatement>. Also implement the complete design: <compressed spec restatement>."

**After:** "Authority: `<named report/spec>` — read it in full. Required end state: `<one-line outcome and acceptance contract>`. Constraints: `<no-go zones and escalation path>`. If the authority and this message conflict, cite the exact conflict and stop for Designer advice."

**Protects:** one authority per fact. A re-listed checklist becomes a second spec-of-record, imposes the Coordinator's reading and consumes context the delegate needs for the work.

### Roles

- **Coordinator** owns delegation, review, steering, tickets, gates, commits and pushes.
- **Designer** is the higher-level review lane: investigator and adviser on the approach, architecture and
  specification. This role is not the ticket planner.
- **Build delegate** implements the ticket, normally on a flash model.
- **Release/verification delegate** independently checks or ships the result.

The coordinator may keep a lane warm across closely related corrections. Work passed back to the designer or builder
does not by itself require compaction: the warm context is often the reason to return it to the same agent.

### When it is useful

Use judgement rather than a fixed trigger. A review can be useful when the build delegate has done substantial
investigation and starts changing files, when the user notices a possible ambiguity, or after the delegate returns but
before the coordinator accepts its report. Early reviews are most valuable on a large new feature; small or routine work
usually needs only normal review on return.

Do not interrupt useful work merely because a review is due. Let the delegate finish when the suspected issue is minor,
speculative or cheaper to remove after return. Interrupt only for material wrongness, unsafety or an explicit stop.

### Bounded evidence collection

1. Scope Total Recall to the exact build session. Never search the whole store.
2. Run `he_said_she_said_they_did` for that session to recover the material sequence of user instructions, assistant
   output and tool calls. A busy build session may contain tool calls but little or no assistant prose.
3. Extract the session's thinking/reasoning to a file. Use a line histogram or equivalent size map to choose a bounded
   window rather than reading the entire history by default.
4. If the thinking is small, read it whole. Otherwise read the beginning and the newest substantive section, adapting
   the budget to the question. A rough starting budget is 5,000 tokens at each end, not a hard limit.
5. Inspect the underlying tool results and changed-file evidence supporting any suspected problem. Do not issue a steer
   from a histogram or an isolated reasoning fragment alone.

The live current session cannot be reliably indexed while it is being written; use index-independent extraction for it.
Never issue an unbounded `fast-check`.

### Review output and delivery

The designer writes a short report under `.tmp/` with the evidence boundary, finding and at most a few precise steers.
"No new steer warranted" is a valid result. The report is advice, not an acceptance verdict.

The coordinator checks the evidence before forwarding a steer. Deliver it to the build delegate at a safe boundary; a
queued message may need a brief poke after the delegate yields. Do not repeatedly interrupt a large write to force
immediate consumption.

Record the resulting direction on the ticket when it changes the work. Use a short comment for an ordinary correction.
If the original ticket was materially mis-specified, create a fresh superseding ticket instead of rewriting scope
through comments. For a large reset, the coordinator may cancel the delegate, compact it at the resulting idle boundary,
and resume the same session on the superseding ticket. Cancellation halts a subagent; it does not delete it.

### Design pivots, deletion and indicative tests

On a material design pivot the Designer identifies the tests and documentation the new design contradicts, and
suggests the test intent the new design implies. The Coordinator verifies that identification, deletes the stale
material and aligns the specification before the Builder proceeds.

For complicated mathematics or transformations, the Designer should also write a small executable specification
in ignored `.tmp/` scratch and run smoke assertions, using the results to refine the prose and executable sketch
until they agree. A ticket may point to that named scratch file as a strong, concrete suggestion of the intended
behaviour. It is not the final solution, not above the required outcome and not the production test suite. The
Builder may transcribe or reimplement it and may challenge contradictions, ambiguities or missing cases with
evidence.

The Coordinator may add a placeholder skeleton only when it is explicitly indicative, non-authoritative and
incomplete. The Coordinator must not implement code under test, invent passing assertions, or run tests during this
deletion and placeholder lane. The normal pre-commit gates remain Coordinator-owned.

The Builder retains independence over real tests and public-path Red/Green, and may split, move, replace, extend or
reject the hint. This preserves MDD/TDD and removes stale-test gravitational pull without making the hints
authoritative.

## Running agents — preserve momentum and review on return

A delegatee producing useful work in the assigned direction should be allowed to finish that work. The unit of
delegation is: assign the ticket, let the agent work, review the returned change, then run the gate. Do not introduce
context switches while that unit is in progress. The bounded in-flight thinking review above is the exception for a
material, evidence-backed approach concern; it does not make routine steering or discussion mid-task acceptable.

Do not interrupt, steer, pivot, stop or restart a working agent for:

- a discussion with the User about what the agent is doing;
- a clarification requested by the User;
- a speculative improvement or a cleaner terminology choice;
- a course correction that can be reviewed after the agent returns; or
- the orchestrator's own reinterpretation of the ticket.

Answer the User's questions without changing the agent's assignment. Record possible follow-ups for the review. A
discussion is not an instruction to pivot; the User will explicitly stop the agent or order a change when that is
wanted.

Intervene during work only when the current work is materially wrong or unsafe to continue — for example, it is
weakening a required invariant, working on the wrong ticket, damaging data, or is expressly ordered stopped by the User.
Even then, use the smallest necessary interruption and record the reason.

On return, compare the result with the ticket, run the gate, and decide what needs correction. Prefer a warm follow-on
session for the same lane; compact between tickets when accumulated context warrants it. Batch non-urgent updates at
that safe boundary instead of injecting them mid-task. Never compact a busy agent.

## Todo row labels

1. **Ticket number only** — a ticket-backed row starts with the number; item numbers only when there is no ticket.
2. **PR-style type** — ad hoc: `bug`, `feature`, `docs`, `chore`, anything useful.
3. **Locality when localizable** — components after the type, slash-separated (`bug rust/verus`, `docs lean/tla+`); ad
   hoc, moving, never exhaustive; absent means the work is everywhere. Purpose: seeing parallel lanes and sequencing at
   a glance.

## Rules

- `session_id` IS the opencode session id (`ses_…`) — one id, no other. The harness provides it on every tool call;
  `ticket_session_id` returns it. `add` fills it in automatically — there is no owner parameter. A delegator handing
  work to a delegatee NAMES the session id the delegatee must use (on `ticket_status` and `ticket_list`). To adopt
  another session's tickets: `list session_id=<that session id>`. Access is by ticket number everywhere else
  (`ticket_get id=N`, `ticket_comment id=N`). Mutations outside the owner's namespace are refused and the error names
  the owner.
- `list` requires the session id to query (`list session_id=<session id> [status=…] [type=|types=]
  [include_deleted=true]`); `all=true` lists every session's. Soft-deleted tickets are hidden unless
  `include_deleted=true` (superseded tickets are marked deleted). An agent must know which session it is querying.
- Comments are short go/no-go notes (done / not done / blocked, 1000 chars max) — never essays. Long reports live in the
  agent's final response (or a gist), never on the ticket. Any session may append (the author is the calling session,
  stamped automatically); only the owner may change status.
- The body (`md_content`) is written once at `add`; it is never rewritten. Comments are the record after that — like a
  Jira issue: description is the spec, comment stream is the history.
- Recovery (crashed session): `ticket_list session_id=<your session id>`, rebuild the todo list from your
  pending/in_progress rows (or `all=true`).
- Never read the sqlite file directly — use the `ticket` tools.
- Errors are structured: every failure returns `{code, message, corrected_call}` — re-emit `corrected_call` verbatim
  (fill any `<fill: …>` placeholder) and the call succeeds. The legal parameter set of each tool is defined by an RFC
  8927 (JSON Type Definition) schema and validated before the call runs: unknown parameters, wrong types and illegal
  values are rejected outright.

## Setup (once per environment, with the user's permission)

The `ticket` tool comes from this repo's `v2.2.1/ticket.ts`; the companion `todo-protocol.ts` owns todo-list mechanics.
Install per the README, then confirm the `ticket` tool exists and `todowrite`'s description begins "Maintain the session
todo list."

## FOREGROUND — the delegation exception (the HiTL/HoTL security mode)

When the user says a ticket or task is to be worked IN THE FOREGROUND, the OUTER (coordinator) agent must do the work
itself: NO delegation of that work to a background subagent. Foreground work is done live, in front of the user:

- HiTL — human-in-the-loop: the human approves or acts at each step, or
- HoTL — human-on-the-loop: the human watches in real time and can halt at any moment.

This is the mode for tasks gated by 2FA where the human must see every click — for example, a task that requires browser
automation, logged in behind 2FA (the user enables "Allow JS execution" per tab), to change sensitive settings. It is
also faster: no subagent spin-up, no compaction latency, no loss of human visibility.

## Rust supplemental — verification scope (don't waste time)

The point of every verification rule is to ensure the quality of the committed code. Running tests repeatedly or code
formatters repeatedly wastes time and burns tokens. Apply judgment; do not turn the rules into costly pantomime.

- **Tests are scoped to the logic changed.** The implementing agent runs the tests that cover its change, gets them
  green, then runs the full `cargo test --locked` ONCE with `timeout 30` — the hard cap. Never wrap a test run in a
  longer timeout (e.g. 180s). As the per codechange tests should recompile the code the full run is expected to be from
  compiled code so the hard limit applies.
- **Test execution is the measured item.** 30s is the cap on test execution on all test runs after compilation. If the
  single compile+test run finishes only marginally above 30s because of compilation, one compile-free test retry is
  justified to isolate test execution. Yet you should not run the full tests without running just the test scoped to
  your change so wasted test runs suggest you are not writing tested code which raises user concern.
- **The orchestrator owns formatting and linting.** Delegatees do NOT need to run `cargo fmt` or `cargo clippy`. The
  orchestrator should run them as they are part of the before-commit gate and the delegatee does not commit so would be
  wasting time. Running them in both places duplicates work that the outer agent must do anyway and so wastes time.
- **Report wall times.** Record new-test and full-suite results with wall times in the delegate's report; the
  orchestrator uses that as the single authoritative measurement. The tests output the test time and details if the test
  time is 19s and the wallock was 32s then obviously a rest is unjustified as the user can see that 19s is not above 30
  is it? no. so that 32-19=13s is what? compilation. now get out of here before you get into more hot water.

Other languages that use static analysis and a managed toolchain (for example Python with ruff/mypy or a formatting
gate) may adopt a similar "don't waste time" approach: scope tests to the change, one authoritative full run, and keep
lint/format owned by the orchestrator's pre-commit gate.
