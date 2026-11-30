import type { CopyHost, CopyString } from './types.ts';

export type Rule = (row: CopyString, next: string) => string | null;

/** Literal `{name}` placeholder names in a string, in order, repeats kept. */
export function extractFills(text: string): string[] {
  return [...text.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]!);
}

export function composeRules(...rules: Rule[]): CopyHost['validate'] {
  return (row, next) => {
    const reasons: string[] = [];
    for (const rule of rules) {
      const reason = rule(row, next);
      if (reason !== null) reasons.push(reason);
    }
    return reasons;
  };
}

/** `next` must contain exactly the row's fills; order is free. */
export const placeholderRule: Rule = (row, next) => {
  const want = [...row.fills].sort();
  const got = extractFills(next).sort();
  if (want.length === got.length && want.every((f, i) => f === got[i])) {
    return null;
  }
  return `placeholders must be exactly: ${want.map((f) => `{${f}}`).join(' ') || 'none'}`;
};

/** Documented example only. Not exported from the core entry. */
export const exampleNoEmDashRule: Rule = (_row, next) =>
  next.includes('—') ? 'no em dashes' : null;
