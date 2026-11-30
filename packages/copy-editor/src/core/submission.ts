import type { CopyHost, CopyString, SubmittedEdit } from './types.ts';

export function parseSubmission(
  body: string,
  maxBytes: number,
):
  | { ok: true; edits: SubmittedEdit[] }
  | { ok: false; status: 400 | 413; reason: string } {
  if (new TextEncoder().encode(body).length > maxBytes) {
    return { ok: false, status: 413, reason: 'body too large' };
  }
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return { ok: false, status: 400, reason: 'body is not JSON' };
  }
  const list =
    typeof data === 'object' && data !== null && 'edits' in data
      ? data.edits
      : undefined;
  if (!Array.isArray(list)) {
    return { ok: false, status: 400, reason: 'edits must be an array' };
  }
  const seen = new Set<string>();
  const edits: SubmittedEdit[] = [];
  for (const item of list as unknown[]) {
    const e = item as Partial<Record<keyof SubmittedEdit, unknown>> | null;
    if (
      typeof e !== 'object' ||
      e === null ||
      typeof e.key !== 'string' ||
      typeof e.from !== 'string' ||
      typeof e.to !== 'string'
    ) {
      return { ok: false, status: 400, reason: 'malformed edit' };
    }
    if (seen.has(e.key)) {
      return { ok: false, status: 400, reason: 'duplicate key' };
    }
    seen.add(e.key);
    edits.push({ key: e.key, from: e.from, to: e.to });
  }
  return { ok: true, edits };
}

export function checkEdits(
  edits: SubmittedEdit[],
  rows: Map<string, CopyString>,
  validate: CopyHost['validate'],
):
  | { ok: true }
  | {
      ok: false;
      status: 400 | 404 | 409 | 422;
      key: string;
      reasons: string[];
    } {
  const seen = new Set<string>();
  for (const edit of edits) {
    if (seen.has(edit.key)) {
      return {
        ok: false,
        status: 400,
        key: edit.key,
        reasons: ['duplicate key'],
      };
    }
    seen.add(edit.key);
  }
  for (const edit of edits) {
    const row = rows.get(edit.key);
    if (!row) {
      return {
        ok: false,
        status: 404,
        key: edit.key,
        reasons: ['unknown key'],
      };
    }
    if (row.readOnly) {
      return {
        ok: false,
        status: 422,
        key: edit.key,
        reasons: [row.readOnlyReason ?? 'read-only'],
      };
    }
    if (edit.from !== row.text) {
      return { ok: false, status: 409, key: edit.key, reasons: ['stale edit'] };
    }
    if (edit.to === edit.from) {
      return { ok: false, status: 422, key: edit.key, reasons: ['no change'] };
    }
    const reasons = validate(row, edit.to);
    if (reasons.length > 0) {
      return { ok: false, status: 422, key: edit.key, reasons };
    }
  }
  return { ok: true };
}
