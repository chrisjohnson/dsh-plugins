# dsh-kanban

A ticket-centric workflow plugin for DeepSeek Harness. Tickets live in SQLite;
code drives them through one flat plan session and one build session that
implements, reviews and then carries approval, with a code-gated review result
and a human who closes the ticket. Agents return structured data by calling
tools, not by printing JSON.

## Install

```sh
dsh plugin --profile web add "git+https://github.com/chrisjohnson/dsh-plugins.git#dsh-kanban-v<version>&path:/packages/kanban"
```

The bundle mounts `id: kanban` with no config. Put the complete config section
in the deployment profile.

## Ticket flow

```text
plan session
  native ask_user_question (interactive) or self-judgement
  kanban_submit_plan
      ↓
build session
  kanban_submit_implementation
  kanban_submit_review
  fail → implement again in the same session
      ↓ review pass with one done_when row per plan id
      ↓ and acceptance_coverage for every stored acceptance
      ↓ (a pass whose only unmet rows are deferred ones passes)
  approval — the same session, flipped to the approver phase (attention card)
  the agent hands the work over and asks; kanban_approve, kanban_discard,
  kanban_submit_plan
      ↓ approve
   done

kanban_plan (read-only) is available in every session and returns the plan,
its conditions and the latest review, so a session can re-read the contract it
is working against instead of trusting its own summary of it.
```

Approval is a **phase**, not a session. The session that wrote the code and
reviewed it is the one that asks the human what to do with it: it keeps its
workspace, its history and its tools, its phase role flips to `approver`, and it
moves onto the configured approver route. There is no separate approval session
to launch, and no second conversation to catch up on what was built.

There is no verification session. The review is checked in code against the
original plan and acceptance: every planned done_when id must be present with
met/confidence/evidence, and every acceptance statement must be covered. A
missing or incomplete review goes back to implementation. Only when that code
gate passes does the ticket enter human approval.

Columns are **intended state** — where you want the ticket to live — and the
engine never moves a ticket between them on its own. Whether work is happening
is a card-level visual status computed from live facts: a blue pulsing dot and
glow while a workflow turn is in flight, a red glowing card when the engine has
parked the ticket for a human (a failure, a question, or approval), and a plain
grey card otherwise.

Since 0.13.1 a red card also covers the wait *inside* a turn: when a session
pauses mid-turn on an unanswered approval prompt (the harness `approval/asked`
… `approval/decided` pair) or an unanswered `ask_user_question`, the card shows
**Awaiting approval** or **Waiting on you** instead of pretending work is
happening. This needs no configuration: there is no new config key, no schema
change and no tool change — the durable session log already carried the fact,
and the board now reads it.

Needs attention is a state, not a parking brake or a column. The moment any
session attached to a parked ticket starts a turn — you answering the engine's
question, driving the build by hand, or talking an approval through — the park
lifts in place and the card turns blue, and the engine will not inject a role
prompt into a session that already has a turn running. When that turn ends
without a structured submission the card returns to red with the reason it had
before; a `kanban_submit_*` call from the same turn advances the ticket as
usual.

Plan and verify sessions start once in the **standard preset**; a build session
starts in the preset the ticket chose, or the harness default when it did not
choose one. Either way a session uses its preset's natural system prompt and has
every tool that preset gives a normal session. The plugin does not rebind
presets mid-session, install a custom system prompt, or register a tool guard.
The sandbox mode follows the session's **purpose** plus the ticket's write-mode
choice: plan and verify are always read-only, and a build session runs
`read-only`, `workspace-write` (the default) or `danger-full-access` as the
ticket asked — through all three of its phases, implement, review and approval;
a phase change inside one session never moves it. If a stored preset is no
longer registered when the session spawns, the session starts in the harness
default and the ticket records a `preset_fallback` event. Workflow sessions
attach to the ticket's selected workspace and are titled `KAN-n · purpose`.

Ticket choices:

- **Planning:** `now` or `at_pickup`
- **Questions:** `interactive` (ask me) or `autonomous` (decide autonomously) —
  the whole ticket, not just its planning; see *Questions and the whole ticket*
- **Preset:** the starting preset of the ticket's build session — the harness
  default (stored as null, so it keeps tracking future default changes) or any
  registered preset; plan and verify stay on standard
- **Write mode:** the build session's file policy — `read-only`,
  `workspace-write` (default) or `danger-full-access`; plan and verify stay
  read-only

The plan session is one flat session: it asks questions, researches, and calls
`kanban_submit_plan` when confident. A valid plan ends that session. Implement,
review and approval share one session; a complete review flips that same session
to the approver phase and asks the human what to do with the work.

### Questions and the whole ticket (0.18.0)

An `ask_user_question` call pauses a turn in flight, so a question nobody answers
is a ticket sitting idle. The Questions choice decides who answers:

| Phase | `interactive` | `autonomous` |
| --- | --- | --- |
| plan | option batches auto-answered; optionless asks reach the human | same |
| implement / review | every ask reaches the human | option batches auto-answered; optionless asks reach the human |
| verify (approval) | the human | the human |

- **Only an option batch is auto-decided.** When *every* question in the batch
  carries a non-empty `options` list, the engine answers it with the first
  option — the model's own recommendation, taken back from it — and nothing else.
  A question with no options is the model saying it does not know, and that stays
  with a person in every phase and every mode.
- **A question with a presentation `intent` is never answered from.** An intent
  means a UI recognises the ask as a specific kind of decision, not a free choice
  between labels — `exit_plan_mode` asks through this same seam with
  `kind: 'plan-review'` and *Approve* as its first option, so taking the first
  label there would approve a plan with nobody in the room. The intent is the ask
  saying it is not a recommendation, and it vetoes the whole batch.
- **Every auto-answer is audited.** A `question_answered_autonomously` ticket
  event carries the call id and the exact `{id, selected}` batch, written
  *before* the answer is claimed. If that write fails the engine does not answer:
  the ask falls back to the human. An unlogged decision is a decision nobody can
  review.
- **The approval phase is never answered from.** Wrapping up finished work is the
  one conversation that belongs to a human by definition, and a done or discarded
  ticket answers nothing at all.
- **Every miss falls through.** A malformed request, a session that belongs to no
  ticket, a store that throws — all of them reach the human, because a broken
  auto-answer path costs a prompt and never a silent decision. The decision
  itself is a pure module (`src/questions.mjs`, no dsh imports) so the whole
  matrix is unit-tested on a bare clone.
- **The mechanism is core's own seam.** `@deepseek-ai/dsh-user-questions` settles
  an ask on the `user-questions/request` waterfall dispatched on the requesting
  agent's scope, and a cordis waterfall settles on the first listener that does
  not call `next()`. Kanban registers an agent-scoped, prepended listener on
  **every** workflow session — plan, build and verify, on the fresh-session path
  and the reattach-after-restart one alike — so it sees that session's asks before
  the human bridge is reached and nobody else's. Auto-*answering* stays gated to
  the phases and modes the table above allows: what the verify session gains from
  the registration is not a decision, it is the board remaining reachable while a
  person decides (see `answerQuestion` under **Talking to a running ticket from
  outside the page**).
- **Kanban sessions get a tolerant `ask_user_question`.** Registered in the agent
  scope, where it shadows the preset's copy for that session only. It differs in
  two ways: a question missing its `id` gets one assigned (`q1`, `q2`, …, never
  colliding with a supplied id) instead of the whole call being rejected — the
  observed failure was a model emitting a batch without ids and losing the
  question — and the ask carries the tool call id as its card key, which is what
  lets core's persisted draft store (`dsh.user-questions.drafts.v1`) restore a
  half-typed answer after a page reload. If no `userQuestions` service is
  mounted the tool is not registered, the core copy stays, and the log says so
  once.
- **The prompts say all of this to the model.** An autonomous ticket's implement,
  rework and review prompts state that an option batch is answered for it and
  logged, and require the choice to be named in the submitted report; the
  interactive planning prompt states that offering options is what keeps a
  question off a human's screen, so an optionless question is reserved for what
  genuinely needs a person.

### Sandbox grants (0.16.0)

A build session runs under the ticket's write mode with the ticket's workspace as
its sandbox root. Anything outside that — a scratch directory, a package cache, a
command the sandbox would deny — normally stops the build mid-turn to ask a human.
A plan may declare those needs up front, in an optional `sandbox` section:

```json
"sandbox": {
  "grants": {
    "paths": ["/srv/scratch/work"],
    "commands": ["git push", "gh pr create"]
  },
  "checks": [
    { "path": "/srv/scratch/work", "check": "test -w /srv/scratch/work", "observed": "writable" }
  ]
}
```

- **A plan that declares grants parks.** The ticket stays in Plan with a
  *Plan ready: N sandbox grant(s) declared* reason and an **Approve plan**
  button on the board. Approving is the one-time grant: it lifts the park,
  records a `plan_approved` event, and the build starts with exactly these
  escalations pre-approved. A plan without grants behaves exactly as before —
  no park, no new step.
- **Matching is mechanical.** A `write`/`edit` call is covered when its
  `file_path` is a granted path or lives under it at a path-segment boundary
  (`/a/b` grants `/a/b/c`, never `/a/bc`). A `bash` call is covered when its
  command starts with a granted prefix at word boundaries (`git push` grants
  `git push origin main`, never `git pushfoo`). The matcher reads the exact
  arguments from the session's own `tool/call` event, never from the model's
  justification text.
- **A path grant also covers bash.** A `bash` call that matches no command
  grant is covered by a path grant when it is not denylisted, every path it
  names lies inside a granted path, the ticket's own workspace or platform temp
  (`/tmp`, `/var/tmp`, `/dev/null`), and at least one path it names absolutely
  (or reaches with `cd`) lies inside a granted path. Paths are read from `cd`
  targets (followed per segment, `~` and `$HOME` resolved, `..` normalised),
  arguments, `git -C`, `--option=value` and `NAME=value` words and redirect
  targets; relative words with a slash resolve against the directory the `cd`s
  left the command in. A command that names no absolute path is never covered
  (it needs a command grant), and neither is one using command substitution,
  a subshell, `eval`/`xargs`, a nested `sh -c` string or an unresolved variable.
  Network commands (`git fetch`, `git push`, `gh`, an installing `pnpm`) and
  workspace-relative commands therefore still need a command grant. This is a
  text rule with the same limits as command grants: it cannot see inside a
  script or an interpreter, or follow a symlink. The `grant_applied` event
  carries `kind: "path"` or `"command"`.
- **Plans that grant paths but no commands get an advisory.** The `plan_ready`
  event carries `advisory` (otherwise `null`) naming that network and
  relative commands will still prompt. It is not an error.
- **The denylist is never claimable.** The check is **word-based, not
  position-based**: the command is split on whitespace and on the shell syntax
  that can hide a command from a first-token read (`(`, `)`, `{`, `}`, `$`,
  backtick, `;`, `|`, `&` and newlines), quotes and backslashes are stripped, and
  if ANY resulting word — reduced to its basename and seen through wrappers like
  `sudo`, `env`, `nohup`, `timeout` and `sh -c`/`bash -c` script bodies — is
  `systemctl`, `service`, `launchctl`, `sudo`, `kill`, `pkill`, `rm` or `dd`, the
  whole call is denied; so is any line containing `rm -rf /` or `rm -fr /`. None
  of it can ever be auto-approved, not even by a grant a human approved, and a
  plan declaring one is rejected at submission with a *can never be granted*
  error. Because no position in the command is safe, a granted prefix cannot
  carry a denylisted command written in any natural shell form: a `git push`
  grant covers `git push origin main` and nothing like `git push && systemctl
  restart dsh`, `git push && (systemctl restart dsh)`, `git push && $(systemctl
  restart dsh)`, `git push && FOO=1 systemctl restart dsh` or `git push &&
  \systemctl restart dsh`. Being word-based costs false positives on purpose —
  `grep -r rm -n .` and `git commit -m "rm old path"` ask the human too — because
  a prompt is cheap and a wrong auto-approval is not.
- **The denylist is a text rule, not a sandbox.** It narrows what a grant may
  *say*; it cannot control what a granted command *does*, and three routes stay
  open by construction: an **interpreter** (a plan granting a bare `node`,
  `python3`, `perl` or `bash script.sh` prefix hands the build whatever that
  interpreter runs), an **encoded payload** (`echo <base64> | base64 -d | sh`
  hides its words from any matcher), and **indirection** (a granted command that
  reads a script or config the build wrote inside the workspace). None of these
  is reachable by string matching, so they are the human's call at plan-review
  time: read an interpreter grant as a full-access grant, look at the script a
  grant will run, and prefer the narrowest prefix that actually works.
- **Everything else still asks.** The grant approver is an agent-scoped
  `approval/request` waterfall listener registered only on build sessions
  (plan and verify sessions stay read-only and receive none). It claims only
  asks whose reason starts with `escalate sandbox to `, and it fails open:
  a malformed call, a missing plan, a terminal ticket or any exception falls
  through to the human. Grants live in the plan artifact, so a new plan
  version supersedes them, and while a ticket is parked on *Plan ready* the
  grants are not yet live.
- **Every auto-approval is audited.** A covered escalation appends a
  `grant_applied` ticket event (`toolName`, `callId`, `grant`, `mode`,
  `target`) before answering `allowed-once`; the board's event feed shows
  each one. If the audit event cannot be written, the ask goes to the human
  instead of being answered silently.

The planner is coached to gather evidence for its grants: for every declared
path it runs the read-only `test -w <path>` and records `{path, check,
observed}` in `sandbox.checks`, so the human approves against what was
actually observed rather than an assumption (a directory outside the
workspace, or a `/tmp` that is not writable). Platform temp areas are already writable
under `workspace-write` and need no grant.

## Readable prompts (0.19.0)

The build, rework and review prompts carry no stored JSON. The plan, the
implementer's result and the review verdict are kept as JSON because the tool-call
protocol is JSON; the prompts render them back as markdown. A build or rework
prompt holds, in order: the ticket as the human wrote it (title, body, acceptance
statements, attached image paths), the plan (summary, steps, release scope,
sandbox grants and the planner's checks), every `done_when` condition (id,
statement, how it is verified, source, and the deferred marker), and a
**Submission contract** that lists exactly what the engine checks before it
accepts `kanban_submit_implementation` (status vocabulary, field types, one
`done_when` row per plan id and no invented ids) plus what the review holds each
claim to (specific evidence, the confidence threshold, deferred conditions
reported unmet). A rework prompt adds the review that sent the round back, and
the no-progress rule. The review prompt carries the same ticket and plan plus the
implementer's result. Build and rework prompts also tell the agent not to create
handoff, runbook, deploy-notes, smoke-results or summary documents, and to keep run
evidence under an ignored directory. Both planning prompts also say that the build
runs in the same working copy the planning session runs in — the clones, files and
git state the planner can see are what the build will find — so a plan stops opening
with redundant "set up the source clone" steps (0.34.1). Tool-call argument schemas
are unchanged.

## Checkout isolation (0.19.0)

A build session is denied, rather than prompted, when a sandbox escalation reaches
into somebody else's checkout. The ask resolves `rejected`, a `guard_denied` event
on the ticket records the tool, the path and the reason (naming the owning
ticket), and the grant approver and the human are never consulted. Because the
approval service only carries an outcome, the agent would see a bare "the user
rejected ..." and conclude a person refused. So the guard also steers a short
notice into the denied session (`agent.steer`, source `plugin:dsh-kanban`): it
says the refusal was a policy rule and not a person, names the rule and the path,
says not to ask the human or retry, and says to work in the ticket's own worktree
or a `kan<number>-<name>` clone, or use a command the plan grants. A failed steer
changes nothing about the rejection.

| Rule | Denied | Allowed |
|---|---|---|
| Another open ticket's checkout | An escalated `write`, `edit` or `bash` whose path is inside another Backlog/Working ticket's workspace, or has a path segment `kan<number>` or `kan<number>-<name>` for another existing open ticket | The session's own workspace and its own clones; any path of a done or discarded ticket |
| The live checkout | Any escalated write there, and any `bash` segment that runs with the live checkout as its directory or names it, unless it is read-only | Read-only commands (`cat`, `ls`, `git status`/`log`/`diff`, `git fetch` without a refspec, `--force` or `--prune`, `find` without `-delete`/`-exec`, ...; `2>&1` and redirects to `/dev/null` do not count as writes), commands matching `liveCheckoutReadOnlyCommands`, and the approval-phase pre-stage |

Managed working copies are not the live checkout, even when they sit inside it: a
path counts as inside a live checkout only when it is within the live root and not
under `<live root>/.agents/worktrees`. The live root, its `.dsh/` profile and
everything else beneath it stay protected; a `.agents/worktrees` directory that is
not directly under the live root, or a lookalike such as
`.agents/worktrees-evil`, gets no exemption. Another open ticket's worktree there is
still denied by the cross-ticket
rule, and `archiveWorkspaceOnClose` applies the same rule (a managed copy under the
live checkout is archivable). The rule lives in `src/live-checkout.mjs`, and the pool
it names is the harness's own: the Forge panel's worktree service cuts its copies
into the same directory.

Naming convention: a ticket's clones are `kan<number>-plugins` and
`kan<number>-deploy` under the worktrees directory (ticket 12 uses `kan12-plugins`);
build prompts say so. The pre-stage is exactly `git pull --ff-only`, `pnpm install`
and `pnpm run check`, from the live checkout root (or, for the installs and check,
its `.dsh/profiles/web`), from a ticket in the approval phase; anything else there,
including the same commands from any other phase, is denied.

The live checkout is configuration, never a built-in path: set `liveCheckouts` (a
list of absolute paths) on the `kanban` row and/or `DSH_KANBAN_LIVE_CHECKOUTS`
(colon-separated). With neither set the live rule is off and only cross-ticket
isolation applies. The matcher (`src/guard.mjs`) is a text rule like the grant
denylist, not a sandbox: it cannot see inside an interpreter, a script the build
wrote, or a relative path run from a directory it never named. It can only remove
an approval or a prompt, never add one, and any malformed input or exception falls
through to the next approver.

## Release scope and deferred conditions (0.17.0)

A ticket's definition of done is written once, in the plan, and read the same way
by the build prompt, the review gate and the approval hand-over. Two additions to
the plan protocol make that possible without pretending an agent can do a human's
step.

`release_scope` says where the release stops:

- `stop_before_merge` — the build ends with the work on a branch. Merging,
  tagging and deploying are the human's, and the plan lists them as deferred
  conditions.
- `full_release` — the build lands the release itself.
- absent — the plan has no opinion, exactly like every plan written before 0.17.0.

A **deferred** condition is a real condition that only a human can evidence:

```json
"done_when": [
  { "id": "unit-tests", "statement": "the suites pass", "how_verified": "node --test exits 0" },
  {
    "id": "release-landed",
    "statement": "merged to main and tagged",
    "how_verified": "git ls-remote origin refs/tags/v1 prints a sha",
    "deferred": true,
    "human_evidence": "git ls-remote origin refs/tags/v1 prints a sha"
  }
]
```

- The review reports it `met: false` with evidence naming what the human checks.
  A pass whose only unmet conditions are deferred ones **is a pass**: the ticket
  goes straight to approval, the deferred ids ride in the `approval_requested`
  event and in the hand-over prompt, and the build spends no extra attempt. A
  `fail` verdict that marks every non-deferred condition met is routed the same
  way.
- Marking a condition deferred is not a way to dodge work an agent could verify.
  It needs `human_evidence`, it is listed to the human by name, and the board
  shows it as `(deferred to approval)`.

### What the review gate can and cannot blame on the build

`verifyReview` splits its findings in two:

- **substantive** — a non-deferred condition unmet, below the confidence
  threshold, or with no evidence. That is the build's problem and it goes back to
  implementation, costing a round, exactly as before.
- **cosmetic** — a missing, duplicated or invented `done_when` id, a malformed
  coverage row, an uncovered stored statement. That is a defect in the *review*,
  so the reviewer gets exactly one retry turn in its own session with the exact
  gap text, the plan's condition ids and the stored acceptance statements. If the
  second submission is still malformed the ticket parks in review with that text
  for a human. The review-retry budget is separate from the implement-attempt
  budget: a bookkeeping slip in a pass can never spend a build round again.

`acceptance_coverage` is judged against the **stored** acceptance statements only.
A row quoting a sentence from the ticket body is ignored rather than rejected —
the reviewer cannot cover an acceptance the human never wrote — while every
stored statement still has to be covered.

### Attempts, retries and no-progress

- The attempt park says what it now means:
  `attempt budget exhausted (N) — a human Retry with instruction grants a fresh
  budget`, and the retry really does that: both retry endpoints reset the counter
  and record a `budget_reset` event.
- Each rework round records the working tree it started from (`rework_signature`:
  the diff hash plus the condition ids the review left failing). A later rework
  round that starts from that same tree would repeat the previous one, so it parks
  with `no progress: the working tree is unchanged since the round that last
  failed <ids>` and the attempt is not spent. It only speaks when that round
  named conditions, and a human retry starts it over (see Recovery below).
- The ticket detail carries the configured `maxAttempts`, so the board shows the
  real cap instead of a hard-coded 3.

## Recovery: retries, restarts, closing and revising

A ticket's work lives in a conversation. These are the rules for when that
conversation is gone, when a person needs to step in, and how the board shows it.

### A retry continues the earlier work

A human **Retry** (with or without an instruction) resets the attempt budget and
resumes the phase the ticket was parked in. It no longer starts the build from
cold:

1. If the ticket's build session is live, the round continues in it.
2. If it is only on disk (a restart, a park that closed it), the engine reopens
   it through the session controller, re-wires its workflow tools and continues
   there. A `session_resumed` event records the reopening.
3. Only if nothing can be reopened does the round start in a new session, whose
   first prompt begins with a summary of what the lost conversation knew: whether
   the work **already passed review** (and so must not be redone) or not, the
   implementation rounds so far, the last review's verdict, reasons and
   instruction, what the last implementation shipped (summary, changed files,
   residual risks) and which conditions are still unmet.

Either way the human's instruction reaches the model. It is recorded when the
retry is made and appended to the next prompt of the role that resumes (planner,
implementer, reviewer or approver), once.

A ticket parked at the **approval gate** retries at the approval gate (KAN-64).
Its work already passed review, so a retry re-runs the hand-over rather than
re-running the plan and the build behind it: the build session is reopened and
asked for the hand-over again, and when it cannot be reopened a fresh session
starts from the same summary as above — which already says the work passed
review — followed by the hand-over and the instruction. Either way the turn ends
with the ticket parked at `Awaiting human approval`, so one retry moves a ticket
that was one step from the gate back onto it, spending no plan round, no build
round and no attempt. A park lifted because a human started talking in the
session is theirs: the engine sends no hand-over over that turn.

The unchanged-tree guard (below) is also reset by a human retry, and it only
fires when the round before named conditions: a failure that named none (a
bookkeeping rejection) gives it nothing to say was left unfixed.

The implementer prompts say that ending a turn without calling
`kanban_submit_implementation` parks the ticket, even if the work is done.

### Mark done and Re-run review

Both are buttons on the ticket detail (the needs-attention panel and, for Mark
done, the header) and actions on the `resolve` and `action` endpoints.

- **Re-run review** (`rerunReview`, optional `instruction`) is for a parked
  ticket whose implement phase has nothing left to do: the work exists and only a
  review is missing. It lifts the park and resumes at the review phase without
  spending an attempt. Allowed for a ticket parked in implement or review that has
  plan conditions; anything else is refused with the reason.
- **Mark done** (`markDone`, required `reason`) closes a ticket as done when its
  work was finished outside the engine. It works from every column the engine
  can leave a ticket in (Backlog or Working) and every phase (plan, implement,
  review, approval), parked or not. It closes the ticket's sessions and records a
  `done` event with actor `human`, the reason, `outsideEngine: true` and the
  column it was closed from. Dragging a card to Done is still refused: Done is
  only reached by an approval or by this explicit, reasoned action.

The detail payload carries an `actions` object (`markDone`, `rerunReview`,
`revisePlan`) so the client only draws the buttons the engine would accept.

### Questions that are waiting on you

A session paused inside an `ask_user_question` call, or on a permission prompt, is
a live wait: the card is red and says which ask is pending. A turn that simply
*ends* on a question (its last paragraph ends with a question mark and it
submitted nothing) now parks the ticket on `Waiting on your answer in the <phase>
session: <the question>`. The board and the detail read that like a live wait (red
card, "Waiting on you", a "waiting on your answer" chip) and offer **Open
session**, instead of showing a generic "ended without calling ..." failure. When
you answer in the session, the turn lifts the park in place as any driven turn
does.

The **Open session**, **Open build session** and per-session **Open** buttons
show an "Opening…" state while they work and print the failure (the session is
not in the list, the session view is unavailable, or the open threw) next to the
button instead of doing nothing.

A *live* ask — the session genuinely paused inside `ask_user_question` — can also
be answered without opening the page at all, and a running session can be sent a
note: `POST /api/kanban/answerQuestion` and `POST /api/kanban/message`, under
**Talking to a running ticket from outside the page** below. A parked one (the
turn ended on the question) is not a live wait, and is lifted by a retry or a
note.

### Permission prompts are not stalls

A turn waiting on a permission prompt or a question is paused on a person, not
silent: the stall clock does not run while a wait is open and restarts when it is
answered. A ticket that was red because a prompt was waiting is plain working
again the moment the prompt is decided; nothing is stored, so there is nothing to
clear. (A parked ticket you drive by hand goes back to its park only if your turn
ends without a workflow submission, as before.)

### Restart: one automatic resume

When the service restarts, a ticket the engine was driving (Working, or a
plan-now ticket planning in Backlog) is **resumed once, automatically**: its
interrupted plan, build, review or approval session is reopened and told that the
service restarted and to continue, ending with the phase's submit tool. A
`restart_recovered` event with `autoResume: true` records it; the resumed round is
the same attempt, not another. The ticket parks with the reason when:

- the session cannot be reopened (the reason names why; a Retry then starts a new
  session from a summary), or
- the previous automatic resume of that ticket made no progress before another
  restart arrived (a restart loop).

A ticket that was already parked keeps the reason it was parked for.

### Revise plan

Before the build starts (the plan is in Backlog at the build phase, queued in
Working, or waiting for plan approval) **Revise plan** (`revisePlan`, required
`instruction`) sends the instruction to the plan session, reopening it if it is
only on disk, or a new plan session seeded with the current plan if it cannot be
reopened. The session's resubmission replaces the plan and `done_when` as a new
plan version, through the same path as every plan: new sandbox grants supersede
the old and send the ticket back to the plan-approval wait; a revision without
grants lifts that wait. The engine holds the ticket while the plan session works,
so no build starts under a plan being rewritten.

If the resubmission does not take (the plan checker rejects it, the session does
not resubmit, asks a question instead, or its turn fails), the current plan is
untouched and the ticket says so: a `plan_revision_rejected` event and a red
banner on the detail with the reason. Once the build has started the action is
refused.

## The orchestrator session (0.26.0)

The engine drives a ticket from plan to approval, and a ticket that parks waits
for a person. The orchestrator is the session that stops "a person" being the
only thing between a park and a retry: one permanent DSH session that watches the
board, nudges what is stuck, and tells you what it did.

It is a session, not a panel. The Work page has an **Open orchestrator** button in
its header row; it asks the Host which session the orchestrator is (`POST
/api/kanban/orchestrator` → `{sessionId, state}`) and opens it, so you talk to it
in the ordinary conversation view — same history, same composer, same everything.
`state` is `live`, `starting` (the button waits a moment and retries), `archived`
(unarchive it; the engine will not mint a second permanent session) or `off`
(`orchestratorEnabled: false`).

**The tray (0.37.0, controls moved in 0.38.0).** On a wide window that button does
not navigate away from the board, it pulls a tray down over it: the orchestrator
conversation opens in the centre column and the rest of the shell dims. The tray
*is* the session, so it is live — nothing is mirrored or re-rendered. It closes on
the ✕ pill at its top-right, on Esc, or on a click anywhere in the dim around it,
and each of those returns you to the board; it also closes by itself when the centre
column starts showing another session or another panel. On a phone (≤768px) it is
the plain session switch it always was.

**The tray pill is where the orchestrator's controls live (0.38.0).** The pill
carries the status dot, the word **Orchestrator** — which reads **Orchestrator
paused** when a person has paused it — the twisted-arrow **switch** (the
full-window switch, same gesture a card uses to jump to its session), **pause /
resume**, **restart** and the ✕. The Work header keeps only the launcher: since
0.39.0 the amber **Orchestrator paused** chip is gone, because the button's own
border carries the news and a badge competing with it for attention was one widget
too many. At ≤768px, where the tray never opens, those three
controls render in the header instead: one component, two mount points. Restarting
from the tray closes the tray and returns to the board, because a restart mints a
new session id and the tray would otherwise frame the archived one.

**The border (0.37.0, three states since 0.38.0, dimmed since 0.39.0).** That button
also says what the orchestrator is doing, in three looks. Colourful and **sweeping**
means a turn is in flight — a 2px ring of the five workflow phase colors rotating
over a breathing violet glow with eight sparkles off the edge. Colourful and
**still** means enabled but idle: the ring freezes where it stands, the glow holds
steady and clearly lit, and it resumes from that angle when work starts again.
**Washed out** — the ring at a third of its opacity and a third of its colour, the
label grey, the glow almost gone — means the orchestrator cannot act:
`orchestratorEnabled: false`, archived, or paused by a person. The board pushes the
pause on every frame, so the border dims the moment the board knows. Only transform
and opacity animate, the sparkles are unmounted while idle, and
`prefers-reduced-motion` leaves a plain static ring. There is no config for any of it.

**The header row (0.39.0).** **Board / Analytics** is a segmented view switch, not
two buttons dressed like actions; **Model routing** and **Refresh** are quiet ghost
buttons; **+ New ticket** stays the one loud control. The title keeps its own space
and the controls right-align as a block, wrapping to their own right-aligned line on
a narrow window rather than overlapping the title, and the tail group travels together
so no button is ever stranded alone.

**Pausing it.** **Pause orchestrator** (in the tray pill, or in the header on a
phone) stops the orchestrator outright: a turn already in flight is cancelled and
its queued digests are cleared, board events are dropped, every orchestrator tool
call is refused, and the launcher's border goes washed out until it is resumed
(0.40.0 — before that a pause only cut the traffic and let the current turn run to
the end). **Resume
orchestrator** sends it one fresh board snapshot. The switch is stored in the
database, so a restart keeps it. RPC: `POST /api/kanban/orchestratorSetPaused
{paused: boolean}`; the `orchestrator` answer and the board payload both report
`paused` / `orchestratorPaused`.

**The arrow in the pill (0.40.0).** The twisted arrow means *take me to the
orchestrator session*. Inside the tray that session is already what you are
looking at, so there the arrow drops the tray chrome and leaves you with the whole
session — it no longer switches to what is already showing and appears to do
nothing. From the phone header, where no tray ever opens, it is the plain switch.

**What it is fed.** On (re)start it receives a `[board snapshot]`: counts, then
one line per open ticket — key, title, column, phase, and `PARKED:` with the
reason, `ASKING:` with the question a worker is waiting on (and its options),
`running`, `waiting on a person`. After that, committed store events in
the high-signal set (`needs_attention_reason`, `attention_cleared`, `stalled`,
`phase_changed`, `column_changed`, `done`, `discarded`, `aborted`,
`grant_applied`, `plan_approved`, `retry_scheduled`, `restart_recovered`,
`auto_recovered`, `guard_denied`, `preset_fallback`) arrive as `[board events]`
digests, coalesced in a `orchestratorDigestWindowMs` window so a burst of
movement is one message and not fifteen turns. Two kinds of event never reach it:
anything it caused itself (`actor: 'orchestrator'` — its own moves are not news),
and a third queued digest while two are still unread, so a session that is busy
answering you is never buried in board traffic. Everything is delivered through
`followup`, which queues: a digest cannot interrupt a turn, so it cannot interrupt
you. The one thing that can interrupt a worker is a `kanban_message` sent with
`mode: 'steer'` — never board traffic.

**What it can do.** `kanban_board`, `kanban_ticket` and `kanban_sessions` to read;
`kanban_create` (file a new ticket — work it discovers, including a rule about how
the board should be run) and `kanban_edit` (fix a ticket nothing has started) to
author; `kanban_configure` (change the settings of an open ticket — see below);
`kanban_move` (Backlog ⇄ Working),
`kanban_start` (planning or build), `kanban_retry` (a parked ticket, with an
instruction and a fresh attempt budget), `kanban_kick` (continue a ticket session
that halted mid-turn), `kanban_message` (a note into a ticket's live session,
queued or steered — see below) and
`kanban_discard` (end an open ticket, with a reason) to act. That is the whole
menu, and it is enforced in code, not in prose: there is no tool that approves or
closes a ticket as done, and none for a question that genuinely needs a human — a
worker question that does not need one is answered with `kanban_message` — while
the session runs under a read-only sandbox with `write` and `edit` restricted
away. A filed ticket goes through the same store path a human
creation uses and its `created` event carries `actor: 'orchestrator'`. Since
0.44.0 the two authoring tools carry the human screens field for field: create
takes the workspace, the acceptance list, the priority, the paid budget and the
starting column beside the settings it already had, and an edit takes every field
the edit screen has — title, body, acceptance, workspace, priority, preset, write
mode, plan timing and questions, budget — and is locked by the same pristine rule
as the human edit boundary: once anything has touched a ticket, it can no longer be
edited. A call that crosses a boundary is refused at the tool with a sentence
explaining whose call it was instead.

**A message can interrupt (0.33.0).** `kanban_message` takes `mode`: `queue` (the
default, and every message before this) waits for the turn in flight and arrives
as the session's next input; `steer` injects it into that turn at the next step —
the same seam a person uses when they steer a running session in the GUI — so the
worker can change course before it reaches the step the correction was about.
Steer is for a time-critical correction, not a nudge: an interruption discards the
work the session had done since its last step. `planMessageDelivery` decides the
outcome from the resolved session and the agent's live status, and the tool result
reports it as `delivery: 'injected' | 'queued' | 'session-gone'` (plus a one-line
`reason` when a steer degraded to a queue because the session was idle, or when
there is no session at all), so the orchestrator knows what landed instead of
assuming it. An unknown `mode` is refused at the guard.

**Discarding (0.32.0).** `kanban_discard` needs a non-empty reason and refuses a
ticket that is already Done or Discarded, so it cannot reopen or double-close. It
runs the engine's own discard path — the ticket's sessions are closed, its run
ends, the post-close worktree archive runs — and both the transition and the
`discarded` event carry `actor: 'orchestrator'`. The state machine allows an
orchestrator into `discarded` and nowhere else terminal: Done remains reachable
only by the engine and by a human approving.

**Filing a ticket with the settings its build needs (0.32.0).** `kanban_create`
takes the same `preset`, `writeMode`, `worktree`, `planTiming` and
`planQuestions` the human form does, and they mean the same thing: what the
ticket's build session runs under. Shape is checked in the tool (an unknown
`writeMode` or a bad plan-mode pair is refused before anything is filed); a preset
id is checked against the live registry, exactly as the human path checks it, and
an unknown one is a refusal naming it. An omitted setting stays at the store
default, except `worktree`, which mirrors the human form and is on whenever the
workspace is a git checkout. This matters because a build of `dsh-deploy` or
`dsh-plugins` is denied dependency installs, lab runs and git pushes under the
defaults: those tickets are filed with the Creator preset (`cordis`), Full Access
(`danger-full-access`) and `worktree: true`, and the orchestrator's prompt says
so. A ticket on any other project gets what that project needs — see the prompt's
"Dsh-specific vs generic kanban work".

**The whole ticket schema from an agent (0.44.0).** The two authoring tools covered
some of the new-ticket screen and none of the edit screen, so an agent that
discovered work it could not describe had to leave it out — the case that prompted
this was a batch of cards filed into the wrong workspace, with no field to name
the right one and no tool to correct it afterwards. `kanban_create` now takes
every field the human form has: `workspace` (the directory its sessions run in;
omitted means the engine default, and the worktree default is decided from *that*
directory), `acceptance` (a list of statements, each non-empty, stored as the
human's own words), `allowPaid` with `budgetUsd`, and `column` for a card that
should go straight to Working — which obeys the same WIP cap a human filing into
Working does, so at the cap it is filed into Backlog wearing the queue notice.
`kanban_edit` takes the edit screen's fields beside title and body — `acceptance`,
`workspace`, `priority`, `preset`, `writeMode`, `planTiming`, `planQuestions`,
`allowPaid`, `budgetUsd` — through the same validation `kanban_configure` applies,
with acceptance routed to `store.setAcceptance` exactly as the human boundary
routes it (a replacement, so dropping a line drops it). The pristine lock is
unchanged and is asked first: a ticket any session has touched cannot be edited,
whatever field the patch carries. `null` clears `workspace`, `preset` or
`writeMode` back to its default on both tools, and every read's `settings` block
now carries `workspaceCwd`, so a mis-filed card is visible before it is corrected.

**Restarting the session without restarting the service (0.32.0).** A session's
tools and system prompt are decorated when it is created, so a tool shipped by a
plugin release does not exist in the live orchestrator until the service
restarts — and a restart ends every session on the box. The Work page header has
a **Restart orchestrator** button next to **Orchestrator** for exactly that: it
confirms, calls `POST /api/kanban/orchestratorDetach`, and the Host archives the
current session (stopping the turn in it) and starts a fresh one with the current
preset, prompt and tools, greeted with a board snapshot. The id rotates —
`kanban-orchestrator`, then `-2`, then `-3` — because an archived id stays
archived and both the resume path and the archived guard refuse to reuse one; the
new id is recorded in the board db (`kv` table, migration v8), so every later boot
resumes the rotated session instead of the configured one. The archived session
keeps its whole transcript and appears in the session list.

**A read says what is being asked (0.30.0, ids and HTTP in 0.46.0).** The standing
directive is that a ticket parked on a worker question gets *read* first, and
answered by the orchestrator when the answer does not need a human. That needs
the question, not
just the fact that something waits, so every read carries it: `kanban_board` rows
and the `kanban_ticket` read return `pendingQuestion` —
`{questions: [{id, question, options, header?}], source: 'live'|'park'}` — and the
snapshot line shows it as `ASKING: <question> [opt | opt]`. `live` is a session
paused inside its turn on an unanswered `ask_user_question`: the driver keeps the
batch from the call's own `arguments`, options included, and it wins when both
exist. `park` is the engine's park reason (`Waiting on your answer in the
implement session: …`) with the question read back out of it — text only, no
options, because that is all a park preserves. `null` means nothing is waiting.
Each question names its `id` — the one the model wrote it with, or `null` when it
supplied none or the account is a park — so a caller reading a question can also
answer it. The HTTP `ticket` detail and every `board` card carry this same object
(see **Talking to a running ticket from outside the page**).
Approval prompts are a separate wait and are not questions.

**`kanban_configure` (0.30.0, workspace added in 0.44.0).** The settings a ticket
is filed with used to be frozen for the orchestrator, so a card created with the
wrong combination — a harness change with no Creator preset, the wrong write mode,
no worktree of its own, or a batch pointed at the wrong checkout — could only be
fixed by a person in the UI. `kanban_configure` changes them
on an **open** ticket: `workspace`, `preset`, `writeMode`, `worktree`,
`priority`, `planTiming`, `planQuestions`, `allowPaid`, `budgetUsd`, plus a
`reason` that
goes into the ticket's event log. At least one setting must be named. The values
are validated exactly where the create form validates them — the `WRITE_MODES`
vocabulary, the `now`/`at_pickup` and `interactive`/`autonomous` enums, an
integer `priority`, a finite non-negative `budgetUsd`, paid-needs-a-positive-
budget checked against the *resulting* ticket — and then written through
`store.updateTicket` with `actor: 'orchestrator'`, so the `ticket_updated` event
naming the changed fields is the audit trail. A `preset` is resolved against the
live preset registry before anything is written (the store cannot know it; an
unknown id would mount nothing at session start), and `null` clears `preset`,
`writeMode` or `workspace` back to the default. A Done or Discarded ticket
refuses: closing
belongs to a person, and a closed card is frozen. Every read shows the current
`settings` block — including `workspaceCwd`, so the wrong-workspace case is
visible before it is corrected — so the orchestrator can see what it is looking at
before it changes it.

**Why it has its own preset.** The orchestrator must stay answerable, and a
session that can hold a turn for a minute is not. The bundle declares
`dsh-kanban-orchestrator` (row `dsh-kanban-orchestrator-preset`): a
`@deepseek-ai/dsh-bash-sandbox` executor with `timeoutMs: 5000` and
`maxTimeoutMs: 5000`, so a shell command runs 5 seconds and is then promoted to a
background job the session reads with `job_output`; `@deepseek-ai/dsh-tool-jobs`
with `waitTimeoutMs: 5000` and `maxWaitTimeoutMs: 5000`, so a wait returns in 5
seconds whatever the job is doing; `tool-fs` and `tool-fs-search` for reading;
`agent-instructions` and `time-context`; and the compaction group, because a
session that lives for days cannot afford one unbounded context. It carries no
persona — `prompts/orchestrator.md` is registered as a complete prompt section on
that agent's scope, and it is the whole system prompt.

Its model is a route like any other: `roles.orchestrator`, editable in the Model
routing dialog (it appears there as **Orchestrator**). Unset falls back to the
deployment default model.

**When it cannot start** — no route, no `agentPresets` service, the session
archived — the board is unaffected: the engine logs one line, the endpoint reports
the state, and the button says what is missing. A retry is attempted every 30s and
a click nudges it immediately.

## Ticket management from any session (0.42.0)

Before 0.42.0 the only session on a deployment that could touch the board from a
tool was the permanent orchestrator. Work discovered anywhere else — in a chat
about a bug, in a scheduled report, in a session doing unrelated work — had to be
typed into the board by a person, so it usually was not. Now the five
*management* tools are registered globally, the same way `dsh-model-switch` gives
every session `switch_model`:

| Tool | What it does |
| --- | --- |
| `kanban_board` | Read the open board: every Working and Backlog ticket with its column, phase, park reason, pending question and the WIP state. No gate — read it as often as you like. |
| `kanban_ticket` | Read one ticket in full: body, plan and conditions, last review, sessions, recent events. |
| `kanban_create` | File a new ticket: title, markdown body, acceptance, **workspace**, priority, and the settings its build session needs (`preset`, `writeMode`, `worktree`, `planTiming`, `planQuestions`), plus `allowPaid`/`budgetUsd` and the starting `column`. |
| `kanban_edit` | Fix any field of the edit screen — title, body, acceptance, workspace, priority, preset, write mode, plan timing and questions, budget — on a ticket nothing has started. |
| `kanban_discard` | Close an open ticket without approval, **with a required reason**. |

These are the orchestrator's own specs, imported rather than paraphrased, so every
guard and refusal is identical: an empty title, a blank discard reason, a ticket
that is already Done, a card anything has started (the same pristine lock the human
edit boundary uses) and an unknown agent preset are all refused at the tool. What
the other seven orchestrator tools do — `kanban_move`, `kanban_start`,
`kanban_retry`, `kanban_kick`, `kanban_message`, `kanban_configure`,
`kanban_sessions` — stays the orchestrator's alone: an ordinary session may put
work on the board and take it off, but does not drive the engine. Approving and
closing as done remain human actions everywhere.

**Who does not get them.** A session the board already owns — a planner,
implementer, reviewer, approver or build session attached to a ticket — is shown
none of the five. A worker that could discard its own ticket could end its own
review, and a worker that could rewrite its brief could rewrite the review it is
being given; those sessions act on their card through the workflow, not around it.
The check is one indexed read (`store.findSession`), and it fails *open*: if the
lookup cannot be made, the tool stays available rather than silently blanking the
board. The orchestrator session itself is unaffected either way — it registers
the same five scoped to itself, and a scoped registration shadows a shared one.

Since 0.48.0 the check rides the harness's per-agent tool sets: on dsh
>= 0.3.0-rc.4 the five live in an `AgentToolRegistry` and an agent is only given
the names when the board says its session may have them — decided at
`agent/created`, swept over the agents that predate the plugin, and re-decided
whenever a `sessions` row is written (`store.onSessionAttached`), because a
session can become board-owned after its agent exists. On a 0.2.x host inside
the declared peer range the same decision rides the legacy step-time `when`
option this package used before 0.48.0; the startup log names which gating is
active.

**Who did it.** A write from an ordinary session is credited to that session, as
`agent:<session id>`, on the ticket's `created` / `ticket_updated` / `discarded`
events — not to `orchestrator`, and not to a human. The board's audit trail says
which session filed, edited or discarded the card. Because that actor is not
`orchestrator`, the orchestrator also *sees* these moves in its digest: work
appearing on the board from elsewhere is news to it, which is the point.

**A paused orchestrator does not hide the board.** The pause switch means the
engine's driver is stopped; it is not a lock on reading or filing. The global
registration runs through `runManagementTool`, which is `runOrchestratorTool`
minus that one check.

**The kill switch.** `agentManagementTools: false` in the deployment's kanban row
registers nothing, and an ordinary session simply never sees the five. Read once
at composition, so it takes effect on the next restart. A deployment that never
mentions the key gets the tools: the default is on.

## Work-in-progress cap (0.34.0)

Working holds a limited number of tickets, and the engine — not the caller's
good manners — enforces it.

**What counts.** Occupancy is the tickets in Working that are *not* parked. A
card held at the approval gate, on an unanswered question or on a failed round is
waiting on a person, not on a worker, so it takes no slot. The queue is the
Backlog cards wearing a WIP-queue notice, listed in the board's own order:
priority, then the order a human arranged, then creation.

**What a full board does.** Every way into Working goes through one seam
(`moveToColumn` in `src/build.mjs`): the human drag, the Start build button,
`kanban_start build`, and a plan approval that starts a build. At the cap the
ticket does not move. It stays where it was and parks with the reason the card
shows —

```
WIP cap 3/3 — queued at position 2. It starts automatically when a Working slot frees.
```

— and the answer the caller gets carries the same thing as data
(`{ cap, occupancy, position, reason }`), so a UI can show it and the
orchestrator can read it. Filing a ticket straight into Working obeys the rule
too: at the cap it is created in Backlog with that notice. A ticket that was
already parked for something else keeps the reason it had; the refusal is
reported without overwriting it.

**How it drains.** The engine's tick (every `tickIntervalMs`, default 5s)
promotes the head of the queue whenever a slot frees — an approval, a discard, a
move back to Backlog, or a Working card parking on a human — and launches it in
the same tick. Nothing needs a nudge from a person or from the orchestrator, and
the orchestrator's prompt tells it not to try to force a full board open.

**Changing the cap.** The `WIP n/cap` pill in the Work page header opens a dialog
with the number and the queue; the Working column header reads in the same units.
Saving writes the value to the board db and it is in force on the next move, with
no config edit and no service restart, and it survives a restart. Lowering it
below what is in Working re-queues the overflow back to Backlog, lowest priority
first, so the work the board most wants stays in flight; raising it lets the next
tick promote from the queue.

**Precedence.** `wipCap` in the config row is the **seed** (default 3). Once a
person sets the cap from the page, the board db value wins and the config value
is ignored until the db one is cleared. The `config` endpoint answers `wipCap` as
the effective number and adds `wipCapSource: 'db' | 'config'` so a caller can
tell which it is looking at, and the board payload carries a `wip` block
(`{ cap, source, occupancy, queue }`) built from the rows it already read.

## Config

<!-- verify-allow: config-documented -->

Everything below lives on the `kanban` row.

| Key | Meaning |
|---|---|
| `dbPath` | SQLite file; default `$DSH_HOME/kanban/kanban.db`. |
| `defaultWorkspaceCwd` | cwd for a ticket with no workspace. |
| `liveCheckouts[]` | absolute paths of live deployment checkouts that build sessions may not modify (see Checkout isolation); `DSH_KANBAN_LIVE_CHECKOUTS` adds to it. Default none. |
| `liveCheckoutReadOnlyCommands[]` | command prefixes (token prefix, word boundaries) a build session may run from a live checkout as read-only inspection, on top of the built-in set. A deployment lists its own inspection commands; a matching segment with a write redirect, or chained with anything not read-only, is still denied. Default none. |
| `archiveWorkspaceOnClose` | `off` (default), `done` or `done_and_discarded`. When a ticket closes in a covered column, clear its working copy and archive its sessions: kanban removes the linked worktree itself (`git worktree remove`, then `git branch -d`), only when the path sits under an `.agents/worktrees` pool, is not a live checkout (a `liveCheckouts` path, other than a copy under its pool) and is not used by another open ticket; a copy with uncommitted work, or whose state git cannot read, is refused and left in place with its sessions unarchived. Runs after the close commits and never fails or delays it; the outcome is a `workspace_archived` or `workspace_archive_skipped` event on the ticket. A ticket with no worktree is untouched. |
| `providers[]` | `{name, tier: local\|paid, priceIn, priceOut, priceCacheRead, priceCacheWrite}`. |
| `roles{}` | `planner`, `implementer`, `reviewer`, `approver` and `orchestrator`; each has `provider`, `model`, `reasoningEffort`. A null route falls back to the host default model. `allowTools` is still accepted but deprecated and ignored (warned at boot): Kanban registers no tool guard. |
| `orchestratorEnabled` | whether the permanent orchestrator session runs at all (default `true`). Off means the session is never created and the Work page's Orchestrator button says so; everything else about the board is unchanged. See [The orchestrator session](#the-orchestrator-session-0260). |
| `orchestratorSessionId` | the stable DSH session id of that session (default `kanban-orchestrator`). Stable across restarts on purpose: it is the same conversation tomorrow, and the fixed thing the Work page opens. **Restart orchestrator** rotates it to `<id>-2`, `-3`, … and the rotated id is persisted in the board db, which then wins over this row on every later boot; the archived predecessor stays in the session list with its history. |
| `orchestratorDigestWindowMs` | how long a batch of board events waits for company before it is delivered to the orchestrator (default 30000). A burst of movement costs one message and one turn; a longer window makes it slower to notice. |
| `agentManagementTools` | whether every session on the host that the board does not own is offered the five ticket-management tools — `kanban_board`, `kanban_ticket`, `kanban_create`, `kanban_edit`, `kanban_discard` (default `true`). See [Ticket management from any session](#ticket-management-from-any-session-0420). Off is the kill switch for a deployment where the board is private to one operator. Read at composition: flipping it takes effect on the next restart. |
| `confidenceThreshold` | default `0.70`. |
| `allowTicketThresholdOverride` | whether a ticket may carry its own threshold. |
| `maxAttempts` | implement/review rounds before `needs_attention`. |
| `escalationLadder[]` | attempt-to-route overrides. |
| `tickIntervalMs` | worker tick (default 5000). |
| `stallTimeoutMs` | idle turn timeout (default 10 min); suspended while a native question waits. |
| `wipCap` | seed for the Working-occupancy cap the engine enforces (default 3): at the cap a move into Working is queued, not made, and the same number throttles how many turns the engine drives. A cap set from the board page is stored in the board db and wins over this row until it is cleared — see [Work-in-progress cap](#work-in-progress-cap-0340). |
| `defaultPlanTiming` | `now` or `at_pickup`. |
| `defaultPlanQuestions` | `interactive` or `autonomous`. |
| `defaultBudgetUsd`, `retentionDays`, `promptsDir` | budget, artifact retention, prompt directory. |

Prompts are markdown files under `prompts/`: `plan-human.md`, `plan-self.md`,
`implement.md`, `rework.md`, `review.md`, `approval.md`, and `orchestrator.md`
(the orchestrator session's complete system prompt, not a phase prompt). Their
hashes are recorded on runs and spans.

A prompt says the job and nothing the session can already see. Plan and build
prompts open a fresh session, so they carry the full ticket, plan and conditions.
Review, rework and approval run inside the build session that wrote the code, so
they do not repaste the plan, the implementation JSON or the diff: the review
prompt names the condition ids it must be answered with and the exact shape of
`kanban_submit_review`, and the approval prompt is one line asking the agent to
offer the human their next steps.

Config reload is atomic through `configEditor`; an invalid reload keeps the
previous config.

## Roles

A role is a model route and a phase — not a tool list. Every role session gets
its preset's tools (standard for plan and verify, the ticket's choice for
build), and all six Kanban action tools are registered in
every workflow session, whichever purpose it belongs to. Each submitting tool
enforces its own phase and refuses a call that does not belong to it, so a
session that changes phase (implement → review) or is reattached after a restart
never finds the tool it needs missing. `kanban_plan` is read-only and gated by
nothing.

| Role | Purpose | Sandbox mode | Action tools that accept a call |
|---|---|---|---|
| `planner` | plan | read-only | `kanban_submit_plan` |
| `implementer` | build | workspace-write | `kanban_submit_implementation` |
| `reviewer` | build | workspace-write | `kanban_submit_review` |
| `approver` | build | workspace-write | `kanban_approve`, `kanban_discard`, `kanban_submit_plan` |
| any | plan or build | — | `kanban_plan` (read-only, every phase) |

A misdirected call is an ordinary tool error the model can read and correct, and
the engine re-validates the ticket's own phase before it records anything, so a
call made in the right session but the wrong ticket state still fails cleanly. A
`done_when` array whose ids are not the plan's is rejected the same way, at the
tool boundary, with the expected ids named in the error.

## Lifecycle

```text
phase:  plan → implement → review → approval → closed
column: backlog | working | done | discarded        (intended state, all grey)
status: idle | active | attention                  (computed per card, never stored)
```

- The engine drives every **Working** ticket as far as its phase allows, plus
  **Backlog** tickets whose Planning is `now` — those plan in place and stop at
  Build until a human drags them to Working.
- Plan runs immediately for `now`, or when the ticket enters Working for
  `at_pickup`.
- Review pass is checked against the plan/acceptance by code and then moves to
  `approval`, where the ticket parks with an attention card wherever it stands.
- Approval is the build session's third phase. The engine flips that session to
  the approver phase and route and sends it one slim hand-over prompt; the agent
  summarizes and asks. You can answer it there, or use **Approve and close** /
  **Discard** on the card. `kanban_submit_plan` there starts another
  implement/review round in the same column.
- Dragging a ticket between Backlog and Working is an unconditional human
  statement of intent: into Working starts (or resumes) the engine and lifts any
  park; back into Backlog stops it. There is no Blocked column and no automatic
  promotion.
- Historical tickets/sessions are discarded by the schema V3 reset. Schema V4
  renames the column set in place: `now` → `working`, and `needs_attention` /
  `blocked` → `backlog` (a parked ticket keeps its reason and still glows red).

## Model routing

The top-right **Model routing** dialog edits each role's base route through
`configEditor.edit`. The picker is one provider-grouped list sourced from the
host model catalog.

Next to each model picker is a **reasoning effort** picker. Its options are
**Default** plus the levels the selected model actually offers, read from the
same host catalog the global model settings use (`reasoning.efforts` on the
model's resolved info — for a hand-declared provider route that is its declared
`reasoningEfforts`). Labels come from the catalog too, so the dialog can never
offer a level the provider has not declared.

- **Default** stores `reasoningEffort: null`, which means "ask the model": the
  harness applies the model's own default, and an escalation rung or the
  deployment default model may still supply one. Choosing Default clears a
  level saved earlier instead of leaving it behind.
- A model with no reasoning metadata shows **no effort control at all** — there
  is nothing to pick. Switching a role to such a model, or to one that does not
  offer the level you had picked, resets that draft back to Default — and a row
  that *starts* edit carrying a level its model no longer offers (a hand-edited
  row, or a backend swap that dropped the model's reasoning metadata) drops it
  the same way, so one stale level cannot block the save of the other roles.
- Saving validates every non-null level against the live catalog and answers
  `bad_request` naming the role, the model and the levels it offers. A level
  that cannot be checked because the provider is unreachable is rejected rather
  than guessed at.
- At boot and on config reload a level the catalog no longer offers is a
  **warning**, not a failure: the request path already rejects it with
  `UNSUPPORTED_REASONING_EFFORT`, and a provider-config swap must not take the
  profile down.

The written row looks like any other role route:

```yaml
- id: kanban
  config:
    roles:
      implementer: { provider: local-ai-machine, model: big-moe, reasoningEffort: xhigh }
```

## Telemetry

Spans record role, provider/model, attempt, timing, status and prompt hash;
usage records tokens and cost. Timeline blocks are plugin/phase steps, with
expandable prompt/result/plan/review artifacts and lifecycle
events. JSONL/CSV exports and analytics remain available.

## Board and chat surface

A card is **blue and softly glowing** while its ticket has a turn in flight, and
**static red** when it needs attention — border, tint, left accent bar and a red
status dot, no pulsing. Attention is a state to read, not a light to chase. A
red card whose session is paused mid-turn on a person says so in its badge —
**Awaiting approval** for an unanswered approval prompt, **Waiting on you** for
an unanswered question — in any phase, not only in approval.

### The new-ticket workspace box (0.36.0)

The **Workspace** field on the New-ticket form is a filter, not a dropdown of
fixed choices: type any part of a registered workspace's title or path and the
matching ones appear underneath, best hit first — a path prefix, then a title
prefix, then a title subsequence, then a path subsequence, capped at eight rows.
Clicking a row (or arrowing to it and pressing Enter) writes that workspace's
path into the field. Free text stays allowed: a path the registry does not know
is a legitimate answer, and an empty field still means *engine default*.

The box opens on the **last workspace a ticket was created with**, remembered in
the host process and handed to the page through `capabilities.lastWorkspace`. It
is a convenience, not state: nothing is written to the board db or to config, a
create that leaves the field empty does not update it, and a service restart
clears it.

The **Worktree** switch sits in this same row, beside the workspace it applies
to, instead of on a row of its own at the bottom of the form.

### Dismissing the new-ticket dialog (0.47.0)

The dialog asks before it throws anything away. Every way out — the × button, a
backdrop click, Escape, and the form's **Cancel** — goes through one guarded
close. If the form holds text in the title, body or acceptance, a pending image,
or any choice moved off the value it opened with, a confirm appears: **Keep
editing** leaves the dialog and everything typed exactly as they were,
**Discard** closes both. A pristine form still closes on the first dismissal,
because there is nothing to lose. The confirm is a dialog stacked on the form,
and only the topmost dialog answers Escape, so Escape there closes the prompt
alone and the ticket stays on screen.

### How the board stays current

A visible board holds one long-lived `POST /api/kanban/stream` response of
newline-delimited JSON frames, shared by the sidebar badges and the page. A frame
carries the compact board (Done and Discarded once, in `closed`) with `seq`,
`boot`, `token` and `asOf`; a change that leaves the board alone sends `{token}`
only, which tells an open ticket page to look again. A quiet board sends a
keep-alive every 15 seconds and nothing else. A hidden tab holds no stream and
sends no request. If the stream cannot be held, the page asks `board` with
`{compact, since: <token>}` instead; an unchanged board is answered
`{unchanged: true}`, and the asking slows from 3 to 30 seconds while nothing
changes or the Host is down. `ticket` takes `{since, events}` the same way:
`unchanged` when nothing about the ticket moved, and `events: false` leaves the
lifecycle log out (the Events tab reads it from `events`). The ticket payload no
longer carries `spanTree` or a second copy of each artifact (they ride on their
timeline steps). A working time that is still growing is carried forward by the
page between frames (`accruing`). The "Could not reach the Host." banner needs two
failed polls in a row and clears on the first poll that works.

Clicking a card opens the ticket detail. Nothing in the board ever opens a
session by itself: watching the board, or clicking through a ticket that is
planning, building or reviewing, never navigates you out of the board. The
explicit buttons still do — **Open build session** on the approval panel,
**Open session** in the detail hero while a mid-turn wait is pending (it lands
you on the prompt itself), **Open** in the sessions table, **Recover tools** on
an orphaned session.

A Backlog ticket usually plans when you drag it into Working. **Start planning**
is the exception you can make without moving it: a small button on the card, and
the same one beside the pencil in the detail hero, sets that ticket's planning to
*now* and lets the engine run the plan session right there in Backlog. When the
plan lands the ticket is still in Backlog, now at **Build** — planning and
building stay two separate decisions, and dragging it over is still what starts
the work. The button shows only where it would do something: a Backlog ticket
still at the plan phase, not already planning now, not mid-turn, and not waiting
on your answer. On a parked plan ticket it doubles as the retry — pressing it
again lifts the park and launches a fresh plan. Behind it is a `startPlanning`
action on the `action` endpoint; it writes `planTiming` and nothing else, and
refuses any other ticket with `bad_request`.

**Start build** is the matching button for a planned ticket: a Backlog ticket
that planned in place and now waits at the build phase. On the card and beside
the pencil in the ticket page it moves the ticket to Working, exactly as dragging
it there does. Tooling can call it without simulating a drag:

```text
POST /api/kanban/action   {"id": "<ticket id>", "action": "startBuild"}
```

It answers `bad_request` for any ticket that is not in Backlog at the build
phase; `{"id": ..., "column": "working"}` on `move` is the unguarded equivalent.
`reorder` takes `{id, beforeId}`; an absent or null `beforeId` means the end of
the column, and the dropped ticket adopts the priority of the tier it lands in.

### Talking to a running ticket from outside the page (0.45.0)

Two things a person does on the ticket page while a ticket is running are now
reachable over HTTP, on the same authenticated `/api/kanban` fence, for a caller
that is not the browser — a script, or another agent driving the board.

**Say something to the session.** `message` is the orchestrator's own
`kanban_message` path with the caller credited instead of the orchestrator:

```text
POST /api/kanban/message  {"id": "<ticket id>", "text": "<the note>", "mode": "queue"}
```

`mode` is optional and defaults to `queue` — the note arrives as that session's
next input, after the turn in flight. `"steer"` interrupts the turn in flight
through the same seam a human steering a session in the GUI uses, and degrades to
a queue when nothing is mid-turn. The answer reports what actually happened
rather than a bare `ok`: `{"delivery": "injected" | "queued" | "session-gone",
"sessionId": ..., "purpose": "plan" | "build" | "verify", "reason": ...}`, where
`reason` explains a degrade or a session that is no longer there. An unknown
`mode` or an empty `text` is `bad_request`; an id that is not on the board is
`not_found`, as on every other ticket endpoint. The note is recorded on the
ticket as a `note_sent` event with `actor: "api"`, carrying the
text, the mode and the delivery it got, so a note sent from outside is
distinguishable from one the orchestrator sent. Inside the session it still
arrives under the `[orchestrator]` label the board's own notes carry — who typed
it is on the ticket, not in the transcript.

**Answer what the session is waiting on.** When a ticket's card says **Waiting on
you**, its session is paused mid-turn on an `ask_user_question`; until now the
only way to answer it was the browser card, and the fallback for anything else
was a `retry`, which throws the turn away. `answerQuestion` posts the answer
through the same core service the card calls:

```text
POST /api/kanban/answerQuestion  {"id": "<ticket id>", "answers": [
  {"id": "<question id>", "selected": ["<option label>"]},
  {"id": "<question id>", "selected": [], "custom": "<free text>"}
]}
```

One entry per question of the pending batch, keyed by the `id` the model gave it —
which is what `pendingQuestion`, read below, hands out, so a caller does not have
to learn the ids from a refusal. A refused batch still names the ids it expected,
for the case where the question appeared and was answered between two reads. An
empty `selected` with a `custom` is how the card sends free text or a skip, and it
is accepted here the same way.

**Which states are answerable (0.46.1).** A question a session is waiting on comes
in three shapes, and two of them are answerable here:

- an **open foreground ask** — the session is paused *inside* its turn on the
  `ask_user_question` call, which is what `pendingQuestion.source: "live"` says —
  is answerable in **any phase, verify and approval included**. This is the common
  case, and until 0.46.1 it was the case that failed: core's `userQuestions.answer`
  only knows *continued* questions (its first line looks the call up among them),
  so the endpoint refused with `the question is no longer pending` while the
  question sat visibly pending. An open ask is now answered through the same
  `user-questions/request` waterfall the ask is itself waiting on, which the
  board's listener holds open for exactly that purpose.
- a **continued ask** the driver is still tracking — the call returned pending on
  the unattended foreground timeout, or the process that owned it ended and the
  session was reattached after a restart — is answered through `userQuestions.answer`,
  which steers the reply into the agent as a message.
- a **parked question** (the turn *ended* on the ask, `pendingQuestion.source:
  "park"`) is **not** answerable here. There is no wait left to settle; that one is
  a `retry` or a `message`.

The browser card and this endpoint are two answerers of one question, and they
**race**: whichever settles first is the answer the session takes, and the other
finds the question no longer pending. A card a person is typing into is never
overridden by a stale answer, and neither path double-answers.

`question_answered_by_api` is written **only when the answer was actually
delivered**, with `actor: "api"`, carrying the call id and the exact answers. On
the open path the event is written before the answer is admitted, so a failed
write admits nothing and the question stays answerable; on the continued path it
follows a successful claim. **Every refusal writes no event at all** — the audit
trail describes answers that happened, never an attempt that did not. Every
refusal answers `bad_request` with a reason that says what to do instead: the
ticket is Done or Discarded; no question is pending; the ticket is waiting on an
*approval* prompt (that one is `approve` or `discard`, never this); the batch does
not name the pending questions exactly once; the session holding it is no longer
live. An id that is not on the board is `not_found`, as on every other ticket
endpoint. `internal` says the ticket event could not be written, so the answer was
not sent. `unavailable` says the harness has no user-questions service mounted at
all, which leaves no continued question answerable.

**Read what it is waiting on (0.46.0).** `awaitingQuestion: true` on a `board`
card or a `ticket` detail says a person is needed; `pendingQuestion` on the same
answers says *what for*, so an outside caller never has to open the session in
the browser to find out. Both carry the object the orchestrator's own
`kanban_board` and `kanban_ticket` reads return, unchanged in shape, and `null`
when nothing is waiting:

```text
{"pendingQuestion": {"source": "live", "questions": [
  {"id": "db", "question": "Which database?", "options": ["sqlite (Recommended)", "postgres"], "header": "Storage"}
]}}
```

`source: "live"` is a session paused inside its turn on an unanswered
`ask_user_question`: `questions` is the batch the model wrote, with its option
labels and the `id` each question was asked with — the ids `answerQuestion` has
to be keyed by. `source: "park"` is the engine's park reason for a turn that
*ended* on a question: only the text survives a park, so that entry carries
`options: []` and `id: null`, and answering it is a `retry` or a `message`, not
this. A question the model asked without an id also says `id: null` rather than a
stand-in: the ids shown are the ones the pending call actually holds. The field
rides the compact board and the `stream` frames as well, and a question appearing
or being answered moves the board's change `token` — so a client polling with
`since` is handed the fresh board instead of an `unchanged`, and learns about the
ask without waiting for a human to notice it.

A card with a session carries a small jump icon that opens its active session,
else its latest. On the ticket page the progress steps link the same way: Plan to
the latest plan session, Build / Review / Approval to the build session. Workflow
sessions are titled `<ticket id> · <plan|build> · <ticket title>`. A card's
bottom right shows its working time (engine turns, not time parked or waiting on
you) and its age; Done / Discarded is one list, newest closed first.

A ticket is edited through the one pencil in the detail hero, which opens a
single editor for the whole card: title, body, acceptance (one statement per
line — change a line to edit it, delete a line to remove it), planning,
questions, priority, allow-paid, budget and workspace, saved in one `update`
call. That pencil is locked the moment the ticket has started in any way: moved
off the plan phase or out of Backlog/Working, an attempt or any spend recorded,
parked for attention, or any session, run, span or condition attached to it. A
locked ticket answers `ticket_started` from `update`, `addAcceptance` and
`setAcceptance`; the engine's own writes (reorder, worktree creation, a retry
patch) go past the lock, because they go straight to the store. Editing a
pristine ticket never locks it — you can fix a card as often as you like before
something starts work on it. An acceptance change is recorded as an
`acceptance_set` event carrying both the prior and the new list, so the words a
human removed stay readable in the audit trail.

In a kanban session's chat, a turn that ended on a `kanban_*` call gets one line
at the turn tail, below the "Completed in …" disclosure, naming the transition
that turn caused: plan submitted, implementation submitted, review not finished
(with the reviewer's feedback), review passed, approved or discarded. Neither
source is enough on its own. The call alone cannot tell an accepted submission
from one a phase gate refused, so the ticket's real phase is checked through the
`sessionInfo` endpoint. The phase alone cannot tell a failed review from a later
passed one in the same session, and would print **Review passed** on the turn
that failed — so the verdict and feedback the call itself carried decide *which*
transition to look for, a pass is only claimed when the ticket's latest review is
the one that call submitted, and a pass is only called unfinished when the host
reports that the review was actually sent back (`reviewRejected`, derived from
artifact ordering) rather than that the ticket happens to sit in `implement`
again. When the two do not agree, nothing is rendered. Long values are truncated
to one line and the full text is in the hover tooltip.

## Ticket images

A ticket body can carry images. In both the New-ticket dialog and the ticket
editor, paste a screenshot into the body box, drop image files onto it, or use
**Add image**: each accepted file gets a thumbnail tile under the box and a
markdown reference inserted at the cursor. The X on a tile removes the tile and
its reference together. Limits: png, jpeg, webp or gif, 20 MB each, at most 10
images per ticket; a rejected paste or drop says why and leaves the text alone.

What is stored is a reference, not the bytes:

```markdown
![screenshot.png](kanban-image:sha256:4f3a…)
```

The bytes live in DSH core's content-addressed attachment store
(`$DSH_HOME/attachments/v1/objects/xx/<sha256>`), so they are validated,
deduplicated, and survive restarts. The body stays the single source of truth —
no extra table, no migration, and **no new config keys**. While you are typing,
the reference carries a temporary `pending-<token>` id; on save the Host stores
each image and rewrites every pending token to its real id before the body is
written. If any image fails to store, or a pending token has no upload behind
it, nothing is written: no ticket is created and no patch is applied.

The ticket detail's **Body** panel renders the body as light markdown —
headings, lists, code, links — and resolves each reference to a real `<img>`
through the `readImage` endpoint. A reference whose bytes no longer resolve
renders as an *image unavailable* chip rather than vanishing.

Role sessions see the images too: a plan session's ticket block ends with an
**Attached images** section listing each image's host file path, and the
session's `read_image` tool works on those paths. Editing a started ticket is
locked by the same rule as any other edit (`ticket_started`).

## Auto-recovery of a halted turn

A role turn can halt for reasons that have nothing to do with the work: the
output-token limit mid-answer, a backend that dropped, a restart that orphaned
the turn. Before 0.4.0 that parked the ticket, and the session sat asleep until
somebody opened it — at which point [dsh-continue-kicker]'s reopen door kicked it
awake *outside* the workflow, so the board said "needs attention" while the
session was actually still working.

Now the engine recovers it inside the workflow. When a plan, implement, review or
approval turn fails, kanban asks the `continueKicker` service that plugin
provides for one explicit kick (`kick(sessionId, { bypassCooldown: true })`),
waits for the
turn it starts, and takes the structured submission from that turn exactly as it
would from one it prompted itself. The ticket keeps its attention card off
(blue, active) throughout; nothing parks until recovery stops.

**The policy is not duplicated here.** What counts as a kickable halt, which
message is sent, and how many kicks in a row still count as recovery rather than
a loop (`maxConsecutiveKicks`) all live in continue-kicker; kanban pulls the
trigger and stops the moment it is declined. A kick that the runaway guard
refuses, a halt it will not kick (an explicit abort), or a turn that stalls after
the kick all park the ticket with the reason it would have had before —
`turn failed in implement: max-tokens` and friends. Each recovered turn is
recorded as a `<phase>-continuation` span with its own usage, so a recovery round
is visible and costed, and it does not consume an attempt.

**The integration is optional and detected, never required.** The service is
resolved lazily and duck-typed (`typeof ctx.get('continueKicker')?.kick ===
'function'`). Without the plugin installed kanban logs one line at boot —
`dsh-continue-kicker not mounted; halted turns park to needs-attention without
auto-recovery` — and behaves exactly as in 0.3.x. `GET /api/kanban/capabilities`
reports `continueKicker: true|false` alongside `worktree` (which since 0.41.0
answers whether the workspace is a git checkout, not whether another plugin is
mounted). A recovery kick shows
up on the ticket timeline as an `auto_recovered` event carrying the phase, the
halt flavor and the kick number.

## Worktrees

A ticket can ask to be worked in its own git working copy, and the ask is
**intent, not an action**: the new-ticket **Worktree** switch writes
`tickets.worktree` and creates nothing. The copy is settled when a plan session
actually starts, which is the moment the question "where should this work?" first
has an answer.

Kanban owns that lifecycle itself (0.41.0): it shells out to plain `git` and makes a
**linked** worktree — `git worktree add -b dsh/<pet-name>
<repo>/.agents/worktrees/<pet-name> <base>` — in the same native pool the harness's
own Forge panel uses. No other plugin is involved, and nothing has to be installed
for it to work. Because a linked worktree keeps its index and refs in the source
repository's `.git`, a build session needs write access there; kanban build sessions
run with the ticket's chosen write mode, and the default-on rule below assumes the
full-access mode a build normally gets.

The switch is **on by default** whenever the workspace is a git checkout: the
new-ticket form starts with it on, and a `create` that omits `worktree` (or sends
`null`) records the intent on the host, so a ticket gets its own working copy
unless the human turns it off (`worktree: false`). A ticket without one runs its
sessions inside the workspace itself, which for a live checkout is unusable for
builds. In a plain directory there is nothing to cut, so the intent defaults off and
planning happens where it always did.

At plan start the driver settles the directory, in three shapes:

- **The ticket points at a copy of the pool already** (the copy an earlier planning
  round cut, or one made by hand or by the Forge panel in the same pool). It is
  fetched and fast-forwarded onto the latest default branch — but only when the copy
  is *pristine*: a clean tree including untracked paths, and no commit the upstream
  default branch does not already have. A copy with work in it is left exactly as it
  is, and the plan prompt gains a line saying so, naming the path, the branch, why it
  was not moved and what it is based on. Nothing is ever deleted, reset or rebased.
- **The ticket asked for a working copy and does not have one yet.** That is every
  ticket the new-ticket switch filed: the form always names the workspace the copy is
  wanted *from*, so the copy is cut from that checkout — from its just-fetched
  `origin/<default branch>` (not from wherever that checkout happens to sit),
  registered as a workspace, and the ticket is re-pointed at it. A later phase, or a
  re-plan, takes the first shape above, so one ticket never gets two copies. A
  repository with no origin — a scratch repo, an offline clone — is cut from local
  `HEAD` and says so by recording no base branch; there is nothing to be stale
  against.
- **Neither.** The ordinary workspace, exactly as before.

A `git fetch` that fails **fails the plan dispatch**: the ticket parks in
needs-attention carrying git's own words, because planning against a base nobody
could bring up to date is the one thing the switch was asked to prevent.

Every ticket session that starts in a pool copy writes the Forge panel's own two
worktree records — the open request and the creation that settles it — into its
session log before its first turn, so a ticket copy reads in the native "Change
requests & worktrees" panel exactly like one the panel made, including its restore
path if the directory is deleted under a live session. The records are ordinary
session-log entries: with that bundle unmounted nobody parses them, and on a harness
old enough to lack the record API the card is simply absent.

The `worktree` endpoint on the `action` route stays as the manual escape hatch
(create a copy for a ticket right now); the create form no longer calls it. Copies
an older release left under `.dsh-worktrees` are left exactly where they are: that
directory is no longer read, written or removed by anything here.

## Restart safety

Running spans are abandoned on restart, and every workflow session is closed in
the store so continue-kicker does not resume a dead Kanban session. A ticket the
engine was driving is then resumed once, automatically, in its own reopened
session (see Recovery: one automatic resume); one that cannot be, or whose last
automatic resume got nowhere, parks in place with a needs-attention reason (its
column is untouched). A ticket that was already parked keeps its reason.

[dsh-continue-kicker]: https://github.com/chrisjohnson/dsh-plugins/tree/main/packages/continue-kicker#provided-service-continuekicker
