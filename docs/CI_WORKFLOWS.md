# CI workflows

`.github/workflows/` is the deployment and verification surface. This file
explains what each workflow is *for*, because most of them look redundant and
are not.

## Do not add a workflow per ticket

A test suite does not need a workflow of its own. Adding one costs a runner
allocation, a required-status-check entry, and a second place to look when a
gate goes red — and it buys nothing, because the broad gates below already run
the whole suite on every pull request. (When a gate is disabled it runs on
none of them: see [A gate that did not report is not a
pass](#a-gate-that-did-not-report-is-not-a-pass).)

Put new tests in the suite. If a new test needs a *different environment* (a
second interpreter, an operating system, a service container, a browser), add a
**job** to an existing gate instead of a new workflow file.

Sixteen per-ticket workflows were removed for exactly this reason. Each ran a
hand-listed subset of files that the full pytest run and the full vitest run
already execute:

    plugins-mcp.yml                req171c1-confine-workdirs.yml
    plugins-popup.yml              req171c3-cli-model-pin.yml
    req111-tui-wave0.yml           req171c4-cli-session-store.yml
    req121-context-cull.yml        req171c6-untrusted-argv.yml
    req191-role-agent-tip.yml      req212-api-skill-chips.yml
    req203-remote-harness.yml      req75-blueprint-roles.yml
                                    req77-speech.yml
                                    req88-provider-rate-limits.yml
                                    req90-queued-sends.yml
                                    req97-readme-demos.yml

All sixteen were `workflow_dispatch`-only, so removing them cost no automatic
coverage. Their tests are still green — they run inside `Tests and static
gates` / `Type check and bundle budget` on every pull request that reports
those checks.

Workflow `name:` fields are named after the **gate**, not the ticket. A check
called `REQ-79 Survival` tells you nothing when it goes red; `Self-update
survival tests` tells you what broke.

## The gates

| Workflow | Trigger | What it proves |
| --- | --- | --- |
| `Tests and static gates` | push/PR to main | The whole thing: `uv run pytest` on 3.12 **and** 3.13, `npm test` (all vitest), the coverage ratchet, ruff `F811`/`F821`/`F823`, a Postgres migrate smoke, and the process-helper tests on Windows. |
| `Type check and bundle budget` | push/PR to main, `webui/frontend/**` only | `tsc` error-count ratchet, the production bundle budget, and the measured-layout Playwright gates. |
| `Dependency install smoke` | push/PR to main | Installs the base package **with no extras** and walks every `swarm` module, then repeats with the `deploy` extra. |
| `Mirror drift check` | weekly cron + manual | How far the private source of truth has diverged from the public mirror. |
| `Visual Regression` | manual | The browser golden-journey suite. |

### The bundle budget is in CI, but it does not look like it

`webui/frontend/scripts/bundle-budget.mjs` is the only thing keeping the entry
chunk under 600 KB minified and keeping `three` off the initial chat graph. It
is wired into `build`, `build:demo` and `check:bundle`, so it runs on every
local and deployed build — and it reaches CI through `run: npm run build` in
`Type check and bundle budget`, because that script is
`vite build && node scripts/bundle-budget.mjs`.

So `grep bundle-budget .github/workflows` finds **nothing**. The gate is real
and simultaneously invisible at the point of review, and the indirection made
it deletable: with the step removed, every test that reads a workflow still
passed (28 passed, 0 failed). Nothing in the suite had ever named
`tsc-ratchet.yml` except `test_ci_budget.py`, where it appears only as a member
of `PR_OK` — whose purpose is to *skip* the file.

`tests/unit/test_bundle_budget_ci_wiring.py` closes that. It reduces each
step's `run:` block to the shell lines it executes and follows `npm run X`
through `package.json` to what `X` really expands to, so it fails unless an
**executed command** reaches `scripts/bundle-budget.mjs`. It also pins that the
bundle is built in the same run as it is measured, that the measured-layout
gates follow the build (they read the built stylesheet and deliberately do not
rebuild), that dependencies are installed with `npm ci` rather than floated, and
that the Node version is pinned against the `engines` floor — an unpinned
toolchain moves a byte budget on its own.

### The budget *file* is the gate, so raising a limit has to be visible

`bundle-budget.mjs` is fail-closed on the limits it reads, and silent on the
limits themselves. `webui/frontend/bundle-budget.json` is plain data, so raising
a ceiling is a two-character edit that turns a red build green — and it is the
entire content of the change, in a file that is not the review surface anyone
reads. The gate would then be green because it was told to be.

`tests/unit/test_bundle_budget_ratchet.py` pins the current numbers as floors, so
a limit may only fall. Raising one fails with the key and both numbers, which is
what puts the loosening in the diff rather than hiding it. Tightening needs no
approval from the gate, which is the edit it most wants to allow. Two directions
the byte ceilings cannot see are pinned the same way: deleting a key from the
file (the script treats every limit as optional, so a deletion silently retires
its ceiling) and dropping an entry from `forbidInInitialJs` (removing
`WebGLRenderer` from that list is how `three` gets back onto the initial chat
graph).

Raising a limit is not banned — it is made to be argued in a PR. That is the same
trade as `tsc-ratchet-baseline.txt` below and `scripts/coverage_ratchet.py`.

### Why `Mirror drift check` is a cron and not a pull-request gate

The public mirror is republished by hand with `scripts/mirror_sync.sh`, so
nothing forces it to keep up. The mirror publishes with `commit-tree`, so it
shares no commits with this repository, and drift is therefore measured as the
number of files whose contents differ between the two trees.

Adding a `pull_request` trigger would not strengthen this. The quantity is how
far an *externally published* repository lags this tree, which no pull request
causes; and on a pull request `actions/checkout` yields a synthetic merge ref
rather than the private tip, so the file count would not be comparable to the
weekly reading. It would charge every pull request to compare an external
repository's publication lag. `scripts/mirror_sync.sh --check` is the same
comparison on demand, and the weekly cron is the cadence drift actually accrues
on. `tests/unit/test_mirror_drift_gate.py` pins that decision so changing it has
to be argued for.

**The detector is currently red, and that is a finding rather than a bug.**
Measured on this tree: 443 files differ from `public/main`, against a threshold
of 50. Re-measure with `git diff --name-only public/main HEAD | wc -l`. The fix
is to publish the mirror, not to raise the threshold — a threshold raised to
clear a badge is how the mirror went unnoticed in the first place.

### Why `Dependency install smoke` is not redundant

Every other job installs with `--all-extras`, so a module that imports a
package which is only declared as an extra resolves fine in CI and breaks in a
clean container. Two such bugs shipped that way and were found by hand. This
gate is the only thing that catches them, and it is why the extra installs were
not consolidated.

### A gate that cannot fail is worse than no gate

It spends a green badge. Two failure modes showed up here, both now asserted:

- **Unasserted wiring.** A gate can run correctly for years and still be one
  edit from gone, because nothing reads the file that runs it. Deleting
  `mirror-drift.yml` outright left the suite green; deleting the budget step did
  the same. *Every gate needs a test that reads it.*
- **A comparison that cannot fail.** `[ "$changed" -gt "$threshold" ]` evaluates
  *false*, not an error, when the threshold is not a number — so a typo in a
  repository variable printed the measured drift and exited 0. Likewise, with no
  `public/main` ref, `git diff` writes nothing to stdout, the file count is 0,
  and the check reported zero drift. Both are the refusal `measure-ci.mjs`
  encodes: **a harness that cannot read what it claims to measure is a FAILURE,
  never a skip.**

The threshold a step's *name* advertises must be the one its body compares
against. The drift step read `${MIRROR_DRIFT_THRESHOLD:-50}` from an
environment nothing populated, so setting the repository variable produced a
step titled with the new threshold that still failed at 50.

**Match executed commands, not substrings of the file.** A test that greps a
workflow for `bundle-budget.mjs` passes on a workflow that only mentions it in a
comment, a step name, or an `::error::` message — and both of these workflows
are full of exactly that prose, deliberately. `tsc-ratchet.yml` now explains in
a comment that the budget is invoked transitively, and names both
`npm run build` and `scripts/bundle-budget.mjs` in the process. Guard the
resolved `run:` block, and mutate-test the guard: job disabled, step removed,
trigger removed, steps reordered, and the command deleted but left named in a
comment should each turn it red.

The two guards written to that standard are
`tests/unit/test_mirror_drift_gate.py` — which *executes* the workflow's own
shell against a throwaway repository, so the red case is proven on every pull
request rather than described — and
`tests/unit/test_bundle_budget_ci_wiring.py`.

### Why `Visual Regression` is not redundant

The visual suite is opt-in: every test in `tests/e2e_visual` skips unless
`RUN_E2E_VISUAL=1` is set. The full pytest run *collects* those files and skips
them, so it reports green while checking nothing. Only this workflow sets the
variable and installs a browser.

## A gate that did not report is not a pass

Every statement in this file about a gate running "on every pull request"
describes the workflow's *trigger*, not an outcome. Whether a gate actually
executed is only visible on the commit, and it has three states, not two:

| State | What you see | What it means |
| --- | --- | --- |
| Reported green | a check with a conclusion | the commands ran and exited 0 |
| Reported red | a check with a conclusion | the commands ran and one failed |
| **Absent** | **no check at all** | **nothing ran — no evidence either way** |

The third row is the one that gets read as the first. Before you treat a commit
as verified, confirm the check is *present*: `gh pr checks <n>` prints
"no checks reported" rather than an empty success list, and
`gh api repos/{owner}/{repo}/commits/<sha>/check-runs` returns `total_count: 0`.
The usual safety net does not cover it either — required status checks are a
GitHub Pro feature and are unavailable on a private repository, so nothing stops
a pull request merging with no signal at all.

### The refusal is measured, and it is not the same as a test failure

Reading the Actions run history rather than the account settings page gives
three numbers that a settings page does not:

- **31 workflow files, 43 jobs.** The workflows are the unit `gh workflow enable`
  takes; the jobs are the unit a check reports. They are not the same count, and
  a sentence that says "all 31 jobs" is wrong either way it is meant.
- **6 of the 43 jobs can never run in this repository**, because they are
  guarded by `github.repository ==` naming a different repository: the two in
  the deploy workflow, the three in the publish workflow, the one in the
  post-merge sync. They report `skipped`, which is truthful — they decline
  because this is not where they act — but they are not evidence here.
- **3 of the 43 are switched off with `if: false`**, each redundant with a live
  job. See [Quarantined jobs](#quarantined-jobs).

What the refusal actually looks like is narrower and more specific than "red":
a job that never starts completes in one to two seconds, reports `failure`, and
carries `steps: []` — no step was even created. In the last `main` run every one
of the nine jobs in `Tests and static gates` did exactly that. The same run
history also shows why this is an account state and not a property of any
workflow: on the same afternoon `Dependency install smoke` completed fifteen
runs successfully, including one where a job ran ten steps and passed while its
sibling in the same run was refused with zero steps. A spending limit that is
exhausted partway through a run refuses what has not started yet and finishes
what has.

### Why enabling was worth it and disabling was not

A refused job labels itself. It reports `failure`, it annotates the reason, and
it takes two seconds. An absent job reports nothing, and the only thing anyone
can read from a commit with no check is the absence of a check — which is
indistinguishable from a pass. So refusing is a truthful state and absent is
not, and the previous trade — "fire and paint everything red" → "switch
everything off and say nothing" — replaced an honest red with a silent green.

Enabling is therefore free while the limit holds, and the workflows that fire
cost exactly what their triggers say. Of the thirty-one:

- **23** are `workflow_dispatch`-, `schedule`- or `release`-only. Enabling them
  restores the manual retry path for every niche suite and costs no review
  minutes at all.
- **3** fire on `pull_request`/`push` but have only a quarantined job, so a run
  reports `skipped` without starting a runner.
- **2** fire on `push` to main but guard every job with `github.repository ==`,
  so they report `skipped` here and do nothing.
- **3** have a pull-request gate that can actually spend minutes:
  `barebones-install.yml`, `python-pytest.yml` and `tsc-ratchet.yml`.

So twenty-eight of the thirty-one report without costing anything, and the
budget question is entirely about the remaining three. Since #2189 (2026-10-04)
all three are *meant* to be enabled, so **no row in this table is `dark` any
more**, and `DELIBERATELY_DARK` in `tests/unit/test_issue238_ci_honesty.py` is
empty: a gate that was switched off by hand and a gate that is switched off
deliberately must not look the same from a diff, and there is no longer a
deliberate one.

That leaves a third state, and a row in it: `disabled_manually`. It means the
workflow file exists, is wired to `pull_request`, and never runs. **It is not
`enabled`**, because a check that cannot appear is indistinguishable from a pass
— the exact confusion this document exists to prevent — and it is not `dark`
either, because nobody argued for it in a diff.

| row | measured | how |
|---|---|---|
| `barebones-install.yml` | `disabled_manually` on 2026-10-06 | `gh api repos/matthewhand/open-swarm-private/actions/workflows --jq '.workflows[] \| [.path,.state]\|@tsv'` |

This replaces an earlier paragraph here that reported the same discrepancy and
left the row reading `enabled`. Reporting it was not the same as fixing it: the
table is described below as *the only in-tree record* of workflow state, and a
row that says `enabled` for a workflow that cannot fire is a false record, not a
recorded disagreement. The remaining twenty-eight measured `active` on the same
date and are unchanged.

The limit is stated rather than hidden: **repository settings and this table are
separate stores, and nothing in the tree can read the first.** So the table can
now say a hand-disable out loud, but it cannot notice one. `HAND_DISABLED` in
`tests/unit/test_issue238_ci_honesty.py` requires each such row to carry the date
and command that measured it, which makes a hand-disable impossible to add
silently — and it is still a snapshot, so re-measure before trusting it.

Whether `barebones-install.yml` should be re-enabled is a decision, not a doc
edit: it is the gate for the barebones-install bug class (undeclared extras
breaking clean containers — `pytz`, `gunicorn`), so leaving it dark leaves that
class ungated, and it is one of the three pull-request gates that cost review
minutes. Both were decided by whoever last ran `gh workflow disable`.

### What each workflow is meant to be doing

This table is the only in-tree record of that, because `gh workflow disable`
writes to repository settings and leaves no trace in a diff.
`tests/unit/test_issue238_ci_honesty.py` parses it, so a workflow added without
a decision fails the suite, and a workflow switched off has to be argued for on
both sides of the same change.

| File | Triggers | State |
| --- | --- | --- |
| `barebones-install.yml` | PR + push + manual | disabled_manually |
| `docker-io-fly-deploy.yml` | push (main) + manual | enabled |
| `goal-doctor.yml` | PR + manual, path-filtered | enabled |
| `issue136-kind-chat-e2e.yml` | PR + push, path-filtered | enabled |
| `issue163-section-talk.yml` | manual | enabled |
| `issue219-cos-topology.yml` | manual | enabled |
| `mirror-drift.yml` | weekly cron + manual | enabled |
| `on-main.yml` | push (main) + manual | enabled |
| `publish.yml` | release + manual | enabled |
| `python-pytest.yml` | PR + push | enabled |
| `req136-announce.yml` | manual | enabled |
| `req137-support-onboard.yml` | manual | enabled |
| `req138-session-hop.yml` | manual | enabled |
| `req153-mailbox.yml` | manual | enabled |
| `req154-lifecycle.yml` | manual | enabled |
| `req157-cli-agents.yml` | manual | enabled |
| `req158-nl-blueprints.yml` | manual | enabled |
| `req162-mailbox-acl.yml` | manual | enabled |
| `req166-workspace-binding.yml` | manual | enabled |
| `req171a2-persist-on-final.yml` | manual | enabled |
| `req171a3-serialise-turns.yml` | manual | enabled |
| `req171a4-hydrate-honest.yml` | manual | enabled |
| `req171a5-thread-load.yml` | manual | enabled |
| `req171b-add-agent-rail.yml` | manual | enabled |
| `req171c5-one-herdr-client.yml` | manual | enabled |
| `req209-rail-sections.yml` | manual | enabled |
| `req213-compacted-card-menu.yml` | manual | enabled |
| `req79-survival.yml` | PR + push, path-filtered | enabled |
| `req80-routines.yml` | manual | enabled |
| `sdk-docs.yml` | PR + push + manual, path-filtered | enabled |
| `tsc-ratchet.yml` | PR + push, `webui/frontend/**` only | enabled |
| `visual-regression.yml` | manual | enabled |

`enabled` means the workflow fires and reports whatever happened, including a
refusal. `dark` means it never fires *and somebody argued for it in a diff*, so
it carries a reason in `DELIBERATELY_DARK`. `disabled_manually` means it never
fires *because it was switched off by hand*, so it carries a dated measurement in
`HAND_DISABLED` instead — a different claim with different evidence, which is why
it is a separate column value and not a synonym for `dark`. The gap between
`enabled` and the two dark states is the entire reason the previous "disable
everything" move was wrong: an absent check reads exactly like a pass.

### The two that were left dark, and what re-enabling them measured

#2010 left `python-pytest.yml` and `tsc-ratchet.yml` `disabled_manually`, each
with one written condition. #2189 re-enabled both on 2026-10-04, and each
condition was measured first, in a retained checkout, never in the tree a
review front serves.

**Current local layout checkpoint**

    $ cd webui/frontend && npm run measure:ci
    measure:ci: FAIL — 2/36 measured-layout gate(s) measured and failed: chrome-breakpoints, mobile-chrome-1917
    VERDICT[measure-ci]=1

Measured 2026-11-18 on the production build from `cb42bd4788b3`, with the
speech measurement registered locally. All 36 gates reported a verdict.
The speech gate passed all four offline browser cases. The full log's
SHA-256 is `095e1c01474212c54614416dced7a4756704dcdb43732149c50f06a16343b1fb`.

**Earlier local layout checkpoint**

All 35 registered gates measured green.
Measured 2026-10-08 against `72dfa3449b19` plus the final queue integration
changes to the chat-chrome harness and case list. The production stylesheet was
the passing build from that source revision. The full log's SHA-256 is
`142d6aecf11b58af2fb5d7cf79caa5c795b16a6c7a2ae31e55cbe151b65aa9b8`.
The earlier run at the same base measured 34 passes and one chat-chrome failure:
its assertion still hid the unset folder button after that behavior was fixed.
The replacement measures its clickability and retains collapsed bound-folder
coverage, with five pill cases and the two unchanged code-action cases. Hiding
the unset button in the compiled stylesheet produced 18 measured failures.
This is a local browser checkpoint; it does not imply an Actions run or a full
Python-suite pass.

**Historical layout checkpoint — superseded.**

The following records the older build and its model-catalog failure.

    $ cd webui/frontend && npm run build
    bundle-budget: PASS
    VERDICT[build]=0
    $ npm run measure:ci
`measure:ci: FAIL — 1/33 measured-layout gate(s) measured and failed: model-catalog-1819`
    VERDICT[measure-ci]=1

Measured 2026-10-06 at 05:40:40Z on `1526122e7` (this branch after merging
`origin/main`), own checkout, temp and cache on tmpfs, behind
`/dev/shm/os-delivery-20261003/verification.lock`. 32 of the 33 named gates
report PASS, 1 fails, and none reported nothing.

**The FAIL is not this branch's and it arrived with the merge.** The same command at
`218cd8594`, before `origin/main` was merged, reported **32/32 green**, and
`model-catalog-1819` was among those 32. It is red now because something in main's
18 merged commits changed the model catalog's contrast and type scale. What it
measured, at every width and both themes:

```
group name "openai"/"anthropic"/"vllm"/"Profiles" renders at 10.88px, below 12px
group name contrast 3.85:1 (dark) and 2.83:1 (light 1.5x), below the 4.5:1 floor
trait badge "Capabilities unknown" contrast 4.17:1, below 4.5:1
"the row that declares no traits rendered 1 badge(s)"
```

Decider: the owner of the change inside those 18 commits — the model-catalog lane,
with #1819's own gate as the thing that caught it. This branch records the red
rather than the green it measured two commits ago, because a recorded PASS that the
tree no longer produces is the defect
`test_the_recorded_measure_ci_verdict_describes_the_registered_gates` exists to keep
from happening.

**`chat-chrome` is green because its criterion was RESTATED, not because the blur
came back.** That is the honest reading and it belongs in this document rather than
underneath a bare PASS. `9e445712b` (the lead's squash of `d2f63828e`) replaced the
blur-only assertion with `iconBoxSelfSufficiency(idle.toolsFill, idle.toolsBackdrop)`:
the icon box now has to be self-sufficient, meaning an opaque fill **or** a blur,
instead of demanding a blur specifically. Today's run measures
`toolsFill.background: "rgb(22, 22, 22)"` — opaque — with `toolsBackdrop: "none"`,
which is the same `none` the previous FAIL line recorded. The same commit records
that the replacement was falsified 10/10 against transparency regressions, so the
criterion is not vacuous; it asks a different question from the one below, and this
document should not imply the original question was answered.

**The denominator moved twice on this branch and the line above was stale because of
it, not only because the gates changed.** `scripts/measureGates.mjs` is read by
importing the module through Node, the same way the runner reads it:

| revision | `GATES` | what moved it |
| --- | --- | --- |
| `912a78c81` | 30 | — |
| `39590a917` | 31 | `6617169a2` registered `remote-option-labels-1752` |
| `218cd8594` | 32 | `e6efb46c3` registered `remote-rail-row-1752` (#1752's rail row) |
| `origin/main` at `0b071e1f1` | 31 | main registered a gate of its own |
| `1526122e7` (merged) | **33** | main's 31 plus this branch's two |

**`origin/main` also fails this document's own consistency check, measured from its
own blobs**: main declares 31 gates while its copy of this file records
`measure:ci: FAIL — 1/30 …`. That is the same denominator mismatch, on main. This
branch re-records its own line from a real run; it does not re-record main's claim on
main's behalf. Decider: the #2189/#2206 owner via the lead.

The previous live line said `/30` while the registry had held 31 for a commit, which
is exactly the failure `test_the_recorded_measure_ci_verdict_describes_the_registered_gates`
exists to catch, and it failed on this branch for that reason. The number in the line
above is now the runner's own output, not a hand-edit.

**#2189's second success condition is now met by this measurement** — `npm run build
&& npm run measure:ci` passes — subject to the one caveat above, which is that one
gate's criterion changed rather than its subject being fixed. Whether a restated
criterion satisfies the condition that referenced the old one is a lead decision, and
this document records the measurement rather than making it.

**This replaces a line that was wrong when it was written, not merely stale.**
The previous text here read `measure:ci: PASS — 28/28 measured-layout gates
green`, committed in `ee130a766` (#2200) at 2026-10-05T20:42:39Z. Two facts, both
checkable from the tree:

1. **The denominator never matched.** `scripts/measureGates.mjs` declares 30
   gates at `ee130a766` and 30 at `origin/main` — `git diff ee130a766
   origin/main -- webui/frontend/scripts/measureGates.mjs` is empty. It was never
   28.
2. **The blur was already gone.** `2b8f2c900` (#2121, 2026-10-03T08:13:08Z) gave
   `.os-chat-header__tools` a
   `backdrop-filter: blur(var(--os-navbar-glass-blur))` rule, and the gate's
   `toolsBackdrop` assertion landed in that same commit. `472539bb5` (#2201,
   2026-10-05T19:49:53Z) replaced that rule with an opaque
   `background: var(--color-base-100)` and no blur — **53 minutes before the
   commit that recorded the gates green.** `index.css:137` and `:4602-4607` still
   document the box as opaque, "no translucency left for a missing
   `backdrop-filter` to expose", which is the opposite of what the gate asks for.

For the record, at `9ea0a7f42` #2189's second success condition — *"`tsc-ratchet.yml`
is enabled once `npm run build && npm run measure:ci` passes"* — was **not met**, and
`tsc-ratchet.yml` was enabled anyway. That was a decision this document recorded
rather than made: the workflow genuinely fires and reports the refusal, which is the
honest state, and it is not the same fact as "its gate is green". The pytest
`tests/unit/test_ci_workflow_claims_are_current.py` fails if this section's
denominator stops matching the registry, if it names a gate the registry does not
declare, or if it carries no date — and it did fail, on this branch, for a stale
denominator, until the line above was re-measured.

Which half was wrong was a chrome decision, not a doc edit: restore the blur on the
icon cluster, or restate the gate's criterion and say why the opaque box is the
intended design. `9e445712b` took the second route, and this document now says so on
the verdict line rather than leaving a bare PASS to imply the first. The build ran
first because `rail-chrome` measures the built stylesheet on purpose, and measuring
without building measures fiction.

**`Tests and static gates` — the two role-badge assertions match the markup.**
Re-verified 2026-10-06 on `9ea0a7f42`:

    $ .venv/bin/pytest -p no:cacheprovider -q --no-cov \
        tests/unit/test_req67_role_badge_chrome.py::test_spa_rows_do_not_apply_role_fill_classes \
        tests/unit/test_req175_role_pill_avatar_overlay.py::test_role_badge_is_handed_to_the_name_row_slot_not_inlined_on_row_two
    2 passed
    exit 0

Both assertions were re-pointed at the markup that is actually there rather than
deleted or relaxed. The agent row's own `className` template in
`sidebar/rowsRender.tsx` spells only `os-agent-row--active`, `--dragging` and
`--drop`, and no role class; the badge is handed to `RailRowSlot` as
`badge={roleBadgeNode}`, once, where the name row renders it. Each test's
docstring already records why the rendered assertions — not these source strings
— are what pins the behaviour, and those suites were not touched.

**What the re-enable actually produced.** Both workflows are `active`, and a run
of either reports `failure` before step 1 with `steps: 0` and this annotation:

    The job was not started because an Actions budget is preventing further use.

That is the refusal
[The refusal is measured](#the-refusal-is-measured-and-it-is-not-the-same-as-a-test-failure)
describes, so it is not read as a red suite, and it is not a reason to switch
anything off again — the rule this file states twice and #2010 restated. The
blocker #1940 named has not been cleared. The honest state is: enabled,
refusing, and saying so on every push, instead of absent and indistinguishable
from a pass.

The settings change itself leaves no trace in a diff, which is the reason the
table above and `DELIBERATELY_DARK` both exist. Both moved in the same change and
`test_issue238_ci_honesty.py` cross-checks them, so a workflow cannot be
re-enabled in settings while the tree still records it as dark. Neither workflow
file was edited and neither was deleted, and `python-pytest.yml` was not split.

One consequence is worth stating, because it reads like an omission.
`tsc-ratchet.yml` is path-filtered to `webui/frontend/**` and to itself, so a
change that touches only this file and the honesty test **cannot** produce a run
for it: the next run comes from the next change to those paths. A gate that fires
less often than you expect is a path filter, not a disable.

### What is still not enforced, stated plainly

Nothing here blocks a merge. Required status checks are a GitHub Pro feature and
this is a private repository, so both enforcement endpoints refuse to answer:

    gh api repos/:owner/:repo/branches/main/protection   # 403, Pro only
    gh api repos/:owner/:repo/rulesets                    # 403, Pro only

So the guarantee is **observational, not enforcing**: the merge decision is a
human reading `gh pr checks <n>` and noticing a missing line. That is the real
ceiling here and no amount of workflow YAML changes it. What the tree can do is
make the three states distinguishable and keep a fourth one — "everything is
off" — from being reachable by accident:

- a refused job reports `failure` with an annotation;
- a job skipped by `if:` reports `skipped`, and a workflow whose every job is
  skipped concludes `skipped`, not `success`;
- a cancelled run reports `cancelled`, and `concurrency.cancel-in-progress:
  true` is what makes the *newest* run the survivor rather than the queue;
- and `tests/unit/test_issue238_ci_honesty.py` fails if a workflow can reach the
  first state by having nothing but switches, if a quarantine stops naming the
  live job that covers it, if a check name stops identifying one job, or if a
  workflow silently acquires a queue.

### Re-enabling, and the order to use if a run comes back red

`gh workflow enable` takes one workflow at a time and has no `--all` flag:

    gh workflow enable <file-or-name>

Twenty-nine are enabled by this change. The order that costs the least if
something is wrong: the twenty-five `workflow_dispatch`-only workflows and the
weekly cron cost no review minutes and restore the manual retry path for every
niche suite; then the three quarantine-only workflows, whose single jobs are
`if: false` and therefore cost nothing while reporting `skipped`; then
`barebones-install.yml`, the one pull-request gate whose whole tree is green
today. Then confirm:

    gh pr checks <n>          # every expected line present, none "no checks reported"
    gh api repos/:owner/:repo/commits/<sha>/check-runs --jq '.total_count'

If a run comes back red, work down this list rather than disabling anything:

1. **Refused before step 1** (`steps: []`, ~2s). The spending limit, not the
   code. Nothing to fix here; the check is telling you the truth, which is the
   entire reason re-enabling was better than the alternative.
2. **`Dependency install smoke` red.** Two `uv pip install` profiles and a walk
   of every `swarm` module. Reproduce with `make ci-gates-quick`, which runs the
   same sequence locally.
3. **A niche `workflow_dispatch` workflow red.** It costs nothing on a pull
   request and was never on the critical path; fix it in its own change, or
   re-run it by hand from the Actions tab.
4. **`Tests and static gates` red** after the two role-badge assertions are
   settled. Reproduce exactly as the job runs it: `uv sync --all-extras`, then
   `uv run pytest` with no path filter, on the interpreter the matrix leg names.
5. **`Type check and bundle budget` red** after the measured-layout gates are
   green. Reproduce with `npm run build && npm run measure:ci` — the build
   first, or the measurement is reading a bundle that is not there.

The rule underneath all five: **do not respond to a red by turning a workflow
off.** Turn one off only when the red is a cost decision you have written down
and measured — and record it in the table above and in `DELIBERATELY_DARK`, so
the next reader finds the reason instead of an unexplained gap.

## Deployment — never delete these

| Workflow | What it does |
| --- | --- |
| `Deploy sync and restart on main` | On merge to main, runs the `sync-main` agent on the self-hosted runner: pulls, resolves conflicts, restarts the compose stack. This is how the deployment host updates. |
| `Docker image and Fly deploy` | Builds the image, pushes to Docker Hub, deploys to Fly. |
| `Publish to PyPI` | Inert in `open-swarm-private` (gated on mirror repo `matthewhand/open-swarm`). Builds, `twine check`s, and publishes only via explicit operator action from the public mirror. |

## Quarantined jobs

Three workflows have their only job switched off with `if: false`:

- `Kind chat API tests` (`issue136-kind-chat-e2e.yml`)
- `Self-update survival tests` (`req79-survival.yml`)
- `SDK reference docs` (`sdk-docs.yml`)

The stated blocker was an Actions billing failure. That claim was inherited rather
than measured, and it does not hold in the form it was written: the same
repository runs several pull-request-triggered jobs, including three full pytest
suites, so the failure mode described cannot be a property of these three jobs. A
real account-level spend exhaustion cannot be checked from a workstation at all,
and that is the constraint that actually remains.

Re-enabling them would also buy nothing on the merits. Every test the first two
select is already collected and run by the live backend job, because
`testpaths = tests` — the selections were run and pass (39 passed; 24 passed with
89 deselected). Turning them on would spend pull-request minutes re-verifying
what already gates the pull request. The one step genuinely not covered
elsewhere, a self-update proof script, has since moved into the live job and
runs on every pull request now.

**The SDK reference check is the one that was worth losing coverage over.** That
job was quarantined for the same stated reason, and the loss mattered: the
idempotency gate — regenerate the reference, assert the committed pages are
unchanged — is what keeps generated documentation from drifting, and a green
badge on a disabled job means nothing was verified. The check and the docs build
now run on pull requests inside `python-pytest.yml`, fail-closed this time.

Restoring it exposed that it was not fail-closed even when it ran: `git diff`
compares tracked files only, so a relocated generator output path and a deleted
reference page both passed. There is now a precondition step, ordered before
generation, that cross-checks the committed pages against the generator's own
registry and output path. See the `sdk-reference` job.

The quarantine is deliberate, documented in-file, and asserted by
`tests/unit/test_issue238_ci_honesty.py`. Do not simply delete a quarantined
job; fix the reason and re-enable it.

### The reason is now data, and the data is checked

Each quarantined job carries the justification twice: as prose, for the next
reader, and as an `env:` block on the job, for the test. The prose drifts
silently; the `env:` keys cannot, and the reason a gate is dark is the only
thing distinguishing a deliberate quarantine from a leftover.

    if: false
    env:
      QUARANTINE: "true"
      QUARANTINE_ISSUE: "250"
      QUARANTINE_REASON: "Redundant, not broken: ..."
      QUARANTINE_COVERED_BY: "python-pytest.yml:test:suite-wide"
      QUARANTINE_REENABLE_WHEN: "Actions minutes start a run again. ..."

`QUARANTINE_COVERED_BY` is the part that carries the weight, because every one of
these three rests on "the live suite already runs this" — a claim about a
*different* workflow, which can be renamed, switched off, or deleted. The test
resolves each entry and fails if the named job is gone, if it is itself
quarantined, if it carries any `if:` at all, or if a `suite-wide` claim names a
job that no longer runs pytest over the whole tree. So the justification is
checked against the tree instead of trusted, and when the covering job goes
away the quarantine goes red rather than quietly becoming the only copy.

`env:` is used rather than a made-up job key because it is part of the workflow
schema: a key Actions does not recognise can fail validation on the whole file,
which would turn a documentation change into an outage.


## The trap: several workflows are fixtures for the main gate

A number of the remaining `own-diff` workflows look like dead weight, and the
main test suite disagrees. Tests such as
`tests/unit/test_req171a3_serialise_turns.py` and
`tests/unit/test_issue219_cos_topology.py` open the workflow file, parse it as
YAML, and assert on its triggers, job ids, and commands. **Deleting one of
those files fails the pull request**, because the full pytest run executes those
tests.

Before deleting any workflow here, check whether a test reads it:

    grep -rn "workflow-name.yml" tests/

The reverse trap is worse, and it is the one that bit the bundle budget: a
workflow that **no** test names is a workflow that can be deleted, or silently
gutted, without anything going red. `tsc-ratchet.yml` and `mirror-drift.yml`
were both in that state. If you add a gate, add the test that reads it in the
same change; a gate added alone is a badge, not a gate.

    grep -rLn "workflow-name.yml" tests/ --include='*.py'   # nothing reads it

Note that a mention inside an existing test is not necessarily coverage. In
`test_ci_budget.py`, `PR_OK` lists `tsc-ratchet.yml` so that
`test_own_diff_workflows_are_dispatch_only` *skips* it — an allowlist entry is
an exemption, not an assertion.

Two tests also enumerate the whole directory and will reject a **new**
workflow that runs on `pull_request` or `push` unless it is allowlisted with a
cost argument: `tests/unit/test_ci_budget.py` and
`tests/core/test_bundle_budget_1443.py`. That budget is deliberate — it is why
almost everything here is `workflow_dispatch`-only.
