/* global document, window */
/* eslint-disable no-console -- a probe reports on stdout */
// The phone and desktop probe for the copy-editor UI. Dev-only; CI does not run it.
//
//   E2E_ESBUILD=/path/to/esbuild E2E_REACT_MODULES=/path/to/node_modules \
//   E2E_PLAYWRIGHT=/path/to/playwright node packages/copy-editor/e2e/probe.mjs
//
// It starts the fixture host app and a stub server, drives a real Chromium at 390x844 (touch) and
// 1440x900 (mouse), prints a PASS or FAIL line per check, then a capability table. It exits 1 when
// any check fails and 2 when it cannot run. The committed parity table is in the package README,
// under "Phone and desktop parity"; update it when a check here changes.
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
  // Any page error or console error or warning fails the run (React key warnings included).
  const problems = [];
  page.on('pageerror', (e) => problems.push(`pageerror ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning')
      problems.push(`${m.type()} ${m.text()}`);
  });
  const ok = (cap, v, saw) => check(name, cap, v, saw);
  // The queue as storage holds it, not as a button label says it.
  const queued = () =>
    page.evaluate(() => {
      const raw = window.localStorage.getItem('fixture:copy-edits:v1');
      return raw ? Object.keys(JSON.parse(raw).edits ?? {}) : [];
    });
  const queueIs = async (cap, n) => {
    const q = await queued();
    ok(cap, q.length === n, `${q.length} ${q.join()}`);
  };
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
  ok('door shows when the rows load', await door.isVisible());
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
  ok(
    'editor opens on the line',
    (await page.getByLabel('New text').inputValue()) ===
      ROWS.find((r) => r.key === 'home.title').text,
  );
  await tapTargets('editor');
  await noOverflow('editor');
  const field = page.getByLabel('New text');
  await field.fill('Plan your month');
  await pressControl(page.getByRole('button', { name: 'Save edit' }));
  await dialog.waitFor({ state: 'hidden' });
  await queueIs('plain edit saved and queued', 1);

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
  await queueIs('placeholder edit saved', 2);

  // Reverting a queued edit to the original text removes it; it never queues a no-op.
  await open('#body');
  await field.fill('Short body');
  await pressControl(page.getByRole('button', { name: 'Save edit' }));
  await dialog.waitFor({ state: 'hidden' });
  const three = (await queued()).length === 3;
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
  await queueIs('revert removes the queued edit', 2);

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

  // A dirty draft is never dropped silently: Cancel, the scrim and Esc all ask first.
  const asks = page.getByText('Discard changes?');
  const draft = page.getByLabel('New text');
  await draft.fill('Unsaved words');
  await pressControl(page.getByRole('button', { name: 'Cancel' }));
  await asks.waitFor();
  ok(
    'cancel on a dirty draft asks instead of closing',
    (await dialog.count()) === 1,
  );
  await pressControl(page.getByRole('button', { name: 'Keep editing' }));
  await asks.waitFor({ state: 'hidden' });
  ok(
    'keep editing returns to the draft untouched',
    (await draft.inputValue()) === 'Unsaved words' &&
      (await draft.evaluate((el) => el === document.activeElement)),
  );
  const corner = { x: 4, y: 4 };
  if (touch) await page.touchscreen.tap(corner.x, corner.y);
  else await page.mouse.click(corner.x, corner.y);
  await asks.waitFor();
  ok(
    'scrim click on a dirty draft asks instead of closing',
    (await dialog.count()) === 1,
  );
  await page.keyboard.press('Escape');
  await asks.waitFor({ state: 'hidden' });
  await page.keyboard.press('Escape');
  await asks.waitFor();
  ok(
    'escape on a dirty draft asks, and again keeps editing',
    (await dialog.count()) === 1,
  );
  await queueIs('nothing was queued by the prompts', 2);
  await pressControl(page.getByRole('button', { name: 'Discard' }));
  await dialog.waitFor({ state: 'hidden' });
  await queueIs('discard drops the draft and queues nothing', 2);

  // Reload keeps the queue.
  await page.reload();
  await door.waitFor();
  const badge = await page.locator('.ce-badge').innerText();
  ok(
    'queued edits restored after reload',
    badge === '2' && (await queued()).length === 2,
    badge,
  );

  // Tray and submit.
  await pressControl(door);
  await pressControl(page.locator('[data-copy-editor-tray-button]'));
  await page.getByRole('dialog', { name: 'Pending edits (2)' }).waitFor();
  const items = await page.locator('.ce-item').count();
  ok('tray lists pending edits', items === 2, String(items));
  await tapTargets('tray');
  await noOverflow('tray');
  const trayBox = await page.evaluate(() => {
    const r = document.querySelector('.ce-sheet--tray').getBoundingClientRect();
    return {
      r: [r.left, r.top, r.right, r.bottom].map(Math.round),
      vw: window.innerWidth,
      vh: window.innerHeight,
    };
  });
  const [tl, tt, tr, tb] = trayBox.r;
  ok(
    touch
      ? 'tray is a bottom sheet on a phone'
      : 'tray sits inside the viewport on desktop',
    touch
      ? tl === 0 && tr === trayBox.vw && Math.abs(tb - trayBox.vh) < 2
      : tl >= 0 && tt >= 0 && tr <= trayBox.vw && tb <= trayBox.vh,
    JSON.stringify(trayBox),
  );
  // An editor opened from the tray has a defined place, the tray waits under it, focus comes back.
  const first = page.locator('.ce-item').first();
  const firstKey = await first.locator('.ce-key').innerText();
  const editBtn = first.getByRole('button', { name: 'Edit copy' });
  ok(
    'tray Edit and Remove names include the item',
    (await editBtn.getAttribute('aria-label')) === null &&
      (await editBtn.innerText()).includes(firstKey) &&
      (
        await first.getByRole('button', { name: 'Remove edit' }).innerText()
      ).includes(firstKey),
  );
  await pressControl(editBtn);
  const trayEditor = page.locator('.ce-sheet--editor');
  await trayEditor.waitFor();
  const geo = await page.evaluate(() => {
    const d = document.querySelector('.ce-sheet--editor');
    const r = d.getBoundingClientRect();
    const tray = document.querySelector('.ce-sheet--tray');
    return {
      r: [r.left, r.top, r.right, r.bottom],
      vw: window.innerWidth,
      vh: window.innerHeight,
      trayInert: tray.hasAttribute('inert'),
      focusIn: d.contains(document.activeElement),
    };
  });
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
  // Clear all asks first; Cancel keeps the queue, Clear empties it.
  const traySheet = page.locator('.ce-sheet--tray');
  await pressControl(traySheet.getByRole('button', { name: 'Clear all' }));
  await page.getByText('Clear every edit?').waitFor();
  await pressControl(traySheet.getByRole('button', { name: 'Cancel' }));
  await page.getByText('Clear every edit?').waitFor({ state: 'hidden' });
  await queueIs('clear all asks, and cancel keeps the queue', 2);
  await pressControl(
    traySheet.getByRole('button', { name: 'Open pull request' }),
  );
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
    (await link.getAttribute('href')) ===
      'https://github.com/example/site/pull/1',
  );
  ok(
    'tray clears after submit',
    (await page.locator('.ce-badge').count()) === 0 &&
      (await queued()).length === 0,
  );
  await noOverflow('notice');
  await pressControl(
    page.locator('.ce-notice').getByRole('button', { name: 'Close' }),
  );
  await pressControl(page.getByRole('button', { name: 'Done' }));
  await door.waitFor();

  // Keyboard walk and accessible names (desktop). A phone targets by tap and opens by a second tap,
  // which the checks above cover; the keyboard reaches the same editor and the same save.
  if (!touch) {
    state.submitted.length = 0;
    await door.focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-copy-editor-bar]').waitFor();
    await page.keyboard.press('Alt+ArrowDown');
    const hint = await page.locator('.ce-bar__hint').innerText();
    ok('keyboard walk targets a line', hint.startsWith('home.'), hint);
    ok(
      'targeting is announced once, in a polite live region',
      (await page.locator('.ce-sr[role=status]').innerText()) === hint &&
        (await page.locator('.ce-bar__hint[role]').count()) === 0,
    );
    await page.keyboard.press('Enter');
    await dialog.waitFor();
    await page.getByLabel('New text').fill('Keyboard edit');
    await page.keyboard.press('Escape');
    await page.getByText('Discard changes?').waitFor();
    ok('escape on a dirty draft asks first', (await dialog.count()) === 1);
    await page.keyboard.press('Escape');
    await page.getByText('Discard changes?').waitFor({ state: 'hidden' });
    ok(
      'a second escape keeps editing',
      (await page.getByLabel('New text').inputValue()) === 'Keyboard edit',
    );
    const save = page.getByRole('button', { name: 'Save edit' });
    await save.focus();
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    await queueIs('keyboard save queues the edit', 1);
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
  } else {
    await pressControl(door);
    await page.locator('[data-copy-editor-bar]').waitFor();
    await open('#title');
    await field.fill('Ladder edit');
    await pressControl(page.getByRole('button', { name: 'Save edit' }));
    await dialog.waitFor({ state: 'hidden' });
    await queueIs('phone setup for the escape ladder', 1);
  }

  // The full Esc ladder: editor, then tray, then target, then the mode. State asserted each press.
  await page.keyboard.press('Alt+ArrowDown');
  const prompt = await page.locator('.ce-bar__hint').innerText();
  const trayDialog = page.getByRole('dialog', { name: 'Pending edits (1)' });
  await pressControl(page.locator('[data-copy-editor-tray-button]'));
  await trayDialog.waitFor();
  await pressControl(
    page.locator('.ce-item').first().getByRole('button', { name: 'Edit copy' }),
  );
  await page.locator('.ce-sheet--editor').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.ce-sheet--editor').waitFor({ state: 'hidden' });
  ok(
    'esc 1 closes the editor and leaves the tray',
    (await trayDialog.count()) === 1,
  );
  await page.keyboard.press('Escape');
  await trayDialog.waitFor({ state: 'hidden' });
  ok(
    'esc 2 closes the tray and keeps the target',
    prompt.startsWith('home.') &&
      (await page.locator('.ce-bar__hint').innerText()) === prompt,
    prompt,
  );
  await page.keyboard.press('Escape');
  ok(
    'esc 3 drops the target and keeps the mode',
    (await page.locator('.ce-bar__hint').innerText()) ===
      'Pick a line of text' &&
      (await page.locator('[data-copy-editor-bar]').count()) === 1,
  );
  await page.keyboard.press('Escape');
  await page.locator('[data-copy-editor-bar]').waitFor({ state: 'detached' });
  ok(
    'esc 4 ends the mode and returns focus to the door',
    await page.evaluate(() =>
      document.activeElement?.hasAttribute('data-copy-editor-door'),
    ),
  );
  ok(
    'no page errors or console warnings',
    problems.length === 0,
    problems.join(' | '),
  );
  await ctx.close();
}

/** The rows route fails in a way that is not a working page: the host page must stay as it was. */
async function runRows(width, mode) {
  const fx = await startFixture({ bundle, rows: mode });
  const ctx = await browser.newContext({
    viewport: width.viewport,
    hasTouch: width.touch,
    isMobile: width.touch,
  });
  const page = await ctx.newPage();
  await page.goto(fx.base);
  if (mode === 'hang') await page.waitForTimeout(1500);
  else await page.waitForLoadState('networkidle');
  const door = await page.locator('[data-copy-editor-door]').count();
  const root = await page.locator('.ce-root').count();
  const page_ok =
    (await page.locator('#title').innerText()) === 'Plan your week' &&
    (await page.locator('[inert]').count()) === 0;
  check(
    width.name,
    mode === 'ok'
      ? 'rows ok'
      : `rows ${mode} renders children only and mounts nothing`,
    door === 0 &&
      root === 0 &&
      page_ok &&
      !fx.state.chunkRequests.includes(fx.state.overlayChunk),
    `${door} ${root} ${fx.state.chunkRequests.join()}`,
  );
  await ctx.close();
  fx.close();
}

/**
 * Failure scenarios of the overlay chunk and of storage. Each expects its own console noise, so the
 * main run's error collection does not apply here; the page must still keep working.
 */
async function runFailures(width) {
  const name = width.name;
  const make = async (setup) => {
    const fx = await startFixture({ bundle });
    const ctx = await browser.newContext({
      viewport: width.viewport,
      hasTouch: width.touch,
      isMobile: width.touch,
    });
    if (setup?.init) await ctx.addInitScript(setup.init);
    const page = await ctx.newPage();
    const press = (loc) => (width.touch ? loc.tap() : loc.click());
    await page.goto(fx.base);
    const door = page.locator('[data-copy-editor-door]');
    await door.waitFor({ timeout: 10000 });
    return { fx, ctx, page, press, door };
  };
  const pageUsable = (page) =>
    page.evaluate(
      () =>
        document.getElementById('title').textContent === 'Plan your week' &&
        document.querySelectorAll('[inert]').length === 0,
    );
  const finish = async ({ fx, ctx }) => {
    await ctx.close();
    fx.close();
  };

  // The overlay chunk throws when it renders.
  {
    const s = await make();
    await s.page.route(`**${s.fx.state.overlayChunk}`, (r) =>
      r.fulfill({
        contentType: 'text/javascript',
        body: 'export default function () { throw new Error("boom"); }',
      }),
    );
    await s.press(s.door);
    await s.page
      .getByRole('alert')
      .getByText('The editor did not load')
      .waitFor();
    check(
      name,
      'a throwing overlay still renders the page and shows a retry',
      (await pageUsable(s.page)) &&
        (await s.page.getByRole('button', { name: 'Retry' }).count()) === 1 &&
        (await s.door.count()) === 0,
      `${await pageUsable(s.page)} ${await s.page.getByRole('button', { name: 'Retry' }).count()} ${await s.door.count()}`,
    );
    await finish(s);
  }

  // The overlay chunk is rejected, then a retry loads it.
  {
    const s = await make();
    await s.page.route(`**${s.fx.state.overlayChunk}`, (r) => r.abort());
    await s.press(s.door);
    await s.page
      .getByRole('alert')
      .getByText('The editor did not load')
      .waitFor();
    const usable = await pageUsable(s.page);
    await s.page.unroute(`**${s.fx.state.overlayChunk}`);
    await s.press(s.page.getByRole('button', { name: 'Retry' }));
    await s.door.waitFor({ timeout: 10000 });
    await s.press(s.door);
    await s.page.locator('[data-copy-editor-bar]').waitFor({ timeout: 10000 });
    check(
      name,
      'a rejected overlay chunk shows a retry that reloads into a working editor',
      usable && (await s.page.getByRole('alert').count()) === 0,
    );
    await finish(s);
  }

  // The overlay chunk never answers: the page stays as it was.
  {
    const s = await make();
    await s.page.route(`**${s.fx.state.overlayChunk}`, () => undefined);
    await s.press(s.door);
    await s.page.waitForTimeout(1500);
    check(
      name,
      'a hung overlay chunk leaves the page usable',
      (await pageUsable(s.page)) &&
        (await s.page.locator('[data-copy-editor-bar]').count()) === 0,
    );
    await finish(s);
  }

  // Storage that refuses writes: the warning shows at once, in the bar and in the tray.
  {
    const s = await make({
      init: () => {
        Storage.prototype.setItem = () => {
          throw new Error('quota');
        };
      },
    });
    await s.press(s.door);
    await s.page.locator('[data-copy-editor-bar]').waitFor();
    const dialog = s.page.getByRole('dialog');
    const press = async (sel) => {
      const p = await textPoint(s.page, sel);
      if (width.touch) await s.page.touchscreen.tap(p.x, p.y);
      else await s.page.mouse.click(p.x, p.y);
    };
    await press('#title');
    if (width.touch && (await dialog.count()) === 0) await press('#title');
    await dialog.waitFor();
    await s.page.getByLabel('New text').fill('Unsaved edit');
    await s.press(s.page.getByRole('button', { name: 'Save edit' }));
    await dialog.waitFor({ state: 'hidden' });
    const bar = await s.page
      .locator('.ce-bar__hint')
      .getByText('Edits are not saved in this browser')
      .count();
    await s.press(s.page.locator('[data-copy-editor-tray-button]'));
    await s.page.getByRole('dialog', { name: 'Pending edits (1)' }).waitFor();
    const tray = await s.page
      .locator('.ce-sheet--tray [role=alert]')
      .getByText('Edits are not saved in this browser')
      .count();
    check(
      name,
      'a failed save warns in the bar and the tray',
      bar === 1 && tray === 1,
      `${bar} ${tray}`,
    );
    // Clear all confirms, then empties the queue (held in memory here).
    const sheet = s.page.locator('.ce-sheet--tray');
    await s.press(sheet.getByRole('button', { name: 'Clear all' }));
    const asked = await s.page.getByText('Clear every edit?').count();
    await s.press(sheet.getByRole('button', { name: 'Clear all' }));
    await s.page.getByText('No pending edits').waitFor();
    check(
      name,
      'clear all confirms and then empties the tray',
      asked === 1 && (await s.page.locator('.ce-item').count()) === 0,
    );
    await finish(s);
  }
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
    for (const mode of ['404', '500', 'hang']) await runRows(w, mode);
    try {
      await runFailures(w);
    } catch (e) {
      failed = true;
      console.log(
        `FAIL [${w.name}] failure scenarios threw: ${e.stack.split('\n').slice(0, 4).join(' | ')}`,
      );
    }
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
