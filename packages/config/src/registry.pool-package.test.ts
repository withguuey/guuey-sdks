/**
 * guuey#3823: the builder's line for a pool-package build refusal, one source for the CLI and the console, and the cohort
 * floor it names, pinned equal to runtime's WORKER_IMAGE_MIN_GUUEY_COHORT. That pin reads a file OUTSIDE oss/ and skips
 * where the monorepo is absent (the public mirror, an installed copy): the monorepo is the only place drift can start.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  POOL_MIN_GUUEY_COHORT,
  POOL_PACKAGE_REFUSAL_PREFIX,
  poolPackageRefusalLine,
  poolPackageRefusalText,
} from './registry.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER_POD = join(here, '..', '..', '..', '..', 'backend', 'services', 'deploy-controller', 'src', 'execution', 'worker-pod.ts');

describe('poolPackageRefusalLine', () => {
  it('names the cohort floor for both of its words (the pusher at build, runtime at serve)', () => {
    for (const reason of ['measure/cohort-floor', 'cohort-floor']) {
      const line = poolPackageRefusalLine(reason);
      expect(line).not.toBeNull();
      expect(line!.startsWith(POOL_PACKAGE_REFUSAL_PREFIX)).toBe(true);
      expect(line).toContain(`guuey's worker pool needs ${POOL_MIN_GUUEY_COHORT} or later`);
      expect(line).toContain('Update every @guuey/* package your app lists to the same version');
    }
  });

  it('has no line for any other word', () => {
    for (const reason of ['measure', 'measure/framework', 'build-failed', 'lost', 'sdk-unsupported', '']) {
      expect(poolPackageRefusalLine(reason)).toBeNull();
    }
  });

  it('carries no app id or path', () => {
    const line = poolPackageRefusalLine('measure/cohort-floor')!;
    expect(line).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(line).not.toMatch(/\/(?:Users|tmp|home|worker)\//);
  });
});

describe('poolPackageRefusalText', () => {
  it('a known word shows its line; an unknown word shows the stored message as written', () => {
    expect(poolPackageRefusalText({ reason: 'measure/cohort-floor', message: 'stored words' })).toBe(
      poolPackageRefusalLine('measure/cohort-floor'),
    );
    expect(poolPackageRefusalText({ reason: 'build-failed', message: 'The shared-worker package build failed: x' })).toBe(
      'The shared-worker package build failed: x',
    );
  });
});

describe.skipIf(!existsSync(WORKER_POD))('POOL_MIN_GUUEY_COHORT: sync guard against runtime', () => {
  it("equals the deploy-controller's WORKER_IMAGE_MIN_GUUEY_COHORT", () => {
    const m = /export const WORKER_IMAGE_MIN_GUUEY_COHORT = '([^']+)';/.exec(readFileSync(WORKER_POD, 'utf8'));
    expect(m?.[1]).toBe(POOL_MIN_GUUEY_COHORT);
  });
});
