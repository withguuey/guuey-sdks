/**
 * Tests for `guuey tokens` (`commands/tokens.ts`, guuey#217).
 *
 * The trailing describe block is the SYNC GUARD pinning this module's
 * hand-written wire mirrors against
 * `backend/libs/cli-wire/service-tokens.ts` — the single source cliApi
 * serves those shapes from. Read `../wire-mirror-parse.ts`'s header for
 * why the CLI mirrors instead of importing (published npm package,
 * private source package).
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import {
  SERVICE_TOKEN_PREFIX_BY_SCOPE,
  stoppedText,
  tokensCreate,
  tokensList,
  tokensRevoke,
  type ServiceTokenCreateResponse,
  type ServiceTokenListResponse,
  type ServiceTokenRevokeResponse,
} from './tokens.js';
import { parseInterfaceFields, parseStringLiterals, parseStringRecord } from '../wire-mirror-parse';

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
      appId: 'app-1',
    })),
  };
});

/** Thrown by the process.exit mock so execution stops like the real thing. */
class ExitSignal extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const ITEM = {
  id: 'st-1',
  appId: 'app-1',
  tokenPrefix: 'guuey_svc_abcd',
  label: 'ggui CI',
  createdAt: '2026-08-16T00:00:00.000Z',
};

let fetchMock: MockInstance;
let logs: string[];

beforeEach(() => {
  logs = [];
  fetchMock = vi.spyOn(globalThis, 'fetch');
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitSignal(code);
  }) as never);
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('tokensCreate', () => {
  it('POSTs the label and prints the plaintext-once secret + revoke recipe', async () => {
    const wire: ServiceTokenCreateResponse = {
      token: 'guuey_svc_raw-secret-once',
      item: ITEM,
    };
    fetchMock.mockResolvedValue(jsonResponse(201, wire));

    await tokensCreate({ label: 'ggui CI' });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.guuey.test/apps/app-1/service-tokens');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ label: 'ggui CI' });
    const output = logs.join('\n');
    expect(output).toContain('guuey_svc_raw-secret-once');
    expect(output).toContain('guuey tokens revoke st-1');
  });

  it('exits 1 with usage when --label is missing', async () => {
    await expect(tokensCreate({})).rejects.toThrow(ExitSignal);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('tokensCreate --scope (guuey#3006)', () => {
  const AGT_ITEM = { ...ITEM, id: 'st-9', tokenPrefix: 'guuey_agt_wxyz', label: 'agent server', scope: 'threads-agent' as const };

  it('sends the scope and prints the agent env line once the server echoes it', async () => {
    const wire: ServiceTokenCreateResponse = { token: 'guuey_agt_raw-secret-once', item: AGT_ITEM };
    fetchMock.mockResolvedValue(jsonResponse(201, wire));

    await tokensCreate({ label: 'agent server', scope: 'threads-agent' });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ label: 'agent server', scope: 'threads-agent' });
    const output = logs.join('\n');
    expect(output).toContain('GUUEY_THREADS_AGENT_TOKEN=guuey_agt_raw-secret-once');
    expect(output).toContain('guuey tokens revoke st-9');
    expect(output).not.toContain('GUUEY_API_KEY');
  });

  it('an old server that ignores the scope and mints deploy: the minted token is revoked at once, nothing printed', async () => {
    const wire: ServiceTokenCreateResponse = { token: 'guuey_svc_raw-secret-once', item: ITEM };
    fetchMock
      .mockResolvedValueOnce(jsonResponse(201, wire))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'st-1', revokedAt: '2026-12-05T00:00:00.000Z' }));

    await expect(tokensCreate({ label: 'agent server', scope: 'threads-agent', 'app-id': 'app-1' })).rejects.toThrow(
      ExitSignal,
    );

    const output = logs.join('\n');
    expect(output).toContain(
      'This guuey server does not know --scope threads-agent yet: it minted a deploy token instead. ' +
        'That token was revoked at once and nothing was printed. Try again once the server is updated.',
    );
    expect(output).not.toContain('guuey_svc_raw-secret-once');
    expect(output).not.toContain('minted for app');
  });

  it('an echoed scope whose secret has the wrong prefix is refused and revoked too', async () => {
    const wire: ServiceTokenCreateResponse = { token: 'guuey_svc_raw-secret-once', item: AGT_ITEM };
    fetchMock
      .mockResolvedValueOnce(jsonResponse(201, wire))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'st-9', revokedAt: '2026-12-05T00:00:00.000Z' }));

    await expect(tokensCreate({ label: 'agent server', scope: 'threads-agent' })).rejects.toThrow(ExitSignal);

    const output = logs.join('\n');
    expect(output).not.toContain('guuey_svc_raw-secret-once');
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('https://api.guuey.test/apps/app-1/service-tokens/st-9');
    expect(init.method).toBe('DELETE');
  });

  it('a plain create that comes back as another scope is refused and revoked', async () => {
    const wire: ServiceTokenCreateResponse = { token: 'guuey_agt_raw-secret-once', item: AGT_ITEM };
    fetchMock
      .mockResolvedValueOnce(jsonResponse(201, wire))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'st-9', revokedAt: '2026-12-05T00:00:00.000Z' }));

    await expect(tokensCreate({ label: 'ggui CI' })).rejects.toThrow(ExitSignal);

    expect(logs.join('\n')).not.toContain('guuey_agt_raw-secret-once');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('--scope deploy is sent and accepted with or without the echo', async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, { token: 'guuey_svc_raw-secret-once', item: ITEM }));

    await tokensCreate({ label: 'ggui CI', scope: 'deploy' });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ label: 'ggui CI', scope: 'deploy' });
    expect(logs.join('\n')).toContain('guuey_svc_raw-secret-once');
  });

  it.each([['admin'], [true]] as const)('--scope %s exits 1 before any request', async (scope) => {
    await expect(tokensCreate({ label: 'x', scope })).rejects.toThrow(ExitSignal);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('--scope must be one of: deploy, threads-agent, session-context.');
  });
});

describe('tokensCreate --scope session-context (guuey#3972)', () => {
  const CTX_ITEM = { ...ITEM, id: 'st-7', tokenPrefix: 'guuey_ctx_wxyz', label: 'my server', scope: 'session-context' as const };
  const SECRET = 'guuey_svc_raw-secret-once';

  it('sends the scope and prints the secret once with the two doors it reaches', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { token: 'guuey_ctx_raw-secret-once', item: CTX_ITEM }));

    await tokensCreate({ label: 'my server', scope: 'session-context' });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ label: 'my server', scope: 'session-context' });
    const output = logs.join('\n');
    expect(output).toContain('guuey_ctx_raw-secret-once');
    expect(output).toContain('POST /v1/apps/app-1/threads');
    expect(output).toContain('PUT /v1/apps/app-1/threads/<threadId>/context');
    expect(output).toContain('guuey tokens revoke st-7');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('an old server echoes deploy: exactly one DELETE for that id, then the revoked face; the secret is in no output', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(201, { token: SECRET, item: ITEM }))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'st-1', revokedAt: '2026-12-05T00:00:00.000Z' }));

    await expect(tokensCreate({ label: 'my server', scope: 'session-context' })).rejects.toThrow(ExitSignal);

    const deletes = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit).method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.[0]).toBe('https://api.guuey.test/apps/app-1/service-tokens/st-1');
    const output = logs.join('\n');
    expect(output).toContain(
      'This guuey server does not know --scope session-context yet: it minted a deploy token instead. ' +
        'That token was revoked at once and nothing was printed. Try again once the server is updated.',
    );
    expect(output).not.toContain(SECRET);
  });

  it('the revoke answers 5xx: the face names the status and the id to revoke by hand; the secret is in no output', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(201, { token: SECRET, item: ITEM }))
      .mockResolvedValueOnce(jsonResponse(503, { error: { code: 'SERVICE_UNAVAILABLE', message: 'busy' } }));

    await expect(tokensCreate({ label: 'my server', scope: 'session-context' })).rejects.toThrow(ExitSignal);

    const output = logs.join('\n');
    expect(output).toContain(
      'This guuey server does not know --scope session-context yet: it minted a deploy token instead, ' +
        'and revoking it failed (503). Revoke it now: guuey tokens revoke st-1.',
    );
    expect(output).not.toContain(SECRET);
  });

  it('the revoke never answers (network error): the same face, naming the error and the id', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(201, { token: SECRET, item: ITEM }))
      .mockRejectedValueOnce(new Error('fetch failed'));

    await expect(tokensCreate({ label: 'my server', scope: 'session-context', 'app-id': 'app-1' })).rejects.toThrow(
      ExitSignal,
    );

    const output = logs.join('\n');
    expect(output).toContain('and revoking it failed (fetch failed). Revoke it now: guuey tokens revoke st-1 --app-id app-1.');
    expect(output).not.toContain(SECRET);
  });
});

describe('tokensList', () => {
  it('renders prefix/label/lifecycle and never expects a secret field', async () => {
    const wire: ServiceTokenListResponse = {
      items: [
        { ...ITEM, lastUsedAt: '2026-08-16T01:00:00.000Z' },
        { ...ITEM, id: 'st-2', label: 'old key', revokedAt: '2026-08-10T00:00:00.000Z' },
      ],
    };
    fetchMock.mockResolvedValue(jsonResponse(200, wire));

    await tokensList({});

    const output = logs.join('\n');
    expect(output).toContain('guuey_svc_abcd…');
    expect(output).toContain('scope deploy');
    expect(output).toContain('active, last used');
    expect(output).toContain('revoked');
  });

  it('guuey#3972: a session-context item, its stopped status, and a scope newer than this CLI all list without breaking', async () => {
    const body = {
      items: [
        { ...ITEM, id: 'st-c1', tokenPrefix: 'guuey_ctx_abcd', scope: 'session-context', status: { state: 'active' } },
        {
          ...ITEM,
          id: 'st-c2',
          tokenPrefix: 'guuey_ctx_efgh',
          scope: 'session-context',
          status: { state: 'stopped', reason: 'minter-left' },
        },
        // A list from a server newer than this CLI: an unknown scope and an unknown status shape print, never throw.
        { ...ITEM, id: 'st-n1', tokenPrefix: 'guuey_new_ijkl', scope: 'some-later-scope', status: { state: 'paused' } },
      ],
    };
    fetchMock.mockResolvedValue(jsonResponse(200, body));

    await tokensList({});

    const output = logs.join('\n');
    expect(output).toContain('id st-c1 · scope session-context');
    expect(output).toContain('id st-c2 · scope session-context');
    expect(output).toContain('✗ stopped: the person who created it left the workspace');
    expect(output).not.toContain('minter-left');
    expect(output).toContain('id st-n1 · scope some-later-scope');
  });
});

describe('tokensRevoke', () => {
  it('DELETEs the token path and reports the stamp', async () => {
    const wire: ServiceTokenRevokeResponse = {
      id: 'st-1',
      revokedAt: '2026-08-16T02:00:00.000Z',
    };
    fetchMock.mockResolvedValue(jsonResponse(200, wire));

    await tokensRevoke('st-1', {});

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.guuey.test/apps/app-1/service-tokens/st-1');
    expect(init.method).toBe('DELETE');
  });

  it('exits 1 with usage when the tokenId is missing', async () => {
    await expect(tokensRevoke(undefined, {})).rejects.toThrow(ExitSignal);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the uniform 404 names all three cases it can be: no app, no token, or no write access (guuey#1997)', async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'App app-1 not found' } }));

    await expect(tokensRevoke('st-1', {})).rejects.toThrow(ExitSignal);

    const printed = logs.join('\n');
    expect(printed).toContain(
      'Service token st-1 was not found on app app-1, or this account is not allowed to revoke it.',
    );
    expect(printed).not.toContain('NOT_FOUND: App app-1 not found');
  });

  it('a non-404 failure keeps the API message', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'Token expired' } }));

    await expect(tokensRevoke('st-1', {})).rejects.toThrow(ExitSignal);

    expect(logs.join('\n')).toContain('UNAUTHENTICATED: Token expired');
  });
});

// ─────────────────────────────────────────────────────────────────────
// SYNC GUARD: the wire mirrors above vs.
// `backend/libs/cli-wire/service-tokens.ts`. Reads both sides off disk
// (nothing importable — the source package is private, the CLI is
// published npm; see `../wire-mirror-parse.ts`) and skips when
// `backend/` is absent — a consumer's installed copy has no monorepo
// around it, and the monorepo is the only place drift can start.
// ─────────────────────────────────────────────────────────────────────

function repoPath(relativeToThisFile: string): string {
  return fileURLToPath(new URL(relativeToThisFile, import.meta.url));
}

const WIRE_TOKENS = repoPath('../../../../../backend/libs/cli-wire/service-tokens.ts');
const CLI_TOKENS = repoPath('./tokens.ts');
const haveWire = existsSync(WIRE_TOKENS);

describe.skipIf(!haveWire)('tokens wire mirrors — sync guard against @guuey-private/cli-wire', () => {
  const read = (path: string): string => readFileSync(path, 'utf8');

  it.each([
    'ServiceTokenCreateBody',
    'ServiceTokenItem',
    'ServiceTokenCreateResponse',
    'ServiceTokenListResponse',
    'ServiceTokenRevokeResponse',
  ])('%s declares exactly the wire fields, with the same optionality', (name) => {
    expect(parseInterfaceFields(read(CLI_TOKENS), name)).toEqual(
      parseInterfaceFields(read(WIRE_TOKENS), name),
    );
  });

  it('SERVICE_TOKEN_SCOPES lists exactly the wire ServiceTokenScope union', () => {
    expect(parseStringLiterals(read(CLI_TOKENS), 'SERVICE_TOKEN_SCOPES')).toEqual(
      parseStringLiterals(read(WIRE_TOKENS), 'ServiceTokenScope'),
    );
  });

  it('SERVICE_TOKEN_PREFIX_BY_SCOPE names the wire prefix of each scope', () => {
    expect(parseStringRecord(read(WIRE_TOKENS), 'SERVICE_TOKEN_PREFIX_BY_SCOPE')).toEqual(
      SERVICE_TOKEN_PREFIX_BY_SCOPE,
    );
  });
});

describe('stoppedText: a stopped reason in a builder\'s words (guuey#3972)', () => {
  it.each([
    ['minter-left', 'stopped: the person who created it left the workspace'],
    ['minter-not-admin', 'stopped: the person who created it is no longer a workspace admin'],
    ['minter-not-owner', 'stopped: the person who created it no longer owns this app'],
  ])('%s reads as plain words', (reason, text) => {
    expect(stoppedText(reason)).toBe(text);
  });
  it('a reason this CLI does not know (a newer server) prints verbatim', () => {
    expect(stoppedText('some-later-reason')).toBe('stopped: some-later-reason');
  });
});
