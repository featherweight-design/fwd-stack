# Copy editor package Implementation Plan

> For agentic workers: use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** Package the staging-only on-page copy editor (an admin edits customer-facing strings in place and submits them; the submit opens a PR through a CI workflow) as a kit package, with a copy-source adapter so different apps feed it their own copy files.

**Architecture:** One package, `packages/copy-editor`, with four entry points: `core` (types, pure logic), `walker` (Node-only, optional adapter), `server` (handlers taking a `CopyHost`), `client` (React engine and UI). A workflow template and import wrapper ship as files the host copies. The server never touches git; the workflow does the commit path.

**Tech Stack:** TypeScript (ESM), React as a peer, `typescript` as an optional peer (walker only), `node:test` for tests (Node 24 strips types; verify at PR 1 sizing whether a loader is still needed).

**Spec:** this document.

**Global Constraints:**

- The kit is public. No app names, private repo names, hostnames, other repos' PR numbers, artifact URLs or dollar figures in code, tests, fixtures or docs. Say "the source app" and "a second adopting app".
- No legal documents. Copy in the kit follows cut-first and has no em dashes.
- Gate before each push: `pnpm format:check && pnpm typecheck && pnpm lint`. No local test runs; CI runs tests.
- No stacked PRs. Each PR is mergeable alone, under about 20 files and 800 lines; split further if the sizing says otherwise.
- The environment decision is always an explicit host call. Never default to "open" or "not production".

**Review Focus:** see the Review Focus section.

**As merged (layout notes, the package README is the reference):**

- There is no `src/client/engine/` folder. The engine files sit directly in `src/client/`: `api.ts`, `dom.ts`, `fill.ts`, `hooks.ts`, `match.ts`, `scan.ts`, `store.ts`, `strings.ts`, `submission.ts`.
- There is no `ui/buttons.tsx`. `CloseButton` lives in `ui/chrome.tsx`.
- The matcher is `client/match.ts`, not a UI file.
- `useSubmit(client, store, rows)` sends the store's pending edits and is refused until rows are ready.
- The workflow wrapper exports `runImportStep` and `runPublishStep`.
- The walker scans `export const` only, and reports the wider read-only set (references, spreads, accessors, methods, computed keys); numeric, boolean and null leaves are skipped without a row.

## Design

Decisions recorded 2026-11-30 (owner approved the package).

1. **What it is.** A staging-only overlay. An admin edits strings in place, edits queue in the browser, submit dispatches a workflow, the workflow opens a PR. No database. Pending edits live in `localStorage`. The only external writes are a workflow dispatch (server) and a branch push plus PR (workflow).
2. **Fail-closed gate.** Every route returns 404 unless all three hold: (a) the host resolves an editor identity, (b) the host states an explicit staging environment label, (c) the request host is on a staging host allowlist. (c) exists because a staging deploy can report production as its platform env. A past default of "open" or "not production" was a real bug, so the kit has no default and no fallback; a missing or throwing host call means 404.
3. **Host contract.** The kit owns no copy format, no identity provider and no house rules. The host supplies `CopyHost` (below).
4. **v1 editing scope.** The walker edits plain string leaves and literal `{name}` placeholder strings only. Arrow functions, template literals with expressions, arrays of objects and concatenations are emitted as read-only rows (visible, not editable) with a reason. Templated-row editing is out of scope for v1; it is listed as a follow-up.
5. **House rules stay in the host.** The host's `validate` calls its own rule set (for example its lint rules) or an equivalent. The kit ships a skeleton and an example, no rules.
6. **UI takes strings as props.** Some hosts forbid literals in JSX, so every kit UI string is a prop on a typed `CopyEditorStrings` object the host fills from its own copy.
7. **Styling by documented CSS variables with fallbacks.** Whether the source UI used host-only tokens is unverified; verify at PR 3a sizing and make every token a `--copy-editor-*` variable with a fallback value.
8. **Accessibility hook.** The overlay may mark the page inert while editing; the host marks its own chrome exempt through a documented attribute (`data-copy-editor-exempt`).
9. **Source-app facts are claims.** Sizes and shapes below come from a scoping read. Verify at PR 1 sizing.

### Consumption and versioning

Existing kit packages are config-only and are installed by git path (`pnpm add -D "@fwd-stack/<name>@github:featherweight-design/fwd-stack#path:/packages/<name>"`). The copy editor has TypeScript source and git path installs run no build. Decision for the owner to check: ship the package as TypeScript source (`exports` point at `.ts`), and apps add it to Next `transpilePackages`; no build step, no committed `dist`. Revisit if a second consumer cannot transpile. Version in `package.json` starts at `0.1.0`; apps pin a commit SHA or tag in the git URL (`#<tag>&path:/packages/copy-editor`). Breaking host-contract changes bump the minor while below 1.0 and are noted in the package README.

### Layout

```
packages/copy-editor/
  package.json            exports: ./core ./walker ./server ./client
  README.md               host contract, adoption checklist
  src/core/               types, submission, validate, sheet, csv, holes, match
  src/walker/             Node-only TypeScript-AST adapter
  src/server/             rows, submit, status handlers, github client
  src/client/             engine (3a) and ui (3b)
  workflow/               copy-edit-import.yml, import-wrapper.mjs
  test/                   node:test files, fixtures
```

### Host contract (TypeScript signatures)

```ts
export type CopyString = {
  key: string; // stable, unique across all files
  file: string; // path relative to the copy root
  text: string; // current value, exact bytes
  fills: string[]; // literal placeholder names, e.g. ["name"]
  context: string; // where it appears, for the editor
  readOnly: boolean;
  readOnlyReason?: string; // required when readOnly
};
export type SubmittedEdit = { key: string; from: string; to: string };
export type ChangeSet = { files: number; edits: number };

export type CopyHost = {
  listStrings(): Promise<CopyString[]>;
  applyEdits(edits: SubmittedEdit[]): Promise<ChangeSet>;
  validate(row: CopyString, next: string): string[]; // [] means valid
  isEditor(req: Request): Promise<{ id: string } | null>;
  environment(req: Request): 'staging' | 'other'; // explicit, no default
  stagingHosts: readonly string[]; // exact host allowlist
  target: {
    repo: string; // owner/name
    workflowFile: string;
    baseBranch: string;
    rateKey?: string;
  };
  hooks?: {
    report?(tag: string, err: unknown): void;
    rateLimit?(id: string): Promise<number | null>; // null = allowed, else seconds to wait
  };
  userAgent: string;
  tokenEnvName: string; // name of the env var holding the dispatch token
  maxBodyBytes?: number; // default 256 KiB
};
```

`applyEdits` runs inside the workflow wrapper (PR 4), not in the server handlers. `environment` and `stagingHosts` are added to the proposed contract so the gate is explicit.

## PR 1: Core, no UI

Files: `package.json`, `README.md` (stub), `src/core/{types,submission,validate,sheet,csv,holes}.ts`, `src/walker/index.ts`, tests and fixtures.

### Task 1.0: Trial and sizing (before any code)

- [ ] A read-only subagent, given the two repo paths by the orchestrator, runs a throwaway copy of the walker design against the second app's copy files and the source app's copy files. It writes nothing into either repo. Record counts of editable rows vs read-only rows by reason (arrow function, template with expressions, array of objects, concatenation) in the PR description. No app names in the kit or the PR body; say "source app" and "second app".
- [ ] Claims to confirm: second app about 43 files and 4,000 leaves, about 80% plain strings, about 470 arrow functions, about 41 literal `{name}` strings. Source app server lib about 400 lines plus 380 test lines; UI about 1,570 lines. If PR 1 is over 20 files or 800 lines, split the walker into 1b.

### Task 1.1: Types and submission parse

Files: `src/core/types.ts`, `src/core/submission.ts`, `test/submission.test.ts`.

```ts
export function parseSubmission(
  body: string,
  maxBytes: number,
):
  | { ok: true; edits: SubmittedEdit[] }
  | { ok: false; status: 400 | 413; reason: string };
export function checkEdits(
  edits: SubmittedEdit[],
  rows: Map<string, CopyString>,
  validate: CopyHost['validate'],
):
  | { ok: true }
  | { ok: false; status: 404 | 409 | 422; key: string; reasons: string[] };
```

Order inside `checkEdits`: unknown key (404), read-only row (422), stale `from !== row.text` (409), `validate` result (422). Duplicate keys in one submission are rejected (400).

Tests: `rejects body over the size cap`, `rejects non-JSON`, `rejects duplicate keys`, `rejects unknown key`, `rejects read-only row`, `returns 409 when from differs from current text`, `returns 422 with validate reasons`, `preserves leading and trailing spaces`, `preserves unicode and combining marks`, `treats empty string as a value, not as missing`.

- [ ] Write tests, then code. Verify: `pnpm format:check && pnpm typecheck && pnpm lint`; CI runs `node --test`.

### Task 1.2: Validate skeleton and example

Files: `src/core/validate.ts`, `test/validate.test.ts`.

```ts
export type Rule = (row: CopyString, next: string) => string | null;
export function composeRules(...rules: Rule[]): CopyHost['validate'];
export const placeholderRule: Rule; // next must contain exactly the row's fills
export const exampleNoEmDashRule: Rule; // documented example only, not exported from the default entry
```

Tests: `composeRules collects every failure`, `placeholderRule rejects a missing placeholder`, `placeholderRule rejects an added placeholder`, `placeholderRule accepts reordered placeholders`.

### Task 1.3: Walker (Node-only entry)

Files: `src/walker/index.ts`, `test/walker.test.ts`, `test/fixtures/copy/*.ts`.

```ts
export type WalkerConfig = {
  root: string; // copy root dir
  include: RegExp; // exported-object name pattern, host supplied
  keyPrefix?: string;
};
export function walkCopy(config: WalkerConfig): Promise<CopyString[]>;
```

`typescript` is an optional peer; the walker is imported only from `@fwd-stack/copy-editor/walker`, never from `core`, `server` or `client`. A test asserts the other entries do not import it: `client and server entries never import the walker`.

Row rules: plain string leaf, or a string containing literal `{name}` placeholders, is editable. Everything else is `readOnly: true` with `readOnlyReason`.

Tests: `emits plain string leaves as editable`, `emits literal placeholder strings with fills`, `emits arrow functions as read-only with reason`, `emits template literals with expressions as read-only`, `emits arrays of objects as read-only`, `emits concatenations as read-only`, `produces unique keys across files`, `errors on a key collision instead of overwriting`, `is deterministic across runs`.

### Task 1.4: Sheet, CSV, holes

Files: `src/core/{sheet,csv,holes}.ts`, tests.

```ts
export function toSheet(rows: CopyString[]): string[][]; // header + one line per row
export function fromSheet(
  grid: string[][],
  rows: Map<string, CopyString>,
): SubmittedEdit[];
export function parseCsv(text: string): string[][]; // RFC 4180, quoted newlines
export function formatCsv(grid: string[][]): string;
export function holeRatchet(
  current: number,
  baseline: number,
): { ok: boolean; message: string }; // fails when current > baseline
```

"Holes" is the source app's word-hole baseline ratchet; verify at PR 1 sizing what it counts and keep only the generic ratchet.

Tests: `csv round-trips quotes, commas and newlines`, `csv keeps leading and trailing spaces`, `fromSheet ignores unchanged rows`, `fromSheet rejects unknown keys`, `holeRatchet fails when the count grows`, `holeRatchet passes when it shrinks`.

## PR 2: Server handlers and GitHub client

Files: `src/server/{gate,rows,submit,status,github,index}.ts`, tests.

```ts
export function createHandlers(host: CopyHost): {
  rows(req: Request): Promise<Response>; // GET
  status(req: Request): Promise<Response>; // GET ?branch=
  submit(req: Request): Promise<Response>; // POST
};
export function gate(
  host: CopyHost,
  req: Request,
): Promise<{ id: string } | null>;
export function dispatchWorkflow(
  host: CopyHost,
  inputs: { edits: string; branch: string; actor: string },
): Promise<{ ok: true } | { ok: false; status: number }>;
export function findStatus(
  host: CopyHost,
  branch: string,
): Promise<{ state: 'none' | 'running' | 'pr' | 'failed'; prUrl?: string }>;
```

Gate: `404` with an empty body unless `host.environment(req) === "staging"`, the request host is in `stagingHosts` (exact match, port stripped, case folded), and `isEditor` returns an identity. Any thrown host call is caught, reported through `hooks.report`, and yields 404. Hosts are never read from untrusted `Forwarded` headers; document which header the host trusts (verify at PR 2 sizing against the source app).

Submit order: gate, size cap, parse, per-row checks, token check (`process.env[host.tokenEnvName]` present, else 503), rate limit (default 1 per 60s per editor id; `hooks.rateLimit` overrides), dispatch, `202 {branch}`. The branch name is generated by the kit (`copy-edit/<timestamp>-<random>`) and is never taken from the request. Status finds the PR by head branch, else the workflow run by title.

Tests: `404 when environment is not staging`, `404 when host is not on the allowlist`, `404 when isEditor returns null`, `404 when isEditor throws`, `404 when environment throws`, `no default environment: a host without environment fails typecheck` (type test), `submit 413 over the size cap`, `submit 409 on stale edit`, `submit 422 on house rule failure`, `submit 422 on read-only row`, `submit 429 within 60 seconds with Retry-After`, `submit 503 when token missing`, `submit 202 returns a generated branch`, `branch name ignores request input`, `dispatch passes edits only as an input value`, `status finds PR by head branch`, `status falls back to run by title`, `github client sends the host user agent`, `github client never logs the token`.

- [ ] Verify: gate commands, then CI. Handlers use only `Request` and `Response`, so Next route files re-export them.

## PR 3a: Client engine

Files: `src/client/engine/{match,store,scan,fill-field,use-edit-session,use-submission}.ts(x)`, tests.

```ts
export function matchText(dom: string, rows: CopyString[]): CopyString | null; // exact, then fill-aware
export function createEditStore(storageKey: string): EditStore;
export type EditStore = {
  get(): Record<string, string>;
  set(key: string, to: string, from: string): void;
  clear(): void;
  subscribe(fn: () => void): () => void;
};
export function scanDom(root: ParentNode, rows: CopyString[]): ScannedNode[];
export function useSubmission(opts: {
  endpoint: string;
  statusEndpoint: string;
}): { submit(edits: SubmittedEdit[]): Promise<void>; state: SubmissionState };
```

`storageKey` is a host prop. The store survives storage being unavailable (private window) by falling back to memory.

Tests: `matchText prefers exact over fill-aware`, `matchText returns null on ambiguous duplicates` (key collision), `store persists across reload`, `store falls back to memory when storage throws`, `store notifies subscribers`, `store keeps leading and trailing spaces`, `store survives a concurrent edit in another tab` (storage event), `scan skips nodes inside data-copy-editor-exempt`, `scan ignores script and style`, `useSubmission blocks a second submit while one is in flight`, `useSubmission surfaces 409 as stale`, `useSubmission surfaces 429 retry time`.

## PR 3b: Client UI

Files: `src/client/ui/{provider,overlay,editor,tray,waiting-notice,chrome,buttons}.tsx`, `src/client/strings.ts`, `src/client/theme.css`, tests.

```ts
export type CopyEditorStrings = Record<
  | 'edit'
  | 'save'
  | 'cancel'
  | 'submit'
  | 'stale'
  | 'rateLimited'
  | 'readOnly'
  | 'waiting'
  | 'opened'
  | 'failed'
  | 'trayTitle'
  | 'empty',
  string
>;
export function CopyEditorProvider(props: {
  strings: CopyEditorStrings;
  rowsEndpoint: string;
  submitEndpoint: string;
  statusEndpoint: string;
  storageKey: string;
  children: React.ReactNode;
}): JSX.Element;
```

The provider fetches rows once; a 404 renders nothing (the gate is the server's). The overlay is lazy-loaded so a production bundle that never mounts the provider pays nothing; verify tree shaking at sizing.

CSS variables with fallbacks, documented in the README: `--copy-editor-bg`, `--copy-editor-fg`, `--copy-editor-accent`, `--copy-editor-border`, `--copy-editor-radius`, `--copy-editor-z`.

Tests: `provider renders nothing on a 404`, `overlay marks page inert except exempt nodes`, `read-only rows show the reason and no input`, `editor shows a placeholder-missing error from validate response`, `tray lists pending edits and clears on submit`, `waiting notice shows PR link when status returns pr`, `every visible string comes from props`.

### End-to-end phone and desktop check (required, identical capability on both)

The owner requires the same capability on both surfaces, in the same PR.

- [ ] Against a fixture host app on a local staging-labelled server, with the `fwd:ui-probe` skill, at 390x844 and 1440x900: open the overlay, edit a plain string, edit a placeholder string, see a read-only row refuse input, queue two edits, reload and see them restored, submit, see the waiting notice, see the PR link (workflow stubbed).
- [ ] Same assertions at both widths; a table in the PR lists each capability with phone and desktop results. The overlay and tray must be reachable and operable by touch at phone width with no horizontal scroll; tap targets at least 44px.
- [ ] Keyboard path on desktop, and screen reader names on every control.
- [ ] `fwd:feature-acceptance` close-out for the UI feature after 3b.

## PR 4: Workflow template and import wrapper

Files: `workflow/copy-edit-import.yml`, `workflow/import-wrapper.mjs`, `test/wrapper.test.ts`, README section.

Template inputs (`workflow_dispatch`): `edits` (JSON string), `branch`, `actor`. Template parameters the host sets by editing the copied file: `token-secret` name, base branch, import command.

Rules the template must keep:

- A first step fails unless `github.ref == format('refs/heads/{0}', github.event.repository.default_branch)`.
- Inputs reach shell and scripts only through `env:`; never `${{ }}` inside `run:`.
- The PR token is a separate secret (PRs opened with `GITHUB_TOKEN` do not trigger CI); the secret name is a template parameter, because an adopting app may reuse an existing secret with `pull-requests: write`.
- The wrapper runs `host.applyEdits` with secrets stripped from the child environment; only the fetch, push and `gh pr create` steps get the token.
- The PR title carries the branch id so status can find the run by title.

```ts
export function runImport(opts: {
  editsJson: string; // from env
  branch: string; // validated against /^copy-edit\/[0-9a-z-]+$/
  host: Pick<CopyHost, 'applyEdits' | 'validate' | 'listStrings'>;
  git: GitRunner;
}): Promise<{ changed: boolean }>;
export type GitRunner = (
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<string>;
```

The wrapper re-runs `checkEdits` on the dispatched JSON before applying, since a dispatch can be made by anyone with token access.

Tests: `rejects a branch outside the allowed pattern`, `rejects edits that fail checkEdits`, `child env has no token except for push and pr create`, `edit text with shell metacharacters is passed as data`, `edit text with newlines and backticks is written verbatim`, `no change produces no PR`, `template has no github expression inside a run block` (parse the YAML, assert), `template checks the default branch`.

## PR 5: Adoption (per-app plans, not tasks here)

Each app writes its own plan and PR against a published kit version.

### Adoption checklist: what each app must provide

- [ ] `isEditor(req)`: map its identity provider's admin claim to `{ id }`.
- [ ] `environment(req)` and `stagingHosts`: an explicit staging decision plus a host allowlist. An app whose env label helper maps anything unrecognised to local still needs the allowlist added; it must not rely on the label alone.
- [ ] `validate`: its house rules (for example its lint rule set) via `composeRules`.
- [ ] Copy root config for the walker (`root`, `include`, `keyPrefix`) or its own `listStrings` and `applyEdits`.
- [ ] Token secret: its secret name in `tokenEnvName` and in the workflow template parameter; the token needs `pull-requests: write` and contents write on the branch.
- [ ] Rate rule: the default 1 per 60s per editor, or a `rateLimit` hook.
- [ ] Build-step wiring: a script that writes the generated rows JSON before build and dev (verify the source app's hook point at PR 5 planning).
- [ ] Route re-exports: three route files re-exporting `rows`, `status`, `submit`.
- [ ] Provider mounted only on staging builds, with its own `CopyEditorStrings` object (apps that forbid JSX literals pass strings from their copy files).
- [ ] Second-app note: arrow-function and template rows are read-only in v1; the app accepts that.

## Review Focus

Each item has a named test above; reviewers confirm the test fails with the guard removed.

- Fail-closed gate: 404 on every missing condition, including thrown host calls.
- Never defaulting open: no default environment, a type-level requirement, no env var fallback.
- Read-only rows cannot be submitted (server and wrapper).
- Stale edit returns 409 and nothing is dispatched.
- Double submit (in-flight lock) and the 60s rate limit.
- Workflow injection via edit text: data only through `env:` and files.
- Huge payload: size cap before parse; also the dispatch input limit (verify the platform's limit at PR 2 sizing and record it).
- Key collisions: walker errors, matcher refuses ambiguity.
- Concurrent edits: two tabs, two editors on the same row.
- Leading and trailing spaces, empty strings, unicode and combining marks round-trip.
- Walker not importable from client or server entries.
- Phone and desktop parity (PR 3b table).

## Risks

- **Environment misread (high).** Staging can report production as its platform env. Mitigation: explicit `environment` call plus host allowlist; no default.
- **Workflow injection (high).** Edit text is attacker-shaped if an editor account is compromised. Mitigation: inputs through `env:`, never `${{ }}` in `run:`, branch pattern validation, wrapper re-validation.
- **Token exposure (high).** Secrets stripped from every child process except fetch, push and `gh pr create`; the kit never logs the token; the token name is configurable, its value is set by hand by the owner.
- **Wrong ref (medium).** The workflow refuses to run unless the ref is the default branch.
- **PR does not trigger CI (medium).** `GITHUB_TOKEN` PRs do not trigger CI; the separate token fixes it. Document this in the template.
- **Public kit leak (medium).** Fixtures and the trial results use generic strings only. PR descriptions record counts, not app names.
- **TypeScript-source distribution (medium).** Consumers must transpile; see Consumption. The walker's `typescript` peer must not leak into client bundles.
- **Unverified source facts.** Sizes, token use in UI, and the holes ratchet are claims; verify at the named sizing steps.
- **Follow-up, out of scope for v1:** templated-row editing (arrow functions, template literals, arrays of objects, concatenation).
