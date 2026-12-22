#!/usr/bin/env node
/**
 * guuey CLI -- command-line interface for the guuey platform.
 *
 * Provides authentication, app management, and project configuration
 * from the terminal.
 *
 * Legacy binary name `ggui` is still available as a deprecated compat shim.
 *
 * @example
 * ```bash
 * guuey login
 * guuey apps create --name "My Agent App"
 * guuey deploy
 * guuey config init
 * ```
 */

import { configSet, configShow, configUnset, configInit } from './commands/config';
import {
  appsList,
  appsGet,
  appsCreate,
  appsUpdate,
  appsDelete,
  appsRecover,
  appsAccess,
  appsCheck,
  appsPublish,
  appsUnpublish,
  appsByoUserErase,
  appsByoUserExport,
} from './commands/apps';
import { status } from './commands/status';
import { login } from './commands/login';
import { logout } from './commands/logout';
import { whoami } from './commands/whoami';
import { open } from './commands/open';
import { create } from './commands/create';
import { deleteApp } from './commands/delete';
import { dev } from './commands/dev';
import { test as testCmd } from './commands/test';
import { logs } from './commands/logs';
import { deploy } from './commands/deploy';
import { eject } from './commands/eject';
import {
  mcpDeploy,
  mcpList,
  mcpStatus,
  mcpLogs,
  mcpDelete,
  mcpSecretsSet,
  mcpSecretsList,
  mcpSecretsUnset,
  mcpStateList,
  mcpStateExport,
  mcpStateWipe,
} from './commands/mcp';
import { mcpConnect, mcpConnectionsList, mcpConnectionsRevoke } from './commands/mcp-connections';
import { mcpNew } from './commands/mcp-new';
import {
  widgetKeysCreate,
  widgetKeysRotate,
  widgetKeysRevoke,
} from './commands/widget';
import { workerVerify } from './commands/worker';
import { pull } from './commands/pull';
import { undeploy } from './commands/undeploy';
import { stop, start, restart } from './commands/agent-lifecycle';
import { envSet, envList, envUnset } from './commands/env';
import { byokSet, byokStatus, byokRemove } from './commands/byok';
import { deploymentsList, deploymentsLogs } from './commands/deployments';
import { agentConfig } from './commands/agent';
import { agentApply, agentRollback, agentStatus } from './commands/agent-apply';
import { usageExport } from './commands/usage';
import { domainsAdd, domainsList, domainsVerify, domainsRemove } from './commands/domains';
import { tokensCreate, tokensList, tokensRevoke } from './commands/tokens';
import {
  appsSubscribe,
  billing,
  billingAutoRecharge,
  billingInvoice,
  billingMovements,
  billingTopUp,
} from './commands/billing';
import { slugClaim, slugRelease } from './commands/slug';
import { ApiError } from './client';
import { printWelcome, printQuickGuide } from './logo';
import { checkForUpdate, isMachineOutput, printUpdateNotice } from './update-check';
import { existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { getConfigDir } from './paths';
import { parseArgs } from './parse-args';

declare const __CLI_VERSION__: string;

// tsup injects __CLI_VERSION__ into dist builds; a source run (tsx via the
// repo's ./guuey wrapper) has no build step, so report our own package.json
// version instead of a placeholder the update check would flag as stale.
const IS_SOURCE_RUN = typeof __CLI_VERSION__ === 'undefined';

function readOwnPackageVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf-8')) as {
    version: string;
  };
  return pkg.version;
}

const VERSION = IS_SOURCE_RUN ? readOwnPackageVersion() : __CLI_VERSION__;

// Start update check in background (non-blocking). Source runs skip it:
// the workspace tree is not an npm install, so "curl install.sh" is the
// wrong advice and the npm latest comparison is meaningless there.
const updateCheckPromise: Promise<string | null> = IS_SOURCE_RUN
  ? Promise.resolve(null)
  : checkForUpdate(VERSION).catch(() => null);

// ─── Help text ───────────────────────────────────────────────────────

/** Print the full CLI help text to stdout. */
function printHelp(): void {
  console.log(`guuey CLI v${VERSION}

Usage: guuey <command> [options]

Agent Development:
  create <target>                Create a new guuey agent project (target is
                                 the positional output directory)
    --framework <f>              Framework: claude-agent-sdk | openai-agents-sdk
    --template <t>               App template: base | agentic-app (default:
                                 base). agentic-app adds the split-sidebar
                                 product shell with a fullscreen agent canvas.
    --for <who>                  Who the agent is for: personal (just for
                                 you) | customers. Written to guuey.json as
                                 app.builtFor. Without it, guuey deploy asks
                                 before it creates the app.
  delete [appId]                 Delete a guuey app from the platform
    --force                      Skip confirmation prompt
  dev --serve                    Run a pod-parity local SSE server against
                                 your built worker (POST /agent/invoke)
    --port <port>                Port (default: 6790)
                                 Without --serve, prints the Expo-style
                                 bridge/QR "coming soon" note (slice 2+).
  test <message>                 Send a test message and print agent response
                                 (as an anonymous visitor; prints the thread id)
    --bearer-stdin               Speak as a signed-in user of the app instead:
                                 reads one token from stdin, e.g.
                                 < token-file (chmod 600): for an app on your
                                 own sign-in (byo), the ID token your identity
                                 provider issues. Not available yet for apps
                                 whose users sign in with a guuey account.
                                 Never pass a token as an argument: refused
    --thread <id>                Continue a conversation this CLI started here
                                 (the thread id the first turn printed), or,
                                 with --bearer-stdin, one of that user's threads
    --app-id <id>                Test this app instead of the guuey.json
                                 binding (the binding is left untouched)
    --session <id>               Reuse existing session
  deploy                         Deploy a code-mode agent to guuey hosting (MCP +
                                 ggui + agent legs in one command). A declarative
                                 project is refused with its "guuey agent apply"
                                 line; an app whose live build is declarative is
                                 refused with "guuey eject"
    --app-id <id>                Deploy to this app instead of the guuey.json
                                 binding (the binding is left untouched)
    --code                       Build+deploy guuey.worker.js even when a root
                                 Dockerfile is present
    --no-install                 Stop instead of installing when node_modules is missing (code mode; the default installs)
    --size <s>                   Pod size: xs | sm | md | lg | xl (default: agent.deploy.size,
                                 else the app keeps its size; a first deploy gets xs)
    --build-size <s>             Build Job size: sm | md | lg | xl (default: md, code-mode only)
    --max-pods <n>               How many pods the app may run (plan ceiling
                                 applies; omit to leave the current setting untouched).
                                 With no scaling mode chosen this is a fixed count —
                                 the auto-scaler is off; under "guuey agent config
                                 --scaling auto" it is the most pods the app may
                                 run, and it may stay at one (code-mode apps stay
                                 at one pod for now)
    --runtime-auto-update on|off Runtime image update channel: "on" (the default)
                                 keeps the agent on the platform's current runtime
                                 image; "off" pins it at each deploy's image
    --label <tag>                Version label (e.g., v1.0, release-candidate)
    --env-file <path>            NAME=value file for guuey.json's \${env.NAME}
                                 placeholders (MCP url, app.access issuer and
                                 audience), added to the shell environment
  eject                          Switch a declarative app to code mode, for good:
                                 asks [y/N] on a terminal (guuey can no longer
                                 update the app's runtime; apply, the console and
                                 Studio can no longer publish to it), scaffolds a
                                 code project bound to the app, pulls its live
                                 definition into it, and deploys it as code
    --app-id <id>                The app to eject (required)
    --dir <path>                 Project directory (default: the app's name)
    --framework <id>             Worker framework: claude-agent-sdk |
                                 openai-agents-sdk | google-adk (default: the
                                 live definition's)
    --yes                        Confirm without the prompt (required when not
                                 running in an interactive terminal)
  pull                           Refresh guuey.json from hosted state
    --app-id <id>                Override the resolved appId
  undeploy                       Tear down deployed agent (keeps app)
    --app-id <id>                Target a specific app
    --force                      Skip the [y/N] confirmation (required when not
                                 running in an interactive terminal; a declined
                                 or refused confirmation exits non-zero)
  env set KEY=VALUE              Set environment variables
  env list                       List environment variables
  env unset KEY                  Remove environment variables
  deployments [list]             List deployment builds
  agent config                   Show the app's hosting config (pods, runtime image updates)
    --max-pods <n>               Set how many pods the app runs — applies to the
                                 LIVE app, no redeploy (converges within ~5 minutes).
                                 With no scaling mode chosen this sets Scaling to
                                 fixed — the auto-scaler is off; add --scaling auto
                                 to make <n> the most pods the app may run instead
    --scaling auto|fixed         auto: runs between one pod and the pod limit, and
                                 may stay at one pod; code-mode apps stay at one
                                 pod for now (the default for an app that never
                                 hand-set a count); fixed: always runs exactly the
                                 pod limit — the auto-scaler is off
    --runtime-auto-update on|off Automatic runtime image updates (default on) or
                                 pinned to the image captured at the last deploy
    --worker-reservation-mib <n> Per-turn worker memory reservation in MiB — the
                                 memory each concurrent conversation is given
                                 (default 256; the plan's ceiling is on the readout)
    --clear-worker-reservation   Back to the platform default reservation
    --json                       Emit the config as JSON

Agents as code (GitOps — CI-safe with a service token, or a workspace
API key for workspace-owned apps, via GUUEY_API_KEY):
  agent apply                    Converge the hosted agent to this checkout's
                                 guuey.json (+ its prompt file) and its
                                 app.access policy in ONE idempotent call:
                                 unchanged bytes never roll the pod
    --dry-run                    Plan only: print the diff + content hashes,
                                 exit 2 when there is drift, write nothing
    --wait                       After applying, poll the build until live
    --provenance <p>             auto (default: GITHUB_REPOSITORY/GITHUB_SHA,
                                 else git origin + HEAD) | none |
                                 <org/repo>@<sha>[:<path>] — recorded on the
                                 build for "guuey agent status"
    --json                       Emit the reconcile response as JSON
    --env-file <path>            NAME=value file for guuey.json's \${env.NAME}
                                 placeholders (also for status --check)
  agent status                   What is live: build, provenance (repo@sha),
                                 persisted-snapshot hash, and the app's
                                 access config as stored
    --check                      Also compare THIS checkout byte-exact against
                                 the live build (exit 2 on drift)
    --json                       Emit the status (and check) as JSON
  agent rollback --to <n>        Re-serve build #n's exact bytes as a new build
                                 (no checkout needed; refuses rather than
                                 approximate if the stored snapshot no longer
                                 round-trips byte-exact)
    --wait                       Poll the new build until live
    --json                       Emit the rollback response as JSON
    --app-id <id>                Target a specific app (all three subcommands)
  usage export                   One month of the app's usage, as billed from:
                                 LLM cost (provider list price, per model),
                                 tokens, renders, sessions per surface, pod
                                 and storage time — per app, never per end-user
    --month <YYYY-MM>            The month (default: the current UTC month)
    --format csv|json            Output format (default: csv)
    --out <file>                 Write to a file instead of stdout
    --app-id <id>                Target a specific app (overrides the binding)
  logs                           Fetch runtime logs for your deployed agent
    --since <duration>           Time window (default: 1h). Examples: 30s, 15m, 2h, 1d
    --tail <n>                   Only the last <n> lines
    --follow                     Live tail (Ctrl+C to stop)

Hosted MCP Servers:
  mcp deploy                     Deploy a hosted MCP server (code-mode, workspace-owned)
    --name <name>                Server name (workspace-unique; default: package.json name)
    --workspace <id>             Owning workspace (or $GUUEY_WORKSPACE)
    --size <s>                   Pod size: xs | sm | md | lg | xl (default: xs)
    --label <tag>                Version label
  mcp list                       List the workspace's hosted MCP server registry
    --workspace <id>             Owning workspace (or $GUUEY_WORKSPACE)
    --json                       Emit the raw servers array as JSON
  mcp status [<server>]          Show a server's registry row, deploy history, and grant count
    --server <id>                Target server (or positional / $GUUEY_MCP_SERVER)
    --workspace <id>             Owning workspace (or $GUUEY_WORKSPACE)
    --json                       Emit the full status response as JSON
  mcp logs [<server>]            Show captured build output for a build
                                 (default: latest; only failed builds capture
                                 output — streaming is a future slice)
    --build <n>                  Select a specific build number
    --server <id>                Target server (or positional / $GUUEY_MCP_SERVER)
    --workspace <id>             Owning workspace (or $GUUEY_WORKSPACE)
    --json                       Emit the selected deployment row as JSON
  mcp delete [<server>]          Fail-closed deprovision; polls until deleted
                                 Prompts "delete <serverId>? [y/N]" on a TTY
                                 unless --yes; refuses outright on a
                                 non-interactive session without --yes.
    --force                      Delete even if apps are attached (revokes their access)
    --yes                        Skip the interactive confirmation prompt
    --server <id>                Target server (or positional / $GUUEY_MCP_SERVER)
    --workspace <id>             Owning workspace (or $GUUEY_WORKSPACE)
  mcp secrets set NAME=VALUE     Set a hosted-MCP secret (KMS-encrypted)
    --server <id>                Target hosted MCP server (or $GUUEY_MCP_SERVER)
  mcp secrets list               List secret names (values never shown)
  mcp secrets unset NAME         Remove a hosted-MCP secret
  mcp state list                 List per-user stored-state usage for an MCP server
    --server <id>                Target hosted MCP server (or --colocated)
    --colocated <appId>/<name>   Target a colocated MCP server instead of --server
    --workspace <id>             Owning workspace (or $GUUEY_WORKSPACE; --server only)
    --json                       Emit the raw scopes array as JSON
  mcp state export --user <id>   Export one user's stored KV entries as pretty JSON
    --server <id>                Target hosted MCP server (or --colocated)
    --colocated <appId>/<name>   Target a colocated MCP server instead of --server
    -o <file>                    Write the export to a file instead of stdout
  mcp state wipe --user <id>     Irreversibly delete one user's stored KV entries
                                 Prompts "Wipe stored state for '<userId>' on
                                 '<server>'? [y/N]" on a TTY unless --yes;
                                 refuses outright on a non-interactive session.
    --server <id>                Target hosted MCP server (or --colocated)
    --colocated <appId>/<name>   Target a colocated MCP server instead of --server
    --yes                        Skip the interactive confirmation prompt
  mcp connections                List MY connected third-party MCP accounts (the OAuth
                                 broker: one row per authorized server, with each app's
                                 grant — always / once / denied)
    --json                       Emit the raw connections array as JSON
  mcp connections revoke <id>    Revoke one connection: tokens deleted, every app grant
                                 dropped, the server's AS told (RFC 7009, best-effort)
  mcp connect <serverName>       Authorize a credential:'oauth' server for MY identity on
                                 a DEPLOYED app — prints the authorize URL and opens it
    --app <appId>                The app (default: the linked app in guuey.json)
    --mode always|once           Grant mode (default always; once needs --thread <id>)
    --return-to <url>            Where the browser lands afterwards (default: the app's
                                 console Tools tab; must be on the app's allowedDomains
                                 or a guuey first-party origin)
    --no-browser                 Print the URL only
    --json                       Emit { authorizeUrl, expiresAt } as JSON
  mcp new <name>                 Scaffold a hosted MCP from the shared mcp-base template
    --scope <scope>              Package scope override (default: project scope, or <name> standalone)
                                 Inside a guuey project: scaffolds mcps/<name>/ and wires it
                                 into guuey.json#agent.mcpServers (kind: hosted). Outside one:
                                 scaffolds a self-contained ./<name>/ package for "guuey mcp deploy".
                                 Asks no questions — pick the mcpServers kind yourself:
                                   hosted (this)  — you own the code, want guuey to build+run it
                                   colocated      — an HTTP child that rides the agent pod for free
                                   external       — you already host it somewhere reachable by URL
                                                    (add "credential": "oauth" for a 3rd-party server
                                                    whose users sign in with its own OAuth — guuey
                                                    brokers the dance + the token; deploy to test)

Worker Conformance:
  worker verify [<entry>]        Verify a worker is Guuey Worker Protocol v1 conformant
                                 (default entry: ./guuey.worker.js)

Authentication:
  login                         Log in via browser (opens auth page; a token
                                pasted at the prompt also works)
  login --no-browser            Print the auth URL only; paste the token back
                                (remote/SSH sessions)
  login --token <pat>           Log in with a Personal Access Token (headless)
  logout                        Clear stored credentials
  whoami                        Show current authenticated user
  billing                       Plan per app + the saved card on file + the
                                 credit balance (personal account) + the next
                                 invoice, per agent + recent invoices + the
                                 billing console URL
  billing invoice               The next invoice (total, issue date, per-agent
                                 split) + recent invoices, alone (--json = the wire)
  billing movements             Credit movements, newest first — paid (purchases,
                                 applied to invoices) beside bonus (earned, applied
                                 to usage) (--json = the wire)
  billing auto-recharge         Show, turn on (--on --amount <usd> --threshold <usd>
                                 --cap <usd> [--receipts on|off] [--yes]) or turn off
                                 (--off) automatic credit top-ups; --workspace <id>
                                 for a workspace wallet (admin); the consent text
                                 is shown and must be agreed before turning on
  billing topup                 Add credits that pre-pay your next invoices
    --app <appId>               App whose account is topped up (default:
                                 guuey.json)
    --amount <usd>              Whole-dollar amount from the offered list
                                 (the server names it); opens Checkout
    --no-browser                Print the Checkout URL only

Apps:
  apps create                   Create a new app (auto-login if needed)
    --name <name>               App name (required)
    --for <who>                 Who the agent is for: personal (just for
                                you) | customers. Without it, the app reads
                                customers.
    --workspace <id|slug>       Owning workspace (or $GUUEY_WORKSPACE); you
                                must be allowed to create apps there.
                                Without it, the app is yours (personal).
    --personal                  Create in your personal workspace, even
                                when $GUUEY_WORKSPACE is set
  apps list [--all]             List your apps (archived apps hidden unless --all)
  apps get [appId]              Show app details
    --theme-json                Print the STORED chat theme document as JSON
                                (courts included; round-trips into
                                'apps update --chat-theme-file')
  apps update [appId]           Update app configuration
    --name <name>               App name
    --description <text>        App description
    --domains <d1,d2>           Allowed domains (comma-separated; pass
                                 --domains with no value to clear). Each entry
                                 is a bare domain (example.com) or a full
                                 origin (https://app.example.com[:port]) —
                                 no paths and no wildcards.
    --auth-mode <mode>          End-user auth: anonymous | native_pool | byo
    --issuer-url <url>          BYO OIDC issuer (https://…), with --audience
    --audience <aud>            Expected aud claim, with --issuer-url
    --clear-auth-config         Remove the issuer/audience binding
    --oidc-client-id <id>       Let your OWN identity provider sign visitors
                                 into the agent's standalone page (with
                                 --issuer-url + --audience; must equal the
                                 audience — the page verifies the ID token
                                 your IdP issues to this client). Register
                                 the redirect URI 'guuey apps get' prints.
    --oidc-client-secret <s>    Optional client secret for IdPs that need a
                                 confidential client (sealed under KMS; pass
                                 an empty value to remove it). PKCE public
                                 client by default.
    --clear-oidc-client         Turn standalone-page sign-in off (drops the
                                 stored secret too).
    --widget-embed-identity <identified|anonymous|clear>
                                 Embed identity-mode policy (widget wave 2).
                                 Read only when --auth-mode is byo; 'clear'
                                 restores the default (identified).
    --home <durable|ephemeral|default>
                                 Where each end user's home lives: durable
                                 keeps it between sessions, ephemeral starts
                                 each session fresh. 'default' clears the
                                 setting (durable).
    --brand-icon-url <url>      Icon shown on the agent's page and in Discover
                                 (https://…). Pass 'clear' to unset.
    --brand-og-image-url <url>  Social-preview image for share links
                                 (https://…). Pass 'clear' to unset.
    --brand-icon-file <path>    Upload a local image as the icon instead of
                                 hosting it yourself (.png/.jpg/.jpeg/.webp —
                                 GIF and SVG are refused). Guuey serves it
                                 from the assets CDN and saves the URL
                                 immediately. Not with --brand-icon-url.
    --brand-og-image-file <path>  Same upload path, for the social-preview
                                 image. Not with --brand-og-image-url.
    --brand-accent <#rrggbb>    Accent colour for the send button and live dot.
    --chat-theme-file <path>    Set the app's chat theme from a GuueyChatTheme JSON file.
    --clear-chat-theme          Remove the app's chat theme (back to the guuey default).
                                 Must clear a 4.5:1 WCAG-AA contrast floor
                                 against the fixed #0e1014 foreground, or the
                                 server rejects it. Pass 'clear' to unset.
                                 Branding applies whether or not the app is
                                 published — an unlisted share link is branded
                                 too. Styling, webhooks and rate limits are
                                 managed in the console, not here.
    Standalone page (the agent's own page — slug host + custom domains):
    --page <on|off>             Turn the standalone page on or off. Off shows
                                 "no public page" there; embeds, the Portal
                                 listing and the agent keep working.
    --welcome-copy <text>       One-line welcome shown on the page before the
                                 first message (≤280 chars). Pass 'clear' to
                                 unset. The page's title is always the app name.
    --cta-label <text>          Call-to-action button label (≤40 chars), with
                                 --cta-url. Pass 'clear' to unset both.
    --cta-url <url>             https link the button opens, with --cta-label.
    --identity-endpoint-url <url>  https endpoint on your own site the page
                                 fetches (with credentials) to sign end-users
                                 in on your custom domain — the "C"
                                 identified-auth path. Pass 'clear' to unset.
    --noindex <on|off>          Ask search engines not to index the page.
  apps subscribe [appId]        Subscribe the app to a paid plan with your
                                 saved card (one-click). Without a usable
                                 card it prints + opens the browser checkout
                                 page instead.
    --plan <tier>               starter | pro | scale (required)
    --no-browser                Print the checkout URL without opening it
  apps delete [appId]           Delete an app
  apps recover [appId]          Cancel a pending deletion inside the 30-day
                                 window. Brings the widget signing key back
                                 with it (same app secret, so embeds need no
                                 changes); does NOT resume billing, so the app
                                 returns on free-tier limits until you
                                 resubscribe in the console.
  apps access [appId]           Set guest-chat access policy. Allowed for a
                                 personal app's creator, or an owner or admin of
                                 the workspace that owns the app (a user login,
                                 not a workspace key). "Not found" also means
                                 this account is not allowed to change it.
    --guests <on|off>           Allow unauthenticated guest chat
    --guest-limit <n|off>       Per-guest daily message cap ('off' clears it)
    --guest-app-daily-limit <n|off>
                                 The app's daily total of guest messages, across
                                 every guest (UTC day; 'off' clears it). Once
                                 reached, guests are refused until the next UTC
                                 day; signed-in users are not counted.
    --guest-thread-ttl-days <n|default>
                                 Days a guest's thread is kept after its last
                                 message (1-365). 'default' returns the app to
                                 the platform default (90 days). There is no
                                 off: guest threads always expire.
                                 At least one of the four flags is required.
  apps publish [appId]          List the app in the store. Allowed for a
                                 personal app's creator, or an owner or admin of
                                 the workspace that owns the app (a user login).
                                 "Not found" also means this account is not
                                 allowed to publish it.
    --name <name>               Listing name (defaults to the app's display name)
    --description <text>        Listing description
    --category <category>       Listing category
                                 The icon moved to: apps update --brand-icon-url
                                 — it brands the agent whether or not it is listed.
                                 Prints the share link, https://app.guuey.com/agent/<appId>
                                 (production portal origin; sandbox/dev envs serve the
                                 same route at a different origin).
  apps unpublish [appId]        Remove the app from the store. Allowed for a
                                 personal app's creator, or an owner or admin of
                                 the workspace that owns the app (a user login).
                                 Idempotent; the share link keeps working after unpublish.

App Admin (BYO-auth apps; owner or admin of the app's workspace, or a personal app's owner):
  apps byo-user erase [appId]   Erase one BYO end-user's app data (GDPR):
                                 deletes their threads and sessions for this
                                 app now, and queues the deletion of files and
                                 notes the agent saved about them.
                                 Idempotent: re-running is safe.
    --sub <sub>                  The end-user's raw issuer sub (required)
  apps byo-user erase [appId] --status
                                 Show where the file-deletion request stands:
                                 queued | done | none. It isn't a confirmation
                                 that the files are gone. stuck: true means
                                 email support@guuey.com.
    --sub <sub>                  The end-user's raw issuer sub (required)
  apps byo-user export [appId]  Export one BYO end-user's conversations in
                                 the app (data-access requests). Lists their
                                 threads; needs a user login or a personal
                                 access token (a workspace key is refused).
    --sub <sub>                  The end-user's raw issuer sub (required)
    --thread <threadId>          Print one thread's messages instead
    --all                        Follow every page and write JSON lines to
                                 stdout: each thread, then its messages

BYOK (Bring Your Own Key):
  byok set --provider <id>      Store a provider API key, read from stdin (never
                                 from the command line): pipe it,
                                 guuey byok set --provider anthropic --app-id <id> < key.txt,
                                 or paste it at the hidden prompt. Takes effect
                                 on the next deploy.
    --provider <id>             anthropic | openai | google | openrouter
                                 (required)
    --app-id <id>               The app's own key (default: the bound app)
    --workspace <id|slug>       The workspace's key, used by each of its apps
                                 that sets none of its own (workspace admin)
  byok status                   Per provider: the key the next deploy uses
                                 (app, workspace or managed), each stored key's
                                 last 4 and when it was set, and plain env vars
                                 named like a provider key
    --app-id <id> | --workspace <id|slug>
    --json                      Emit the server's answer as JSON
  byok list                     Same as byok status
  byok remove --provider <id>   Remove a provider key (any stored provider id)
    --app-id <id> | --workspace <id|slug>

Domains:
  domains add <domain>          Register a custom domain for the app and
                                 start DNS verification. A subdomain
                                 (chat.example.com): point one CNAME at the
                                 cnameTarget the command prints (the app's
                                 always-on <appId>.agents… hostname). A root
                                 (apex) domain (example.com), detected by
                                 its SOA record: the command prints THREE
                                 records instead — a _guuey-challenge TXT,
                                 an ALIAS/ANAME at the edge endpoint, and a
                                 _cf-challenge TXT. Your DNS provider must
                                 support ALIAS/ANAME/CNAME-flattening at the
                                 root; otherwise serve at www and forward the
                                 root at your registrar (recommended).
    --txt                        Force TXT (apex) verification when the zone
                                 is not live yet for the SOA probe
  domains list                  Default domain plus each custom domain's
                                 verification status (verified / pending /
                                 failed) and, once the edge picks it up,
                                 its TLS serving status
  domains verify <domain>       Run the DNS check now instead of waiting
                                 for the poll; prints the record(s) to
                                 create if it does not match yet. On a
                                 verified apex row, also reports whether
                                 the _cf-challenge TXT is in place
  domains remove <domain>       Remove a custom domain
    --app-id <id>               Target a specific app (all subcommands)
                                 Not 'apps update --domains' — that flag is
                                 the CORS/embed origin allowlist, unrelated
                                 to custom domains.

Service tokens (headless CI, guuey#217):
  tokens create --label <l>     Mint an app-scoped service token
                                 (guuey_svc_*) for CI reconcile/deploy
                                 reads. Secret printed ONCE — store it as
                                 a CI secret, pass via GUUEY_API_KEY. No
                                 expiry; revoke is the kill switch.
    --scope threads-agent       Mint the agent token instead (guuey_agt_*):
                                 set it as GUUEY_THREADS_AGENT_TOKEN in your
                                 agent server so it writes to the hosted
                                 thread store as the agent. Default: deploy
  tokens list                   Prefix, label, scope, and lifecycle per token
                                 (never the secret)
  tokens revoke <tokenId>       Revoke — auth stops within seconds
    --app-id <id>               Target a specific app (all subcommands)

Slug (free on every plan):
  slug claim <slug>             Claim the app's public short name, or change
                                 it. Buys BOTH surfaces at once: the portal
                                 path (/agent/<slug>) and the guuey-hosted
                                 <slug>.agents… subdomain, whose address the
                                 command prints. 3-50 characters, lowercase
                                 letters/digits/hyphens. The app's uuid
                                 address keeps working.
  slug release                  Give the slug back — its address stops
                                 resolving and the name becomes claimable
                                 by anyone
    --app-id <id>               Target a specific app (both subcommands)

Embeddable Widget (guuey-issued end-user identity):
  widget keys create [appId]    Enrol the app in guuey's per-app token issuer.
                                 Generates an RSA keypair (the private half is
                                 KMS-sealed and never leaves the platform) and
                                 prints an app secret ONCE — store it now, it
                                 cannot be shown again. Your backend signs
                                 end-user tokens with it via @guuey/widget-auth.
                                 Skip this entirely if you already run your own
                                 OIDC issuer — use 'apps update' instead.
    --audience <aud>            Also point the app at this issuer in one step
                                 (sets --auth-mode byo + the issuer binding).
                                 Refused if the app already trusts a DIFFERENT
                                 issuer, or is already on another auth mode,
                                 since either change re-keys every existing
                                 end-user. The key is still minted; finish with
                                 'guuey apps update' if you really mean it.
  widget keys rotate [appId]    Replace the signing keypair with no downtime —
                                 both public keys stay published for ~65 minutes,
                                 so tokens already issued keep verifying.
    --new-secret                Also mint a new app secret (printed once). The
                                 old secret stops working IMMEDIATELY, so your
                                 backend must ship the new one.
  widget keys revoke [appId]    Switch the app's widget identity off: revoke
                                 disables minting and unpublishes the JWKS
                                 immediately — every embedded widget for this
                                 app stops authenticating end-users. 'widget
                                 keys create' re-enrols with a fresh key —
                                 end-users keep their identity. Prompts on a
                                 TTY unless --yes; refuses outright in a
                                 non-interactive session.
    --yes                       Skip the interactive confirmation prompt

Configuration:
  config show                   Show resolved configuration
  config set <key> <value>      Set a config value (host, api-key, app-id)
  config unset <key>            Remove a global config value
  config init                   Create guuey.json in the current directory

Navigation:
  open [page]                   Open a console page in the browser
                                Pages: dashboard, settings, billing,
                                       usage, sessions, analytics

Status:
  status                        Check connectivity to guuey host

Global Options:
  --host <url>                  Override platform host URL for this command
  --config <path>               Use a custom config file instead of ~/.guuey/config.json
  --app-id <id>                 Target a specific app (overrides config)
  --json                        Output as JSON
  --help                        Show help
  --version                     Show version

Environment Variables:
  GUUEY_HOST                     Override platform host URL
  GUUEY_API_URL                  Override REST API base URL (keep the /v1 suffix)
  GUUEY_API_KEY                  Override configured API key
  GUUEY_APP_ID                  Override configured app ID
  GUUEY_WORKSPACE                Default owning workspace for 'apps create' / 'mcp deploy' /
                                 'mcp list' / 'mcp status' / 'mcp logs' / 'mcp delete'
  GUUEY_MCP_SERVER               Default hosted MCP server for 'mcp status' / 'mcp logs' /
                                 'mcp delete' / 'mcp secrets'
                                 ('mcp state' resolves via --server / --colocated only, not
                                 this env var)

Project Config (guuey.json):
  Place a guuey.json in your project root. Non-secret settings
  (appId, host, bridgeUrl) are merged with global config (project
  takes precedence). Run 'guuey config init' to create one.

Examples:
  guuey apps create --name "My Agent App"
  guuey deploy
  guuey open dashboard
  guuey config init
`);
}

// ─── Main ────────────────────────────────────────────────────────────

/**
 * CLI entry point. Parses arguments and routes to the appropriate command handler.
 * Exits with code 1 on unrecognized commands or errors.
 */
async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (flags.version) {
    console.log(VERSION);
    return;
  }

  // --host: override platform URL for this command
  if (flags.host) {
    process.env.GUUEY_HOST = flags.host as string;
  }

  // --config: override config file path
  if (flags.config && typeof flags.config === 'string') {
    const { setConfigFile } = await import('./config');
    setConfigFile(flags.config);
  }

  if (flags.help) {
    printHelp();
    return;
  }

  if (command.length === 0) {
    // First run (no config) → show full welcome with logo
    // Subsequent runs → show compact guide
    const configDir = getConfigDir();
    if (!existsSync(join(configDir, 'config.json'))) {
      printWelcome(VERSION);
    } else {
      printQuickGuide(VERSION);
    }
    return;
  }

  const [group, action, ...rest] = command;
  const jsonFlag = flags.json === true;

  /**
   * A flag's string value, or `undefined` when it is absent OR present
   * without a value. `parseArgs` yields `true` for a valueless flag, so
   * `flags.x as string | undefined` would hand a boolean to a
   * string-typed parameter and ship it onto the wire.
   */
  const str = (value: string | true | undefined): string | undefined =>
    typeof value === 'string' ? value : undefined;

  switch (group) {
    case 'create':
      await create(action, flags);
      break;

    case 'delete':
      await deleteApp(action, flags);
      break;

    case 'deploy':
      await deploy(flags);
      break;

    case 'eject':
      await eject(flags);
      break;

    case 'mcp':
      switch (action) {
        case 'deploy':
          await mcpDeploy(flags);
          break;
        case 'list':
          await mcpList(flags);
          break;
        case 'status':
          await mcpStatus(rest[0], flags);
          break;
        case 'logs':
          await mcpLogs(rest[0], flags);
          break;
        case 'delete':
          await mcpDelete(rest[0], flags);
          break;
        case 'new':
          await mcpNew(rest[0], flags);
          break;
        case 'secrets':
          switch (rest[0]) {
            case 'set':
              await mcpSecretsSet(rest[1], flags);
              break;
            case 'list':
              await mcpSecretsList(flags);
              break;
            case 'unset':
              await mcpSecretsUnset(rest[1], flags);
              break;
            default:
              console.error(
                `Unknown mcp secrets command: ${rest[0] ?? '(none)'}. Use: set, list, unset`,
              );
              process.exit(1);
          }
          break;
        case 'connections':
          switch (rest[0]) {
            case undefined:
            case 'list':
              await mcpConnectionsList(flags);
              break;
            case 'revoke':
              await mcpConnectionsRevoke(rest[1]);
              break;
            default:
              console.error(
                `Unknown mcp connections command: ${rest[0]}. Use: list, revoke`,
              );
              process.exit(1);
          }
          break;
        case 'connect':
          await mcpConnect(rest[0], flags);
          break;
        case 'state':
          switch (rest[0]) {
            case 'list':
              await mcpStateList(flags);
              break;
            case 'export':
              await mcpStateExport(flags);
              break;
            case 'wipe':
              await mcpStateWipe(flags);
              break;
            default:
              console.error(
                `Unknown mcp state command: ${rest[0] ?? '(none)'}. Use: list, export, wipe`,
              );
              process.exit(1);
          }
          break;
        default:
          console.error(
            `Unknown mcp command: ${action ?? '(none)'}. Use: list, status, deploy, logs, delete, new, secrets, state, connections, connect`,
          );
          process.exit(1);
      }
      break;

    case 'worker':
      switch (action) {
        case 'verify':
          await workerVerify(rest[0], flags);
          break;
        default:
          console.error(
            `Unknown worker command: ${action ?? '(none)'}. Use: verify <entry>`,
          );
          process.exit(1);
      }
      break;

    case 'pull':
      await pull(flags);
      break;

    case 'undeploy':
      await undeploy(flags);
      break;

    case 'stop':
      await stop(flags);
      break;

    case 'start':
      await start(flags);
      break;

    case 'restart':
      await restart(flags);
      break;

    case 'deployments':
      switch (action) {
        case 'list':
        case undefined:
          await deploymentsList({ json: jsonFlag }, flags);
          break;
        case 'logs':
          await deploymentsLogs(rest[0], { json: jsonFlag }, flags);
          break;
        default:
          console.error(`Unknown deployments command: ${action}. Use: list (rollback: guuey agent rollback --to <n>)`);
          process.exit(1);
      }
      break;

    case 'domains':
      switch (action) {
        case 'add':
          await domainsAdd(rest[0], flags);
          break;
        case 'list':
        case undefined:
          await domainsList(flags);
          break;
        case 'verify':
          await domainsVerify(rest[0], flags);
          break;
        case 'remove':
          await domainsRemove(rest[0], flags);
          break;
        default:
          console.error(`Unknown domains command: ${action}. Use: add, list, verify, remove`);
          process.exit(1);
      }
      break;

    case 'tokens':
      switch (action) {
        case 'create':
          await tokensCreate(flags);
          break;
        case 'list':
        case undefined:
          await tokensList(flags);
          break;
        case 'revoke':
          await tokensRevoke(rest[0], flags);
          break;
        default:
          console.error(`Unknown tokens command: ${action}. Use: create, list, revoke`);
          process.exit(1);
      }
      break;

    case 'slug':
      switch (action) {
        case 'claim':
          await slugClaim(rest[0], flags);
          break;
        case 'release':
          await slugRelease(flags);
          break;
        default:
          console.error(
            `Unknown slug command: ${action ?? '(none)'}. Use: claim <slug>, release`,
          );
          process.exit(1);
      }
      break;

    case 'env':
      switch (action) {
        case 'set':
          await envSet(rest, flags);
          break;
        case 'list':
          await envList({ json: jsonFlag }, flags);
          break;
        case 'unset':
          await envUnset(rest, flags);
          break;
        default:
          console.error(`Unknown env command: ${action ?? '(none)'}. Use: set, list, unset`);
          process.exit(1);
      }
      break;

    case 'dev':
      await dev(flags);
      break;

    case 'test':
      await testCmd(action, flags);
      break;

    case 'logs':
      await logs(flags);
      break;

    case 'login':
      await login(flags);
      break;

    case 'logout':
      logout();
      break;

    case 'whoami':
      whoami({ json: jsonFlag });
      break;

    case 'billing':
      // `guuey billing` — the account's plan-per-app + card-on-file + credit
      // balance summary (guuey#608, #611); `guuey billing topup` — the
      // credit top-up door (guuey#611).
      if (action === 'topup') {
        await billingTopUp(flags);
        break;
      }
      // guuey#756 L2: the wallet's automatic credit top-ups.
      if (action === 'auto-recharge') {
        await billingAutoRecharge(flags);
        break;
      }
      // guuey#831: the wallet's next invoice + issued history, alone.
      if (action === 'invoice') {
        await billingInvoice(flags);
        break;
      }
      // guuey#795 2c: paid vs bonus credit movements, newest first.
      if (action === 'movements') {
        await billingMovements(flags);
        break;
      }
      if (action !== undefined) {
        console.error(
          `Unknown billing command: ${action}. Use: guuey billing [--json] | guuey billing invoice [--json] | guuey billing movements [--json] | guuey billing topup --app <appId> --amount <usd>`,
        );
        process.exit(1);
      }
      await billing(flags);
      break;

    case 'config':
      switch (action) {
        case 'show':
          configShow();
          break;
        case 'set':
          if (!rest[0] || !rest[1]) {
            console.error('Usage: guuey config set <key> <value>');
            process.exit(1);
          }
          configSet(rest[0], rest[1]);
          break;
        case 'unset':
          if (!rest[0]) {
            console.error('Usage: guuey config unset <key>');
            process.exit(1);
          }
          configUnset(rest[0]);
          break;
        case 'init':
          configInit(flags);
          break;
        default:
          console.error(`Unknown config command: ${action ?? '(none)'}`);
          process.exit(1);
      }
      break;

    case 'apps':
      switch (action) {
        case 'list':
          await appsList({ json: jsonFlag, all: flags['all'] === true });
          break;
        case 'get':
          await appsGet(rest[0], { json: jsonFlag, themeJson: flags['theme-json'] === true });
          break;
        case 'create':
          await appsCreate({
            name: flags.name as string | undefined,
            json: jsonFlag,
            for: flags.for,
            workspace: flags.workspace,
            personal: flags.personal === true,
          });
          break;
        case 'update':
          await appsUpdate(rest[0], {
            name: str(flags.name),
            description: str(flags.description),
            // `--domains` with no value clears the allowlist.
            domains: flags.domains === true ? '' : str(flags.domains),
            authMode: str(flags['auth-mode']),
            issuerUrl: str(flags['issuer-url']),
            audience: str(flags.audience),
            clearAuthConfig: flags['clear-auth-config'] === true,
            // Standalone-page OIDC client (guuey#141). A bare
            // `--oidc-client-secret` reads as "remove the stored secret".
            oidcClientId: flags['oidc-client-id'] === true ? '' : str(flags['oidc-client-id']),
            oidcClientSecret:
              flags['oidc-client-secret'] === true ? '' : str(flags['oidc-client-secret']),
            clearOidcClient: flags['clear-oidc-client'] === true,
            widgetEmbedIdentity: str(flags['widget-embed-identity']),
            // guuey#2871. A bare --home maps to '' so appsUpdate refuses it
            // with the three choices.
            home: flags.home === true ? '' : str(flags.home),
            // Standalone-page branding (guuey#137 slice 3). A bare flag
            // (`--brand-accent` with no value) reads as an explicit clear,
            // same convention as `--domains`.
            brandIconUrl: flags['brand-icon-url'] === true ? '' : str(flags['brand-icon-url']),
            brandOgImageUrl:
              flags['brand-og-image-url'] === true ? '' : str(flags['brand-og-image-url']),
            // Upload flags (guuey#138). A bare flag maps to '' so appsUpdate
            // can refuse it with a usage message instead of dropping it.
            brandIconFile:
              flags['brand-icon-file'] === true ? '' : str(flags['brand-icon-file']),
            brandOgImageFile:
              flags['brand-og-image-file'] === true ? '' : str(flags['brand-og-image-file']),
            brandAccent: flags['brand-accent'] === true ? '' : str(flags['brand-accent']),
            // Per-app chat theme (guuey#283). A bare --chat-theme-file maps
            // to '' so appsUpdate refuses it with a usage line.
            chatThemeFile:
              flags['chat-theme-file'] === true ? '' : str(flags['chat-theme-file']),
            clearChatTheme: flags['clear-chat-theme'] === true,
            // Standalone page policy (guuey#140) — same bare-flag-clears rule.
            page: flags.page === true ? '' : str(flags.page),
            welcomeCopy: flags['welcome-copy'] === true ? '' : str(flags['welcome-copy']),
            ctaLabel: flags['cta-label'] === true ? '' : str(flags['cta-label']),
            ctaUrl: flags['cta-url'] === true ? '' : str(flags['cta-url']),
            identityEndpointUrl:
              flags['identity-endpoint-url'] === true
                ? ''
                : str(flags['identity-endpoint-url']),
            noindex: flags.noindex === true ? '' : str(flags.noindex),
            json: jsonFlag,
          });
          break;
        case 'delete':
          await appsDelete(rest[0], { json: jsonFlag });
          break;
        case 'recover':
          await appsRecover(rest[0], { json: jsonFlag });
          break;
        case 'subscribe':
          // One-click saved-card subscribe (guuey#608); the tier resolves
          // to a price server-side against the environment allowlist.
          await appsSubscribe(rest[0], flags);
          break;
        case 'access':
          await appsAccess(rest[0], {
            guests: flags.guests as string | true | undefined,
            guestLimit: flags['guest-limit'] as string | true | undefined,
            guestAppDailyLimit: flags['guest-app-daily-limit'] as string | true | undefined,
            guestThreadTtlDays: flags['guest-thread-ttl-days'] as string | true | undefined,
            json: jsonFlag,
          });
          break;
        case 'check':
          // guuey#1301: implemented, tested and suggested by the error hints —
          // and dispatched nowhere until now.
          await appsCheck(rest[0], flags);
          break;
        case 'publish':
          await appsPublish(rest[0], {
            name: flags.name as string | undefined,
            description: flags.description as string | undefined,
            category: flags.category as string | undefined,
            // No `--icon-url` (guuey#137 slice 3): the icon is app branding —
            // `apps update --brand-icon-url` — because an unlisted share link
            // has no listing to hang one on.
            json: jsonFlag,
          });
          break;
        case 'unpublish':
          await appsUnpublish(rest[0], { json: jsonFlag });
          break;
        case 'byo-user':
          switch (rest[0]) {
            case 'erase':
              await appsByoUserErase(rest[1], {
                sub: flags.sub as string | undefined,
                status: flags.status as string | true | undefined,
                json: jsonFlag,
              });
              break;
            case 'export':
              await appsByoUserExport(rest[1], {
                sub: typeof flags.sub === 'string' ? flags.sub : undefined,
                thread: flags.thread,
                all: flags.all,
                json: jsonFlag,
              });
              break;
            default:
              console.error(`Unknown apps byo-user command: ${rest[0] ?? '(none)'}. Use: erase, export`);
              process.exit(1);
          }
          break;
        default:
          console.error(
            `Unknown apps command: ${action ?? '(none)'}. Use: list, get, create, update, delete, recover, subscribe, access, check, publish, unpublish, byo-user`,
          );
          process.exit(1);
      }
      break;

    case 'widget':
      switch (action) {
        case 'keys':
          switch (rest[0]) {
            case 'create':
              await widgetKeysCreate(rest[1], {
                audience: str(flags.audience),
                json: jsonFlag,
              });
              break;
            case 'rotate':
              await widgetKeysRotate(rest[1], {
                newSecret: flags['new-secret'] === true,
                json: jsonFlag,
              });
              break;
            case 'revoke':
              await widgetKeysRevoke(rest[1], {
                yes: flags.yes === true,
                json: jsonFlag,
              });
              break;
            default:
              console.error(
                `Unknown widget keys command: ${rest[0] ?? '(none)'}. Use: create, rotate, revoke`,
              );
              process.exit(1);
          }
          break;
        default:
          console.error(`Unknown widget command: ${action ?? '(none)'}. Use: keys`);
          process.exit(1);
      }
      break;

    case 'byok':
      switch (action) {
        case 'set':
          // The leftover positionals go along so a key typed there is refused, not ignored.
          await byokSet(flags, rest);
          break;
        case 'status':
        case 'list':
          await byokStatus(flags);
          break;
        case 'remove':
          await byokRemove(flags);
          break;
        default:
          console.error(`Unknown byok command: ${action ?? '(none)'}. Use: set, status, list, remove`);
          process.exit(1);
      }
      break;

    case 'open':
      open(action);
      break;

    case 'usage':
      switch (action) {
        case 'export':
          await usageExport(flags);
          break;
        default:
          console.error(`Unknown usage command: ${action ?? '(none)'}. Use: export`);
          process.exit(1);
      }
      break;

    case 'agent':
      switch (action) {
        case 'config':
          await agentConfig(flags);
          break;
        case 'apply':
          await agentApply(flags);
          break;
        case 'status':
          await agentStatus(flags);
          break;
        case 'rollback':
          await agentRollback(flags);
          break;
        default:
          console.error(`Unknown agent command: ${action ?? '(none)'}. Use: config, apply, status, rollback`);
          process.exit(1);
      }
      break;

    case 'status':
      await status();
      break;

    default:
      console.error(`Unknown command: ${group}`);
      printHelp();
      process.exit(1);
  }
}

// Machine output (`--json`, `--format json`) promises MACHINE-PARSEABLE stdout:
// a scaffold's bootstrap JSON.parses `apps get --json`, and usage readers parse
// `usage export --format json`. The update notice is printed on stderr, never
// stdout, and is skipped entirely for machine output.
const JSON_MODE = isMachineOutput(process.argv);

main()
  .then(async () => {
    // Show update notice after command completes (non-blocking)
    const latest = await updateCheckPromise;
    if (latest && !JSON_MODE) printUpdateNotice(latest, VERSION);
  })
  .catch(async (err: unknown) => {
    if (err instanceof ApiError) {
      console.error(`✗ API error (${err.status}): ${err.message}`);
    } else if (err instanceof Error) {
      console.error(`✗ ${err.message}`);
      if (process.env.DEBUG) console.error(err.stack);
    } else {
      console.error(`✗ ${err}`);
    }
    // Still show update notice on error
    const latest = await updateCheckPromise.catch(() => null);
    if (latest && !JSON_MODE) printUpdateNotice(latest, VERSION);
    process.exit(1);
  });
