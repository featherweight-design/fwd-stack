# fwd-stack

The shared stack for Featherweight projects (the apps and whatever comes next): the
configs every project extends, the CI gate every project calls, and the version baseline every
project is held to.

The design and the reasoning behind it are in the
[audit and design doc](https://claude.ai/artifact/Tah89KVLvYZKj7cATrYzwZ).

## What is here

| Path                                 | What it is                                                                                                                  |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `packages/tsconfig`                  | `base`, `strictest`, `nextjs` and `node` TypeScript configs                                                                 |
| `packages/eslint-config`             | `base`, `node` and `next` ESLint flat configs                                                                               |
| `packages/prettier-config`           | The shared Prettier config                                                                                                  |
| `packages/commitlint-config`         | Conventional commits with the shared type list                                                                              |
| `.github/workflows/node-ci.yml`      | Reusable CI gate: install, then typecheck, lint, test and build; opt-in selected tests with a nightly full run              |
| `.github/workflows/baseline.yml`     | Reusable check of a project's versions against `baseline.json`; warns by default                                            |
| `.github/workflows/sentry-check.yml` | Reusable daily check of a project's Sentry errors; keeps one issue in the project's repo                                    |
| `baseline.json`                      | The majors every project is held to (Node, pnpm, Next, React, Zod, Vitest, Sentry, Drizzle …), plus a Node security minimum |
| `plugins/fwd`                        | Claude Code plugin: the shared agent skills and their guard hooks                                                           |
| `tests/`                             | Proves each config loads and enforces what it claims                                                                        |

Planned, in order: the `stack` generator with opt-in capabilities, and a cross-project cost check.

## New project checklist

In order. Starter files are in [`templates/`](templates/README.md).

1. **Clone the kit first**: `git clone https://github.com/featherweight-design/fwd-stack ~/Projects/fwd-stack`. The machine scripts and templates run from the clone.
2. **Install the plugin and guards** with `machine/switch.sh` ([Setting up a machine](#setting-up-a-machine)). Once per machine.
3. **Point the user-level `~/.claude/CLAUDE.md` at `pr-review`.** Append [`templates/CLAUDE.user.md`](templates/CLAUDE.user.md); never overwrite an existing file. The policy is the [`pr-review`](plugins/fwd/skills/pr-review/SKILL.md) skill.
4. **Set up the repo.**
   - Add `.nvmrc` and `packageManager` at the [baseline](#the-baseline-check) versions, and the shared configs and CI from [Using it in a project](#using-it-in-a-project).
   - Add `vercel.json` (at least the region and, for new projects, preview deployments off).
   - Open the first PR; every change after it is a PR ([`pr-review`](plugins/fwd/skills/pr-review/SKILL.md)).
   - Add `CLAUDE.md` or `AGENTS.md` carrying the subagent grant: append [`templates/agent-docs.md`](templates/agent-docs.md) ([`run-project`](plugins/fwd/skills/run-project/SKILL.md) section 4).
   - Copy the starters: `templates/fwd.json` to `.claude/fwd.json`, `templates/fwd/*.md` to `.claude/fwd/`, `templates/boards/` to `boards/`. Fill in the placeholders ([`orchestrator`](plugins/fwd/skills/orchestrator/SKILL.md), [`run-project`](plugins/fwd/skills/run-project/SKILL.md), [`feature-acceptance`](plugins/fwd/skills/feature-acceptance/SKILL.md)).
   - To put the project on the roadmap, follow "Adding a project" in [`orchestrator`](plugins/fwd/skills/orchestrator/SKILL.md) section 4; it names the `roadmap.projects` line and the seed rows.
   - Create the label the watchdog treats as waiting on purpose: `gh label create hold --description "Waiting on purpose; not stalled"`.
   - Repo settings: squash merge only, delete head branches on merge, branch protection on `main` requiring the CI gate and a pull request, no auto-merge.
5. **Infra**: hosting, database and monitoring defaults in [`infra-setup`](plugins/fwd/skills/infra-setup/SKILL.md).
6. **Secret store**: names only in the repo; values in the host's environment settings, set by hand.
7. **Monitoring**: the app's spec at `.claude/fwd/monitoring.json` ([`infra-setup`](plugins/fwd/skills/infra-setup/SKILL.md)), and the [daily Sentry check](#the-daily-sentry-check).
8. **Analytics**: the event registry and caps in [`analytics`](plugins/fwd/skills/analytics/SKILL.md).
9. **Optional rule files** when the project needs them: `templates/optional/` holds starters for [`copy-review`](plugins/fwd/skills/copy-review/SKILL.md), [`readiness-review`](plugins/fwd/skills/readiness-review/SKILL.md), [`design-review`](plugins/fwd/skills/design-review/SKILL.md) and [`caching`](plugins/fwd/skills/caching/SKILL.md).

## Using it in a project

The packages are not on npm yet. Until they are, install them from this repo by path:

```sh
pnpm add -D "@fwd-stack/eslint-config@github:featherweight-design/fwd-stack#path:/packages/eslint-config"
```

TypeScript:

```json
{ "extends": "@fwd-stack/tsconfig/nextjs" }
```

ESLint (a project's own rules go after the shared ones):

```js
import next from '@fwd-stack/eslint-config/next';

export default [...next, { rules: {/* project guards */} }];
```

Prettier, in `package.json`: `"prettier": "@fwd-stack/prettier-config"`.

CI, in the project's `.github/workflows/ci.yml`:

```yaml
jobs:
  gate:
    uses: featherweight-design/fwd-stack/.github/workflows/node-ci.yml@main
    with:
      scripts: typecheck lint test build
```

### The baseline check

A second reusable workflow compares the project against `baseline.json`. Add it beside `gate`:

```yaml
jobs:
  baseline:
    uses: featherweight-design/fwd-stack/.github/workflows/baseline.yml@main
    with:
      mode: warn
```

It reads every tracked `package.json` (fixtures skipped) and checks:

- the declared major of each package `baseline.json` lists, or major.minor for a `0.x` pin such as
  `drizzle-orm`. A package the project does not use is skipped;
- the Node pin (`.nvmrc` or `.node-version`): the baseline major, and at least `nodeMinimum`;
- `packageManager` in the root `package.json`: pnpm at the baseline major.

Each mismatch is one annotation on the run. `mode: warn` (the default) passes; `mode: fail` fails
the job. `kit-ref` (default `main`) picks the fwd-stack ref the baseline and the check are read
from. A documented exception goes in `package.json`:

```json
{ "fwdBaseline": { "ignore": ["zod"] } }
```

In the root `package.json` the list covers every `package.json` in the repo; in a nested one, only
that file. `"node"` or `"pnpm"` in the root list skips that check.

### Selected tests on pull requests, the full suite nightly

This is optional, and off by default. A project whose suite is slow can run only the tests a change
needs on pull requests and pushes, and the whole suite on a schedule. Name a package.json script
that runs the selected tests:

```yaml
on:
  pull_request:
  push:
    branches: [main]
  # The full suite on main, nightly: the net under anything the selection missed.
  schedule:
    - cron: '17 9 * * *'
  workflow_dispatch:

jobs:
  gate:
    uses: featherweight-design/fwd-stack/.github/workflows/node-ci.yml@main
    with:
      scripts: typecheck lint test build
      selected-test-script: test:selected
```

With `selected-test-script` set, the step that would run `test` works like this:

- **Pull request.** Runs `test:selected` with `CI_BASE_REF` set to `origin/<base branch>`.
- **Push.** Runs `test:selected` with `CI_BASE_REF` set to the commit before the push. A new branch,
  or a forced push whose old head is gone, has no base to compare against, so it runs `test` in full.
- **Anything else** (the `schedule`, a `workflow_dispatch`). Runs `test` in full.

The checkout is then made with full history, so the base commit is there to compare against. The
selected script must exist: it runs without `--if-present`, so a misspelt name fails the job instead
of passing without running a test. With the input empty, the workflow runs exactly as it always has.

How a project selects is its own business. The script reads `CI_BASE_REF`. The simplest form is
Vitest's own. A change that touches no test, such as a README edit, selects none, and Vitest exits 1
on an empty run unless it is told not to:

```json
{
  "scripts": {
    "test:selected": "vitest run --changed \"$CI_BASE_REF\" --passWithNoTests"
  }
}
```

An import graph cannot see a test that reads files instead of importing them, such as a guard that
scans the source tree. A project with tests like that should add them to every selection, or have
its selector run the full suite when a shared config changes. The nightly run catches what the
selection missed, but only the next day.

#### When the nightly run goes red

A red nightly run has no pull request to block, so nobody sees it unless something reports it.
GitHub emails whoever last edited the schedule, and an orchestrator session never reads that email.
Two ways to put it where the orchestrator looks:

- **Check it on every status pass.** This prints the last scheduled run's result:

  ```sh
  gh run list --workflow ci.yml --event schedule --limit 1 \
    --json conclusion,url,createdAt
  ```

  A `failure` there is reported like any other red CI, and a lane is briefed to fix it before
  anything else merges.

- **Open an issue from the run.** Add this job beside `gate` in the caller. It opens one issue,
  labelled so the backlog shows it, and adds a comment for each later red night while it stays open:

  ```yaml
  nightly-red:
    needs: gate
    if: ${{ failure() && github.event_name == 'schedule' }}
    runs-on: ubuntu-latest
    permissions:
      issues: write
    steps:
      - env:
          GH_TOKEN: ${{ github.token }}
          GH_REPO: ${{ github.repository }}
          RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
        run: |
          open=$(gh issue list --label ci:nightly-red --state open \
            --json number --jq '.[0].number // empty')
          if [ -n "$open" ]; then
            gh issue comment "$open" --body "Failed again: $RUN_URL"
          else
            gh label create ci:nightly-red --color B60205 --force
            gh issue create --label ci:nightly-red \
              --title "Nightly full suite failed on $(date -u +%F)" \
              --body "The scheduled full test run failed: $RUN_URL"
          fi
  ```

  The orchestrator then finds it with `gh issue list --label ci:nightly-red`. Close the issue in the
  PR that fixes the failure.

### The daily Sentry check

A reusable workflow reads the errors a project's Sentry projects saw in the last 24 hours. Copy
[`templates/sentry-check.yml`](templates/sentry-check.yml) to `.github/workflows/sentry-check.yml`
and fill in the org and project slugs and your GitHub login. It runs daily at 13:23 UTC, or on demand from the Actions tab.

It covers unresolved errors in the `production` environment (the `environment` input changes that)
and keeps one issue in the project's repo, labelled `sentry:daily`:

- opened on the first day with errors, assigned to the `assignee` input, and rewritten every day after;
- commented on, which is what notifies the assignee and anyone watching the repo, only when an error was not on the last list;
- closed after a day with no errors.

The issue lists each error's Sentry id, class, state, count and link. It never holds a title or a
message, because those can carry queries, URLs or user data and the repo may be public. If Sentry
cannot be read, a slug is wrong, or a project has never had an event in that environment, the run
fails and the issue is left as it was. Call it once per repo, with every project in one `projects`
list: a second call would overwrite the first one's issue.

The orchestrator finds it with `gh issue list --label sentry:daily`.

**The token (owner).** In Sentry, create an internal integration with **Project: Read** and **Issue &
Event: Read** and nothing else. Set its token as the `SENTRY_READ_TOKEN` Actions secret on the repo,
or once on the organization (on GitHub's free plan an organization secret does not reach private
repos). Do not reuse `SENTRY_AUTH_TOKEN`, which can write releases.

Cost: under a minute of Actions time a day per project. GitHub turns off schedules in a public repo
after 60 days without activity; turn it back on from the Actions tab.

## The Claude Code plugin

This repo is also a Claude Code plugin marketplace. The `fwd` plugin carries the skills and hooks
every project's agents share, so each repo runs the same review gate instead of its own copy.

```sh
/plugin install fwd --marketplace featherweight-design/fwd-stack
```

That one-step form needs Claude Code 2.1.275 or later. On an earlier version, add the
marketplace first:

```sh
/plugin marketplace add featherweight-design/fwd-stack
/plugin install fwd@fwd-stack
```

| Skill                | What it does                                                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `pr-review`          | The review rule (Claude review, risk checklist) and merge bar: the skill, its gate (`pr-gate.mjs`), watcher and hook                    |
| `feature-acceptance` | Proves a UI feature landed on every route and viewport: contact sheet, `check-shared` and `check-tokens` tools                          |
| `design-review`      | Compares an implementation against its design handoff, property by property                                                             |
| `design-status`      | A fixed-shape readout of the design pipeline's state                                                                                    |
| `readiness-review`   | Audits a design handoff on seven dimensions and writes its READINESS verdict before any UI work                                         |
| `css-layout-triage`  | Measurement-first triage for layout bugs that resist fixing                                                                             |
| `caching`            | The standard caching approach: public or personal, versioned keys, invalidation, headers, measuring                                     |
| `auth-flows`         | Custom Clerk auth rules and snippets: error mapping, resend countdown, one-time-code input, password strength                           |
| `complete-and-ship`  | Finishes a plan's remaining tasks unattended, then opens and reviews the PR                                                             |
| `epic-run`           | Runs a multi-PR feature epic end to end with per-PR and whole-vertical gates                                                            |
| `feature-run-report` | Emails the run report (progress, ready to test, waiting on you) at the end of a run, or when it blocks                                  |
| `progress-chart`     | Status as a chart: one bar per named feature line from merged PRs, detail per group on request                                          |
| `waiting-on-me`      | The user's open roadmap items, ranked by how much each unblocks; read-only                                                              |
| `usage-report`       | Splits recorded Claude Code usage (weighted tokens) by project, model and session                                                       |
| `copy-review`        | Writing and reviewing customer-facing copy against the project's voice and locked vocabulary, and where copy lives and how it is edited |
| `infra-setup`        | Hosting, database and monitoring defaults, dashboards by API, staging footprint, names-only secrets list                                |
| `analytics`          | Closed event registry, per-session caps, privacy defaults, dashboards as code, free-tier budget                                         |
| `backlog-audit`      | Audits, triages and prioritises the GitHub Issues backlog, and governs intake                                                           |
| `ui-audit`           | Runs the project's UI sweep, triages captures for layout breakage, files on approval                                                    |
| `ui-probe`           | Probes: press the real screen at both widths, measure it, and prove the check fails with the fix reverted                               |
| `test-checklist`     | Drafts a hand-test checklist for the owner to review, gates it with scripts, renders the page, reads results back                       |
| `prose-pass`         | Rewrites long-form in-app prose in the project's voice, with a fact check (own apps only)                                               |
| `run-project`        | The standard operating model: one orchestrator, a capped set of lanes for PR work, subagents for bounded reads                          |
| `orchestrator`       | Coordinates lane sessions: assigns work, watches stalls and context, rotates lanes, reports status                                      |
| `stow`               | Writes a short, overwrite-in-place checkpoint at a PR boundary or before rotating; never committed                                      |
| `lane`               | Works under an orchestrator: stays inside its brief, waits so the wait notifies, writes its handoff                                     |

Each skill first reads `.claude/fwd/<skill>.md` in the project, if present: the project's own
tools and rules for that skill, which win where they conflict. Settings the skills read (for
example `uiSweep`, `ownApp`) live in `.claude/fwd.json`; [`templates/fwd.json`](templates/fwd.json)
has every per-project key with its default.

#### `.claude/fwd.json` keys

The machine-wide `~/.claude/fwd.json` is read too. Objects merge key by key and the project wins,
except `neon.protected`, a union a project cannot narrow.

Per-project keys (`.claude/fwd.json`):

| Key                                      | Default                | Read by                      | Meaning                                                                                                               |
| ---------------------------------------- | ---------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `ownApp`                                 | `false`                | prose-pass                   | `true` marks one of the owner's own apps; prose-pass stops without it                                                 |
| `uiSweep`                                | none                   | ui-audit, epic-run           | Command that prints a `SweepResult` JSON; ui-audit appends `--tags=`                                                  |
| `orchestrator.maxLanes`                  | `3`                    | run-project                  | Lane cap                                                                                                              |
| `orchestrator.maxOpusLanes`              | `1`                    | run-project                  | Opus lane cap                                                                                                         |
| `orchestrator.priorities`                | `boards/priorities.md` | run-project                  | The ranked work list                                                                                                  |
| `orchestrator.rotateAt`                  | off                    | run-project, session-budget  | Optional hard context ceiling                                                                                         |
| `featureAcceptance.*`                    | none                   | feature-acceptance, ui-probe | Tool settings; the field table is in the [`feature-acceptance` skill](plugins/fwd/skills/feature-acceptance/SKILL.md) |
| `neon.protected`, `neon.readOnlyCompute` | `{}`                   | Neon guard hook              | Read-only branches, and the replica `run_sql` must use on each                                                        |

Machine-wide keys (`~/.claude/fwd.json`; a project file may set them too, except `roadmap`):

| Key                           | Default  | Read by                      | Meaning                                             |
| ----------------------------- | -------- | ---------------------------- | --------------------------------------------------- |
| `roadmap.url`                 | none     | waiting-on-me                | The roadmap artifact's link; never in a repository  |
| `roadmap.owner`               | none     | waiting-on-me                | The user's handle in owner fields                   |
| `roadmap.projects`            | none     | waiting-on-me                | Repo folder name to project id                      |
| `sessionBudget.warnTokens`    | `150000` | session-budget hook          | Context size of the first warning                   |
| `sessionBudget.compactWindow` | `300000` | session-budget, lane-context | Match the machine's `autoCompactWindow`             |
| `neon.protected`              | `{}`     | Neon guard hook              | Branches or endpoints that are read-only everywhere |

#### The Neon guard

The hook denies anything but reads on a protected Neon branch or endpoint.

- **Protection is by id.** A branch is protected only if its id (or name, or an endpoint or compute
  id) is listed under `neon.protected`, so list every app's production and staging branch ids. A
  project's own list unions with the machine's list. A call that names no branch runs on the
  project's default branch and counts as protected.
- **One read statement, or a replica.** `run_sql` on a protected branch is one read statement
  (no quoting, comments, writes or non-allowlisted functions). To get database-level read-only,
  map the branch to a read-only compute: `"neon": { "readOnlyCompute": { "br-prod-fake": "ep-ro-fake" } }`.
  The replica rule is per branch: a mapped branch needs `compute_id` set to its replica, while a
  protected branch with no replica allows the one-read-statement checks only (add a replica for
  stronger isolation). While any replica is mapped, a `run_sql` that names no branch is denied (the
  default branch's mapping is unknown), and a branch with no replica may not be paired with a
  protected or replica compute id, or named by anything other than its `br-` id.
- **Secret-bearing tools are denied.** Tools whose response can carry a password, token or
  connection string (`get_connection_string`, `create_credential`, `reset_postgres_role_password`,
  `create_branch` and similar) are denied on a protected target even though they look like reads,
  because the response would be written into the transcript.

Making scratch branches: `create_branch` with a protected parent is denied, for the reason above,
and with no parent it targets the default branch, so it is denied too. Create scratch branches in
the Neon console, or from an unprotected parent, then work on them by `branch_id`. An
unprotected-parent `create_branch` response may still print a connection string into the
transcript, so prefer the console, and never paste one.

State the skills keep, such as the pre-open pass ledger, lives in the plugin's data folder
(`~/.claude/plugins/data/fwd-fwd-stack/`), never in this repo.

### Setting up a machine

`machine/switch.sh` is the one-time install: it installs the plugin and makes the machine
consistent. It works on a fresh machine and on one that ran these skills from `~/.claude/skills`.
Updates after that do not need it (see [Updating](#updating)). Backups are kept in
`~/.claude/backups/fwd-switchover-<time>/`:

```sh
machine/switch.sh --dry-run   # print every step, change nothing
machine/switch.sh             # back up, install, verify; rolls back on any failed check
machine/rollback.sh [backup]  # undo the last run, or the run whose backup folder you name
```

It does five things:

1. Installs `fwd@fwd-stack`.
2. Retires user-scope copies of the plugin's skills and hooks.
3. Carries the pre-open ledger into the data folder.
4. Links `~/.claude/fwd` to the plugin, so commands and docs outside a hook have a stable path,
   such as `node ~/.claude/fwd/skills/pr-review/pr-gate.mjs <pr>` or
   `node ~/.claude/fwd/hooks/autonomous-guard.mjs arm …`.
5. Points `~/.claude/CLAUDE.md` at that path.

`machine/verify.sh` checks that the guards answer as they should: the Neon guard, the merge
gate, the autonomous-run guard, the secret-print guard (which denies Bash commands that would
print a secret, such as an environment dump or `cat .env`), the local-test guard (which denies
running a test suite or a production build locally; CI is the only test gate) and the
foreground-wait guard (which denies a long wait in the foreground, such as a `sleep` polling loop
or `gh pr checks --watch`, unless the call runs with `run_in_background`). Run the switch
when no session is mid-review or mid-merge, then restart sessions so they load the plugin's hooks.

### Updating

Claude Code fetches a new copy only when `plugins/fwd/.claude-plugin/plugin.json`'s `version`
changes, so a merged change to the plugin does nothing on a machine until that number is raised.
Raise it in the change itself, or in a follow-up PR.

**Automatic (recommended).** Turn on auto-update for the `fwd-stack` marketplace once per machine:
`/plugin` → **Marketplaces** → `fwd-stack` → **Enable auto-update**, or set it in
`~/.claude/settings.json`:

```json
"extraKnownMarketplaces": {
  "fwd-stack": {
    "source": { "source": "github", "repo": "featherweight-design/fwd-stack" },
    "autoUpdate": true
  }
}
```

Claude Code then fetches a new version in the background a few minutes into a session and shows
`Plugin updated: fwd · Run /reload-plugins to apply`. Run `/reload-plugins` in each open session,
or just start new ones.

**By hand.** `machine/update.sh` updates the marketplace and the plugin, then re-links. It is safe
while sessions run. Then `/reload-plugins` in each open session.

Either way `~/.claude/fwd` follows on its own: the plugin's `fwd-link` hook re-points it at the
installed version at the next session start or prompt. It only re-points a symlink into the fwd
plugin cache, and only to a newer version of the user-scope install; it leaves anything else alone.

## Working on the kit

```sh
pnpm install
pnpm format:check && pnpm typecheck && pnpm lint
```

That is the whole local gate before a push. Tests run in CI only (the `pr-review` skill, §3).

Raising a version: change `baseline.json` first, then each project. A config change that would
fail an existing project lands with that project's fix PR linked in the description.
