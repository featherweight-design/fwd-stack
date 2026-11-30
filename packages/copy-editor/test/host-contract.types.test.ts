import { test } from 'node:test';
import type { CopyHost } from '../src/core/types.ts';
import { makeHost } from './server-helpers.ts';

// Type-level: `environment` has no default. `pnpm typecheck` fails if the
// `@ts-expect-error` below stops being an error, i.e. if the field becomes optional.
const { environment: _environment, ...withoutEnvironment } = makeHost();

// @ts-expect-error a CopyHost without `environment` must not typecheck
export const missing: CopyHost = withoutEnvironment;

test('a CopyHost needs an explicit environment (checked by typecheck)', () => {
  // Runtime no-op: the proof is the compile-time error above.
});
