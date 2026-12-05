/**
 * guuey deploy -- Package, upload, and deploy an agent to guuey cloud.
 *
 * `guuey deploy` deploys CODE. A declarative (no-code) project is refused
 * with the `guuey agent apply` line that replaces it (`declarativeRedirect`),
 * and a code deploy onto an app whose live build is no-code is refused with
 * `guuey eject` (`nocodeLiveRefusal`): that switch is one-way, so it is
 * eject's alone, behind its confirmation.
 *
 * Two deploy shapes, routed by `resolveDeployMode` (`../deploy-plan.ts`
 * — pure, unit-tested; see its doc comment for the full rule table):
 *
 *   1. **Code (worker-based, orchestrated)** — selected EXPLICITLY via the
 *      `--code` flag or `guuey.json#agent.mode: 'code'` (stamped by
 *      `@guuey/create-agentic-app` scaffolds). This is the one-command
 *      orchestrator (design doc `2026-07-03-guuey-create-agentic-app-design.md`
 *      §7): resolve/create the app, deploy each hosted-MCP `source` leg,
 *      push ggui assets, build the worker (`pnpm build` →
 *      `guuey.worker.js`), then pack + upload + trigger + poll like any
 *      code-mode deploy. The backend builds the runtime image `FROM` its
 *      own base image (Kaniko `Dockerfile.worker` template) — no
 *      user-committed Dockerfile is read or required for this shape.
 *   2. **Code (user-Dockerfile, legacy)** — repo has a root `Dockerfile`
 *      and no explicit code declaration. Preserved unchanged: packs +
 *      uploads + triggers + polls with no MCP/ggui legs, no build step, no
 *      config snapshot.
 *
 * Shape 1 converges guuey.json's `app.access` onto the app BEFORE the
 * trigger (`./deploy-access.ts`, guuey#2358) and applies `app.theme` after
 * Live (`./deploy-theme.ts`); the legacy shape loads no guuey.json.
 *
 * Usage:
 *   guuey deploy                 # Auto-detect the code shape
 *   guuey deploy --code          # Force the orchestrated code shape
 *   guuey deploy --size sm       # Override pod size
 *   guuey deploy --build-size lg # Override build Job size (code mode only)
 *   guuey deploy --max-pods 3    # Set the app's replica count (scaling S1)
 *   guuey deploy --app-id <id>   # Deploy to another app (binding untouched, guuey#232)
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  GUUEY_JSON_FILENAME,
  loadGuueyJson,
  buildDeploySnapshot,
  validateNoLiteralSecrets,
  validateColocatedServerNames,
  validateCallerCredentialHttps,
  validateFederateResourceUrl,
  validateAgentEnvNotReserved,
  validateFrameworkServed,
  validateToolGates,
  validateSubmittedToolGates,
  validateToolAllowlistsNotEmpty,
  validateNoToolsEntry,
  writeGuueyJsonFile,
  resolveEnvPlaceholders,
  type EnvSource,
  type ResolvedGuueyJson,
  type GuueyJsonV1,
  type AppBuiltFor,
  isOfferedModel,
  modelEntry,
  retirementNotice,
} from '@guuey/config';
import { requireAuth, type AuthTokens } from '../auth';
import { bindAppIdIntoProject } from '../project-binding';
import { deployEnv, substitutedLine } from '../deploy-env';
import {
  resolveConfig,
  loadProjectConfig,
  loadConfig,
  saveConfig,
  type ResolvedConfig,
  type ProjectConfig,
} from '../config';
import { apiRequest, cleanup, localWebAppEntries, packSource, parseApiError } from '../deploy-shared';
import { guueyJsonLoadErrorMessage } from '../guuey-json-load-error';
import { deployMcpFromSource, resolveServerName, resolveWorkspaceId, readPackageName } from './mcp';
import { fetchByoOriginGap, printByoOriginWarning } from './apps';
import { BUILT_FOR_ASK, BUILT_FOR_CHOICES, BUILT_FOR_LABEL, BUILT_FOR_RETRY, parseBuiltForAnswer } from '../built-for';
import {
  planMcpLegs,
  writeBackServerId,
  snapshotWithServerIds,
  resolveDeployMode,
  shouldOfferAppCreate,
  noAppLinkedRemedy,
  declarativeRedirect,
  liveAgentMode,
  nocodeLiveRefusal,
} from '../deploy-plan';
import type { DeploymentsResponse } from './pull';
import { buildGguiAssetPush, pushGguiAssetsLeg, type GguiAssetPushBody } from '../ggui-assets';
import * as out from '../output';
import { DEPLOY_WAIT_MS, stillDeployingMessage } from './deploy-wait';
import { maybePrintThemeHint } from './theme-hint';
import { maybeApplyThemeFromConfig } from './deploy-theme';
import { convergeAccessFromConfig } from './deploy-access';
import { themeForwardLines, themeForwardOf } from '../theme-forward';
import { pnpmCommandLine, noPnpmMessage } from '@guuey/create-agentic-app';

/**
 * Map a platform host to its portal origin — mirrors the live-verified
 * prefix map in `apps/platform/src/lib/env.ts#getPortalUrl` (dev/staging
 * sandbox hosts and the production apex), keyed off `config.host` (NOT
 * `config.portalUrl`/amplify outputs — those are unset in most envs today,
 * which is exactly how S12 shipped a hardcoded prod origin for a dev
 * deploy). Returns `null` for an unrecognized host so the caller can omit
 * the Portal line entirely rather than print a wrong origin.
 */
export function portalOriginForHost(host: string | undefined): string | null {
  if (!host) return null;
  let hostname: string;
  try {
    hostname = new URL(host).hostname;
  } catch {
    return null;
  }
  if (hostname === 'platform.guuey.com') return 'https://app.guuey.com';
  const sandboxMatch = hostname.match(/^([a-z0-9-]+)\.platform\.sandbox\.guuey\.com$/);
  if (sandboxMatch) return `https://${sandboxMatch[1]}.app.sandbox.guuey.com`;
  return null;
}

/**
 * The full Portal share-link line for a deployed app, or `null` when
 * `host` doesn't map to a known portal origin (see {@link portalOriginForHost}).
 */
export function portalLine(host: string | undefined, appId: string): string | null {
  const origin = portalOriginForHost(host);
  return origin ? `${origin}/agent/${appId}` : null;
}

/**
 * The pod-lifetime footer under every deploy summary.
 *
 * Agent pods are ALWAYS-ON: the controller holds `spec.replicas` at the
 * app's pod limit and nothing reaps a live agent on idle. This used to
 * promise "Scales to zero when idle", which was never true of an agent pod
 * and read as a billing promise (scaling S1, guuey#162). One helper so the
 * three deploy paths cannot drift back apart.
 */
export function printPodLifetime(maxPods: number | undefined): void {
  console.log('  Pods run continuously — no scale-to-zero, no idle timeout.');
  console.log(
    maxPods === undefined
      ? '  Set the pod limit with --max-pods, or "guuey agent config --max-pods <n>".'
      : '  Change the limit with "guuey agent config --max-pods <n>" — no redeploy.',
  );
  if (maxPods !== undefined) {
    // guuey#933: a hand-set count with no scaling mode chosen runs as a FIXED
    // count (the guuey#752 derivation) — the auto-scaler is off. Said here,
    // where the number was just set; the knob that keeps it a ceiling stands
    // on `guuey agent config` (deploy carries no --scaling).
    console.log(
      '  With no scaling mode chosen this is a fixed count — the auto-scaler is off; under "guuey agent config --scaling auto" it is the most pods the app may run, and it may stay at one (code-mode apps stay at one pod for now).',
    );
  }
}

/**
 * Handle the `guuey deploy` command.
 *
 * @param flags - CLI flags (e.g., `{ size: 'sm', target: 'ggui' }`)
 */
/**
 * guuey#580 belt adoption: the deploy trigger's 202 may carry an additive
 * `warnings: string[]` (e.g. the server's MODES_DROPPED_ON_DEPLOY drift
 * warn — a modeless snapshot atop a modeful prior). Print each entry
 * verbatim, prefixed like every CLI warning; ignore anything not a
 * non-empty string (the field is additive wire — junk-tolerant by
 * design; old CLIs ignore it entirely, which is the belt's point).
 * Exported for tests.
 */
export function printTriggerWarnings(body: unknown): void {
  if (body === null || typeof body !== 'object') return;
  // guuey#1415: the 202 also carries `themeForward` when the redeploy's
  // theme overlay did NOT reach the card side (refused / failed) — same
  // additive-wire posture as `warnings`; old CLIs ignore it.
  for (const line of themeForwardLines(themeForwardOf(body))) console.log(line);
  const warnings = (body as { warnings?: unknown }).warnings;
  if (!Array.isArray(warnings)) return;
  for (const w of warnings) {
    if (typeof w === 'string' && w.length > 0) console.log(`  ! ${w}`);
  }
}

/**
 * guuey#2349: a trigger that sends no guuey.json snapshot (the root-Dockerfile
 * deploy below) re-serves a stored build's definition, and the 202 names that
 * build in the additive `redeployedFrom`. MIRROR of `@guuey-private/cli-wire`'s
 * `RedeploySourceWire` / `REDEPLOY_SOURCE_KINDS` / `readRedeploySource`
 * (`backend/libs/cli-wire/deploy.ts`; the CLI cannot take the private dep),
 * pinned by `wire-sync.test.ts`. An older server sends no field: nothing prints.
 */
export const REDEPLOY_SOURCE_KINDS = ['live', 'newest', 'archive'] as const;
export type RedeploySourceKind = (typeof REDEPLOY_SOURCE_KINDS)[number];

export interface RedeploySourceWire {
  kind: RedeploySourceKind;
  buildNumber: number | null;
  status: string | null;
  createdAt: string | null;
}

/** MIRROR of cli-wire's `readRedeploySource`: narrow an untrusted field; anything else is "not stated". */
export function readRedeploySource(value: unknown): RedeploySourceWire | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const v = value as { kind?: unknown; buildNumber?: unknown; status?: unknown; createdAt?: unknown };
  const kind = REDEPLOY_SOURCE_KINDS.find((k) => k === v.kind);
  if (kind === undefined) return undefined;
  return {
    kind,
    buildNumber: typeof v.buildNumber === 'number' && Number.isInteger(v.buildNumber) ? v.buildNumber : null,
    status: typeof v.status === 'string' && v.status !== '' ? v.status : null,
    createdAt: typeof v.createdAt === 'string' && v.createdAt !== '' ? v.createdAt : null,
  };
}

/**
 * guuey#3504 N3: a code-mode build is published as ONE fingerprinted package,
 * and the status poll names it in the additive `packageDigest`. MIRROR of
 * `@guuey-private/cli-wire`'s `PACKAGE_DIGEST_PATTERN` / `readPackageDigest`
 * (`backend/libs/cli-wire/deploy.ts`), pinned by `wire-sync.test.ts`: bare 64
 * lowercase hex, the same string the platform grants the package by. An older
 * server sends no field, and anything else reads null: nothing prints.
 */
export const PACKAGE_DIGEST_PATTERN = /^[a-f0-9]{64}$/;

/** MIRROR of cli-wire's `readPackageDigest`: only the bare form survives; anything else is null. */
export function readPackageDigest(value: unknown): string | null {
  return typeof value === 'string' && PACKAGE_DIGEST_PATTERN.test(value) ? value : null;
}

/** The one line naming a build's package, by its first 12 hex; null when the server names none. */
export function packageLine(packageDigest: string | null): string | null {
  return packageDigest === null ? null : `  Package ${packageDigest.slice(0, 12)}`;
}

/**
 * The notice under a package built from a pnpm project: pnpm's default layout
 * refuses an import the app never declared, but the package installs flat
 * (hoisted), which lets one resolve.
 */
export const HOISTED_INSTALL_NOTICE =
  '  Note: your package is installed flat (hoisted), so a dependency you never declared can resolve at run time. Declare every package you import.';

/**
 * Whether {@link HOISTED_INSTALL_NOTICE} applies to a build: only a pnpm
 * project (a `pnpm-lock.yaml` at its root) whose build the server names a
 * package for. An older server, a no-code build, or an npm / yarn project
 * prints nothing.
 */
export function hoistedInstallNoticeApplies(opts: { hasPnpmLock: boolean; packageDigest: string | null }): boolean {
  return opts.hasPnpmLock && opts.packageDigest !== null;
}

/** Print the Package line and, when it applies, the hoisted-install notice, once per build. Exported for tests. */
export function printPackageLines(
  packageDigest: string | null,
  projectRoot: string,
  exists: (path: string) => boolean = existsSync,
): void {
  const line = packageLine(packageDigest);
  if (line === null) return;
  console.log(line);
  if (hoistedInstallNoticeApplies({ hasPnpmLock: exists(join(projectRoot, 'pnpm-lock.yaml')), packageDigest })) {
    console.log(HOISTED_INSTALL_NOTICE);
  }
}

/** Print which build's guuey.json the trigger re-served, when the 202 says. Exported for tests. */
export function printRedeploySource(body: unknown): void {
  if (body === null || typeof body !== 'object') return;
  const from = readRedeploySource((body as { redeployedFrom?: unknown }).redeployedFrom);
  if (from === undefined) return;
  if (from.kind === 'archive') {
    console.log('  Config: reused the guuey.json saved when this app was archived; this deploy sends none.');
    return;
  }
  const build = from.buildNumber === null ? "a stored build's" : `build #${from.buildNumber}'s`;
  // Live or not is the kind's word, never the build's status: a 'newest' build
  // under a teardown still reads 'live' and is not serving.
  const why = from.kind === 'live' ? 'the live build' : 'nothing is live, so the newest build with one';
  const created = from.createdAt === null ? '' : `, created ${from.createdAt}`;
  console.log(`  Config: reused ${build} guuey.json (${why}${created}); this deploy sends none.`);
}

/**
 * guuey#3287: the pod size the server resolved for this build, from the 202's
 * additive `size` (guuey#3288). An older server omits it: "not stated".
 * Exported for tests.
 */
export function readTriggerSize(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  const size = (body as { size?: unknown }).size;
  return typeof size === 'string' && size !== '' ? size : undefined;
}

/**
 * The runtime half of the `Size:` line: the size the server says the build
 * runs at; else the one this deploy asked for (the server honors a size it is
 * sent); else neither is known here, and the line says who chose. Exported for tests.
 */
export function runtimeSizeLabel(sent: string | undefined, served: string | undefined): string {
  return served ?? sent ?? 'chosen by the server (the app keeps its size; a first deploy gets xs)';
}

// ─── guuey#975: the deploy target, resolved SOURCE-AWARE ──────────────────
export type DeployTargetSource = '--app-id' | 'GUUEY_APP_ID' | 'guuey.json' | 'global-config';
export interface DeployTargetInput {
  explicitAppId?: string;
  envAppId?: string;
  projectBoundAppId?: string;
  /** A `guuey.json` governs this directory (bound or not). */
  hasProject: boolean;
  /** `~/.guuey/config.json`'s own `appId` — never the merged config. */
  globalAppId?: string;
}
export type DeployTargetDecision =
  | { kind: 'bound'; appId: string; source: DeployTargetSource; notes: string[] }
  | { kind: 'unbound'; notes: string[] };

/**
 * Which app this deploy targets, and WHY — printed before anything acts.
 *
 * Precedence: `--app-id` > `GUUEY_APP_ID` > the guuey.json binding > the
 * machine-global default (only when no guuey.json governs the directory).
 * Two rules from the 2026-09-07 prod incident (guuey#975): the env var may
 * RE-TARGET a project that has its own binding (an explicit per-invocation
 * choice, guuey#355) but never stands in for a create on an UNBOUND project
 * — it is ignored with a note and the create runs; and the global default
 * is never consulted for a directory that carries a guuey.json.
 */
export function resolveDeployTarget(input: DeployTargetInput): DeployTargetDecision {
  const { explicitAppId, envAppId, projectBoundAppId, hasProject, globalAppId } = input;
  const notes: string[] = [];
  if (explicitAppId) {
    if (projectBoundAppId && explicitAppId !== projectBoundAppId) {
      notes.push(
        `--app-id ${explicitAppId} overrides the guuey.json binding (${projectBoundAppId}) for this deploy only.`,
      );
    } else if (!hasProject && globalAppId && explicitAppId !== globalAppId) {
      notes.push(
        `--app-id ${explicitAppId} overrides the global default (~/.guuey/config.json) (${globalAppId}) for this deploy only.`,
      );
    }
    return { kind: 'bound', appId: explicitAppId, source: '--app-id', notes };
  }
  if (envAppId) {
    if (projectBoundAppId) {
      if (envAppId !== projectBoundAppId) {
        notes.push(
          `GUUEY_APP_ID overrides the guuey.json binding (${projectBoundAppId}) for this deploy only.`,
        );
      }
      return { kind: 'bound', appId: envAppId, source: 'GUUEY_APP_ID', notes };
    }
    if (hasProject) {
      notes.push(
        `GUUEY_APP_ID=${envAppId} ignored: this project has no binding of its own — pass --app-id ${envAppId} to target it. Creating a new app instead.`,
      );
      return { kind: 'unbound', notes };
    }
    return { kind: 'bound', appId: envAppId, source: 'GUUEY_APP_ID', notes };
  }
  if (projectBoundAppId) return { kind: 'bound', appId: projectBoundAppId, source: 'guuey.json', notes };
  if (!hasProject && globalAppId) return { kind: 'bound', appId: globalAppId, source: 'global-config', notes };
  return { kind: 'unbound', notes };
}

/** Internal options: only `guuey eject` may let a code deploy replace a live no-code build. */
export interface DeployOptions {
  /** Set by `guuey eject` after its confirmation; never reachable from a flag. */
  allowNocodeToCode?: boolean;
}

/** A string flag's trimmed value, or undefined when the flag is absent or bare. */
function stringFlag(flags: Record<string, string | true> | undefined, name: string): string | undefined {
  const v = flags?.[name];
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

export async function deploy(flags?: Record<string, string | true>, opts: DeployOptions = {}): Promise<void> {
  let project = loadProjectConfig();

  const cwd = process.cwd();
  const cwdGuueyJson = join(cwd, GUUEY_JSON_FILENAME);
  const cwdDockerfile = join(cwd, 'Dockerfile');
  const cwdPackageJson = join(cwd, 'package.json');
  const hasGuueyJson = existsSync(cwdGuueyJson);
  const hasDockerfile = existsSync(cwdDockerfile);
  const hasPackageJson = existsSync(cwdPackageJson);

  // ── Mode resolution (single decision, pure + unit-tested) ────────────
  // `agent.mode` must come from the ROOT guuey.json — loadProjectConfig
  // walks parent directories, so gate on hasGuueyJson (cwd) to avoid a
  // parent project's declaration leaking into an unrelated subdirectory.
  // Decided BEFORE auth: a refusal here is offline and needs no login.
  const decision = resolveDeployMode({
    forceDeclarative: flags?.declarative === true,
    forceCode: flags?.code === true,
    hasGuueyJson,
    hasDockerfile,
    hasPackageJson,
    agentMode: hasGuueyJson ? project?.agent?.mode : undefined,
  });
  if (decision.kind === 'error') {
    out.error(decision.message);
    process.exit(1);
  }
  if (decision.kind === 'declarative') {
    out.error(
      declarativeRedirect({
        appId: stringFlag(flags, 'app-id'),
        envFile: stringFlag(flags, 'env-file'),
        size: stringFlag(flags, 'size'),
        maxPods: stringFlag(flags, 'max-pods'),
        runtimeAutoUpdate: stringFlag(flags, 'runtime-auto-update'),
        label: stringFlag(flags, 'label'),
      }),
    );
    process.exit(1);
  }
  const mode = decision.mode;
  const auth = requireAuth();
  const config = resolveConfig();
  if (mode === 'code-legacy-dockerfile' && hasGuueyJson) {
    console.log(
      `  Both Dockerfile and ${GUUEY_JSON_FILENAME} found — using Dockerfile (legacy code mode).`,
    );
    console.log(
      `  Set ${GUUEY_JSON_FILENAME}#agent.mode to "code" to route the orchestrated code deploy explicitly.`,
    );
  }

  // ── Step 1: Preflight — auth + app linked ─────────────────────────────
  // The orchestrated code path (only) offers to create + link an app right
  // here on a first interactive run (design doc §7.1). Every other case —
  // non-TTY invocations included — keeps the pre-existing fail-fast error.
  //
  // guuey#232: an explicit `--app-id` WINS over the guuey.json binding — the
  // same precedence every other subcommand already applies
  // (`flags['app-id'] ?? config.appId`), and what "deploy this one scaffold
  // to a second environment" needs. Before this, the flag was read by no
  // one here and a bound scaffold silently deployed to its bound id (the
  // demo-tier stand-up hit exactly that). The guuey.json binding is NOT
  // rewritten by an override — the working copy stays bound to its own id.
  const explicitAppId = typeof flags?.['app-id'] === 'string' ? flags['app-id'].trim() : undefined;
  if (flags?.['app-id'] !== undefined && !explicitAppId) {
    out.error('--app-id needs a value (e.g. --app-id <uuid>).');
    process.exit(1);
  }
  // guuey#355 / guuey#975: deploy resolves its identity SOURCE-AWARE, never
  // through the merged config, and SAYS which source won before acting.
  const envAppId = process.env.GUUEY_APP_ID?.trim() || undefined;
  // The machine-global default matters only when no guuey.json governs the
  // directory; there the merged config's appId is exactly `env ?? global`,
  // and the resolver consumes the env first — so this IS the global default
  // for that flow, without a second read of ~/.guuey/config.json.
  const globalAppId = project ? undefined : config.appId;
  const appTarget = resolveDeployTarget({
    ...(explicitAppId !== undefined ? { explicitAppId } : {}),
    ...(envAppId !== undefined ? { envAppId } : {}),
    ...(project?.appId !== undefined ? { projectBoundAppId: project.appId } : {}),
    hasProject: project !== null,
    ...(globalAppId !== undefined ? { globalAppId } : {}),
  });
  for (const note of appTarget.notes) console.log(`  ${note}`);
  if (appTarget.kind === 'bound') {
    console.log(`  Deploying to app ${appTarget.appId} (from ${appTarget.source}).`);
  }
  let appId = appTarget.kind === 'bound' ? appTarget.appId : undefined;
  if (!appId) {
    if (shouldOfferAppCreate(mode, process.stdin.isTTY, process.stdout.isTTY)) {
      // guuey#2310: a retired model never creates an app. Refused here,
      // before the create prompts and before any request leaves the machine.
      const refusal = retiredModelRefusal(project?.agent.model);
      if (refusal !== undefined) {
        out.error(refusal);
        process.exit(1);
      }
      appId = await ensureLinkedApp({ auth, config, project, guueyJsonPath: cwdGuueyJson });
      // ensureLinkedApp may have written `appId` into guuey.json — reload so
      // downstream reads (deploy.size default, etc.) see it.
      project = loadProjectConfig();
    } else {
      out.error(
        `No app linked${project ? ` (${GUUEY_JSON_FILENAME} carries no "appId"${config.appId ? '; the global default is deliberately NOT used for deploys' : ''})` : ''}. ` +
          // guuey#1064: the remedy names only the doors THIS mode has.
          noAppLinkedRemedy(mode),
      );
      process.exit(1);
    }
  } else if (mode !== 'code-legacy-dockerfile') {
    // guuey#2310: an existing app on a retired model keeps deploying; the
    // builder is told before the deploy, never silently. (The legacy
    // Dockerfile path ships no guuey.json model.)
    const warning = retiredModelWarning(project?.agent.model);
    if (warning !== undefined) out.printWarnings([{ message: warning }]);
  }

  // `deploy.size` on the canonical overlay is the app-level default
  // for new deploys. `buildSize` is a per-invocation flag only per
  // §8.4 (not overlay material). `target` is implicitly `'guuey'` on
  // every record the closed CLI writes — overlay-explicit target
  // selection is a future additive if non-Guuey hosted targets land.
  // guuey#3287: with neither, NO size is sent: the server's rule decides (the
  // app keeps the size its build runs at, a first deploy gets xs), and the 202
  // says which. Defaulting to xs here resized a sized app on every plain deploy.
  const size = (flags?.size as string | undefined) ?? project?.agent?.deploy?.size;
  const buildSize = (flags?.['build-size'] as string) ?? 'md';
  const target = (flags?.target as string) ?? 'ggui';
  const label = flags?.label as string | undefined;

  // `--max-pods` is FLAG-ONLY, unlike `--size`: `guuey.json#agent.deploy` is
  // a strictObject of `{size, region}` (`@guuey/config#DeploySchema`), so
  // there is no overlay key to fall back to — adding one is a schema change,
  // not a CLI change. Absent flag = field omitted from the trigger body =
  // the app's persisted knob is left untouched (a redeploy never resets it).
  // The real ceiling is the SERVER's (plan tier, or an admin per-app raise);
  // it answers 409 AGENT_MAX_PODS naming the number, so this validates only
  // "positive integer" and never guesses a limit.
  const maxPodsFlag = flags?.['max-pods'];
  let maxPods: number | undefined;
  if (maxPodsFlag !== undefined) {
    const parsed = maxPodsFlag === true ? NaN : Number(maxPodsFlag);
    if (!Number.isInteger(parsed) || parsed < 1) {
      out.error('--max-pods must be a positive integer (e.g. --max-pods 3).');
      process.exit(1);
    }
    maxPods = parsed;
  }
  // Same absent-keeps semantics as --max-pods (runtime-update-channel §4.2):
  // a carried value persists via the trigger; a builder's opt-out must never
  // be silently dropped.
  const autoUpdateFlag = flags?.['runtime-auto-update'];
  let runtimeAutoUpdate: boolean | undefined;
  if (autoUpdateFlag !== undefined) {
    if (autoUpdateFlag !== 'on' && autoUpdateFlag !== 'off') {
      out.error('--runtime-auto-update takes "on" or "off" (e.g. --runtime-auto-update off pins the runtime at this deploy).');
      process.exit(1);
    }
    runtimeAutoUpdate = autoUpdateFlag === 'on';
  }

  const VALID_BUILD_SIZES = ['sm', 'md', 'lg', 'xl'];
  if (!VALID_BUILD_SIZES.includes(buildSize)) {
    out.error(
      `Invalid --build-size "${buildSize}". Must be one of: ${VALID_BUILD_SIZES.join(', ')}.`,
    );
    process.exit(1);
  }

  // Validate version label (git tag rules)
  if (label) {
    const LABEL_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
    if (!LABEL_REGEX.test(label) || label.includes('..') || label.endsWith('.lock') || label.endsWith('.')) {
      out.error(`Invalid label "${label}". Use git-tag format: alphanumeric, dots, hyphens, underscores. No spaces or special characters.`);
      process.exit(1);
    }
  }

  if (target !== 'ggui') {
    out.error(`Target "${target}" is not yet supported. Only "ggui" is available.`);
    process.exit(1);
  }

  // The environment guuey.json's deploy-time `${env.NAME}` placeholders read
  // (the process env, plus `--env-file`); a bad file stops here, before any leg.
  let env: EnvSource;
  try {
    env = deployEnv(flags, process.env);
  } catch (err) {
    out.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  if (mode === 'code-orchestrated') {
    await deployCode({
      install: flags?.['no-install'] !== true,
      auth,
      config,
      appId,
      guueyJsonPath: cwdGuueyJson,
      env,
      root: cwd,
      size,
      buildSize,
      maxPods,
      runtimeAutoUpdate,
      label,
      flags,
      allowNocodeToCode: opts.allowNocodeToCode === true,
    });
  } else {
    await deployLegacyDockerfile({
      auth,
      config,
      appId,
      size,
      buildSize,
      maxPods,
      runtimeAutoUpdate,
      label,
      allowNocodeToCode: opts.allowNocodeToCode === true,
    });
  }

  // A deployed byo app with an empty origin allowlist is an embed browsers
  // will refuse (guuey#186 Gap 2) — the moment the deploy lands is the
  // moment the builder can act on it. Warn, never block; placed AFTER the
  // deploy legs so every client-side validation error above stays
  // network-free, and best-effort by the helper's own contract (a failed
  // read means no warning).
  if (await fetchByoOriginGap(appId)) printByoOriginWarning(appId);
}

/**
 * The trigger body's eject intent (guuey#3282): `ejectFromNocode: true` rides
 * only `guuey eject`'s code deploy, the one deploy that may replace a live
 * no-code build. Today's server strips it like any unknown key; a later
 * server refuses a code deploy over a live no-code build without it, once the
 * CLIs that do not send it are out of the roll window. Exported for tests.
 */
export function ejectIntentField(allowNocodeToCode: boolean): { ejectFromNocode?: true } {
  return allowNocodeToCode ? { ejectFromNocode: true } : {};
}

/**
 * A code deploy onto a LIVE no-code build would switch the app to code mode
 * for good (the door admits it in place, guuey#2357, and refuses the reverse
 * in every state). That switch is `guuey eject`'s alone, so deploy reads the
 * serving build's mode (`liveAgentMode` over `GET /apps/:id/deployments`)
 * first. It runs after every local check and before the first leg leaves
 * the machine; a failed read stops the deploy, since without it deploy cannot
 * tell whether it is about to make that switch.
 */
async function refuseNocodeLive(
  auth: AuthTokens,
  config: ResolvedConfig,
  appId: string,
  allowNocodeToCode: boolean,
): Promise<void> {
  if (allowNocodeToCode) return;
  const res = await apiRequest(auth.pat, config, 'GET', `/apps/${appId}/deployments`);
  if (!res.ok) {
    const data: unknown = await res.json().catch(() => ({}));
    out.error(parseApiError(data, `Could not read app ${appId}'s deployments: HTTP ${res.status}`));
    process.exit(1);
  }
  const { deployments } = (await res.json()) as DeploymentsResponse;
  if (liveAgentMode(deployments) === 'nocode') {
    out.error(nocodeLiveRefusal(appId));
    process.exit(1);
  }
}

// ─── guuey#2310: a retired `agent.model` ─────────────────────────────────
// "Retired" is the registry's `status: "deprecated"` and nothing else. The
// copy reads `retirementNotice` (the one reader of the replacement, the date
// and "unserved"); `modelEntry` is read only for the status of a deprecated
// row that has no notice. An id the registry does not list is neither.

const FIX_THE_MODEL = `Change agent.model in ${GUUEY_JSON_FILENAME}, then run guuey deploy again. No app was created.`;

/** What the deploy that would CREATE the app refuses with, or undefined to go on. */
function retiredModelRefusal(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  const notice = retirementNotice(model);
  if (notice === undefined) {
    return modelEntry(model)?.status === 'deprecated'
      ? `${model} is retired for new apps. ${FIX_THE_MODEL}`
      : undefined;
  }
  const verdict =
    notice.unserved === true
      ? `${notice.providerLabel} does not serve ${notice.id}; use ${notice.replacement.id}.`
      : `${notice.id} is retired for new apps; use ${notice.replacement.id}.`;
  return `${verdict} ${FIX_THE_MODEL}`;
}

/**
 * What a redeploy of an existing app warns before it proceeds, or undefined.
 * `guuey agent apply` prints the same line: apply always targets an app that
 * already exists, so it warns and never refuses.
 */
export function retiredModelWarning(model: string | undefined, nowMs: number = Date.now()): string | undefined {
  if (model === undefined) return undefined;
  const notice = retirementNotice(model);
  if (notice === undefined) {
    return modelEntry(model)?.status === 'deprecated' ? `${model} is retired for new apps.` : undefined;
  }
  const move = `Change agent.model in ${GUUEY_JSON_FILENAME} to ${notice.replacement.id}.`;
  // An unserved id has no shutdown ahead: every call to it already fails.
  if (notice.unserved === true) {
    return `${notice.providerLabel} does not serve ${notice.id}, so every call to it fails. ${move}`;
  }
  // No published date (guuey#2310): the provider has deprecated the id and may already route it elsewhere,
  // so the line claims nothing about what serves this app; it names the replacement only.
  if (notice.sunset === undefined) {
    return `${notice.id} is retired for new apps, and ${notice.providerLabel} has deprecated it without naming a shutdown date. ${move}`;
  }
  // The sunset is a calendar date and the shutdown happens during it, so "stopped" starts the day AFTER
  // (the same rule as the console's ModelRetirementBanner).
  const passed = nowMs >= Date.parse(`${notice.sunset}T00:00:00.000Z`) + 24 * 60 * 60 * 1000;
  if (passed) {
    return `${notice.providerLabel} stopped serving ${notice.id} on ${notice.sunset}, so every call to it fails. ${move}`;
  }
  return `${notice.id} is retired for new apps. This app keeps running on it until ${notice.providerLabel} stops serving it on ${notice.sunset}. ${move}`;
}

// ─── Preflight: first-run app create + link write-back ───────────────────

/** Prompt for a single line of input via readline. */
function prompt(rl: ReturnType<typeof createInterface>, question: string): Promise<string> {
  return new Promise((res) => rl.question(question, res));
}

/**
 * The reusable core of the app-create offer (S9 regression coverage):
 * send the create request with an already-resolved `appName`, parse the
 * REAL response shape, and write back to both the project overlay and the
 * global config. Split out of `ensureLinkedApp` so the actual bug surface
 * (wrong payload key, wrong response parse) is unit-testable without
 * mocking the interactive readline prompt.
 *
 * cliApi POST /v1/apps expects `displayName` (NOT `name`) and returns 201
 * `{ app: {...AppWire} }` — no `apiKey` (see
 * `backend/amplify/functions/cliApi/handlers/apps.ts#handleCreateApp`/
 * `toWire`). Mirrors `apps.ts#appsCreate`'s parse of the same route.
 *
 * Returns the resolved appId; exits the process on API failure.
 */
/**
 * The create-time INTENT a manifest carries onto `POST /apps` (guuey#1010).
 * A CLI-created app used to land with `intendedFramework` / `intendedModel`
 * NULL — the console's create-time faces then read "Not recorded on the
 * app" for a framework the manifest declared. Two rules, both fail-open
 * toward "carry less", never toward a refusal the deploy would not make:
 *  - the framework rides when it is a MINT framework (the scaffold's
 *    `--framework` vocabulary = the server's `INTENDED_FRAMEWORKS`);
 *    `vanilla` has no create-time intent;
 *  - the model rides ONLY when the registry offers it on that framework —
 *    the server refuses an off-registry `intendedModel` (guuey#647), while
 *    the deploy honors an unlisted `agent.model` verbatim (the documented
 *    "set it in guuey.json and run guuey deploy" path), so an unlisted model
 *    simply stays out of the create.
 *  - `app.builtFor` (guuey#1670, who the agent is for) rides whenever the
 *    manifest declares it, whatever the framework. Absent sends no key, and
 *    the server reads `customers`.
 */
export function createIntentFromProject(project: ProjectConfig | null): {
  intendedFramework?: 'claude-agent-sdk' | 'openai-agents-sdk' | 'google-adk';
  intendedModel?: string;
  builtFor?: AppBuiltFor;
} {
  if (project === null) return {};
  const builtFor = project.app?.builtFor;
  const who = builtFor !== undefined ? { builtFor } : {};
  const framework = project.agent.framework;
  if (framework === undefined || framework === 'vanilla') return who;
  const model = project.agent.model;
  return {
    ...who,
    intendedFramework: framework,
    ...(model !== undefined && model.length > 0 && isOfferedModel(framework, model) ? { intendedModel: model } : {}),
  };
}

export async function createLinkedApp(opts: {
  auth: AuthTokens;
  config: ResolvedConfig;
  project: ProjectConfig | null;
  guueyJsonPath: string;
  appName: string;
  /**
   * The deploy prompt's answer to who the agent is for (guuey#1670). It is
   * asked only when the manifest declares no `app.builtFor`; the answer is
   * sent on the create and written back into guuey.json beside `appId`.
   */
  builtFor?: AppBuiltFor;
}): Promise<string> {
  const { auth, config, project, guueyJsonPath, appName, builtFor } = opts;

  console.log('  Creating platform app...');
  const res = await apiRequest(auth.pat, config, 'POST', '/apps', {
    displayName: appName,
    ...createIntentFromProject(project),
    ...(builtFor !== undefined ? { builtFor } : {}),
  });
  if (!res.ok) {
    const data: unknown = await res.json().catch(() => ({}));
    out.error(`Failed to create app: ${parseApiError(data, `HTTP ${res.status}`)}`);
    process.exit(1);
  }
  const { app } = (await res.json()) as { app: { id: string; displayName: string } };

  out.success(`Created app "${app.displayName}"`);
  console.log(`  App ID:  ${app.id}`);
  console.log('');

  // Write-back: project overlay (if one exists yet) + the global config,
  // so the appId resolves next run too.
  if (project) {
    // The prompt's answer lands in the manifest too, so the file keeps
    // declaring what the app stores (`guuey agent apply` converges it).
    bindAppIdIntoProject({ guueyJsonPath, project, appId: app.id, ...(builtFor !== undefined ? { builtFor } : {}) });
    console.log(
      `  Wrote appId${builtFor !== undefined ? ' and app.builtFor' : ''} back to ${GUUEY_JSON_FILENAME}`,
    );
  } else {
    // No project file to bind — persist the id as the machine-global
    // default so the next projectless run resolves. Said LOUDLY (guuey#355
    // ask 3): a quietly-written global default is how a later deploy from
    // an unrelated checkout nearly targeted the live Helper. Bound
    // projects never touch the operator's global config.
    const existing = loadConfig();
    existing.appId = app.id;
    saveConfig(existing);
    console.log(
      '  Wrote appId to ~/.guuey/config.json as the GLOBAL default (used only in directories with no guuey.json binding).',
    );
  }

  return app.id;
}

/**
 * Step 1 of the deploy orchestrator (design doc §7.1): resolve the linked
 * app, or — on a first run with none — offer to create one right here.
 *
 * Mirrors `apps.ts#appsCreate` (POST /apps, persist to the global CLI
 * config), writing the new appId back into the project overlay too, so a
 * fresh `@guuey/create-agentic-app` scaffold can go straight from `guuey
 * create` to `guuey deploy` with no separate `guuey apps create` step.
 *
 * Returns the resolved appId; exits the process on API failure.
 */
async function ensureLinkedApp(opts: {
  auth: AuthTokens;
  config: ResolvedConfig;
  project: ProjectConfig | null;
  guueyJsonPath: string;
}): Promise<string> {
  const { auth, config, project, guueyJsonPath } = opts;
  // guuey#975: NEVER consult the merged config here — the caller's decision
  // said "unbound"; the merged `appId` is exactly the machine-global binding
  // that stood in for a create on a first production deploy.

  console.log('');
  console.log('  No app linked yet.');
  const defaultName = readPackageName(process.cwd()) ?? 'My Agent';
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let appName: string;
  let builtFor: AppBuiltFor | undefined;
  try {
    // guuey#1670: the console's first question comes first here too. It is
    // asked only when the manifest does not already answer it (`guuey create
    // --for` stamps `app.builtFor`).
    const declared = project?.app?.builtFor;
    if (declared === undefined) {
      builtFor = await askBuiltFor(rl);
    } else {
      console.log(`  Built for: ${BUILT_FOR_LABEL[declared]} (from ${GUUEY_JSON_FILENAME})`);
    }
    const answer = await prompt(rl, `  App name [${defaultName}]: `);
    appName = answer.trim() || defaultName;
  } finally {
    rl.close();
  }

  return createLinkedApp({
    auth,
    config,
    project,
    guueyJsonPath,
    appName,
    ...(builtFor !== undefined ? { builtFor } : {}),
  });
}

/**
 * Ask who the agent is for (guuey#1670) until the answer parses. There is no
 * default: an empty line asks again, as the console's Continue waits for an
 * answer.
 */
async function askBuiltFor(rl: ReturnType<typeof createInterface>): Promise<AppBuiltFor> {
  console.log(BUILT_FOR_CHOICES);
  for (;;) {
    const parsed = parseBuiltForAnswer(await prompt(rl, BUILT_FOR_ASK));
    if (parsed !== undefined) return parsed;
    console.log(BUILT_FOR_RETRY);
  }
}

// ─── guuey#979: node_modules preflight for the code-mode build ─────────────

/**
 * guuey#3280: what a package manager writes into node_modules only once an
 * install FINISHES. pnpm writes `.modules.yaml` last (measured: absent in an
 * install interrupted after node_modules/.pnpm exists, present after a full
 * one); npm writes `.package-lock.json`; yarn classic `.yarn-integrity`, yarn
 * berry's node-modules linker `.yarn-state.yml`. A node_modules with none of
 * them is an install that stopped part-way (Ctrl-C, a network drop, a full
 * disk), and building on it fails with a missing module that names no cause.
 */
export const INSTALL_FINISHED_MARKERS: readonly string[] = [
  '.modules.yaml',
  '.package-lock.json',
  '.yarn-integrity',
  '.yarn-state.yml',
];

/** Lockfiles of a package manager whose finish marker is not known here: its node_modules is taken as it is. */
const UNMARKED_MANAGER_LOCKFILES: readonly string[] = ['bun.lock', 'bun.lockb'];

export type EnsureInstalledResult =
  | { kind: 'not-applicable' }
  | { kind: 'present' }
  | { kind: 'installed' }
  | { kind: 'missing'; message: string };

/** The files the build Job reads as "this project is Python", whatever else the project holds. */
export const PYTHON_PROJECT_MARKERS = ['requirements.txt', 'pyproject.toml'] as const;

/**
 * The warning for a Node worker shipped beside a root Python marker, or
 * nothing. The build Job checks those markers before `package.json`, so such a
 * project is built and run as Python, and the deploy fails.
 */
export function pythonMarkerWarning(root: string, workerOut: string): string | undefined {
  if (!/\.[cm]?js$/.test(workerOut)) return undefined;
  const present = PYTHON_PROJECT_MARKERS.filter((name) => existsSync(join(root, name)));
  if (present.length === 0) return undefined;
  const one = present.length === 1;
  return (
    `Found ${present.join(' and ')} at the project root. Guuey's build treats a project with ` +
    `${one ? 'that file' : 'those files'} as Python, so this deploy is likely to fail. ` +
    `Move ${one ? 'it' : 'them'} out of the project root and deploy again.`
  );
}

/**
 * `deploy --code` runs the project's build LOCALLY (`pnpm build`),
 * so a fresh scaffold with no `node_modules` used to die INSIDE the build
 * ("sh: tsup: command not found") with pnpm's own WARN as the only
 * instruction. Since
 * guuey#1000 the default is to INSTALL
 * (`pnpm install`, before any leg leaves the machine); `--no-install`
 * stops with the sentence instead. Injected `exists`/`run` so the decision is
 * unit-testable without a child process.
 */
export function ensureInstalled(opts: {
  root: string;
  install: boolean;
  exists: (path: string) => boolean;
  run: (command: string) => void;
  log: (line: string) => void;
}): EnsureInstalledResult {
  const { root, install, exists, run, log } = opts;
  if (!exists(join(root, 'package.json'))) return { kind: 'not-applicable' };
  const nodeModules = join(root, 'node_modules');
  // guuey#3280: node_modules counts as installed only when a package manager
  // finished an install there (an interrupted one leaves a partial tree).
  const partial =
    exists(nodeModules) &&
    !UNMARKED_MANAGER_LOCKFILES.some((lockfile) => exists(join(root, lockfile))) &&
    !INSTALL_FINISHED_MARKERS.some((marker) => exists(join(nodeModules, marker)));
  if (exists(nodeModules) && !partial) return { kind: 'present' };
  if (!install) {
    // The --no-install face (guuey#1000): the caller chose to stop here.
    return {
      kind: 'missing',
      message: partial
        ? `The node_modules in ${root} is from an install that did not finish — you passed --no-install; run "pnpm install" and re-run guuey deploy.`
        : `No node_modules in ${root} — you passed --no-install; run "pnpm install" and re-run guuey deploy.`,
    };
  }
  // guuey#1441: whatever pnpm this machine can run — never corepack, which
  // neither Node 25 nor Homebrew's node ships.
  const installCmd = pnpmCommandLine(['install']);
  if (installCmd === null) {
    return { kind: 'missing', message: noPnpmMessage('Install the dependencies', root) };
  }
  log(
    partial
      ? `  The node_modules here is from an install that did not finish — installing dependencies (${installCmd})...`
      : `  No node_modules yet — installing dependencies (${installCmd})...`,
  );
  run(installCmd);
  return { kind: 'installed' };
}

// ─── Code mode: one-command orchestrator ──────────────────────────────────

/**
 * The orchestrated code-mode deploy (design doc §7): MCP legs → ggui leg →
 * build-then-pack agent leg. Requires a `guuey.json` — the config that
 * drives every leg (hosted-MCP entries, the ggui asset dir, the snapshot
 * shipped alongside the tarball).
 */
async function deployCode(opts: {
  auth: AuthTokens;
  config: ResolvedConfig;
  appId: string;
  guueyJsonPath: string;
  /** What deploy-time `${env.NAME}` placeholders resolve from. */
  env: EnvSource;
  root: string;
  /** The size the builder named (`--size`, else `agent.deploy.size`); `undefined` lets the server decide. */
  size: string | undefined;
  buildSize: string;
  /** guuey#979/#1000: install when node_modules is missing — the default; `--no-install` refuses instead. */
  install: boolean;
  maxPods: number | undefined;
  runtimeAutoUpdate?: boolean | undefined;
  label: string | undefined;
  flags?: Record<string, string | true>;
  allowNocodeToCode: boolean;
}): Promise<void> {
  const { auth, config, appId, guueyJsonPath, env, root, size, buildSize, maxPods, runtimeAutoUpdate, label, flags } =
    opts;

  console.log('');
  console.log('  Deploying agent to guuey cloud...');
  console.log('');

  // ── Load guuey.json + validate ──
  let loaded: ResolvedGuueyJson;
  try {
    loaded = loadGuueyJson(guueyJsonPath);
  } catch (err) {
    out.error(`Failed to load ${GUUEY_JSON_FILENAME}: ${guueyJsonLoadErrorMessage(err)}`);
    process.exit(1);
  }
  let doc: GuueyJsonV1 = loaded.doc;

  // Deploy-time `${env.NAME}` placeholders: resolved up front so an unset
  // variable stops the deploy before any leg leaves the machine. `doc` stays
  // the authored form (MCP write-backs keep the placeholders in guuey.json);
  // the snapshot below is resolved again from the same environment.
  const envResolvedDoc = resolveEnvOrExit(doc, env);
  printSubstituted(envResolvedDoc.substituted);

  // A `credential: "caller"` server receives the user's own bearer: its url
  // must be https://. Checked on the env-resolved document, the url that ships.
  exitOnCallerCredentialHttp(envResolvedDoc.doc.agent);
  exitOnFederateResourceUrl(envResolvedDoc.doc.agent);
  exitOnReservedEnvName(envResolvedDoc.doc.agent);
  exitOnFrameworkUnserved(envResolvedDoc.doc.agent);

  const secretViolations = validateNoLiteralSecrets(doc.agent);
  if (secretViolations.length > 0) {
    out.error(
      'Found literal secrets in mcpServers[].headers:\n' +
        secretViolations.map((s) => `  - ${s}`).join('\n') +
        '\nMove the value out of guuey.json: reference it as ${env.NAME}, declare NAME in agent.secrets, and add the value under Secrets in the Guuey console (Settings → Deployment & scaling). Which processes in your agent receive it, and when, is listed at https://docs.guuey.com/concepts-byok/#the-custody-table. The CLI has no command for app secrets yet (`guuey mcp secrets` is for hosted MCP servers); `guuey env set` stores plain app configuration. A secret is sealed at rest and kept out of the stored deploy snapshot, but once it reaches your agent, code running there may be able to read it as an environment variable.',
    );
    process.exit(1);
  }

  // A colocated server's name becomes a URL path segment + KV scope key at
  // pod boot (`lowerColocated` -> `colocatedResourceUrl`) — catch an invalid
  // one HERE, before upload, instead of letting it surface only as an
  // unactionable POD_FATAL_BOOT_ERROR crash-loop.
  const colocatedNameViolations = validateColocatedServerNames(doc.agent);
  if (colocatedNameViolations.length > 0) {
    out.error(colocatedNameViolations.map((v) => `  - ${v}`).join('\n'));
    process.exit(1);
  }

  // guuey#234: tool-gate entries must parse the config grammar and name servers
  // this agent connects — caught HERE, before upload; the alternative is a
  // mis-spelled tool surfacing at turn time inside a headless pod.
  const toolGateViolations = validateToolGates(doc.agent);
  if (toolGateViolations.length > 0) {
    out.error(
      'Invalid tools.allowlist / tools.denylist entries:\n' +
        toolGateViolations.map((v) => `  - ${v}`).join('\n') +
        '\nUse "<server>.<tool>", "<server>.*", or a bare tool name.',
    );
    process.exit(1);
  }
  // guuey#2258: an empty allowlist reads as "every tool", never "no tools".
  const emptyAllowlistViolations = validateToolAllowlistsNotEmpty(doc.agent);
  if (emptyAllowlistViolations.length > 0) {
    out.error(emptyAllowlistViolations.map((v) => `  - ${v}`).join('\n'));
    process.exit(1);
  }
  // guuey#2262: "@none" declares no tools only alone in an allowlist.
  const noToolsViolations = validateNoToolsEntry(doc.agent);
  if (noToolsViolations.length > 0) {
    out.error(noToolsViolations.map((v) => `  - ${v}`).join('\n'));
    process.exit(1);
  }
  // guuey#2585: a "*" outside "*" and "<server>.*", and a mode's tool entries.
  const submittedToolGateViolations = validateSubmittedToolGates(doc.agent);
  if (submittedToolGateViolations.length > 0) {
    out.error(submittedToolGateViolations.map((v) => `  - ${v}`).join('\n'));
    process.exit(1);
  }

  // ── Step 1b: the local project must be buildable BEFORE any leg leaves
  //    the machine (guuey#989). Shipped by #979 at the top of Step 4, this
  //    ran AFTER the ggui asset push — a full-state replace on the app —
  //    for a deploy that then died on a missing node_modules (his 0.19.0
  //    prod walk: "✓ ggui assets pushed" … "No node_modules in …"). ──
  const installed = ensureInstalled({
    root,
    install: opts.install,
    exists: existsSync,
    run: (command) => execSync(command, { cwd: root, stdio: 'inherit' }),
    log: (line) => console.log(line),
  });
  if (installed.kind === 'missing') {
    out.error(installed.message);
    process.exit(1);
  }

  // Every local check passed; the next step leaves the machine.
  await refuseNocodeLive(auth, config, appId, opts.allowNocodeToCode);

  // ── Step 2: MCP legs ──
  // Re-deploys of an entry that already has `server` still run — the
  // backend reuse-or-creates by name, so this ships a new version of the
  // SAME server. Write-backs are facts, applied immediately per leg (not
  // staged), so a later leg's failure never loses an earlier leg's result.
  const legs = planMcpLegs(doc.agent);
  const mcpRuntimeUrls: Record<string, string | undefined> = {};
  if (legs.length > 0) {
    const workspaceId =
      doc.workspaceId ?? (await resolveWorkspaceId(flags, process.env, { auth, config }));
    if (!workspaceId) {
      out.error(
        'Hosted MCP servers need a workspace. Set guuey.json#workspaceId (via "guuey pull"), ' +
          'pass --workspace <id>, or set GUUEY_WORKSPACE.',
      );
      process.exit(1);
    }

    for (const leg of legs) {
      const dir = join(root, leg.source);
      const name = resolveServerName(undefined, readPackageName(dir)) ?? leg.name;
      console.log(`  MCP "${leg.name}" (${leg.source}) → deploying as "${name}"...`);
      try {
        // eslint-disable-next-line no-await-in-loop -- MCP legs deploy sequentially by design (each write-back must land before the next leg starts).
        const result = await deployMcpFromSource({ dir, name, workspaceId, auth, config });
        doc = writeBackServerId(doc, leg.name, result.serverId);
        writeGuueyJsonFile(guueyJsonPath, doc);
        mcpRuntimeUrls[leg.name] = result.runtimeUrl;
      } catch (err) {
        out.error(
          `MCP "${leg.name}" failed to deploy: ${err instanceof Error ? err.message : String(err)}`,
        );
        console.log(`  Run "guuey mcp logs ${leg.name}" for the captured build output.`);
        process.exit(1);
      }
    }
  }

  // ── Step 3: ggui asset leg ──
  if (doc.ggui?.configFile) {
    let body: GguiAssetPushBody;
    try {
      body = await buildGguiAssetPush(root, doc.ggui.configFile);
    } catch (err) {
      out.error(`Failed to pack ggui assets: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    try {
      const result = await pushGguiAssetsLeg({ appId, body, auth, config });
      if (result.pushed) {
        // The 200 path was silent — a receipt had to be argued from the
        // absence of errors (QA, batch52 positive control 2026-09-03).
        console.log('  ✓ ggui assets pushed');
      } else {
        console.log(
          '  ggui assets not pushed — the leg is not yet armed on this environment; deploy continues',
        );
      }
    } catch (err) {
      out.error(`ggui asset push failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }

  // ── Step 4: agent leg (last) — build, THEN pack (the node_modules
  //    preflight ran before Step 2 — guuey#989) ──
  console.log('  Building...');
  const buildCmd = pnpmCommandLine(['build']);
  if (buildCmd === null) {
    out.error(noPnpmMessage('Build the project', root));
    process.exit(1);
  }
  try {
    execSync(buildCmd, { cwd: root, stdio: 'inherit' });
  } catch {
    out.error(`Build failed ("${buildCmd}" exited non-zero). Fix the error above and retry.`);
    process.exit(1);
  }

  // Hard gate BEFORE packing: a build misconfiguration (wrong tsup entry,
  // missing noExternal, etc.) must never silently ship a tarball with no
  // worker in it — the deploy-controller would fall back to a host default,
  // and the pod would come up running the wrong (or no) agent code.
  //
  // `guuey.json#worker` is the template-authored override for a non-default
  // build output path, honored by the runtime's worker-select. Mirrors
  // `dev.ts`'s worker-entry resolution.
  // Graceful projects (guuey.json#agent.entry, no #worker) build the agent
  // MODULE instead of a worker bundle — gate on that file instead.
  const workerField = doc.worker;
  const expectedOut = workerField ?? doc.agent?.entry ?? 'guuey.worker.js';
  const workerEntryPath = join(root, expectedOut);
  if (!existsSync(workerEntryPath)) {
    out.error(
      `Build succeeded but ${workerEntryPath} was not produced. Check the root ` +
        `"build" script (expected to emit ${expectedOut} via tsup) and retry.`,
    );
    process.exit(1);
  }

  // The build Job reads a root Python marker before anything Node, so a Node
  // worker shipped beside one is built as Python and the deploy fails with an
  // error that never names the cause. Warn, never refuse: the recipe's fix
  // (guuey#3395) makes this moot once it serves.
  const pythonMarker = pythonMarkerWarning(root, expectedOut);
  if (pythonMarker !== undefined) out.printWarnings([{ message: pythonMarker }]);

  // The scaffold's local web app (`web/`, a pnpm workspace member that runs
  // with `pnpm dev`) is not part of the agent: leave it out of the upload
  // unless guuey.json points into it (guuey#3504).
  const mcpSources = Object.values(doc.agent?.mcpServers ?? {}).flatMap((server) =>
    server !== false && 'source' in server && typeof server.source === 'string' ? [server.source] : [],
  );
  const omitTopLevel = localWebAppEntries(root, [expectedOut, ...mcpSources]);
  if (omitTopLevel.length > 0) {
    console.log('  Leaving out web/: your local web app runs with pnpm dev and is not part of the agent.');
  }

  const buildId = randomUUID().slice(0, 12);
  const { tarballPath, tarballSize, sourceHash } = packSource({
    buildId,
    cwd: root,
    includeWorkingTree: true,
    omitTopLevel,
  });

  const uploadRes = await apiRequest(auth.pat, config, 'POST', `/apps/${appId}/deploy/upload`, {
    buildId,
    ...(size !== undefined ? { size } : {}),
    contentLength: tarballSize,
    sourceHash,
  });

  if (!uploadRes.ok) {
    const data: unknown = await uploadRes.json().catch(() => ({}));
    out.error(parseApiError(data, `Upload failed: HTTP ${uploadRes.status}`));
    cleanup(tarballPath);
    process.exit(1);
  }

  const { uploadUrl, uploadId, buildNumber } = (await uploadRes.json()) as {
    uploadUrl: string;
    uploadId: string;
    buildNumber: number;
  };

  const fileBuffer = readFileSync(tarballPath);
  const uploadToS3 = await fetch(uploadUrl, {
    method: 'PUT',
    body: fileBuffer,
    headers: {
      'Content-Type': 'application/gzip',
      'Content-Length': String(tarballSize),
    },
  });

  if (!uploadToS3.ok) {
    out.error(`S3 upload failed: HTTP ${uploadToS3.status}`);
    cleanup(tarballPath);
    process.exit(1);
  }

  // Assert every hosted mcpServers entry resolved before shipping the
  // snapshot — a throw here means an MCP leg was skipped without a
  // write-back landing, which "should never happen" given the loop above,
  // but the deploy-controller would otherwise boot a pod that can't reach
  // the server, so this stays a hard client-side gate.
  let resolvedDoc: GuueyJsonV1;
  try {
    resolvedDoc = snapshotWithServerIds(doc);
  } catch (err) {
    out.error(err instanceof Error ? err.message : String(err));
    cleanup(tarballPath);
    process.exit(1);
  }
  // The env-resolved snapshot is the one document both legs below read: the
  // trigger carries it, and `app.access` converges from it, so the app's
  // issuer / audience are the resolved values, never a `${env.NAME}` text.
  const snapshot = resolveEnvOrExit(buildDeploySnapshot({ ...loaded, doc: resolvedDoc }), env).doc;
  const snapshotConfig = JSON.stringify(snapshot);

  // guuey#2358: `app.access` converges BEFORE the trigger, so the build never
  // goes live under an access policy guuey.json does not declare; a refused
  // write stops here (its lines are printed).
  if ((await convergeAccessFromConfig(auth.pat, config, appId, snapshot)).kind === 'refused') {
    cleanup(tarballPath);
    process.exit(1);
  }

  console.log('  Building & deploying...');
  const runtimePinBefore = await captureRuntimePin(auth.pat, config, appId);
  const deployRes = await apiRequest(auth.pat, config, 'POST', `/apps/${appId}/deploy/trigger`, {
    deploymentId: buildId,
    buildNumber,
    ...(size !== undefined ? { size } : {}),
    buildSize,
    sourceHash,
    sourceTarballKey: `${appId}/${uploadId}.tar.gz`,
    agentMode: 'code',
    ...ejectIntentField(opts.allowNocodeToCode),
    snapshotConfig,
    ...(label ? { versionLabel: label } : {}),
    ...(maxPods !== undefined ? { maxPods } : {}),
    ...(runtimeAutoUpdate !== undefined ? { runtimeAutoUpdate } : {}),
  });

  if (deployRes.status !== 202) {
    const data = (await deployRes.json().catch(() => ({}))) as { retryAfterSeconds?: number };
    if (deployRes.status === 429) {
      const secs = Number(data.retryAfterSeconds ?? deployRes.headers.get('Retry-After') ?? 0);
      const when = secs > 0 ? ` Retry in ~${Math.ceil(secs / 60)} minute(s).` : '';
      out.error(`${parseApiError(data, 'Build quota exceeded.')}${when}`);
    } else {
      out.error(parseApiError(data, `Deploy trigger failed: HTTP ${deployRes.status}`));
    }
    cleanup(tarballPath);
    process.exit(1);
  }

  const triggerBody: unknown = await deployRes.clone().json().catch(() => ({}));
  printTriggerWarnings(triggerBody);
  const servedSize = readTriggerSize(triggerBody);

  const streamAbort = new AbortController();
  void attachBuildLogStream(auth.pat, config, appId, buildNumber, streamAbort.signal).catch(
    (e) => {
      if (process.env.GGUI_DEBUG) console.error(`  [stream] ${String(e)}`);
    },
  );

  const { status, url, pageUrl: polledPageUrl, packageDigest, timedOut } = await pollDeployStatus({
    auth,
    config,
    appId,
    buildNumber,
    timeoutMs: DEPLOY_WAIT_MS,
    tarballPath,
  });
  streamAbort.abort();
  cleanup(tarballPath);

  if (timedOut) {
    console.log('');
    console.log(stillDeployingMessage(DEPLOY_WAIT_MS));
    return;
  }

  if (status === 'superseded') {
    console.log('');
    out.error('Deployment superseded by a newer deploy. Run "guuey deploy" again if needed.');
    process.exit(1);
  }
  if (status === 'failed') {
    console.log('');
    out.error('Deployment failed. Run "guuey deployments list" for details.');
    process.exit(1);
  }

  // ── Step 5: output ──
  console.log('');
  out.success(`Live at ${url}`);
  printPageLine(await awaitPageUrl({ auth, config, appId, buildNumber, pageUrl: polledPageUrl }));
  await maybePrintRuntimePinNotice(auth.pat, config, appId, runtimePinBefore);
  // guuey#1130 G59: `app.theme` in guuey.json reaches the app through the
  // same door as `apps update --chat-theme-file` — BEFORE the "Look:" hint,
  // which then reads the state this write produced. The legacy Dockerfile
  // path loads no guuey.json.
  await maybeApplyThemeFromConfig(auth.pat, config, appId, loaded);
  await maybePrintThemeHint(auth.pat, config, appId, 'guuey deploy');
  console.log('');
  console.log(`  Build:  #${buildNumber}${label ? ` (${label})` : ''}`);
  printPackageLines(packageDigest, root);
  console.log(`  Size:   runtime=${runtimeSizeLabel(size, servedSize)}, build=${buildSize}`);
  if (maxPods !== undefined) console.log(`  Pods:   max=${maxPods}`);
  printPodLifetime(maxPods);
  console.log('');
  const portal = portalLine(config.host, appId);
  if (portal) console.log(`  Portal: ${portal}`);
  if (Object.keys(mcpRuntimeUrls).length > 0) {
    console.log('');
    console.log('  Hosted MCP servers:');
    for (const [name, runtimeUrl] of Object.entries(mcpRuntimeUrls)) {
      console.log(`    ${name}: ${runtimeUrl ?? '(runtime URL not yet available)'}`);
    }
  }
  console.log('');
}

/**
 * Poll `GET /apps/:id/deployments/:n/status` to a terminal status. Shared by
 * both deploy paths (code-orchestrated, legacy-Dockerfile) and `guuey agent apply`.
 *
 * The route + response shape MUST match the real handler
 * (`backend/amplify/functions/cliApi/handler.ts` route table +
 * `handlers/deploy.ts#handleGetDeploymentStatus`'s projection):
 * `/apps/:id/deployments/:n/status` (NOT `/deploy/status/:n` — that route
 * doesn't exist), returning `endpointUrl`/`errorMessage` (NOT `url`/`error`).
 *
 * `tarballPath` is optional — code-mode callers pass it so a timeout/error
 * cleans up the tarball; `agent apply` has no tarball to clean up.
 *
 * `deps.api` defaults to the real `apiRequest` and exists purely for test
 * injection (mirrors `deployMcpFromSource`'s `deps.api` seam in `commands/mcp.ts`).
 */

/**
 * The pinned-redeploy notice (runtime-update-channel §10.1):
 * "redeploy refreshes the pin" stays one rule — AND the
 * builder is told when their pinned app's runtime moved because of it.
 * Best-effort on both legs (a notice must never fail a deploy): capture
 * the pre-deploy state before the trigger, compare after live.
 */
async function captureRuntimePin(
  pat: string,
  config: { apiUrl?: string },
  appId: string,
): Promise<{ pinned: boolean; digest: string | null } | undefined> {
  try {
    const res = await apiRequest(pat, config, 'GET', `/apps/${appId}/config`);
    if (!res.ok) return undefined;
    const wire = (await res.json()) as { runtimeAutoUpdate?: boolean; runtimeImageDigest?: string | null };
    return { pinned: wire.runtimeAutoUpdate === false, digest: wire.runtimeImageDigest ?? null };
  } catch {
    return undefined;
  }
}

async function maybePrintRuntimePinNotice(
  pat: string,
  config: { apiUrl?: string },
  appId: string,
  before: { pinned: boolean; digest: string | null } | undefined,
): Promise<void> {
  if (!before?.pinned || !before.digest) return;
  const after = await captureRuntimePin(pat, config, appId);
  if (!after?.digest || after.digest === before.digest) return;
  console.log('');
  console.log(
    `  Note: this app pins its runtime, and this deploy refreshed the pin — ` +
      `runtime updated from ${before.digest.slice(0, 19)}… to ${after.digest.slice(0, 19)}….`,
  );
}

export async function pollDeployStatus(
  opts: {
    auth: { pat: string };
    config: { apiUrl?: string };
    appId: string;
    buildNumber: number;
    timeoutMs: number;
    tarballPath?: string;
  },
  deps?: { api?: typeof apiRequest; sleep?: (ms: number) => Promise<void>; now?: () => number },
): Promise<DeployPollResult> {
  const api = deps?.api ?? apiRequest;
  const sleep = deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps?.now ?? Date.now;
  const { auth, config, appId, buildNumber, timeoutMs, tarballPath } = opts;
  let status = 'queued';
  let url = '';
  let pageUrl: string | null = null;
  let packageDigest: string | null = null;
  let lastMessage = '';
  const startTime = now();

  while (status !== 'live' && status !== 'failed' && status !== 'superseded') {
    if (now() - startTime > timeoutMs) {
      // Not a failure (guuey#759): the platform keeps deploying after the
      // client stops watching, so the caller says so and exits 0 — only a
      // `failed` / `superseded` row is a failure exit. The caller owns the
      // tarball cleanup on every return path.
      return { status, url, pageUrl, packageDigest, timedOut: true };
    }

    await sleep(3000);

    const statusRes = await api(
      auth.pat,
      config,
      'GET',
      `/apps/${appId}/deployments/${buildNumber}/status`,
    );
    if (!statusRes.ok) {
      if (process.env.GGUI_DEBUG) {
        const errBody = await statusRes.text().catch(() => '');
        console.error(`  [poll] HTTP ${statusRes.status}: ${errBody.slice(0, 100)}`);
      }
      continue;
    }

    const data = (await statusRes.json()) as DeploymentStatusPoll;

    // Progress is DIAGNOSTICS, not data — stderr, always (guuey#280 CI
    // find, 2026-08-21): under `--json` these lines used to hit stdout and
    // corrupt the one-JSON-document contract (`agent apply --wait --json >
    // file` carried 'Queued...' beside the payload, killing the helper
    // CI's jq step). stderr keeps interactive UX identical and json-mode
    // stdout machine-clean, with no mode flag to thread.
    if (data.status === 'queued' && lastMessage !== 'Queued...') {
      console.error('  Queued...');
      lastMessage = 'Queued...';
    } else if (data.message && data.message !== lastMessage) {
      console.error(`  ${data.message}`);
      lastMessage = data.message;
    }

    status = data.status;
    if (data.endpointUrl) url = data.endpointUrl;
    if (data.pageUrl) pageUrl = data.pageUrl;
    // guuey#3504 N3: narrowed, never trusted raw; an older server sends no field.
    const digest = readPackageDigest(data.packageDigest);
    if (digest !== null) packageDigest = digest;
    if (data.errorMessage) {
      out.error(data.errorMessage);
      if (tarballPath) cleanup(tarballPath);
      process.exit(1);
    }
  }

  return { status, url, pageUrl, packageDigest, timedOut: false };
}

/**
 * What {@link pollDeployStatus} hands back: the last status seen (a terminal
 * one, or whatever the row said when {@link DEPLOY_WAIT_MS} ran out — then
 * `timedOut` is true and the caller reports "still deploying", never a
 * failure; guuey#759).
 */
export interface DeployPollResult {
  status: string;
  url: string;
  pageUrl: string | null;
  /**
   * guuey#3504 N3: the bare digest of the ONE package a code-mode build was
   * published as, the last non-null value the poll read through
   * {@link readPackageDigest}; null on a no-code build, a build that has not
   * written one, and an older server.
   */
  packageDigest: string | null;
  timedOut: boolean;
}

/**
 * The status projection's fields this loop reads — a strict subset of the
 * server's `DeploymentStatusWire` (`backend/libs/cli-wire/deploy.ts`).
 * `pageUrl` (guuey#249) is the APP's standalone page, server-composed from
 * its slug; the CLI prints it verbatim and never derives the slug host.
 */
interface DeploymentStatusPoll {
  status: string;
  message?: string;
  endpointUrl?: string | null;
  errorMessage?: string | null;
  pageUrl?: string | null;
  /** guuey#3504 N3: read through {@link readPackageDigest} only. */
  packageDigest?: string | null;
}

/** How long {@link awaitPageUrl} re-reads after Live before giving up. */
export const PAGE_URL_WAIT_MS = 12_000;
const PAGE_URL_TICK_MS = 2_000;

/**
 * The app's page URL after a Live — read back from the status projection,
 * never computed here (guuey#249).
 *
 * The platform claims an app's DEFAULT slug server-side, on the
 * `AgentDeployment` row's first `→ live` edge (the deployStream Lambda), so
 * on a FIRST deploy the poll that sees `live` can land a second or two
 * before the slug does. This re-reads the same status route until `pageUrl`
 * is non-null or {@link PAGE_URL_WAIT_MS} passes; a redeploy of a slugged
 * app returns immediately (the poll already carried it). `null` after the
 * wait means "no page to print" — the deploy is still a success, and the
 * builder can `guuey slug claim` (or `guuey apps get` a moment later).
 */
export async function awaitPageUrl(
  opts: {
    auth: { pat: string };
    config: { apiUrl?: string };
    appId: string;
    buildNumber: number;
    /** What the poll loop already saw — returned as-is when non-null. */
    pageUrl: string | null;
    waitMs?: number;
  },
  deps?: { api?: typeof apiRequest; sleep?: (ms: number) => Promise<void> },
): Promise<string | null> {
  if (opts.pageUrl) return opts.pageUrl;
  const api = deps?.api ?? apiRequest;
  const sleep = deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (opts.waitMs ?? PAGE_URL_WAIT_MS);
  while (Date.now() < deadline) {
    await sleep(PAGE_URL_TICK_MS);
    const res = await api(
      opts.auth.pat,
      opts.config,
      'GET',
      `/apps/${opts.appId}/deployments/${opts.buildNumber}/status`,
    );
    if (!res.ok) continue;
    const data = (await res.json()) as DeploymentStatusPoll;
    if (data.pageUrl) return data.pageUrl;
  }
  return null;
}

/**
 * The one "Your agent's page" line every deploy surface prints after Live
 * (guuey#249). Prints nothing when there is no page to print — never a
 * guessed URL.
 */
export function printPageLine(pageUrl: string | null): void {
  if (pageUrl) console.log(`  Your agent's page: ${pageUrl}`);
}

// ─── Legacy code mode: user-committed Dockerfile, no guuey.json ─────────
//
// Preserved unchanged from the pre-orchestrator implementation for the
// (untested, unused-in-repo) case of a root Dockerfile with no guuey.json
// at all — so there is no guuey.json to load, no MCP/ggui legs to run, and
// no framework worker to build. `agentMode: 'code'` is now sent explicitly
// (previously implicit via the backend's own default) for parity with
// `deployCode`; `snapshotConfig` is omitted since there is nothing to
// snapshot, so the server re-serves a stored build's guuey.json (the live
// build's, else the newest one's) and the 202 names it (guuey#2349).

async function deployLegacyDockerfile(opts: {
  auth: AuthTokens;
  config: ResolvedConfig;
  appId: string;
  /** The size the builder named (`--size`, else `agent.deploy.size`); `undefined` lets the server decide. */
  size: string | undefined;
  buildSize: string;
  maxPods: number | undefined;
  runtimeAutoUpdate?: boolean | undefined;
  label: string | undefined;
  allowNocodeToCode: boolean;
}): Promise<void> {
  const { auth, config, appId, size, buildSize, maxPods, runtimeAutoUpdate, label } = opts;
  await refuseNocodeLive(auth, config, appId, opts.allowNocodeToCode);

  console.log('');
  console.log('  Deploying agent to guuey cloud...');
  console.log('');

  const buildId = randomUUID().slice(0, 12);
  const { tarballPath, tarballSize, sourceHash } = packSource({
    buildId,
    cwd: process.cwd(),
  });

  const uploadRes = await apiRequest(auth.pat, config, 'POST', `/apps/${appId}/deploy/upload`, {
    buildId,
    ...(size !== undefined ? { size } : {}),
    contentLength: tarballSize,
    sourceHash,
  });

  if (!uploadRes.ok) {
    const data: unknown = await uploadRes.json().catch(() => ({}));
    out.error(parseApiError(data, `Upload failed: HTTP ${uploadRes.status}`));
    cleanup(tarballPath);
    process.exit(1);
  }

  const { uploadUrl, uploadId, buildNumber } = (await uploadRes.json()) as {
    uploadUrl: string;
    uploadId: string;
    buildNumber: number;
  };

  const fileBuffer = readFileSync(tarballPath);
  const uploadToS3 = await fetch(uploadUrl, {
    method: 'PUT',
    body: fileBuffer,
    headers: {
      'Content-Type': 'application/gzip',
      'Content-Length': String(tarballSize),
    },
  });

  if (!uploadToS3.ok) {
    out.error(`S3 upload failed: HTTP ${uploadToS3.status}`);
    cleanup(tarballPath);
    process.exit(1);
  }

  console.log('  Building & deploying...');
  const runtimePinBefore = await captureRuntimePin(auth.pat, config, appId);
  const deployRes = await apiRequest(auth.pat, config, 'POST', `/apps/${appId}/deploy/trigger`, {
    deploymentId: buildId,
    buildNumber,
    ...(size !== undefined ? { size } : {}),
    buildSize,
    sourceHash,
    sourceTarballKey: `${appId}/${uploadId}.tar.gz`,
    agentMode: 'code',
    ...ejectIntentField(opts.allowNocodeToCode),
    ...(label ? { versionLabel: label } : {}),
    ...(maxPods !== undefined ? { maxPods } : {}),
    ...(runtimeAutoUpdate !== undefined ? { runtimeAutoUpdate } : {}),
  });

  if (deployRes.status !== 202) {
    const data = (await deployRes.json().catch(() => ({}))) as { retryAfterSeconds?: number };
    if (deployRes.status === 429) {
      const secs = Number(data.retryAfterSeconds ?? deployRes.headers.get('Retry-After') ?? 0);
      const when = secs > 0 ? ` Retry in ~${Math.ceil(secs / 60)} minute(s).` : '';
      out.error(`${parseApiError(data, 'Build quota exceeded.')}${when}`);
    } else {
      out.error(parseApiError(data, `Deploy trigger failed: HTTP ${deployRes.status}`));
    }
    cleanup(tarballPath);
    process.exit(1);
  }

  // guuey#2349: no snapshot was sent, so the server re-served a stored
  // build's guuey.json; say which (an older server does not, and nothing prints).
  const triggerBody: unknown = await deployRes.json().catch(() => ({}));
  printRedeploySource(triggerBody);
  printTriggerWarnings(triggerBody);
  const servedSize = readTriggerSize(triggerBody);

  const streamAbort = new AbortController();
  void attachBuildLogStream(auth.pat, config, appId, buildNumber, streamAbort.signal).catch(
    (e) => {
      if (process.env.GGUI_DEBUG) console.error(`  [stream] ${String(e)}`);
    },
  );

  const { status, url, pageUrl: polledPageUrl, packageDigest, timedOut } = await pollDeployStatus({
    auth,
    config,
    appId,
    buildNumber,
    timeoutMs: DEPLOY_WAIT_MS,
    tarballPath,
  });
  streamAbort.abort();
  cleanup(tarballPath);

  if (timedOut) {
    console.log('');
    console.log(stillDeployingMessage(DEPLOY_WAIT_MS));
    return;
  }

  if (status === 'superseded') {
    console.log('');
    out.error('Deployment superseded by a newer deploy. Run "guuey deploy" again if needed.');
    process.exit(1);
  }

  if (status === 'failed') {
    console.log('');
    out.error('Deployment failed. Run "guuey deployments list" for details.');
    process.exit(1);
  }

  console.log('');
  out.success(`Live at ${url}`);
  printPageLine(await awaitPageUrl({ auth, config, appId, buildNumber, pageUrl: polledPageUrl }));
  await maybePrintRuntimePinNotice(auth.pat, config, appId, runtimePinBefore);
  await maybePrintThemeHint(auth.pat, config, appId, 'guuey deploy');
  console.log('');
  console.log(`  Build:  #${buildNumber}${label ? ` (${label})` : ''}`);
  printPackageLines(packageDigest, process.cwd());
  console.log(`  Size:   runtime=${runtimeSizeLabel(size, servedSize)}, build=${buildSize}`);
  if (maxPods !== undefined) console.log(`  Pods:   max=${maxPods}`);
  printPodLifetime(maxPods);
  console.log('');
}

/**
 * Mint a stream-token and pipe the controller's chunked Kaniko output to
 * stdout. Retries the token mint a few times because the build Job is
 * created asynchronously by the controller — the first calls after trigger
 * will 404 with "No active build Job" until the reconciler picks up the
 * queued record and creates the Kaniko Job.
 *
 * Silent on failure: the status poll loop remains the user-visible source
 * of truth. Streaming is a DX enhancement, not the contract.
 */
async function attachBuildLogStream(
  pat: string,
  config: { apiUrl?: string },
  appId: string,
  buildNumber: number,
  signal: AbortSignal,
): Promise<void> {
  // Retry the token mint for ~30s — ample time for the controller to claim
  // + create Job. After that, assume a no-code deploy / rollback where no
  // Kaniko Job exists at all; drop out silently.
  let streamUrl: string | null = null;
  const tokenDeadline = Date.now() + 30_000;
  while (!streamUrl && Date.now() < tokenDeadline && !signal.aborted) {
    const res = await apiRequest(
      pat,
      config,
      'POST',
      `/apps/${appId}/deploy/build-logs/${buildNumber}/stream-token`,
    );
    if (res.ok) {
      const body = (await res.json()) as { streamUrl?: string };
      if (body.streamUrl) streamUrl = body.streamUrl;
    }
    if (!streamUrl) await new Promise((r) => setTimeout(r, 2000));
  }
  if (!streamUrl) return;
  if (signal.aborted) return;

  const streamRes = await fetch(streamUrl, { signal });
  if (!streamRes.ok || !streamRes.body) return;

  console.log('');
  console.log('  ── build logs ──');

  // `Response.body` is a web ReadableStream of Uint8Array. Decode + tee to
  // stdout line-by-line so colors/ANSI from Kaniko/pnpm render correctly
  // and partial lines at the chunk boundary don't print as two.
  const reader = streamRes.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.length > 0) console.log(`  │ ${line}`);
      }
    }
    if (buffer.length > 0) console.log(`  │ ${buffer}`);
  } catch {
    // Client-side abort (poll loop ended) or network hiccup — stay silent.
  } finally {
    console.log('  ── end build logs ──');
    console.log('');
  }
}

/**
 * Fill in guuey.json's deploy-time `${env.NAME}` placeholders, or exit 1
 * naming every unset / refused variable (names only, never values).
 */
function resolveEnvOrExit(doc: GuueyJsonV1, env: EnvSource): { doc: GuueyJsonV1; substituted: string[] } {
  try {
    return resolveEnvPlaceholders(doc, env);
  } catch (err) {
    out.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

/** Refuse a `credential: "caller"` entry whose url is not https:// (both deploy paths). */
function exitOnCallerCredentialHttp(agent: GuueyJsonV1['agent']): void {
  const violations = validateCallerCredentialHttps(agent);
  if (violations.length > 0) {
    out.error(violations.map((v) => `  - ${v}`).join('\n'));
    process.exit(1);
  }
}

/** Refuse a `federate: true` entry whose minted resource the mint refuses: not an https:// url ending in "/", or not the server it dials (both deploy paths). */
function exitOnFederateResourceUrl(agent: GuueyJsonV1['agent']): void {
  const violations = validateFederateResourceUrl(agent);
  if (violations.length > 0) {
    out.error(violations.map((v) => `  - ${v}`).join('\n'));
    process.exit(1);
  }
}

/**
 * Refuse a framework no guuey runtime serves (guuey#3497: "vanilla"), both deploy paths. Loading the file never refuses it (an
 * app stored with it still loads, lists and undeploys); cliApi refuses the same document server side for an older CLI.
 */
function exitOnFrameworkUnserved(agent: GuueyJsonV1['agent']): void {
  const violations = validateFrameworkServed(agent);
  if (violations.length > 0) {
    out.error(violations.map((v) => `  - ${v}`).join('\n'));
    process.exit(1);
  }
}

/** Refuse an agent.env name the platform runtime owns (both deploy paths); names only, never values. */
function exitOnReservedEnvName(agent: GuueyJsonV1['agent']): void {
  const violations = validateAgentEnvNotReserved(agent);
  if (violations.length > 0) {
    out.error(violations.map((v) => `  - ${v}`).join('\n'));
    process.exit(1);
  }
}

function printSubstituted(names: readonly string[]): void {
  if (names.length > 0) console.log(substitutedLine(names));
}
