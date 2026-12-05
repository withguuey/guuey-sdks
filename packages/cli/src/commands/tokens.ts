/**
 * guuey tokens -- Manage app-scoped service tokens
 * (`/v1/apps/:appId/service-tokens*`, guuey#217).
 *
 * Usage:
 *   guuey tokens create --label "ggui CI"   # Mint; prints the secret ONCE
 *   guuey tokens create --label "agent server" --scope threads-agent
 *   guuey tokens create --label "my server" --scope session-context
 *   guuey tokens list                       # Prefix + label + scope + lifecycle, never the secret
 *   guuey tokens revoke <tokenId>           # Stamp revokedAt (idempotent)
 *
 * A service token is bound to exactly ONE app and acts on behalf of the
 * owner who minted it. It never expires: revoke is the kill switch. Each
 * scope has its own prefix and reaches exactly one door:
 *
 * - `deploy` (`guuey_svc_*`, the default): the durable headless-CI
 *   credential for agents-as-code, honored only on that app's reconcile
 *   route and deployment reads. Pass it per invocation via `GUUEY_API_KEY`
 *   (honored by every CLI command since guuey#182) or as the raw
 *   `Authorization: Bearer` on direct curl calls.
 * - `threads-agent` (`guuey_agt_*`, guuey#3006): the app's agent server
 *   writing to the hosted thread store as the agent. Set it as
 *   `GUUEY_THREADS_AGENT_TOKEN` in the agent server's environment.
 * - `session-context` (`guuey_ctx_*`, guuey#3972): the builder's server
 *   creating this app's threads for named end users and setting their
 *   session context (`POST /v1/apps/:appId/threads`,
 *   `PUT /v1/apps/:appId/threads/:threadId/context`), and nothing else.
 *   It is tied to the person who minted it (the app's owner, or an admin
 *   of its workspace) and works only while they keep that power over the
 *   app; `guuey tokens list` says when it stopped and why.
 *
 * Mint/list/revoke themselves need your personal login (or PAT), never a
 * service token.
 */

import { requireAuth } from '../auth';
import { resolveConfig } from '../config';
import * as out from '../output';
import { cliApiAuthHeaders } from '../cli-api-headers';

/**
 * Wire mirrors of `backend/libs/cli-wire/service-tokens.ts`. The CLI is a
 * published npm package and cannot depend on the private source package, so
 * it keeps hand-written copies pinned field-for-field by the sync guard in
 * `tokens.test.ts` (widget-keys/domains precedent).
 */
/** The scopes of the service-token family, in the wire's order (`ServiceTokenScope`). */
export const SERVICE_TOKEN_SCOPES = ['deploy', 'threads-agent', 'session-context'] as const;
export type ServiceTokenScope = (typeof SERVICE_TOKEN_SCOPES)[number];

/**
 * The bearer prefix each scope's secret starts with. Pinned against the
 * wire's `SERVICE_TOKEN_PREFIX_BY_SCOPE` by the sync guard in `tokens.test.ts`.
 */
export const SERVICE_TOKEN_PREFIX_BY_SCOPE: { readonly [S in ServiceTokenScope]: string } = {
  deploy: 'guuey_svc_',
  'threads-agent': 'guuey_agt_',
  'session-context': 'guuey_ctx_',
};

function isServiceTokenScope(value: string): value is ServiceTokenScope {
  return (SERVICE_TOKEN_SCOPES as readonly string[]).includes(value);
}

/** `POST /v1/apps/:appId/service-tokens` request body. */
export interface ServiceTokenCreateBody {
  label: string;
  /** Absent = deploy. A server that predates the field ignores it and mints deploy. */
  scope?: ServiceTokenScope;
}

/** Why a session-context token stopped working (the wire's `ServiceTokenStoppedReason`). */
export type ServiceTokenStoppedReason = 'minter-left' | 'minter-not-admin' | 'minter-not-owner';

/** A session-context token's standing, computed by the server at read (the wire's `ServiceTokenStatus`). */
export type ServiceTokenStatus =
  | { state: 'active' }
  | { state: 'stopped'; reason: ServiceTokenStoppedReason };

/**
 * A stopped reason in a builder's words. The wire value is typed as today's closed set, but a NEWER server may send a
 * reason this CLI does not know: that one prints verbatim, so the list still reads.
 */
export function stoppedText(reason: string): string {
  switch (reason) {
    case 'minter-left':
      return 'stopped: the person who created it left the workspace';
    case 'minter-not-admin':
      return 'stopped: the person who created it is no longer a workspace admin';
    case 'minter-not-owner':
      return 'stopped: the person who created it no longer owns this app';
    default:
      return `stopped: ${reason}`;
  }
}

export interface ServiceTokenItem {
  id: string;
  appId: string;
  /** 14-char display tail (`guuey_svc_xxxx` / `guuey_agt_xxxx` / `guuey_ctx_xxxx`), never enough to authenticate. */
  tokenPrefix: string;
  label: string;
  /**
   * The token's scope; a server that predates the field omits it (absent = deploy).
   * Printed verbatim, so a scope newer than this CLI lists instead of failing.
   */
  scope?: ServiceTokenScope;
  /** Unrevoked session-context items only; a server that predates it omits it. */
  status?: ServiceTokenStatus;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

/** `POST /v1/apps/:appId/service-tokens` — 201. */
export interface ServiceTokenCreateResponse {
  /** The ONE time this value exists outside your own storage. */
  token: string;
  item: ServiceTokenItem;
}

/** `GET /v1/apps/:appId/service-tokens` — 200. */
export interface ServiceTokenListResponse {
  items: ServiceTokenItem[];
}

/** `DELETE /v1/apps/:appId/service-tokens/:tokenId` — 200. */
export interface ServiceTokenRevokeResponse {
  id: string;
  revokedAt: string;
}

async function apiRequest(
  pat: string,
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...cliApiAuthHeaders(pat),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

interface RequestContext {
  pat: string;
  baseUrl: string;
  appId: string;
}

/**
 * The ONE revoke request: `guuey tokens revoke` and the create's refusal path
 * (a token minted with a scope other than the one asked for) send exactly this.
 */
function revokeRequest(ctx: RequestContext, tokenId: string): Promise<Response> {
  return apiRequest(ctx.pat, ctx.baseUrl, 'DELETE', `/apps/${ctx.appId}/service-tokens/${tokenId}`);
}

/** Shared prologue: auth + REST base URL + target appId (flag over config). */
function requestContext(flags?: Record<string, string | true>): RequestContext {
  const auth = requireAuth();
  const config = resolveConfig();
  const flagValue = flags?.['app-id'];
  const appId = typeof flagValue === 'string' ? flagValue : config.appId;

  if (!appId) {
    out.error('No app ID found. Run "guuey pull --app-id <id>" to bind an existing app, or pass --app-id <id>.');
    process.exit(1);
  }

  if (!config.apiUrl) {
    out.error('REST API URL not configured.');
    process.exit(1);
  }

  return { pat: auth.pat, baseUrl: config.apiUrl.replace(/\/$/, ''), appId };
}

/** Render the cliApi error envelope (`{ error: { code, message } }`) and exit 1. */
async function handleApiError(res: Response): Promise<never> {
  let message: string;
  try {
    const body: unknown = await res.json();
    message = out.apiErrorMessage(body, `HTTP ${res.status}`);
  } catch {
    message = `HTTP ${res.status} ${res.statusText}`;
  }
  out.error(message);
  process.exit(1);
}

const CREATE_USAGE =
  'Usage: guuey tokens create --label "<what uses this token>" [--scope deploy|threads-agent|session-context]';

export async function tokensCreate(
  flags?: Record<string, string | true>,
): Promise<void> {
  const labelFlag = flags?.['label'];
  const label = typeof labelFlag === 'string' ? labelFlag.trim() : '';
  if (!label) {
    out.error(CREATE_USAGE);
    process.exit(1);
  }

  const scopeFlag = flags?.['scope'];
  if (scopeFlag !== undefined && (typeof scopeFlag !== 'string' || !isServiceTokenScope(scopeFlag))) {
    out.error(`--scope must be one of: ${SERVICE_TOKEN_SCOPES.join(', ')}. ${CREATE_USAGE}`);
    process.exit(1);
  }
  const requested: ServiceTokenScope = scopeFlag ?? 'deploy';

  const ctx = requestContext(flags);
  const { pat, baseUrl, appId } = ctx;

  // The flag is sent only when given, so a plain create stays the body every
  // server has always accepted.
  const body: ServiceTokenCreateBody = scopeFlag === undefined ? { label } : { label, scope: scopeFlag };
  const res = await apiRequest(pat, baseUrl, 'POST', `/apps/${appId}/service-tokens`, body);
  if (!res.ok) await handleApiError(res);
  const data = (await res.json()) as ServiceTokenCreateResponse;

  // A server that predates a scope ignores the field and mints a deploy token,
  // so success is reported only on the server's own word: the echoed scope
  // (absent = deploy) and the secret's prefix must both match what was asked.
  // Otherwise the secret is never printed, and the token the server minted
  // instead is revoked at once with the same request `guuey tokens revoke`
  // sends, so no credential the caller did not ask for is left alive.
  const minted = data.item.scope ?? 'deploy';
  if (minted !== requested || !data.token.startsWith(SERVICE_TOKEN_PREFIX_BY_SCOPE[requested])) {
    const failure = await revokeFailure(ctx, data.item.id);
    const unknownScope = `This guuey server does not know --scope ${requested} yet: it minted a ${minted} token instead`;
    out.error(
      failure === undefined
        ? `${unknownScope}. That token was revoked at once and nothing was printed. Try again once the server is updated.`
        : `${unknownScope}, and revoking it failed (${failure}). Revoke it now: guuey tokens revoke ${data.item.id}${appFlagSuffix(flags)}.`,
    );
    process.exit(1);
  }

  console.log('');
  out.success(`Service token minted for app ${appId} (${data.item.label}, scope ${requested}).`);
  console.log('');
  if (requested === 'threads-agent') {
    console.log('  This secret is shown ONCE. Set it in your agent server\'s environment now:');
    console.log('');
    console.log(`    GUUEY_THREADS_AGENT_TOKEN=${data.token}`);
    console.log('');
    console.log('  It lets this app\'s agent server write to the hosted thread store as');
    console.log('  the agent, and nothing else. It never expires. Revoke it with:');
  } else if (requested === 'session-context') {
    console.log('  This secret is shown ONCE. Store it in your server\'s secrets now:');
    console.log('');
    console.log(`    ${data.token}`);
    console.log('');
    console.log('  Send it as the Authorization bearer. It lets your server create this');
    console.log(`  app's threads (POST /v1/apps/${appId}/threads) and set their session`);
    console.log(`  context (PUT /v1/apps/${appId}/threads/<threadId>/context), and nothing`);
    console.log('  else. It works only while you keep your power over this app. Revoke it with:');
  } else {
    console.log('  This secret is shown ONCE. Store it as a CI secret now:');
    console.log('');
    console.log(`    ${data.token}`);
    console.log('');
    console.log('  Use it headlessly via GUUEY_API_KEY (CLI) or as the raw');
    console.log('  Authorization bearer (curl). Scope: this app\'s reconcile');
    console.log('  route + deployment reads only. It never expires. Revoke it with:');
  }
  console.log('');
  console.log(`    guuey tokens revoke ${data.item.id}${appFlagSuffix(flags)}`);
  console.log('');
}

/**
 * Revoke a token the server minted against the ask: `undefined` when the
 * revoke answered OK, else what went wrong (the HTTP status, or the network
 * error's message), so the caller can say it and name the id to revoke by hand.
 */
async function revokeFailure(ctx: RequestContext, tokenId: string): Promise<string | undefined> {
  try {
    const res = await revokeRequest(ctx, tokenId);
    return res.ok ? undefined : String(res.status);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** ` --app-id <id>` when the caller targeted an app by flag, so a printed recipe targets the same app. */
function appFlagSuffix(flags?: Record<string, string | true>): string {
  const appId = flags?.['app-id'];
  return typeof appId === 'string' ? ` --app-id ${appId}` : '';
}

export async function tokensList(
  flags?: Record<string, string | true>,
): Promise<void> {
  const { pat, baseUrl, appId } = requestContext(flags);

  const res = await apiRequest(pat, baseUrl, 'GET', `/apps/${appId}/service-tokens`);
  if (!res.ok) await handleApiError(res);
  const data = (await res.json()) as ServiceTokenListResponse;

  console.log('');
  if (data.items.length === 0) {
    console.log(`  No service tokens for app ${appId}.`);
    console.log('  Mint one: guuey tokens create --label "<what uses it>"');
    console.log('');
    return;
  }
  for (const item of data.items) {
    const state = item.revokedAt
      ? `✗ revoked ${item.revokedAt}`
      : item.lastUsedAt
        ? `✓ active, last used ${item.lastUsedAt}`
        : '✓ active, never used';
    // guuey#3972: a session-context token tied to a minter who lost their power over the app.
    const stopped = item.status?.state === 'stopped' ? ` · ✗ ${stoppedText(item.status.reason)}` : '';
    console.log(`  ${item.tokenPrefix}…  ${item.label}`);
    console.log(`    id ${item.id} · scope ${item.scope ?? 'deploy'} · created ${item.createdAt} · ${state}${stopped}`);
  }
  console.log('');
}

export async function tokensRevoke(
  tokenId: string | undefined,
  flags?: Record<string, string | true>,
): Promise<void> {
  if (!tokenId) {
    out.error('Usage: guuey tokens revoke <tokenId>  (ids from "guuey tokens list")');
    process.exit(1);
  }

  const ctx = requestContext(flags);
  const { appId } = ctx;

  const res = await revokeRequest(ctx, tokenId);
  if (!res.ok) {
    // This door's 404 is the uniform one in three cases the API never tells
    // apart: no such app, no such token on it, or no write access to the app.
    const body: unknown = await res.json().catch(() => undefined);
    out.error(
      res.status === 404 && out.apiErrorCode(body) === 'NOT_FOUND'
        ? `Service token ${tokenId} was not found on app ${appId}, or this account is not allowed to revoke it. ` +
            'Check the token id ("guuey tokens list"), the app id, and which account you are signed in as ("guuey whoami").'
        : out.apiErrorMessage(body, `HTTP ${res.status} ${res.statusText}`),
    );
    process.exit(1);
  }
  const data = (await res.json()) as ServiceTokenRevokeResponse;

  out.success(`Service token ${data.id} revoked at ${data.revokedAt}. Auth stops within seconds.`);
}
