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
