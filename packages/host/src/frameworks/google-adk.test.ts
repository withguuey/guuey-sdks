/**
 * Unit tests for the google-adk runner: cred→toolset mapping (incl. the sse
 * rejection), the adk-js#475 `role:"user"` pin, event pass-through ordering,
 * final-text extraction, the systemPrompt guard, the missing-peer error, and
 * the single-copy resolution order (loadAdk resolves from the agent entry's
 * own tree when given one).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { BaseLlmConnection, LlmRequest, LlmResponse } from "@google/adk";
import { ADK_HOST_COMPLETION_CAPABILITY, type Emitter, type JsonValue, type StopReason } from "@guuey/worker";
import type { HostTurn } from "../index.js";
import { TURN_AUTHORITY_SECTION, TURN_CONTEXT_LEAD } from "../preamble.js";
import {
  buildToolsets,
  finalTextOf,
  loadAdk,
  runAdkTurn,
  instrumentToolsets,
  shortenAdkTransportErrors,
  type AdkLogger,
} from './google-adk.js';

// ── fakes ────────────────────────────────────────────────────────────────────

interface Emitted {
  hello: Array<{ framework: string; sdkName: string | null; sdkVersion: string | null; capabilities?: readonly string[] }>;
  native: Array<{ framework: string; event: JsonValue }>;
  done: Array<{ result: string; stopReason: StopReason | undefined }>;
  error: string[];
  order: string[];
}

function fakeEmitter(): { emit: Emitter; got: Emitted } {
  const got: Emitted = { hello: [], native: [], done: [], error: [], order: [] };
  const emit: Emitter = {
    text: () => {
      got.order.push("text");
    },
    done: (result, stopReason) => {
      got.done.push({ result, stopReason });
      got.order.push("done");
    },
    error: (message) => {
      got.error.push(message);
      got.order.push("error");
    },
    native: (framework, event) => {
      got.native.push({ framework, event });
      got.order.push("native");
    },
    hello: (framework, sdkName, sdkVersion, capabilities) => {
      got.hello.push({ framework, sdkName, sdkVersion, ...(capabilities !== undefined ? { capabilities } : {}) });
      got.order.push("hello");
    },
  };
  return { emit, got };
}

class FakeToolset {
  constructor(
    public readonly params: {
      type: string;
      url: string;
      transportOptions?: { requestInit?: { headers?: Record<string, string> } };
    },
  ) {}
}

function fakeAdk(events: JsonValue[], capture: { runAsyncParams?: unknown }) {
  return {
    InMemoryRunner: class {
      readonly appName = "fake-app";
      readonly sessionService = {
        createSession: (req: { appName: string; userId: string }) =>
          Promise.resolve({ id: `sess-${req.userId}` }),
      };
      constructor(public readonly params: { agent: object }) {}
      async *runAsync(params: unknown): AsyncGenerator<JsonValue, void, undefined> {
        capture.runAsyncParams = params;
        for (const e of events) yield e;
      }
    },
  };
}

const TURN: HostTurn = {
  input: "hi there",
  identity: { userId: "u-42", authMode: "anonymous" },
  fs: { app: "/tmp/nope-app", home: "/tmp/nope-home", session: "/tmp/nope-session" },
  history: [],
};
/** The `<turn_context>` block with no section: the constant lead line alone (A1). */
const EMPTY_CONTEXT = `<turn_context>\n${TURN_CONTEXT_LEAD}\n</turn_context>`;
/** A1: the turn's two context blocks (here the section-less `<turn_context>` and the empty `<turn_directive>`), which lead the message. */
const TURN_CONTEXT = [EMPTY_CONTEXT, "<turn_directive></turn_directive>"];

// ── toolset mapping ──────────────────────────────────────────────────────────

describe("buildToolsets — cred file → MCPToolset", () => {
  it("maps an http cred to StreamableHTTPConnectionParams with headers on transportOptions.requestInit", () => {
    const out = buildToolsets({ MCPToolset: FakeToolset }, [
      {
        name: "todo",
        cred: { url: "https://mcp.example/proxy/x/", transport: "http", headers: { authorization: "Bearer t-1" } },
      },
    ]);
    expect(out).toHaveLength(1);
    const ts = out[0] as FakeToolset;
    expect(ts.params.type).toBe("StreamableHTTPConnectionParams");
    expect(ts.params.url).toBe("https://mcp.example/proxy/x/");
    expect(ts.params.transportOptions?.requestInit?.headers).toEqual({ authorization: "Bearer t-1" });
  });

  it("REJECTS an sse cred with an actionable error naming the server", () => {
    expect(() =>
      buildToolsets({ MCPToolset: FakeToolset }, [
        { name: "legacy-sse", cred: { url: "https://old.example/sse", transport: "sse", headers: {} } },
      ]),
    ).toThrow(/legacy-sse.*sse.*Streamable-HTTP only/s);
  });
});

// ── the turn loop ────────────────────────────────────────────────────────────

describe("runAdkTurn — the wire contract", () => {
  it("pins role:'user' on newMessage (adk-js#475) and passes userId/sessionId through", async () => {
    const capture: { runAsyncParams?: unknown } = {};
    const adk = fakeAdk([], capture);
    const { emit } = fakeEmitter();
    await runAdkTurn(adk, {}, TURN, TURN_CONTEXT, emit, "1.3.0");
    expect(capture.runAsyncParams).toEqual({
      userId: "u-42",
      sessionId: "sess-u-42",
      newMessage: {
        role: "user",
        parts: [{ text: EMPTY_CONTEXT }, { text: "<turn_directive></turn_directive>" }, { text: "hi there" }],
      },
      runConfig: { streamingMode: "sse" },
    });
  });

  it("emits hello FIRST (announcing host completion), every native event untouched, the completion sentinel, then done with the last non-thought text", async () => {
    const events: JsonValue[] = [
      { content: { parts: [{ thought: true, text: "thinking…" }] }, partial: true },
      { content: { parts: [{ functionCall: { name: "todo_create", args: { t: "x" } } }] } },
      { content: { parts: [{ text: "All done!" }] }, finishReason: "STOP" },
    ];
    const adk = fakeAdk(events, {});
    const { emit, got } = fakeEmitter();
    await runAdkTurn(adk, {}, TURN, TURN_CONTEXT, emit, "1.3.0");
    expect(got.order).toEqual(["hello", "native", "native", "native", "native", "done"]);
    expect(got.hello[0]).toEqual({
      framework: "google-adk",
      sdkName: "@google/adk",
      sdkVersion: "1.3.0",
      // guuey#2549: the host also declares the input kinds it handles.
      capabilities: [ADK_HOST_COMPLETION_CAPABILITY, "input-kind:context-only"],
    });
    expect(got.native.map((n) => n.framework)).toEqual(["google-adk", "google-adk", "google-adk", "google-adk"]);
    expect(got.native[1]?.event).toEqual(events[1]);
    // AgJSON §8.0 host obligation 4: after the run returned normally, before done.
    expect(got.native[3]?.event).toEqual({ type: "__host_complete__" });
    expect(got.done[0]).toEqual({ result: "All done!", stopReason: "end_turn" });
  });

  it("a runner throw feeds __host_error__ then a terminal error event (hello still first, no completion sentinel, no done)", async () => {
    const adk = {
      InMemoryRunner: class {
        readonly appName = "x";
        readonly sessionService = {
          createSession: () => Promise.reject(new Error("boom at session")),
        };
        constructor(_: { agent: object }) {}
        // eslint-disable-next-line require-yield
        async *runAsync(): AsyncGenerator<JsonValue, void, undefined> {
          throw new Error("unreachable");
        }
      },
    };
    const { emit, got } = fakeEmitter();
    await runAdkTurn(adk, {}, TURN, TURN_CONTEXT, emit, null);
    expect(got.order).toEqual(["hello", "native", "error"]);
    // AgJSON §8.0 host obligation 1: the open turn (or a synthetic one) closes as turn.error, never truncated.
    expect(got.native[0]).toEqual({
      framework: "google-adk",
      event: { type: "__host_error__", code: "Error", message: "boom at session" },
    });
    expect(got.native.some((n) => JSON.stringify(n.event).includes("__host_complete__"))).toBe(false);
    expect(got.error[0]).toMatch(/boom at session/);
    expect(got.done).toHaveLength(0);
  });
});

describe("runAdkTurn — the host→facet sentinels (guuey#1823)", () => {
  it("a throw AFTER natives streamed: __host_error__ follows them, the completion sentinel never does", async () => {
    const streamed: JsonValue[] = [{ content: { parts: [{ text: "partial" }] }, partial: true }];
    const adk = {
      InMemoryRunner: class {
        readonly appName = "x";
        readonly sessionService = { createSession: () => Promise.resolve({ id: "s-1" }) };
        constructor(_: { agent: object }) {}
        async *runAsync(): AsyncGenerator<JsonValue, void, undefined> {
          yield streamed[0]!;
          throw new RangeError("llm call limit reached");
        }
      },
    };
    const { emit, got } = fakeEmitter();
    await runAdkTurn(adk, {}, TURN, TURN_CONTEXT, emit, "2.1.0");
    expect(got.order).toEqual(["hello", "native", "native", "error"]);
    expect(got.native[1]?.event).toEqual({ type: "__host_error__", code: "RangeError", message: "llm call limit reached" });
    expect(got.native.some((n) => JSON.stringify(n.event).includes("__host_complete__"))).toBe(false);
  });

  it("an error whose name is not identifier-shaped reads as host_error", async () => {
    const odd = Object.assign(new Error("odd"), { name: "not an identifier!" });
    const adk = {
      InMemoryRunner: class {
        readonly appName = "x";
        readonly sessionService = { createSession: () => Promise.reject(odd) };
        constructor(_: { agent: object }) {}
        // eslint-disable-next-line require-yield
        async *runAsync(): AsyncGenerator<JsonValue, void, undefined> {
          throw new Error("unreachable");
        }
      },
    };
    const { emit, got } = fakeEmitter();
    await runAdkTurn(adk, {}, TURN, TURN_CONTEXT, emit, null);
    expect(got.native[0]?.event).toEqual({ type: "__host_error__", code: "host_error", message: "odd" });
  });
});

// ── F7: instruction as function bypasses ADK's {var} substitution ──────────
//
// ADK's `canonicalInstruction` only routes a STRING instruction through
// `injectSessionState` (`requireStateInjection: true`, verified against the
// installed 1.3.0 source at agents/llm_agent.js +
// agents/processors/instructions_llm_request_processor.js); a function
// instruction (`InstructionProvider`) sets `requireStateInjection: false` and
// is never substituted. The instruction embeds the builder's prompt, which
// may carry `{anything}`-shaped text, so a STRING-instruction agent crashes
// on it. These tests drive the REAL @google/adk
// `LlmAgent` + `InMemoryRunner` runtime loop (a fake `BaseLlm` subclass
// stands in for the network call, so nothing here hits a real model) — the
// crash is reproducible in-harness, not just a type-level claim.

async function buildRealAgentWithInstruction(instruction: string | (() => string)): Promise<object> {
  const RealAdk = await import("@google/adk");
  class FakeLlm extends RealAdk.BaseLlm {
    async *generateContentAsync(_llmRequest: LlmRequest): AsyncGenerator<LlmResponse, void> {
      yield { content: { role: "model", parts: [{ text: "fake reply" }] } };
    }
    async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
      throw new Error("connect() not used in this test — streamingMode 'sse' never calls it");
    }
  }
  return new RealAdk.LlmAgent({
    name: "guuey",
    model: new FakeLlm({ model: "fake-model" }),
    instruction,
    tools: [],
  });
}

const BRACE_TURN: HostTurn = {
  ...TURN,
  input: "please format the answer as {anything} for me",
};
// A builder prompt carrying `{...}` text, as the assembled instruction carries it.
const BRACE_PREAMBLE = "Be terse. When asked, format the answer as {anything}." + TURN_AUTHORITY_SECTION;

/**
 * Every case below constructs or imports the REAL `@google/adk` (an
 * LlmAgent over a fake LLM, a copied SDK tree, the StreamingMode enum) — a
 * heavyweight module graph: milliseconds once warm, but seconds on the FIRST
 * construction of a run, and more on the 2-vCPU `Unit (oss)` runner under
 * turbo fan-out or on a loaded developer machine, where vitest's 5 s default
 * reported it as a failure (guuey#1320; the same #864/#867 budget the sibling
 * `google-adk.nocode.test.ts` carries). The budget is not a retry: a case
 * that genuinely hangs still fails, one minute later.
 */
const REAL_ADK_BUDGET_MS = 60_000;

describe("F7 — instruction as function bypasses ADK's {var} substitution (real SDK)", () => {
  it("STRING instruction throws Context-variable-not-found on {anything} prompt content (RED)", { timeout: REAL_ADK_BUDGET_MS }, async () => {
    const agent = await buildRealAgentWithInstruction(BRACE_PREAMBLE);
    const adk = await loadAdk();
    const { emit, got } = fakeEmitter();
    await runAdkTurn(adk, agent, BRACE_TURN, TURN_CONTEXT, emit, "1.3.0");
    expect(got.error).toHaveLength(1);
    expect(got.error[0]).toMatch(/Context variable not found.*anything/);
    expect(got.done).toHaveLength(0);
  });

  it("FUNCTION instruction survives the same {anything} prompt content (GREEN)", { timeout: REAL_ADK_BUDGET_MS }, async () => {
    const agent = await buildRealAgentWithInstruction(() => BRACE_PREAMBLE);
    const adk = await loadAdk();
    const { emit, got } = fakeEmitter();
    await runAdkTurn(adk, agent, BRACE_TURN, TURN_CONTEXT, emit, "1.3.0");
    expect(got.error).toEqual([]);
    expect(got.done[0]?.result).toBe("fake reply");
  });
});

// ── final-text extraction ────────────────────────────────────────────────────

describe("finalTextOf", () => {
  it("skips thought parts and empty strings; keeps the last real text", () => {
    expect(finalTextOf({ content: { parts: [{ text: "a" }, { text: "b", thought: true }, { text: "c" }] } })).toBe(
      "c",
    );
    expect(finalTextOf({ content: { parts: [{ thought: true, text: "only thought" }] } })).toBe("");
    expect(finalTextOf({ content: null })).toBe("");
    expect(finalTextOf("not an object")).toBe("");
    expect(finalTextOf({ content: { parts: "nope" } })).toBe("");
  });
});

// ── single-copy resolution + missing peer ────────────────────────────────────

describe("loadAdk — resolution order", () => {
  const base = mkdtempSync(join(tmpdir(), "adk-copy-test-"));
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it("with an entryPath, resolves @google/adk from the ENTRY's own tree (the dev's copy wins)", { timeout: REAL_ADK_BUDGET_MS }, async () => {
    // A fake worker tree: /worker/agent.js + /worker/node_modules/@google/adk
    const worker = join(base, "worker");
    const adkDir = join(worker, "node_modules", "@google", "adk");
    mkdirSync(adkDir, { recursive: true });
    writeFileSync(
      join(adkDir, "package.json"),
      JSON.stringify({ name: "@google/adk", version: "9.9.9-fixture", main: "./index.js", type: "module" }),
    );
    writeFileSync(join(adkDir, "index.js"), 'export const COPY_MARKER = "dev-tree-copy";\n');
    writeFileSync(join(worker, "agent.js"), "export default {};\n");

    const mod = (await loadAdk(join(worker, "agent.js"))) as unknown as { COPY_MARKER?: string };
    expect(mod.COPY_MARKER).toBe("dev-tree-copy");
  });

  it("with an entryPath whose tree cannot resolve the SDK, fails with the actionable missing-peer error", { timeout: REAL_ADK_BUDGET_MS }, async () => {
    // A deterministic unresolvable: the package EXISTS but its exports map
    // points at a missing file — a FINAL resolution error under plain node
    // AND under vitest (whose resolver adds an ambient workspace fallback for
    // bare not-found specifiers that plain Node does not have).
    const bare = join(base, "bare");
    const broken = join(bare, "node_modules", "@google", "adk");
    mkdirSync(broken, { recursive: true });
    writeFileSync(
      join(broken, "package.json"),
      JSON.stringify({ name: "@google/adk", version: "0.0.0", exports: { ".": "./does-not-exist.js" } }),
    );
    writeFileSync(join(bare, "agent.js"), "export default {};\n");
    await expect(loadAdk(join(bare, "agent.js"))).rejects.toThrow(/optional peer.*Install @google\/adk/s);
  });
});

// ── the enum value the structural slice relies on ────────────────────────────

describe("StreamingMode.SSE is the string the structural slice passes (guuey#657)", () => {
  it('the installed @google/adk agrees: StreamingMode.SSE === "sse" (bites if a future ADK renames the value)', { timeout: REAL_ADK_BUDGET_MS }, async () => {
    // The runner's structural slice passes the literal "sse" and never
    // imports the enum; this pin reads the REAL enum from the installed
    // SDK so a renamed value turns red here instead of at the first turn.
    const { StreamingMode } = await import("@google/adk");
    expect(StreamingMode.SSE).toBe("sse");
  });
});

// ── guuey#983: a POSITIVE "tools attached" fact per server per turn ─────────
// The ADK logs its per-call MCP session close at ERROR ("MCP transport error:
// … AbortError" ×N before every model round), so "the agent ran toolless" was
// once inferred from noise on prod. The wrapper rides the ADK's own
// `getTools()` (called per model round) — no extra listing round — and says,
// once per server per turn, how many tools attached; a failing server is named.
describe("shortenAdkTransportErrors", () => {
  it("rewrites the ADK's transport line and passes every other call on unchanged", () => {
    const calls: unknown[][] = [];
    const record = (method: string) => (...args: unknown[]) => void calls.push([method, ...args]);
    let logger: AdkLogger = { log: record("log"), debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error"), setLogLevel: record("setLogLevel") };
    shortenAdkTransportErrors({ getLogger: () => logger, setLogger: (next) => void (logger = next!) });
    logger.error("MCP transport error: Error POSTing to endpoint: some text (HTTP 410)");
    logger.error("another error", { a: 1 });
    logger.warn("w");
    logger.info("i");
    logger.debug("d");
    logger.log(2, "l");
    logger.setLogLevel(1);
    expect(calls).toEqual([
      ["error", "MCP transport error: refused (HTTP 410)"],
      ["error", "another error", { a: 1 }],
      ["warn", "w"],
      ["info", "i"],
      ["debug", "d"],
      ["log", 2, "l"],
      ["setLogLevel", 1],
    ]);
  });

  it("does nothing on an ADK without those exports", () => {
    expect(() => shortenAdkTransportErrors({})).not.toThrow();
  });
});

describe("instrumentToolsets (guuey#983)", () => {
  it("logs one 'tools attached' line per server on the FIRST successful listing, not on later rounds", async () => {
    const lines: string[] = [];
    let calls = 0;
    const toolset = {
      getTools: async () => {
        calls += 1;
        return [{ name: "ggui_render" }, { name: "ggui_discover" }];
      },
    };
    const [wrapped] = instrumentToolsets([{ name: "ggui", toolset }], (line) => lines.push(line)) as [
      { getTools: () => Promise<unknown[]> },
    ];
    expect((await wrapped.getTools()).length).toBe(2);
    expect((await wrapped.getTools()).length).toBe(2);
    expect(calls).toBe(2);
    expect(lines).toEqual(["[guuey] MCP tools attached: ggui (2)"]);
  });

  it("names a server whose listing FAILS once and answers no tools, so the turn goes on (guuey#3955)", async () => {
    const lines: string[] = [];
    const toolset = {
      getTools: async () => {
        throw new Error("fetch https://relay.example/cap/abc failed");
      },
    };
    const [wrapped] = instrumentToolsets([{ name: "guuey-memory", toolset }], (line) => lines.push(line)) as [
      { getTools: () => Promise<unknown[]> },
    ];
    expect(await wrapped.getTools()).toEqual([]);
    expect(await wrapped.getTools()).toEqual([]);
    expect(lines).toEqual(['[guuey] MCP toolset "guuey-memory" listTools FAILED: other error']);
  });

  it("does not wait for a server that never answers", async () => {
    const lines: string[] = [];
    let calls = 0;
    const toolset = {
      getTools: () => {
        calls += 1;
        return new Promise<unknown[]>(() => undefined);
      },
    };
    const [wrapped] = instrumentToolsets([{ name: "slow", toolset }], (line) => lines.push(line), 20) as [
      { getTools: () => Promise<unknown[]> },
    ];
    expect(await wrapped.getTools()).toEqual([]);
    expect(await wrapped.getTools()).toEqual([]);
    expect(calls).toBe(1);
    expect(lines).toEqual(['[guuey] MCP toolset "slow" listTools FAILED: no answer in time']);
  });

  it("asks every server at once in the turn's first round, so silent servers do not add up", async () => {
    const asked: string[] = [];
    const contexts: unknown[] = [];
    const silent = (name: string) => ({
      name,
      toolset: {
        getTools: (context: unknown) => {
          asked.push(name);
          contexts.push(context);
          return new Promise<unknown[]>(() => undefined);
        },
      },
    });
    const good = {
      name: "good",
      toolset: {
        getTools: async (context: unknown) => {
          asked.push("good");
          contexts.push(context);
          return [{ name: "t" }];
        },
      },
    };
    const wrapped = instrumentToolsets([silent("a"), silent("b"), silent("c"), good], () => undefined, 60) as { getTools: (context: unknown) => Promise<unknown[]> }[];
    const context = { turn: 1 };
    const started = Date.now();
    const first = wrapped[0]!.getTools(context);
    expect(asked).toEqual(["a", "b", "c", "good"]);
    const listed = [await first];
    for (const toolset of wrapped.slice(1)) listed.push(await toolset.getTools(context)); // one after another, as the ADK does
    expect(listed).toEqual([[], [], [], [{ name: "t" }]]);
    expect(Date.now() - started).toBeLessThan(150); // one deadline, not three
    expect(contexts.every((seen) => seen === context)).toBe(true);
    // Later rounds ask again, one server per call, and never the silent ones.
    for (const toolset of wrapped) await toolset.getTools(context);
    expect(asked).toEqual(["a", "b", "c", "good", "good"]);
  });

  it("offers the tools again once the server lists them again", async () => {
    let up = false;
    const toolset = {
      getTools: async () => {
        if (!up) throw new Error("down");
        return [{ name: "t" }];
      },
    };
    const [wrapped] = instrumentToolsets([{ name: "s", toolset }], () => undefined) as [{ getTools: () => Promise<unknown[]> }];
    expect(await wrapped.getTools()).toEqual([]);
    up = true;
    expect(await wrapped.getTools()).toEqual([{ name: "t" }]);
  });

  it("passes a toolset without getTools through untouched", () => {
    const lines: string[] = [];
    const toolset = { params: { type: "StreamableHTTPConnectionParams", url: "https://x" } };
    const [out] = instrumentToolsets([{ name: "todo", toolset }], (line) => lines.push(line));
    expect(out).toBe(toolset);
    expect(lines).toEqual([]);
  });
});
