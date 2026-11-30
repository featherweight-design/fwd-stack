import type { CopyHost, SubmittedEdit } from '../src/core/types.ts';

export const BRANCH_PATTERN: RegExp;
export type Limits = {
  maxInputChars: number;
  maxEdits: number;
  maxKeyChars: number;
  maxTextChars: number;
  maxPatchBytes: number;
  maxFiles: number;
  timeoutMs: number;
  maxStdoutBytes: number;
};
export const LIMITS: Limits;
export class WrapperError extends Error {}
export type Env = Record<string, string | undefined>;
export type Runner = (
  cmd: string,
  args: string[],
  env: Record<string, string>,
  options?: { strict?: boolean },
) => Promise<string>;
export type WrapperHost = Pick<
  CopyHost,
  'listStrings' | 'validate' | 'applyEdits'
>;

export function safe(value: unknown, max: number): string;
export function childEnv(env: Env): Record<string, string>;
export function checkKey(key: unknown, limits?: Limits): void;
export function parseEdits(
  editsJson: unknown,
  limits?: Limits,
): SubmittedEdit[];
export function checkRows(
  edits: SubmittedEdit[],
  host: Pick<CopyHost, 'listStrings' | 'validate'>,
): Promise<void>;
export function loadHost(
  modulePath: unknown,
  importer?: (url: string) => Promise<unknown>,
): Promise<WrapperHost>;
export function prText(input: {
  branch: string;
  actor: string;
  edits: SubmittedEdit[];
  files?: string[];
  added?: number;
  removed?: number;
}): { title: string; body: string };
export function parseCopyPaths(value: unknown): RegExp[];
export function pathAllowed(path: string, globs: RegExp[]): boolean;
export function parsePatch(
  text: unknown,
  copyPaths: unknown,
  limits?: Limits,
): string[];
export function parsePatchDetailed(
  text: unknown,
  copyPaths: unknown,
  limits?: Limits,
): { paths: string[]; added: number; removed: number };
export function runImportStep(opts: {
  editsJson: unknown;
  branch: unknown;
  baseBranch: unknown;
  copyPaths: unknown;
  patchOut: unknown;
  host: Partial<WrapperHost>;
  run: Runner;
  env?: Env;
  limits?: Limits;
}): Promise<{ changed: boolean }>;
export function runPublishStep(opts: {
  editsJson: unknown;
  branch: unknown;
  baseBranch: unknown;
  repo: unknown;
  actor: unknown;
  token: unknown;
  copyPaths: unknown;
  patchFile: unknown;
  cwd?: string;
  run: Runner;
  env?: Env;
  limits?: Limits;
}): Promise<{ changed: boolean }>;
export function execRunner(options?: {
  timeoutMs?: number;
  maxStdoutBytes?: number;
  cwd?: string;
}): Runner;
