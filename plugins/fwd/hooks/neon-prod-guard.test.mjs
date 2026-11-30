// node --test neon-prod-guard.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('./neon-prod-guard.mjs', import.meta.url));
const run = (fwdJson, payload) => {
  const dir = mkdtempSync(join(tmpdir(), 'neon-hook-'));
  if (fwdJson !== undefined) writeFileSync(join(dir, 'fwd.json'), fwdJson);
  return execFileSync('node', [hook], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: dir, CLAUDE_PROJECT_DIR: '' },
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
};
const call = {
  tool_name: 'mcp__neon__run_sql',
  tool_input: { branch_id: 'br-dev', sql: 'delete from x' },
};

test('an unreadable fwd.json denies every Neon call', () => {
  const out = JSON.parse(run('{ not json', call));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(
    out.hookSpecificOutput.permissionDecisionReason,
    /not a readable JSON object/,
  );
});

test('no fwd.json leaves an unprotected branch free', () => {
  assert.equal(run(undefined, call), '');
});

test('the hook passes the configured read-only computes to the guard', () => {
  const cfg = JSON.stringify({
    neon: {
      protected: { 'br-prod': 'production' },
      readOnlyCompute: { 'br-prod': 'ep-ro' },
    },
  });
  const read = (compute_id) => ({
    tool_name: 'mcp__neon__run_sql',
    tool_input: {
      branch_id: 'br-prod',
      sql: 'select 1',
      ...(compute_id && { compute_id }),
    },
  });
  assert.match(run(cfg, read()), /ep-ro/);
  assert.equal(run(cfg, read('ep-ro')), '');
});

test('the replica rule is per branch: an unmapped protected branch gets the text checks', () => {
  const cfg = JSON.stringify({
    neon: {
      protected: { 'br-prod': 'production', 'br-stg': 'staging' },
      readOnlyCompute: { 'br-prod': 'ep-ro' },
    },
  });
  const sql = (branch_id, text) => ({
    tool_name: 'mcp__neon__run_sql',
    tool_input: { branch_id, sql: text },
  });
  assert.equal(run(cfg, sql('br-stg', 'select 1')), '');
  assert.match(run(cfg, sql('br-stg', 'delete from x')), /one read statement/);
});
