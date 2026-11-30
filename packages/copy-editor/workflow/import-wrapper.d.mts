import type { CopyHost, SubmittedEdit } from '../src/core/types.ts';

export const BRANCH_PATTERN: RegExp;
export const LIMITS: {
  maxInputChars: number;
  maxEdits: number;
  maxKeyChars: number;
  maxTextChars: number;
};
export class WrapperError extends Error {}
export function safe(value: unknown, max: number): string;
export function childEnv(
  env: Record<string, string | undefined>,
): Record<string, string>;
export function scrubEnv(env: Record<string, string | undefined>): void;
export function parseEdits(
  editsJson: unknown,
  limits?: typeof LIMITS,
): SubmittedEdit[];
export function checkRows(
  edits: SubmittedEdit[],
  host: Pick<CopyHost, 'listStrings' | 'validate'>,
): Promise<void>;
export function prText(input: {
  branch: string;
  actor: string;
  edits: SubmittedEdit[];
}): { title: string; body: string };
export type Runner = (
  cmd: string,
  args: string[],
  env: Record<string, string>,
) => Promise<string>;
export function runImport(opts: {
  editsJson: unknown;
  branch: unknown;
  baseBranch: unknown;
  repo: unknown;
  actor: unknown;
  token: unknown;
  host?: Partial<Pick<CopyHost, 'applyEdits' | 'validate' | 'listStrings'>>;
  importCommand?: string;
  run: Runner;
  env?: Record<string, string | undefined>;
  limits?: typeof LIMITS;
  tmpDir?: string;
}): Promise<{ changed: boolean }>;
