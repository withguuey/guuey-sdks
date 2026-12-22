/**
 * `guuey apps` — App management via the ggui REST API.
 *
 * All operations use PAT auth against the platform REST API.
 */

import { readFileSync } from 'node:fs';
import { GuueyChatTheme } from '@guuey/chat';
import { extname } from 'node:path';
import { resolveConfig, saveConfig, loadConfig, getProjectConfigPath, loadProjectConfig } from '../config';
import { bindAppIdIntoProject } from '../project-binding';
import { isLoggedIn, requireAuth } from '../auth';
import { login } from './login';
import { resolveTargetAppId } from '../app-id';
import * as out from '../output';
import { themeForwardLines, themeForwardOf } from '../theme-forward';
import { type AppUpdateWarningWire, updateWarningsOf } from '../update-warnings';
import { BUILT_FOR_LABEL, isAppBuiltFor, parseBuiltForFlag } from '../built-for';
import { cliApiAuthHeaders } from '../cli-api-headers';
import type { AppProviderKeysWire } from './byok';

/**
 * `GET /v1/apps`'s per-app projection — a strict subset of the server's
 * `AppWire` (`backend/libs/cli-wire/apps.ts`), pinned field-for-field by
 * `wire-sync.test.ts`.
 *
 * NOT a member: `hasBYOK`. It was declared and rendered here (a `BYOK`
 * column in `apps list`, a `BYOK:` line in `apps get`) but `toWire` has
 * NEVER sent it — the field lives on the `GuueyApp` model and is reachable
 * over AppSync, not over this REST surface — so both readings were
 * permanently `undefined` and both surfaces permanently printed `no`. The
 * sync guard is what surfaced it (guuey#33); `guuey byok status` is the
 * command that actually knows, and `apps get` prints its one-line summary
 * (`Keys:`) from the same read (guuey#2412). Same bug class as the
 * `displayName` note below, found the same way.
 */
interface AppSummary {
  id: string;
  /**
   * The wire's `status` (guuey#994). `archived` rows used to list beside
   * live ones with nothing marking them — a builder who had just deleted an
   * app saw it still listed and could `deploy --app-id` into it. `apps list`
   * hides `archived` unless `--all`, and every row shows its status.
   */
  status: 'active' | 'archived' | 'suspended' | 'pending_plan';
  /**
   * The cliApi wire field is `displayName` (see
   * `backend/amplify/functions/cliApi/handlers/apps.ts#AppWire`) — NOT
   * `name`. Reading `.name` here silently rendered an empty column (S5).
   */
  displayName: string;
  createdAt: string;
  /**
   * Free-trial state (guuey#250) — the wire's `AppTrialWire | null`: present
   * ONLY while the app is on a trial (billing resolves to the free tier and
   * the deploy-controller has stamped its clock). `expired` = the platform
   * paused it until a plan is chosen; `null` = paying / comped / not
   * deployed yet.
   */
  trial?: {
    startedAt: string | null;
    endsAt: string;
    status: 'active' | 'expired';
  } | null;
}

/**
 * `GET /v1/apps/:id`. Only fields the server's `AppWire` actually sends —
 * `stylingPrompt` / `webhookUrl` / `rateLimitPerMinute` used to be
 * declared here and printed below, but `toWire` has never returned them,
 * so those lines were permanently dead. They are Console-managed fields;
 * the CLI does not read or write them.
 */
interface AppDetail extends AppSummary {
  /**
   * The app's tier is being held by an admin-issued override (guuey#361) —
   * the wire's boolean FACT (never the override's value, the admin identity,
   * or a timestamp), printed so a builder — or the next operator — sees WHY
   * trial pause / demotion will not fire on this app.
   */
  tierHeldByAdminOverride?: boolean;
  /**
   * The app's slug — a builder's `guuey slug claim`, or the DEFAULT one the
   * platform claims at first Live (guuey#249) — and its standalone page
   * URL, SERVER-composed (`https://<slug>.<slug-agents-domain>/`; the CLI
   * never derives the slug host). Both `null` for a never-deployed,
   * never-claimed app.
   */
  urlSlug?: string | null;
  pageUrl?: string | null;
  allowedDomains?: string[];
  /** Guest (signed-out) access as stored; `null` = the platform default. */
  guestAccess?: boolean | null;
  /** The per-guest daily message cap as stored; `null` = no cap. */
  guestDailyMessageLimit?: number | null;
  userAuthMode?: string | null;
  userAuthConfig?: {
    issuerUrl: string | null;
    audience: string | null;
    /** Standalone-page OIDC client (guuey#141); `null` = page sign-in not registered. */
    oidcClientId?: string | null;
    /** Whether a client secret is stored (sealed) — the secret itself is never echoed. */
    hasOidcClientSecret?: boolean;
  } | null;
  /**
   * Standalone-page branding, echoed as stored (guuey#149) — so
   * `guuey apps get` shows what `guuey apps update --brand-*` wrote.
   */
  brandIconUrl?: string | null;
  brandOgImageUrl?: string | null;
  brandAccent?: string | null;
  /**
   * The EFFECTIVE per-app chat theme (guuey#199/#283) — the wire echoes the
   * projected document, not raw storage, so what prints here is what the
   * widget/portal actually render.
   */
  chatTheme?: GuueyChatTheme | null;
  /**
   * The standalone page's policy object (guuey#140), echoed as stored with
   * defaults applied — so `guuey apps get` shows what `--page` / `--welcome-copy`
   * / `--cta-*` / `--identity-endpoint-url` / `--noindex` wrote.
   */
  standalonePage?: {
    enabled: boolean;
    welcomeCopy: string | null;
    ctaLabel: string | null;
    ctaUrl: string | null;
    identityEndpointUrl: string | null;
    noindex: boolean;
  } | null;
  /**
   * Who the agent is for (guuey#1597), resolved server-side: a row with none
   * reads `customers`. Optional here because a server from before the field
   * sends none (N−1), and then no line is printed.
   */
  builtFor?: string;
  /**
   * Where the app's end users' `home` lives (guuey#2871): a mode, or `null`
   * when the app has none set (read as durable). Optional because a server
   * from before the field sends none (N−1), and then no line is printed. A
   * string, not the mode union, so a mode this CLI does not know still prints.
   */
  homeMode?: string | null;
}

// Type-only export (guuey#1084): `theme-hint.ts` reads `GET /apps/:id` —
// this projection — and derives its read from the mirror instead of
// re-declaring the shape, so the wire-sync guard covers that read too. A
// separate statement, not `export interface`, so the guard's
// `interface AppDetail extends AppSummary {` anchor is untouched.
export type { AppDetail };

/**
 * What a stored theme document MAY look like — every member untrusted
 * (the row is owner-writable and may predate the schema), so the raw read
 * is typed as the STORED shape, never as `GuueyChatTheme`. Mirrors
 * `@guuey-private/cli-wire/chat-theme`'s `StoredChatThemeDocument`.
 */
interface StoredChatThemeDocument {
  name?: unknown;
  mode?: unknown;
  ramps?: unknown;
  colors?: unknown;
  typography?: unknown;
  shape?: unknown;
  courts?: unknown;
}

/**
 * `GET /v1/apps/:id?raw=1` → `stored` (guuey#1130 G08): the app's chat theme
 * AS STORED — `courts.*` and any key the read projection drops, tokens as
 * written. The ONE reader of what a write actually put on the row; what
 * `guuey apps get --theme-json` prints. Mirrors cli-wire's `AppStoredWire`
 * (the wire-sync guard pins the two).
 */
interface AppStoredDetail {
  chatTheme: StoredChatThemeDocument | null;
}

interface AppAccessState {
  guestAccess: boolean | null;
  guestDailyMessageLimit: number | null;
  /**
   * guuey#2455: the app's daily guest total. `null` = no app limit. Optional
   * because a server that predates it echoes NO member, and absent is not
   * `null`: that server never applied the key, so the CLI reports it as not
   * reported, never as unlimited.
   */
  guestAppDailyMessageLimit?: number | null;
  /**
   * guuey#2456: the app's own guest thread window, in days. `null` = none set,
   * so the platform default applies (guuey#2572: there is no off).
   */
  guestThreadTtlDays?: number | null;
  /**
   * guuey#3021: the window in force, in days (the app's own, or the platform
   * default). The ONE member the CLI trusts for what is in force: a server
   * before guuey#3021 echoes none, and absent is not "no window".
   */
  effectiveGuestThreadTtlDays?: number;
}

interface AppListing {
  name: string;
  status?: string;
  visibility?: string;
}

/**
 * Production portal origin for the printed share link — deliberately a
 * single hardcoded constant, not `resolveConfig().portalUrl`. Sandbox/dev
 * envs serve the same `/agent/<appId>` route at a different origin; the
 * `--help` text calls that out rather than making this command silently
 * env-aware.
 */
const PORTAL_ORIGIN = 'https://app.guuey.com';

function getApiBase(): string {
  const config = resolveConfig();
  const apiUrl = config.apiUrl;
  if (!apiUrl) {
    throw new Error(
      'REST API URL not configured. Ensure amplify_outputs.json is present or set GUUEY_API_URL.',
    );
  }
  return apiUrl.replace(/\/$/, '');
}

/**
 * The redirect URI a customer registers at their IdP for the standalone-page
 * OIDC sign-in (guuey#141): the env's ONE relay callback,
 * `https://api.<env-host>/v1/auth/relay/complete`. Derived from the same
 * api base every other call here uses (`…/v1`), so `guuey apps get` prints
 * the byte-exact value the relay sends as `redirect_uri`. Mirror of
 * `@guuey-private/cli-wire`'s `oidcRelayRedirectUri` (this package cannot
 * take the private dep).
 */
export function oidcRelayRedirectUri(apiBase: string = getApiBase()): string {
  const origin = new URL(apiBase).origin;
  return `${origin}/v1/auth/relay/complete`;
}

async function apiRequest(method: string, path: string, body?: unknown): Promise<Response> {
  const auth = requireAuth();
  return fetch(`${getApiBase()}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...cliApiAuthHeaders(auth.pat),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function handleError(
  res: Response,
  prefix?: string,
  app?: { id: string; action: string; threadId?: string },
): Promise<never> {
  let message: string;
  try {
    // cliApi's envelope is `{ error: { code, message } }` (see
    // backend/amplify/functions/shared/response.ts#httpError); older
    // surfaces used `{ error: string }`. `out.apiErrorMessage` renders
    // both and never yields "[object Object]". An app-scoped call names
    // its app and action, so the uniform 404 reads as "not found, or not
    // allowed" rather than a flat "not found" (out.appApiErrorMessage).
    const body: unknown = await res.json();
    message =
      app?.threadId !== undefined && isThreadNotFound(res.status, body)
        ? `Thread ${app.threadId} was not found for this end user in app ${app.id}`
        : app
          ? out.appApiErrorMessage(res.status, body, app.id, app.action, `HTTP ${res.status}`)
          : out.apiErrorMessage(body, `HTTP ${res.status}`);
  } catch {
    message = `HTTP ${res.status} ${res.statusText}`;
  }
  out.error(prefix ? `${prefix}: ${message}` : message);
  process.exit(1);
}

/**
 * True when a 404 names the THREAD, not the app: the export's transcript read
 * passes the app gate first, then answers {@link THREAD_NOT_FOUND} for a
 * thread that is not this end user's in this app. The app-level 404 keeps the
 * "not found, or not allowed" face. Matched on the code, never the message.
 */
function isThreadNotFound(status: number, body: unknown): boolean {
  return status === 404 && out.apiErrorCode(body) === THREAD_NOT_FOUND;
}

/**
 * Build one `out.table` row for `guuey apps list` (pure — no I/O), so the
 * Name-column-uses-`displayName` fix (S5) is unit-testable without a
 * `fetch` mock.
 */
export function appsListRow(a: AppSummary): Record<string, string> {
  return {
    ID: a.id,
    Name: a.displayName,
    Status: a.status,
    Trial: trialLabel(a.trial),
    Created: a.createdAt?.slice(0, 10) ?? '-',
  };
}

/**
 * The one-line trial state (guuey#250) both `apps list` and `apps get`
 * print (pure). `-` when the app is not on a trial; the end DATE while it
 * runs (the day the app pauses without a plan); `EXPIRED — paused until a
 * plan is chosen` past it. Copy stays truthful to the platform: a paused
 * app resumes on its own once a plan is attached, no redeploy.
 */
export function trialLabel(trial: AppSummary['trial']): string {
  if (!trial) return '-';
  const endsOn = trial.endsAt.slice(0, 10);
  return trial.status === 'expired'
    ? `EXPIRED ${endsOn} — paused until a plan is chosen`
    : `ends ${endsOn}`;
}

/**
 * Handle `guuey apps list`.
 */
export async function appsList(opts: { json?: boolean; all?: boolean }): Promise<void> {
  const res = await apiRequest('GET', '/apps');
  if (!res.ok) return handleError(res);

  const data = (await res.json()) as { apps: AppSummary[] };
  // guuey#994: an archived app is not a live one. Hidden by default (both
  // the table and --json — one answer per invocation), shown with --all;
  // the count of hidden rows is always said, so nothing vanishes silently.
  const shown = opts.all ? data.apps : data.apps.filter((a) => a.status !== 'archived');
  const hidden = data.apps.length - shown.length;

  if (opts.json) {
    out.json(shown);
    return;
  }

  out.table(shown.map(appsListRow));
  if (hidden > 0) {
    console.log(`  (${hidden} archived app${hidden === 1 ? '' : 's'} hidden — pass --all to include them)`);
  }
}

/**
 * The two `DeploymentWire` fields this module reads off
 * `GET /apps/:id/deployments` (the full wire lives in
 * `backend/amplify/functions/cliApi/handlers/deploy.ts#DeploymentWire`;
 * `commands/deploy.ts` reads the status-route projection of the same row).
 */
interface DeploymentSummary {
  status: string;
  endpointUrl: string | null;
}

/**
 * The app's live agent endpoint — the newest `'live'` deployment row's
 * `endpointUrl` — or `null` when the app has no live deployment (guuey#134:
 * the URL used to be printed exactly once, by `guuey deploy`, and was
 * otherwise undiscoverable from the CLI).
 *
 * The walk is TEARDOWN-AWARE: an `'undeploying'`/`'undeployed'` row above
 * any `'live'` row means the per-app workload (one shared namespace — the
 * k8s name carries no build number) has been torn down, so an older row
 * still stamped `'live'` is stale, not reachable — code-mode history keeps
 * such rows (nothing supersedes a code-mode predecessor), and printing its
 * URL would advertise a dead endpoint. `'failed'`/`'superseded'`/in-flight
 * rows pass through (a failed redeploy does not take the live app down).
 *
 * Best-effort BY DESIGN: `apps get` must not fail because this OPTIONAL
 * enrichment did — any failure of the history read (network, body stream,
 * unparseable body) reads as "no live endpoint to show". And it reads the
 * route's single newest-first page (50 rows): a live row buried under 50+
 * later-touched rows is not found — the honest answer is then no line,
 * never a wrong one.
 */
async function liveEndpointUrl(appId: string): Promise<string | null> {
  try {
    const res = await apiRequest('GET', `/apps/${appId}/deployments`);
    if (!res.ok) return null;
    const data = (await res.json()) as { deployments: DeploymentSummary[] };
    for (const d of data.deployments) {
      if (d.status === 'undeploying' || d.status === 'undeployed') return null;
      if (d.status === 'live') return d.endpointUrl ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The `Keys:` line of `guuey apps get` (guuey#2412): per provider the next deploy does not run on the
 * platform's managed key, its source and last 4, then the rest as managed. Pure, from the provider-keys
 * read `guuey byok status` prints in full.
 */
export function providerKeysLine(wire: AppProviderKeysWire): string {
  const stored = wire.providers
    .filter((entry) => entry.configured.source !== 'managed')
    .map(({ provider, configured }) =>
      `${provider} ${configured.source} ${configured.keyLast4 === null ? '(last 4 not recorded)' : `••••${configured.keyLast4}`}`,
    );
  if (stored.length === 0) return 'all managed';
  return stored.length < wire.providers.length ? `${stored.join(' · ')} · others managed` : stored.join(' · ');
}

/**
 * The provider-keys read for the `Keys:` line, or `null` when it is not drawn: a server older than the
 * read (404), a credential the read refuses, any failed answer. The line is a summary; `guuey byok status`
 * is the command that reports why a read failed.
 */
async function providerKeysSummary(appId: string): Promise<string | null> {
  const res = await apiRequest('GET', `/apps/${encodeURIComponent(appId)}/keys/providers`);
  if (!res.ok) return null;
  return providerKeysLine((await res.json()) as AppProviderKeysWire);
}

/**
 * Handle `guuey apps get [appId]`.
 */
export async function appsGet(
  appId: string | undefined,
  opts: { json?: boolean; themeJson?: boolean },
): Promise<void> {
  const resolved = appId ?? resolveConfig().appId;
  if (!resolved) {
    out.error('No app ID provided. Pass --app-id or set via: guuey config set app-id <id>');
    process.exit(1);
  }

  if (opts.themeJson) {
    // guuey#1130 G08 — the raw read: the STORED chat-theme document, courts
    // and all, exactly as the row holds it (the plain read and `--json` echo
    // the PROJECTED theme — what renders — which drops `courts.*`). The
    // output is the document ALONE (no endpoint discovery, no wrapper), so
    // `guuey apps get <id> --theme-json > theme.json` round-trips straight
    // into `guuey apps update <id> --chat-theme-file theme.json`.
    const res = await apiRequest('GET', `/apps/${resolved}?raw=1`);
    if (!res.ok) return handleError(res);
    // `stored` is OPTIONAL on the wire read here on purpose: the `?raw=1`
    // door rides the release line, so a platform that does not serve it yet
    // (production until the next release; dev serves it today) answers the
    // plain detail with no `stored` member. Name that and exit 1 — before
    // this guard the flag died on an uncaught TypeError there.
    const data = (await res.json()) as { app: AppDetail; stored?: AppStoredDetail };
    if (data.stored === undefined) {
      out.error(
        'This platform does not serve the stored chat theme yet (dev serves it now; production after the next release). The plain `guuey apps get` still shows the effective theme.',
      );
      process.exit(1);
    }
    out.json(data.stored.chatTheme);
    return;
  }

  const res = await apiRequest('GET', `/apps/${resolved}`);
  if (!res.ok) return handleError(res);

  const data = (await res.json()) as { app: AppDetail };
  const endpointUrl = await liveEndpointUrl(resolved);

  if (opts.json) {
    out.json({ ...data.app, endpointUrl });
    return;
  }

  const app = data.app;
  const keys = await providerKeysSummary(resolved);
  console.log(`App: ${app.displayName} (${app.id})`);
  // guuey#994 — state the lifecycle status, so an archived app (still
  // inspectable before restore) is not indistinguishable from a live one,
  // matching the Status column every `apps list` row now shows. Always
  // printed: the status is a core fact of the app, like Created.
  console.log(`  Status:       ${app.status}`);
  if (endpointUrl) console.log(`  Endpoint:     ${endpointUrl}`);
  // guuey#249 — the shareable page every deployed agent has (default slug
  // at first Live; `guuey slug claim` to change it).
  if (app.pageUrl) console.log(`  Page:         ${app.pageUrl}`);
  if (app.urlSlug) console.log(`  Slug:         ${app.urlSlug}`);
  // guuey#250 — printed whenever the app is on a trial, so a builder sees
  // the pause date (or the pause) without opening the console.
  if (app.trial) console.log(`  Trial:        ${trialLabel(app.trial)}`);
  // guuey#1670 — who the agent is for, in the console's words.
  if (app.builtFor !== undefined && isAppBuiltFor(app.builtFor)) {
    console.log(`  Built for:    ${BUILT_FOR_LABEL[app.builtFor]}`);
  }
  // guuey#2871 — durable or ephemeral home; no line from a server without it.
  if (app.homeMode !== undefined) console.log(`  Home mode:    ${homeModeLabel(app.homeMode)}`);
  // guuey#361 — WHY trial pause / demotion won't fire: an admin override is
  // holding the tier. The boolean is all the wire carries.
  if (app.tierHeldByAdminOverride) console.log(`  Tier:         held by admin override`);
  if (keys !== null) console.log(`  Keys:         ${keys}`);
  if (app.userAuthMode) console.log(`  Auth Mode:    ${app.userAuthMode}`);
  if (app.userAuthConfig?.issuerUrl)
    console.log(`  Issuer:       ${app.userAuthConfig.issuerUrl}`);
  if (app.userAuthConfig?.audience)
    console.log(`  Audience:     ${app.userAuthConfig.audience}`);
  if (app.userAuthConfig?.oidcClientId) {
    // guuey#141 — the app's own IdP signs visitors into the standalone page.
    console.log(
      `  Page sign-in: OIDC redirect (client ${app.userAuthConfig.oidcClientId}, ` +
        `${app.userAuthConfig.hasOidcClientSecret ? 'secret stored' : 'public client'})`,
    );
    console.log(`  Redirect URI: ${oidcRelayRedirectUri()}`);
  }
  if (app.allowedDomains?.length)
    console.log(`  Domains:      ${app.allowedDomains.join(', ')}`);
  if (app.brandIconUrl) console.log(`  Brand Icon:   ${app.brandIconUrl}`);
  if (app.brandOgImageUrl) console.log(`  OG Image:     ${app.brandOgImageUrl}`);
  if (app.brandAccent) console.log(`  Brand Accent: ${app.brandAccent}`);
  if (app.chatTheme) {
    const t = app.chatTheme;
    console.log(
      `  Chat Theme:   ${t.name} (accent ${t.colors.light.accent}` +
        `${t.mode !== undefined ? `, mode ${t.mode}` : ''}` +
        `${t.typography.faces !== undefined ? `, ${t.typography.faces.length} face(s)` : ''})`,
    );
  }
  const page = app.standalonePage;
  if (page) {
    console.log(`  Standalone page: ${page.enabled ? 'on' : 'off'}${page.noindex ? ' (noindex)' : ''}`);
    if (page.welcomeCopy) console.log(`    Welcome:    ${page.welcomeCopy}`);
    if (page.ctaLabel && page.ctaUrl) console.log(`    CTA:        ${page.ctaLabel} → ${page.ctaUrl}`);
    if (page.identityEndpointUrl) console.log(`    Identity:   ${page.identityEndpointUrl}`);
  }
  console.log(`  Created:      ${app.createdAt}`);
}

/**
 * Handle `guuey apps create`. `--for personal|customers` (guuey#1670) sends
 * who the agent is for; absent sends no key and the server reads `customers`.
 *
 * The OWNER (guuey#2306): `--workspace <id|slug>` (else `$GUUEY_WORKSPACE`)
 * sends `workspace`, and the server mints the app there if the caller may
 * create apps in it. `--personal` sends none, whatever the env says. With
 * neither, the app is personal, as it always was. Every success names the
 * owner the SERVER reports; a server too old to read `workspace` answers
 * without `owner`, and a create that asked for one then exits 1, loudly,
 * instead of reporting a success in the wrong place.
 */
/** Where `guuey apps create` saved the new app id (guuey#3263). */
export type CreatedAppBinding =
  | { kind: 'project'; path: string }
  | { kind: 'kept'; path: string; boundAppId: string }
  | { kind: 'unreadable-project'; path: string }
  | { kind: 'global'; path: '~/.guuey/config.json' };

function saveCreatedAppId(appId: string, builtFor: ReturnType<typeof parseBuiltForFlag>): CreatedAppBinding {
  const guueyJsonPath = getProjectConfigPath();
  if (guueyJsonPath !== null) {
    const project = loadProjectConfig();
    if (project !== null && project.appId === undefined) {
      bindAppIdIntoProject({ guueyJsonPath, project, appId, ...(builtFor !== undefined ? { builtFor } : {}) });
      return { kind: 'project', path: guueyJsonPath };
    }
    if (project !== null && project.appId !== undefined) {
      return { kind: 'kept', path: guueyJsonPath, boundAppId: project.appId };
    }
  }
  const existing = loadConfig();
  existing.appId = appId;
  saveConfig(existing);
  return guueyJsonPath !== null
    ? { kind: 'unreadable-project', path: guueyJsonPath }
    : { kind: 'global', path: '~/.guuey/config.json' };
}

/** The one line that says where the new app id went. Exported for tests. */
export function createdAppBindingLine(binding: CreatedAppBinding, appId: string): string {
  switch (binding.kind) {
    case 'project':
      return `Bound: appId saved to ${binding.path}, where guuey agent apply and guuey deploy read it.`;
    case 'kept':
      return (
        `${binding.path} stays bound to app ${binding.boundAppId}; it was not changed. ` +
        `To use the new app there, set "appId": "${appId}" in it, or pass --app-id ${appId}.`
      );
    case 'unreadable-project':
      return (
        `${binding.path} could not be read as a guuey.json, so the app was not bound to it; ` +
        `app-id saved to ~/.guuey/config.json (a project ignores that default). Fix the file and set "appId": "${appId}".`
      );
    case 'global':
      return 'Auto-configured: app-id saved to ~/.guuey/config.json';
  }
}

export async function appsCreate(opts: {
  name?: string;
  json?: boolean;
  /** The raw `--for` flag; validated here, before login or any request. */
  for?: string | true;
  /** The raw `--workspace` flag (id or slug); validated before any request. */
  workspace?: string | true;
  /** `--personal`: the caller's personal workspace, overriding `$GUUEY_WORKSPACE`. */
  personal?: boolean;
}): Promise<void> {
  if (!opts.name) {
    out.error('App name is required. Use: guuey apps create --name "My App"');
    process.exit(1);
  }
  let builtFor: ReturnType<typeof parseBuiltForFlag>;
  try {
    builtFor = parseBuiltForFlag(opts.for);
  } catch (err) {
    out.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const target = resolveCreateWorkspace(opts, process.env);
  if ('error' in target) {
    out.error(target.error);
    process.exit(1);
  }

  // Auto-login if not authenticated
  if (!isLoggedIn()) {
    console.log('Not logged in — opening browser to authenticate...\n');
    await login();
  }

  // cliApi POST /v1/apps expects `displayName` and returns `{ app: {...} }`
  // (the app's own PAT already authorizes deploys — no separate per-app API
  // key is minted anywhere in the CLI).
  const res = await apiRequest('POST', '/apps', {
    displayName: opts.name,
    ...(builtFor !== undefined ? { builtFor } : {}),
    ...(target.workspace !== undefined ? { workspace: target.workspace } : {}),
  });

  if (!res.ok) return handleError(res, 'Failed to create app');

  const data = (await res.json()) as {
    app: { id: string; displayName: string; builtFor?: string };
    owner?: CreatedAppOwner;
    firstImpression?: FirstImpressionVerdict;
  };
  const appId = data.app.id;

  // N-1: a server from before guuey#2306 ignores `workspace` and mints a
  // PERSONAL app. Its answer has no `owner`; that absence is the signal.
  if (target.workspace !== undefined && data.owner === undefined) {
    out.error(
      `The server did not apply the workspace "${target.workspace}" (it predates choosing a workspace on create). ` +
        `App "${data.app.displayName}" (${appId}) was created in your PERSONAL workspace instead. ` +
        `It was not saved as this project's app. Delete it with \`guuey apps delete ${appId}\` ` +
        'and create the app from the console in that workspace, or retry once the server is updated.',
    );
    process.exit(1);
  }
  // An old server's plain create is personal — its app row says so too.
  const owner: CreatedAppOwner | { kind: 'personal'; workspaceId: null } =
    data.owner ?? { kind: 'personal', workspaceId: null };

  // guuey#3263: where the new app id is saved. `agent apply` and `deploy`
  // read a project's app from its guuey.json, never from the global default,
  // so inside a project with no app yet the id is bound THERE. A project
  // already bound to another app keeps its binding. Outside a project the
  // global default is set, as before.
  const binding = saveCreatedAppId(appId, builtFor);

  if (opts.json) {
    out.json({
      appId,
      displayName: data.app.displayName,
      owner,
      // Additive (guuey#3263): the file the id was saved to; null when a bound project kept its own app.
      savedTo: binding.kind === 'kept' ? null : binding.path,
      ...(data.firstImpression !== undefined ? { firstImpression: data.firstImpression } : {}),
    });
    return;
  }

  out.success(`Created app "${opts.name}"`);
  console.log('');
  console.log(`  App ID:   ${appId}`);
  console.log(`  ${ownerLine(owner, target.fromEnv)}`);
  // The server's echo, not the flag: this line states what the app stored.
  const storedFor = data.app.builtFor;
  if (storedFor !== undefined && isAppBuiltFor(storedFor)) {
    console.log(`  Built for: ${BUILT_FOR_LABEL[storedFor]}`);
  }
  console.log('');
  console.log(`  ${createdAppBindingLine(binding, appId)}`);
  // guuey#1181: ONE legible line for a Free wallet — never a silent skip.
  if (data.firstImpression !== undefined && data.firstImpression.entitled === false) {
    console.log('');
    console.log(`  ${data.firstImpression.message}`);
  }
}

/**
 * Who owns an app `POST /v1/apps` just created (guuey#2306). Mirrors
 * `@guuey-private/cli-wire`'s `CreatedAppOwnerWire` — duplicated because the
 * CLI is an OSS package (`apps.test.ts` pins the two member for member).
 */
export type CreatedAppOwner =
  | { kind: 'personal'; workspaceId: string }
  | { kind: 'workspace'; workspaceId: string; name: string; slug: string };

/**
 * The workspace a create asks for (pure — no I/O): `--workspace` wins, then
 * `$GUUEY_WORKSPACE`; `--personal` asks for none. Both flags together, or a
 * valueless `--workspace`, is an error the caller prints before any request.
 */
export function resolveCreateWorkspace(
  opts: { workspace?: string | true; personal?: boolean },
  env: NodeJS.ProcessEnv,
): { workspace: string | undefined; fromEnv: boolean } | { error: string } {
  if (opts.workspace !== undefined && opts.personal === true) {
    return { error: '--workspace and --personal cannot be combined: pass one of them.' };
  }
  if (opts.workspace === true || (typeof opts.workspace === 'string' && opts.workspace.trim() === '')) {
    return { error: '--workspace needs a value: a workspace id or slug (e.g. --workspace my-team).' };
  }
  if (typeof opts.workspace === 'string') return { workspace: opts.workspace.trim(), fromEnv: false };
  if (opts.personal === true) return { workspace: undefined, fromEnv: false };
  const fromEnv = env.GUUEY_WORKSPACE?.trim();
  if (fromEnv !== undefined && fromEnv !== '') return { workspace: fromEnv, fromEnv: true };
  return { workspace: undefined, fromEnv: false };
}

/** The success line naming the owner (pure). */
export function ownerLine(
  owner: CreatedAppOwner | { kind: 'personal'; workspaceId: null },
  fromEnv: boolean,
): string {
  const source = fromEnv ? ', from $GUUEY_WORKSPACE' : '';
  if (owner.kind === 'workspace') return `Workspace: ${owner.name} (${owner.workspaceId})${source}`;
  return owner.workspaceId === null ? 'Workspace: personal' : `Workspace: personal (${owner.workspaceId})${source}`;
}

/**
 * The first-impression entitlement verdict on the create response (guuey#1181).
 * Mirrors `@guuey-private/cli-wire`'s `FirstImpressionVerdictWire` — duplicated
 * here because the CLI is an OSS package and cannot depend on the closed
 * backend (`apps.test.ts` pins the two member for member). Printed verbatim;
 * the CLI never re-derives it. `trial` = the Free wallet's one first-impression
 * taste (guuey#1460); the CLI prints only the not-entitled arm.
 */
export type FirstImpressionVerdict =
  | { entitled: true; entitlement: 'paid' | 'internal' | 'trial' }
  | { entitled: false; message: string; billingUrl: string };

/**
 * Where an app's end users' `home` lives (guuey#2871). `durable` — also what
 * an app that never set it reads as — keeps each user's home between
 * sessions; `ephemeral` starts every session with a fresh one. Mirrors the
 * wire's `APP_HOME_MODES` (the wire-sync guard pins the two).
 */
export const APP_HOME_MODES = ['durable', 'ephemeral'] as const;
export type AppHomeMode = (typeof APP_HOME_MODES)[number];

/**
 * Request body for `PUT /v1/apps/:id`. Mirrors the handler's
 * `UpdateAppBody` (`backend/amplify/functions/cliApi/handlers/apps.ts`) —
 * one contract, both sides.
 *
 * This used to be a `Record<string, unknown>` filled with field names the
 * handler never mapped (`name`, `stylingPrompt`, `webhookUrl`,
 * `rateLimitPerMinute`), so EVERY flag of `guuey apps update` 400'd with
 * "No updatable fields provided". A typed body is what keeps the two
 * sides from drifting apart again silently.
 */
export interface UpdateAppRequest {
  displayName?: string;
  /** `apps update --home` (guuey#2871); `null` (`--home default`) removes it, which reads as `durable`. */
  homeMode?: AppHomeMode | null;
  description?: string;
  allowedDomains?: string[];
  /** Guest (signed-out) access; `null` returns it to the platform default. */
  guestAccess?: boolean | null;
  /** Per-guest daily message cap (`apps access --guest-limit`); `null` clears it. */
  guestDailyMessageLimit?: number | null;
  /** The app's daily guest total (`apps access --guest-app-daily-limit`, guuey#2455); `null` clears it. */
  guestAppDailyMessageLimit?: number | null;
  /**
   * The guest thread window in days (`apps access --guest-thread-ttl-days`,
   * guuey#2573); `null` returns it to the platform default. There is no off.
   */
  guestThreadTtlDays?: number | null;
  userAuthMode?: string;
  userAuthConfig?:
    | {
        issuerUrl: string;
        audience: string;
        /** Standalone-page OIDC client (guuey#141): a string registers, `null` de-registers. */
        oidcClientId?: string | null;
        /** Plaintext ONCE — cliApi seals it under KMS; `null` removes the stored secret. */
        oidcClientSecret?: string | null;
      }
    | null;
  /** Widget wave-2 embed identity-mode policy (ratification #3). */
  widgetEmbedIdentity?: 'identified' | 'anonymous' | null;
  /**
   * Standalone-page branding (guuey#137 slice 3). `null` clears the stored
   * value. These are the APP's branding, not a store listing's: they show up
   * on the agent's own page whether or not it is listed in Discover, which is
   * why `guuey apps publish --icon-url` is gone and these live here.
   *
   * The server validates shape (https, `#rrggbb`, ≤280 single-line copy) plus
   * a WCAG-AA contrast floor on the accent, and returns a 400 naming the
   * field — this command deliberately does NOT mirror those rules, so there
   * is one place to read them and no chance of the two drifting.
   */
  brandIconUrl?: string | null;
  brandOgImageUrl?: string | null;
  brandAccent?: string | null;
  /** Whole-document chat theme replace (guuey#283); `null` clears — the
   *  server's `validateChatTheme` owns every rule, same no-drift posture. */
  chatTheme?: GuueyChatTheme | null;
  /**
   * The standalone page's policy PATCH (guuey#140) — `GuueyApp.standalonePage`.
   * Partial: each member `undefined` = leave, `null` = clear to default, a
   * value = set. Sent verbatim — the server owns every rule (page on/off,
   * ≤280 single-line welcome, ≤40 CTA label, https CTA/identity URLs, the CTA
   * both-or-neither rule) and returns a member-named 400; one place to read
   * them, no drift.
   */
  standalonePage?: {
    enabled?: boolean | null;
    welcomeCopy?: string | null;
    ctaLabel?: string | null;
    ctaUrl?: string | null;
    identityEndpointUrl?: string | null;
    noindex?: boolean | null;
  };
}

/**
 * `--clear` on any branding flag means "unset it". An empty string means the
 * same thing and is accepted for shell-friendliness (`--brand-accent ""`);
 * anything else goes to the server verbatim, unvalidated — see
 * {@link UpdateAppRequest}'s branding block for why the CLI does not mirror
 * the server's rules.
 */
function brandFlagValue(raw: string): string | null {
  return raw === 'clear' || raw.trim() === '' ? null : raw;
}

// ─── Brand-asset upload wire mirrors (guuey#138) ───────────────────────
//
// Mirrors of `backend/libs/cli-wire/brand-assets.ts`, pinned field-for-field
// (and, for the content-type list, member-for-member in order) by the SYNC
// GUARD block in `apps.test.ts` — the CLI is published npm and cannot import
// the private wire package; see `../wire-mirror-parse.ts`.
//
// `BRAND_ASSET_MAX_BYTES` and `MAX_BRAND_ASSETS_PER_APP` are deliberately
// NOT mirrored: `wire-mirror-parse.ts` has no numeric-constant parser, so a
// mirrored number would be an unguardable second copy. The CLI sends
// `contentLength` verbatim and renders the server's field-named 400.

/** Mirror of the wire's declared-type allowlist. GIF and SVG are refused. */
const BRAND_ASSET_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

/** The two `GuueyApp` columns an upload may target — nothing else. */
type BrandAssetField = 'brandIconUrl' | 'brandOgImageUrl';

/** `POST /v1/apps/:appId/brand-assets/upload`. */
export interface BrandAssetUploadBody {
  field: BrandAssetField;
  contentType: string;
  contentLength: number;
}

/** The presign. `contentType` is the SIGNED value — the PUT must send it
 * byte-for-byte or S3 403s with an opaque `SignatureDoesNotMatch`. */
export interface BrandAssetUploadResponse {
  uploadUrl: string;
  uploadId: string;
  expiresIn: number;
  contentType: string;
}

/** `POST /v1/apps/:appId/brand-assets/commit` — the `uploadId`, never a key. */
export interface BrandAssetCommitBody {
  field: BrandAssetField;
  uploadId: string;
}

/** The commit receipt: the row is already written; `url` is the CDN URL now
 * stored in `field`'s column. */
export interface BrandAssetCommitResponse {
  url: string;
  field: BrandAssetField;
}

/**
 * Extension → declared content type for the `--brand-*-file` flags. Local
 * pre-flight only — the server sniffs the actual bytes at commit and owns
 * the rule; what this buys is a legible refusal before any network call,
 * plus the declared value the presign body requires. The result is narrowed
 * through the mirrored allowlist, so a mapping entry can never drift
 * outside what the sync guard pins.
 */
function brandAssetContentTypeFor(
  filePath: string,
): (typeof BRAND_ASSET_CONTENT_TYPES)[number] | null {
  const byExtension: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
  };
  const declared = byExtension[extname(filePath).toLowerCase()];
  return BRAND_ASSET_CONTENT_TYPES.find((t) => t === declared) ?? null;
}

/**
 * One `--brand-*-file` upload: presign → PUT the bytes → commit (guuey#138).
 * The commit itself writes the app row's `field` column, so there is no
 * follow-up `PUT /apps/:id` for this field — an upload is an immediate
 * single-field save.
 */
async function uploadBrandAssetFile(
  appId: string,
  field: BrandAssetField,
  filePath: string,
): Promise<BrandAssetCommitResponse> {
  const contentType = brandAssetContentTypeFor(filePath);
  if (contentType === null) {
    out.error(
      `Cannot infer an image type from ${filePath} — use a .png, .jpg/.jpeg or .webp ` +
        'file. GIF and SVG are not accepted; export a raster for an SVG logo.',
    );
    process.exit(1);
  }

  // `Buffer<ArrayBuffer>`, not bare `Buffer`: the bare annotation widens to
  // `ArrayBufferLike`, which `fetch`'s `BodyInit` refuses — the parameterized
  // type is what `readFileSync` actually returns (`NonSharedBuffer`).
  let bytes: Buffer<ArrayBuffer>;
  try {
    bytes = readFileSync(filePath);
  } catch {
    out.error(`Cannot read file: ${filePath}`);
    process.exit(1);
  }

  const uploadBody: BrandAssetUploadBody = {
    field,
    contentType,
    contentLength: bytes.length,
  };
  const presignRes = await apiRequest('POST', `/apps/${appId}/brand-assets/upload`, uploadBody);
  if (!presignRes.ok) return handleError(presignRes, `Failed to start ${field} upload`);
  const presign = (await presignRes.json()) as BrandAssetUploadResponse;

  // Content-Type MUST be the presign response's echoed value — it is a
  // signed header, so any variant spelling 403s. Same PUT shape as the
  // deploy tarball upload.
  const putRes = await fetch(presign.uploadUrl, {
    method: 'PUT',
    body: bytes,
    headers: {
      'Content-Type': presign.contentType,
      'Content-Length': String(bytes.length),
    },
  });
  if (!putRes.ok) {
    // A typed message, never the raw S3 XML: a 403 here usually means the
    // presign window elapsed — re-running mints a fresh URL.
    out.error(
      `Upload of ${filePath} was refused by storage (HTTP ${putRes.status}). ` +
        'Re-run the command to mint a fresh upload URL.',
    );
    process.exit(1);
  }

  const commitBody: BrandAssetCommitBody = { field, uploadId: presign.uploadId };
  const commitRes = await apiRequest('POST', `/apps/${appId}/brand-assets/commit`, commitBody);
  if (!commitRes.ok) return handleError(commitRes, `Failed to commit ${field} upload`);
  return (await commitRes.json()) as BrandAssetCommitResponse;
}

/**
 * Build the `apps update` request body from parsed flags (pure — no I/O,
 * so the wire shape is unit-testable without a `fetch` mock).
 *
 * Returns a `string` instead of a body when the flag combination is
 * unusable, so the caller can print it and exit non-zero. Catching
 * these locally beats a server round-trip for something the CLI can see.
 */
export function buildUpdateAppBody(opts: {
  name?: string;
  description?: string;
  domains?: string;
  authMode?: string;
  issuerUrl?: string;
  audience?: string;
  clearAuthConfig?: boolean;
  oidcClientId?: string;
  oidcClientSecret?: string;
  clearOidcClient?: boolean;
  widgetEmbedIdentity?: string;
  home?: string;
  brandIconUrl?: string;
  brandOgImageUrl?: string;
  brandAccent?: string;
  page?: string;
  welcomeCopy?: string;
  ctaLabel?: string;
  ctaUrl?: string;
  identityEndpointUrl?: string;
  noindex?: string;
}): UpdateAppRequest | string {
  const body: UpdateAppRequest = {};
  if (opts.name) body.displayName = opts.name;
  if (opts.description) body.description = opts.description;
  if (opts.domains !== undefined) {
    // An explicit empty string clears the allowlist; the server validates
    // and normalizes every entry (`validateAllowedDomains`).
    body.allowedDomains =
      opts.domains.trim() === ''
        ? []
        : opts.domains
            .split(',')
            .map((d) => d.trim())
            .filter((d) => d !== '');
  }
  if (opts.authMode) body.userAuthMode = opts.authMode;

  const hasIssuerPair = Boolean(opts.issuerUrl) || Boolean(opts.audience);
  // The standalone-page OIDC client (guuey#141) rides the SAME wire member —
  // the server merges it onto the stored binding, but the wire needs the
  // issuer/audience pair alongside (both-or-neither on the server too), so
  // the client flags require the pair on the same invocation.
  const hasOidcClient =
    opts.oidcClientId !== undefined || opts.oidcClientSecret !== undefined || opts.clearOidcClient;
  if (opts.clearAuthConfig && (hasIssuerPair || hasOidcClient)) {
    return '--clear-auth-config cannot be combined with --issuer-url / --audience / --oidc-client-*.';
  }
  if (opts.clearOidcClient && (opts.oidcClientId !== undefined || opts.oidcClientSecret !== undefined)) {
    return '--clear-oidc-client cannot be combined with --oidc-client-id / --oidc-client-secret.';
  }
  if (opts.clearAuthConfig && opts.authMode === 'byo') {
    return byoNoBindingMessage();
  }
  if (opts.clearAuthConfig) {
    body.userAuthConfig = null;
  } else if (hasIssuerPair || hasOidcClient) {
    // Both-or-neither: a half-configured issuer binding verifies nothing,
    // so the server rejects it too — this just fails faster.
    if (!opts.issuerUrl || !opts.audience) {
      return hasOidcClient
        ? '--oidc-client-id / --oidc-client-secret / --clear-oidc-client need --issuer-url and --audience on the same call.'
        : '--issuer-url and --audience must be provided together.';
    }
    body.userAuthConfig = { issuerUrl: opts.issuerUrl, audience: opts.audience };
    if (opts.clearOidcClient) {
      body.userAuthConfig.oidcClientId = null;
    } else {
      if (opts.oidcClientId !== undefined) {
        if (opts.oidcClientId.trim() === '') return '--oidc-client-id requires a value.';
        body.userAuthConfig.oidcClientId = opts.oidcClientId;
      }
      if (opts.oidcClientSecret !== undefined) {
        // An empty value removes the stored secret (public client from now on).
        body.userAuthConfig.oidcClientSecret =
          opts.oidcClientSecret.trim() === '' ? null : opts.oidcClientSecret;
      }
    }
  }

  if (opts.widgetEmbedIdentity !== undefined) {
    if (opts.widgetEmbedIdentity === 'clear') {
      body.widgetEmbedIdentity = null;
    } else if (
      opts.widgetEmbedIdentity === 'identified' ||
      opts.widgetEmbedIdentity === 'anonymous'
    ) {
      body.widgetEmbedIdentity = opts.widgetEmbedIdentity;
    } else {
      return (
        `--widget-embed-identity must be one of: identified, anonymous, clear ` +
        `(got "${opts.widgetEmbedIdentity}").`
      );
    }
  }

  // guuey#2871: `default` sends null, which removes the field (read as durable).
  if (opts.home !== undefined) {
    if (opts.home === 'default') {
      body.homeMode = null;
    } else {
      const mode = APP_HOME_MODES.find((m) => m === opts.home);
      if (mode === undefined) {
        return `--home must be one of: durable, ephemeral, default (got "${opts.home}").`;
      }
      body.homeMode = mode;
    }
  }

  // Standalone-page branding. Sent verbatim (or as an explicit `null` clear);
  // the server owns every rule and returns a field-named 400.
  if (opts.brandIconUrl !== undefined) {
    body.brandIconUrl = brandFlagValue(opts.brandIconUrl);
  }
  if (opts.brandOgImageUrl !== undefined) {
    body.brandOgImageUrl = brandFlagValue(opts.brandOgImageUrl);
  }
  if (opts.brandAccent !== undefined) {
    body.brandAccent = brandFlagValue(opts.brandAccent);
  }

  // The standalone page's policy object (guuey#140). Every page flag composes
  // into ONE `standalonePage` partial patch; the string members keep the
  // branding clear convention (empty string or 'clear' unsets), the two
  // switches take on|off ('clear' restores the default). The server owns the
  // rules and returns a member-named 400.
  const page: NonNullable<UpdateAppRequest['standalonePage']> = {};
  if (opts.page !== undefined) {
    const flag = onOffFlag(opts.page, '--page');
    if (typeof flag === 'string') return flag;
    page.enabled = flag;
  }
  if (opts.noindex !== undefined) {
    const flag = onOffFlag(opts.noindex, '--noindex');
    if (typeof flag === 'string') return flag;
    page.noindex = flag;
  }
  if (opts.welcomeCopy !== undefined) page.welcomeCopy = brandFlagValue(opts.welcomeCopy);
  if (opts.ctaLabel !== undefined) page.ctaLabel = brandFlagValue(opts.ctaLabel);
  if (opts.ctaUrl !== undefined) page.ctaUrl = brandFlagValue(opts.ctaUrl);
  if (opts.identityEndpointUrl !== undefined) {
    page.identityEndpointUrl = brandFlagValue(opts.identityEndpointUrl);
  }
  if (Object.keys(page).length > 0) body.standalonePage = page;

  if (Object.keys(body).length === 0) {
    return NO_UPDATE_FIELDS_MESSAGE;
  }
  return body;
}

/**
 * The one `buildUpdateAppBody` refusal `appsUpdate` may tolerate: an empty
 * PUT body is fine when a `--brand-*-file` upload is doing the saving (the
 * commit writes the row itself — no PUT needed). Compared by identity there,
 * so every OTHER refusal (half issuer pair, bad enum value, …) still exits.
 */
const NO_UPDATE_FIELDS_MESSAGE =
  'No fields to update. Use --name, --description, --domains, --auth-mode, ' +
  '--issuer-url + --audience, --clear-auth-config, --oidc-client-id, ' +
  '--oidc-client-secret, --clear-oidc-client, --widget-embed-identity, --home, ' +
  '--brand-icon-url, --brand-og-image-url, --brand-icon-file, ' +
  '--brand-og-image-file, --brand-accent, --chat-theme-file, ' +
  '--clear-chat-theme, --page, --welcome-copy, ' +
  '--cta-label, --cta-url, --identity-endpoint-url, or --noindex.';

/**
 * An `on|off|clear` switch flag: `true` / `false` to set, `null` to restore
 * the server default (which is what a bare flag or an empty value means too),
 * or a usage message.
 */
function onOffFlag(raw: string, flag: string): boolean | null | string {
  const v = raw.trim().toLowerCase();
  if (v === 'on') return true;
  if (v === 'off') return false;
  if (v === '' || v === 'clear') return null;
  return `${flag} must be one of: on, off, clear (got "${raw}").`;
}

/**
 * Handle `guuey apps update [appId]`.
 *
 * The two `--brand-*-file` flags (guuey#138) run the upload pipeline instead
 * of joining the `PUT /apps/:id` body: each one is an immediate single-field
 * save through `POST …/brand-assets/commit`, which writes the row itself. The
 * remaining flags still travel as one PUT, issued after the uploads so a
 * refused file never leaves a half-applied update behind it.
 */
export async function appsUpdate(
  appId: string | undefined,
  opts: {
    name?: string;
    description?: string;
    domains?: string;
    authMode?: string;
    issuerUrl?: string;
    audience?: string;
    clearAuthConfig?: boolean;
    oidcClientId?: string;
    oidcClientSecret?: string;
    clearOidcClient?: boolean;
    widgetEmbedIdentity?: string;
    home?: string;
    brandIconUrl?: string;
    brandOgImageUrl?: string;
    brandIconFile?: string;
    brandOgImageFile?: string;
    brandAccent?: string;
    chatThemeFile?: string;
    clearChatTheme?: boolean;
    page?: string;
    welcomeCopy?: string;
    ctaLabel?: string;
    ctaUrl?: string;
    identityEndpointUrl?: string;
    noindex?: string;
    json?: boolean;
  },
): Promise<void> {
  const resolved = appId ?? resolveConfig().appId;
  if (!resolved) {
    out.error('No app ID provided.');
    process.exit(1);
  }

  // A file upload and a URL write name the same column — refuse the
  // ambiguity instead of silently picking a winner.
  if (opts.brandIconFile !== undefined && opts.brandIconUrl !== undefined) {
    out.error('--brand-icon-file cannot be combined with --brand-icon-url.');
    process.exit(1);
  }
  if (opts.brandOgImageFile !== undefined && opts.brandOgImageUrl !== undefined) {
    out.error('--brand-og-image-file cannot be combined with --brand-og-image-url.');
    process.exit(1);
  }
  if (opts.brandIconFile !== undefined && opts.brandIconFile.trim() === '') {
    out.error('--brand-icon-file requires a file path.');
    process.exit(1);
  }
  if (opts.brandOgImageFile !== undefined && opts.brandOgImageFile.trim() === '') {
    out.error('--brand-og-image-file requires a file path.');
    process.exit(1);
  }

  const uploads: Array<{ field: BrandAssetField; filePath: string }> = [];
  if (opts.brandIconFile !== undefined) {
    uploads.push({ field: 'brandIconUrl', filePath: opts.brandIconFile });
  }
  if (opts.brandOgImageFile !== undefined) {
    uploads.push({ field: 'brandOgImageUrl', filePath: opts.brandOgImageFile });
  }

  // Chat theme (guuey#283): a whole-document write from a JSON file, or an
  // explicit clear. Kit-schema parse client-side (lenient — unknown keys
  // survive, per the additive-evolution rule); the platform's grammar/floor
  // rules stay server-side and surface verbatim with their field paths.
  if (opts.chatThemeFile !== undefined && opts.clearChatTheme === true) {
    out.error('--chat-theme-file cannot be combined with --clear-chat-theme.');
    process.exit(1);
  }
  if (opts.chatThemeFile !== undefined && opts.chatThemeFile.trim() === '') {
    out.error('--chat-theme-file requires a file path.');
    process.exit(1);
  }
  let themeChange: { value: GuueyChatTheme | null } | undefined;
  if (opts.clearChatTheme === true) {
    themeChange = { value: null };
  } else if (opts.chatThemeFile !== undefined) {
    let raw: string;
    try {
      raw = readFileSync(opts.chatThemeFile, 'utf8');
    } catch {
      out.error(`Could not read ${opts.chatThemeFile}.`);
      process.exit(1);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      out.error(`${opts.chatThemeFile} is not valid JSON.`);
      process.exit(1);
    }
    const parsedTheme = GuueyChatTheme.safeParse(parsedJson);
    if (!parsedTheme.success) {
      const first = parsedTheme.error.issues[0];
      const where = first && first.path.length > 0 ? ` at ${first.path.join('.')}` : '';
      out.error(
        `${opts.chatThemeFile} is not a GuueyChatTheme document${where}: ${first?.message ?? 'invalid'}`,
      );
      process.exit(1);
    }
    themeChange = { value: parsedTheme.data };
  }

  const built = buildUpdateAppBody(opts);
  let body: UpdateAppRequest | string = built;
  if (built === NO_UPDATE_FIELDS_MESSAGE && themeChange !== undefined) {
    // The theme change alone is a real update — start from an empty PUT.
    body = {};
  }
  if (typeof body === 'string' && (body !== NO_UPDATE_FIELDS_MESSAGE || uploads.length === 0)) {
    out.error(body);
    process.exit(1);
  }
  if (typeof body !== 'string' && themeChange !== undefined) {
    body.chatTheme = themeChange.value;
  }

  // Two writes would leave an app in byo with no issuer binding, and so
  // refusing sign-ins from its own identity provider: `--auth-mode byo` without the issuer
  // pair on an app that stores none, and `--clear-auth-config` on an app
  // stored in byo without a mode switch on the same call. Both are decided by
  // one read of the app, before any upload or PUT, so a refusal leaves the
  // app untouched. The read is kept for the embed-origin check below.
  let storedApp: AppDetail | undefined;
  if (typeof body !== 'string') {
    const armsByoUnbound = body.userAuthMode === 'byo' && body.userAuthConfig === undefined;
    const clearsWithoutModeSwitch = body.userAuthConfig === null && body.userAuthMode === undefined;
    if (armsByoUnbound || clearsWithoutModeSwitch) {
      const res = await apiRequest('GET', `/apps/${resolved}`);
      if (!res.ok) return handleError(res);
      storedApp = ((await res.json()) as { app: AppDetail }).app;
      if (armsByoUnbound && !hasStoredIssuerBinding(storedApp)) {
        out.error(byoNoBindingMessage(resolved));
        process.exit(1);
      }
      if (clearsWithoutModeSwitch && storedApp.userAuthMode === 'byo') {
        out.error(byoClearBindingMessage(resolved));
        process.exit(1);
      }
    }
  }

  const uploaded: BrandAssetCommitResponse[] = [];
  for (const upload of uploads) {
    uploaded.push(await uploadBrandAssetFile(resolved, upload.field, upload.filePath));
  }

  // guuey#1415: what the CARD side did on a theme-affecting update — said
  // after the success line, never as a failure (the row write stood).
  let cardLines: string[] = [];
  // guuey#2515: what the server says about the row the write left (e.g. byo
  // with a binding that does not serve) — printed after the success line,
  // never as a failure.
  let warnings: AppUpdateWarningWire[] = [];
  // guuey#2871: the home mode the server echoes; `undefined` = no member.
  let homeMode: string | null | undefined;
  if (typeof body !== 'string') {
    const res = await apiRequest('PUT', `/apps/${resolved}`, body);
    if (!res.ok) return handleError(res);
    let answer: unknown;
    try {
      answer = await res.json();
    } catch {
      answer = undefined;
    }
    cardLines = themeForwardLines(themeForwardOf(answer));
    warnings = updateWarningsOf(answer);
    homeMode = homeModeOf(answer);
  }
  const sentHome = typeof body !== 'string' && body.homeMode !== undefined;

  if (opts.json) {
    out.json({
      success: true,
      ...Object.fromEntries(uploaded.map((commit) => [commit.field, commit.url])),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(sentHome && homeMode !== undefined ? { homeMode } : {}),
    });
    return;
  }
  for (const commit of uploaded) {
    out.success(`${commit.field} set to ${commit.url}`);
  }
  if (typeof body !== 'string') {
    out.success(`Updated app ${resolved}`);
    if (sentHome) console.log(`  Home mode: ${homeModeLabel(homeMode)}`);
    for (const line of cardLines) console.error(line);
    out.printWarnings(warnings);
  }

  // Arming byo is the moment the embed-origin gap becomes real (guuey#186
  // Gap 2). When `--domains` rode the same call the final allowlist is
  // known right here (non-empty ⇒ no gap; explicit clear ⇒ gap); otherwise
  // re-read the app so an allowlist configured earlier correctly
  // suppresses the warning.
  if (opts.authMode === 'byo') {
    const gap =
      opts.domains !== undefined
        ? opts.domains.trim() === ''
        : storedApp !== undefined
          ? byoEmbedOriginGap({ userAuthMode: 'byo', allowedDomains: storedApp.allowedDomains })
          : await fetchByoOriginGap(resolved);
    if (gap) printByoOriginWarning(resolved);
  }
}

/**
 * The app's home mode from a `PUT /apps/:id` answer (guuey#2871): the
 * echoed `app.homeMode` — `null` when the app has none (read as durable), a
 * string kept verbatim so a mode this CLI does not know still prints, or
 * `undefined` when the answer carries no such member (a server that predates
 * the setting). Absent is not `null`: the CLI never reports a mode for it.
 */
export function homeModeOf(answer: unknown): string | null | undefined {
  if (answer === null || typeof answer !== 'object') return undefined;
  const app = (answer as { app?: unknown }).app;
  if (app === null || typeof app !== 'object' || !('homeMode' in app)) return undefined;
  const mode = (app as { homeMode?: unknown }).homeMode;
  if (mode === null) return null;
  return typeof mode === 'string' ? mode : undefined;
}

/** "durable" | "ephemeral" | "default (durable)" | not reported — see {@link homeModeOf}. */
function homeModeLabel(mode: string | null | undefined): string {
  if (mode === undefined) return 'not reported by this server (it may not support this setting yet)';
  return mode === null ? 'default (durable)' : mode;
}

/**
 * Handle `guuey apps delete [appId]`.
 */
export async function appsDelete(
  appId: string | undefined,
  opts: { json?: boolean },
): Promise<void> {
  const resolved = appId ?? resolveConfig().appId;
  if (!resolved) {
    out.error('No app ID provided. Pass an app ID or set via: guuey config set app-id <id>');
    process.exit(1);
  }

  if (!opts.json) {
    const readline = await import('node:readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise<string>((resolve) => {
      rl.question(
        `Delete app ${resolved}? It is archived now and deleted for good after 30 days; ` +
          `"guuey apps recover ${resolved}" brings it back until then. (y/N) `,
        resolve,
      );
    });
    rl.close();

    if (answer.toLowerCase() !== 'y') {
      console.log('Cancelled.');
      return;
    }
  }

  const res = await apiRequest('DELETE', `/apps/${resolved}`);
  if (!res.ok) return handleError(res, undefined, { id: resolved, action: 'archive' });

  const data = (await res.json()) as {
    archived: boolean;
    appId: string;
    scheduledDeleteAt: string;
    teardown?: { buildNumber: number; status: string };
  };

  // Clear local config if this was the active app
  const config = loadConfig();
  if (config.appId === resolved) {
    delete config.appId;
    delete config.apiKey;
    saveConfig(config);
  }

  if (opts.json) {
    out.json(data);
  } else {
    out.success(`Archived app ${resolved}`);
    console.log(`  Hard delete scheduled: ${data.scheduledDeleteAt.slice(0, 10)}`);
    if (data.teardown) {
      console.log(
        `  Tearing down live deployment (build #${data.teardown.buildNumber})`,
      );
    }
  }
}

/**
 * Handle `guuey apps recover [appId]` — the undo for `guuey apps archive`.
 *
 * Live since guuey#41. It was a `notYetAvailable` stub before that, because
 * the platform's restore only cancelled the deletion request: the app came
 * back with its widget signing key still revoked, so every embed stayed dark
 * behind a 404 JWKS. Restore now un-revokes that key — the app's original
 * `kid` and app secret, so nothing the customer deployed has to change — which
 * is why `signingKey` is reported below rather than assumed.
 *
 * The one thing recover does NOT bring back is the per-app subscription
 * archive cancelled. Resubscribing means charging, and that is a decision the
 * builder makes at checkout, not a side effect of an undo — so the app returns
 * on free-tier limits until they resubscribe in the console, and this says so
 * out loud rather than letting the next deploy fail with a tier error.
 */
export async function appsRecover(
  appId: string | undefined,
  opts: { json?: boolean },
): Promise<void> {
  if (!appId) {
    out.error('App ID is required. Use: guuey apps recover <appId>');
    process.exit(1);
  }

  const res = await apiRequest('POST', `/apps/${appId}/recover`);
  if (!res.ok) return handleError(res, undefined, { id: appId, action: 'recover' });

  const data = (await res.json()) as {
    recovered: boolean;
    appId: string;
    requestedAt: string;
    signingKey:
      | 'restored'
      | 'already-live'
      | 'left-revoked'
      | 'no-enrolment'
      | 'unprovisioned';
  };

  if (opts.json) {
    out.json(data);
    return;
  }

  out.success(`Recovered app ${appId}`);
  if (data.signingKey === 'restored' || data.signingKey === 'already-live') {
    console.log('  Widget signing key is live again — embeds need no changes.');
  } else if (data.signingKey === 'left-revoked') {
    console.log(
      '  Widget signing key stays revoked — you revoked it yourself, so recover',
    );
    console.log(
      '  left it alone. Run `guuey widget keys create` to re-enrol (new app secret).',
    );
  }
  console.log(
    '  Billing was not resumed: the app is on free-tier limits until you',
  );
  console.log('  resubscribe in the console.');
}

/**
 * Handle `guuey apps access [appId]`.
 *
 * `PUT /apps/:id` admits a personal app's creator, or an owner or admin of
 * the owning workspace (a user login, never a workspace key). Anyone else
 * gets cliApi's uniform 404, the same face as a missing app, which the CLI
 * renders as "not found, or not allowed" (see `guuey apps access --help`).
 */
export async function appsAccess(
  appId: string | undefined,
  opts: {
    guests?: string | true;
    guestLimit?: string | true;
    /** `--guest-app-daily-limit` (guuey#2455): the app's daily guest total. */
    guestAppDailyLimit?: string | true;
    /** `--guest-thread-ttl-days` (guuey#2573): the guest thread window, `n` days or `default`. */
    guestThreadTtlDays?: string | true;
    json?: boolean;
  },
): Promise<void> {
  const resolved = appId ?? resolveConfig().appId;
  if (!resolved) {
    out.error('No app ID provided. Pass an app ID or set via: guuey config set app-id <id>');
    process.exit(1);
  }

  if (
    opts.guests === undefined &&
    opts.guestLimit === undefined &&
    opts.guestAppDailyLimit === undefined &&
    opts.guestThreadTtlDays === undefined
  ) {
    out.error(
      'No flags provided. Use --guests on|off, --guest-limit N|off, --guest-app-daily-limit N|off and/or --guest-thread-ttl-days N|default. See: guuey apps access --help',
    );
    process.exit(1);
  }

  const body: UpdateAppRequest = {};

  if (opts.guests !== undefined) {
    if (opts.guests !== 'on' && opts.guests !== 'off') {
      out.error('Invalid --guests value. Use: on | off');
      process.exit(1);
    }
    body.guestAccess = opts.guests === 'on';
  }

  if (opts.guestLimit !== undefined) {
    body.guestDailyMessageLimit = parseDailyLimitFlag(opts.guestLimit, '--guest-limit');
  }
  if (opts.guestAppDailyLimit !== undefined) {
    body.guestAppDailyMessageLimit = parseDailyLimitFlag(opts.guestAppDailyLimit, '--guest-app-daily-limit');
  }
  if (opts.guestThreadTtlDays !== undefined) {
    body.guestThreadTtlDays = parseGuestThreadTtlFlag(opts.guestThreadTtlDays);
  }

  const res = await apiRequest('PUT', `/apps/${resolved}`, body);
  if (!res.ok) return handleError(res, undefined, { id: resolved, action: 'change guest access for' });

  const data = (await res.json()) as { app: AppAccessState };
  // An echo with no app-total member is a server that predates guuey#2455: it
  // never applied the key, so asking it to set one is a failure, not a success.
  const appTotalReported = data.app.guestAppDailyMessageLimit !== undefined;
  // guuey#3021: only the effective member says which window is in force. A
  // server without it may still store the own value, but a `null` there is
  // "off" on a server before guuey#2572 and "default" after it, so the CLI
  // never guesses.
  const effectiveTtl = data.app.effectiveGuestThreadTtlDays;

  if (opts.json) {
    out.json(data.app);
  } else {
    const limit = (n: number | null | undefined): string | number => (n == null ? 'unlimited' : n);
    out.success(`Updated access for app ${resolved}`);
    console.log('');
    console.log(`  Guests:                ${data.app.guestAccess === false ? 'off' : 'on'}`);
    console.log(`  Guest daily limit:     ${limit(data.app.guestDailyMessageLimit)}`);
    console.log(
      `  App daily guest total: ${
        appTotalReported
          ? limit(data.app.guestAppDailyMessageLimit)
          : 'not reported by this server (it may not support this setting yet)'
      }`,
    );
    console.log(
      `  Guest thread expiry:   ${
        effectiveTtl === undefined
          ? GUEST_TTL_NOT_REPORTED
          : `${effectiveTtl} days${data.app.guestThreadTtlDays == null ? ' (platform default)' : ''}`
      }`,
    );
  }

  if (opts.guestAppDailyLimit !== undefined && !appTotalReported) {
    out.error(
      'This server did not apply --guest-app-daily-limit (it may not support this setting yet). Any other access change was saved.',
    );
    process.exit(1);
  }
  if (opts.guestThreadTtlDays !== undefined && effectiveTtl === undefined) {
    out.error(
      'This server did not confirm --guest-thread-ttl-days (it may not support this setting yet). Any other access change was saved.',
    );
    process.exit(1);
  }
}

/**
 * What `apps access` prints when the echo carries no guest thread window in
 * force. Absent means one of two things the CLI cannot tell apart: the app is
 * not enrolled in guest thread expiry yet (a current server omits the window
 * then, rather than claim a default the sweep never applies), or the server
 * predates the setting. Any window write enrolls the app.
 */
const GUEST_TTL_NOT_REPORTED =
  'no window in force reported: this app may not be enrolled yet (set one with --guest-thread-ttl-days <n> or default), or this server predates the setting';

/**
 * `--guest-thread-ttl-days` (guuey#2573): `default` returns the app to the
 * platform default (`null`); otherwise an integer 1–365, digits only (the
 * server's own range, guuey#2456). There is no off (guuey#2572): guest
 * threads always expire, so `off` gets its own message rather than the
 * generic one. Anything invalid exits 1 before any API call.
 */
function parseGuestThreadTtlFlag(value: string | true): number | null {
  if (value === 'default') return null;
  if (value === 'off') {
    out.error(
      "Invalid --guest-thread-ttl-days value. Guest threads always expire, so there is no 'off'. Use a number of days (1-365), or 'default' for the platform default.",
    );
    process.exit(1);
  }
  const n = parseDigits(value);
  if (!Number.isInteger(n) || n < 1 || n > 365) {
    out.error("Invalid --guest-thread-ttl-days value. Use a number of days (1-365), or 'default' for the platform default.");
    process.exit(1);
  }
  return n;
}

/**
 * The ONE digits parse behind every guest access number flag: the trimmed
 * value as a number when it is digits only, else `NaN`. `Number()` alone
 * would admit '1e2', '0x10', '2.5' and so on. Each caller keeps its own clear
 * word, range and message.
 */
function parseDigits(value: string | true): number {
  const raw = typeof value === 'string' ? value.trim() : '';
  return /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
}

/**
 * The ONE parse for both guest daily-limit flags (`--guest-limit` and
 * `--guest-app-daily-limit`): `off` clears (`null`); otherwise a positive
 * integer, digits only — `Number()` alone would admit '1e2', '0x10', etc.
 * Anything else exits 1 before any API call, naming the flag.
 */
function parseDailyLimitFlag(value: string | true, flag: '--guest-limit' | '--guest-app-daily-limit'): number | null {
  if (value === 'off') return null;
  const n = parseDigits(value);
  if (!Number.isInteger(n) || n < 1) {
    out.error(`Invalid ${flag} value. Use a positive integer, or 'off' to clear.`);
    process.exit(1);
  }
  return n;
}

/**
 * Handle `guuey apps publish [appId]`.
 *
 * `POST /apps/:id/listing` admits a personal app's creator, or an owner or
 * admin of the owning workspace (a user login). Anyone else gets cliApi's
 * uniform 404, the face of a missing app (see `guuey apps publish --help`).
 * Always forces `status:
 * 'published'` and `visibility: 'public'` over whatever metadata flags
 * are passed — those flags only control the listing's display fields.
 *
 * **`--icon-url` is GONE (guuey#137 slice 3.)** The icon is app branding, not
 * listing metadata — an unlisted, share-linked agent is the flagship surface
 * and it has no listing to carry one. Set it with
 * `guuey apps update --brand-icon-url <url>`, which brands the agent whether
 * or not it is ever published.
 */
export async function appsPublish(
  appId: string | undefined,
  opts: {
    name?: string;
    description?: string;
    category?: string;
    json?: boolean;
  },
): Promise<void> {
  const resolved = appId ?? resolveConfig().appId;
  if (!resolved) {
    out.error('No app ID provided. Pass an app ID or set via: guuey config set app-id <id>');
    process.exit(1);
  }

  const body: Record<string, unknown> = {};
  if (opts.name) body.name = opts.name;
  if (opts.description) body.description = opts.description;
  if (opts.category) body.category = opts.category;
  // Publishing always forces these — metadata flags never override them.
  body.status = 'published';
  body.visibility = 'public';

  const res = await apiRequest('POST', `/apps/${resolved}/listing`, body);
  if (!res.ok) return handleError(res, 'Failed to publish app', { id: resolved, action: 'publish' });

  const data = (await res.json()) as { listing: AppListing };
  const shareLink = `${PORTAL_ORIGIN}/agent/${resolved}`;

  if (opts.json) {
    out.json({ shareLink, listing: data.listing });
    return;
  }

  out.success(`Published "${data.listing.name}" — listed in the store`);
  console.log('');
  console.log(`  Share link: ${shareLink}`);
}

/**
 * Handle `guuey apps unpublish [appId]`.
 *
 * `DELETE /apps/:id/listing` admits a personal app's creator, or an owner or
 * admin of the owning workspace (a user login); anyone else gets the uniform
 * 404 (see `guuey apps unpublish --help`). Idempotent — unpublishing an
 * app with no listing (or an already-archived one) still succeeds.
 * Deactivating the listing does not tear down the app itself, so the
 * direct share link keeps working; only store-browse discovery goes away.
 */
export async function appsUnpublish(
  appId: string | undefined,
  opts: { json?: boolean },
): Promise<void> {
  const resolved = appId ?? resolveConfig().appId;
  if (!resolved) {
    out.error('No app ID provided. Pass an app ID or set via: guuey config set app-id <id>');
    process.exit(1);
  }

  const res = await apiRequest('DELETE', `/apps/${resolved}/listing`);
  if (!res.ok) return handleError(res, 'Failed to unpublish app', { id: resolved, action: 'unpublish' });

  const data = (await res.json()) as { listing: AppListing | null };

  if (opts.json) {
    out.json({ unpublished: true, listing: data.listing });
    return;
  }

  out.success(`App ${resolved} unpublished — the share link still works`);
}

/** `POST /v1/apps/:id/byo-users/erase` response (202). */
interface ByoUserEraseResponse {
  wipeId: string;
  status: 'queued';
}

/** `GET /v1/apps/:id/byo-users/erase-status` response. */
interface ByoUserEraseStatusResponse {
  wipeId: string;
  status: 'queued' | 'done' | 'none';
  requestedAt?: string;
  attempts?: number;
  stuck?: boolean;
}

/**
 * Handle `guuey apps byo-user erase [appId] --sub <sub>` and its `--status`
 * variant (same command; `--status` switches the request to a GET against
 * `erase-status` instead of POSTing `erase`). A thin wrapper over cliApi's
 * builder byo-user erase routes (erasecomp Task 3,
 * `backend/amplify/functions/cliApi/handlers/byo-users.ts`):
 *
 *   POST /v1/apps/{appId}/byo-users/erase                (default)
 *   GET  /v1/apps/{appId}/byo-users/erase-status?sub=…   (--status)
 *
 * Lets a builder honor a BYO-auth end-user's GDPR erasure request without
 * deleting the builder's whole Guuey app — see the handler's module doc for
 * the full authz ladder + cross-tenant boundary. Folded into this plural
 * `apps` group (erasecomp polish) from a short-lived
 * singular `app` group that was a near-homograph beside it — appId is now
 * a positional argument, mirroring `appsGet`/`appsAccess`/… above.
 */
export async function appsByoUserErase(
  appId: string | undefined,
  opts: { sub?: string; status?: string | true; json?: boolean },
): Promise<void> {
  const resolved = appId ?? resolveConfig().appId;
  if (!resolved) {
    out.error('No app ID provided. Pass an app ID or set via: guuey config set app-id <id>');
    process.exit(1);
  }

  const sub = opts.sub;
  if (!sub) {
    out.error('Usage: guuey apps byo-user erase [appId] --sub <sub> [--status]');
    process.exit(1);
  }

  if (opts.status !== undefined) {
    return appsByoUserEraseStatus(resolved, sub, opts);
  }

  const res = await apiRequest('POST', `/apps/${resolved}/byo-users/erase`, { sub });
  if (!res.ok) return handleError(res, 'Failed to erase byo-user', { id: resolved, action: 'erase end users of' });

  const data = (await res.json()) as ByoUserEraseResponse;

  if (opts.json) {
    out.json(data);
    return;
  }

  out.success(`Erase queued (wipeId: ${data.wipeId}, status: ${data.status})`);
  console.log('');
  console.log('  Threads and sessions are deleted. Files and notes the agent saved are deleted separately.');
  console.log('  Check that request with --status.');
}

/**
 * `--status` leg: point-poll `erase-status` and render `queued|done|none`,
 * surfacing `stuck: true` as a visible operator-facing warning (the janitor
 * has retried without draining — the same condition the `fsWipeCanary`
 * Lambda's `FsWipeStuckCount`/`FsWipeOldestQueuedAgeMinutes` CloudWatch
 * alarms watch for independently; see
 * docs/operations/runbooks/followups-wave-gate.md. The alarms are a
 * backend-only addition — this doc comment change rides the CLI's next
 * published npm cut, same operator-owned ritual as every other
 * `@guuey/cli` release.
 */
async function appsByoUserEraseStatus(
  appId: string,
  sub: string,
  opts: { json?: boolean },
): Promise<void> {
  const res = await apiRequest(
    'GET',
    `/apps/${appId}/byo-users/erase-status?sub=${encodeURIComponent(sub)}`,
  );
  if (!res.ok) return handleError(res, 'Failed to fetch erase status', { id: appId, action: 'read erase status of' });

  const data = (await res.json()) as ByoUserEraseStatusResponse;

  if (opts.json) {
    out.json(data);
    return;
  }

  console.log(`  status: ${data.status}`);
  console.log("  This isn't a confirmation that the files are gone.");
  if (data.requestedAt) console.log(`  requested at: ${data.requestedAt}`);
  if (typeof data.attempts === 'number') console.log(`  attempts: ${data.attempts}`);
  if (data.stuck) {
    out.error('The file deletion looks stuck. Email support@guuey.com.');
  }
}

// ─── End-user export — `guuey apps byo-user export` (guuey#2447) ──────────────
//
// Hand-written mirrors of cliApi's export wire (`backend/libs/cli-wire/
// byo-users.ts` and `threads.ts`); a sync guard in `apps.test.ts` pins their
// field names and optionality. Field TYPES are widened where a newer server may
// send a value this CLI does not know (see `../wire-mirror-parse.ts`).

/** One thread of the export list (mirror of cli-wire `AppThreadSummaryWire`). */
export interface AppThreadSummaryWire {
  threadId: string;
  userId: string;
  userKind: string;
  title: string;
  status: string;
  lastMessageAt: string;
  lastMessagePreview: string;
  createdAt: string | null;
}

/** One transcript row (mirror of cli-wire `AppThreadMessageWire`). */
export interface AppThreadMessageWire {
  seq: number;
  at: string;
  kind: string;
  authorRole: string;
  text: string | null;
  toolName: string | null;
  untrustedOrigin: boolean;
  narration?: string[];
  toolCallNames?: string[];
  toolResultOutcomes?: { name?: string; outcome: string }[];
  elided?: string;
  failure?: { code: string | null; detail?: string };
  notice?: { source: string | null };
  /** guuey#2549: present only on a user text row sent without words; where its content rode. */
  inputKind?: 'context-only';
}

/** `GET /v1/apps/:id/byo-users/threads` (mirror of cli-wire `ByoUserThreadsPageWire`). */
export interface ByoUserThreadsPageWire {
  appId: string;
  byoUserId: string;
  threads: AppThreadSummaryWire[];
  nextCursor: string | null;
}

/**
 * The 404 code the transcript read answers for a thread that is not this end
 * user's in this app (mirror of cli-wire `THREAD_NOT_FOUND`).
 */
export const THREAD_NOT_FOUND = 'THREAD_NOT_FOUND';

/** `GET /v1/apps/:id/byo-users/threads/:threadId/messages` (mirror of cli-wire `ByoUserThreadMessagesPageWire`). */
export interface ByoUserThreadMessagesPageWire {
  appId: string;
  threadId: string;
  messages: AppThreadMessageWire[];
  sealedWithheld: number;
  nextCursor: string | null;
}

/** The request path of one export page; every caller-given part is URL-encoded. */
export function byoUserExportPath(
  appId: string,
  sub: string,
  threadId: string | undefined,
  cursor: string | undefined,
): string {
  const base =
    threadId === undefined
      ? `/apps/${encodeURIComponent(appId)}/byo-users/threads`
      : `/apps/${encodeURIComponent(appId)}/byo-users/threads/${encodeURIComponent(threadId)}/messages`;
  const cursorPart = cursor !== undefined ? `&cursor=${encodeURIComponent(cursor)}` : '';
  return `${base}?sub=${encodeURIComponent(sub)}${cursorPart}`;
}

async function fetchThreadsPage(appId: string, sub: string, cursor: string | undefined): Promise<ByoUserThreadsPageWire> {
  const res = await apiRequest('GET', byoUserExportPath(appId, sub, undefined, cursor));
  if (!res.ok) return handleError(res, 'Failed to export byo-user threads', { id: appId, action: 'export' });
  return (await res.json()) as ByoUserThreadsPageWire;
}

async function fetchMessagesPage(
  appId: string,
  sub: string,
  threadId: string,
  cursor: string | undefined,
): Promise<ByoUserThreadMessagesPageWire> {
  const res = await apiRequest('GET', byoUserExportPath(appId, sub, threadId, cursor));
  if (!res.ok) return handleError(res, 'Failed to export byo-user messages', { id: appId, action: 'export', threadId });
  return (await res.json()) as ByoUserThreadMessagesPageWire;
}

/** Follow every message page of one thread, writing one JSON line per message. Returns the counts. */
async function exportThreadMessages(
  appId: string,
  sub: string,
  threadId: string,
): Promise<{ messages: number; sealedWithheld: number }> {
  let cursor: string | undefined;
  let messages = 0;
  let sealedWithheld = 0;
  do {
    const page = await fetchMessagesPage(appId, sub, threadId, cursor);
    for (const message of page.messages) {
      console.log(JSON.stringify({ ...message, type: 'message', appId, threadId }));
    }
    messages += page.messages.length;
    sealedWithheld += page.sealedWithheld;
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return { messages, sealedWithheld };
}

/**
 * Handle `guuey apps byo-user export [appId] --sub <sub> [--thread <id>] [--all]`
 * — a thin wrapper over cliApi's export pair (guuey#2447):
 *
 *   GET /v1/apps/{appId}/byo-users/threads?sub=…                     (default)
 *   GET /v1/apps/{appId}/byo-users/threads/{threadId}/messages?sub=…  (--thread)
 *
 * Without `--all` it reads ONE page and prints it (`--json` prints the raw
 * page). With `--all` it follows every cursor and writes JSON lines to stdout:
 * one `{"type":"thread",…}` line per thread, each followed by one
 * `{"type":"message",…}` line per message of that thread (with `--thread`, only
 * that thread's messages); a one-line summary goes to stderr.
 *
 * The server takes a person's credential only (a `guuey login` session or a
 * `guuey_user_*` token in `GUUEY_API_KEY`): a workspace API key is refused.
 */
export async function appsByoUserExport(
  appId: string | undefined,
  opts: { sub?: string; thread?: string | true; all?: string | true; json?: boolean },
): Promise<void> {
  const resolved = appId ?? resolveConfig().appId;
  if (!resolved) {
    out.error('No app ID provided. Pass an app ID or set via: guuey config set app-id <id>');
    process.exit(1);
  }
  const sub = opts.sub;
  if (!sub || opts.thread === true) {
    out.error('Usage: guuey apps byo-user export [appId] --sub <sub> [--thread <threadId>] [--all]');
    process.exit(1);
  }
  const threadId = opts.thread;
  const all = opts.all !== undefined;

  if (all) {
    let threads = 0;
    let messages = 0;
    let sealedWithheld = 0;
    if (threadId !== undefined) {
      const counts = await exportThreadMessages(resolved, sub, threadId);
      threads = 1;
      messages = counts.messages;
      sealedWithheld = counts.sealedWithheld;
    } else {
      let cursor: string | undefined;
      do {
        const page = await fetchThreadsPage(resolved, sub, cursor);
        for (const thread of page.threads) {
          console.log(JSON.stringify({ ...thread, type: 'thread', appId: resolved }));
          const counts = await exportThreadMessages(resolved, sub, thread.threadId);
          threads += 1;
          messages += counts.messages;
          sealedWithheld += counts.sealedWithheld;
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
    }
    const withheld = sealedWithheld > 0 ? `, ${sealedWithheld} sealed messages withheld` : '';
    console.error(`Exported ${threads} threads and ${messages} messages${withheld}.`);
    return;
  }

  if (threadId !== undefined) {
    const page = await fetchMessagesPage(resolved, sub, threadId, undefined);
    if (opts.json) {
      out.json(page);
      return;
    }
    for (const m of page.messages) {
      console.log(`  [${m.seq}] ${m.at} ${m.authorRole}: ${m.text ?? (m.toolName !== null ? `(${m.toolName})` : '')}`);
    }
    if (page.sealedWithheld > 0) console.log(`  ${page.sealedWithheld} sealed messages withheld`);
    if (page.nextCursor !== null) console.log('  More messages: re-run with --all to export every page.');
    return;
  }

  const page = await fetchThreadsPage(resolved, sub, undefined);
  if (opts.json) {
    out.json(page);
    return;
  }
  if (page.threads.length === 0) {
    console.log(page.nextCursor !== null ? '  No threads on this page; re-run with --all.' : '  No threads.');
    return;
  }
  out.table(
    page.threads.map((t) => ({ Thread: t.threadId, 'Last message': t.lastMessageAt, Title: t.title })),
  );
  if (page.nextCursor !== null) console.log('  More threads: re-run with --all to export every page.');
}

// ─── Origin preflight probe — `guuey apps check --origin` (guuey#186 Gap 2) ──
//
// A browser embed's first request to the agent is a CORS preflight, and when
// the page's origin is not on the app's `allowedDomains` the browser surfaces
// only an opaque "Failed to fetch". This command sends the SAME preflight the
// browser would — a real `OPTIONS` on the live invoke URL with `Origin` +
// `Access-Control-Request-Method: POST` — and prints the verdict, so origin
// config is verified against LIVE state instead of documents. No backend
// endpoint involved: a preflight is just an HTTP request anyone may send.

/**
 * Normalise the `--origin` value to the exact origin string a browser would
 * send (scheme + host + optional port, no path). A value with a path or
 * trailing slash is accepted and reduced to its origin, with a note; a value
 * that does not parse as an http(s) URL is refused — probing a malformed
 * origin would test nothing.
 */
export function normalizeProbeOrigin(
  raw: string,
): { origin: string; note?: string } | { error: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      error: `"${raw}" is not a full origin. Pass scheme + host, e.g. --origin https://www.example.com`,
    };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { error: `"${raw}" must be an http(s) origin.` };
  }
  const origin = parsed.origin;
  return origin === raw ? { origin } : { origin, note: `checking origin ${origin} (from ${raw})` };
}

/**
 * The live invoke URL the browser's preflight targets. Byte-parity with
 * `@guuey/agent-client`'s `toInvokeUrl` (the CLI cannot import it — the SDK
 * is a separate published package): strip trailing slashes, append
 * `/agent/invoke` unless already present.
 */
export function invokePreflightUrl(endpointUrl: string): string {
  const base = endpointUrl.replace(/\/+$/, '');
  return base.endsWith('/agent/invoke') ? base : `${base}/agent/invoke`;
}

/** What one real CORS preflight against the invoke URL observed. */
export interface OriginPreflightObservation {
  /** HTTP status of the OPTIONS response, or null when the request never completed. */
  status: number | null;
  allowOrigin: string | null;
  allowMethods: string | null;
  /** Network-level failure message when the endpoint was unreachable. */
  failure?: string;
}

export type OriginVerdict =
  | { kind: 'allowed'; detail: string }
  | { kind: 'blocked'; detail: string }
  | { kind: 'no-preflight'; detail: string }
  | { kind: 'unreachable'; detail: string };

/**
 * Read a preflight observation the way the browser would (pure — the whole
 * verdict table is unit-tested without a network).
 *
 * HONESTY RULE: a 405/501 with no CORS headers means the endpoint did not
 * answer the preflight at all — the probe then says it CANNOT verify the
 * allowlist rather than faking a verdict either way.
 */
export function originPreflightVerdict(
  origin: string,
  obs: OriginPreflightObservation,
): OriginVerdict {
  if (obs.failure !== undefined || obs.status === null) {
    return { kind: 'unreachable', detail: obs.failure ?? 'no response from the endpoint' };
  }
  const acao = obs.allowOrigin;
  if (acao === origin || acao === '*') {
    const methods = obs.allowMethods;
    if (
      methods !== null &&
      methods !== '*' &&
      !methods
        .toUpperCase()
        .split(/[\s,]+/)
        .includes('POST')
    ) {
      return {
        kind: 'blocked',
        detail: `origin is allowed but POST is not (Access-Control-Allow-Methods: ${methods})`,
      };
    }
    return { kind: 'allowed', detail: `Access-Control-Allow-Origin: ${acao}` };
  }
  if (acao !== null) {
    return {
      kind: 'blocked',
      detail: `the endpoint answered for a different origin (Access-Control-Allow-Origin: ${acao})`,
    };
  }
  if (obs.status === 405 || obs.status === 501) {
    return {
      kind: 'no-preflight',
      detail: `the endpoint did not answer the preflight (HTTP ${obs.status}, no CORS headers) — this probe cannot verify the allowlist; test from a real browser`,
    };
  }
  return {
    kind: 'blocked',
    detail: `no Access-Control-Allow-Origin came back (HTTP ${obs.status}) — the origin is not on the app's allowlist`,
  };
}

/**
 * Send the browser-identical preflight. Deliberately NO Authorization header
 * — browsers never send credentials on a preflight, and the point is to see
 * exactly what the browser sees. 10s bound so a black-holed endpoint reads
 * as "unreachable" instead of hanging the command.
 */
async function probeOriginPreflight(
  invokeUrl: string,
  origin: string,
): Promise<OriginPreflightObservation> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(invokeUrl, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
      signal: controller.signal,
    });
    return {
      status: res.status,
      allowOrigin: res.headers.get('access-control-allow-origin'),
      allowMethods: res.headers.get('access-control-allow-methods'),
    };
  } catch (err) {
    return {
      status: null,
      allowOrigin: null,
      allowMethods: null,
      failure: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Handle `guuey apps check --origin <https://…> [appId]`.
 */
export async function appsCheck(
  appId: string | undefined,
  flags: Record<string, string | true> | undefined,
): Promise<void> {
  const jsonFlag = flags?.json === true;
  const rawOrigin = flags?.origin;
  if (typeof rawOrigin !== 'string' || rawOrigin.trim() === '') {
    out.error('Missing --origin. Use: guuey apps check --origin https://www.example.com');
    process.exit(1);
  }
  const normalized = normalizeProbeOrigin(rawOrigin.trim());
  if ('error' in normalized) {
    out.error(normalized.error);
    process.exit(1);
  }

  const resolved = appId ?? resolveTargetAppId(flags, resolveConfig());
  if (!resolved) {
    out.error('No app ID provided. Pass --app-id or set via: guuey config set app-id <id>');
    process.exit(1);
  }

  requireAuth();
  const endpointUrl = await liveEndpointUrl(resolved);
  if (!endpointUrl) {
    out.error(
      `App ${resolved} has no live deployment — there is no endpoint to preflight. Run "guuey deploy" first.`,
    );
    process.exit(1);
  }

  const invokeUrl = invokePreflightUrl(endpointUrl);
  const obs = await probeOriginPreflight(invokeUrl, normalized.origin);
  const verdict = originPreflightVerdict(normalized.origin, obs);

  if (jsonFlag) {
    out.json({
      appId: resolved,
      origin: normalized.origin,
      invokeUrl,
      status: obs.status,
      allowOrigin: obs.allowOrigin,
      allowMethods: obs.allowMethods,
      verdict: verdict.kind,
      detail: verdict.detail,
    });
    if (verdict.kind !== 'allowed') process.exitCode = 1;
    return;
  }

  if (normalized.note) console.log(`  ${normalized.note}`);
  console.log(`  Preflight: OPTIONS ${invokeUrl}`);
  console.log(`  Origin:    ${normalized.origin}`);
  console.log('');
  switch (verdict.kind) {
    case 'allowed':
      out.success(`Origin is allowed — ${verdict.detail}`);
      break;
    case 'blocked':
      out.error(`Origin is NOT allowed — ${verdict.detail}`);
      console.log(
        `\n  Allow it with: guuey apps update ${resolved} --domains "${normalized.origin}"\n  (propagates in seconds — re-run this check to confirm)`,
      );
      process.exitCode = 1;
      break;
    case 'no-preflight':
      out.error(`Cannot verify — ${verdict.detail}`);
      process.exitCode = 1;
      break;
    case 'unreachable':
      out.error(`Endpoint unreachable — ${verdict.detail}`);
      process.exitCode = 1;
      break;
  }
}

// ─── byo issuer binding ─────────────────────────────────────────────────────
//
// An app in `byo` verifies a token from its own identity provider against
// its stored issuer and audience. With either one missing no such token can
// match, so those sign-ins are refused, and unless the app's widget embed
// identity is `anonymous` its standalone page and widget embed are paused for
// everyone (cli-wire's `byoNotServingMessage` words the full set of cases for
// the server's warning). `apps update` sets
// `--auth-mode byo` only together with the binding, or on an app that
// already stores one.

/** True when the app stores both halves of the issuer binding. */
export function hasStoredIssuerBinding(app: {
  userAuthConfig?: { issuerUrl: string | null; audience: string | null } | null;
}): boolean {
  return Boolean(app.userAuthConfig?.issuerUrl) && Boolean(app.userAuthConfig?.audience);
}

/** The refusal printed when `--auth-mode byo` would leave the app unbound. */
export function byoNoBindingMessage(appId?: string): string {
  const target = appId ?? '<appId>';
  return [
    appId === undefined
      ? '--auth-mode byo cannot be combined with --clear-auth-config.'
      : `--auth-mode byo needs an issuer binding, and app ${appId} has none stored.`,
    '  An app in byo with no issuer and audience refuses sign-ins from your own',
    '  identity provider and, by default, pauses its standalone page and widget embed.',
    '  Set the mode and the binding in one call:',
    `    guuey apps update ${target} --auth-mode byo --issuer-url <https://issuer> --audience <audience>`,
  ].join('\n');
}

/**
 * The refusal printed when `--clear-auth-config` would leave an app stored in
 * byo with no binding. `--clear-auth-config` cannot ride with `--issuer-url` /
 * `--audience`, so replacing the binding is its own call without the clear.
 */
export function byoClearBindingMessage(appId: string): string {
  return [
    `--clear-auth-config would leave app ${appId} in byo with no issuer binding.`,
    '  An app in byo with no issuer and audience refuses sign-ins from your own',
    '  identity provider and, by default, pauses its standalone page and widget embed.',
    '  Either switch the mode in the same call:',
    `    guuey apps update ${appId} --auth-mode <anonymous|native_pool> --clear-auth-config`,
    '  or set a new issuer and audience instead of clearing:',
    `    guuey apps update ${appId} --issuer-url <https://issuer> --audience <audience>`,
  ].join('\n');
}

// ─── byo embed-origin warning (guuey#186 Gap 2) ───────────────────────────
//
// `userAuthMode: 'byo'` is the browser-embed use case by definition, and an
// empty `allowedDomains` means every browser call from the builder's site
// dies as an opaque "Failed to fetch". Warn — loudly, but never block — at
// the moments the gap becomes real: arming byo (`apps update --auth-mode
// byo`) and deploying an app already in that state.

/** True when this app config will refuse browser embeds: byo armed, allowlist empty. */
export function byoEmbedOriginGap(app: {
  userAuthMode?: string | null;
  allowedDomains?: string[] | null;
}): boolean {
  return app.userAuthMode === 'byo' && !(app.allowedDomains && app.allowedDomains.length > 0);
}

/** The shared warning text — printed by `apps update` and `deploy`. */
export function printByoOriginWarning(appId: string): void {
  console.error(
    [
      '',
      '  ⚠ This app uses bring-your-own auth (the browser-embed use case), but its',
      '    origin allowlist is EMPTY — browser embeds will be refused with an opaque',
      "    \"Failed to fetch\" until you allow your site's origin:",
      `      guuey apps update ${appId} --domains "https://yourapp.com"`,
      `    Verify with: guuey apps check --origin https://yourapp.com --app-id ${appId}`,
      '',
    ].join('\n'),
  );
}

/**
 * Best-effort read of the fields `byoEmbedOriginGap` needs. Failure reads as
 * "no warning" BY DESIGN — the warning is optional enrichment, and neither
 * `apps update` nor `deploy` may fail because it could not be computed (same
 * contract as `liveEndpointUrl` above).
 */
export async function fetchByoOriginGap(appId: string): Promise<boolean> {
  try {
    const res = await apiRequest('GET', `/apps/${appId}`);
    if (!res.ok) return false;
    const data = (await res.json()) as { app: AppDetail };
    return byoEmbedOriginGap(data.app);
  } catch {
    return false;
  }
}
