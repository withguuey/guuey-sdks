/**
 * Tests for `guuey deployments` and the pool-package refusal line it and `guuey status` print (guuey#3823).
 *
 * The trailing describe block is the SYNC GUARD pinning this module's hand-written `SharedWorkerPackageWire`
 * mirror against `backend/libs/cli-wire/deploy.ts`, the source cliApi serves it from. It skips where `backend/`
 * is absent (the public mirror, an installed copy): the monorepo is the only place drift can start.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { poolPackageRefusalLine } from '@guuey/config';
import { deploymentsList, poolRefusalLineOf, readSharedWorkerPackage } from './deployments.js';
import { status } from './status.js';
import { parseInterfaceFields } from '../wire-mirror-parse';

vi.mock('../auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth.js')>();
  return { ...actual, requireAuth: vi.fn(() => ({ pat: 'pat-test', expiresAt: '2099-01-01T00:00:00.000Z' })) };
});

vi.mock('../config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config.js')>();
  return {
    ...actual,
    resolveConfig: vi.fn(() => ({ host: 'https://guuey.test', apiUrl: 'https://api.guuey.test', appId: 'app-1' })),
  };
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const COHORT_FLOOR = {
  state: 'refused',
  reason: 'measure/cohort-floor',
  message: 'The shared-worker package build for this deploy failed: x (refused by measure: cohort-floor)',
};
const UNKNOWN = { state: 'refused', reason: 'lost', message: 'The shared-worker package build was lost.' };

describe('readSharedWorkerPackage / poolRefusalLineOf (guuey#3823)', () => {
  it('a known word prints the builder line; an unknown word prints the stored message', () => {
    expect(poolRefusalLineOf({ sharedWorkerPackage: COHORT_FLOOR })).toBe(poolPackageRefusalLine('measure/cohort-floor'));
    expect(poolRefusalLineOf({ sharedWorkerPackage: UNKNOWN })).toBe(UNKNOWN.message);
  });

  it('N-1: an older server (no field), null and anything malformed print nothing', () => {
    expect(poolRefusalLineOf({})).toBeNull();
    for (const value of [
      null,
      'refused',
      {},
      { state: 'ok', reason: 'lost', message: 'x' },
      { state: 'refused', reason: 'Not A Word', message: 'x' },
      { state: 'refused', reason: 'lost', message: '' },
      { state: 'refused', reason: 'lost' },
    ]) {
      expect(readSharedWorkerPackage(value)).toBeNull();
      expect(poolRefusalLineOf({ sharedWorkerPackage: value })).toBeNull();
    }
  });
});

describe('guuey deployments list: the refusal line', () => {
  let logs: string[];

  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const row = (buildNumber: number, extra: Record<string, unknown> = {}) => ({
    buildNumber,
    status: 'live',
    size: 'small',
    createdAt: '2026-12-05T00:00:00.000Z',
    deployedBy: 'u',
    ...extra,
  });

  it('prints one line under the table for each refused build, and nothing for the others', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, {
        deployments: [row(3, { sharedWorkerPackage: COHORT_FLOOR }), row(2, { sharedWorkerPackage: UNKNOWN }), row(1)],
      }),
    );
    await deploymentsList({});
    const printed = logs.join('\n');
    expect(printed).toContain(`Build #3: ${poolPackageRefusalLine('measure/cohort-floor')}`);
    expect(printed).toContain(`Build #2: ${UNKNOWN.message}`);
    expect(printed).not.toContain('Build #1:');
  });

  it('N-1: an older server sends no field, so nothing new is printed', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, { deployments: [row(1)] }));
    await deploymentsList({});
    expect(logs.join('\n')).not.toContain('Build #');
  });
});

describe('guuey deployments list: a refused call says why', () => {
  afterEach(() => vi.restoreAllMocks());

  const refusedWith = async (response: Response): Promise<string> => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    await expect(deploymentsList({})).rejects.toThrow('exit 1');
    return errors.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
  };

  it("prints the API's code and message, never [object Object]", async () => {
    const said = await refusedWith(jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'Sign in again.' } }));
    expect(said).toContain('UNAUTHENTICATED: Sign in again.');
    expect(said).not.toContain('[object Object]');
  });

  it("names both possibilities on the app door's 404", async () => {
    const said = await refusedWith(jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'App not found' } }));
    expect(said).toContain('App app-1 was not found, or this account is not allowed to see the deployments of it.');
  });

  it('falls back to the status when the answer is not JSON', async () => {
    expect(await refusedWith(new Response('<html>', { status: 503 }))).toContain('Failed: HTTP 503');
  });
});

describe('guuey status: the current build carries the refusal line', () => {
  let logs: string[];

  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  });
  afterEach(() => vi.restoreAllMocks());

  function routes(deployments: unknown): void {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/apps/app-1')) {
        return jsonResponse(200, { app: { name: 'A', deploymentStatus: 'live', currentBuildNumber: 7 } });
      }
      if (url.endsWith('/apps/app-1/deployments')) return jsonResponse(200, deployments);
      return jsonResponse(404, {});
    });
  }

  it('prints the line under the build when the current build was refused', async () => {
    routes({ deployments: [{ buildNumber: 7, sharedWorkerPackage: COHORT_FLOOR }] });
    await status();
    expect(logs.join('\n')).toContain(`  Pool:    ${poolPackageRefusalLine('measure/cohort-floor')}`);
  });

  it('prints nothing new when the current build carries no refusal (or the server is older)', async () => {
    routes({ deployments: [{ buildNumber: 7 }, { buildNumber: 6, sharedWorkerPackage: COHORT_FLOOR }] });
    await status();
    expect(logs.join('\n')).not.toContain('Pool:');
  });
});

// ─────────────────────────────────────────────────────────────────────
// SYNC GUARD: the `SharedWorkerPackageWire` mirror vs. `backend/libs/cli-wire/deploy.ts`.
// ─────────────────────────────────────────────────────────────────────

function repoPath(relativeToThisFile: string): string {
  return fileURLToPath(new URL(relativeToThisFile, import.meta.url));
}

const WIRE_DEPLOY = repoPath('../../../../../backend/libs/cli-wire/deploy.ts');
const CLI_DEPLOYMENTS = repoPath('./deployments.ts');

describe.skipIf(!existsSync(WIRE_DEPLOY))('deployments wire mirror: sync guard against @guuey-private/cli-wire', () => {
  const read = (path: string): string => readFileSync(path, 'utf8');

  it('SharedWorkerPackageWire declares exactly the wire fields, with the same optionality', () => {
    expect(parseInterfaceFields(read(CLI_DEPLOYMENTS), 'SharedWorkerPackageWire')).toEqual(
      parseInterfaceFields(read(WIRE_DEPLOY), 'SharedWorkerPackageWire'),
    );
  });

  it('the closed-word pattern is the same literal on both sides', () => {
    const pattern = (source: string): string | undefined => /const WIRE_REASON_PATTERN = (\/.+\/);/.exec(source)?.[1];
    expect(pattern(read(CLI_DEPLOYMENTS))).toBe(pattern(read(WIRE_DEPLOY)));
    expect(pattern(read(CLI_DEPLOYMENTS))).toBeDefined();
  });
});
