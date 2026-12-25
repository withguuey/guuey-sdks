/**
 * Google-ADK runner — drives the OFFICIAL `@google/adk` (JS) per invoke and
 * emits every native ADK `Event` to fd-3 for the Router's
 * `createAdkNormalizer`. Replaces the Python ADK host (`guuey_adk_host`)
 * behavior-for-behavior: same hello handshake, same prompt assembly, same
 * per-invoke `InMemoryRunner` semantics, same final-text extraction.
 *
 * Deliberate mechanics (each one adversarially reviewed):
 *
 *  - **Lazy SDK load + single-copy rule.** `@google/adk` is an optional peer,
 *    imported at runner creation — never at module top. In graceful mode
 *    (`GUUEY_AGENT_ENTRY`, T3) the SDK is resolved from the AGENT ENTRY's own
 *    tree via `createRequire(entryUrl)` so the dev's agent and this runner
 *    share ONE copy (the dev's version wins in their lane); no-code resolves
 *    from the host's own tree (the platform pin in
 *    `@guuey-private/host-shared`).
 *  - **`role: "user"` pinned on `newMessage`.** Omitting it 400s on tool
 *    follow-ups (upstream adk-js#475); the pin is a mechanistically complete
 *    mitigation for arbitrary-depth tool loops.
 *  - **ADK 2.0 peer trap (guuey#657).** From `@google/adk@2.0.0` the MCP
 *    SDK (`@modelcontextprotocol/sdk`) is an OPTIONAL peer the ADK lazy-loads
 *    at `MCPToolset` connect — on 1.x it arrived transitively. Any install
 *    that runs this runner against ADK 2 must carry the SDK explicitly (the
 *    pod image, a code-mode project, a scaffold); `@guuey/host` declares it
 *    as an optional peer so package managers surface the gap. The adapter's
 *    structural slice below compiles unchanged against 2.0.0's typings, and
 *    `StreamingMode.SSE === "sse"` holds at runtime on both majors — the
 *    string this runner passes stays correct (pinned in the test).
 *  - **MCP = Streamable-HTTP only.** The JS `MCPToolset` speaks stdio +
 *    Streamable-HTTP; a `transport: "sse"` credential is REJECTED with an
 *    actionable error (the Python-era SSE arm has no JS mapping). Auth
 *    headers ride `transportOptions.requestInit.headers` (the non-deprecated
 *    channel).
 *  - **Gemini arming: the platform key is handed to the model in memory,
 *    never through the environment (guuey#2139; guuey#1342 before it).** On a
 *    platform launch the scoped token arrives in the private launch envelope
 *    and only `GOOGLE_GEMINI_BASE_URL` is in the environment (`@google/genai`
 *    reads the base URL — verified: getBaseUrl in genai 1.52); without an
 *    envelope (local dev, an older launcher) `GEMINI_API_KEY` is read once at
 *    runner creation. No-code constructs `new Gemini({ model, apiKey })`; a
 *    graceful agent's STRING models are bound to the key through the ADK's
 *    public model registry (`adk-model-key.ts`). Left to the
 *    ADK's own resolution the key reads `GOOGLE_GENAI_API_KEY ||
 *    GOOGLE_API_KEY || GEMINI_API_KEY` (adk 1.3.0 + 2.0.0 dist; guuey#1310)
 *    — LAST of three — so on any host carrying an ambient Google variable
 *    (a developer shell, a CI runner, a customer's server) a freshly
 *    rotated `GEMINI_API_KEY` was silently ignored. The no-code path
 *    therefore constructs the model itself, `new Gemini({ model, apiKey })`
 *    with the channel's value (`GeminiParams.apiKey` — a root export on
 *    both majors), and hands the INSTANCE to `LlmAgent`; the ADK's chain
 *    applies only when the channel is unset (then the model rides as its
 *    name, exactly as before). A graceful agent constructs its own model
 *    and keeps its own rules. ADK 1.3.0 exposes no programmatic httpOptions
 *    path, so env stays the channel for the base URL.
 *
 * NEVER rejects to the loop — every failure becomes a terminal `error` event
 * (the wire contract the Python host also kept).
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { GUUEY_DEFAULT_SYSTEM_PROMPT, declaresNoTools, defaultModelFor, type GuueyContext } from "@guuey/config";
import {
  ADK_HOST_COMPLETION_CAPABILITY,
  geminiUserParts,
  invokeImagesCapabilities,
  storeTurnImages,
  storeTurnParts,
  invokePartsCapabilities,
  invokePartStates,
  type GeminiPart,
  listCredentials,
  MODEL_TEXT_INPUT_KIND_CAPABILITIES,
  contextCapabilities,
  MCP_SERVER_DEADLINE_MS,
  McpDeadlineError,
  mcpFailureKind,
  withMcpDeadline,
  type CredentialFile,
  type Emitter,
  type JsonValue,
  type WithheldTool,
} from "@guuey/worker";
import type { FrameworkRunner, HostSnapshot, HostTurn } from "../index.js";
import {
  AGENT_ENTRY_ENV,
  WORKER_ROOT_ENV,
  loadAgentEntry,
  materializeAgent,
  nativeLoad,
  resolveAgentEntry,
} from "../agent-entry.js";
import { buildSystemPrompt, buildTurnContextBlocks, promptClassOf } from "../preamble.js";
import { resolveSdkVersion } from "../sdk-version.js";
import { modelToolFilterFor, reportToolGateErrors, type ToolGates } from "../mcp-tool-gates.js";
import {
  BUILDER_KEY_LANE_ENV,
  BUILDER_KEY_LANE_LEGACY_ENV,
  LEGACY_GEMINI_KEY_ENV,
  buildHostContext,
  type HostBoot,
} from "../boot-context.js";
import {
  bindAdkModelKey,
  countBuilderModels,
  type AdkGeminiClass,
  type AdkModelRegistry,
} from "./adk-model-key.js";

const ADK_FRAMEWORK = "google-adk";

/**
 * Given a require-resolved entry file inside a package, walk up to the
 * package root and return the absolute path of the root export's `import`
 * condition (string conditions only — `@google/adk` 1.3.0's shape), or
 * `undefined` when there is no exports map / no import condition.
 */
export function importConditionEntry(resolvedEntry: string): string | undefined {
  let dir = dirname(resolvedEntry);
  for (let depth = 0; depth < 6; depth++) {
    const pkgPath = join(dir, "package.json");
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        name?: string;
        exports?: { "."?: { import?: string } } | string;
      };
      if (pkg.name === ADK_PACKAGE) {
        const root = typeof pkg.exports === "object" && pkg.exports !== null ? pkg.exports["."] : undefined;
        const target = typeof root === "object" && root !== null ? root.import : undefined;
        return typeof target === "string" ? join(dir, target) : undefined;
      }
    } catch {
      // not at this level — keep walking.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}
const ADK_PACKAGE = "@google/adk";

/**
 * Default ADK model — only used when the snapshot omits `model`. Derived
 * from the `@guuey/config` registry (single source of truth per the
 * model-release playbook §8 item A) rather than a bare literal, so a
 * registry default change propagates here automatically — the same idiom
 * `claude-options.ts`'s `DEFAULT_MODEL` uses.
 */
const DEFAULT_MODEL = defaultModelFor("google-adk");

/**
 * The narrow structural slice of `@google/adk`'s module surface this runner
 * consumes. Structural (not `import type` from the peer's d.ts) so the module
 * type-checks even where the optional peer is absent — the same posture as
 * silverprotocol's facet-side `AdkEvent` contract.
 */
interface AdkModule {
  LlmAgent: new (params: {
    name: string;
    /** The model's NAME (the SDK resolves + keys it from env) or a constructed model (guuey#1342: keyed here). */
    model: string | AdkLlm;
    // `string | InstructionProvider` in the real SDK (verified against the
    // installed 1.3.0 typings, `agents/llm_agent.d.ts`); `() => string`
    // (the zero-arg slice we actually construct) is a valid InstructionProvider
    // — ADK invokes it with a context argument our closures simply ignore.
    // F7: a plain string instruction goes through ADK's `{var}` session-state
    // substitution (`canonicalInstruction` → `requireStateInjection: true`);
    // the instruction embeds the builder's prompt, which may carry `{...}`
    // text, and a string instruction with `{anything}` throws `Context
    // variable not found` and kills the turn. The function form sets
    // `requireStateInjection: false`, bypassing substitution entirely.
    instruction: string | (() => string);
    tools: unknown[];
  }) => AdkAgent;
  /** The Gemini model class (root export on 1.x + 2.x): `apiKey` given here beats the SDK's env chain (guuey#1342). */
  Gemini: AdkGeminiClass;
  /** The ADK's public model registry: graceful string models resolve through it (guuey#2139). */
  LLMRegistry: AdkModelRegistry;
  /** The base model class: a builder-constructed model is an instance of it (counted, guuey#2139). */
  BaseLlm: abstract new (...args: never[]) => AdkLlm;
  /** The ADK's logger (absent before the root exported it). */
  getLogger?: () => AdkLogger;
  setLogger?: (logger: AdkLogger | null) => void;
  InMemoryRunner: new (params: { agent: AdkAgent }) => AdkRunner;
  MCPToolset: new (
    connectionParams: {
      type: "StreamableHTTPConnectionParams";
      url: string;
      transportOptions?: { requestInit?: { headers?: Record<string, string> } };
    },
    /**
     * The ADK's `ToolPredicate` as this host uses it: true keeps the tool in the catalog. The
     * ADK passes its `MCPTool` wrapper, whose `mcpTool` member (private in the ADK's types) is
     * its copy of the listed tool, `_meta` included: read structurally by {@link listedToolOf}.
     */
    toolFilter?: (tool: { readonly name: string }) => boolean,
  ) => unknown;
}

/** The ADK's `Logger`, as this host wraps it. */
export interface AdkLogger {
  log(level: number, ...args: unknown[]): void;
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  setLogLevel(level: number): void;
}

const ADK_TRANSPORT_ERROR = "MCP transport error: ";

/** The ADK's own line for a failing MCP connection says what went wrong in the same fixed words as this host's lines. */
export function shortenAdkTransportErrors(adk: Pick<AdkModule, "getLogger" | "setLogger">): void {
  if (adk.getLogger === undefined || adk.setLogger === undefined) return;
  const inner = adk.getLogger();
  adk.setLogger({
    log: (level, ...args) => inner.log(level, ...args),
    debug: (...args) => inner.debug(...args),
    info: (...args) => inner.info(...args),
    warn: (...args) => inner.warn(...args),
    error: (first, ...rest) => {
      if (typeof first === "string" && first.startsWith(ADK_TRANSPORT_ERROR)) inner.error(ADK_TRANSPORT_ERROR + mcpFailureKind(first));
      else inner.error(first, ...rest);
    },
    setLogLevel: (level) => inner.setLogLevel(level),
  });
}

/** Opaque agent handle — constructed here (no-code) or by the dev (graceful). */
export type AdkAgent = object;
/** Opaque model handle — a `Gemini` constructed here with the sanctioned key (guuey#1342). */
export type AdkLlm = object;

interface AdkRunner {
  readonly appName: string;
  readonly sessionService: {
    createSession(request: { appName: string; userId: string }): Promise<{ id: string }>;
  };
  runAsync(params: {
    userId: string;
    sessionId: string;
    newMessage: { role: "user"; parts: GeminiPart[] };
    runConfig: { streamingMode: "sse" };
  }): AsyncGenerator<JsonValue, void, undefined>;
}

/**
 * Load `@google/adk`, honoring the single-copy rule: when `entryPath` (the
 * graceful agent module) is given, resolve the SDK from THAT tree so the
 * runner drives the same copy the dev's agent was built with; otherwise
 * import from the host's own tree. A resolution failure surfaces as the
 * actionable missing-peer error.
 */
export async function loadAdk(entryPath?: string): Promise<AdkModule> {
  try {
    if (entryPath !== undefined) {
      const entryRequire = createRequire(pathToFileURL(entryPath).href);
      const resolved = entryRequire.resolve(ADK_PACKAGE);
      // Dual-package hazard: `require.resolve` picks the
      // exports REQUIRE condition (CJS build), but the dev's ESM agent module
      // `import`s the IMPORT condition (ESM build) — same version, two module
      // instances. Re-resolve the IMPORT-condition entry from the package
      // root so the runner drives the SAME instance the dev's agent was
      // built with; fall back to the require resolution when the package has
      // no exports map (plain `main`).
      return nativeLoad(importConditionEntry(resolved) ?? resolved) as AdkModule;
    }
    return (await import(ADK_PACKAGE)) as AdkModule;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
      throw new Error(
        `@guuey/host: cannot load the "${ADK_FRAMEWORK}" runner — its runtime is an optional peer. ` +
          `Install ${ADK_PACKAGE} ${entryPath !== undefined ? `next to the agent entry (${entryPath})` : "next to @guuey/host"} ` +
          `to run this framework. (${String(err)})`,
      );
    }
    throw err;
  }
}

/**
 * The listed MCP tool an ADK `MCPTool` wrapper carries (`mcpTool`, set by the ADK's
 * constructor from the server's listing, `_meta` included), or `undefined` when the
 * wrapper does not expose one. Pinned against the real `@google/adk` class by
 * `mcp-visibility.test.ts`, so an SDK upgrade that moves it reds there.
 */
export function listedToolOf(tool: object): object | undefined {
  const listed = "mcpTool" in tool ? tool.mcpTool : undefined;
  return typeof listed === "object" && listed !== null ? listed : undefined;
}

/**
 * Map the broker's credential files to ADK MCP toolsets. Throws on an `sse`
 * credential — the JS toolset has no SSE transport (unlike the Python-era
 * host); the error names the server and the supported path.
 */
export function buildToolsets(
  adk: Pick<AdkModule, "MCPToolset">,
  creds: Array<{ name: string; cred: CredentialFile }>,
  withheld?: readonly WithheldTool[],
  /** The snapshot's `tools` block (the builder's allowlist / denylist). */
  gates?: ToolGates,
): unknown[] {
  return creds.map(({ name, cred }) => {
    if (cred.transport === "sse") {
      throw new Error(
        `@guuey/host: MCP server "${name}" uses transport "sse", which @google/adk's MCPToolset does not support ` +
          `(Streamable-HTTP only). Point the server at a Streamable-HTTP endpoint or use a different framework for this agent.`,
      );
    }
    const params = {
      type: "StreamableHTTPConnectionParams" as const,
      url: cred.url,
      transportOptions: { requestInit: { headers: cred.headers } },
    };
    // The toolset's predicate keeps, in the model's catalog, only a tool the
    // model may call (MCP Apps visibility), then what the builder's tool gates
    // and this turn's withholds admit (`mcp-tool-gates.ts`). Every toolset gets
    // it. A listed tool the wrapper does not expose is read as one whose
    // visibility cannot be read, so it is kept from the model.
    const keep = modelToolFilterFor(name, gates, withheld);
    return new adk.MCPToolset(params, (tool) => {
      const listed = listedToolOf(tool);
      return listed !== undefined && keep(tool.name, listed);
    });
  });
}

/**
 * guuey#983: a POSITIVE "tools attached" fact per server per turn.
 *
 * The ADK's `MCPToolset.getTools()` opens a session, lists tools and closes
 * the session again — and the MCP SDK reports the closed GET notification
 * stream through `onerror`, which the ADK logs at ERROR ("MCP transport
 * error: … AbortError" ×N before every model round). On prod that noise was
 * once read as "the agent ran toolless". This wrapper rides the ADK's own
 * per-round `getTools()` (no extra listing round, no extra close-noise). In a
 * turn's first round it asks all servers side by side. It writes, once per server per turn, how many tools attached; a server whose
 * listing fails, or takes longer than `deadlineMs`, is NAMED once and answers
 * no tools, so it costs its own tools and never the turn (guuey#3955: the ADK
 * itself ends the turn). Toolsets without `getTools` pass through untouched.
 */
export function instrumentToolsets(
  entries: ReadonlyArray<{ name: string; toolset: unknown }>,
  write: (line: string) => void,
  deadlineMs: number = MCP_SERVER_DEADLINE_MS,
): unknown[] {
  type ListTools = (args: unknown[]) => Promise<unknown>;
  const lists: ListTools[] = [];
  /** The turn's first round, started for every server at its first call: the ADK asks them one after another. */
  let firstRound: Map<ListTools, Promise<unknown>> | undefined;
  return entries.map(({ name, toolset }) => {
    if (typeof toolset !== "object" || toolset === null) return toolset;
    const original = (toolset as { getTools?: unknown }).getTools;
    if (typeof original !== "function") return toolset;
    const listTools = original as (this: unknown, ...args: unknown[]) => Promise<unknown>;
    let announced = false;
    let failed = false;
    let silent = false;
    /** Never rejects. */
    const list: ListTools = async (args) => {
      if (silent) return []; // it did not answer in time: never wait for it twice in one turn
      let tools: unknown;
      try {
        tools = await withMcpDeadline(listTools.apply(toolset, args), deadlineMs);
      } catch (err) {
        if (!failed) write(`[guuey] MCP toolset "${name}" listTools FAILED: ${mcpFailureKind(err)}`);
        failed = true;
        silent = err instanceof McpDeadlineError;
        return [];
      }
      if (!announced) {
        announced = true;
        write(`[guuey] MCP tools attached: ${name} (${Array.isArray(tools) ? tools.length : "?"})`);
      }
      return tools;
    };
    lists.push(list);
    const wrapped = (...args: unknown[]): Promise<unknown> => {
      firstRound ??= new Map(lists.map((each) => [each, each(args)]));
      const started = firstRound.get(list);
      firstRound.delete(list);
      return started ?? list(args);
    };
    Object.defineProperty(toolset, "getTools", { value: wrapped, configurable: true, writable: true });
    return toolset;
  });
}

/**
 * Extract a native event's last non-thought text part ("" when none).
 * Structural narrowing from `JsonValue` — the event stays untyped JSON on its
 * way to the normalizer; only this thin slice is inspected.
 */
export function finalTextOf(event: JsonValue): string {
  let finalText = "";
  if (typeof event !== "object" || event === null || Array.isArray(event)) return finalText;
  const content = (event as { content?: JsonValue }).content;
  if (typeof content !== "object" || content === null || Array.isArray(content)) return finalText;
  const parts = (content as { parts?: JsonValue }).parts;
  if (!Array.isArray(parts)) return finalText;
  for (const part of parts) {
    if (typeof part !== "object" || part === null || Array.isArray(part)) continue;
    const { text, thought } = part as { text?: JsonValue; thought?: JsonValue };
    if (typeof text === "string" && text !== "" && thought !== true) finalText = text;
  }
  return finalText;
}

/**
 * The host→facet contract natives this runner feeds the google-adk normalizer
 * (AgJSON §8.0 host obligations 1 and 4). Fresh object literals checked against
 * these shapes, so each crosses fd-3 as the `native` event's `event` payload.
 */
type AdkHostCompleteSentinel = { type: "__host_complete__" };
type AdkHostErrorSentinel = { type: "__host_error__"; code: string; message: string };

/** A stable, identifier-shaped code for a caught throw: the Error's own name, else `host_error`. */
function hostErrorCode(err: unknown): string {
  return err instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(err.name) ? err.name : "host_error";
}

/**
 * One turn against a caller-supplied agent + module (the seam graceful mode
 * (T3) and the unit tests share). Emits hello → native* → done|error.
 *
 * The hello announces {@link ADK_HOST_COMPLETION_CAPABILITY}. After the run
 * returns NORMALLY, the runner feeds `__host_complete__` before `done`, so an
 * opted-in facet closes the turn only once the whole run is over (a
 * SequentialAgent's next agent, after-agent callback content). On a throw it
 * feeds `__host_error__ {code, message}` before `error`, so the open turn closes
 * as `turn.error`, not as a truncated stream (obligation 1, the OpenAI runner's
 * precedent). A router that did not opt in ignores the completion sentinel.
 */
export async function runAdkTurn(
  adk: Pick<AdkModule, "InMemoryRunner">,
  agent: AdkAgent,
  turn: HostTurn,
  /**
   * The turn's context blocks (A1, `buildTurnContextBlocks`): always two,
   * `<turn_context>` (always opening with its constant lead line) then
   * `<turn_directive>` (possibly empty), each
   * leading the message as its own text part.
   */
  turnContext: readonly string[],
  emit: Emitter,
  sdkVersion: string | null,
): Promise<void> {
  // guuey#2293: an invoke carrying images also announces that this run hands them to the model.
  emit.hello(
    ADK_FRAMEWORK,
    ADK_PACKAGE,
    sdkVersion,
    [
      ADK_HOST_COMPLETION_CAPABILITY,
      ...MODEL_TEXT_INPUT_KIND_CAPABILITIES,
      ...invokeImagesCapabilities(turn),
      ...invokePartsCapabilities(turn, "gemini"),
      // The app's turn context reaches the model in geminiUserParts' frame.
      ...contextCapabilities({ turnContext: turn.turnContext }),
    ],
    undefined,
    // This path gives the model no file tool: a part it cannot take natively is a file it cannot open.
    invokePartStates(turn, "gemini", false),
  );
  // guuey#2293: the turn's images are also stored in its session storage
  // (@guuey/worker storeTurnImages); a refusal is the person's face, and the
  // turn does not run.
  const imagesFace = storeTurnImages(turn);
  if (imagesFace !== undefined) {
    emit.error(imagesFace);
    return;
  }
  // Design v7 D1: the parts this path's model API does not take natively are stored as files the note names.
  const partsFace = storeTurnParts(turn, "gemini");
  if (partsFace !== undefined) {
    emit.error(partsFace);
    return;
  }
  try {
    const runner = new adk.InMemoryRunner({ agent });
    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: turn.identity.userId,
    });
    let finalText = "";
    for await (const event of runner.runAsync({
      userId: turn.identity.userId,
      sessionId: session.id,
      // `role` pinned — see the module header (adk-js#475).
      // A1: the turn's two context blocks first (`<turn_context>` then
      // `<turn_directive>`, always both), each its own text part, then the
      // turn's own parts (its images, then its text) unchanged.
      newMessage: { role: "user", parts: [...turnContext.map((text) => ({ text })), ...geminiUserParts(turn)] },
      // SSE streaming, matching the Python host's RunConfig(streaming_mode=SSE)
      // — the ADK default is NONE, which silently drops incremental text
      // "sse" is StreamingMode.SSE's literal value.
      runConfig: { streamingMode: "sse" },
    })) {
      // The full native event passes to the normalizer untouched; JS events
      // are already the camelCase shapes the AdkEvent contract expects.
      emit.native(ADK_FRAMEWORK, event);
      finalText = finalTextOf(event) || finalText;
    }
    emit.native(ADK_FRAMEWORK, { type: "__host_complete__" } satisfies AdkHostCompleteSentinel);
    emit.done(finalText, "end_turn");
  } catch (err) {
    // never propagate to the wire
    const message = err instanceof Error ? err.message : String(err);
    emit.native(ADK_FRAMEWORK, {
      type: "__host_error__",
      code: hostErrorCode(err),
      message,
    } satisfies AdkHostErrorSentinel);
    emit.error(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  }
}

/**
 * Assemble the per-turn {@link GuueyContext} — the ONE discoverable object a
 * graceful factory receives (spec §2.2). `instruction` is the assembled
 * system prompt (A1: class-level only; the turn's context blocks lead the
 * turn's message instead); the raw fields ride alongside for factories that
 * render context themselves.
 */
export function buildGuueyContext(
  snapshot: HostSnapshot,
  turn: HostTurn,
  instruction: string,
  mcpToolsets: unknown[],
): GuueyContext {
  return {
    model: snapshot.model ?? DEFAULT_MODEL,
    instruction,
    mcpToolsets,
    user: { id: turn.identity.userId, authMode: turn.identity.authMode },
    files: { app: turn.fs.app, home: turn.fs.home, session: turn.fs.session },
    history: turn.history.map((m) => ({ role: m.role, text: m.text })),
    memory: (turn.priorMemory ?? []).map((m) => (m.key !== undefined ? { key: m.key, value: m.value } : { value: m.value })),
    workingState: turn.priorState,
  };
}

/** Injectable boot deps — the unit-test seam for the no-code path. */
export interface AdkRunnerDeps {
  load?: typeof loadAdk;
}

export function createRunner(hostBoot: HostBoot = {}, deps: AdkRunnerDeps = {}): FrameworkRunner {
  const load = deps.load ?? loadAdk;
  // The platform key, resolved once (guuey#2139): the envelope's token, else
  // the legacy GEMINI_API_KEY. Held in memory; never written to process.env.
  const geminiKey = buildHostContext(process.env, hostBoot.envelope).geminiKey;
  // Graceful mode: guuey.json#agent.entry → GUUEY_AGENT_ENTRY (relative),
  // resolved strictly under the worker root. Read once at runner creation —
  // the pod runs one agent module for its whole life.
  const entryRel = process.env[AGENT_ENTRY_ENV];
  const workerRoot = process.env[WORKER_ROOT_ENV];
  // guuey#2139, the graceful-legacy lane: a graceful module that constructs
  // its own model client (`new Gemini({...})` reads GEMINI_API_KEY when it is
  // built) keeps working on a pod the platform stamped at deploy time for the
  // temporary legacy env lane. Only the launcher's marker (set from that
  // stamp, never from builder data) and a platform launch (an envelope)
  // select it. The key then goes into THIS process's environment before the
  // module is imported, never into the initial environment or argv, and is
  // withdrawn again once the materialized agent holds no builder-constructed
  // model (a string model is keyed through the registry binding below).
  const legacyEnvKey =
    hostBoot.envelope !== undefined &&
    process.env[BUILDER_KEY_LANE_ENV] === BUILDER_KEY_LANE_LEGACY_ENV &&
    entryRel !== undefined &&
    entryRel !== ""
      ? geminiKey
      : undefined;
  let boot: Promise<{ adk: AdkModule; exported: unknown; entryPath?: string }> | undefined;

  return {
    async runTurn(snapshot: HostSnapshot, turn: HostTurn, emit: Emitter): Promise<void> {
      boot ??= (async () => {
        if (entryRel !== undefined && entryRel !== "") {
          const entryPath = resolveAgentEntry(entryRel, workerRoot);
          if (legacyEnvKey !== undefined) process.env[LEGACY_GEMINI_KEY_ENV] = legacyEnvKey;
          // Single-copy rule: the SDK comes from the AGENT's own tree.
          const adk = await load(entryPath);
          shortenAdkTransportErrors(adk);
          const exported = await loadAgentEntry(entryPath);
          return { adk, exported, entryPath };
        }
        const adk = await load();
        shortenAdkTransportErrors(adk);
        return { adk, exported: undefined };
      })();
      let adk: AdkModule;
      let exported: unknown;
      let entryPath: string | undefined;
      try {
        ({ adk, exported, entryPath } = await boot);
      } catch (err) {
        emit.hello(ADK_FRAMEWORK, ADK_PACKAGE, null, MODEL_TEXT_INPUT_KIND_CAPABILITIES);
        emit.error(err instanceof Error ? err.message : String(err));
        return;
      }
      const sdkVersion = resolveSdkVersion(ADK_PACKAGE, entryPath);
      // Snapshots reach the worker fully resolved — a `{file}` systemPrompt
      // here means an un-resolved snapshot hit the API directly; reject loudly
      // (same posture as the claude path).
      if (snapshot.systemPrompt !== undefined && typeof snapshot.systemPrompt !== "string") {
        emit.hello(ADK_FRAMEWORK, ADK_PACKAGE, sdkVersion, MODEL_TEXT_INPUT_KIND_CAPABILITIES);
        emit.error(
          `@guuey/host: snapshot.systemPrompt must be a resolved string (got ${JSON.stringify(snapshot.systemPrompt)}).`,
        );
        return;
      }
      // A1: the instruction is a function of the turn's CLASS only, from the
      // one assembler every runner shares (prompt-less snapshots run the
      // platform default, as on the claude and openai arms); what varies per
      // turn leads the turn's message (`runAdkTurn`). `tools.allowlist:
      // ["@none"]` (guuey#2262) makes a no-tools class.
      const cls = promptClassOf(turn, { noTools: declaresNoTools(snapshot.tools), surfaceHints: snapshot.surfaceHints });
      const instruction = buildSystemPrompt(snapshot.systemPrompt ?? GUUEY_DEFAULT_SYSTEM_PROMPT, cls);
      const turnContext = buildTurnContextBlocks(turn, cls);
      let agent: AdkAgent;
      try {
        const creds = listCredentials(turn.fs)();
        reportToolGateErrors(snapshot.tools);
        const toolsets = instrumentToolsets(
          buildToolsets(adk, creds, turn.withheldTools, snapshot.tools).map((toolset, i) => ({ name: creds[i]?.name ?? `server-${i}`, toolset })),
          (line) => process.stderr.write(`${line}\n`),
        );
        if (exported !== undefined) {
          // Graceful: the dev's export (plain agent or factory(GuueyContext)).
          const ctx = buildGuueyContext(snapshot, turn, instruction, toolsets);
          // guuey#2139: bind the platform key to every STRING model in the
          // tree before the agent exists, through the ADK's own registry on
          // the agent's own ADK instance. Refused (no model call) when the
          // turn's model would not resolve to the keyed client.
          if (geminiKey !== undefined) bindAdkModelKey(adk, geminiKey, ctx.model);
          agent = await materializeAgent(exported, ctx, (message) => process.stderr.write(`${message}\n`));
          const builderModels = countBuilderModels(agent, (value) => value instanceof adk.BaseLlm);
          if (builderModels > 0) process.stderr.write(`[guuey] adkBuilderLlm: ${String(builderModels)}\n`);
          if (legacyEnvKey !== undefined && builderModels === 0 && process.env[LEGACY_GEMINI_KEY_ENV] === legacyEnvKey) {
            delete process.env[LEGACY_GEMINI_KEY_ENV];
          }
        } else {
          // No-code: construct from the snapshot. `instruction` rides as a
          // function (F7, see AdkModule) — the builder's prompt may itself
          // contain `{...}`, and a string instruction would run it through
          // ADK's session-state substitution.
          // guuey#1342: the sanctioned key channel WINS. Handing the key to
          // the model explicitly ends the precedence question the SDK's env
          // chain (`GOOGLE_GENAI_API_KEY || GOOGLE_API_KEY || GEMINI_API_KEY`)
          // decided against a rotated `GEMINI_API_KEY` on any host carrying
          // an ambient Google variable; unset (or empty), the model rides as
          // its name and the SDK's chain applies — as before.
          const modelName = snapshot.model ?? DEFAULT_MODEL;
          agent = new adk.LlmAgent({
            name: "guuey",
            model: geminiKey === undefined ? modelName : new adk.Gemini({ model: modelName, apiKey: geminiKey }),
            instruction: () => instruction,
            tools: toolsets,
          });
        }
      } catch (err) {
        emit.hello(ADK_FRAMEWORK, ADK_PACKAGE, sdkVersion, MODEL_TEXT_INPUT_KIND_CAPABILITIES);
        emit.error(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
        return;
      }
      await runAdkTurn(adk, agent, turn, turnContext, emit, sdkVersion);
    },
  };
}
