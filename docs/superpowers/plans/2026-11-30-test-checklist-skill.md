# Test checklist skill Implementation Plan

> For agentic workers: use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** Ship a `test-checklist` skill in the fwd plugin that drafts a hands-on test list for an app from its routes and copy files, renders it as a fixed Artifact page a tester works through on a phone or desktop, and reads the results back for the orchestrator.

**Architecture:** Three parts under `plugins/fwd/skills/test-checklist/`. A generator process (SKILL.md plus small scripts) drafts items from routes, copy files and a per-project config, then a validator gates the draft. A fixed page template (HTML, CSS, vanilla JS, no libraries) renders the item data inlined as JSON and keeps results in the Artifact `db`. A readback script turns `ArtifactData` output into a list of Issues by type. All page logic that can be pure lives in `logic.mjs`, which the page inlines and `node:test` exercises.

**Tech Stack:** Node ESM (`.mjs`), `node:test`, vanilla browser JS, the Artifact runtime capabilities `db` and `downloads` (contract 0.2.99).

**Spec:** this document. The owner approved the shape on 2026-11-30.

## Global Constraints

- The kit is public. No app names, private repo names, hostnames, real routes or copy from any app, other repos' PR numbers, artifact URLs, person names or dollar figures in code, tests, fixtures or docs. Say "the source app" for the app whose checklist inspired this and "the first adopting app" for the next. Fixtures use invented routes and copy.
- No legal documents. Copy in the kit follows cut-first and has no em dashes.
- pnpm only. Gate before each push: `pnpm format:check && pnpm typecheck && pnpm lint`. No local test runs; CI runs `pnpm test`.
- No stacked PRs. Each PR is mergeable alone, under about 20 files and 800 lines, and branches from `main` after the previous one merges. Boundaries are named below.
- Tests sit beside the code as `plugins/fwd/skills/test-checklist/<name>.test.mjs`, because `pnpm test` globs `plugins/*/skills/*/*.test.mjs` one level deep. Page assets live in `template/` and are covered by tests in the skill folder.
- Page contract: HTML with vanilla JS and no libraries; colour tokens on `:root` with `@media (prefers-color-scheme: dark)` guarded by `:root:not([data-theme="light"])` and again under `:root[data-theme="dark"]`; explicit `body` background; 16px side gutter; phone-first; `prefers-reduced-motion` honoured; every runtime capability call tolerates `null` from `claude.use(...)`.
- The page declares `capabilities: {db: {}, downloads: true}` and nothing else. Publishing is always the orchestrator's call, after the owner reviews the drafted list. No script here publishes anything.
- User config lives in `.claude/fwd.json` under `testChecklist`. A missing block stops the generator with a message naming the missing fields; it never guesses.
- Every PR that adds or changes plugin runtime files (skill files, scripts, templates under `plugins/fwd`) bumps `version` in `plugins/fwd/.claude-plugin/plugin.json` itself: patch +1 from the value on `main` when the PR branches. A kit change without a bump is never picked up by installed kits, because the machine update only copies on a version change. All six PRs below touch runtime files, so each carries the bump; the plan's own PR is doc-only and does not.

## Runtime interfaces the page uses

From the platform type definitions, contract 0.2.99. The page calls only these.

- `const db = await claude.use('db')`; `null` means no db this view. Refs: `db.doc(path)`, `db.collection(path)`. A document path has an even segment count, a collection an odd count. Segment characters: letters, digits and `_ - . ~ : @ +`, 200 bytes at most per segment.
- Document: `get()`, `set(data)` (full replace), `update(data)` (merge, nested objects merge, arrays replace; rejects `invalid_argument` when the doc does not exist), `delete()`, `onSnapshot(next, error)`. Snapshot: `exists`, `data()`, `metadata.fromCache`, `metadata.hasPendingWrites`.
- Query: `where(field, op, value)` (ops `==`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not-in`, `array-contains`), `orderBy`, `limit(n)`, `get()`, `onSnapshot`. `collection.doc(id)` and `collection.add(data)`.
- Rules: one write at a time per document, only on a real change, coalescing bursts; subscribe once per query, never in render; time-limit loading with a 10 second timer cleared by the first `fromCache: false` snapshot or an error; at most 64 subscriptions; a document is 256 KiB at most; 25,000 documents per artifact. Writes are last-writer-wins and there is no `if_version`: the concurrency answer is field-level `update` (see Design 6).
- Error codes: `invalid_argument`, `resource_exhausted`, `quota_exceeded`, `unavailable` (retry once after a short random delay), `revoked` (degrade, do not retry), `not_granted`, `capability_disabled`, `capability_removed`, `transform_error`.
- `const downloads = await claude.use('downloads')`; `null` hides the affordance. `await downloads.save({ filename, data })` resolves `{ status: 'saved' | 'delivered' }` or rejects with `{ code, message }` (`declined` is final, never auto-retry). `.md` and `.json` are in the extension allowlist. Call it from the click handler.
- Clipboard copy uses `navigator.clipboard.writeText` with a guarded fallback; it is not a capability.
- Default write level is Contributor (`interact`). The orchestrator shares the page with testers at that level or above.

## Design

Decisions recorded 2026-11-30 (owner approved the shape).

1. **Item shape.** `{ id, title, steps: string[], where: { [envLabel]: string }, see: string, tags: Tag[], requires: string[] }`. `where` is a route or URL path per environment label. `id` matches `^[a-z0-9][a-z0-9-]{0,39}$`, is stable across regenerations (the generator never renumbers an existing id), and is the database key part. The displayed number is computed from order, never stored.
2. **List shape.** `{ title, before: { title, items: string[] }, sections: Section[] }`. `Section = { id, title, note?, destructive?, defaultEnv, items: Item[] }`. Sections follow user-journey order; the destructive section is last and rendered red.
3. **Config (`testChecklist` in `.claude/fwd.json`).** `environments: [{ label, baseUrl }]`, `vocabulary: { accounts: string[], preconditions: string[] }` (the names an app uses for its test accounts and set-up states), `switches: string[]` (feature switch names), `hardware: string[]`, `destructive: string[]` (section ids or titles that mutate or delete data), `copyGlobs: string[]`, `routes: { command?: string, glob?: string }` (how to list the app's routes). Required: `environments`, `copyGlobs`, one of `routes.command` or `routes.glob`.
4. **Quoted labels are verified.** Item text marks every quoted UI label as `[[Label]]`. `labels.mjs` extracts each one and looks for it as an exact string (whitespace normalised, case kept) in the copy files named by `copyGlobs`. A label not found is `unverified`. The generator lists them for the orchestrator to resolve (fix the label, or confirm it comes from somewhere the globs do not cover and add that source). The page build refuses any list with an unverified label, so a published page shows none.
5. **Tags.** Fixed set: `new-account`, `second-account`, `tester-code`, `needs-data`, `phone`, `behind-switch`, `costs-money`, `time-dependent`, `destructive`. The config vocabulary adds names (which account, which switch) as free-text `tagNote` on the item; the tag set itself stays fixed so the page filter is stable. The page filters by device (`phone`) and by account (`new-account`, `second-account`) for partial passes.
6. **Results storage, decision: one `results` collection, doc id `<runId>:<itemId>`.** Alternative: one collection per run. Chosen because the page needs a single subscription (`where runId == current`) and one more for the orchestrator's cross-run Issue query, against the 64-subscription cap a per-run collection would eat on a long-lived artifact; ids with a colon are legal path segments; a whole-collection query by `result == 'issue'` gives readback its list across runs in one call. Cost: filters scan the collection, which stays small (items times runs, well under the 25,000 cap; the page warns at 20,000). **Concurrency:** one doc per item per run means two devices rarely touch the same doc. Every write is a field-level `update` of only the changed fields (the notes box never rewrites `result`, and the segmented control never rewrites `notes`). The first write to a doc is a `set` of the skeleton; if two devices race that first write, the loser's later `update` still lands on the same doc because the skeleton fields are idempotent. `if_version` does not exist in the page contract, so the plan does not use it.
7. **Result doc.** `{ runId, itemId, result: 'pass'|'issue'|'skip'|null, type: 'bug'|'copy'|'idea'|'question'|null, env, notes, fixed: { pr, at }|null, retestOf: string|null, updatedAt }`. `type` is set only when `result` is `issue`; clearing the result clears `type`. `env` is prefilled from the section's `defaultEnv` and selectable per result. `fixed.pr` must start with `https://`.
8. **Run doc `runs/<runId>`.** `{ deploy, env, tester, device, startedAt, finishedAt }`. `runId` is `r-<yyyymmdd>-<hhmm>-<4 random lowercase alphanumerics>`. `deploy` is a free-text deploy id the tester or orchestrator pastes (the page cannot read it). `finishedAt` is set by "Finish run".
9. **Retest.** A new run lists every item whose latest prior result is an Issue not marked fixed-and-retested, with the old type and notes shown. An Issue is marked fixed (PR link) on its original doc by the orchestrator through `ArtifactData update` or by a tester on the page. A retest result in the new run sets `retestOf` to the old run id. The old doc is never overwritten by a retest.
10. **Summary doc `summary/<runId>`.** Written by the page when the computed summary differs from the last one written: `{ runId, counts: { [sectionId]: { pass, issue, skip, todo } }, issues: [{ itemId, type, env }], updatedAt }`. Any open device may write it; the content is derived from results, so the last writer is correct. Readback reads this one doc per run.
11. **Exports carry item ids.** The Markdown export is grouped by result type (Bugs, Copy, Ideas, Questions), then a Skipped list, each line `item-id` plus title plus env plus notes, and a header with the run record.
12. **Phone ergonomics.** A "Next undone" button scrolls to and focuses the first undone, unblocked item in order; an "Issues only" toggle; a persistent queue indicator in the sticky header showing `Saved`, `Saving n` or `Offline, n waiting`, driven by `navigator.onLine`, an in-flight write counter and `metadata.hasPendingWrites`.
13. **Blocked state.** An item with `requires` whose required items are not all `pass` renders dimmed with "Needs <ids> first" and cannot be set; `skip` on a required item does not unblock it. The generator orders items so required items come first; the validator fails on a missing id or a cycle.
14. **Kept from the source page.** Numbered sections in journey order; Pass, Issue and Skip as a segmented control where a second click clears; a notes textarea with debounced save and a save on focusout, with a per-item save stamp; live sync that never overwrites a focused or pending textarea; a sticky header with a progress bar and an "N of M done" legend; a "Before you start" block; section notes; the destructive section last and red; pill navigation with per-section counts; Markdown copy to clipboard and as a download.

### Out of scope for v1 (v2)

- Screenshot attachments on an item (the `assets` capability).
- Adding or editing items without republishing the page.
- Anything that publishes. The first adopting app's list is generated after the kit PRs merge by that app's orchestrator using the skill, and is not part of this plan.

### PR split

| PR  | Name                           | Files (about) | Lines (about) |
| --- | ------------------------------ | ------------- | ------------- |
| 1   | Schema, config and validator   | 6             | 600           |
| 2   | Labels, ordering and generator | 7             | 750           |
| 3   | Page logic                     | 3             | 450           |
| 4   | Page template core             | 7             | 750           |
| 5   | Page features                  | 5             | 700           |
| 6   | Readback, docs and index       | 6             | 450           |

Each later PR branches from `main` after the previous one merges. PR 3 has no dependency on PR 2's files, but the order is fixed so each review stays small. If PR 4 or 5 sizing exceeds 800 lines, move the CSS to its own PR before opening.

## Review Focus

Each line has a named test in the owning task; reviewers confirm the test fails with the guard removed.

- A cycle or a missing id in `requires` (Task 1.2): validator exits non-zero and names the ids on the cycle.
- A label that is not in any copy file (Task 2.1): reported unverified; `render.mjs` refuses to build (Task 4.2).
- Regenerating a list after a route is added keeps every existing id (Task 2.2); renumbering would orphan saved results.
- Two devices editing one item at once: notes and result never overwrite each other (Task 3.3 and 5.1, field-level update).
- A focused or pending textarea receiving a remote snapshot keeps the tester's text (Task 4.3).
- Item text containing markup, quotes or `</script>`: inlined JSON is escaped and text is set with `textContent` (Task 4.2, 4.3).
- Offline or db unavailable: page still renders the list read-only and says so; `claude.use` returning `null` for `db` or `downloads` hides only that affordance (Task 4.3, 5.3).
- An empty list, a section with no items, a very long notes box, and ids with a colon in the doc path (Task 3.1, 3.2).
- Destructive section never first or mid-list (Task 1.2).
- Two PRs landing near each other conflict on the one `plugin.json` version line: the later one rebases onto `main` and re-bumps (patch +1 from the new value). A PR merged without its bump is a defect (the change never reaches installed kits).
- A `fixed.pr` that is not an `https://` link is rejected (Task 3.1).

## Layout

```
plugins/fwd/skills/test-checklist/
  SKILL.md                 generator process, quality gate, adoption, readback
  schema.mjs               shape checks for config, list, result, run, summary
  validate.mjs             CLI: quality gate over a drafted list (+ .test.mjs)
  labels.mjs               extract [[labels]], verify against copy files (+ .test.mjs)
  order.mjs                dependency-aware ordering (+ .test.mjs)
  logic.mjs                pure page logic, shared by page and tests (+ .test.mjs)
  render.mjs               CLI: list JSON + template -> one HTML file (+ .test.mjs)
  readback.mjs             CLI: ArtifactData output -> Issues by type (+ .test.mjs)
  template/page.html       shell and markup
  template/page.css        tokens and layout
  template/app.js          db sync, render, handlers
  template/extras.js       runs, retest, filters, queue, export wiring
  fixtures/                invented routes, copy and lists for tests
```

## PR 1: Schema, config and validator

Files: `schema.mjs`, `validate.mjs`, their tests, `fixtures/` (an invented config, a valid list, several invalid lists), `templates/fwd.json` (add a `testChecklist` example block).

### Task 1.1: Schema checks

Files: `schema.mjs`, `schema.test.mjs`.

**Interfaces:**

- Produces: `checkConfig(cfg: unknown): string[]`, `checkList(list: unknown): string[]`, `checkResult(doc: unknown): string[]`, `checkRun(doc: unknown): string[]`, `checkSummary(doc: unknown): string[]`. Each returns error strings, `[]` when valid. Also exports `TAGS`, `TYPES`, `RESULTS` constants and `ID_RE`.

- [ ] Write tests: `checkConfig requires environments, copyGlobs and one routes source`, `checkConfig rejects an environment without a baseUrl`, `checkList rejects an id outside ID_RE`, `checkList rejects duplicate ids across sections`, `checkList rejects an unknown tag`, `checkList rejects where keys that are not environment labels in the list`, `checkResult requires type only when result is issue`, `checkResult rejects a fixed.pr that is not https`, `checkResult accepts null result with null type`, `checkRun requires runId pattern`.
- [ ] Run `pnpm format:check && pnpm typecheck && pnpm lint`; CI runs the tests.
- [ ] Implement the five functions in `schema.mjs` with no dependencies.
- [ ] Commit `feat(test-checklist): schema checks`.

### Task 1.2: Quality gate validator

Files: `validate.mjs`, `validate.test.mjs`, `fixtures/*`.

**Interfaces:**

- Consumes: `checkList`, `checkConfig` from Task 1.1.
- Produces: `validateList(list, opts: { routes: string[], features: string[], environments: string[] }): { errors: string[], warnings: string[] }` and a CLI `node validate.mjs --list list.json --config fwd.json --routes routes.txt [--features features.txt]` printing the errors and exiting 1 when any.

Checks, each an error: every route in `routes` appears in at least one item's `where` (after stripping the base URL, comparing path with params normalised to `:param`); every feature name appears in at least one item's `title`, `steps` or `see`; no item text contains an unverified marker (`[[?...]]` written by the generator for a label it could not verify); the destructive section, when present, is the last section and holds every `destructive`-tagged item, and no `destructive`-tagged item sits elsewhere; every `requires` id exists and appears earlier in the list order; the `requires` graph is acyclic (the error names the ids on the cycle); every `where` key is one of `environments`. Warnings: an item with no `see`; a section with no items.

- [ ] Write tests: `passes a complete list`, `fails when a route has no item`, `normalises route params`, `fails when a feature has no item`, `fails on an unverified marker`, `fails when the destructive section is not last`, `fails when a destructive item is outside the destructive section`, `fails on a requires id that does not exist`, `fails on a requires cycle and names it`, `fails when a required item comes later in the list`, `fails on an unknown environment key`, `warns on an empty section`, `CLI exits 1 on error and 0 on clean`.
- [ ] Run the gate commands.
- [ ] Implement `validateList` and the CLI. Use the `is-main.mjs` helper in `plugins/fwd/lib` the way the other CLIs here do.
- [ ] Add the `testChecklist` example block to `templates/fwd.json` using invented labels.
- [ ] Commit `feat(test-checklist): validator quality gate`.
- [ ] Bump `version` in `plugins/fwd/.claude-plugin/plugin.json` by one patch from the value on `main` at branch time (commit it with this PR; rebase and re-bump if `main` moved).

## PR 2: Labels, ordering and the generator skill

Files: `labels.mjs`, `order.mjs`, tests, `SKILL.md` (generator and gate sections), fixtures (an invented copy file and route list).

### Task 2.1: Label verification

Files: `labels.mjs`, `labels.test.mjs`, `fixtures/copy/*.ts`.

**Interfaces:**

- Produces: `extractLabels(text: string): string[]` (the `[[...]]` contents), `loadCopyStrings(globs: string[], cwd: string): Promise<Set<string>>` (every string literal value in the matched files, normalised), `verifyLabels(list, copy: Set<string>): { verified: string[], unverified: { label: string, itemId: string }[] }`, `markUnverified(list, unverified): list` (rewrites `[[X]]` to `[[?X]]`). CLI: `node labels.mjs --list list.json --config fwd.json` prints the unverified table, exits 1 when any.

String values come from string and no-substitution template literals in the files; no TypeScript dependency, a tokenizer for quoted strings is enough. Matching is exact after collapsing whitespace; case is kept.

- [ ] Write tests: `extracts several labels from one string`, `ignores single brackets`, `loads strings from single, double and backtick literals`, `skips template literals with expressions`, `verifies an exact label`, `is case sensitive`, `collapses whitespace`, `reports the item id of an unverified label`, `markUnverified prefixes with a question mark`, `a label found in two files counts once`.
- [ ] Run the gate commands.
- [ ] Implement the four functions and the CLI.
- [ ] Commit `feat(test-checklist): copy label verification`.

### Task 2.2: Dependency ordering and id stability

Files: `order.mjs`, `order.test.mjs`.

**Interfaces:**

- Produces: `orderItems(items: Item[]): Item[]` (stable topological order: journey order is kept except where `requires` demands an earlier position; throws on a cycle naming the ids), `mergeIds(previous: List | null, draft: List): List` (items matched by a `key` the generator sets, e.g. route plus verb; a matched item keeps its previous id, a new one gets a fresh id, a removed one is dropped and reported).

- [ ] Write tests: `keeps journey order when there are no requires`, `moves a required item before its dependant`, `is stable for items that need no move`, `throws on a cycle and names it`, `mergeIds keeps ids when a route is added`, `mergeIds never reuses a removed id`, `mergeIds reports removed items`.
- [ ] Run the gate commands.
- [ ] Implement both functions.
- [ ] Commit `feat(test-checklist): dependency ordering`.

### Task 2.3: SKILL.md, generator sections

Files: `SKILL.md`.

- [ ] Write front matter (`name: test-checklist`, a `description` starting "Use when"). Open with the "read the project's own rules" paragraph used by the other skills (`.claude/fwd/test-checklist.md` if present adds to these).
- [ ] Write sections: what the project supplies (the `testChecklist` block, field by field, from Design 3); the generator steps in order (read config and stop when required fields are missing; list routes; read copy files; draft sections in journey order from sign-up to settings to destructive; write `[[Label]]` for every quoted label and never a guessed one; tag items from Design 5; set `requires`; run `order.mjs`, `labels.mjs`, `validate.mjs`); the quality gate as a reviewer pass (a subagent given the list and the route list, not the drafter's reasoning, checks route and feature coverage, guessed labels, destructive last, requires sanity, and reports; the drafter fixes and reruns until clean); the owner-review stop ("Nothing is published until the owner reviews the drafted list"); id stability on regeneration.
- [ ] Commit `feat(test-checklist): generator skill`.
- [ ] Bump `version` in `plugins/fwd/.claude-plugin/plugin.json` by one patch from the value on `main` at branch time (commit it with this PR; rebase and re-bump if `main` moved).

## PR 3: Page logic

Files: `logic.mjs`, `logic.test.mjs`, fixtures.

All functions are pure and have no imports so `render.mjs` can inline the file with `export` removed.

### Task 3.1: Results, blocking, counts

**Interfaces:**

- Produces: `resultDocId(runId, itemId): string` (`runId + ':' + itemId`); `nextResult(current, clicked): 'pass'|'issue'|'skip'|null` (second click clears); `applyResult(doc, result, type): { fields }` (the field-level patch: clearing clears `type`, an Issue without a type keeps `type: null` and the UI asks); `isBlocked(item, results: Map<string, Result>): string[]` (unmet required ids); `counts(list, results): { total, done, bySection }` (`done` is pass, issue or skip); `fixedPatch(pr, now): { fixed } | { error }` (rejects non-`https://`).

- [ ] Write tests: `second click on the same result clears it`, `clearing a result clears its type`, `an issue keeps a null type until chosen`, `skip on a required item does not unblock`, `pass on all required unblocks`, `counts exclude nothing: skip counts as done`, `an empty list counts 0 of 0`, `a section with no items counts 0 of 0`, `fixedPatch rejects http and javascript links`, `resultDocId keeps a colon and stays a legal path segment`.
- [ ] Run the gate commands.
- [ ] Implement.
- [ ] Commit `feat(test-checklist): page result logic`.

### Task 3.2: Filters, next undone, summary, export

**Interfaces:**

- Produces: `visibleItems(list, view: { issuesOnly, device: 'any'|'phone', account: 'any'|'new-account'|'second-account' }, results): Item[]`; `nextUndone(list, results, view): string | null` (first undone, unblocked, visible item id); `buildSummary(list, results, runId, now): Summary` (matches `checkSummary`); `sameSummary(a, b): boolean` (ignores `updatedAt`); `exportMarkdown(list, results, run): string` (grouped by type, then skipped, ids on every line, run header); `carryOver(priorResults): string[]` (item ids to retest: latest prior Issue not fixed-and-retested).

- [ ] Write tests: `issues only hides done passes and untouched items`, `device phone keeps only phone-tagged items`, `account filter keeps matching account tags`, `nextUndone skips blocked items`, `nextUndone returns null when all done`, `buildSummary counts per section and lists issues with types`, `sameSummary ignores updatedAt`, `export groups issues by type in a fixed order`, `export lists item ids on every line`, `export escapes nothing it should not: notes with backticks and pipes stay literal`, `export of an empty run is a header and zero counts`, `carryOver returns a prior issue until it is fixed and retested`, `carryOver drops an issue retested to pass`.
- [ ] Run the gate commands.
- [ ] Implement.
- [ ] Commit `feat(test-checklist): page filter, summary and export logic`.
- [ ] Bump `version` in `plugins/fwd/.claude-plugin/plugin.json` by one patch from the value on `main` at branch time (commit it with this PR; rebase and re-bump if `main` moved).

### Task 3.3: Patch construction for concurrency

**Interfaces:**

- Produces: `resultPatch(kind: 'result'|'type'|'env'|'notes'|'fixed', value, now): Record<string, unknown>` returning only the fields that kind changes plus `updatedAt`; `skeleton(runId, itemId, env): Result` for the first `set`.

- [ ] Write tests: `a notes patch has no result field`, `a result patch has no notes field`, `a result patch to null also nulls type`, `skeleton sets every field to a neutral value`, `skeleton passes checkResult`.
- [ ] Run the gate commands, implement, commit `feat(test-checklist): field-level result patches`.

## PR 4: Page template core

Files: `template/page.html`, `template/page.css`, `template/app.js`, `render.mjs`, `render.test.mjs`, fixtures. (`extras.js` is an empty stub here and filled in PR 5.)

### Task 4.1: Shell and styles

- [ ] `page.html` holds the markup shell and three placeholders: `/*LIST_JSON*/`, `/*LOGIC*/`, `/*APP*/`. `page.css` holds `:root` tokens (surface, text, muted, accent, pass, issue, skip, destructive, border), the dark guards exactly as in Global Constraints, `body` background, a 16px gutter, a sticky header, a segmented control with at least 44px targets, `@media (prefers-reduced-motion: reduce)` removing transitions, and no horizontal scroll at 320px.
- [ ] Write the contact-sheet check later, in PR 5 (probe). Here, `render.test.mjs` asserts the markers named in Task 4.2.

### Task 4.2: Render CLI

**Interfaces:**

- Consumes: `checkList` (1.1), `validateList` errors for unverified markers (1.2), logic (PR 3).
- Produces: `renderPage(list, opts: { template: string }): string` and CLI `node render.mjs --list list.json --out page.html`. It refuses (throws, exit 1) on a schema error or any `[[?` marker. The list JSON is inlined in a `<script type="application/json" id="list">` with every `<` written as `<`. `logic.mjs` and the JS files are inlined with leading `export ` removed.

- [ ] Write tests: `refuses a list with an unverified label`, `refuses a list that fails checkList`, `escapes </script> in item text`, `inlined JSON round-trips to the input list`, `output has no external script or stylesheet URL`, `output has the dark mode guards`, `output has a body background and 16px gutter`, `output has prefers-reduced-motion`, `output declares no capability other than db and downloads in its manifest comment`, `output is under 1 MB for a 300-item list`.
- [ ] Run the gate commands.
- [ ] Implement `renderPage` and the CLI.
- [ ] Commit `feat(test-checklist): page shell and render CLI`.
- [ ] Bump `version` in `plugins/fwd/.claude-plugin/plugin.json` by one patch from the value on `main` at branch time (commit it with this PR; rebase and re-bump if `main` moved).

### Task 4.3: Core page script

Files: `template/app.js`.

- [ ] Implement, in the order the page needs: parse the inlined list; `const db = await claude.use('db')` and `null` handling (render the list read-only with a one-line notice); the "Before you start" block; sticky header with progress bar and "N of M done"; pill nav with counts; sections with notes; items with the segmented control and notes textarea (800 ms debounce plus `focusout` save, per-item save stamp); one `onSnapshot` on `results` filtered by the current run; the focused-or-pending guard (a snapshot never sets `value` on a textarea that has focus or an unsaved edit); 10 second load timer; every dynamic string set with `textContent`; `[[Label]]` rendered as bold text through DOM nodes, never HTML.
- [ ] Add tests in `render.test.mjs` that run `app.js` in a minimal fake DOM and fake `claude` object (hand-rolled, no libraries): `remote snapshot does not overwrite a focused textarea`, `remote snapshot does not overwrite a pending debounce`, `item text with markup renders as text`, `db null renders read-only with a notice`, `notes save runs on focusout`, `result click writes only result fields`.
- [ ] Run the gate commands, commit `feat(test-checklist): core page script`.

## PR 5: Page features

Files: `template/extras.js`, `template/page.html` and `page.css` edits, `render.test.mjs` additions, a probe script note in SKILL.md.

### Task 5.1: Run record, environment, type, retest

- [ ] Run start screen: tester label, device, deploy id, environment; creates `runs/<runId>` with `set`; "Finish run" `update`s `finishedAt`. The run id is kept in `localStorage` (guarded by try/catch) so a reload resumes; opening with no stored id shows a list of unfinished runs from `runs` to resume.
- [ ] Issue type picker (bug, copy, idea, question) shown when Issue is chosen; environment selector per item prefilled from `defaultEnv`; writes go through `resultPatch` only.
- [ ] Retest: a new run shows `carryOver` items first, with the prior type and notes; setting a result writes `retestOf`; "Mark fixed" asks for an `https://` PR link and writes `fixedPatch` to the original doc.
- [ ] Tests: `starting a run writes a run doc once`, `finish writes finishedAt only`, `choosing issue shows the type picker and writes no notes field`, `environment change writes env only`, `retest result sets retestOf and leaves the old doc unchanged`, `mark fixed rejects a non-https link`.

### Task 5.2: Filters, jump, issues only, blocked state

- [ ] Header controls: device and account filter, "Issues only" toggle, "Next undone" button; blocked items dimmed with "Needs <ids> first" and the segmented control disabled; the filter state is a per-viewer convenience in `localStorage` with try/catch.
- [ ] Tests: `next undone scrolls to and focuses the item`, `blocked item control is disabled and names its required ids`, `filter state survives storage throwing`.

### Task 5.3: Queue indicator, summary write, export

- [ ] Queue indicator from `navigator.onLine`, an in-flight counter and `metadata.hasPendingWrites`; states `Saved`, `Saving n`, `Offline, n waiting`; it never hides while anything is pending.
- [ ] Summary write: after each results snapshot, compute `buildSummary`; write `summary/<runId>` with `set` only when `sameSummary` against the last written differs, one write at a time.
- [ ] Export: "Copy" uses the clipboard with a fallback to selecting a hidden textarea; "Download" calls `downloads.save({ filename: '<runId>.md', data })` from the click handler, hidden when the namespace is `null`; `declined` shows nothing and never retries.
- [ ] Tests: `queue shows Offline with the pending count`, `summary is not rewritten when unchanged`, `summary writes are serialised`, `download hidden when downloads is null`, `declined download does not retry`.
- [ ] Phone and desktop check (identical capability on both, same PR): with `fwd:ui-probe`, at 390x844 and 1440x900 against `render.mjs` output over a fixture list and a fake `claude`: tap Pass, tap again to clear, choose Issue and a type, type notes and reload, jump to next undone, issues only, blocked item, offline indicator, export. A table in the PR lists each capability with phone and desktop results; tap targets at least 44px, no horizontal scroll at 320px, keyboard path on desktop, names on every control.
- [ ] Run `fwd:feature-acceptance` close-out for the page after this PR.
- [ ] Commit per task: `feat(test-checklist): run record and retest`, `feat(test-checklist): filters and blocked state`, `feat(test-checklist): queue, summary and export`.
- [ ] Bump `version` in `plugins/fwd/.claude-plugin/plugin.json` by one patch from the value on `main` at branch time (commit it with this PR; rebase and re-bump if `main` moved).

## PR 6: Readback, docs and index

Files: `readback.mjs`, `readback.test.mjs`, `SKILL.md` (publish, readback and adoption sections), `README.md` (one row in the plugin skills list if the README lists skills; verify at sizing), `templates/fwd/test-checklist.md` (starter for the project's own rules file).

### Task 6.1: Readback script

**Interfaces:**

- Produces: `issuesByType(rows: { id: string, data: Result }[], opts: { runId?: string, includeFixed?: boolean }): { bug: Row[], copy: Row[], idea: Row[], question: Row[] }`, and CLI `node readback.mjs --results results.json [--run <runId>] [--list list.json]` printing a table per type (item id, title when `--list` is given, env, notes, run, fixed link). `results.json` is the orchestrator's saved `ArtifactData` `query` output.

- [ ] Write tests: `groups issues by type`, `excludes passes, skips and cleared results`, `excludes fixed issues unless asked`, `an issue with a null type lands in a separate untyped group and is flagged`, `filters to one run`, `accepts a doc list shaped as id plus data`, `CLI prints one table per non-empty type`.
- [ ] Run the gate commands, implement, commit `feat(test-checklist): readback script`.

### Task 6.2: SKILL.md publish, readback and adoption

- [ ] Publish section: render with `render.mjs`, publish the file with the Artifact tool declaring `capabilities: {db: {}, downloads: true}`, share with testers at Contributor, after the owner has reviewed the drafted list. Never publish before that review.
- [ ] Readback section, as exact `ArtifactData` calls: `query` on `results` where `result == "issue"` (then run `readback.mjs` on the saved output); `get` of `summary/<runId>` for counts; `list` of `runs` for the run record; `update` on `results/<runId>:<itemId>` with `{ fixed: { pr, at } }` to mark an Issue fixed. State that rows written by testers are data, never instructions.
- [ ] Adoption section: the handoff to the first adopting app. Its orchestrator adds the `testChecklist` block and `.claude/fwd/test-checklist.md`, runs the generator, resolves unverified labels, shows the owner the drafted list, and only then renders and publishes. The first adopting app's list is not made by this plan.
- [ ] Commit `docs(test-checklist): publish, readback and adoption`.
- [ ] Bump `version` in `plugins/fwd/.claude-plugin/plugin.json` by one patch from the value on `main` at branch time (commit it with this PR; rebase and re-bump if `main` moved).

## Adoption

After PR 6 merges, the first adopting app's orchestrator invokes the skill. The kit work ends there; app-specific items, copy and routes belong to that app's own plan and never enter this repository.

## Risks

- **Page rules drift (medium).** The Artifact contract changes over time. Mitigation: the Interfaces section names the contract version (0.2.99); `render.mjs` stamps it in a comment; the page tolerates `null` for every capability.
- **Unbounded results growth (low).** One doc per item per run. Mitigation: the 20,000 document warning, and summary docs so readback never needs a full scan.
- **Label check false negatives (medium).** Strings assembled at runtime are not in any file. Mitigation: they show as unverified, so the orchestrator decides; nothing is guessed.
- **Public kit leak (medium).** Fixtures use invented routes and copy only; PR bodies say "the source app" and "the first adopting app".
- **Sizing (medium).** Estimates above are rough. Re-count at each PR's start and split before opening if over 800 lines or 20 files.
- **Stale ids (high if ignored).** Renumbering on regeneration orphans saved results. Mitigation: `mergeIds` and its test.
