// Reads the errors an app's Sentry projects saw in the last day and keeps one GitHub issue about
// them. .github/workflows/sentry-check.yml runs it as `node .fwd-kit/scripts/sentry-check.mjs`.
//
// The report may land in a public repository, so it carries no error text: a title or a culprit can
// hold a query, a URL or a user's id. It names each error by its Sentry id, its class, a count and a
// link that needs a Sentry sign-in.
//
// A read that fails throws before any GitHub call, so an unreadable Sentry is a red run and never
// "no errors". `run` takes its fetch and its gh, so tests/sentry-check.test.mjs can fake both.
import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const API = 'https://sentry.io/api/0';
const LABEL = 'sentry:daily';
// Rows listed per project. GitHub refuses an issue body over 65,536 characters; a row is about 120.
const MAX_ROWS = 50;
const SLUG = /^[a-z0-9_-]+$/i;

const read = async (url, { token, fetchImpl }) => {
  const res = await fetchImpl(url, {
    headers: { authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok)
    throw new Error(
      `Sentry answered ${res.status} for ${new URL(url).pathname}. A 401 or 403 means the token is wrong or lacks project:read and event:read; a 404 means the org or project slug is wrong.`,
    );
  return res;
};

/** The unresolved errors one project saw in the last 24 hours, most frequent first, and whether there are more than MAX_ROWS. */
export async function readErrors({
  org,
  project,
  environment,
  token,
  fetchImpl = fetch,
}) {
  const options = { token, fetchImpl };
  // Looked up first: a misspelt project, or an environment this project has never reported to, must
  // fail here rather than read as no errors. The issues endpoint checks an environment name against
  // the whole organization, so it would answer an empty list.
  const home = `${API}/projects/${org}/${project}/`;
  const { id } = await (await read(home, options)).json();
  const environments = await (
    await read(`${home}environments/?visibility=all`, options)
  ).json();
  if (!environments.some((e) => e.name === environment))
    throw new Error(
      `Sentry project ${project} has never had an event in the ${environment} environment: check the environment input, or add the project after its first event`,
    );
  const query = new URLSearchParams({
    project: id,
    environment,
    query: 'is:unresolved issue.category:error',
    statsPeriod: '24h',
    sort: 'freq',
    limit: String(MAX_ROWS),
  });
  const res = await read(
    `${API}/organizations/${org}/issues/?${query}`,
    options,
  );
  const more = /rel="next";\s*results="true"/.test(
    res.headers.get('link') ?? '',
  );
  const errors = (await res.json()).map((issue) => {
    if (!SLUG.test(issue.shortId ?? ''))
      throw new Error('Sentry returned an issue without a usable id');
    const type = issue.metadata?.type;
    return {
      id: issue.shortId,
      url: `https://${org}.sentry.io/issues/${issue.shortId}`,
      // An error's class, or a dash for a captured message, whose only name is its text.
      type: /^[\w.$]{1,80}$/.test(type ?? '') ? type : '-',
      // new, regressed, escalating or ongoing.
      state: /^[a-z_]+$/.test(issue.substatus ?? '')
        ? issue.substatus.replaceAll('_', ' ')
        : '-',
      // Sentry counts within the 24 hours asked for, not over the issue's life.
      count: Number(issue.count),
    };
  });
  return { project, errors, more };
}

const link = ({ id, url }) => `[${id}](${url})`;

/** The issue body: one table per project that had errors, then the projects that had none. */
export function report({ results, environment, runUrl }) {
  const failing = results.filter((r) => r.errors.length);
  const clean = results.filter((r) => !r.errors.length).map((r) => r.project);
  return [
    `Unresolved \`${environment}\` errors seen in the last 24 hours. Rewritten by [the daily check](${runUrl}).`,
    ...failing.map(({ project, errors, more }) =>
      [
        `### ${project}`,
        '',
        '| Error | Class | State | Events |',
        '| --- | --- | --- | --- |',
        ...errors.map(
          (e) => `| ${link(e)} | \`${e.type}\` | ${e.state} | ${e.count} |`,
        ),
        ...(more
          ? [
              '',
              `Only the ${MAX_ROWS} most frequent are listed; Sentry has more.`,
            ]
          : []),
      ].join('\n'),
    ),
    ...(clean.length ? [`No errors: ${clean.join(', ')}.`] : []),
    'Fix an error, or resolve or archive it in Sentry, and it leaves this list. The issue closes itself after a day with none.',
  ].join('\n\n');
}

/**
 * One open issue while there are errors, assigned to `assignee` when there is one: GitHub mails an
 * issue's assignee, and otherwise only people watching the repo. The body is rewritten every day; a
 * comment, which is what notifies them, is added only for errors the last body did not list. The calls are REST, because
 * `gh issue comment` and `gh issue close` fail in a repo that has had a classic project.
 */
export function syncIssue({ results, body, gh, assignee }) {
  const issues = 'repos/{owner}/{repo}/issues';
  const send = (method, path, fields) =>
    gh([
      'api',
      '-X',
      method,
      path,
      ...Object.entries(fields).flatMap(([key, value]) => [
        '-f',
        `${key}=${value}`,
      ]),
    ]);
  const errors = results.flatMap((r) => r.errors);
  const [open] = JSON.parse(
    send('GET', issues, { labels: LABEL, state: 'open', per_page: 1 }),
  );
  if (!errors.length) {
    if (!open) return 'no errors';
    send('POST', `${issues}/${open.number}/comments`, {
      body: 'No unresolved errors in the last 24 hours.',
    });
    send('PATCH', `${issues}/${open.number}`, { state: 'closed' });
    return `no errors, closed #${open.number}`;
  }
  if (!open) {
    gh(['label', 'create', LABEL, '--color', 'B60205', '--force']);
    const { number } = JSON.parse(
      send('POST', issues, {
        title: 'Sentry: errors in the last 24 hours',
        'labels[]': LABEL,
        ...(assignee ? { 'assignees[]': assignee } : {}),
        body,
      }),
    );
    return `opened #${number}`;
  }
  // The comment goes first: if it fails, the old body stays and the next run finds the same errors
  // unseen. The other way round the notification would be lost.
  const unseen = errors.filter((e) => !open.body.includes(`${link(e)} `));
  if (unseen.length)
    send('POST', `${issues}/${open.number}/comments`, {
      body: `Not on the last list: ${unseen.map(link).join(', ')}`,
    });
  send('PATCH', `${issues}/${open.number}`, { body });
  return `updated #${open.number}, ${unseen.length} not on the last list`;
}

/** Reads every project, then writes. Returns the body and a line on what was done. */
export async function run({ env, gh, fetchImpl }) {
  const org = env.SENTRY_ORG ?? '';
  const environment = env.SENTRY_ENVIRONMENT || 'production';
  const projects = (env.SENTRY_PROJECTS ?? '').split(/\s+/).filter(Boolean);
  if (!env.SENTRY_TOKEN)
    throw new Error(
      'no Sentry token: set the SENTRY_READ_TOKEN secret the caller passes as sentry-token',
    );
  if (!SLUG.test(org))
    throw new Error('org must be a Sentry organization slug');
  if (!projects.length || projects.some((p) => !SLUG.test(p)))
    throw new Error('projects must be Sentry project slugs, space-separated');
  const assignee = env.ISSUE_ASSIGNEE ?? '';
  if (assignee && !SLUG.test(assignee))
    throw new Error('assignee must be a GitHub login');
  const results = [];
  for (const project of projects)
    results.push(
      await readErrors({
        org,
        project,
        environment,
        token: env.SENTRY_TOKEN,
        fetchImpl,
      }),
    );
  const body = report({ results, environment, runUrl: env.RUN_URL });
  return { body, done: syncIssue({ results, body, gh, assignee }) };
}

// realpath on both sides, so a symlinked path to the script still runs it rather than passing silently.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { body, done } = await run({
    env: process.env,
    gh: (args) => execFileSync('gh', args, { encoding: 'utf8' }),
  });
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${body}\n`);
  process.stdout.write(`sentry check: ${done}\n`);
}
