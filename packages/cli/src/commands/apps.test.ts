/**
 * `guuey apps access|publish|unpublish` — flag parsing → request-shape
 * coverage (M2-B Task 4).
 *
 * `apps.ts` builds its own `apiRequest(method, path, body)` from
 * `requireAuth()` + `resolveConfig()` + `fetch` (unlike `mcp.ts`/`deploy.ts`,
 * which take an injected `api` dependency) — so these tests mock `../auth`
 * and `../config` for the auth/base-URL inputs and spy on `globalThis.fetch`
 * for the wire-level assertions, reading `(url, init)` back into the same
 * `{ method, path, body }` shape the request builder produces.
 *
 * The trailing describe block is the SYNC GUARD pinning this module's
 * hand-written brand-asset wire mirrors (guuey#138) against
 * `backend/libs/cli-wire/brand-assets.ts` — the single source cliApi serves
 * those shapes from. Read `../wire-mirror-parse.ts`'s header for why the CLI
 * mirrors instead of importing (published npm package, private source
 * package).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import {
  appsAccess,
  appsByoUserErase,
  appsByoUserExport,
  byoUserExportPath,
  appsDelete,
  appsGet,
  appsList,
  appsListRow,
  appsPublish,
  appsRecover,
  appsUnpublish,
  appsUpdate,
  buildUpdateAppBody,
  homeModeOf,
  oidcRelayRedirectUri,
  type UpdateAppRequest,
} from './apps.js';
import { resolveConfig } from '../config.js';
import { parseInterfaceFields, parseStringConstant, parseStringLiterals } from '../wire-mirror-parse';

vi.mock('../auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth.js')>();
  return {
    ...actual,
    requireAuth: vi.fn(() => ({
      pat: 'pat-test',
      expiresAt: '2099-01-01T00:00:00.000Z',
    })),
  };
});

vi.mock('../config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config.js')>();
  return {
    ...actual,
    resolveConfig: vi.fn(() => ({
      host: 'https://guuey.test',
      apiUrl: 'https://api.guuey.test',
    })),
  };
});

/** Thrown by the process.exit mock so execution stops like the real thing. */
class ExitSignal extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

interface CapturedRequest {
  method: string;
  path: string;
  body: unknown;
}

/**
 * Reads the most recent `fetch(url, init)` call back into wire-request shape.
 * `path` includes the query string (`pathname + search`) — empty for every
 * existing query-less caller here, load-bearing for `appsByoUserErase`'s
 * `--status` GET (`?sub=…`).
 */
function lastRequest(fetchSpy: MockInstance<typeof fetch>): CapturedRequest {
  if (fetchSpy.mock.calls.length === 0) throw new Error('fetch was not called');
  return requestAt(fetchSpy, fetchSpy.mock.calls.length - 1);
}

/**
 * Same decoding for the `index`-th call — the brand-asset upload pipeline
 * (guuey#138) makes three calls per file, so its cases assert each one. NOT
 * for the raw S3 PUT leg: its body is the file bytes, not JSON, so those
 * cases read `fetchSpy.mock.calls[i]` directly.
 */
function requestAt(fetchSpy: MockInstance<typeof fetch>, index: number): CapturedRequest {
  const call = fetchSpy.mock.calls[index];
  if (!call) throw new Error(`fetch call ${index} was not made`);
  const [url, init] = call;
  const parsed = new URL(String(url));
  return {
    method: String(init?.method),
    path: parsed.pathname + parsed.search,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  };
}

// Regression coverage for S5: the cliApi wire field is `displayName`
// (`backend/amplify/functions/cliApi/handlers/apps.ts#AppWire`), not
// `name` — reading `.name` rendered an empty Name column in `guuey apps
// list` even though the API call succeeded.
describe('appsListRow', () => {
  it('maps the Name column from displayName (not the nonexistent `name` field)', () => {
    expect(
      appsListRow({
        id: 'app-1',
        status: 'active',
        displayName: 'Todo',
        createdAt: '2026-07-01T00:00:00.000Z',
      }),
    ).toEqual({
      ID: 'app-1',
      Name: 'Todo',
        Status: 'active',
      Trial: '-',
      Created: '2026-07-01',
    });
  });

  it('prints the trial column (guuey#250): end date while active, EXPIRED + paused past it, `-` off-trial', () => {
    const base = { id: 'app-1', status: 'active' as const, displayName: 'Todo', createdAt: '2026-07-01T00:00:00.000Z' };
    expect(
      appsListRow({
        ...base,
        trial: { startedAt: '2026-08-18T00:00:00.000Z', endsAt: '2026-08-25T00:00:00.000Z', status: 'active' },
      }).Trial,
    ).toBe('ends 2026-08-25');
    expect(
      appsListRow({
        ...base,
        trial: { startedAt: '2026-08-01T00:00:00.000Z', endsAt: '2026-08-08T00:00:00.000Z', status: 'expired' },
      }).Trial,
    ).toBe('EXPIRED 2026-08-08 — paused until a plan is chosen');
    expect(appsListRow({ ...base, trial: null }).Trial).toBe('-');
  });
});

describe('appsList', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  let logSpy: MockInstance<typeof console.log>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitSignal(typeof code === 'number' ? code : undefined);
    });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints displayName under the Name column end-to-end', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          apps: [
            {
              id: 'app-1',
              displayName: 'Todo',
              createdAt: '2026-07-01T00:00:00.000Z',
            },
          ],
        }),
        { status: 200 },
      ),
    );

    await appsList({});

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('Todo');
  });
});

// guuey#134: the agent endpoint URL used to be printed exactly once (by
// `guuey deploy`) — `apps get` now surfaces the live deployment's
// endpointUrl, best-effort (a failed history read must never fail the
// command).
describe('appsGet endpoint discovery', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  let logSpy: MockInstance<typeof console.log>;

  const APP = { id: 'app-1', displayName: 'Todo', createdAt: '2026-07-01T00:00:00.000Z' };

  /** First call = GET /apps/:id; second = GET /apps/:id/deployments. */
  function mockAppThenDeployments(deploymentsResponse: Response): void {
    fetchSpy
      .mockResolvedValueOnce(new Response(JSON.stringify({ app: APP }), { status: 200 }))
      .mockResolvedValueOnce(deploymentsResponse);
  }

  beforeEach(() => {
    // Any call a case does not answer itself (the provider-keys read, guuey#2412) gets an old server's
    // unknown-route 404, so the Keys line is not drawn and the case reads only what it set up.
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () => new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }), { status: 404 }),
      );
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitSignal(typeof code === 'number' ? code : undefined);
    });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // guuey#2412 — one line from the provider-keys read (`GET /apps/:id/keys/providers`): the key the next
  // deploy uses, per provider that is not on the platform's managed key.
  describe('the Keys line', () => {
    const managed = { source: 'managed', keyLast4: null };
    function keysWire(configured: Array<{ source: string; keyLast4: string | null }>): Response {
      const providers = ['anthropic', 'openai', 'google', 'openrouter'].map((provider, i) => ({
        provider,
        configured: configured[i] ?? managed,
        app: null,
        workspace: null,
      }));
      return new Response(
        JSON.stringify({ appId: 'app-1', owner: { kind: 'personal' }, providers, unsupported: [], appliesOn: 'next-deploy' }),
        { status: 200 },
      );
    }
    function mockAppDeploymentsKeys(keys: Response): void {
      mockAppThenDeployments(new Response(JSON.stringify({ deployments: [] }), { status: 200 }));
      fetchSpy.mockResolvedValueOnce(keys);
    }
    const output = (): string => logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');

    it('names each provider on a stored key, then the rest as managed, from the provider-keys read', async () => {
      mockAppDeploymentsKeys(keysWire([{ source: 'app', keyLast4: 'abcd' }]));

      await appsGet('app-1', {});

      expect(output()).toContain('Keys:         anthropic app ••••abcd · others managed');
      expect(requestAt(fetchSpy, 2)).toEqual({ method: 'GET', path: '/apps/app-1/keys/providers', body: undefined });
    });

    it('a workspace key with no last 4 recorded says so, and no "others" when none are managed', async () => {
      mockAppDeploymentsKeys(
        keysWire([
          { source: 'workspace', keyLast4: null },
          { source: 'app', keyLast4: '1234' },
          { source: 'app', keyLast4: '5678' },
          { source: 'workspace', keyLast4: '9abc' },
        ]),
      );

      await appsGet('app-1', {});

      expect(output()).toContain(
        'Keys:         anthropic workspace (last 4 not recorded) · openai app ••••1234 · google app ••••5678 · openrouter workspace ••••9abc',
      );
    });

    it('every provider on the managed key reads "all managed"', async () => {
      mockAppDeploymentsKeys(keysWire([]));

      await appsGet('app-1', {});

      expect(output()).toContain('Keys:         all managed');
    });

    it('a server without the read (404 NOT_FOUND) draws no Keys line, and apps get still succeeds', async () => {
      mockAppThenDeployments(new Response(JSON.stringify({ deployments: [] }), { status: 200 }));

      await appsGet('app-1', {});

      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(output()).not.toContain('Keys:');
      expect(output()).toContain('App: Todo (app-1)');
    });

    it('--json makes no provider-keys read', async () => {
      mockAppThenDeployments(new Response(JSON.stringify({ deployments: [] }), { status: 200 }));

      await appsGet('app-1', { json: true });

      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  it('prints the live deployment endpoint', async () => {
    mockAppThenDeployments(
      new Response(
        JSON.stringify({
          deployments: [
            { buildNumber: 3, status: 'failed', endpointUrl: null },
            { buildNumber: 2, status: 'live', endpointUrl: 'https://app-1.agents.guuey.com' },
            { buildNumber: 1, status: 'superseded', endpointUrl: 'https://stale.example' },
          ],
        }),
        { status: 200 },
      ),
    );

    await appsGet('app-1', {});

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('Endpoint:     https://app-1.agents.guuey.com');
    expect(output).not.toContain('stale.example');
    const deploymentsCall = String(fetchSpy.mock.calls[1]?.[0]);
    expect(deploymentsCall).toContain('/apps/app-1/deployments');
  });

  // guuey#2871 — the home mode the GET wire echoes; no line from an older server.
  it.each([
    [{ homeMode: 'ephemeral' }, 'Home mode:    ephemeral'],
    [{ homeMode: 'durable' }, 'Home mode:    durable'],
    [{ homeMode: null }, 'Home mode:    default (durable)'],
  ])('prints the home mode %j', async (fields, line) => {
    fetchSpy
      .mockResolvedValueOnce(new Response(JSON.stringify({ app: { ...APP, ...fields } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ deployments: [] }), { status: 200 }));

    await appsGet('app-1', {});

    expect(logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n')).toContain(line);
  });

  it('prints no home mode line when the server sends no homeMode member', async () => {
    mockAppThenDeployments(new Response(JSON.stringify({ deployments: [] }), { status: 200 }));

    await appsGet('app-1', {});

    expect(logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n')).not.toContain('Home mode');
  });

  // guuey#994 — `apps get` states the app's lifecycle status, so an
  // archived app (still inspectable before restore) is no longer
  // indistinguishable from a live one. The status is on the detail wire
  // (`handleGetApp` → `toWire` sends `status`); the human read shows it,
  // like every row on the `apps list` side.
  it('states the app status — flags an archived app, and states it for a live one', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ app: { ...APP, status: 'archived' } }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ deployments: [] }), { status: 200 }));

    await appsGet('app-1', {});

    const archived = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(archived).toContain('Status:       archived');

    logSpy.mockClear();
    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ app: { ...APP, status: 'active' } }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ deployments: [] }), { status: 200 }));

    await appsGet('app-1', {});

    const active = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(active).toContain('Status:       active');
  });

  // guuey#249 — every deployed agent has a page (default slug at first
  // Live); `apps get` prints the SERVER-composed URL + the slug verbatim.
  it('prints the app\'s page URL and slug when the wire carries them', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            app: { ...APP, urlSlug: 'todo-k7q2', pageUrl: 'https://todo-k7q2.agents.guuey.com/' },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ deployments: [] }), { status: 200 }));

    await appsGet('app-1', {});

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('Page:         https://todo-k7q2.agents.guuey.com/');
    expect(output).toContain('Slug:         todo-k7q2');
  });

  // guuey#361 — WHY trial pause / demotion won't fire: an admin override
  // holds the tier. Boolean fact on the wire; a line here, nothing more.
  it('prints the held-by-admin-override line when the wire carries the fact — and never otherwise', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ app: { ...APP, tierHeldByAdminOverride: true } }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ deployments: [] }), { status: 200 }));

    await appsGet('app-1', {});

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('Tier:         held by admin override');

    logSpy.mockClear();
    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ app: { ...APP, tierHeldByAdminOverride: false } }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ deployments: [] }), { status: 200 }));

    await appsGet('app-1', {});

    const held = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(held).not.toContain('held by admin override');
  });

  it('prints NO page/slug lines for an unslugged app (never a guessed host)', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ app: { ...APP, urlSlug: null, pageUrl: null } }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ deployments: [] }), { status: 200 }));

    await appsGet('app-1', {});

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).not.toContain('Page:');
    expect(output).not.toContain('Slug:');
  });

  it('includes endpointUrl in --json output', async () => {
    mockAppThenDeployments(
      new Response(
        JSON.stringify({
          deployments: [{ buildNumber: 1, status: 'live', endpointUrl: 'https://e.example' }],
        }),
        { status: 200 },
      ),
    );

    await appsGet('app-1', { json: true });

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    const parsed = JSON.parse(output) as { id: string; endpointUrl: string | null };
    expect(parsed.endpointUrl).toBe('https://e.example');
    expect(parsed.id).toBe('app-1');
  });

  // guuey#1130 G08 — `--theme-json` prints the STORED theme document from the
  // raw read (`?raw=1`): `courts.*` and unknown keys included, tokens as
  // written — the ONE reader of what a write actually put on the row, so
  // `guuey apps get <id> --theme-json > theme.json` round-trips straight
  // into `guuey apps update --chat-theme-file theme.json`.
  it('--theme-json prints the stored chat-theme document from the raw read, and reads nothing else', async () => {
    const stored = {
      name: 'Acme',
      colors: { light: { accent: '#B8FF3A' }, dark: {} },
      courts: { guuey: { colors: { light: { accent: '#112233' } } } },
    };
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ app: APP, stored: { chatTheme: stored } }), { status: 200 }),
    );

    await appsGet('app-1', { themeJson: true });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain('/apps/app-1?raw=1');
    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(JSON.parse(output)).toEqual(stored);
  });

  it('--theme-json prints null when the app has no stored theme', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ app: APP, stored: { chatTheme: null } }), { status: 200 }),
    );

    await appsGet('app-1', { themeJson: true });

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(JSON.parse(output)).toBeNull();
  });

  // The `?raw=1` door rides the release line: a platform that does not serve
  // it yet (production until the next release) answers the plain detail with
  // no `stored` member — the flag names that and exits 1, instead of dying on
  // an uncaught TypeError.
  it('--theme-json on a platform without the raw read exits 1 with a named reason, never a TypeError', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ app: APP }), { status: 200 }));

    await expect(appsGet('app-1', { themeJson: true })).rejects.toThrow(ExitSignal);

    expect(logSpy).not.toHaveBeenCalled();
    const err = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(err).toContain('does not serve the stored chat theme yet');
    expect(err).not.toContain('TypeError');
  });

  it('shows no Endpoint line for an app with no live deployment', async () => {
    mockAppThenDeployments(
      new Response(
        JSON.stringify({
          deployments: [{ buildNumber: 1, status: 'failed', endpointUrl: null }],
        }),
        { status: 200 },
      ),
    );

    await appsGet('app-1', {});

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).not.toContain('Endpoint:');
    expect(output).toContain('Todo');
  });

  it('a failed deployments read never fails the command (best-effort)', async () => {
    mockAppThenDeployments(new Response('nope', { status: 500 }));

    await appsGet('app-1', {});

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).not.toContain('Endpoint:');
    expect(output).toContain('Todo');
  });

  it('a 200 with an unparseable body never fails the command either (review: the guard covers the whole read)', async () => {
    mockAppThenDeployments(new Response('<html>proxy interstitial</html>', { status: 200 }));

    await appsGet('app-1', {});

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).not.toContain('Endpoint:');
    expect(output).toContain('Todo');
  });

  it('teardown-aware: an undeploy above a stale code-mode live row means NO endpoint (never a dead URL)', async () => {
    // Code-mode history keeps predecessor 'live' rows (nothing supersedes
    // them); the undeploy tore down the whole per-app workload, so the
    // older live row's URL is dead and must not print.
    mockAppThenDeployments(
      new Response(
        JSON.stringify({
          deployments: [
            { buildNumber: 2, status: 'undeployed', endpointUrl: null },
            { buildNumber: 1, status: 'live', endpointUrl: 'https://dead.example' },
          ],
        }),
        { status: 200 },
      ),
    );

    await appsGet('app-1', {});

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).not.toContain('Endpoint:');
    expect(output).not.toContain('dead.example');
  });
});

// `guuey apps update` was wire-broken for its entire life: it sent
// `{name, stylingPrompt, webhookUrl, rateLimitPerMinute, allowedDomains}`
// while the handler mapped only `displayName`/`description`/`guestAccess`/
// `guestDailyMessageLimit`, so no key ever matched and EVERY flag came
// back 400 "No updatable fields provided". These cases pin the field
// names against the handler's `UpdateAppBody`.
describe('buildUpdateAppBody', () => {
  /** Unwraps a built body, failing loudly when the builder rejected. */
  function built(opts: Parameters<typeof buildUpdateAppBody>[0]): UpdateAppRequest {
    const body = buildUpdateAppBody(opts);
    if (typeof body === 'string') throw new Error(`expected a body, got: ${body}`);
    return body;
  }

  /** Unwraps a rejection message, failing loudly when the builder accepted. */
  function refused(opts: Parameters<typeof buildUpdateAppBody>[0]): string {
    const body = buildUpdateAppBody(opts);
    if (typeof body !== 'string') throw new Error('expected a rejection');
    return body;
  }

  // guuey#2871: --home <durable|ephemeral|default>.
  it.each([
    ['durable', 'durable'],
    ['ephemeral', 'ephemeral'],
  ] as const)('--home %s sends homeMode: %s', (flag, mode) => {
    expect(built({ home: flag })).toEqual({ homeMode: mode });
  });

  it('--home default sends homeMode: null, which removes the field (read as durable)', () => {
    expect(built({ home: 'default' })).toEqual({ homeMode: null });
  });

  it.each([[''], ['Durable'], ['persistent'], [' durable']])(
    'refuses --home %p, naming the three choices',
    (bad) => {
      expect(refused({ home: bad })).toBe(
        `--home must be one of: durable, ephemeral, default (got "${bad}").`,
      );
    },
  );

  it('sends displayName — NOT `name`, the field that never matched', () => {
    expect(built({ name: 'Renamed' })).toEqual({ displayName: 'Renamed' });
  });

  it('splits and trims --domains into allowedDomains', () => {
    expect(built({ domains: 'example.com, https://app.example.com' })).toEqual({
      allowedDomains: ['example.com', 'https://app.example.com'],
    });
  });

  it('a valueless --domains clears the allowlist', () => {
    expect(built({ domains: '' })).toEqual({ allowedDomains: [] });
  });

  it('drops empty segments from a trailing comma', () => {
    expect(built({ domains: 'example.com,' })).toEqual({
      allowedDomains: ['example.com'],
    });
  });

  it('passes userAuthMode straight through for the server to validate', () => {
    expect(built({ authMode: 'byo' })).toEqual({ userAuthMode: 'byo' });
  });

  it('pairs --issuer-url and --audience into userAuthConfig', () => {
    expect(built({ issuerUrl: 'https://issuer.example.com', audience: 'my-app' })).toEqual({
      userAuthConfig: { issuerUrl: 'https://issuer.example.com', audience: 'my-app' },
    });
  });

  it('--clear-auth-config sends an explicit null', () => {
    expect(built({ clearAuthConfig: true })).toEqual({ userAuthConfig: null });
  });

  it.each([
    [{ issuerUrl: 'https://issuer.example.com' }, /together/],
    [{ audience: 'my-app' }, /together/],
  ])('refuses a half issuer pair %p without a round trip', (opts, pattern) => {
    expect(refused(opts)).toMatch(pattern);
  });

  it('refuses --clear-auth-config combined with the issuer pair', () => {
    expect(
      refused({
        clearAuthConfig: true,
        issuerUrl: 'https://issuer.example.com',
        audience: 'my-app',
      }),
    ).toMatch(/cannot be combined/);
  });

  it('refuses an empty flag set, naming the flags that exist', () => {
    const message = refused({});
    expect(message).toMatch(/No fields to update/);
    expect(message).toContain('--domains');
    expect(message).toContain('--auth-mode');
    expect(message).toContain('--oidc-client-id');
  });

  // ── The standalone-page OIDC client (guuey#141) ────────────────────────
  describe('--oidc-client-id / --oidc-client-secret / --clear-oidc-client', () => {
    const pair = { issuerUrl: 'https://login.acme.example', audience: 'client-1' };

    it('registers the client on the same wire member as the binding; the secret rides once, plaintext', () => {
      expect(built({ ...pair, oidcClientId: 'client-1', oidcClientSecret: 's3cr3t' })).toEqual({
        userAuthConfig: {
          ...pair,
          oidcClientId: 'client-1',
          oidcClientSecret: 's3cr3t',
        },
      });
      expect(built({ ...pair, oidcClientId: 'client-1' })).toEqual({
        userAuthConfig: { ...pair, oidcClientId: 'client-1' },
      });
    });

    it('a bare/empty --oidc-client-secret removes the stored secret (public client from now on)', () => {
      expect(built({ ...pair, oidcClientSecret: '' })).toEqual({
        userAuthConfig: { ...pair, oidcClientSecret: null },
      });
    });

    it('--clear-oidc-client sends oidcClientId: null (the server drops the secret with it)', () => {
      expect(built({ ...pair, clearOidcClient: true })).toEqual({
        userAuthConfig: { ...pair, oidcClientId: null },
      });
    });

    it('needs the issuer/audience pair on the same call, and refuses contradictory clears', () => {
      expect(refused({ oidcClientId: 'client-1' })).toMatch(/need --issuer-url and --audience/);
      expect(refused({ ...pair, clearOidcClient: true, oidcClientId: 'x' })).toMatch(/cannot be combined/);
      expect(refused({ clearAuthConfig: true, oidcClientId: 'x' })).toMatch(/cannot be combined/);
      expect(refused({ ...pair, oidcClientId: '' })).toMatch(/requires a value/);
    });
  });

  it('oidcRelayRedirectUri is the env api origin + the ONE relay callback', () => {
    expect(oidcRelayRedirectUri('https://api.dev.sandbox.guuey.com/v1')).toBe(
      'https://api.dev.sandbox.guuey.com/v1/auth/relay/complete',
    );
    expect(oidcRelayRedirectUri('https://api.us-east-1.guuey.com/v1/')).toBe(
      'https://api.us-east-1.guuey.com/v1/auth/relay/complete',
    );
  });

  // Widget wave 2, ratification #3 — `--widget-embed-identity
  // <identified|anonymous|clear>` writes `GuueyApp.widgetEmbedIdentity`,
  // the per-app embed identity-mode policy the console Embed panel (T18/T19)
  // and Studio (T20) both configure.
  it.each([['identified'], ['anonymous']])(
    'passes widgetEmbedIdentity %p straight through for the server to validate',
    (mode) => {
      expect(built({ widgetEmbedIdentity: mode })).toEqual({ widgetEmbedIdentity: mode });
    },
  );

  it('--widget-embed-identity clear sends an explicit null', () => {
    expect(built({ widgetEmbedIdentity: 'clear' })).toEqual({ widgetEmbedIdentity: null });
  });

  it('refuses a bad --widget-embed-identity value, naming the accepted ones', () => {
    expect(refused({ widgetEmbedIdentity: 'byo' })).toMatch(
      /--widget-embed-identity must be one of: identified, anonymous, clear/,
    );
  });

  it('never emits the retired console-managed fields', () => {
    const body = built({ name: 'X', domains: 'example.com', authMode: 'byo' });
    expect(Object.keys(body).sort()).toEqual([
      'allowedDomains',
      'displayName',
      'userAuthMode',
    ]);
  });

  // Standalone-page branding (guuey#137 slice 3). The CLI deliberately does
  // NOT mirror the server's shape rules (https / #rrggbb / the WCAG-AA
  // contrast floor) — one place to read them, no drift. What it owns is the
  // clear convention and not sending absent flags.
  describe('branding flags', () => {
    it.each([
      ['brandIconUrl', 'https://cdn.example/icon.png'],
      ['brandOgImageUrl', 'https://cdn.example/og.png'],
      ['brandAccent', '#b8ff3a'],
    ])('passes %s straight through for the server to validate', (flag, value) => {
      expect(built({ [flag]: value })).toEqual({ [flag]: value });
    });

    it.each([['brandIconUrl'], ['brandOgImageUrl'], ['brandAccent']])(
      "%s 'clear' sends an explicit null",
      (flag) => {
        expect(built({ [flag]: 'clear' })).toEqual({ [flag]: null });
      },
    );

    it.each([['brandIconUrl'], ['brandOgImageUrl'], ['brandAccent']])(
      '%s given as a bare flag (empty string) also clears',
      (flag) => {
        expect(built({ [flag]: '' })).toEqual({ [flag]: null });
      },
    );

    it('does NOT pre-validate — a bad accent still reaches the server, which owns the rule', () => {
      expect(built({ brandAccent: 'not-a-colour' })).toEqual({ brandAccent: 'not-a-colour' });
    });

    it('omits every branding key when no branding flag was passed', () => {
      const body = built({ name: 'X' });
      for (const key of ['brandIconUrl', 'brandOgImageUrl', 'brandAccent', 'standalonePage']) {
        expect(body).not.toHaveProperty(key);
      }
    });

    it('names the branding flags in the empty-flag-set refusal', () => {
      const message = refused({});
      expect(message).toContain('--brand-icon-url');
      expect(message).toContain('--brand-icon-file');
      expect(message).toContain('--brand-og-image-file');
      expect(message).toContain('--brand-accent');
    });
  });

  // The standalone page's policy object (guuey#140). Every page flag composes
  // into ONE `standalonePage` partial patch. Same send-verbatim posture as the
  // branding flags — the server owns every rule (incl. the CTA both-or-neither)
  // and returns a member-named 400, so the CLI never mirrors it.
  describe('standalone page flags', () => {
    it('composes every page flag into one standalonePage patch', () => {
      expect(
        built({
          page: 'off',
          welcomeCopy: 'Ask me about shipping.',
          ctaLabel: 'Book a demo',
          ctaUrl: 'https://acme.example/demo',
          identityEndpointUrl: 'https://acme.example.com/whoami',
          noindex: 'on',
        }),
      ).toEqual({
        standalonePage: {
          enabled: false,
          welcomeCopy: 'Ask me about shipping.',
          ctaLabel: 'Book a demo',
          ctaUrl: 'https://acme.example/demo',
          identityEndpointUrl: 'https://acme.example.com/whoami',
          noindex: true,
        },
      });
    });

    it.each([['welcomeCopy'], ['ctaLabel'], ['ctaUrl'], ['identityEndpointUrl']])(
      "%s 'clear' (or a bare flag) sends an explicit null member",
      (flag) => {
        expect(built({ [flag]: 'clear' })).toEqual({ standalonePage: { [flag]: null } });
        expect(built({ [flag]: '' })).toEqual({ standalonePage: { [flag]: null } });
      },
    );

    it.each([
      ['page', 'on', { enabled: true }],
      ['page', 'off', { enabled: false }],
      ['page', 'clear', { enabled: null }],
      ['page', '', { enabled: null }],
      ['noindex', 'on', { noindex: true }],
      ['noindex', 'off', { noindex: false }],
      ['noindex', 'clear', { noindex: null }],
    ])('--%s %s maps to %o', (flag, value, expected) => {
      expect(built({ [flag]: value })).toEqual({ standalonePage: expected });
    });

    it.each([['page'], ['noindex']])('refuses a --%s value that is not on|off|clear', (flag) => {
      expect(refused({ [flag]: 'maybe' })).toContain(`--${flag} must be one of: on, off, clear`);
    });

    it('does NOT pre-validate — a non-https endpoint and a half CTA still reach the server', () => {
      expect(built({ identityEndpointUrl: 'http://acme.example.com/whoami', ctaLabel: 'Go' })).toEqual({
        standalonePage: { identityEndpointUrl: 'http://acme.example.com/whoami', ctaLabel: 'Go' },
      });
    });

    it('omits standalonePage when no page flag was passed', () => {
      expect(built({ name: 'X' })).not.toHaveProperty('standalonePage');
    });

    it('names the page flags in the empty-flag-set refusal', () => {
      const message = refused({});
      for (const flag of [
        '--page',
        '--welcome-copy',
        '--cta-label',
        '--cta-url',
        '--identity-endpoint-url',
        '--noindex',
      ]) {
        expect(message).toContain(flag);
      }
    });
  });
});

describe('appsUpdate', () => {
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitSignal(typeof code === 'number' ? code : undefined);
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('PUTs /apps/:id with the handler-aligned body', async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ app: {} }), { status: 200 }));

    await appsUpdate('app-1', {
      name: 'Renamed',
      domains: 'example.com',
      authMode: 'byo',
      issuerUrl: 'https://issuer.example.com',
      audience: 'my-app',
    });

    expect(lastRequest(fetchSpy)).toEqual({
      method: 'PUT',
      path: '/apps/app-1',
      body: {
        displayName: 'Renamed',
        allowedDomains: ['example.com'],
        userAuthMode: 'byo',
        userAuthConfig: { issuerUrl: 'https://issuer.example.com', audience: 'my-app' },
      },
    });
  });

  // ── guuey#2871: --home ───────────────────────────────────────────────
  describe('--home', () => {
    let logSpy: MockInstance<typeof console.log>;
    let errSpy: MockInstance<typeof console.error>;

    beforeEach(() => {
      logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    function printed(): string {
      return logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    }
    function answer(app: { homeMode?: string | null }): Response {
      return new Response(JSON.stringify({ app }), { status: 200 });
    }

    it.each([
      ['durable', 'durable', 'Home mode: durable'],
      ['ephemeral', 'ephemeral', 'Home mode: ephemeral'],
      ['default', null, 'Home mode: default (durable)'],
    ] as const)('--home %s PUTs homeMode: %s and prints the echo', async (flag, mode, line) => {
      fetchSpy.mockResolvedValue(answer({ homeMode: mode }));

      await appsUpdate('app-1', { home: flag });

      expect(lastRequest(fetchSpy)).toEqual({
        method: 'PUT',
        path: '/apps/app-1',
        body: { homeMode: mode },
      });
      expect(printed()).toContain(line);
    });

    it('an invalid --home exits 1 before any request, naming the three choices', async () => {
      await expect(appsUpdate('app-1', { home: 'forever' })).rejects.toThrow(ExitSignal);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(errSpy.mock.calls.flat().join(' ')).toContain(
        '--home must be one of: durable, ephemeral, default (got "forever").',
      );
    });

    it('an echo without homeMode (an older server) prints "not reported" and still exits 0', async () => {
      fetchSpy.mockResolvedValue(answer({}));

      await appsUpdate('app-1', { home: 'ephemeral' });

      expect(printed()).toContain(
        'Home mode: not reported by this server (it may not support this setting yet)',
      );
      expect(printed()).not.toContain('Home mode: durable');
      expect(process.exit).not.toHaveBeenCalled();
    });

    it('prints no home line when --home was not sent', async () => {
      fetchSpy.mockResolvedValue(answer({ homeMode: 'ephemeral' }));

      await appsUpdate('app-1', { name: 'Renamed' });

      expect(printed()).not.toContain('Home mode');
    });

    it('--json carries the echoed homeMode, and no homeMode key when the echo lacks it', async () => {
      fetchSpy.mockResolvedValueOnce(answer({ homeMode: null }));
      await appsUpdate('app-1', { home: 'default', json: true });
      expect(JSON.parse(printed())).toEqual({ success: true, homeMode: null });

      logSpy.mockClear();
      fetchSpy.mockResolvedValueOnce(answer({}));
      await appsUpdate('app-1', { home: 'durable', json: true });
      expect(JSON.parse(printed())).toEqual({ success: true });
      expect(process.exit).not.toHaveBeenCalled();
    });
  });

  // ── guuey#283: --chat-theme-file / --clear-chat-theme ────────────────
  const THEME_DOC = {
    name: 'salon-editorial',
    colors: {
      light: {
        accent: '#c9a227', onAccent: '#0e1014', ink: '#1a1d24', inkMuted: 'rgba(43,33,26,0.65)',
        surface: '#fdfbf6', canvas: '#f6f1e7', canvasMuted: '#efe8d9', error: '#a33a24',
      },
      dark: {
        accent: '#c9a227', onAccent: '#0e1014', ink: '#e7e8ec', inkMuted: '#9aa0ac',
        surface: '#1a1d24', canvas: '#0e1014', canvasMuted: '#1a1d24', error: '#ff5b5b',
      },
    },
    typography: {},
    shape: { radius: 'soft', density: 'comfortable' },
    futureKey: true, // unknown keys survive the lenient kit parse
  };

  it('a THEME-ONLY update PUTs the parsed document (no "no fields" refusal)', async () => {
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'guuey-theme-'));
    const file = join(dir, 'theme.json');
    writeFileSync(file, JSON.stringify(THEME_DOC));
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ app: {} }), { status: 200 }));

    await appsUpdate('app-1', { chatThemeFile: file });

    const req = lastRequest(fetchSpy);
    expect(req.method).toBe('PUT');
    expect(req.path).toBe('/apps/app-1');
    expect(req.body).toEqual({ chatTheme: THEME_DOC });
  });

  it('--clear-chat-theme sends an explicit null', async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ app: {} }), { status: 200 }));

    await appsUpdate('app-1', { clearChatTheme: true });

    expect(lastRequest(fetchSpy)).toEqual({
      method: 'PUT',
      path: '/apps/app-1',
      body: { chatTheme: null },
    });
  });

  it('refuses a non-theme JSON file with the failing path, before any request', async () => {
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const file = join(mkdtempSync(join(tmpdir(), 'guuey-theme-')), 'bad.json');
    writeFileSync(file, JSON.stringify({ name: 'x', colors: { light: {} } }));

    await expect(appsUpdate('app-1', { chatThemeFile: file })).rejects.toThrow(ExitSignal);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('GuueyChatTheme');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses --chat-theme-file combined with --clear-chat-theme', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      appsUpdate('app-1', { chatThemeFile: 'x.json', clearChatTheme: true }),
    ).rejects.toThrow(ExitSignal);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('cannot be combined');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('homeModeOf (guuey#2871)', () => {
  it('reads the echoed app.homeMode: a mode, or null when the app has none', () => {
    expect(homeModeOf({ app: { homeMode: 'ephemeral' } })).toBe('ephemeral');
    expect(homeModeOf({ app: { homeMode: null } })).toBeNull();
  });

  it('keeps a mode this CLI does not know verbatim', () => {
    expect(homeModeOf({ app: { homeMode: 'shared' } })).toBe('shared');
  });

  it('is undefined — never null — when the answer has no such member', () => {
    expect(homeModeOf({ app: {} })).toBeUndefined();
    expect(homeModeOf({})).toBeUndefined();
    expect(homeModeOf(undefined)).toBeUndefined();
    expect(homeModeOf({ app: { homeMode: 3 } })).toBeUndefined();
  });
});

describe('appsAccess', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  let exitSpy: MockInstance<typeof process.exit>;
  let errSpy: MockInstance<typeof console.error>;
  let logSpy: MockInstance<typeof console.log>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitSignal(typeof code === 'number' ? code : undefined);
    });
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps --guests off --guest-limit 20 onto PUT /apps/:id', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({ app: { guestAccess: false, guestDailyMessageLimit: 20 } }),
        { status: 200 },
      ),
    );

    await appsAccess('app1', { guests: 'off', guestLimit: '20' });

    expect(lastRequest(fetchSpy)).toEqual({
      method: 'PUT',
      path: '/apps/app1',
      body: { guestAccess: false, guestDailyMessageLimit: 20 },
    });
  });

  it('maps --guest-limit off to guestDailyMessageLimit: null', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({ app: { guestAccess: null, guestDailyMessageLimit: null } }),
        { status: 200 },
      ),
    );

    await appsAccess('app1', { guestLimit: 'off' });

    expect(lastRequest(fetchSpy)).toEqual({
      method: 'PUT',
      path: '/apps/app1',
      body: { guestDailyMessageLimit: null },
    });
  });

  it('maps --guests on alone (guest-limit omitted from the body)', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ app: { guestAccess: true, guestDailyMessageLimit: null } }), {
        status: 200,
      }),
    );

    await appsAccess('app1', { guests: 'on' });

    expect(lastRequest(fetchSpy)).toEqual({
      method: 'PUT',
      path: '/apps/app1',
      body: { guestAccess: true },
    });
  });

  it('no flags errors without calling the API', async () => {
    await expect(appsAccess('app1', {})).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(String(errSpy.mock.calls[0]?.[0])).toContain('No flags provided');
  });

  it('rejects an invalid --guests value before any API call', async () => {
    await expect(appsAccess('app1', { guests: 'maybe' })).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(String(errSpy.mock.calls[0]?.[0])).toContain('Invalid --guests value');
  });

  it('rejects a value-less (boolean true) --guests flag before any API call', async () => {
    await expect(appsAccess('app1', { guests: true })).rejects.toBeInstanceOf(ExitSignal);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(['0', '-5', '1.5', 'abc', '1e2', '0x10'])(
    'rejects an invalid --guest-limit value %s before any API call',
    async (bad) => {
      await expect(appsAccess('app1', { guestLimit: bad })).rejects.toBeInstanceOf(ExitSignal);

      expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(String(errSpy.mock.calls[0]?.[0])).toContain('Invalid --guest-limit value');
    },
  );

  it('rejects a value-less (boolean true) --guest-limit flag before any API call', async () => {
    await expect(appsAccess('app1', { guestLimit: true })).rejects.toBeInstanceOf(ExitSignal);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('falls back to resolveConfig().appId when no positional id is given', async () => {
    vi.mocked(resolveConfig).mockReturnValueOnce({
      host: 'https://guuey.test',
      apiUrl: 'https://api.guuey.test',
      appId: 'app-from-config',
    });
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ app: { guestAccess: true, guestDailyMessageLimit: null } }), {
        status: 200,
      }),
    );

    await appsAccess(undefined, { guests: 'on' });

    expect(lastRequest(fetchSpy).path).toBe('/apps/app-from-config');
  });

  it('no positional id and no configured appId errors without calling the API', async () => {
    await expect(appsAccess(undefined, { guests: 'on' })).rejects.toBeInstanceOf(ExitSignal);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('prints the resulting access state on success', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({ app: { guestAccess: false, guestDailyMessageLimit: null } }),
        { status: 200 },
      ),
    );

    await appsAccess('app1', { guests: 'off' });

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('off');
    expect(output).toContain('unlimited');
  });

  it('a non-ok API response prints the wire envelope message and exits 1', async () => {
    // Real cliApi envelope: `{ error: { code, message } }` (see
    // backend/amplify/functions/shared/response.ts#httpError).
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: 'NOT_FOUND', message: 'App app1 not found' } }),
        { status: 404 },
      ),
    );

    await expect(appsAccess('app1', { guests: 'on' })).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
    const printed = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    // The uniform 404 is "no such app" OR "not allowed" — the CLI says both.
    expect(printed).toContain(
      'App app1 was not found, or this account is not allowed to change guest access for it.',
    );
    expect(printed).not.toContain('[object Object]');
  });

  it('maps --guest-app-daily-limit 500 onto guestAppDailyMessageLimit, beside the per-guest flag', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          app: { guestAccess: true, guestDailyMessageLimit: 20, guestAppDailyMessageLimit: 500 },
        }),
        { status: 200 },
      ),
    );

    await appsAccess('app1', { guestLimit: '20', guestAppDailyLimit: '500' });

    expect(lastRequest(fetchSpy)).toEqual({
      method: 'PUT',
      path: '/apps/app1',
      body: { guestDailyMessageLimit: 20, guestAppDailyMessageLimit: 500 },
    });
  });

  it('maps --guest-app-daily-limit off to guestAppDailyMessageLimit: null, alone', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          app: { guestAccess: null, guestDailyMessageLimit: null, guestAppDailyMessageLimit: null },
        }),
        { status: 200 },
      ),
    );

    await appsAccess('app1', { guestAppDailyLimit: 'off' });

    expect(lastRequest(fetchSpy)).toEqual({
      method: 'PUT',
      path: '/apps/app1',
      body: { guestAppDailyMessageLimit: null },
    });
  });

  it.each(['0', '-5', '1.5', 'abc', '1e2', '0x10', ''])(
    'rejects an invalid --guest-app-daily-limit value %p before any API call',
    async (bad) => {
      await expect(appsAccess('app1', { guestAppDailyLimit: bad })).rejects.toBeInstanceOf(ExitSignal);

      expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(String(errSpy.mock.calls[0]?.[0])).toContain('Invalid --guest-app-daily-limit value');
    },
  );

  it('rejects a value-less (boolean true) --guest-app-daily-limit flag before any API call', async () => {
    await expect(appsAccess('app1', { guestAppDailyLimit: true })).rejects.toBeInstanceOf(ExitSignal);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the no-flags error names the app-total flag too', async () => {
    await expect(appsAccess('app1', {})).rejects.toBeInstanceOf(ExitSignal);

    expect(String(errSpy.mock.calls[0]?.[0])).toContain('--guest-app-daily-limit N|off');
    expect(String(errSpy.mock.calls[0]?.[0])).toContain('--guest-thread-ttl-days N|default');
  });

  interface AccessEcho {
    guestAccess: boolean | null;
    guestDailyMessageLimit: number | null;
    guestAppDailyMessageLimit?: number | null;
    guestThreadTtlDays?: number | null;
    effectiveGuestThreadTtlDays?: number;
  }
  function echo(app: AccessEcho): Response {
    return new Response(JSON.stringify({ app }), { status: 200 });
  }
  function printed(): string {
    return logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
  }

  it('prints the app daily guest total, and "unlimited" when the server reports null', async () => {
    fetchSpy.mockResolvedValueOnce(
      echo({ guestAccess: true, guestDailyMessageLimit: 20, guestAppDailyMessageLimit: 500 }),
    );
    await appsAccess('app1', { guestAppDailyLimit: '500' });
    expect(printed()).toContain('App daily guest total: 500');

    logSpy.mockClear();
    fetchSpy.mockResolvedValueOnce(
      echo({ guestAccess: true, guestDailyMessageLimit: 20, guestAppDailyMessageLimit: null }),
    );
    await appsAccess('app1', { guestAppDailyLimit: 'off' });
    expect(printed()).toContain('App daily guest total: unlimited');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  // A server that predates guuey#2455 echoes NO member: absent is not null.
  it('an echo with no app-total member prints "not reported", never "unlimited", and exits 0 when the flag was not sent', async () => {
    fetchSpy.mockResolvedValueOnce(echo({ guestAccess: true, guestDailyMessageLimit: 20 }));

    await appsAccess('app1', { guests: 'on' });

    const out = printed();
    expect(out).toContain(
      'App daily guest total: not reported by this server (it may not support this setting yet)',
    );
    expect(out).not.toContain('App daily guest total: unlimited');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
  });

  it.each([['500'], ['off']])(
    'setting --guest-app-daily-limit %s against a server that echoes no member exits 1 after printing the state',
    async (value) => {
      fetchSpy.mockResolvedValueOnce(echo({ guestAccess: true, guestDailyMessageLimit: 20 }));

      await expect(appsAccess('app1', { guestAppDailyLimit: value })).rejects.toBeInstanceOf(ExitSignal);

      expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
      expect(printed()).toContain('App daily guest total: not reported by this server');
      expect(printed()).not.toContain('App daily guest total: unlimited');
      expect(String(errSpy.mock.calls[0]?.[0])).toContain(
        'This server did not apply --guest-app-daily-limit',
      );
    },
  );

  it('--json against a server that echoes no member still prints the echo, then exits 1 when the flag was sent', async () => {
    fetchSpy.mockResolvedValueOnce(echo({ guestAccess: true, guestDailyMessageLimit: 20 }));

    await expect(appsAccess('app1', { guestAppDailyLimit: '500', json: true })).rejects.toBeInstanceOf(
      ExitSignal,
    );

    expect(JSON.parse(printed())).toEqual({ guestAccess: true, guestDailyMessageLimit: 20 });
    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('--json emits the resulting access state as JSON', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({ app: { guestAccess: false, guestDailyMessageLimit: 20 } }),
        { status: 200 },
      ),
    );

    await appsAccess('app1', { guests: 'off', guestLimit: '20', json: true });

    const printed = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(JSON.parse(printed)).toEqual({ guestAccess: false, guestDailyMessageLimit: 20 });
  });

  // guuey#2573: the guest thread window. pick B (guuey#2572): 1-365 days or
  // the platform default; there is no off.
  describe('--guest-thread-ttl-days', () => {
    const base = { guestAccess: true, guestDailyMessageLimit: 20, guestAppDailyMessageLimit: null };

    it('maps 30 onto guestThreadTtlDays: 30 and prints the window', async () => {
      fetchSpy.mockResolvedValueOnce(
        echo({ ...base, guestThreadTtlDays: 30, effectiveGuestThreadTtlDays: 30 }),
      );

      await appsAccess('app1', { guestThreadTtlDays: '30' });

      expect(lastRequest(fetchSpy)).toEqual({
        method: 'PUT',
        path: '/apps/app1',
        body: { guestThreadTtlDays: 30 },
      });
      expect(printed()).toContain('Guest thread expiry:   30 days');
      expect(printed()).not.toContain('platform default');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it("maps 'default' onto guestThreadTtlDays: null and prints the server's default window", async () => {
      fetchSpy.mockResolvedValueOnce(
        echo({ ...base, guestThreadTtlDays: null, effectiveGuestThreadTtlDays: 90 }),
      );

      await appsAccess('app1', { guestThreadTtlDays: 'default' });

      expect(lastRequest(fetchSpy).body).toEqual({ guestThreadTtlDays: null });
      expect(printed()).toContain('Guest thread expiry:   90 days (platform default)');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it.each([['1'], ['365']])('accepts the range edge %s', async (value) => {
      fetchSpy.mockResolvedValueOnce(
        echo({ ...base, guestThreadTtlDays: Number(value), effectiveGuestThreadTtlDays: Number(value) }),
      );

      await appsAccess('app1', { guestThreadTtlDays: value });

      expect(lastRequest(fetchSpy).body).toEqual({ guestThreadTtlDays: Number(value) });
    });

    it("rejects 'off' with its own message, before any API call", async () => {
      await expect(appsAccess('app1', { guestThreadTtlDays: 'off' })).rejects.toBeInstanceOf(ExitSignal);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
      expect(String(errSpy.mock.calls[0]?.[0])).toContain("there is no 'off'");
      expect(String(errSpy.mock.calls[0]?.[0])).toContain("'default'");
    });

    it.each<[string | true]>([['0'], ['366'], ['2.5'], ['1e2'], ['-7'], ['abc'], [true]])(
      'rejects %s before any API call',
      async (value: string | true) => {
        await expect(appsAccess('app1', { guestThreadTtlDays: value })).rejects.toBeInstanceOf(ExitSignal);

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
        expect(String(errSpy.mock.calls[0]?.[0])).toContain(
          'Invalid --guest-thread-ttl-days value. Use a number of days (1-365)',
        );
      },
    );

    // No effective member: a server before guuey#3021, OR a current server for
    // an app the guest-thread sweep has not enrolled. Its own-value `null` is
    // "off" before guuey#2572 and "default" after, so the CLI never reads one in
    // place of the other, and the line names both causes, never just one.
    it('an echo with no effective member names both causes and exits 0 when the flag was not sent', async () => {
      fetchSpy.mockResolvedValueOnce(echo({ ...base, guestThreadTtlDays: null }));

      await appsAccess('app1', { guests: 'on' });

      expect(printed()).toContain(
        'Guest thread expiry:   no window in force reported: this app may not be enrolled yet (set one with --guest-thread-ttl-days <n> or default), or this server predates the setting',
      );
      expect(printed()).not.toContain('it may not support this setting yet');
      expect(printed()).not.toContain('platform default');
      expect(exitSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
    });

    it.each([['30'], ['default']])(
      'setting %s against a server that echoes no effective member exits 1 after printing the state',
      async (value) => {
        fetchSpy.mockResolvedValueOnce(echo(base));

        await expect(appsAccess('app1', { guestThreadTtlDays: value })).rejects.toBeInstanceOf(ExitSignal);

        expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
        expect(printed()).toContain('Guest thread expiry:   no window in force reported');
        expect(String(errSpy.mock.calls[0]?.[0])).toContain(
          'This server did not confirm --guest-thread-ttl-days',
        );
      },
    );

    it('--json prints the echo verbatim, effective member included', async () => {
      const app = { ...base, guestThreadTtlDays: null, effectiveGuestThreadTtlDays: 90 };
      fetchSpy.mockResolvedValueOnce(echo(app));

      await appsAccess('app1', { guestThreadTtlDays: 'default', json: true });

      expect(JSON.parse(printed())).toEqual(app);
      expect(exitSpy).not.toHaveBeenCalled();
    });
  });
});

describe('appsPublish', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  let errSpy: MockInstance<typeof console.error>;
  let logSpy: MockInstance<typeof console.log>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitSignal(typeof code === 'number' ? code : undefined);
    });
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('merges status/visibility over metadata flags on POST /apps/:id/listing', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ listing: { name: 'Bot', status: 'published' } }), {
        status: 200,
      }),
    );

    await appsPublish('app1', { name: 'Bot', category: 'tools' });

    expect(lastRequest(fetchSpy)).toEqual({
      method: 'POST',
      path: '/apps/app1/listing',
      body: {
        name: 'Bot',
        category: 'tools',
        status: 'published',
        visibility: 'public',
      },
    });
  });

  it('forces status/visibility even with no metadata flags at all', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ listing: { name: 'App1' } }), { status: 200 }),
    );

    await appsPublish('app1', {});

    expect(lastRequest(fetchSpy)).toEqual({
      method: 'POST',
      path: '/apps/app1/listing',
      body: { status: 'published', visibility: 'public' },
    });
  });

  it('prints the production share link and "listed in the store"', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ listing: { name: 'Weather Bot' } }), { status: 200 }),
    );

    await appsPublish('app1', {});

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('https://app.guuey.com/agent/app1');
    expect(output.toLowerCase()).toContain('listed in the store');
  });

  it('the uniform 404 reads "not found, or not allowed to publish" (never a flat "not found") and exits 1', async () => {
    // cliApi answers a missing app and a caller without the admin ladder with
    // the same 404 envelope `{ error: { code: 'NOT_FOUND', … } }`
    // (shared/response.ts#httpError), so the CLI must name both.
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: 'NOT_FOUND', message: 'App app1 not found' } }),
        { status: 404 },
      ),
    );
    const exitSpy = vi.spyOn(process, 'exit');

    await expect(appsPublish('app1', {})).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledWith(1);
    const printed = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(printed).toContain(
      'Failed to publish app: App app1 was not found, or this account is not allowed to publish it.',
    );
    expect(printed).not.toContain('[object Object]');
  });

  it('--json emits the share link and the listing as JSON', async () => {
    const listing = { name: 'Weather Bot', status: 'published', visibility: 'public' };
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ listing }), { status: 200 }));

    await appsPublish('app1', { json: true });

    const printed = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(JSON.parse(printed)).toEqual({
      shareLink: 'https://app.guuey.com/agent/app1',
      listing,
    });
  });
});

describe('appsUnpublish', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  let logSpy: MockInstance<typeof console.log>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitSignal(typeof code === 'number' ? code : undefined);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls DELETE /apps/:id/listing', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ listing: { name: 'Bot', status: 'archived' } }), {
        status: 200,
      }),
    );

    await appsUnpublish('app1', {});

    expect(lastRequest(fetchSpy)).toEqual({
      method: 'DELETE',
      path: '/apps/app1/listing',
      body: undefined,
    });
  });

  it('prints the idempotent unpublish message, even when no listing existed', async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ listing: null }), { status: 200 }));

    await appsUnpublish('app1', {});

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('unpublished — the share link still works');
  });

  it('--json with the { listing: null } idempotent response emits { unpublished: true, listing: null }', async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ listing: null }), { status: 200 }));

    await appsUnpublish('app1', { json: true });

    const printed = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(JSON.parse(printed)).toEqual({ unpublished: true, listing: null });
  });

  it('--json with an archived listing emits { unpublished: true, listing }', async () => {
    const listing = { name: 'Bot', status: 'archived' };
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ listing }), { status: 200 }));

    await appsUnpublish('app1', { json: true });

    const printed = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(JSON.parse(printed)).toEqual({ unpublished: true, listing });
  });

  it('the uniform 404 reads "not found, or not allowed to unpublish" and exits 1', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'App app1 not found' } }), {
        status: 404,
      }),
    );

    await expect(appsUnpublish('app1', {})).rejects.toBeInstanceOf(ExitSignal);

    const printed = vi
      .mocked(console.error)
      .mock.calls.map((c) => String(c[0] ?? ''))
      .join('\n');
    expect(printed).toContain(
      'Failed to unpublish app: App app1 was not found, or this account is not allowed to unpublish it.',
    );
    expect(printed).not.toMatch(/not available|API yet/);
  });
});

describe('the uniform 404 on archive and recover (guuey#1997)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  let errSpy: MockInstance<typeof console.error>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitSignal(typeof code === 'number' ? code : undefined);
    });
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const notFound = (): Response =>
    new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'App app1 not found' } }), {
      status: 404,
    });
  const stderr = (): string => errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');

  it('apps delete (archive): not found, or not allowed to archive', async () => {
    fetchSpy.mockResolvedValue(notFound());
    await expect(appsDelete('app1', { json: true })).rejects.toBeInstanceOf(ExitSignal);
    expect(stderr()).toContain('App app1 was not found, or this account is not allowed to archive it.');
  });

  it('apps recover: not found, or not allowed to recover', async () => {
    fetchSpy.mockResolvedValue(notFound());
    await expect(appsRecover('app1', {})).rejects.toBeInstanceOf(ExitSignal);
    expect(stderr()).toContain('App app1 was not found, or this account is not allowed to recover it.');
  });

  it('a non-404 failure keeps the API message (only the uniform 404 is reworded)', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'CONFLICT', message: 'App app1 is suspended' } }), {
        status: 409,
      }),
    );
    await expect(appsRecover('app1', {})).rejects.toBeInstanceOf(ExitSignal);
    expect(stderr()).toContain('CONFLICT: App app1 is suspended');
    expect(stderr()).not.toContain('not allowed');
  });
});

/**
 * `guuey apps byo-user erase [appId] --sub <sub>` (+ `--status`) — erasecomp
 * Task 6, the CLI wrapper over Task 3's cliApi routes
 * (`backend/amplify/functions/cliApi/handlers/byo-users.ts`):
 *
 *   POST /v1/apps/{appId}/byo-users/erase           (default)
 *   GET  /v1/apps/{appId}/byo-users/erase-status?sub=…   (--status)
 *
 * Folded (erasecomp polish) from a short-lived singular
 * `guuey app byo-user erase --app <appId> --sub <sub>` group into this
 * plural `apps` group, appId as a positional argument like its siblings
 * above — every behavioral assertion below carries over from the old
 * `app.test.ts`, adapted to the new `(appId, opts)` invocation.
 */
describe('appsByoUserErase', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  let exitSpy: MockInstance<typeof process.exit>;
  let errSpy: MockInstance<typeof console.error>;
  let logSpy: MockInstance<typeof console.log>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitSignal(typeof code === 'number' ? code : undefined);
    });
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('POSTs /apps/:id/byo-users/erase with { sub }', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ wipeId: 'app-user-app1-byo_abc', status: 'queued' }), {
        status: 202,
      }),
    );

    await appsByoUserErase('app1', { sub: 'raw-sub-123' });

    expect(lastRequest(fetchSpy)).toEqual({
      method: 'POST',
      path: '/apps/app1/byo-users/erase',
      body: { sub: 'raw-sub-123' },
    });
  });

  it('prints the wipeId and the honest async contract on erase success', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ wipeId: 'app-user-app1-byo_abc', status: 'queued' }), {
        status: 202,
      }),
    );

    await appsByoUserErase('app1', { sub: 'raw-sub-123' });

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('app-user-app1-byo_abc');
    expect(output).toContain('queued');
    expect(output).toContain('Threads and sessions are deleted. Files and notes the agent saved are deleted separately.');
    expect(output).toContain('Check that request with --status.');
    expect(output).not.toMatch(/minute|hour/);
  });

  it('--json emits the raw erase response as JSON', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ wipeId: 'app-user-app1-byo_abc', status: 'queued' }), {
        status: 202,
      }),
    );

    await appsByoUserErase('app1', { sub: 'raw-sub-123', json: true });

    const printed = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(JSON.parse(printed)).toEqual({ wipeId: 'app-user-app1-byo_abc', status: 'queued' });
  });

  it('--status GETs erase-status with the url-encoded sub', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ wipeId: 'app-user-app1-byo_abc', status: 'done' }), {
        status: 200,
      }),
    );

    await appsByoUserErase('app1', { sub: 'raw sub/123', status: true });

    expect(lastRequest(fetchSpy)).toEqual({
      method: 'GET',
      path: '/apps/app1/byo-users/erase-status?sub=raw%20sub%2F123',
      body: undefined,
    });
  });

  it('--status renders "status: none"', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ wipeId: 'w1', status: 'none' }), { status: 200 }),
    );

    await appsByoUserErase('app1', { sub: 'sub1', status: true });

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('status: none');
  });

  it('--status renders "status: done"', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ wipeId: 'w1', status: 'done' }), { status: 200 }),
    );

    await appsByoUserErase('app1', { sub: 'sub1', status: true });

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain("status: done\n  This isn't a confirmation that the files are gone.");
  });

  it('--status renders "status: queued" plus the requestedAt/attempts passthrough lines', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          wipeId: 'w1',
          status: 'queued',
          requestedAt: '2026-07-01T00:00:00.000Z',
          attempts: 3,
        }),
        { status: 200 },
      ),
    );

    await appsByoUserErase('app1', { sub: 'sub1', status: true });

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('status: queued');
    expect(output).toContain('requested at: 2026-07-01T00:00:00.000Z');
    expect(output).toContain('attempts: 3');
  });

  it('--status with stuck: true prints a visible warning (plus the requestedAt/attempts passthrough)', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          wipeId: 'w1',
          status: 'queued',
          requestedAt: '2026-07-01T00:00:00.000Z',
          attempts: 3,
          stuck: true,
        }),
        { status: 200 },
      ),
    );

    await appsByoUserErase('app1', { sub: 'sub1', status: true });

    const printed = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(printed).toContain('The file deletion looks stuck. Email support@guuey.com.');
    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('requested at: 2026-07-01T00:00:00.000Z');
    expect(output).toContain('attempts: 3');
  });

  it('--status --json emits the raw status response as JSON', async () => {
    const body = { wipeId: 'w1', status: 'queued', requestedAt: '2026-07-01T00:00:00.000Z', attempts: 1 };
    fetchSpy.mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));

    await appsByoUserErase('app1', { sub: 'sub1', status: true, json: true });

    const printed = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(JSON.parse(printed)).toEqual(body);
  });

  it('a non-2xx erase response prints the server message and exits 1 (no retry)', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: 'FORBIDDEN', message: "caller has 'member'" } }),
        { status: 403 },
      ),
    );

    await expect(appsByoUserErase('app1', { sub: 'sub1' })).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
    const printed = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(printed).toContain("caller has 'member'");
    expect(printed).not.toContain('[object Object]');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('the uniform 404 on --status prints "not found, or not allowed" and exits 1', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'App app1 not found' } }), {
        status: 404,
      }),
    );

    await expect(
      appsByoUserErase('app1', { sub: 'sub1', status: true }),
    ).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
    const printed = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(printed).toContain('App app1 was not found, or this account is not allowed to read erase status of it');
  });

  it('the uniform 404 on erase (e.g. a member below admin) prints "not found, or not allowed" and exits 1', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'App app1 not found' } }), {
        status: 404,
      }),
    );

    await expect(appsByoUserErase('app1', { sub: 'sub1' })).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
    const printed = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(printed).toContain('App app1 was not found, or this account is not allowed to erase end users of it');
  });

  it('missing --sub errors without calling the API', async () => {
    await expect(appsByoUserErase('app1', {})).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(String(errSpy.mock.calls[0]?.[0])).toContain('--sub');
  });

  it('missing positional appId falls back to resolveConfig().appId', async () => {
    vi.mocked(resolveConfig).mockReturnValueOnce({
      host: 'https://guuey.test',
      apiUrl: 'https://api.guuey.test',
      appId: 'app-from-config',
    });
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ wipeId: 'w1', status: 'queued' }), { status: 202 }),
    );

    await appsByoUserErase(undefined, { sub: 'sub1' });

    expect(lastRequest(fetchSpy).path).toBe('/apps/app-from-config/byo-users/erase');
  });

  it('missing positional appId and no configured appId errors without calling the API', async () => {
    await expect(appsByoUserErase(undefined, { sub: 'sub1' })).rejects.toBeInstanceOf(ExitSignal);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(String(errSpy.mock.calls[0]?.[0])).toContain('No app ID provided');
  });
});

/**
 * `guuey apps byo-user export [appId] --sub <sub> [--thread <id>] [--all]`
 * (guuey#2447) over cliApi's export pair:
 *
 *   GET /v1/apps/{appId}/byo-users/threads?sub=…
 *   GET /v1/apps/{appId}/byo-users/threads/{threadId}/messages?sub=…
 *
 * One page by default; `--all` follows every cursor and writes JSON lines.
 */
describe('appsByoUserExport (guuey#2447)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  let exitSpy: MockInstance<typeof process.exit>;
  let errSpy: MockInstance<typeof console.error>;
  let logSpy: MockInstance<typeof console.log>;

  const summary = (threadId: string) => ({
    threadId,
    userId: 'byo_h',
    userKind: 'byo',
    title: `title ${threadId}`,
    status: 'active',
    lastMessageAt: '2026-10-01T00:00:00.000Z',
    lastMessagePreview: '',
    createdAt: null,
  });
  const msg = (seq: number, text: string) => ({
    seq,
    at: `2026-10-01T00:00:0${seq}.000Z`,
    kind: 'text',
    authorRole: seq % 2 === 1 ? 'user' : 'agent',
    text,
    toolName: null,
    untrustedOrigin: false,
  });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitSignal(typeof code === 'number' ? code : undefined);
    });
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const printed = (): string[] => logSpy.mock.calls.map((c) => String(c[0] ?? ''));

  it('the request path URL-encodes the sub, the thread id and the cursor', () => {
    expect(byoUserExportPath('app1', 'auth0|a b', undefined, undefined)).toBe('/apps/app1/byo-users/threads?sub=auth0%7Ca%20b');
    expect(byoUserExportPath('app1', 's', 't/1', 'c+=')).toBe('/apps/app1/byo-users/threads/t%2F1/messages?sub=s&cursor=c%2B%3D');
  });

  it('the request path URL-encodes the app id too', () => {
    expect(byoUserExportPath('a/b?c', 's', undefined, undefined)).toBe('/apps/a%2Fb%3Fc/byo-users/threads?sub=s');
    expect(byoUserExportPath('a/b', 's', 't', undefined)).toBe('/apps/a%2Fb/byo-users/threads/t/messages?sub=s');
  });

  it("a THREAD 404 prints the thread's own message, not the app-level one", async () => {
    fetchSpy.mockResolvedValue(json({ error: { code: 'THREAD_NOT_FOUND', message: 'Thread t-9 not found' } }, 404));
    await expect(appsByoUserExport('app1', { sub: 's', thread: 't-9' })).rejects.toBeInstanceOf(ExitSignal);
    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
    const printed = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(printed).toContain('Thread t-9 was not found for this end user in app app1');
    expect(printed).not.toContain('not allowed');
  });

  it('a plain NOT_FOUND naming the thread is read by its code, so it keeps the app-level message', async () => {
    fetchSpy.mockResolvedValue(json({ error: { code: 'NOT_FOUND', message: 'Thread t-9 not found' } }, 404));
    await expect(appsByoUserExport('app1', { sub: 's', thread: 't-9' })).rejects.toBeInstanceOf(ExitSignal);
    const printed = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(printed).toContain('App app1 was not found, or this account is not allowed to export it');
    expect(printed).not.toContain('was not found for this end user');
  });

  it('an APP 404 on a thread read keeps the "not found, or not allowed" message', async () => {
    fetchSpy.mockResolvedValue(json({ error: { code: 'NOT_FOUND', message: 'App app1 not found' } }, 404));
    await expect(appsByoUserExport('app1', { sub: 's', thread: 't-9' })).rejects.toBeInstanceOf(ExitSignal);
    const printed = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(printed).toContain('App app1 was not found, or this account is not allowed to export it');
  });

  it('--all JSON lines: the server fields come first, so type/appId/threadId are always the CLI\'s own', async () => {
    fetchSpy.mockImplementation(async (url) => {
      const u = new URL(String(url));
      if (u.pathname === '/apps/app1/byo-users/threads') {
        return json({ appId: 'app1', byoUserId: 'byo_h', threads: [{ ...summary('t-1'), type: 'x', appId: 'other' }], nextCursor: null });
      }
      return json({
        appId: 'app1',
        threadId: 't-1',
        messages: [{ ...msg(1, 'a'), type: 'x', appId: 'other', threadId: 'other' }],
        sealedWithheld: 0,
        nextCursor: null,
      });
    });
    await appsByoUserExport('app1', { sub: 's', all: true });
    const lines = printed().map((l) => JSON.parse(l) as { type: string; appId: string; threadId: string });
    expect(lines.map((l) => [l.type, l.appId, l.threadId])).toEqual([
      ['thread', 'app1', 't-1'],
      ['message', 'app1', 't-1'],
    ]);
  });

  it('default: GETs ONE page of the thread list and prints it', async () => {
    fetchSpy.mockResolvedValue(json({ appId: 'app1', byoUserId: 'byo_h', threads: [summary('t-1')], nextCursor: null }));
    await appsByoUserExport('app1', { sub: 'raw sub' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(lastRequest(fetchSpy)).toEqual({ method: 'GET', path: '/apps/app1/byo-users/threads?sub=raw%20sub', body: undefined });
    expect(printed().join('\n')).toContain('t-1');
  });

  it('--thread GETs one page of that thread and prints its messages', async () => {
    fetchSpy.mockResolvedValue(
      json({ appId: 'app1', threadId: 't-1', messages: [msg(1, 'hello'), msg(2, 'hi there')], sealedWithheld: 1, nextCursor: 'c2' }),
    );
    await appsByoUserExport('app1', { sub: 's', thread: 't-1' });
    expect(lastRequest(fetchSpy).path).toBe('/apps/app1/byo-users/threads/t-1/messages?sub=s');
    const out = printed().join('\n');
    expect(out).toContain('[1]');
    expect(out).toContain('hello');
    expect(out).toContain('hi there');
    expect(out).toContain('1 sealed messages withheld');
    expect(out).toContain('--all');
  });

  it('--json prints the raw page', async () => {
    const page = { appId: 'app1', byoUserId: 'byo_h', threads: [summary('t-1')], nextCursor: null };
    fetchSpy.mockResolvedValue(json(page));
    await appsByoUserExport('app1', { sub: 's', json: true });
    expect(JSON.parse(printed().join('\n'))).toEqual(page);
  });

  it('--all follows every cursor and writes JSON lines: each thread, then its messages', async () => {
    fetchSpy.mockImplementation(async (url) => {
      const u = new URL(String(url));
      const cursor = u.searchParams.get('cursor');
      if (u.pathname === '/apps/app1/byo-users/threads') {
        return cursor === null
          ? json({ appId: 'app1', byoUserId: 'byo_h', threads: [summary('t-1')], nextCursor: 'L2' })
          : cursor === 'L2'
            ? json({ appId: 'app1', byoUserId: 'byo_h', threads: [], nextCursor: 'L3' })
            : json({ appId: 'app1', byoUserId: 'byo_h', threads: [summary('t-2')], nextCursor: null });
      }
      if (u.pathname === '/apps/app1/byo-users/threads/t-1/messages') {
        return cursor === null
          ? json({ appId: 'app1', threadId: 't-1', messages: [msg(1, 'a')], sealedWithheld: 0, nextCursor: 'M2' })
          : json({ appId: 'app1', threadId: 't-1', messages: [msg(2, 'b')], sealedWithheld: 2, nextCursor: null });
      }
      if (u.pathname === '/apps/app1/byo-users/threads/t-2/messages') {
        return json({ appId: 'app1', threadId: 't-2', messages: [msg(1, 'c')], sealedWithheld: 0, nextCursor: null });
      }
      return json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
    });

    await appsByoUserExport('app1', { sub: 's', all: true });

    const lines = printed().map((l) => JSON.parse(l) as { type: string; threadId: string; seq?: number; text?: string });
    expect(lines.map((l) => [l.type, l.threadId, l.seq ?? null])).toEqual([
      ['thread', 't-1', null],
      ['message', 't-1', 1],
      ['message', 't-1', 2],
      ['thread', 't-2', null],
      ['message', 't-2', 1],
    ]);
    // Every page was requested with the cursor the previous page returned.
    const paths = fetchSpy.mock.calls.map((c) => {
      const u = new URL(String(c[0]));
      return u.pathname + u.search;
    });
    expect(paths).toContain('/apps/app1/byo-users/threads?sub=s&cursor=L2');
    expect(paths).toContain('/apps/app1/byo-users/threads?sub=s&cursor=L3');
    expect(paths).toContain('/apps/app1/byo-users/threads/t-1/messages?sub=s&cursor=M2');
    expect(fetchSpy).toHaveBeenCalledTimes(6);
    const summaryLine = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(summaryLine).toContain('2 threads and 3 messages');
    expect(summaryLine).toContain('2 sealed messages withheld');
  });

  it('--all --thread follows only that thread', async () => {
    fetchSpy.mockImplementation(async (url) => {
      const cursor = new URL(String(url)).searchParams.get('cursor');
      return cursor === null
        ? json({ appId: 'app1', threadId: 't-1', messages: [msg(1, 'a')], sealedWithheld: 0, nextCursor: 'M2' })
        : json({ appId: 'app1', threadId: 't-1', messages: [msg(2, 'b')], sealedWithheld: 0, nextCursor: null });
    });
    await appsByoUserExport('app1', { sub: 's', thread: 't-1', all: true });
    expect(printed().map((l) => (JSON.parse(l) as { type: string; seq: number }).seq)).toEqual([1, 2]);
    for (const call of fetchSpy.mock.calls) {
      expect(new URL(String(call[0])).pathname).toBe('/apps/app1/byo-users/threads/t-1/messages');
    }
  });

  it('a refusal (e.g. a workspace key, 403) prints the server message and exits 1, mid-walk too', async () => {
    fetchSpy.mockResolvedValue(
      json({ error: { code: 'FORBIDDEN', message: 'This route is user-scoped and cannot be called with a workspace API key' } }, 403),
    );
    await expect(appsByoUserExport('app1', { sub: 's', all: true })).rejects.toBeInstanceOf(ExitSignal);
    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
    expect(errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n')).toContain('user-scoped');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('missing --sub, or a valueless --thread, errors without calling the API', async () => {
    await expect(appsByoUserExport('app1', {})).rejects.toBeInstanceOf(ExitSignal);
    await expect(appsByoUserExport('app1', { sub: 's', thread: true })).rejects.toBeInstanceOf(ExitSignal);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(String(errSpy.mock.calls[0]?.[0])).toContain('--sub');
  });

  it('missing positional appId falls back to resolveConfig().appId', async () => {
    vi.mocked(resolveConfig).mockReturnValueOnce({
      host: 'https://guuey.test',
      apiUrl: 'https://api.guuey.test',
      appId: 'app-from-config',
    });
    fetchSpy.mockResolvedValue(json({ appId: 'app-from-config', byoUserId: 'b', threads: [], nextCursor: null }));
    await appsByoUserExport(undefined, { sub: 's' });
    expect(lastRequest(fetchSpy).path).toBe('/apps/app-from-config/byo-users/threads?sub=s');
  });
});

/**
 * `guuey apps update --brand-icon-file / --brand-og-image-file` (guuey#138) —
 * the presign → PUT → commit pipeline. The commit writes the app row itself
 * (an immediate single-field save, spec D9), so a file-only invocation must
 * issue NO `PUT /apps/:id`; every server rule (byte cap, magic-byte sniff,
 * per-app cap) stays server-side and the CLI only renders the envelope.
 */
describe('appsUpdate — brand-asset file uploads', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  let exitSpy: MockInstance<typeof process.exit>;
  let errSpy: MockInstance<typeof console.error>;
  let logSpy: MockInstance<typeof console.log>;
  let fixtureDir: string;

  /** Any bytes will do: the CLI never sniffs — the server owns that rule. */
  const ICON_BYTES = Buffer.from('89504e470d0a1a0a', 'hex');

  const UPLOAD_ID = '9f8b6c2a-1111-4222-8333-444455556666';
  const PRESIGN = {
    uploadUrl: `https://bucket.s3.test/stg/app1/${UPLOAD_ID}?sig=1`,
    uploadId: UPLOAD_ID,
    expiresIn: 300,
    contentType: 'image/png',
  };
  const CDN_URL = 'https://assets.dev.sandbox.guueyusercontent.com/app1/abc123.png';

  function fixture(name: string): string {
    const filePath = join(fixtureDir, name);
    writeFileSync(filePath, ICON_BYTES);
    return filePath;
  }

  /** Queues the three pipeline responses: presign 200 → S3 PUT 200 → commit 200. */
  function mockPipeline(
    presign: typeof PRESIGN = PRESIGN,
    field: string = 'brandIconUrl',
  ): void {
    fetchSpy
      .mockResolvedValueOnce(new Response(JSON.stringify(presign), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ url: CDN_URL, field }), { status: 200 }),
      );
  }

  beforeEach(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'guuey-cli-brand-assets-'));
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitSignal(typeof code === 'number' ? code : undefined);
    });
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it('runs presign → PUT → commit with the wire bodies, and no PUT /apps/:id', async () => {
    mockPipeline();

    await appsUpdate('app1', { brandIconFile: fixture('icon.png') });

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(requestAt(fetchSpy, 0)).toEqual({
      method: 'POST',
      path: '/apps/app1/brand-assets/upload',
      body: { field: 'brandIconUrl', contentType: 'image/png', contentLength: ICON_BYTES.length },
    });
    const [putUrl, putInit] = fetchSpy.mock.calls[1] ?? [];
    expect(String(putUrl)).toBe(PRESIGN.uploadUrl);
    expect(putInit?.method).toBe('PUT');
    expect(requestAt(fetchSpy, 2)).toEqual({
      method: 'POST',
      path: '/apps/app1/brand-assets/commit',
      body: { field: 'brandIconUrl', uploadId: UPLOAD_ID },
    });
  });

  it("sets the S3 PUT's Content-Type from the presign response's ECHO, never from the file", async () => {
    // The echoed value is a signed header (spec D3.1): the client must send
    // it byte-for-byte. A deliberately-different echo proves the code reads
    // the response, not its own extension mapping.
    mockPipeline({ ...PRESIGN, contentType: 'image/echo-proof' });

    await appsUpdate('app1', { brandIconFile: fixture('icon.png') });

    const [, putInit] = fetchSpy.mock.calls[1] ?? [];
    expect(putInit?.headers).toEqual({
      'Content-Type': 'image/echo-proof',
      'Content-Length': String(ICON_BYTES.length),
    });
  });

  it.each([
    ['icon.png', 'image/png'],
    ['icon.jpg', 'image/jpeg'],
    ['icon.jpeg', 'image/jpeg'],
    ['icon.webp', 'image/webp'],
  ])('declares %s as %s in the presign body', async (name, contentType) => {
    mockPipeline();

    await appsUpdate('app1', { brandIconFile: fixture(name) });

    expect(requestAt(fetchSpy, 0).body).toEqual({
      field: 'brandIconUrl',
      contentType,
      contentLength: ICON_BYTES.length,
    });
  });

  it('--brand-og-image-file targets the brandOgImageUrl column', async () => {
    mockPipeline(PRESIGN, 'brandOgImageUrl');

    await appsUpdate('app1', { brandOgImageFile: fixture('og.png') });

    expect(requestAt(fetchSpy, 0).body).toEqual({
      field: 'brandOgImageUrl',
      contentType: 'image/png',
      contentLength: ICON_BYTES.length,
    });
    expect(requestAt(fetchSpy, 2).body).toEqual({
      field: 'brandOgImageUrl',
      uploadId: UPLOAD_ID,
    });
  });

  it("prints the field's new CDN URL on success", async () => {
    mockPipeline();

    await appsUpdate('app1', { brandIconFile: fixture('icon.png') });

    const output = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain(CDN_URL);
  });

  it('--json emits the uploaded URL under its field name', async () => {
    mockPipeline();

    await appsUpdate('app1', { brandIconFile: fixture('icon.png'), json: true });

    const printed = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(JSON.parse(printed)).toEqual({ success: true, brandIconUrl: CDN_URL });
  });

  it('combines with other flags: upload first, then ONE PUT /apps/:id without the uploaded field', async () => {
    mockPipeline();
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ app: {} }), { status: 200 }));

    await appsUpdate('app1', { name: 'Renamed', brandIconFile: fixture('icon.png') });

    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(requestAt(fetchSpy, 3)).toEqual({
      method: 'PUT',
      path: '/apps/app1',
      body: { displayName: 'Renamed' },
    });
  });

  it.each([
    [
      { brandIconFile: 'icon.png', brandIconUrl: 'https://cdn.example/icon.png' },
      '--brand-icon-file cannot be combined with --brand-icon-url',
    ],
    [
      { brandOgImageFile: 'og.png', brandOgImageUrl: 'https://cdn.example/og.png' },
      '--brand-og-image-file cannot be combined with --brand-og-image-url',
    ],
  ])('refuses a file flag beside its URL flag without calling the API', async (opts, message) => {
    await expect(appsUpdate('app1', opts)).rejects.toBeInstanceOf(ExitSignal);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(String(errSpy.mock.calls[0]?.[0])).toContain(message);
  });

  it('a bare (value-less) file flag errors without calling the API', async () => {
    // cli.ts maps a value-less flag to '' — the refusal must name the flag.
    await expect(appsUpdate('app1', { brandIconFile: '' })).rejects.toBeInstanceOf(ExitSignal);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(String(errSpy.mock.calls[0]?.[0])).toContain('--brand-icon-file requires a file path');
  });

  it('an unmapped extension errors before any network call, naming the accepted ones', async () => {
    await expect(
      appsUpdate('app1', { brandIconFile: fixture('logo.svg') }),
    ).rejects.toBeInstanceOf(ExitSignal);

    expect(fetchSpy).not.toHaveBeenCalled();
    const printed = String(errSpy.mock.calls[0]?.[0]);
    expect(printed).toContain('.png');
    expect(printed).toContain('export a raster');
  });

  it('an unreadable file errors before any network call', async () => {
    await expect(
      appsUpdate('app1', { brandIconFile: join(fixtureDir, 'missing.png') }),
    ).rejects.toBeInstanceOf(ExitSignal);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(String(errSpy.mock.calls[0]?.[0])).toContain('Cannot read file');
  });

  it('a presign refusal renders the wire envelope message and exits 1 — no PUT, no commit', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: { code: 'VALIDATION_ERROR', message: 'contentLength exceeds 1048576 bytes' },
        }),
        { status: 400 },
      ),
    );

    await expect(
      appsUpdate('app1', { brandIconFile: fixture('icon.png') }),
    ).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const printed = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(printed).toContain('contentLength exceeds 1048576 bytes');
    expect(printed).not.toContain('[object Object]');
  });

  it('a storage refusal (S3 403) prints the typed message, not raw XML, and never commits', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response(JSON.stringify(PRESIGN), { status: 200 }))
      .mockResolvedValueOnce(
        new Response('<?xml version="1.0"?><Error><Code>SignatureDoesNotMatch</Code></Error>', {
          status: 403,
        }),
      );

    await expect(
      appsUpdate('app1', { brandIconFile: fixture('icon.png') }),
    ).rejects.toBeInstanceOf(ExitSignal);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const printed = String(errSpy.mock.calls[0]?.[0]);
    expect(printed).toContain('refused by storage');
    expect(printed).not.toContain('SignatureDoesNotMatch');
  });

  it('a commit refusal renders the wire envelope message and exits 1', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response(JSON.stringify(PRESIGN), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: 'CONFLICT', message: 'upload not found or expired' },
          }),
          { status: 409 },
        ),
      );

    await expect(
      appsUpdate('app1', { brandIconFile: fixture('icon.png') }),
    ).rejects.toBeInstanceOf(ExitSignal);

    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1);
    const printed = errSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(printed).toContain('upload not found or expired');
  });
});

// ─────────────────────────────────────────────────────────────────────
// SYNC GUARD: the brand-asset wire mirrors above vs.
// `backend/libs/cli-wire/brand-assets.ts` (guuey#138, AV-16). Reads both
// sides off disk (nothing importable — the source package is private, the
// CLI is published npm; see `../wire-mirror-parse.ts`) and skips when
// `backend/` is absent — a consumer's installed copy has no monorepo around
// it, and the monorepo is the only place drift can start.
// ─────────────────────────────────────────────────────────────────────

function repoPath(relativeToThisFile: string): string {
  return fileURLToPath(new URL(relativeToThisFile, import.meta.url));
}

const WIRE_BRAND_ASSETS = repoPath('../../../../../backend/libs/cli-wire/brand-assets.ts');
const WIRE_APPS = repoPath('../../../../../backend/libs/cli-wire/apps.ts');
const CLI_APPS = repoPath('./apps.ts');
const haveWire = existsSync(WIRE_BRAND_ASSETS);

/**
 * The body of a `type <name> = …;` union declaration, whitespace-collapsed —
 * `parseInterfaceFields` reads `interface` blocks only, and the
 * first-impression verdict (guuey#1181) is a discriminated union.
 */
function unionBodyOf(source: string, name: string): string {
  // The declaration runs to the first blank line; doc comments on the wire
  // side's members are prose, not shape, and are stripped before comparing.
  const m = new RegExp(String.raw`export type ${name} =([\s\S]*?)\n\n`).exec(source);
  if (!m) throw new Error(`type ${name} not found`);
  return m[1]!
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/;\s*}/g, ' }')
    .trim()
    .replace(/;$/, '');
}

describe.skipIf(!haveWire)(
  'first-impression verdict mirror — sync guard against @guuey-private/cli-wire (guuey#1181)',
  () => {
    it('FirstImpressionVerdict is exactly FirstImpressionVerdictWire, member for member', () => {
      expect(unionBodyOf(readFileSync(CLI_APPS, 'utf8'), 'FirstImpressionVerdict')).toBe(
        unionBodyOf(readFileSync(WIRE_APPS, 'utf8'), 'FirstImpressionVerdictWire'),
      );
    });
    it('CreatedAppOwner is exactly CreatedAppOwnerWire, member for member (guuey#2306)', () => {
      expect(unionBodyOf(readFileSync(CLI_APPS, 'utf8'), 'CreatedAppOwner')).toBe(
        unionBodyOf(readFileSync(WIRE_APPS, 'utf8'), 'CreatedAppOwnerWire'),
      );
    });
    it('the guard is not a tautology — a drifted union fails', () => {
      expect(() => unionBodyOf('export type Other = 1;\n\n', 'FirstImpressionVerdict')).toThrow(/not found/);
      expect(unionBodyOf('export type A =\n  | { x: 1; }\n  /** doc */\n  | { y: 2 };\n\n', 'A')).toBe('| { x: 1 } | { y: 2 }');
    });
  },
);

describe.skipIf(!haveWire)(
  'brand-asset wire mirrors — sync guard against @guuey-private/cli-wire',
  () => {
    // Read lazily inside the cases: at module load `backend/` may be absent
    // (consumer install), and `skipIf` only guards the cases themselves.
    const read = (path: string): string => readFileSync(path, 'utf8');

    // `BrandAssetDeleteBody`/`Response` are deliberately NOT mirrored: the
    // CLI never calls the DELETE route (clearing goes through
    // `--brand-icon-url clear`, the pre-existing PUT path).
    it.each([
      'BrandAssetUploadBody',
      'BrandAssetUploadResponse',
      'BrandAssetCommitBody',
      'BrandAssetCommitResponse',
    ])('%s declares exactly the wire fields, with the same optionality', (name) => {
      expect(parseInterfaceFields(read(CLI_APPS), name)).toEqual(
        parseInterfaceFields(read(WIRE_BRAND_ASSETS), name),
      );
    });

    it('BRAND_ASSET_CONTENT_TYPES is exactly the wire allowlist, in order', () => {
      expect(parseStringLiterals(read(CLI_APPS), 'BRAND_ASSET_CONTENT_TYPES')).toEqual(
        parseStringLiterals(read(WIRE_BRAND_ASSETS), 'BRAND_ASSET_CONTENT_TYPES'),
      );
    });

    it('the guard itself is not a tautology — a drifted fixture fails', () => {
      // A missing interface throws rather than comparing nothing…
      expect(() =>
        parseInterfaceFields('interface Unrelated { a: string; }', 'BrandAssetCommitBody'),
      ).toThrow();
      // …and a dropped/re-optionalized field compares unequal.
      expect(
        parseInterfaceFields(
          'interface BrandAssetCommitBody { uploadId?: string; }',
          'BrandAssetCommitBody',
        ),
      ).not.toEqual(parseInterfaceFields(read(WIRE_BRAND_ASSETS), 'BrandAssetCommitBody'));
    });
  },
);

describe.skipIf(!haveWire)(
  'end-user export wire mirrors — sync guard against @guuey-private/cli-wire (guuey#2447)',
  () => {
    const read = (path: string): string => readFileSync(path, 'utf8');
    const WIRE_BYO_USERS = repoPath('../../../../../backend/libs/cli-wire/byo-users.ts');
    const WIRE_THREADS = repoPath('../../../../../backend/libs/cli-wire/threads.ts');

    it.each([
      ['ByoUserThreadsPageWire', WIRE_BYO_USERS],
      ['ByoUserThreadMessagesPageWire', WIRE_BYO_USERS],
      ['AppThreadSummaryWire', WIRE_THREADS],
      ['AppThreadMessageWire', WIRE_THREADS],
    ])('%s declares exactly the wire fields, with the same optionality', (name, wirePath) => {
      expect(parseInterfaceFields(read(CLI_APPS), name)).toEqual(parseInterfaceFields(read(wirePath), name));
    });

    it('THREAD_NOT_FOUND is the wire code the transcript read answers', () => {
      // `guuey apps byo-user export --thread` prints its thread-level line on exactly this code. A renamed code
      // server-side would print the app-level "not found, or not allowed" line instead, silently.
      expect(parseStringConstant(read(CLI_APPS), 'THREAD_NOT_FOUND')).toBe(
        parseStringConstant(read(WIRE_BYO_USERS), 'THREAD_NOT_FOUND'),
      );
    });

    it('the guard is not a tautology — a dropped field compares unequal', () => {
      expect(
        parseInterfaceFields('interface ByoUserThreadsPageWire { appId: string; threads: string[]; nextCursor: string | null; }', 'ByoUserThreadsPageWire'),
      ).not.toEqual(parseInterfaceFields(read(WIRE_BYO_USERS), 'ByoUserThreadsPageWire'));
    });
  },
);

// ─── guuey#994: archived apps are not "live" rows ────────────────────────────
describe('apps list — archived rows (guuey#994)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const live = { id: 'app-live', displayName: 'qa-801-openai', status: 'active', createdAt: '2026-09-07T00:00:00.000Z', trial: { startedAt: null, endsAt: '2026-09-14T00:00:00.000Z', status: 'active' } };
  const gone = { id: 'app-gone', displayName: 'qa-801-openai', status: 'archived', createdAt: '2026-09-05T00:00:00.000Z', trial: { startedAt: null, endsAt: '2026-09-12T00:00:00.000Z', status: 'active' } };

  it('the row carries a Status column — an archived app is never shaped like a live one', () => {
    expect(appsListRow(gone as unknown as Parameters<typeof appsListRow>[0]).Status).toBe('archived');
    expect(Object.keys(appsListRow(live as unknown as Parameters<typeof appsListRow>[0]))).toEqual(['ID', 'Name', 'Status', 'Trial', 'Created']);
  });

  it('hides archived apps by default and says how many it hid — and how to see them', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ apps: [live, gone] }), { status: 200 }));
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
    try {
      await appsList({});
    } finally {
      spy.mockRestore();
    }
    const output = logs.join('\n');
    expect(output).toContain('app-live');
    expect(output).not.toContain('app-gone');
    expect(output).toContain('1 archived app hidden');
    expect(output).toContain('--all');
  });

  it('--all shows archived apps, marked by their Status', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ apps: [live, gone] }), { status: 200 }));
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
    try {
      await appsList({ all: true });
    } finally {
      spy.mockRestore();
    }
    const output = logs.join('\n');
    expect(output).toContain('app-gone');
    expect(output).toContain('archived');
    expect(output).not.toContain('hidden');
  });
});
