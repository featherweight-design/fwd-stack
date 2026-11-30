/* global document, window */
/* eslint-disable no-console -- a probe reports on stdout */
// The phone and desktop probe for the copy-editor UI. Dev-only; CI does not run it.
//
//   E2E_ESBUILD=/path/to/esbuild E2E_REACT_MODULES=/path/to/node_modules \
//   E2E_PLAYWRIGHT=/path/to/playwright node packages/copy-editor/e2e/probe.mjs
//
// It starts the fixture host app and a stub server, drives a real Chromium at 390x844 (touch) and
// 1440x900 (mouse), prints a PASS or FAIL line per check, then a capability table. It exits 1 when
// any check fails and 2 when it cannot run.
import { createRequire } from 'node:module';
import path from 'node:path';
import { ROWS, buildFixture, startFixture } from './fixture.mjs';

async function loadPlaywright() {
  try {
    const t = process.env.E2E_PLAYWRIGHT;
    if (t && path.isAbsolute(t)) return createRequire(import.meta.url)(t);
    const mod = await import(t ?? 'playwright');
    return mod.default ?? mod;
  } catch (e) {
    console.error(
      'Cannot load playwright. Set E2E_PLAYWRIGHT to an installed copy.',
      e.message,
    );
    process.exit(2);
  }
}

const WIDTHS = [
  { name: 'phone', viewport: { width: 390, height: 844 }, touch: true },
  { name: 'desktop', viewport: { width: 1440, height: 900 }, touch: false },
];
const results = new Map(); // capability -> { phone, desktop }
function check(width, capability, ok, saw = '') {
  const row = results.get(capability) ?? {};
  row[width] = row[width] === false ? false : ok;
  results.set(capability, row);
  console.log(
    `${ok ? 'PASS' : 'FAIL'} [${width}] ${capability}${ok ? '' : ` (saw ${saw})`}`,
  );
}

const pw = await loadPlaywright();
let browser;
try {
  browser = await pw.chromium.launch();
} catch (e) {
  console.error('Cannot launch Chromium:', e.message);
  process.exit(2);
}

/** The centre of an element's text, so a press lands on the words and not the empty block. */
const textPoint = (page, sel) =>
  page.evaluate((s) => {
    const el = document.querySelector(s);
    const r = document.createRange();
    r.selectNodeContents(el);
    const b = r.getBoundingClientRect();
    return { x: b.left + Math.min(b.width, 40) / 2, y: b.top + b.height / 2 };
  }, sel);

const bundle = await buildFixture();

async function runWidth(base, state, { name, viewport, touch }) {
  const ctx = await browser.newContext({
    viewport,
    hasTouch: touch,
    isMobile: touch,
  });
  const page = await ctx.newPage();
  const ok = (cap, v, saw) => check(name, cap, v, saw);
  const press = async (sel) => {
    const p = await textPoint(page, sel);
    if (touch) await page.touchscreen.tap(p.x, p.y);
    else await page.mouse.click(p.x, p.y);
  };
  const pressControl = async (loc) => (touch ? loc.tap() : loc.click());
  const noOverflow = async (label) => {
    const w = await page.evaluate(() => [
      document.documentElement.scrollWidth,
      document.documentElement.clientWidth,
    ]);
    ok(`no horizontal scroll (${label})`, w[0] <= w[1], w.join('>'));
  };
  const tapTargets = async (label) => {
    const small = await page.evaluate(() =>
      [...document.querySelectorAll('.ce-root button')]
        .filter((b) => b.getClientRects().length > 0)
        .map((b) => [
          b.textContent.trim() || b.getAttribute('aria-label'),
          b.getBoundingClientRect(),
        ])
        .filter(([, r]) => r.height < 43.5 || r.width < 43.5)
        .map(([n, r]) => `${n}:${Math.round(r.width)}x${Math.round(r.height)}`),
    );
    ok(
      `tap targets at least 44px (${label})`,
      small.length === 0,
      small.join(', '),
    );
  };

  await page.goto(base);
  const door = page.locator('[data-copy-editor-door]');
  await door.waitFor({ timeout: 10000 });
  ok('door shows when the rows load', true);
  ok(
    'overlay chunk not loaded before the mode starts',
    !state.chunkRequests.includes(state.overlayChunk),
    state.chunkRequests.join(),
  );
  await tapTargets('door');
  await noOverflow('door');

  await pressControl(door);
  await page.locator('[data-copy-editor-bar]').waitFor();
  ok(
    'overlay chunk loads on first start',
    state.chunkRequests.includes(state.overlayChunk),
    state.chunkRequests.join(),
  );
  const inert = await page.evaluate(() => ({
    main: document.getElementById('page').hasAttribute('inert'),
    nav: document.getElementById('host-nav').closest('[inert]') === null,
    bar:
      document.querySelector('[data-copy-editor-bar]').closest('[inert]') ===
      null,
  }));
  ok(
    'page is inert except exempt nodes',
    inert.main && inert.nav && inert.bar,
    JSON.stringify(inert),
  );
  const outlines = await page.locator('[data-copy-outline]').count();
  ok('known text is outlined', outlines >= 4, String(outlines));
  await tapTargets('bar');
  await noOverflow('bar');

  // Plain string.
  await press('#title');
  if (touch) {
    ok(
      'first tap targets without opening',
      (await page.getByRole('dialog').count()) === 0,
    );
    await press('#title');
  }
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  ok('editor opens on the line', true);
  await tapTargets('editor');
  await noOverflow('editor');
  const field = page.getByLabel('New text');
  await field.fill('Plan your month');
  await pressControl(page.getByRole('button', { name: 'Save edit' }));
  await dialog.waitFor({ state: 'hidden' });
  ok(
    'plain edit saved and queued',
    (await page.locator('[data-copy-editor-tray-button]').innerText()).includes(
      '(1)',
    ),
  );

  // Placeholder string: losing {name} is an error.
  const open = async (sel) => {
    await press(sel);
    // A phone needs a second tap, unless the line was already the target.
    if (touch && (await page.getByRole('dialog').count()) === 0)
      await press(sel);
    await dialog.waitFor();
  };
  await open('#greeting');
  await field.fill('Welcome back!');
  const err = await page.getByText('Missing: {name}').count();
  const disabled = await page
    .getByRole('button', { name: 'Save edit' })
    .isDisabled();
  ok(
    'placeholder error shown and save blocked',
    err === 1 && disabled,
    `${err} ${disabled}`,
  );
  await field.fill('Hello again, {name}!');
  await pressControl(page.getByRole('button', { name: 'Save edit' }));
  await dialog.waitFor({ state: 'hidden' });
  ok(
    'placeholder edit saved',
    (await page.locator('[data-copy-editor-tray-button]').innerText()).includes(
      '(2)',
    ),
  );

  // Reverting a queued edit to the original text removes it; it never queues a no-op.
  await open('#body');
  await field.fill('Short body');
  await pressControl(page.getByRole('button', { name: 'Save edit' }));
  await dialog.waitFor({ state: 'hidden' });
  const three = (
    await page.locator('[data-copy-editor-tray-button]').innerText()
  ).includes('(3)');
  await open('#body');
  await field.fill(ROWS.find((r) => r.key === 'home.body').text);
  const revert = page.getByRole('button', { name: 'Remove edit' });
  ok(
    'reverting to the original offers removal, not a no-op save',
    three &&
      (await revert.count()) >= 1 &&
      (await page.getByRole('button', { name: 'Save edit' }).count()) === 0,
  );
  await pressControl(revert.last());
  await dialog.waitFor({ state: 'hidden' });
  ok(
    'revert removes the queued edit',
    (await page.locator('[data-copy-editor-tray-button]').innerText()).includes(
      '(2)',
    ),
  );

  // Read-only row.
  await open('#support');
  const ro = {
    reason: await page.getByText('Built by a function in code').count(),
    input: await dialog.locator('textarea').count(),
  };
  ok(
    'read-only row shows the reason and no input',
    ro.reason === 1 && ro.input === 0,
    JSON.stringify(ro),
  );
  await pressControl(dialog.getByRole('button', { name: 'Close' }).last());
  await dialog.waitFor({ state: 'hidden' });

  // A link press is intercepted.
  await press('#link');
  if (touch) await press('#link');
  await dialog.waitFor();
  ok(
    'link press edits instead of navigating',
    !page.url().includes('#navigated'),
    page.url(),
  );
  await pressControl(page.getByRole('button', { name: 'Cancel' }));

  // Reload keeps the queue.
  await page.reload();
  await door.waitFor();
  const badge = await page.locator('.ce-badge').innerText();
  ok('queued edits restored after reload', badge === '2', badge);

  // Tray and submit.
  await pressControl(door);
  await pressControl(page.locator('[data-copy-editor-tray-button]'));
  await page.getByRole('dialog', { name: 'Pending edits (2)' }).waitFor();
  const items = await page.locator('.ce-item').count();
  ok('tray lists pending edits', items === 2, String(items));
  await tapTargets('tray');
  await noOverflow('tray');
  // An editor opened from the tray has a defined place, the tray waits under it, focus comes back.
  const first = page.locator('.ce-item').first();
  const firstKey = await first.locator('.ce-key').innerText();
  const editBtn = first.getByRole('button', { name: 'Edit copy' });
  await pressControl(editBtn);
  const trayEditor = page.getByRole('dialog', { name: firstKey });
  await trayEditor.waitFor();
  const geo = await page.evaluate((k) => {
    const d = document.querySelector(`[role=dialog][aria-label="${k}"]`);
    const r = d.getBoundingClientRect();
    const tray = document.querySelector('.ce-sheet--tray');
    return {
      r: [r.left, r.top, r.right, r.bottom],
      vw: window.innerWidth,
      vh: window.innerHeight,
      trayInert: tray.hasAttribute('inert'),
      focusIn: d.contains(document.activeElement),
    };
  }, firstKey);
  const [l, t, rt, b] = geo.r;
  const placed =
    l >= 0 &&
    t >= 0 &&
    rt <= geo.vw &&
    b <= geo.vh &&
    (touch
      ? Math.abs(b - geo.vh) < 2
      : Math.abs((l + rt) / 2 - geo.vw / 2) < 2 &&
        Math.abs((t + b) / 2 - geo.vh / 2) < 2);
  ok(
    'tray-opened editor sits inside the viewport at a defined place',
    placed,
    JSON.stringify(geo.r),
  );
  ok(
    'tray is inert and focus is in the editor',
    geo.trayInert && geo.focusIn,
    JSON.stringify([geo.trayInert, geo.focusIn]),
  );
  await noOverflow('tray editor');
  await pressControl(trayEditor.getByRole('button', { name: 'Cancel' }));
  await trayEditor.waitFor({ state: 'hidden' });
  const back = await page.evaluate(() => ({
    trayInert: document.querySelector('.ce-sheet--tray').hasAttribute('inert'),
    onEdit:
      document.activeElement?.closest('.ce-item') ===
      document.querySelector('.ce-item'),
  }));
  ok(
    'closing it returns focus to the tray item',
    !back.trayInert && back.onEdit,
    JSON.stringify(back),
  );
  await pressControl(page.getByRole('button', { name: 'Open pull request' }));
  await page.locator('[data-copy-editor-notice]').waitFor();
  ok(
    'waiting notice shown after submit',
    (await page.locator('[data-copy-editor-notice]').innerText()).includes(
      'Waiting',
    ),
  );
  const sent = state.submitted.at(-1)?.edits ?? [];
  ok(
    'submit sends both edits',
    sent.length === 2 && sent.every((e) => e.key && e.from && e.to),
    JSON.stringify(sent),
  );
  const link = page.locator('[data-copy-editor-notice] a');
  await link.waitFor({ timeout: 15000 });
  ok(
    'PR link shown',
    (await link.getAttribute('href')) === 'https://example.test/pull/1',
  );
  ok(
    'tray clears after submit',
    (await page.locator('.ce-badge').count()) === 0,
  );
  await noOverflow('notice');
  await pressControl(
    page.locator('.ce-notice').getByRole('button', { name: 'Close' }),
  );
  await pressControl(page.getByRole('button', { name: 'Done' }));
  await door.waitFor();

  // Keyboard path and accessible names (desktop).
  if (!touch) {
    state.submitted.length = 0;
    await door.focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-copy-editor-bar]').waitFor();
    await page.keyboard.press('Alt+ArrowDown');
    const hint = await page.locator('.ce-bar__hint').innerText();
    ok('keyboard walk targets a line', hint.startsWith('home.'), hint);
    await page.keyboard.press('Enter');
    await dialog.waitFor();
    await page.getByLabel('New text').fill('Keyboard edit');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    ok('escape closes the editor', true);
    const names = await page.evaluate(() =>
      [
        ...document.querySelectorAll(
          '.ce-root button, .ce-root textarea, .ce-root [role=dialog], .ce-root [role=region]',
        ),
      ]
        .filter((e) => e.getClientRects().length > 0)
        .map((e) =>
          (
            e.getAttribute('aria-label') ||
            e.textContent ||
            (e.id &&
              document.querySelector(`label[for=${e.id}]`)?.textContent) ||
            ''
          ).trim(),
        )
        .filter((n) => n === ''),
    );
    ok(
      'every control has an accessible name',
      names.length === 0,
      String(names.length),
    );
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    const gone = await page.locator('[data-copy-editor-bar]').count();
    const focusOnDoor = await page.evaluate(() =>
      document.activeElement?.hasAttribute('data-copy-editor-door'),
    );
    ok(
      'escape ends the mode and returns focus to the door',
      gone === 0 && focusOnDoor,
      `${gone} ${focusOnDoor}`,
    );
  }
  await ctx.close();
}

async function runClosed(width) {
  const fx = await startFixture({ bundle, closed: true });
  const ctx = await browser.newContext({ viewport: width.viewport });
  const page = await ctx.newPage();
  await page.goto(fx.base);
  await page.waitForLoadState('networkidle');
  const door = await page.locator('[data-copy-editor-door]').count();
  const root = await page.locator('.ce-root').count();
  const page_ok =
    (await page.locator('#title').innerText()) === 'Plan your week';
  check(
    width.name,
    '404 renders nothing and mounts nothing',
    door === 0 &&
      root === 0 &&
      page_ok &&
      !fx.state.chunkRequests.includes(fx.state.overlayChunk),
    `${door} ${root} ${fx.state.chunkRequests.join()}`,
  );
  await ctx.close();
  fx.close();
}

let failed = false;
try {
  for (const w of WIDTHS) {
    const fx = await startFixture({ bundle });
    try {
      await runWidth(fx.base, fx.state, w);
    } catch (e) {
      failed = true;
      console.log(
        `FAIL [${w.name}] probe threw: ${e.stack.split('\n').slice(0, 4).join(' | ')}`,
      );
    } finally {
      fx.close();
    }
    await runClosed(w);
  }
} finally {
  await browser.close();
}

console.log(
  '\n| Capability | Phone 390x844 | Desktop 1440x900 |\n|---|---|---|',
);
const cell = (v) => (v === undefined ? 'not run' : v ? 'pass' : 'FAIL');
for (const [cap, r] of results)
  console.log(`| ${cap} | ${cell(r.phone)} | ${cell(r.desktop)} |`);
const bad = [...results.values()].some(
  (r) => r.phone === false || r.desktop === false,
);
process.exit(failed || bad ? 1 : 0);
