# Monitoring spec

The file `monitoring-apply.mjs` reads. One per app, kept in the app's own repo at
`.claude/fwd/monitoring.json`. [`monitoring.example.json`](monitoring.example.json) is a complete,
fictional example. Every section is optional; leave a vendor out and the tool never calls it.

The spec holds names and ids, never a token. Tokens come from the environment (see SKILL.md).

## Top level

| Key           | Type   | Notes                                                   |
| ------------- | ------ | ------------------------------------------------------- |
| `app`         | string | Optional label for people reading the file.             |
| `sentry`      | object | Organization dashboards.                                |
| `posthog`     | object | Saved insights and the dashboards that hold them.       |
| `betterstack` | object | Better Stack Uptime monitors, heartbeats, status pages. |

## `sentry`

| Key          | Type   | Notes                                                                |
| ------------ | ------ | -------------------------------------------------------------------- |
| `org`        | string | Required. The organization slug.                                     |
| `host`       | string | Default `https://sentry.io`. Use the region host if the org has one. |
| `dashboards` | array  | Matched by `title`.                                                  |

A dashboard takes `title` (required), and optionally `projects` (numeric project ids),
`environment`, `period` (such as `14d`), `filters`, `utc` and `widgets`.

A widget is matched by `title` inside its dashboard and is sent as written, in Sentry's own
shape: `displayType` (`line`, `area`, `bar`, `table`, `big_number`, `top_n`), `widgetType`
(`error-events`, `issue`, `spans`, `transaction-like` and so on), optional `interval`, `limit` and
`layout`, and `queries`, each with `name`, `fields`, `aggregates`, `columns`, `conditions` and
`orderby`. The easiest way to get a widget right is to build it once in the UI, read it back with
`GET /api/0/organizations/{org}/dashboards/{id}/`, and copy the widget into the spec.

On update the tool sends the whole widget list, because that is how Sentry's edit endpoint works.
Widgets on the dashboard that the spec does not name are sent back unchanged, so they stay.

Sentry also rebuilds the dashboard's saved filters whenever an edit sends any of `projects`,
`environment`, `period`, `utc` or `filters`. So when the spec sets any of them, the tool copies the
live values in for the ones it leaves out (the "all projects" setting, environment, time range,
UTC, and `filters` such as the release and global filters). A spec that sets only `period` changes
only the period.

## `posthog`

| Key          | Type   | Notes                                                              |
| ------------ | ------ | ------------------------------------------------------------------ |
| `projectId`  | number | Required. The project id from the project settings URL.            |
| `host`       | string | Default `https://us.posthog.com`; `https://eu.posthog.com` for EU. |
| `insights`   | array  | Matched by `name`, among saved insights that are not deleted.      |
| `dashboards` | array  | Matched by `name`, among dashboards that are not deleted.          |

An insight takes `name` and `query` (required), and optionally `description` and `tags`. `query`
is PostHog's query JSON, usually an `InsightVizNode` whose `source` is a `TrendsQuery` or a
`FunnelsQuery` with a `series` of `EventsNode`s. Fields PostHog adds when it saves the query are
ignored when comparing.

A dashboard takes `name` (required), optionally `description`, `tags` and `pinned`, and
`insights`: the names of insights from this spec to show on it. Tiles are only ever added; a tile
already on the dashboard that the spec does not name stays.

## `betterstack`

| Key           | Type   | Notes                                                    |
| ------------- | ------ | -------------------------------------------------------- |
| `host`        | string | Default `https://incidents.betterstack.com`.             |
| `uptime`      | array  | Uptime monitors, matched by `name`.                      |
| `heartbeats`  | array  | Matched by `name`.                                       |
| `statusPages` | array  | Matched by `subdomain`, which Better Stack keeps unique. |

An uptime monitor takes `name` and `url` (required) and optionally:

| Key              | Type             | Notes                                                                                                                                                              |
| ---------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `interval`       | number (seconds) | Check frequency. Default `180` (3 minutes), applied on create only. One of 30, 45, 60, 120, 180, 300, 600, 900, 1800.                                              |
| `expectedStatus` | number or array  | Status codes that count as up (100 to 599). Sets `monitor_type` to `expected_status_code`; left out, a new monitor is `status` and an existing one keeps its type. |
| `teamName`       | string           | Sent on create only, and required when the token is a global API token. Never compared or updated.                                                                 |
| `paused`         | boolean          | Pause or resume the monitor.                                                                                                                                       |

The monitor is matched by its `pronounceable_name`, which is the spec's `name`. A monitor the
account holds that the spec does not name is never touched, and a name held twice is skipped with a
note. Only the fields the spec states are compared and sent, so settings made in the console
(interval, monitor type, alert policy, timeout, confirmation period) survive an update. Defaults
apply on create only, and `expectedStatus` is compared as a sorted, de-duplicated set. Taking
`interval` or `expectedStatus` out of the spec stops managing it and changes nothing live. The tool does not set the
confirmation period or the alert channel; set them in the console once. A status page resource can
name a monitor created by the same run; one that names a skipped duplicate reports the duplicate
note.

A heartbeat is sent as written: `name`, `period` and `grace` (seconds; period at least 30) are
required, and the API's other fields (`email`, `sms`, `call`, `push`, `team_wait`, `policy_id`,
`paused`, and `team_name` with a global token) are optional.

A status page is sent as written, without its `resources`: `subdomain`, `company_name` and
`timezone` are required, and any other field of the status-pages API (`company_url`, `history`,
`published`, `design`, `theme` and so on) is optional.

A status page's `resources` are matched by `public_name` within the page. Each names exactly one
of:

- `monitor`: an existing monitor's name (its `pronounceable_name`) or its numeric id;
- `heartbeat`: a heartbeat's name or numeric id, including one this spec creates.

and optionally `widget_type`, `explanation`, `position`, `status_page_section_id` and the other
fields of the resources API. A name that matches no monitor or heartbeat, or several, is skipped
with a note.

## Matching rules, all vendors

- An object is unchanged when every field the spec states equals the live value. Fields the spec
  leaves out are not compared and not sent.
- Some fields are accepted but never read back, so they are not compared: a change to one alone is
  not seen. They are sent on create and alongside any other update. They are a Better Stack
  heartbeat's `team_name`, a status page's `password`, and PostHog insight and dashboard `tags`.
  To change only one of them, change it in the console.
- When two live objects share a spec name, the tool skips that object with a note rather than
  guess. Rename one by hand, then re-run.
- Tokens go only to the vendors' own API hosts over https: `sentry.io` and `*.sentry.io`;
  `us.posthog.com`, `eu.posthog.com`, `us.i.posthog.com` and `eu.i.posthog.com`;
  `incidents.betterstack.com` and `uptime.betterstack.com`. A `host` that is anything else (a
  self-hosted Sentry, say) is refused before any request unless the run names it with
  `--allow-host <hostname>`. Redirects are refused too.
- Nothing is ever deleted. To remove an object, delete it in the vendor's console and take it out
  of the spec.
