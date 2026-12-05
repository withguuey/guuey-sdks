/**
 * `guuey.json#agent` — the agent section.
 *
 * The agent section describes the deployable agent: framework + model
 * + system prompt + MCP host config + platform-feature opt-ins + deploy
 * config. Read by `@guuey/host` at pod boot to construct the framework
 * adapter; read by `@guuey/cli` to validate before submitting a deploy.
 *
 * Lives inside `guuey.json` post-2026-05-25 platform-architecture merge
 * (slice 7.2). Previously a separate `agent.json` file. See
 * `docs/plans/2026-05-25-platform-architecture.md` §14.2 for the
 * field-by-field migration.
 *
 * **Minimal valid section** (all other fields default):
 *
 * ```jsonc
 * {
 *   "framework": "claude-agent-sdk",
 *   "model": "claude-sonnet-5",
 *   "systemPrompt": { "file": "prompts/system.md" }
 * }
 * ```
 *
 * Defaults applied by the pod runtime when fields are absent:
 * - `framework`   → `'claude-agent-sdk'`
 * - `mcpServers`  → `{ ggui: { url: 'https://mcp.ggui.ai' } }` (platform default; declaring `mcpServers` MERGES ON TOP of this (guuey#24 option A); opt out with `ggui: false`)
 * - `model`       → framework-chosen default (Claude SDK → `claude-sonnet-5`)
 * - `systemPrompt`→ `GUUEY_DEFAULT_SYSTEM_PROMPT` from `./system-prompt`
 * - `auth`        → `'anonymous'`
 * - `memory`      → `'thread'`
 * - `storage`     → `['user', 'app']`
 * - `endpoint`    → `{ kind: 'invoke', streaming: true }`
 * - `deploy`      → `{ size: 'xs', region: 'us-east-1' }`
 *
 * **Rules for extending:**
 *
 * 1. **Additive only within `schema: '1'` (top-level).** New optional fields on existing
 *    objects are safe. Breaking changes bump the file-level `schema` to `'2'`.
 * 2. **Framework-neutral by default.** Fields meaningful to only one adapter (e.g. Claude's
 *    `permissions`, OpenAI's `tools.functions`) belong on a `framework`-scoped sub-block.
 */
import { z } from 'zod';
import { hooksSectionSchema } from '@guuey/hooks';
import { PlatformUrl } from './platform-url.js';
import { AGENT_SIZES } from './hosting.js';
import { isValidColocatedServerName } from './colocated.js';

/**
 * The framework values guuey.json accepts. The pod runtime selects the
 * matching `@guuey/framework-*` adapter at boot.
 *
 * `vanilla` (a worker that brings its own loop) still PARSES, because stored
 * data is a wire: an app already stored with it must load, list and undeploy.
 * But no guuey runtime serves it today (the Router has no normalizer for it
 * and refuses every invoke), so a NEW deploy refuses it: see
 * {@link UNSERVED_FRAMEWORKS} and {@link validateFrameworkServed} (guuey#3497).
 */
export const AGENT_FRAMEWORKS = [
  'claude-agent-sdk',
  'openai-agents-sdk',
  'google-adk',
  'vanilla',
] as const;
export type AgentFramework = (typeof AGENT_FRAMEWORKS)[number];

/**
 * guuey#3497: the frameworks guuey.json accepts but no guuey runtime serves.
 * A deploy refuses them (`guuey deploy` client side, cliApi server side, so an
 * older CLI or a direct API call is refused too); loading a stored document
 * never does.
 */
export const UNSERVED_FRAMEWORKS: readonly AgentFramework[] = ['vanilla'];

/**
 * guuey#3497: the deploy-time refusal for a framework no runtime serves. Run
 * it only on a NEWLY submitted document (a deploy body, a reconcile's
 * artifacts), never on a stored one. Returns the builder's lines (empty =
 * servable); the line says what works today.
 */
export function validateFrameworkServed(agent: Pick<GuueyAgent, 'framework'> | undefined): string[] {
  const framework = agent?.framework;
  if (framework === undefined || !UNSERVED_FRAMEWORKS.includes(framework)) return [];
  return [
    `agent.framework: "${framework}" is not served yet: no guuey runtime runs it, so every turn would fail. ` +
      'Leave agent.framework unset (it defaults to claude-agent-sdk) and stream `text` from your worker.',
  ];
}

/**
 * Static header map — forwarded on every request. Values may use `${env.NAME}`
 * placeholders; the pod's env-substitution pass fills them at call time.
 * Secrets MUST be referenced via `${env.NAME}`, declared in `agent.secrets`,
 * and set as an app secret in the Guuey console. Which processes in the
 * agent receive it, and when, is listed at
 * https://docs.guuey.com/concepts-byok/#the-custody-table.
 * Once a secret reaches the agent, like any environment variable, its value
 * may be readable by code running there.
 */
const HeadersSchema = z.record(z.string().min(1), z.string());

/**
 * Cross-app profile access posture. `'read'` = the agent may recall the
 * user's cross-app profile; `'read-write'` additionally lets it write this
 * app's section. Absent = no profile access (default-closed, consent-gated).
 */
export const ProfileAccessSchema = z.enum(['read', 'read-write']);
/** Static TypeScript type derived from {@link ProfileAccessSchema}. */
export type ProfileAccess = z.infer<typeof ProfileAccessSchema>;

/**
 * `kind: 'colocated'` — MCP server runs as a guuey-managed HTTP child
 * **inside the agent pod** (co-locate = same sandbox). COGS: ~$0
 * (rides the agent pod). `source` is a project-relative path the Router
 * lowering builds/boots as a local HTTP server; `devPort` mirrors the
 * `hosted`/`external` dev-loop story (name→localhost URL resolution for
 * `guuey dev`).
 */
const ColocatedMcp = z.strictObject({
  kind: z.literal('colocated'),
  /** Source directory relative to `guuey.json`. Required. */
  source: z.string().min(1),
  /** Local dev-loop port (`guuey dev`) this MCP is served on for name→localhost URL resolution. */
  devPort: z.number().int().min(1).max(65535).optional(),
});

/**
 * `kind: 'hosted'` — a workspace-owned registry MCP running on guuey's
 * `mcp-servers.guuey.com` fleet (Starter+). At least one of `server` or `source`
 * must be set:
 *
 * - `server: '<id>'` — reuse an existing registry MCP by id.
 * - `source: './path'` — build-or-reuse by workspace-unique name; the
 *   deploy-controller resolves to a `server` id and writes it back — WITHOUT
 *   removing `source`, so both are legitimately present after a `guuey deploy`
 *   (`server` wins at resolve time; `source` remains the build recipe).
 */
const HostedMcp = z
  .strictObject({
    kind: z.literal('hosted'),
    /** Existing registry MCP id. May coexist with `source` post-deploy write-back. */
    server: z.string().min(1).optional(),
    /** Source directory relative to `guuey.json`. May coexist with `server` post-deploy write-back. */
    source: z.string().min(1).optional(),
    /** Local dev-loop port (`guuey dev`) this MCP is served on for name→localhost URL resolution. */
    devPort: z.number().int().min(1).max(65535).optional(),
  })
  .refine((v) => v.server != null || v.source != null, {
    message: 'hosted MCP needs `server`and/or`source`',
  });

/**
 * `kind: 'external'` — any MCP reached by URL: builder-hosted, or a
 * third-party SaaS server (Linear, Notion, GitHub, …).
 *
 * One map, three credential sources + one forward (guuey#178 D1):
 * - `transport` defaults to `'http'` (StreamableHTTP).
 * - static `headers` (values may use `${env.NAME}`) — API-key servers.
 * - `federate: true` makes guuey mint a per-invoke JWT with `aud = url` that
 *   the builder's MCP validates against the guuey JWKS.
 * - `credential: 'oauth'` — the server's users sign in with the server's OWN
 *   OAuth authorization server; guuey brokers the dance and the token
 *   (see the field doc). URL + `credential: 'oauth'` is the whole
 *   declaration — nothing is builder-registered; discovery does the rest.
 * - `credential: 'caller'` forwards the invoke's own byo-verified bearer as
 *   this server's per-turn credential (guuey#179) — see the field doc.
 * - `authMode: 'upfront' | 'lazy'` (only beside `credential: 'oauth'`,
 *   guuey#605) picks WHEN the sign-in is demanded: `'upfront'` fronts it (the
 *   consent card surfaces at session start and the agent's turn is refused
 *   until the account is connected), `'lazy'` is today's on-demand behavior
 *   spelled out loud and is exactly equal to omitting the key — see the field
 *   doc for the exact engagement contract.
 */
const ExternalMcp = z
  .strictObject({
    kind: z.literal('external'),
    /**
     * Full HTTP/SSE base URL — or a platform-templated one whose whole host is
     * `${platform.<fact>}` (guuey#1272; see `platform-url.ts` for the grammar
     * and the sequencing trade). The door resolves it when it writes the
     * deployment snapshot; a pod reads a plain URL.
     */
    url: PlatformUrl,
    /** Transport protocol. Defaults to `'http'` (StreamableHTTP). */
    transport: z.enum(['http', 'sse']).optional(),
    /**
     * Mint a per-invoke `aud = url` JWT and inject it as `Authorization: Bearer`.
     * The builder's MCP verifies it against the guuey JWKS (T6b).
     */
    federate: z.boolean().optional(),
    /**
     * `'caller'` — the third credential source (guuey#179, beside static
     * `headers` and `federate`): per invoke, the pod forwards the request's OWN
     * VERIFIED `Authorization` bearer as this server's credential. Supported
     * for apps that sign their users in with their own IdP
     * (`userAuthMode: 'byo'`): the forwarded value is the user's own IdP
     * bearer, valid for that token's own lifetime and never longer. Only a
     * bearer verified by the app's BYO IdP is ever forwarded — a guuey-native
     * Cognito token is never forwarded, and a guest has no bearer to forward.
     * With no bearer to forward, the pod writes no credential for this server
     * and leaves it out of that turn: its tools are absent, and the agent sees
     * no error.
     * The `url` must be `https://` — enforced at deploy by
     * {@link validateCallerCredentialHttps} (a stored definition still loads).
     * Mutually exclusive with `federate: true`.
     *
     * `'oauth'` — the FOURTH mode (guuey#178): the server is a third-party
     * MCP whose end users must sign in with the server's own OAuth
     * authorization server (RFC 9728 / 8414 discovery, PKCE, RFC 8707
     * resource). guuey runs the dance ONCE per (user, server) from a
     * consent card in the chat, seals the token in the platform's
     * credential broker, and the agent's calls to this server go through
     * the broker's gateway (`https://mcp.<apex>/brokered/<appId>/<name>/`),
     * which injects the user's token per call — the agent pod never holds
     * the third-party token. The deploy-controller lowers this entry by
     * setting {@link mcpResourceUrl} to that route while `url` keeps the
     * upstream. Deploy-only: `guuey dev` has no lowered snapshot. Mutually
     * exclusive with `federate: true` (the broker route IS the federation
     * target) and with a declared `authorization` header (the broker
     * injects the only Authorization this server ever sees).
     */
    credential: z.enum(['caller', 'oauth']).optional(),
    /**
     * WHEN this server's OAuth sign-in is demanded (guuey#605 — the claude.ai
     * "Always required" vs "Required when the server asks" parity pair).
     * Valid ONLY beside `credential: 'oauth'` (schema-refused otherwise — no
     * other credential mode has a sign-in to schedule).
     *
     * `'upfront'` — REQUIRE SIGN-IN BEFORE USE. At every invoke of an
     * auth-mode (authenticated-caller) session, on an agent-runtime image
     * carrying the guuey#605 pod half, an upfront server with no live
     * connection makes the pod REFUSE the turn before any model call: the
     * OAuth consent card is the turn's ONLY content (no agent answer) until
     * the user connects the account. The client reads that refusal off the
     * paused ask's `metadata.authMode` and shows the connect step first.
     * Unchanged postures: guests (D6 — no card, no credential, tool-less),
     * an explicit `denied` grant (no card, tool-less — a "no" never bricks
     * the chat), a failed / slow preflight (fail-open tool-less turn, never
     * held), and a client that cannot render the consent card (falls back to
     * on-demand consent — an embed never dead-ends on a card it cannot
     * show).
     *
     * `'lazy'` — today's on-demand behavior, stated explicitly: connect
     * anonymous-first, the consent card rides AFTER the agent's turn, at
     * first tool use. EXACTLY equal to omitting the key, which stays the
     * default; the value exists so a config can say which of the two flavors
     * it means instead of leaving it to a reader's memory. Because it means
     * the default, the deploy-controller NORMALIZES it away when it lowers
     * the entry (`resolve-mcp.ts`) — the deployed snapshot carries `authMode`
     * only when it is `'upfront'`, so writing the default out loud can never
     * hand an older pod an enum value it does not know.
     *
     * SERVING (the guuey#566 Settings-truth rule — this doc is the exact
     * engagement contract): an environment honors `'upfront'` only once
     * infra has rolled the agent-runtime image carrying the guuey#605 pod
     * half. A pod PREDATING that roll refuses a snapshot carrying the field
     * at config parse (strict schema — not parse-and-ignore), so the
     * platform must not accept `'upfront'` at the deploy door until the
     * rolled image serves that environment; the console renders its
     * "Require sign-in before use" control only where it does.
     */
    authMode: z.enum(['upfront', 'lazy']).optional(),
    /** Static headers forwarded on every request. Values may use `${env.NAME}` placeholders. */
    headers: HeadersSchema.optional(),
    /** Local dev-loop port (`guuey dev`) this MCP is served on for name→localhost URL resolution. */
    devPort: z.number().int().min(1).max(65535).optional(),
    /**
     * The RFC 8707 resource the federation mint uses instead of `url`. The
     * deploy-controller sets it when it lowers a `credential: 'oauth'` entry
     * (the broker route). On a `federate: true` entry it may be declared when
     * the server's resource identifier differs from the url it is dialed at,
     * and it must name that server ({@link federateResourceCoversDial}).
     */
    mcpResourceUrl: PlatformUrl.optional(),
    /**
     * INTERNAL — set only by Router lowering when this entry is the spliced
     * profile MCP; carries the agent's `profileAccess` posture onto the entry
     * itself so the profile child's tool gate (read vs read-write) survives
     * independent of the top-level `agent.profileAccess` field.
     */
    profileAccess: ProfileAccessSchema.optional(),
  })
  .refine((v) => !(v.credential === 'caller' && v.federate === true), {
    message:
      "credential: 'caller' cannot be combined with federate: true — the forwarded caller bearer IS the credential; a minted federation token would shadow it",
  })
  .refine((v) => !(v.credential === 'oauth' && v.federate === true), {
    message:
      "credential: 'oauth' cannot be combined with federate: true — the brokered gateway route IS this server's federation target; the pod mints for it automatically",
  })
  .refine(
    (v) =>
      !(
        v.credential === 'oauth' &&
        Object.keys(v.headers ?? {}).some((h) => h.toLowerCase() === 'authorization')
      ),
    {
      message:
        "credential: 'oauth' cannot be combined with an `authorization` header — the credential broker injects the user's OAuth token as the only Authorization this server sees",
    },
  )
  .refine((v) => !(v.authMode !== undefined && v.credential !== 'oauth'), {
    message:
      "authMode is only valid beside credential: 'oauth' — it schedules the OAuth broker's sign-in ('upfront' before any use, 'lazy' on demand); no other credential mode has a sign-in to schedule",
  });

/**
 * A single MCP server entry inside `agent.mcpServers`.
 *
 * Discriminated union on `kind` — one slot per hosting mode:
 * - `colocated` — guuey-managed HTTP child inside the agent pod
 * - `hosted`    — guuey-hosted registry MCP (Starter+)
 * - `external`  — reached by URL: builder-hosted (plain / federated /
 *                 caller-forwarded) or third-party OAuth (`credential: 'oauth'`)
 *
 * (`kind: 'proxied'` — the pre-registration placeholder the mcp-proxy broker
 * once reserved — is gone: `credential: 'oauth'` on an `external` entry IS
 * that arm, guuey#178 D1.)
 */
const McpServerSchema = z.discriminatedUnion('kind', [
  ColocatedMcp,
  HostedMcp,
  ExternalMcp,
]);

/**
 * One declared `mcpServers` VALUE: a real server entry, or the literal `false`
 * — the generative-UI opt-out, valid ONLY under the `ggui` key (enforced by
 * the agent-level refine; the subtree schema stays lenient by design).
 */
export const McpServerEntrySchema = z.union([McpServerSchema, z.literal(false)]);
export type DeclaredMcpServers = Record<string, GuueyAgentMcpServer | false>;

/**
 * Tool-gate block — `allowlist` first (the model may call ONLY these), then
 * `denylist` subtracts (removed from the model's catalog outright). Both
 * optional; both empty/absent → every tool of every connected server.
 *
 * Entry shapes (guuey#234 — the ONE grammar, parsed by
 * {@link parseToolGateEntry}, validated at deploy time by
 * {@link validateToolGates}, and translated to the framework's own tool
 * names by the host at turn time):
 *
 * - `"<server>.<tool>"` — one tool of one declared MCP server
 *   (`"todoist.create_task"`).
 * - `"<server>.*"`      — every tool of one declared server (`"ggui.*"`).
 * - `"<tool>"`          — a bare name: that tool on EVERY connected server
 *   (`"search"`), and — for a Claude agent on a GuueyFS-armed pod — the
 *   built-in file tool of that name (`"Bash"`, `"Write"`, …).
 *
 * `<server>` must name a server this agent connects: a declared
 * `mcpServers` key, the platform default `ggui` (unless opted out with
 * `ggui: false`), or a platform-injected reserved server
 * ({@link RESERVED_MCP_SERVER_NAMES}). The framework-internal spellings
 * (`mcp__server__tool`) are NOT accepted — write the config grammar and
 * let the host translate.
 *
 * An empty `allowlist` (`[]`) reads exactly like an absent one, NOT "no
 * tools": on the base it allows every tool of every connected server, and in
 * a mode it keeps the base agent's allowlist ({@link applyAgentMode}; every
 * tool only when the base has none). Because a builder writing `[]` almost
 * always means "no tools", a deploy that submits a definition with a
 * present-but-empty allowlist (base or mode) is refused by
 * {@link validateToolAllowlistsNotEmpty} (guuey#2258). The schema itself keeps
 * accepting `[]`, with that meaning, so a definition stored before the
 * refusal still loads and serves as described here.
 *
 * "No tools" is spelled `["@none"]` ({@link NO_TOOLS_ENTRY}, guuey#2262): an
 * allowlist whose only entry is `"@none"` allows no MCP tool at all (no
 * builder tools, no cards, no memory, no profile, no hand-off). Built-in file
 * tools are removed only by the `denylist`. It may stand alone in any
 * allowlist, base or mode; it is never mixed with other entries and never
 * written in a denylist ({@link validateNoToolsEntry} refuses both at
 * deploy). Test for it with {@link declaresNoTools}.
 *
 * Runtime posture (Claude): a tool the model picks that is NOT in an explicit
 * allowlist is DENIED with a message the model can read — never routed to an
 * interactive prompt (a headless pod has no one to answer one). Deny-listed
 * tools never reach the model's catalog at all.
 */
const ToolGatesSchema = z.strictObject({
  allowlist: z.array(z.string().min(1)).optional(),
  denylist: z.array(z.string().min(1)).optional(),
});

/**
 * Runtime knobs the pod applies when constructing the framework adapter.
 * All optional with framework-chosen defaults.
 *
 * - `maxTurns`     — cap on agent loop turns per user message. Stops runaway
 *                    loops on misbehaving prompts. Default: framework default
 *                    (Claude SDK = 25).
 * - `temperature`  — model sampling temperature passthrough.
 */
const RuntimeConfigSchema = z.strictObject({
  maxTurns: z.number().int().min(1).max(200).optional(),
  temperature: z.number().min(0).max(2).optional(),
});

/**
 * Claude Agent SDK-specific knobs. Lives on a `framework` discriminator so
 * other adapters don't accidentally read fields they don't understand.
 */
const ClaudePermissionsSchema = z.strictObject({
  mode: z.enum(['default', 'acceptEdits', 'bypassPermissions']).optional(),
});

const ClaudeFrameworkConfigSchema = z.strictObject({
  permissions: ClaudePermissionsSchema.optional(),
});

/**
 * System prompt — string inline OR `{ file: 'prompts/system.md' }`.
 * File references are resolved relative to `guuey.json` by the loader,
 * which inlines the file contents into the snapshot before deploy upload.
 */
const SystemPromptSchema = z.union([
  z.string().min(1),
  z.strictObject({ file: z.string().min(1) }),
]);

/**
 * One mode of a multi-mode agent (guuey#527). `systemPromptAppend` extends
 * the base prompt (inline string or a `{ file }` the loader inlines);
 * `systemPrompt` replaces it wholesale — exactly ONE of the two (the
 * refine on {@link ModesSchema} enforces the xor). `tools.allowlist`, when
 * present, must be a subset of the base allowlist — the WRITE GATE enforces
 * that (the schema can't see the base), so a mode only ever narrows. An
 * empty allowlist never means "no tools", so a newly submitted empty mode
 * `tools.allowlist` is refused at deploy by
 * {@link validateToolAllowlistsNotEmpty} (guuey#2258); stored ones load and
 * serve the base agent's allowlist. A mode declares "no tools" with
 * `tools.allowlist: ["@none"]` ({@link NO_TOOLS_ENTRY}, guuey#2262), alone in
 * the list; the subset rule still applies to it, so it is accepted under a
 * base with no allowlist (or one that permits it).
 * `audience` is accepted for forward-compat but the SERVER hardcodes the
 * binding for the recognized pair in tonight's slice.
 */
const ModeSchema = z.strictObject({
  systemPromptAppend: SystemPromptSchema.optional(),
  systemPrompt: SystemPromptSchema.optional(),
  tools: ToolGatesSchema.optional(),
  audience: z.array(z.enum(['guest', 'authenticated', 'byo'])).optional(),
});

/**
 * The `agent.modes` map (guuey#527). Mode keys are short machine
 * identifiers (`rep`, `agent`, …) — the court-key grammar, reused. Each
 * value is a {@link ModeSchema}; a mode declares AT MOST one of
 * `systemPromptAppend` / `systemPrompt` (both = a contradiction the
 * manifest must not carry).
 */
const MODE_KEY_RE = /^[a-z][a-z0-9-]{0,31}$/;
const ModesSchema = z
  .record(z.string().regex(MODE_KEY_RE), ModeSchema)
  .refine(
    (modes) =>
      Object.values(modes).every(
        (m) => !(m.systemPromptAppend !== undefined && m.systemPrompt !== undefined),
      ),
    { message: 'a mode declares at most one of systemPromptAppend / systemPrompt, never both' },
  );

/**
 * Does the BASE tool allowlist permit `entry`? (guuey#527 subset rule.)
 * A base pattern covers `entry` when it is `*`, an exact match, or a
 * `prefix.*` wildcard whose prefix `entry` falls under. This is the SAME
 * coverage semantics the pod's gate applies at call time, so "the mode's
 * allowlist is a subset" means exactly "every mode tool the base already
 * permits" — a mode can only ever NARROW, never widen.
 */
export function baseAllowlistPermits(
  baseAllowlist: readonly string[] | undefined,
  entry: string,
): boolean {
  // No base allowlist = the model may call anything, so any mode entry is
  // trivially permitted (the mode is still a real narrowing of "anything").
  if (baseAllowlist === undefined) return true;
  return baseAllowlist.some((b) => {
    if (b === '*') return true;
    if (b === entry) return true;
    if (b.endsWith('.*')) {
      const prefix = b.slice(0, -1); // keep the dot: "platform." covers "platform.whoami"
      return entry.startsWith(prefix);
    }
    return false;
  });
}

/**
 * Bedrock-style invocation endpoint config.
 *
 * `kind: 'invoke'` exposes `POST /agent/invoke` with multi-modal input and
 * SSE response per `docs/plans/2026-05-25-platform-architecture.md` §6.
 * Reserved for future endpoint kinds (`'connect'` for WebSocket bidirectional).
 */
const EndpointConfigSchema = z.strictObject({
  kind: z.literal('invoke').optional(),
  streaming: z.boolean().optional(),
});

/**
 * Deploy config — pod size + region.
 *
 * Lives inside the `agent` section (was top-level on the pre-merge `guuey.json`).
 * Mirror shape on `guuey.mcp.json#mcpServer.deploy` (future) — same field set,
 * same semantics, just attached to a different artifact.
 *
 * Latent fields like `tier`, `maxPods`, `idleTimeoutMinutes` exist on the
 * AgentDeployment DDB model but are platform-managed (Reserved per design
 * doc §14.3) — not exposed in user-facing config.
 */
const DeploySchema = z.strictObject({
  /** Agent pod size. Canonical list lives in `./hosting.ts#AGENT_SIZES`. */
  size: z.enum(AGENT_SIZES).optional(),
  /** AWS region (e.g. `"us-east-1"`). Free-form; control plane enforces the live allow-list. */
  region: z.string().min(1).optional(),
});

/**
 * Auth posture for end-user invocations.
 *
 * - `'anonymous'` (default) — guest cookie minted on first invoke; persistent thread.
 * - `'required'`           — end-user must present a verified credential (guuey Cognito
 *                            JWT, or the app's configured BYO issuer); the pod refuses
 *                            an anonymous invoke pre-model with HTTP 403 `AUTH_REQUIRED`
 *                            (guuey#181). Independent of the app record's `guestAccess`
 *                            runtime override — either gate can refuse.
 * - `'optional'`           — accept both; identity context reflects which.
 */
const AuthSchema = z.enum(['anonymous', 'required', 'optional']);

/**
 * Memory model. `'thread'` = automatic conversation history (DDB).
 * Semantic / vector memory deferred to a later schema version.
 */
const MemorySchema = z.enum(['thread', 'none']);

/**
 * VFS scopes to mount into the pod. Empty array = no VFS (still uses thread + state).
 * Absent = the platform default `['user', 'app']`. Consumed by
 * {@link agentDeclaresVfs} — the per-AGENT half of the runtime's `fsBound`
 * signal (guuey#234): a `storage: []` agent gets NO built-in file tools even on
 * a GuueyFS-armed pod.
 */
const StorageScopeSchema = z.array(z.enum(['user', 'app']));

/**
 * Whether the agent wants VFS layers at all (guuey#234). `storage` absent →
 * the platform default (`['user','app']`) → true; `storage: []` → false; any
 * non-empty list → true. The runtime ANDs this with the pod's own GuueyFS
 * arming to decide `Invoke.fsBound` (→ built-in file tools + `Bash`), so an
 * agent whose definition says "no VFS" never carries a catalog wider than its
 * definition, whatever the pod is capable of.
 */
export function agentDeclaresVfs(agent: { storage?: ReadonlyArray<'user' | 'app'> } | undefined): boolean {
  const storage = agent?.storage;
  return storage === undefined || storage.length > 0;
}

/**
 * The agent section — composes runtime + platform features + deploy.
 *
 * Exported as a zod object so the top-level `GuueyJsonV1` schema (in
 * `./schema.ts`) can nest it. Static type via {@link GuueyAgent}.
 */
/**
 * The `agent.mcpServers` map alone — for consumers that resolve/lower the
 * servers SUBTREE without validating the whole snapshot (deploy-controller's
 * resolve-mcp): whole-snapshot strictness made lowering fail open on any
 * schema field the running consumer predates.
 */
export const McpServersSection = z.record(z.string().min(1), McpServerEntrySchema);

export const AgentSectionV1 = z.strictObject({
  // ── Deploy routing ──
  /**
   * Routing declaration for `guuey deploy`:
   *
   * - `'code'` — a worker-entry project: the CLI runs the package build
   *   (`corepack pnpm build` → `guuey.worker.js`), packs the project root,
   *   and the platform builds the runtime image from its own base image
   *   (code-mode `AgentDeployment`). Stamped by `@guuey/create-agentic-app`
   *   scaffolds so they route explicitly.
   * - `'declarative'` — no source to build; the CLI POSTs the guuey.json
   *   snapshot directly (nocode `AgentDeployment`, stock runtime pod).
   * - absent — the platform infers: declarative when the project has no
   *   Dockerfile (a root Dockerfile keeps the legacy user-image code path).
   */
  mode: z.enum(['code', 'declarative']).optional(),

  // ── Framework + runtime ──
  framework: z.enum(AGENT_FRAMEWORKS).optional(),
  /**
   * Graceful code-mode: a module (path relative to the project root, built
   * output) whose default export is the framework-native agent object or a
   * factory `(guuey: GuueyContext) => agent`. The platform host imports and
   * runs it — the dev writes zero harness code. Mutually exclusive with the
   * full-worker `worker` field (which wins when both are present).
   */
  entry: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  /**
   * Managed-LLM provider selector — only meaningful for
   * `framework: 'openai-agents-sdk'`, where OpenAI and OpenRouter share the
   * identical OpenAI wire and the Router must pick the upstream + platform key
   * at invoke time. `'openrouter'` routes managed traffic to OpenRouter;
   * absent or `'openai'` uses native OpenAI. Ignored for other frameworks
   * (claude → Anthropic, google-adk → Gemini are framework-determined).
   */
  modelProvider: z.enum(['openai', 'openrouter']).optional(),
  systemPrompt: SystemPromptSchema.optional(),
  /**
   * MCP servers the agent may call. **Merges on top of** the platform default
   * (`{ ggui: { kind: 'external', url: 'https://mcp.ggui.ai', transport: 'http' } }`,
   * guuey#24 option A) — see {@link effectiveMcpServers}. Omit the block to
   * inherit the default unchanged; declare `ggui` explicitly to override it;
   * declare `ggui: false` to opt out of it entirely.
   *
   * Each entry is a discriminated union on `kind`, or the literal `false`
   * (valid only under the `ggui` key):
   * - `'colocated'` — guuey-managed HTTP child inside the agent pod
   * - `'hosted'`    — guuey-hosted registry MCP (Starter+)
   * - `'external'`  — reached by URL (plain / federated / caller-forwarded /
   *                   third-party OAuth via `credential: 'oauth'`)
   */
  mcpServers: z
    .record(z.string().min(1), McpServerEntrySchema)
    .superRefine((servers, ctx) => {
      for (const [name, entry] of Object.entries(servers)) {
        if (entry === false && name !== 'ggui') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [name],
            message: `mcpServers.${name}: false is only valid for the "ggui" key (it opts out of the platform-default generative-UI server) — remove the "${name}" entry instead`,
          });
        }
      }
    })
    .optional(),
  tools: ToolGatesSchema.optional(),
  /**
   * Multi-mode agent (guuey#527) — ONE agent, per-mode prompt overlays on
   * the base `systemPrompt` + a per-mode tool SUBSET of the base allowlist.
   * THE AXIS: modes are the
   * AUDIENCE'S AUTH STATE — v1 recognizes exactly `guest` (website
   * visitors; the hire-a-rep mode) and `auth` (signed-in users; navigated
   * separately in studio). SELECTION is SERVER-DERIVED from the caller's
   * REAL auth state ({@link applyAgentMode}) — an anonymous caller
   * structurally cannot claim auth mode; the widget/SDK `mode` param is a
   * PIN within permission (authed may pin `guest` to preview-as-visitor;
   * a guest pinning `auth` clamps). `defaultMode` and per-mode `audience`
   * are v1-DEPRECATED (parseable, not consulted — derivation replaced
   * both); the grammar stays key-agnostic for future axes.
   *
   * Each mode: exactly one of `systemPromptAppend` (extend the base — the
   * common case) or `systemPrompt` (full replace); an optional `tools`
   * allowlist that must be a SUBSET of the base `agent.tools.allowlist`
   * (the write gate enforces it — a mode can only ever NARROW).
   */
  modes: ModesSchema.optional(),
  /** The mode a caller with no audience match resolves to (a declared mode key). */
  defaultMode: z.string().min(1).optional(),
  /**
   * Lifecycle hooks (guuey#1511 §8, `@guuey/hooks`) — moments the PLATFORM
   * detects and dispatches, never code inside the agent: `session.ended`
   * (the conversation went quiet) and `handoff.requested` (a visitor asked
   * for a person) in v1. Each event lists handlers: a prebuilt hook by name
   * (`{ use: 'email-reporter' }`), one MCP tool called directly
   * (`{ kind: 'tool', server, tool }`), or a dev-defined agent hook by its
   * `definitions` key. A NEW no-code rep starts with the email reporter's
   * end-of-conversation report ({@link newRepDefaultHooks}); the hand-off
   * mail needs no entry (the platform's notifier sends it whenever the
   * reporter is on). Omit the block to declare none. Optional both ways: a
   * `guuey.json` without it behaves exactly as before.
   */
  hooks: hooksSectionSchema.optional(),
  /**
   * The platform wrapper's SURFACE-FORMATTING section (guuey#531) —
   * default ON, opt-out only: a few invoke-constant lines telling the
   * model that guuey's chat surfaces render markdown (code fences +
   * inline code, autolinked bare URLs, native tables), so every builder
   * doesn't have to discover that independently. Set `false` for BYO
   * surfaces (`@guuey/agent-client` custom clients — SMS/voice/
   * plain-text) where markdown is not the contract. The exact text
   * lives at `@guuey/host` `SURFACE_FORMATTING_SECTION` and is
   * published verbatim in the docs — never tone/brand/behavior.
   */
  surfaceHints: z.boolean().optional(),
  runtime: RuntimeConfigSchema.optional(),
  /** Claude Agent SDK-specific knobs. Only read when `framework: 'claude-agent-sdk'`. */
  claude: ClaudeFrameworkConfigSchema.optional(),

  // ── Platform features (opt-in, sensible defaults) ──
  auth: AuthSchema.optional(),
  memory: MemorySchema.optional(),
  storage: StorageScopeSchema.optional(),
  profileAccess: ProfileAccessSchema.optional(),

  // ── Env + secrets ──
  /** Literal non-sensitive env vars baked into the pod at boot. */
  env: z.record(z.string().min(1), z.string()).optional(),
  /**
   * Names of the app secrets this agent's `mcpServers` headers reference as
   * `${env.NAME}`. A declared name is refused as a deploy-time placeholder;
   * declaring it does not choose which secrets the agent receives. Set a
   * secret's value under Secrets in the Guuey console (Settings → Deployment &
   * scaling): the CLI has no command for app secrets yet (`guuey mcp secrets`
   * is for hosted MCP servers), and `guuey env set` stores plain app
   * configuration. Which processes in the agent receive a secret, and when,
   * is listed at https://docs.guuey.com/concepts-byok/#the-custody-table.
   * Values are sealed at rest and every API returns names only, but once a
   * secret reaches the agent it may be readable by code and tools running
   * there, like any environment variable.
   */
  secrets: z.array(z.string().min(1)).optional(),

  // ── Invocation endpoint ──
  endpoint: EndpointConfigSchema.optional(),

  // ── Deploy ──
  deploy: DeploySchema.optional(),
}).superRefine((agent, ctx) => {
  // guuey#527 — the mode tool SUBSET rule, enforced at parse time (CLI
  // loader AND server both run this): a mode's tool allowlist may only
  // contain tools the BASE allowlist already permits. A mode narrows,
  // never widens — the one privilege-adjacent axis, closed here.
  if (agent.modes === undefined) return;
  const base = agent.tools?.allowlist;
  for (const [mode, def] of Object.entries(agent.modes)) {
    const modeAllow = def.tools?.allowlist;
    if (modeAllow === undefined) continue;
    for (const entry of modeAllow) {
      if (!baseAllowlistPermits(base, entry)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['modes', mode, 'tools', 'allowlist'],
          message: `mode "${mode}" allows tool "${entry}" which the base agent.tools.allowlist does not permit — a mode can only narrow the base tools, never widen them`,
        });
      }
    }
  }
  // A declared defaultMode must name a declared mode.
  if (agent.defaultMode !== undefined && agent.modes[agent.defaultMode] === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['defaultMode'],
      message: `defaultMode "${agent.defaultMode}" is not a declared mode (${Object.keys(agent.modes).join(', ') || 'none'})`,
    });
  }
});

/** Static TypeScript type derived from {@link AgentSectionV1}. */
export type GuueyAgent = z.infer<typeof AgentSectionV1>;

/**
 * A thinking directive the PLATFORM sets on one run. It is not a `guuey.json`
 * field: {@link AgentSectionV1} is strict, so a config carrying `thinking` is
 * refused at deploy. Only the runtime writes it, on a per-invoke snapshot.
 */
export interface RunThinking {
  type: 'disabled';
}

/**
 * The snapshot a worker runs one invoke on: the agent section plus the
 * platform's per-run directives. The host reads the snapshot without a schema,
 * so a host that predates a directive ignores it and the run keeps the model's
 * own behaviour. The Claude host applies `thinking` only on a model that takes
 * `thinking: disabled` (`rejectsDisabledThinking` in `./registry.ts`).
 */
export type RunSnapshot = GuueyAgent & {
  thinking?: RunThinking;
};

/** Single mcpServers entry type. */
export type GuueyAgentMcpServer = z.infer<typeof McpServerSchema>;

/** Tool-gate block type. */
export type GuueyAgentToolGates = z.infer<typeof ToolGatesSchema>;

/** Runtime-config block type. */
export type GuueyAgentRuntime = z.infer<typeof RuntimeConfigSchema>;

/** System-prompt shape (string or `{ file }`). */
export type GuueyAgentSystemPrompt = z.infer<typeof SystemPromptSchema>;

/** Endpoint config type. */
export type GuueyAgentEndpoint = z.infer<typeof EndpointConfigSchema>;

/** One declared mode's shape. */
export type GuueyAgentMode = z.infer<typeof ModeSchema>;

/** The agent's `hooks` block — `HooksSection` from `@guuey/hooks`. */
export type GuueyAgentHooks = z.infer<typeof hooksSectionSchema>;

/**
 * The hooks a NEW no-code rep starts with (guuey#1738): the email reporter's
 * end-of-conversation report, so a rep reports back what its visitors asked
 * from its first conversation on. Seeded into a rep's FIRST definition where
 * the rep is created (the platform app's new-rep deploy, the studio builder's
 * create page, the declarative scaffold; a creating path that does not seed
 * it yet is tracked, not implied) and never applied at runtime: an existing
 * rep keeps exactly what its owner chose, and a builder who turns the report
 * off stays off (an unset block and a cleared one look the same once stored,
 * so only creation can tell them apart). A fresh object per call — callers
 * spread it into the snapshot they build.
 */
export function newRepDefaultHooks(): GuueyAgentHooks {
  return { 'session.ended': [{ use: 'email-reporter' }] };
}

/** The v1 mode axis — the caller's REAL auth state, server-derived. */
export type ModeAudienceClass = 'guest' | 'auth';

/**
 * The pin that selects the connector mode (guuey#2651, the #2255 connector):
 * the narrowed agent a gateway forwards a signed-in end user's question to.
 * Honoured for an authenticated caller only, and only when the served mode
 * narrows ({@link connectorModeNarrows}).
 */
export const CONNECTOR_MODE = 'connector';

/** The result of {@link applyAgentMode} — the effective snapshot + provenance. */
export interface AppliedAgentMode {
  /** The snapshot to SERVE this invoke (a new object when a mode applied; the same reference otherwise). */
  agent: GuueyAgent;
  /** The mode key actually applied, or `null` when serving the bare base. */
  applied: string | null;
  /**
   * Present when the resolution took a non-obvious branch (all fail-soft).
   * The two `connector-*` reasons mean a `connector` pin was NOT honoured and
   * the caller's audience mode was served instead (guuey#2651).
   * 'connector-not-narrowed' also covers a connector mode that cannot be
   * served at all (a `{ file }` prompt, unusable at serve time), since
   * nothing then narrows.
   */
  fallback?: 'unknown-mode' | 'pin-clamped' | 'auth-undeclared' | 'connector-undeclared' | 'connector-not-narrowed';
}

/**
 * Resolve + apply one invoke's agent mode (guuey#527/#566 — the guest/auth
 * axis: guest mode vs auth mode is the definition).
 *
 * SELECTION is SERVER-DERIVED: `audience` is the caller's REAL auth state
 * (the pod maps anonymous → 'guest', authenticated → 'auth') — never a
 * client claim. The `pin` (the widget/SDK `mode` param) may only choose
 * WITHIN permission: an authed caller may pin 'guest' (preview-as-visitor);
 * a guest pinning 'auth' is CLAMPED to guest ('pin-clamped'), and an
 * unrecognized pin key is ignored ('unknown-mode') — fail-soft always, an
 * embed never breaks.
 *
 * The `connector` pin ({@link CONNECTOR_MODE}, guuey#2651) is honoured for
 * an authenticated caller only, and only when the served connector mode
 * narrows ({@link connectorModeNarrows}). A guest pinning it is clamped
 * ('pin-clamped'). An undeclared connector mode ('connector-undeclared') or
 * one that does not narrow ('connector-not-narrowed') serves the caller's
 * 'auth' mode instead, never a widened connector turn.
 *
 * Fallback chain: the selected key's def; an undeclared 'auth' falls to
 * 'guest''s def ('auth-undeclared' — an app that only configures the
 * visitor rep serves everyone that rep, which IS hire-a-rep); still
 * nothing → base. `defaultMode` is deprecated and not consulted.
 *
 * Application (unchanged from the first cut, test-pinned): `systemPrompt`
 * REPLACES the base; `systemPromptAppend` = base + "\n\n" + append; an
 * EMPTY def serves the base by SAME REFERENCE (callers detect no-override
 * by identity); `tools` replaces with the write-gate-proven subset; a
 * `{ file }` prompt is unusable at serve time → base. Pure — never
 * mutates inputs.
 */
export function applyAgentMode(
  agent: GuueyAgent,
  pin: string | undefined,
  audience: ModeAudienceClass,
): AppliedAgentMode {
  const modes = agent.modes;
  if (modes === undefined) return { agent, applied: null };

  // ── The connector pin (guuey#2651): signed-in only, and only a mode that narrows ──
  if (pin === CONNECTOR_MODE) {
    if (audience === 'guest') return resolveAudienceMode(agent, modes, 'guest', 'pin-clamped');
    const def = modes[CONNECTOR_MODE];
    if (def === undefined) return resolveAudienceMode(agent, modes, 'auth', 'connector-undeclared');
    const served = applyModeDef(agent, CONNECTOR_MODE, def);
    if (served.applied !== null && connectorModeNarrows(agent, served.agent)) return served;
    return resolveAudienceMode(agent, modes, 'auth', 'connector-not-narrowed');
  }

  // ── Selection: derived, then the pin within permission ──────────────
  let fallback: AppliedAgentMode['fallback'];
  let selected: ModeAudienceClass = audience;
  if (pin !== undefined && pin !== audience) {
    if (pin !== 'guest' && pin !== 'auth') {
      fallback = 'unknown-mode'; // ignored; pure derivation stands
    } else if (pin === 'auth' && audience === 'guest') {
      fallback = 'pin-clamped'; // a guest cannot claim auth mode
    } else {
      selected = pin; // authed pinning 'guest' — preview-as-visitor
    }
  }
  return resolveAudienceMode(agent, modes, selected, fallback);
}

/** The fallback chain for an audience mode: selected → guest (for 'auth') → base. */
function resolveAudienceMode(
  agent: GuueyAgent,
  modes: NonNullable<GuueyAgent['modes']>,
  selected: ModeAudienceClass,
  fallback: AppliedAgentMode['fallback'],
): AppliedAgentMode {
  let key: string = selected;
  let def = modes[selected];
  if (def === undefined && selected === 'auth') {
    def = modes['guest'];
    if (def !== undefined) {
      key = 'guest';
      fallback = fallback ?? 'auth-undeclared';
    }
  }
  const served = def === undefined ? { agent, applied: null } : applyModeDef(agent, key, def);
  return { ...served, ...(fallback !== undefined ? { fallback } : {}) };
}

/**
 * Apply one mode's def to the base (unchanged from the first cut,
 * test-pinned). An EMPTY def (legal — "at most one") IS the base: same
 * reference out, so callers can cheaply detect "nothing to override" by
 * identity. A `{ file }` prompt is unusable at serve time → the base, with
 * `applied: null`.
 */
function applyModeDef(
  agent: GuueyAgent,
  key: string,
  def: GuueyAgentMode,
): { agent: GuueyAgent; applied: string | null } {
  if (def.systemPrompt === undefined && def.systemPromptAppend === undefined && def.tools === undefined) {
    return { agent, applied: key };
  }
  const basePrompt = typeof agent.systemPrompt === 'string' ? agent.systemPrompt : undefined;
  let systemPrompt = agent.systemPrompt;
  if (typeof def.systemPrompt === 'string') {
    systemPrompt = def.systemPrompt;
  } else if (typeof def.systemPromptAppend === 'string') {
    systemPrompt =
      basePrompt !== undefined ? `${basePrompt}\n\n${def.systemPromptAppend}` : def.systemPromptAppend;
  } else if (def.systemPrompt !== undefined || def.systemPromptAppend !== undefined) {
    return { agent, applied: null };
  }
  return {
    agent: {
      ...agent,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(def.tools !== undefined ? { tools: modeToolGates(agent.tools, def.tools) } : {}),
    },
    applied: key,
  };
}

/**
 * Does a connector mode, AS SERVED, narrow the agent enough to be applied
 * (guuey#2651; #2255 §4.3)? The one rule: {@link applyAgentMode} calls it for
 * the `connector` pin, and the gateway's toolless check (#2262 L4) composes
 * it. `served` is the snapshot after the mode's def is applied, so its tools
 * already carry #2268's inheritance (a mode with no allowlist keeps the
 * base's; the denylists are unioned). All of:
 *
 * - no `claude.permissions.mode` is pinned (under a pinned mode an old host
 *   installs no tool check, so an allowlist is advisory there);
 * - the served denylist carries {@link BUILTINS_ENTRY}, so the file tools and
 *   `Bash` are gone;
 * - the served allowlist is exactly `["@none"]` ({@link declaresNoTools}),
 *   or is non-empty with every entry a single tool or a bare name — no
 *   `"<server>.*"`, no `"*"` — that the base allowlist permits
 *   ({@link baseAllowlistPermits}).
 *
 * Fail closed: a connector mode that does not narrow is never served as one.
 * It is NOT a parse rule, so a stored config with such a mode still loads.
 */
export function connectorModeNarrows(base: GuueyAgent, served: GuueyAgent): boolean {
  if (base.claude?.permissions?.mode !== undefined) return false;
  const gates = served.tools;
  if (!(gates?.denylist ?? []).some((entry) => entry.trim() === BUILTINS_ENTRY)) return false;
  if (declaresNoTools(gates)) return true;
  const allowlist = gates?.allowlist ?? [];
  if (allowlist.length === 0) return false;
  return allowlist.every((raw) => {
    const entry = raw.trim();
    const parsed = parseToolGateEntry(entry);
    if ('error' in parsed || parsed.kind === 'server-all') return false;
    if (parsed.kind === 'bare' && (parsed.tool === '*' || parsed.tool.startsWith('@'))) return false;
    return baseAllowlistPermits(base.tools?.allowlist, entry);
  });
}

/**
 * A mode's tools block as served (guuey#2268). A mode narrows, never widens
 * (the guuey#527 subset rule): a mode block that names no `allowlist` keeps
 * the base's, so a mode that only adds a `denylist` (or is `tools: {}`)
 * subtracts from the base's tools. A mode `allowlist` replaces the base's as
 * before (the subset rule already holds it inside the base). An EMPTY mode
 * `allowlist` inherits the base's as well when the base has one. The served
 * `denylist` is the union of the base's and the mode's, so a mode cannot
 * re-allow a tool the base denies.
 */
function modeToolGates(
  base: GuueyAgentToolGates | undefined,
  mode: GuueyAgentToolGates,
): GuueyAgentToolGates {
  const allowlist = mode.allowlist?.length ? mode.allowlist : (base?.allowlist ?? mode.allowlist);
  const denied = [...(base?.denylist ?? []), ...(mode.denylist ?? [])];
  const denylist = denied.length > 0 ? [...new Set(denied)] : undefined;
  return {
    ...mode,
    ...(allowlist !== undefined ? { allowlist } : {}),
    ...(denylist !== undefined ? { denylist } : {}),
  };
}

/** Deploy config type. */
export type GuueyAgentDeploy = z.infer<typeof DeploySchema>;

// ── No-literal-secrets validation (deploy-time contract enforcement) ──────────
//
// The schema (McpServerSchema JSDoc) requires secrets in `mcpServers[].headers`
// be referenced via `${env.NAME}` (declared in `agent.secrets`), never literal-
// inlined — otherwise the secret rides into the pod's `NOCODE_CONFIG_JSON` env
// var as plaintext (which the B6.3 secretKeyRef hardening cannot protect, since
// it's embedded in the config JSON, not a discrete env var). Nothing enforced
// this at deploy time; `validateNoLiteralSecrets` does.

/**
 * Header names that carry credentials. A value here that is a bare literal (no
 * `${env.NAME}` reference) is almost certainly a baked credential. Lowercased
 * for case-insensitive matching. Deliberately focused on unambiguous auth
 * headers — generic-shaped secrets in ANY header are caught separately by
 * {@link SECRET_SHAPE_PATTERNS} (so we don't false-positive on, e.g., `Cookie`).
 */
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'x-authorization',
  'api-key',
  'api_key',
  'apikey',
]);

/**
 * Secret-shaped literal patterns — NAMED prefixes only, deliberately NOT
 * generic entropy/length heuristics (those false-positive on legit long IDs).
 * Applied to the header value AFTER stripping `${env.NAME}` references, so a
 * ref-based value like `Bearer ${env.TOKEN}` never trips them.
 */
const SECRET_SHAPE_PATTERNS: readonly RegExp[] = [
  /sk-ant-/, // Anthropic
  /\bsk-[A-Za-z0-9]{20,}/, // OpenAI-style sk- keys
  /\bsk_(live|test)_[A-Za-z0-9]{16,}/, // Stripe secret keys
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bASIA[0-9A-Z]{16}\b/, // AWS temp access key id
  /\bghp_[A-Za-z0-9]{20,}/, // GitHub PAT
  /\bgho_[A-Za-z0-9]{20,}/, // GitHub OAuth
  /\bgithub_pat_[A-Za-z0-9_]{20,}/, // GitHub fine-grained PAT
  /\bxox[baprs]-[0-9A-Za-z-]{10,}/, // Slack
  /\bglpat-[A-Za-z0-9_-]{16,}/, // GitLab PAT
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT (3 b64url segments)
];

/**
 * Is a header name credential-bearing? The explicit set plus low-false-positive
 * NAME signals (a custom `X-Auth-*` / `*-secret` / `*-password` header is almost
 * certainly a credential). Deliberately NOT bare `key`/`token` (benign uses:
 * `Idempotency-Key`, `X-Request-Token`). Fully-opaque secrets in an
 * arbitrarily-named header still slip layer 2 — that's undetectable without
 * false-positives, so it stays best-effort (a lint, not a guarantee).
 */
function isSensitiveHeaderName(name: string): boolean {
  const n = name.toLowerCase();
  if (SENSITIVE_HEADER_NAMES.has(n)) return true;
  if (/(^|[-_])auth(orization)?([-_]|$)/.test(n)) return true; // x-auth-*, *-auth-token
  if (/(^|[-_])api[-_]?key([-_]|$)/.test(n)) return true; // x-api-key variants
  return /(secret|credential|password|passwd)/.test(n);
}

/** Non-secret auth scheme words that may legitimately stand before an `${env.NAME}` ref. */
const AUTH_SCHEME_WORDS = /\b(bearer|basic|token|digest|negotiate)\b/gi;

const ENV_REF_GLOBAL = /\$\{env\.[A-Za-z_][A-Za-z0-9_]*\}/g;
const HAS_ENV_REF = /\$\{env\.[A-Za-z_][A-Za-z0-9_]*\}/;

/**
 * Validate that no `mcpServers[*].headers` value carries a LITERAL secret.
 * Returns a list of human-readable violation messages (empty = clean).
 *
 * Two layers:
 *  1. Strip `${env.NAME}` refs from each value, then match the literal
 *     remainder against {@link SECRET_SHAPE_PATTERNS} → a baked secret in ANY
 *     header (e.g. `Authorization: Bearer sk-ant-...`).
 *  2. For {@link SENSITIVE_HEADER_NAMES}, a value with NO `${env.NAME}` ref and
 *     a non-trivial literal (after removing scheme words) → a baked credential
 *     (e.g. `X-API-Key: abc123`, `Authorization: Basic <base64>`).
 *
 * Legit ref-based values (`Authorization: Bearer ${env.TOKEN}`,
 * `X-API-Key: ${env.KEY}`) and non-secret literals (`Content-Type`) pass.
 */
export function validateNoLiteralSecrets(
  agent: GuueyAgent | undefined,
): string[] {
  const violations: string[] = [];
  const servers = agent?.mcpServers;
  if (!servers) return violations;

  for (const [serverName, server] of declaredServerEntries(servers)) {
    // Only the `external` union arm carries a `headers` field.
    const headers = 'headers' in server ? server.headers : undefined;
    if (!headers) continue;
    for (const [headerName, rawValue] of Object.entries(headers)) {
      const value = String(rawValue);
      const literalRemainder = value.replace(ENV_REF_GLOBAL, '');

      // (1) secret-shaped literal anywhere in the non-ref text.
      if (SECRET_SHAPE_PATTERNS.some((re) => re.test(literalRemainder))) {
        violations.push(
          `mcpServers.${serverName}.headers.${headerName}: contains a literal secret — reference it as \${env.NAME}, declare the name in agent.secrets and set the value as an app secret in the Guuey console`,
        );
        continue;
      }

      // (2) sensitive header with a fully-literal (no-ref) credential value.
      if (isSensitiveHeaderName(headerName) && !HAS_ENV_REF.test(value)) {
        const bare = literalRemainder.replace(AUTH_SCHEME_WORDS, '').trim();
        if (bare.length > 0) {
          violations.push(
            `mcpServers.${serverName}.headers.${headerName}: sensitive header must reference a secret as \${env.NAME} (declared in agent.secrets, its value set as an app secret in the Guuey console), not a literal value`,
          );
        }
      }
    }
  }
  return violations;
}

// ── No-invalid-colocated-names validation (deploy-time contract enforcement) ──
//
// `agent.mcpServers`' key is schema-typed only `z.string().min(1)` — any
// non-empty string parses. But at pod boot, `lowerColocated` composes the
// KEY (not just `source`) into `colocatedResourceUrl(appId, name)`, which
// THROWS for anything outside `/^[A-Za-z0-9_-]+$/` (see `./colocated.ts`).
// An invalid colocated name therefore parses fine client-side and only
// fails once the pod is already booting, as an unactionable
// `POD_FATAL_BOOT_ERROR` crash-loop. `validateColocatedServerNames` is the
// deploy-time pre-flight that catches it first — mirrors
// `validateNoLiteralSecrets`'s shape (explicit lint, called by
// `@guuey/cli`'s `commands/deploy.ts` right before upload).

/**
 * Validate that every `kind: 'colocated'` entry's NAME (the `mcpServers`
 * map key) is safe to compose into `colocatedResourceUrl` — i.e. passes
 * {@link isValidColocatedServerName} (from `./colocated.ts`, the single
 * source of truth for the rule). Returns a list of human-readable
 * violation messages (empty = clean).
 */
export function validateColocatedServerNames(
  agent: GuueyAgent | undefined,
): string[] {
  const violations: string[] = [];
  const servers = agent?.mcpServers;
  if (!servers) return violations;

  for (const [name, server] of declaredServerEntries(servers)) {
    if (server.kind === 'colocated' && !isValidColocatedServerName(name)) {
      violations.push(
        `colocated MCP server name "${name}" is invalid — use only letters, digits, hyphen, underscore (it becomes part of a URL and a storage scope)`,
      );
    }
  }
  return violations;
}

// ── Reserved platform MCP server names (deploy-time reservation) ────────────
//
// Some `mcpServers` map keys are OWNED by the platform: the runtime splices a
// platform-managed entry under them (memmcp — the auto-injected memory MCP is
// spliced under `guuey-memory` for authenticated invokes; see
// `nocode-runtime/src/run-seam.ts` + `boot-colocated.ts`). A builder that
// declares a server under a reserved key would (a) boot as builder code under
// the same key the platform child owns, and (b) be silently REPLACED by the
// platform entry at invoke time. `validateReservedServerNames` is the
// synchronous deploy-time pre-flight that rejects it with a fast, actionable
// 400 — the primary guard; the run-seam collision guard is defense-in-depth for
// stale pre-validator snapshots. Single source of the reserved literal: this
// module. The boot/splice layer (`boot-colocated.ts`) imports it from here.

/**
 * The reserved colocated key the auto-injected memory MCP is booted + spliced
 * under (memmcp). NEVER builder-declarable — the memory child's own server
 * advertises this same name and its aud is `colocatedResourceUrl(appId, this)`.
 */
export const RESERVED_MEMORY_SERVER_NAME = 'guuey-memory';

/**
 * The reserved name of the builder's read of an end user's memory (guuey#3404): the audience a memory-read token is
 * minted for is `colocatedResourceUrl(appId, this)`. Not {@link RESERVED_MEMORY_SERVER_NAME}, which is the memory MCP's
 * own audience, and not `memory`, which a builder's own colocated server may already use. The ONE source of the
 * literal: the mint, the pod's verifier and cliApi's read handler import it. It joins
 * {@link RESERVED_PLATFORM_NAMES}, so a newly written document may not declare a server under it.
 */
export const RESERVED_MEMORY_READ_NAME = 'guuey-memory-read';

/**
 * The reserved colocated key the auto-injected cross-app profile MCP is
 * booted + spliced under (profile T1+). NEVER builder-declarable — mirrors
 * {@link RESERVED_MEMORY_SERVER_NAME}'s reservation for the same reason: a
 * builder-declared server under this key would be silently replaced by the
 * platform entry at invoke time.
 */
export const RESERVED_PROFILE_SERVER_NAME = 'guuey-profile';

/**
 * The reserved colocated key the auto-injected human-handoff MCP is booted +
 * spliced under (guuey#552, spec 2026-08-31-human-handoff-v1-design.md).
 * NEVER builder-declarable — mirrors {@link RESERVED_MEMORY_SERVER_NAME}'s
 * reservation for the same reason; the handoff child's own server advertises
 * this name and its aud is `colocatedResourceUrl(appId, this)`.
 */
export const RESERVED_HANDOFF_SERVER_NAME = 'guuey-handoff';

/**
 * Every `mcpServers` map key the platform reserves. Extensible — one entry
 * today ({@link RESERVED_MEMORY_SERVER_NAME}); future platform-injected
 * servers add their key here and inherit the deploy-time rejection for free.
 */
export const RESERVED_MCP_SERVER_NAMES: readonly string[] = [
  RESERVED_MEMORY_SERVER_NAME,
  RESERVED_PROFILE_SERVER_NAME,
  RESERVED_HANDOFF_SERVER_NAME,
];

/**
 * Names the platform uses itself, with no server spliced under them
 * (`guuey-media`, and {@link RESERVED_MEMORY_READ_NAME}). A newly written document may not declare a server under one
 * ({@link validateReservedPlatformNames}). Kept apart from
 * {@link RESERVED_MCP_SERVER_NAMES} because there is no server behind it: the
 * tool-gate grammar ({@link toolGateServerNames}) never names it, and nothing
 * is spliced.
 */
export const RESERVED_PLATFORM_NAMES = ['guuey-media', RESERVED_MEMORY_READ_NAME] as const;

/**
 * Validate that no `agent.mcpServers` entry uses a platform-RESERVED name
 * ({@link RESERVED_MCP_SERVER_NAMES}) — regardless of `kind` (the key is
 * reserved, not just one hosting mode; a builder must not shadow it as
 * `colocated`, `external`, or anything else). Returns a list of human-readable
 * violation messages (empty = clean), one per reserved entry. Mirrors
 * {@link validateColocatedServerNames}'s shape.
 */
export function validateReservedServerNames(
  agent: GuueyAgent | undefined,
): string[] {
  const violations: string[] = [];
  const servers = agent?.mcpServers;
  if (!servers) return violations;

  for (const name of Object.keys(servers)) {
    if (RESERVED_MCP_SERVER_NAMES.includes(name)) {
      violations.push(
        `MCP server "${name}": that name is reserved by the platform (an auto-injected server uses it) — rename this server.`,
      );
    }
  }
  return violations;
}

/**
 * Validate that no `agent.mcpServers` entry uses a reserved platform name
 * ({@link RESERVED_PLATFORM_NAMES}), regardless of `kind`. Same issue shape as
 * {@link validateReservedServerNames}. Apply it to a NEWLY written document
 * only: a stored one that already declares such a key must keep loading (a
 * reader drops the key instead of refusing the document).
 */
export function validateReservedPlatformNames(
  agent: GuueyAgent | undefined,
): string[] {
  const reserved: readonly string[] = RESERVED_PLATFORM_NAMES;
  return Object.keys(agent?.mcpServers ?? {})
    .filter((name) => reserved.includes(name))
    .map((name) => `MCP server "${name}": that name is reserved by the platform — rename this server.`);
}

// ── Caller-credential transport (deploy-time contract enforcement) ─────────
//
// A `credential: 'caller'` entry carries the end user's own IdP bearer to the
// builder's server on every call, so its `url` must be `https://`.
// `validateCallerCredentialHttps` refuses anything else at deploy (the CLI
// before upload; the cliApi deploy door and reconcile on a newly submitted
// document). It is a write-path lint only, NOT a schema rule, so a stored
// definition always loads.

/**
 * Validate that every `credential: 'caller'` entry's `url` is `https://`
 * (scheme compared case-insensitively; a `${platform.<fact>}` host is fine,
 * the scheme stays literal). Run it on the document AFTER `${env.NAME}`
 * resolution — an unresolved placeholder is not an `https://` URL and is
 * refused. Returns a list of human-readable violation messages (empty =
 * clean), one per offending entry, each naming the server key.
 */
export function validateCallerCredentialHttps(
  agent: Pick<GuueyAgent, 'mcpServers'> | undefined,
): string[] {
  const violations: string[] = [];
  const servers = agent?.mcpServers;
  if (!servers) return violations;

  for (const [name, server] of declaredServerEntries(servers)) {
    if (server.kind !== 'external' || server.credential !== 'caller') continue;
    if (!/^https:\/\//i.test(server.url)) {
      violations.push(
        `mcpServers.${name}: credential: "caller" requires an https:// url — the user's bearer would travel in cleartext`,
      );
    }
  }
  return violations;
}

// ── Federated resource URL (deploy-time contract enforcement) ───────────────
//
// A `federate: true` entry gets a per-invoke token minted for its resource
// (`mcpResourceUrl` when set, else `url`), and the mint accepts only an
// `https://` resource ending in `/` that names the server the entry dials.
// Any other shape fails the mint at turn time, so
// `validateFederateResourceUrl` refuses it at deploy instead (the
// CLI before upload; the cliApi deploy door and reconcile on a newly
// submitted document). A write-path lint only, NOT a schema rule: a stored
// definition always loads.

/**
 * Whether a `federate: true` external entry can be minted for: a ggui render
 * server always can (it mints for its own app address); any other needs its
 * resource (`mcpResourceUrl`, else `url`) to be an `https://` url ending in
 * `/`. The one predicate behind {@link validateFederateResourceUrl}, exported
 * so a form can refuse the same shape before submit.
 */
export function isMintableFederateResource(entry: { url: string; mcpResourceUrl?: string }): boolean {
  if (isGguiRenderUrl(entry.url)) return true;
  return /^https:\/\/.+\/$/.test(entry.mcpResourceUrl ?? entry.url);
}

/**
 * Whether a `federate: true` external entry's minted resource names the server
 * it dials. When `mcpResourceUrl` is set, it must share `url`'s origin, carry no
 * query or fragment, and `url`'s path must sit under its path at a segment
 * boundary: the same path, the same path without its trailing `/`, or a path
 * that continues past it (RFC 9728: resource `https://mcp.example.com/` for
 * `https://mcp.example.com/mcp/`). An entry without `mcpResourceUrl` mints for
 * `url` itself and always passes. The one predicate behind the second check of
 * {@link validateFederateResourceUrl}.
 */
export function federateResourceCoversDial(entry: { url: string; mcpResourceUrl?: string }): boolean {
  if (entry.mcpResourceUrl === undefined) return true;
  if (!URL.canParse(entry.mcpResourceUrl) || !URL.canParse(entry.url)) return false;
  const resource = new URL(entry.mcpResourceUrl);
  const dial = new URL(entry.url);
  if (resource.origin !== dial.origin || resource.search !== '' || resource.hash !== '') return false;
  const base = resource.pathname.endsWith('/') ? resource.pathname : `${resource.pathname}/`;
  return dial.pathname === base.slice(0, -1) || dial.pathname.startsWith(base);
}

/**
 * Validate that every `federate: true` external entry is
 * {@link isMintableFederateResource} and {@link federateResourceCoversDial}.
 * Run it on the document AFTER `${env.NAME}` resolution. Returns one
 * human-readable violation per failed check, each naming the server key
 * (empty = clean).
 */
export function validateFederateResourceUrl(
  agent: Pick<GuueyAgent, 'mcpServers'> | undefined,
): string[] {
  const violations: string[] = [];
  const servers = agent?.mcpServers;
  if (!servers) return violations;

  for (const [name, server] of declaredServerEntries(servers)) {
    if (server.kind !== 'external' || server.federate !== true) continue;
    if (!isMintableFederateResource(server)) {
      violations.push(
        `mcpServers.${name}: "federate": true needs an https:// url ending in "/" (for example "https://mcp.example.com/mcp/") — the token is minted for exactly that resource, and any other shape fails every turn`,
      );
    }
    if (!federateResourceCoversDial(server)) {
      violations.push(
        `mcpServers.${name}: "mcpResourceUrl" must name the server this entry dials: the same origin as "url", no query or fragment, and "url"'s path under its path (for example "https://mcp.example.com/" for "https://mcp.example.com/mcp/")`,
      );
    }
  }
  return violations;
}

// ── Tool-gate grammar (guuey#234) ────────────────────────────────────────────
//
// `agent.tools.{allowlist,denylist}` entries are schema-typed only
// `z.string().min(1)`. Before #234 the Claude host passed the allowlist
// VERBATIM into the SDK's `allowedTools` (which speaks `mcp__<server>__<tool>`)
// and nothing consumed the denylist at all — so the documented `<server>.<tool>`
// grammar was inert, and a mis-spelled entry could only surface at turn time,
// where an unrecognized name on a headless pod means an interactive permission
// prompt nobody answers. `parseToolGateEntry` is the ONE grammar (config side);
// `validateToolGates` is the deploy-time pre-flight (mirrors
// `validateReservedServerNames`'s shape — called by `@guuey/cli`'s
// `commands/deploy.ts` and, authoritatively, the cliApi deploy handler); the
// host translates the parsed shape into its framework's own tool names.

/** One parsed `tools.allowlist` / `tools.denylist` entry. */
export type ToolGateEntry =
  /** `"<server>.<tool>"` — one tool of one server. */
  | { kind: 'server-tool'; server: string; tool: string }
  /** `"<server>.*"` — every tool of one server. */
  | { kind: 'server-all'; server: string }
  /** `"<tool>"` — that tool on every connected server (and the built-in of that name). */
  | { kind: 'bare'; tool: string };

/**
 * The framework-internal MCP tool-name prefix (Claude Agent SDK:
 * `mcp__<server>__<tool>`). Rejected in config — builders write the
 * `<server>.<tool>` grammar; the host translates.
 */
const SDK_INTERNAL_TOOL_PREFIX = /^mcp__/;

/**
 * The whole entry `"*"`. The deploy gate accepts it today, so stored
 * definitions carry it. The parser returns it as a bare entry named `*`, and
 * the tool gate (`tool-gates.ts`, rule 7) reads it by its own rule, never as
 * a tool name: in an allowlist every tool, in a denylist no MCP tool.
 */
export const EVERY_TOOL_ENTRY = '*';

/** The two places a `*` is valid, as every refusal of a misplaced one words them. */
const WILDCARD_PLACES = `"*" is only valid as the whole entry ("${EVERY_TOOL_ENTRY}") or as the whole tool part ("<server>.*")`;

/**
 * A `*` outside its two valid places: the whole entry ({@link EVERY_TOOL_ENTRY})
 * and the whole tool part (`"<server>.*"`). Covers a bare entry with a `*`
 * (`"delete_*"`, `"**"`) and a dotted entry with a `*` in its server name and
 * none inside its tool part (`"*.*"`, `"S*.a"`). Returns the reason, plus the
 * server part of a dotted entry, or `undefined` for an entry with no such `*`.
 *
 * The deploy gate accepted these until guuey#2585, so a stored definition may
 * carry one. {@link parseToolGateEntry} reads one as malformed, so the tool
 * gate never matches it; {@link validateToolGates}, which also runs on stored
 * snapshots, lets one through; {@link validateSubmittedToolGates} refuses one
 * a submitted document adds. A `*` inside a dotted entry's tool part
 * (`"S.cre*"`) is not one of these: the deploy gate has always refused it.
 */
function misplacedWildcard(entry: string): { reason: string; server: string | undefined } | undefined {
  if (entry === EVERY_TOOL_ENTRY || !entry.includes('*')) return undefined;
  const dot = entry.indexOf('.');
  if (dot === -1) {
    return { reason: `"${entry}": ${WILDCARD_PLACES}, never inside a bare tool name`, server: undefined };
  }
  const server = entry.slice(0, dot);
  const tool = entry.slice(dot + 1);
  if (server.length === 0 || tool.length === 0 || !server.includes('*')) return undefined;
  if (tool !== '*' && tool.includes('*')) return undefined;
  return { reason: `"${entry}": ${WILDCARD_PLACES}, never in the server name`, server };
}

/**
 * Parse one tool-gate entry per the {@link ToolGatesSchema} grammar. Returns
 * the parsed shape, or a human-readable reason string when the entry is
 * malformed (never throws — callers decide whether to reject or report).
 *
 * `*` is valid in exactly two places: as the whole tool part (`"<server>.*"`)
 * and as the whole entry ({@link EVERY_TOOL_ENTRY}). Anywhere else the entry
 * is malformed. A framework can read `*` as a glob (the Claude Agent SDK reads
 * `mcp__*` and `mcp__<server>__*` as wildcards), so `"*.*"` or `"delete_*"`
 * would mean "every tool" or "every tool starting with delete_" on one
 * framework and a literal name on another. The tool gate reads one as
 * unreadable; the deploy gate refuses one a submitted document adds
 * ({@link misplacedWildcard}).
 */
export function parseToolGateEntry(raw: string): ToolGateEntry | { error: string } {
  const entry = raw.trim();
  if (entry.length === 0) return { error: 'empty entry' };
  if (SDK_INTERNAL_TOOL_PREFIX.test(entry)) {
    return {
      error: `"${entry}" uses the framework-internal spelling — write "<server>.<tool>" (or "<server>.*", or a bare tool name) instead`,
    };
  }
  if (entry === EVERY_TOOL_ENTRY) return { kind: 'bare', tool: entry };
  const misplaced = misplacedWildcard(entry);
  if (misplaced !== undefined) return { error: misplaced.reason };
  const dot = entry.indexOf('.');
  if (dot === -1) return { kind: 'bare', tool: entry };
  const server = entry.slice(0, dot);
  const tool = entry.slice(dot + 1);
  if (server.length === 0) return { error: `"${entry}" has an empty server name before the dot` };
  if (tool.length === 0) return { error: `"${entry}" has an empty tool name after the dot` };
  if (tool === '*') return { kind: 'server-all', server };
  if (tool.includes('*')) {
    return { error: `"${entry}": wildcards are only valid as the whole tool part ("${server}.*")` };
  }
  return { kind: 'server-tool', server, tool };
}

/**
 * The server names a tool-gate entry may qualify with: every EFFECTIVE server
 * (declared map with the platform default seeded and `ggui: false` honoured —
 * {@link effectiveMcpServers}) plus the platform-injected reserved servers
 * ({@link RESERVED_MCP_SERVER_NAMES}: memory / profile, spliced at invoke time
 * for authenticated callers).
 */
export function toolGateServerNames(
  agent: Pick<GuueyAgent, 'mcpServers'> | undefined,
  opts: SeedOptions = {},
): string[] {
  return [
    ...Object.keys(effectiveMcpServers(agent?.mcpServers, opts)),
    ...RESERVED_MCP_SERVER_NAMES,
  ];
}

/**
 * Validate `agent.tools.allowlist` / `agent.tools.denylist` at deploy time
 * (guuey#234). Every entry must parse per {@link parseToolGateEntry}, and a
 * server-qualified entry must name a server this agent connects
 * ({@link toolGateServerNames}). Returns a list of human-readable violation
 * messages (empty = clean). Tool-level existence against a server's live
 * manifest is NOT checked here (a hosted server's tool set is only known once
 * it is connected) — that is why the host DENIES an unlisted pick at turn time
 * instead of prompting.
 *
 * It runs on every snapshot, stored ones included (a redeploy or a rollback
 * re-serves the stored definition), so it refuses only what the deploy gate
 * has always refused. A misplaced `*` ({@link misplacedWildcard}) is let
 * through here, its server still checked as before;
 * {@link validateSubmittedToolGates} refuses one a submitted document adds.
 */
export function validateToolGates(agent: GuueyAgent | undefined, opts: SeedOptions = {}): string[] {
  const violations: string[] = [];
  const gates = agent?.tools;
  if (!gates) return violations;
  const known = new Set(toolGateServerNames(agent, opts));
  for (const list of ['allowlist', 'denylist'] as const) {
    for (const raw of gates[list] ?? []) {
      const misplaced = misplacedWildcard(raw.trim());
      if (misplaced !== undefined) {
        if (misplaced.server !== undefined && !known.has(misplaced.server)) {
          violations.push(`tools.${list}: ${unknownServer(raw, misplaced.server)} or use one of: ${[...known].join(', ')}`);
        }
        continue;
      }
      const parsed = parseToolGateEntry(raw);
      if ('error' in parsed) {
        violations.push(`tools.${list}: ${parsed.error}`);
        continue;
      }
      if (parsed.kind !== 'bare' && !known.has(parsed.server)) {
        violations.push(`tools.${list}: ${unknownServer(raw, parsed.server)} or use one of: ${[...known].join(', ')}`);
      }
    }
  }
  return violations;
}

/** The `"@builtins"` refusal (guuey#2651), worded the same everywhere; guuey#2652 deletes it. */
function builtinsNotYetAccepted(): string {
  return (
    `"${BUILTINS_ENTRY}" is not accepted yet: some runtimes would read it as a tool name and keep the file ` +
    `tools. Deny-list them by name until it is (guuey#2652): ${BUILTIN_TOOLS.map((tool) => `"${tool}"`).join(', ')}`
  );
}

/** An entry naming a server the agent does not connect, worded the same everywhere. */
function unknownServer(raw: string, server: string): string {
  return `"${raw}" names MCP server "${server}", which this agent does not connect — declare it under mcpServers`;
}

/**
 * The tool-gate entry refusals that apply only to a document submitted NOW
 * (guuey#2585), on the base `agent.tools` and on every `agent.modes.<mode>.tools`:
 *
 * - a misplaced `*` ({@link misplacedWildcard}: `"delete_*"`, `"*.*"`,
 *   `"S*.a"`) on the base or in a mode;
 * - in a mode's lists, every entry {@link validateToolGates} would refuse on
 *   the base: a malformed entry, or a server-qualified entry naming a server
 *   this agent does not connect;
 * - a `"@builtins"` entry ({@link BUILTINS_ENTRY}, guuey#2651) on the base or
 *   in a mode, in either list. A runtime from before guuey#2651 reads it as a
 *   bare tool name, denying only a tool literally named "@builtins" and
 *   keeping the file tools, so a write refuses it until every pod serves the
 *   expansion; guuey#2652 lifts it.
 *
 * Deliberately NOT part of {@link validateToolGates} and NOT a schema rule:
 * the deploy gate accepted a misplaced `*` until guuey#2585 and never read a
 * mode's lists at all, so a stored definition may carry either, and it still
 * loads and redeploys. The tool gate reads such an entry as unreadable: in
 * an allowlist it is dropped, and in a denylist the gate keeps no MCP tool
 * (`tool-gates.ts`, rule 5). Each message depends only on its path and its
 * entry (the unknown-server message names no list of servers), so a server
 * gate can compare a submitted document's messages with a stored one's and
 * let through what the stored one already carried. Returns human-readable
 * violation messages (empty = clean).
 */
export function validateSubmittedToolGates(
  agent: Pick<GuueyAgent, 'tools' | 'modes' | 'mcpServers'> | undefined,
  opts: SeedOptions = {},
): string[] {
  const violations: string[] = [];
  const known = new Set(toolGateServerNames(agent, opts));
  const check = (gates: GuueyAgentToolGates | undefined, path: string, wholeGrammar: boolean): void => {
    for (const list of ['allowlist', 'denylist'] as const) {
      for (const raw of gates?.[list] ?? []) {
        if (raw.trim() === BUILTINS_ENTRY) {
          violations.push(`${path}.${list}: ${builtinsNotYetAccepted()}`);
          continue;
        }
        const misplaced = misplacedWildcard(raw.trim());
        if (misplaced !== undefined) {
          violations.push(`${path}.${list}: ${misplaced.reason}`);
          continue;
        }
        if (!wholeGrammar) continue;
        const parsed = parseToolGateEntry(raw);
        if ('error' in parsed) {
          violations.push(`${path}.${list}: ${parsed.error}`);
        } else if (parsed.kind !== 'bare' && !known.has(parsed.server)) {
          violations.push(`${path}.${list}: ${unknownServer(raw, parsed.server)}`);
        }
      }
    }
  };
  // The base's grammar and servers are validateToolGates' (every snapshot).
  check(agent?.tools, 'agent.tools', false);
  for (const [mode, def] of Object.entries(agent?.modes ?? {})) {
    check(def.tools, `agent.modes.${mode}.tools`, true);
  }
  return violations;
}

/**
 * Refuse a present-but-EMPTY tool allowlist at deploy time (guuey#2258), on
 * the base `agent.tools.allowlist` and on every `agent.modes.<mode>.tools.allowlist`.
 *
 * An empty allowlist reads exactly like an absent one: every tool of every
 * connected server (the host only narrows when the list has entries). An
 * empty allowlist never means "no tools", on the base or in a mode. A builder
 * writing `[]` to mean "no tools" would get the opposite, so a newly submitted
 * definition carrying one (base or mode) is refused with a message that says so.
 *
 * Deliberately NOT part of {@link validateToolGates} and NOT a schema rule: a
 * stored definition written before this refusal still parses, loads and
 * redeploys (a redeploy or a rollback re-serves the stored definition). It
 * serves a stored base `[]` as every tool, and a stored mode `[]` as the base
 * agent's allowlist (every tool only when the base has none). The way to say
 * "no tools" is `["@none"]` ({@link NO_TOOLS_ENTRY}), which both messages
 * name. Callers apply it to a document submitted NOW: a
 * deploy tool on the builder's file, or a server gate that may let through an
 * empty allowlist the app's stored definition already carries at that path.
 * Returns human-readable violation messages (empty = clean).
 */
export function validateToolAllowlistsNotEmpty(
  agent: Pick<GuueyAgent, 'tools' | 'modes'> | undefined,
): string[] {
  const violations: string[] = [];
  if (agent?.tools?.allowlist?.length === 0) {
    violations.push(
      'agent.tools.allowlist is empty, which allows every tool; omit it to allow every tool, ' +
        `list the tools to allow, write ["${NO_TOOLS_ENTRY}"] to allow no tools, ` +
        'or deny-list servers with "<server>.*" in agent.tools.denylist',
    );
  }
  for (const [mode, def] of Object.entries(agent?.modes ?? {})) {
    if (def.tools?.allowlist?.length !== 0) continue;
    violations.push(
      `agent.modes.${mode}.tools.allowlist is empty, and an empty allowlist never means "no tools" ` +
        `in mode "${mode}"; omit the mode's allowlist to keep the base agent's tools, list the tools ` +
        `this mode allows, write ["${NO_TOOLS_ENTRY}"] to allow no tools in this mode, ` +
        `or deny-list servers with "<server>.*" in agent.modes.${mode}.tools.denylist`,
    );
  }
  return violations;
}

/**
 * The reserved tool-allowlist entry that declares "no tools" (guuey#2262).
 * An allowlist whose only entry is `"@none"` allows no MCP tool of any
 * server; built-in file tools are removed only by the denylist. `@` lies
 * outside the MCP tool-name grammar (`[A-Za-z0-9_-]`), so no conforming
 * server has a tool of that name, and it is inert inside shell quotes.
 * The schema needs no change for it: it parses as a bare entry, so every
 * shipped parser accepts it, and every shipped host already denies it.
 */
export const NO_TOOLS_ENTRY = '@none';

/**
 * The built-in tools a Claude host exposes when GuueyFS layers are bound: the
 * file tools plus `Bash` (guuey#2651 moved the one list here from
 * `@guuey/host`, which imports it). A bare tool-gate entry (`"Bash"`,
 * `"Write"`) matches one of these by name.
 */
export const BUILTIN_TOOLS: readonly string[] = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash'];

/**
 * The reserved denylist entry that denies every {@link BUILTIN_TOOLS} entry
 * (guuey#2651): one named entry instead of copying the host's list into a
 * stored config, so the list never drifts when a built-in is added. The host
 * expands it at turn time. It only means something in a denylist; like
 * {@link NO_TOOLS_ENTRY} it lies outside the MCP tool-name grammar, so no
 * server has a tool of that name.
 */
export const BUILTINS_ENTRY = '@builtins';

/**
 * Does this tools block declare "no tools" (guuey#2262)? True when the
 * allowlist has at least one entry and every entry, trimmed, is
 * {@link NO_TOOLS_ENTRY}. A list that mixes it with real entries is NOT a
 * no-tools declaration: hosts allow only the real entries there, and
 * {@link validateNoToolsEntry} refuses such a list at deploy.
 */
export function declaresNoTools(gates: GuueyAgentToolGates | undefined): boolean {
  const allowlist = gates?.allowlist;
  if (allowlist === undefined || allowlist.length === 0) return false;
  return allowlist.every((entry) => entry.trim() === NO_TOOLS_ENTRY);
}

/**
 * Refuse a misplaced {@link NO_TOOLS_ENTRY} at deploy time (guuey#2262), on the
 * base `agent.tools` and on every `agent.modes.<mode>.tools`:
 *
 * - `"@none"` mixed with other allowlist entries (the list would allow the
 *   other entries, never "no tools");
 * - `"@none"` in a denylist (it only declares anything inside an allowlist).
 *
 * A base `["@none"]` is allowed: a prompt-only agent with no tools anywhere
 * is a legitimate agent. Like {@link validateToolAllowlistsNotEmpty}, this is
 * a write-path lint only, NOT part of {@link validateToolGates} and NOT a
 * schema rule, so a stored definition always loads. Each message depends on
 * its path alone, so a server gate can compare a submitted document's
 * messages with a stored one's to let through what the stored one already
 * carried. Returns human-readable violation messages (empty = clean).
 */
export function validateNoToolsEntry(
  agent: Pick<GuueyAgent, 'tools' | 'modes'> | undefined,
): string[] {
  const violations: string[] = [];
  const check = (gates: GuueyAgentToolGates | undefined, path: string, where: string): void => {
    const allowlist = gates?.allowlist ?? [];
    const isSentinel = (entry: string): boolean => entry.trim() === NO_TOOLS_ENTRY;
    if (allowlist.some(isSentinel) && !allowlist.every(isSentinel)) {
      violations.push(
        `${path}.allowlist mixes "${NO_TOOLS_ENTRY}" with other entries${where}; "${NO_TOOLS_ENTRY}" ` +
          `declares no tools and must be the allowlist's only entry: remove it to allow the listed ` +
          `tools, or remove the other entries to allow no tools`,
      );
    }
    if ((gates?.denylist ?? []).some(isSentinel)) {
      violations.push(
        `${path}.denylist lists "${NO_TOOLS_ENTRY}"${where}, which declares no tools only inside an ` +
          `allowlist; remove it from the denylist and write ${path}.allowlist: ["${NO_TOOLS_ENTRY}"] ` +
          `to allow no tools`,
      );
    }
  };
  check(agent?.tools, 'agent.tools', '');
  for (const [mode, def] of Object.entries(agent?.modes ?? {})) {
    check(def.tools, `agent.modes.${mode}.tools`, ` in mode "${mode}"`);
  }
  return violations;
}

/**
 * Platform default MCP server map. Seeded under every declared map by
 * {@link effectiveMcpServers} (opt out with `ggui: false`). Exposed here so
 * non-pod consumers (CLI dry-run, lints) can show the effective shape without
 * duplicating the literal.
 *
 * The ggui server is `kind: 'external'` — it is builder-declared when present
 * or injected by the platform at runtime. Federation still detects it by host
 * (via `isGguiUrl`) regardless of which key it's declared under.
 */
export const DEFAULT_AGENT_MCP_SERVERS: Record<string, GuueyAgentMcpServer> = {
  ggui: { kind: 'external', url: 'https://mcp.ggui.ai', transport: 'http' },
};

/**
 * "Is this host the ggui generative-UI server?" — the ONE owner of the rule
 * (guuey#953). Every consumer resolves ggui by HOST, never by key (a
 * declared map may key it anything — `mcp-ggui-protocol` on early-vintage
 * apps): the runtime's federation injection and render meter (which
 * re-export these), the deploy mirror that tells the console whether ggui is
 * on for an app, and the seeding rule itself. Matches the canonical prod host
 * `mcp.ggui.ai` and the per-environment sandbox hosts
 * `<env>.mcp.sandbox.ggui.ai` (dev / staging run a per-env ggui MCP host that
 * trusts the matching per-env guuey issuer).
 */
export function isGguiHost(host: string): boolean {
  return host === 'mcp.ggui.ai' || host.endsWith('.mcp.sandbox.ggui.ai');
}

/** {@link isGguiHost} for a full URL; false on a malformed URL. */
export function isGguiUrl(url: string): boolean {
  try {
    return isGguiHost(new URL(url).host);
  } catch {
    return false;
  }
}

/**
 * Is this URL THE ggui render server — the entry the platform default stands
 * for (guuey#955)? The ggui host at its ROOT (the broker appends
 * `/apps/<gguiAppId>`), or an explicit per-app `/apps/<id>` address.
 * Same-host SIBLINGS are other ggui services and never stand in for it: the
 * helper app's `control` at `/control` (credential `caller`) must keep the
 * seeded default beside it, or its renders lose the federate rail.
 */
export function isGguiRenderUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (!isGguiHost(u.host)) return false;
    const path = u.pathname.replace(/\/+$/, '');
    return path === '' || path.startsWith('/apps/');
  } catch {
    return false;
  }
}

/**
 * Whether the platform default ({@link DEFAULT_AGENT_MCP_SERVERS}) is seeded
 * for one app (guuey#3361). `seedGgui` absent
 * means seeded, exactly as before the option existed; `false` seeds nothing and
 * leaves the declared map alone. The caller decides: the Router seeds an app
 * only while it holds a ggui binding.
 */
export interface SeedOptions {
  seedGgui?: boolean;
}

/**
 * The EFFECTIVE server map (guuey#24, option A): seed the platform default,
 * layer the declared map on top (explicit wins), drop `ggui: false`. This is
 * the ONE owner of default-application semantics — the resolution seams
 * (credential broker, render-tool resolution) call this; declared-map
 * ITERATION sites use {@link declaredServerEntries} instead. With
 * `{ seedGgui: false }` ({@link SeedOptions}) nothing is seeded: the result is
 * the declared map with `ggui: false` dropped.
 */
export function effectiveMcpServers(
  declared: DeclaredMcpServers | undefined,
  opts: SeedOptions = {},
): Record<string, GuueyAgentMcpServer> {
  // guuey#955: seed the default ONLY when no declared entry is already THE
  // render server (`isGguiRenderUrl`: ggui host at its root, or a per-app
  // `/apps/<id>` address) — "explicit wins" by what the entry IS, not by key,
  // so an early-vintage `mcp-ggui-protocol` (or any renamed key) runs ONE ggui
  // server, never the pair (two identical toolsets; the render meter follows
  // one name). A same-host sibling (`/control`) is not the render server and
  // keeps the default beside it. Two ggui entries declared explicitly are the
  // builder's choice and stay.
  const declaredHasGgui = declaredServerEntries(declared).some(
    ([, entry]) => entry.kind === 'external' && isGguiRenderUrl(entry.url)
  );
  const merged: DeclaredMcpServers = declaredHasGgui || opts.seedGgui === false
    ? { ...declared }
    : { ...DEFAULT_AGENT_MCP_SERVERS, ...declared };
  const out: Record<string, GuueyAgentMcpServer> = {};
  for (const [name, entry] of Object.entries(merged)) {
    if (entry !== false) out[name] = entry;
  }
  return out;
}

/** The declared entries that are real servers (the `ggui: false` opt-out filtered out) — the narrowing every declared-map iteration site uses. */
export function declaredServerEntries(
  servers: DeclaredMcpServers | undefined
): Array<[string, GuueyAgentMcpServer]> {
  return Object.entries(servers ?? {}).filter(
    (e): e is [string, GuueyAgentMcpServer] => e[1] !== false
  );
}
