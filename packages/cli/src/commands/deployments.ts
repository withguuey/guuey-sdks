/**
 * guuey deployments -- List and manage agent deployments.
 *
 * Subcommands:
 *   list                           List all deployments for the current app
 *   logs <buildNumber>             Show build logs for a specific deployment
 *
 * Usage:
 *   guuey deployments                # List all deployments (default)
 *   guuey deployments list           # Same as above
 *   guuey deployments logs 5         # Show build logs for build #5
 *
 * Rollback lives on `guuey agent rollback --to <n>` (`commands/agent-apply.ts`,
 * guuey#248 b3) — the dormant `deployments rollback` stub that targeted a
 * never-shipped `/deploy/rollback` route was deleted when that landed (one
 * contract, one path).
 *
 * NOT YET AVAILABLE (logs only): the `/v1/apps/:id/deploy/build-logs/:n`
 * cliApi route is deferred (see cliApi handler.ts "Deferred to follow-up
 * slices"). The subcommand fails fast with a roadmap notice and is
 * de-advertised from `guuey --help`; `deployments list` is live. The full
 * implementation is kept intact and re-activates by removing the
 * `notYetAvailable` gate when the route ships.
 */

import { requireAuth } from '../auth';
import { resolveConfig } from '../config';
import { resolveTargetAppId } from '../app-id';
import * as out from '../output';
import { cliApiAuthHeaders } from '../cli-api-headers';
import { poolPackageRefusalText } from '@guuey/config';

/**
 * guuey#3823 — wire mirror of `@guuey-private/cli-wire` `SharedWorkerPackageWire` (that package is private and
 * this CLI is published, so the shape is mirrored here; `deployments.test.ts` guards the two against drift). A
 * deployment's refused shared-worker package build: its closed word and the controller's own words. Absent from
 * an older server.
 */
export interface SharedWorkerPackageWire {
  state: 'refused';
  reason: string;
  message: string;
}

/** A closed word on the wire: a stored reason, or `measure/<name>` (the cli-wire projection's rule). */
const WIRE_REASON_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}(?:\/[A-Za-z0-9._@+-]{1,64})?$/;

/**
 * guuey#3823 — the client read of a deployment's `sharedWorkerPackage`: only a well-formed refusal survives;
 * anything else, including an older server's absent field, is `null` and nothing new is printed.
 */
export function readSharedWorkerPackage(value: unknown): SharedWorkerPackageWire | null {
  if (typeof value !== 'object' || value === null) return null;
  if (!('state' in value) || !('reason' in value) || !('message' in value)) return null;
  const { state, reason, message } = value;
  if (state !== 'refused' || typeof reason !== 'string' || !WIRE_REASON_PATTERN.test(reason)) return null;
  if (typeof message !== 'string' || message.length === 0 || message.length > 2000) return null;
  return { state, reason, message };
}

/**
 * guuey#3823 — the one line a build carries when its shared-worker package build was refused: the builder's
 * line for a known word (@guuey/config `poolPackageRefusalText`), else the controller's words; `null` when the
 * build carries no refusal (or the server is older).
 */
export function poolRefusalLineOf(deployment: { sharedWorkerPackage?: unknown }): string | null {
  const refusal = readSharedWorkerPackage(deployment.sharedWorkerPackage);
  return refusal === null ? null : poolPackageRefusalText(refusal);
}

/**
 * Handle the `guuey deployments list` command.
 *
 * Fetches all deployments for the current app from the CLI API
 * and prints them as a table (or JSON with `--json`).
 *
 * @param opts - Output options (e.g., `{ json: true }`)
 * @param flags - CLI flags (`--app-id` targets a specific app)
 */
export async function deploymentsList(
  opts: { json?: boolean },
  flags?: Record<string, string | true>,
): Promise<void> {
  const auth = requireAuth();
  const config = resolveConfig();
  const appId = resolveTargetAppId(flags, config);

  if (!appId) {
    out.error('No app ID found.');
    process.exit(1);
  }

  const res = await apiRequest(auth.pat, config, 'GET', `/apps/${appId}/deployments`);
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    out.error(out.appApiErrorMessage(res.status, body, appId, 'see the deployments of', `Failed: HTTP ${res.status}`));
    process.exit(1);
  }

  const data = (await res.json()) as {
    deployments: Array<{
      buildNumber: number;
      status: string;
      size: string;
      createdAt: string;
      deployedBy: string;
      /** guuey#3823 — absent from an older server; read through `poolRefusalLineOf`. */
      sharedWorkerPackage?: unknown;
    }>;
  };

  if (opts.json) {
    out.json(data.deployments);
    return;
  }

  if (data.deployments.length === 0) {
    console.log('No deployments yet. Run "guuey deploy" to deploy your agent.');
    return;
  }

  out.table(
    data.deployments.map((d) => ({
      Build: d.buildNumber,
      Status: d.status,
      Size: d.size,
      'Deployed At': d.createdAt ? new Date(d.createdAt).toLocaleString() : '-',
    })),
  );

  // guuey#3823 — one line per build whose shared-worker package build was refused (the app keeps serving on
  // its own pod). An older server sends no field, so nothing new is printed.
  for (const d of data.deployments) {
    const line = poolRefusalLineOf(d);
    if (line !== null) console.log(`  Build #${d.buildNumber}: ${line}`);
  }
}

/**
 * Handle the `guuey deployments logs <buildNumber>` command.
 *
 * Fetches Kaniko build logs for a specific deployment from the CLI API.
 */
export async function deploymentsLogs(
  buildNumberArg: string | undefined,
  opts: { json?: boolean },
  flags?: Record<string, string | true>,
): Promise<void> {
  out.notYetAvailable(
    "guuey deployments logs isn't available yet — build-log retrieval is on the guuey launch roadmap.",
  );
  const auth = requireAuth();
  const config = resolveConfig();
  const appId = resolveTargetAppId(flags, config);

  if (!appId) {
    out.error('No app ID found.');
    process.exit(1);
  }

  if (!buildNumberArg) {
    out.error('Usage: guuey deployments logs <buildNumber>');
    process.exit(1);
  }

  const buildNumber = parseInt(buildNumberArg, 10);
  if (isNaN(buildNumber)) {
    out.error(`Invalid build number: ${buildNumberArg}`);
    process.exit(1);
  }

  console.log(`Fetching build logs for #${buildNumber}...`);
  console.log('');

  const res = await apiRequest(
    auth.pat,
    config,
    'GET',
    `/apps/${appId}/deploy/build-logs/${buildNumber}`,
  );

  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    out.error(out.appApiErrorMessage(res.status, body, appId, 'see the build logs of', `Failed: HTTP ${res.status}`));
    process.exit(1);
  }

  const data = (await res.json()) as {
    jobName: string | null;
    status: string;
    source?: 'archive' | 'live';
    retentionDays?: number;
    logs: Array<{ timestamp: string; message: string }>;
  };

  if (opts.json) {
    out.json(data);
    return;
  }

  const statusColor =
    data.status === 'succeeded'
      ? '\x1b[32m'
      : data.status === 'failed'
        ? '\x1b[31m'
        : data.status === 'running'
          ? '\x1b[33m'
          : '\x1b[90m';
  const reset = '\x1b[0m';

  console.log(`Build #${buildNumber}: ${statusColor}${data.status}${reset}`);
  if (data.jobName) console.log(`Job: ${data.jobName}`);
  if (data.source === 'archive' && data.retentionDays) {
    console.log(`Source: archived (retained ${data.retentionDays} days)`);
  } else if (data.source === 'live') {
    console.log('Source: live (not yet archived)');
  }
  console.log('');

  if (data.logs.length === 0) {
    console.log(
      data.status === 'not-found'
        ? 'Build logs no longer available — archive expired (30-day retention).'
        : 'No logs yet.',
    );
    return;
  }

  for (const entry of data.logs) {
    const time = new Date(entry.timestamp).toISOString().slice(11, 23);
    console.log(`${time}  ${entry.message}`);
  }
}

/** Make an authenticated JSON request to the CLI API. */
async function apiRequest(
  pat: string,
  config: { apiUrl?: string },
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  if (!config.apiUrl) {
    throw new Error('REST API URL not configured. Ensure amplify_outputs.json is present or set GUUEY_API_URL.');
  }
  const baseUrl = config.apiUrl.replace(/\/$/, '');
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...cliApiAuthHeaders(pat),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
