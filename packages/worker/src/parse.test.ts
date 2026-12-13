import { describe, it, expect } from "vitest";
import { parseControl, isInvoke, isShutdown } from "./parse.js";
import { readEvent, isText, isDone, isError, isHello, isSuspend } from "./parse.js";

const INVOKE = JSON.stringify({
  type: "invoke",
  input: "hi",
  identity: { userId: "u1", authMode: "anonymous" },
  fs: { app: "/app", home: "/home", session: "/session" },
  history: [{ role: "user", text: "earlier" }],
});

describe("parseControl", () => {
  it("parses a valid invoke into a typed Invoke", () => {
    const msg = parseControl(INVOKE);
    expect(isInvoke(msg)).toBe(true);
    if (isInvoke(msg)) {
      expect(msg.input).toBe("hi");
      expect(msg.identity.userId).toBe("u1");
      expect(msg.fs.session).toBe("/session");
      expect(msg.history).toEqual([{ role: "user", text: "earlier" }]);
    }
  });

  it("parses shutdown", () => {
    expect(isShutdown(parseControl(JSON.stringify({ type: "shutdown" })))).toBe(true);
  });

  it("defaults a missing history to []", () => {
    const noHist = JSON.stringify({
      type: "invoke",
      input: "x",
      identity: { userId: "u", authMode: "authenticated" },
      fs: { app: "/app", home: "/home", session: "/session" },
    });
    const msg = parseControl(noHist);
    if (isInvoke(msg)) expect(msg.history).toEqual([]);
    else throw new Error("expected invoke");
  });

  it("throws on non-JSON", () => {
    expect(() => parseControl("not json")).toThrow(/non-JSON control line/);
  });

  it("throws on an invoke missing required fields", () => {
    expect(() => parseControl(JSON.stringify({ type: "invoke", input: "x" }))).toThrow(/invoke/);
  });

  it("returns a well-formed line of an unknown control type as UnknownControl, never throws (guuey#3434)", () => {
    expect(parseControl(JSON.stringify({ type: "frobnicate" }))).toEqual({ type: "unknown", rawType: "frobnicate" });
  });

  it("still throws on a control line with no string type", () => {
    expect(() => parseControl(JSON.stringify({ input: "x" }))).toThrow(/no string `type`/);
    expect(() => parseControl(JSON.stringify({ type: 7 }))).toThrow(/no string `type`/);
  });

  it("round-trips priorMemory (array) + priorState (JsonValue) onto the typed Invoke", () => {
    const withPrior = JSON.stringify({
      type: "invoke",
      input: "go",
      identity: { userId: "u", authMode: "authenticated" },
      fs: { app: "/app", home: "/home", session: "/session" },
      history: [],
      priorMemory: [{ key: "name", value: "Ada" }, { value: 42 }],
      priorState: { step: 1, items: ["a", "b"] },
    });
    const msg = parseControl(withPrior);
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect(msg.priorMemory).toEqual([{ key: "name", value: "Ada" }, { value: 42 }]);
    expect(msg.priorState).toEqual({ step: 1, items: ["a", "b"] });
  });

  it("carries a non-empty firstImpression.variance onto the Invoke (guuey#1256)", () => {
    const msg = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "hi",
        identity: { userId: "u", authMode: "anonymous" },
        fs: { app: "/app", home: "/home", session: "/session" },
        history: [],
        firstImpression: { chipKey: "hello", intent: "welcome", contract: { propsSpec: { properties: {} } }, blueprintId: "bp_hero", variance: { aesthetic: "hero-fill" } },
      }),
    );
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect(msg.firstImpression).toEqual({
      chipKey: "hello",
      intent: "welcome",
      contract: { propsSpec: { properties: {} } },
      blueprintId: "bp_hero",
      variance: { aesthetic: "hero-fill" },
    });
  });

  it("drops an empty firstImpression.variance and ignores an unknown top-level key (N-1, #1213)", () => {
    const msg = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "hi",
        identity: { userId: "u", authMode: "anonymous" },
        fs: { app: "/app", home: "/home", session: "/session" },
        history: [],
        firstImpression: { chipKey: "hello", intent: "welcome", contract: { propsSpec: { properties: {} } }, variance: {}, futureField: "ignored" },
      }),
    );
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect(msg.firstImpression).toEqual({ chipKey: "hello", intent: "welcome", contract: { propsSpec: { properties: {} } } });
  });

  it("omits priorMemory/priorState when absent (no empty keys)", () => {
    const msg = parseControl(INVOKE);
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect("priorMemory" in msg).toBe(false);
    expect("priorState" in msg).toBe(false);
  });

  it("drops malformed priorMemory entries (no `value`) and an empty array maps to undefined", () => {
    const msg = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "go",
        identity: { userId: "u", authMode: "anonymous" },
        fs: { app: "/app", home: "/home", session: "/session" },
        priorMemory: [{ key: "noValue" }, "notAnObject", { value: "kept" }],
      })
    );
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect(msg.priorMemory).toEqual([{ value: "kept" }]);
  });

  it("preserves a falsy priorState (e.g. null) — `!== undefined` gate, not truthiness", () => {
    const msg = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "go",
        identity: { userId: "u", authMode: "anonymous" },
        fs: { app: "/app", home: "/home", session: "/session" },
        priorState: null,
      })
    );
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect("priorState" in msg).toBe(true);
    expect(msg.priorState).toBeNull();
  });

  it("round-trips userMemory (Task 3 prompted-file memory) onto the typed Invoke", () => {
    const withMemory = JSON.stringify({
      type: "invoke",
      input: "go",
      identity: { userId: "u", authMode: "authenticated" },
      fs: { app: "/app", home: "/home", session: "/session" },
      history: [],
      userMemory: "# Notes\nUser likes tea.",
    });
    const msg = parseControl(withMemory);
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect(msg.userMemory).toBe("# Notes\nUser likes tea.");
  });

  it("omits userMemory when absent (no empty key) — distinct from priorMemory/priorState", () => {
    const msg = parseControl(INVOKE);
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect("userMemory" in msg).toBe(false);
  });

  it("round-trips memoryAttached (boolean) onto the typed Invoke (memory-mcp T5 SAVE-gate signal)", () => {
    const withAttach = JSON.stringify({
      type: "invoke",
      input: "go",
      identity: { userId: "u", authMode: "authenticated" },
      fs: { app: "/app", home: "/home", session: "/session" },
      history: [],
      memoryAttached: true,
    });
    const msg = parseControl(withAttach);
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect(msg.memoryAttached).toBe(true);
  });

  describe("withheldTools — the tools the Router withholds from THIS turn's catalog", () => {
    const base = {
      type: "invoke",
      input: "go",
      identity: { userId: "u", authMode: "anonymous" },
      fs: { app: "/app", home: "/home", session: "/session" },
      history: [],
    };
    const parse = (extra: object) => {
      const msg = parseControl(JSON.stringify({ ...base, ...extra }));
      if (!isInvoke(msg)) throw new Error("expected invoke");
      return msg;
    };

    it("round-trips well-formed {server, tool} entries onto the typed Invoke", () => {
      expect(parse({ withheldTools: [{ server: "ggui", tool: "ggui_consume" }] }).withheldTools).toEqual([
        { server: "ggui", tool: "ggui_consume" },
      ]);
    });

    it("drops malformed entries and keeps the rest; an entry carries only server + tool", () => {
      const msg = parse({
        withheldTools: [
          { server: "ggui", tool: "ggui_consume", extra: 1 },
          { server: "", tool: "x" },
          { server: "a" },
          { tool: "b" },
          { server: 3, tool: "c" },
          "ggui.ggui_consume",
          null,
        ],
      });
      expect(msg.withheldTools).toEqual([{ server: "ggui", tool: "ggui_consume" }]);
    });

    it("omits the field when absent, not an array, or nothing well-formed remains — the full catalog", () => {
      expect("withheldTools" in parse({})).toBe(false);
      expect("withheldTools" in parse({ withheldTools: "ggui_consume" })).toBe(false);
      expect("withheldTools" in parse({ withheldTools: [] })).toBe(false);
      expect("withheldTools" in parse({ withheldTools: [{ server: "", tool: "" }] })).toBe(false);
    });
  });

  describe("firstImpressionShown — the welcome card the Router already drew", () => {
    const base = {
      type: "invoke",
      input: "Hi!",
      identity: { userId: "u", authMode: "anonymous" },
      fs: { app: "/app", home: "/home", session: "/session" },
      history: [],
    };
    const parse = (extra: object) => {
      const msg = parseControl(JSON.stringify({ ...base, ...extra }));
      if (!isInvoke(msg)) throw new Error("expected invoke");
      return msg;
    };
    const shown = { heading: "Welcome to Harbor Books", message: "Glad you're here.", options: ["Find a book", "Opening hours"] };

    it("round-trips a well-formed card onto the typed Invoke, carrying only its three fields", () => {
      expect(parse({ firstImpressionShown: { ...shown, extra: 1 } }).firstImpressionShown).toEqual(shown);
      expect(parse({ firstImpressionShown: { ...shown, options: [] } }).firstImpressionShown).toEqual({ ...shown, options: [] });
    });

    it("drops the whole value when any field is malformed, never part of it", () => {
      for (const bad of [
        "Welcome",
        null,
        { ...shown, heading: "" },
        { ...shown, heading: 3 },
        { message: shown.message, options: shown.options },
        { ...shown, message: undefined },
        { ...shown, options: "Find a book" },
        { ...shown, options: ["Find a book", 2] },
      ]) {
        expect("firstImpressionShown" in parse({ firstImpressionShown: bad })).toBe(false);
      }
    });

    it("omits the field when absent: no card was drawn", () => {
      expect("firstImpressionShown" in parse({})).toBe(false);
    });
  });

  it("round-trips gguiAttached (boolean) onto the typed Invoke — the ggui-rail gate (guuey#630; first impression only since #3413)", () => {
    const withRail = JSON.stringify({
      type: "invoke",
      input: "go",
      identity: { userId: "u", authMode: "anonymous" },
      fs: { app: "/app", home: "/home", session: "/session" },
      history: [],
      gguiAttached: true,
    });
    const msg = parseControl(withRail);
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect(msg.gguiAttached).toBe(true);
  });

  it("omits gguiAttached when absent or non-boolean — fail-closed: no rail, no card promise", () => {
    const bare = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "go",
        identity: { userId: "u", authMode: "anonymous" },
        fs: { app: "/app", home: "/home", session: "/session" },
        history: [],
      }),
    );
    if (!isInvoke(bare)) throw new Error("expected invoke");
    expect("gguiAttached" in bare).toBe(false);
    const nonBool = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "go",
        identity: { userId: "u", authMode: "anonymous" },
        fs: { app: "/app", home: "/home", session: "/session" },
        history: [],
        gguiAttached: "yes",
      }),
    );
    if (!isInvoke(nonBool)) throw new Error("expected invoke");
    expect("gguiAttached" in nonBool).toBe(false);
  });

  it("round-trips fsBound (boolean) onto the typed Invoke — the host's built-in tool gate (guuey#234)", () => {
    const withBound = JSON.stringify({
      type: "invoke",
      input: "go",
      identity: { userId: "u", authMode: "anonymous" },
      fs: { app: "/app", home: "/home", session: "/session" },
      history: [],
      fsBound: true,
    });
    const msg = parseControl(withBound);
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect(msg.fsBound).toBe(true);
  });

  it("omits fsBound when absent or non-boolean — a missing signal reads as NOT bound (fail-closed)", () => {
    const bare = parseControl(INVOKE);
    if (!isInvoke(bare)) throw new Error("expected invoke");
    expect("fsBound" in bare).toBe(false);
    const nonBool = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "go",
        identity: { userId: "u", authMode: "anonymous" },
        fs: { app: "/app", home: "/home", session: "/session" },
        fsBound: "true",
      }),
    );
    if (!isInvoke(nonBool)) throw new Error("expected invoke");
    expect("fsBound" in nonBool).toBe(false);
  });

  it("round-trips resourceCount (positive integer) onto the typed Invoke (guuey#456 B4 app-resources hint)", () => {
    const withCount = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "go",
        identity: { userId: "u", authMode: "anonymous" },
        fs: { app: "/app", home: "/home", session: "/session" },
        history: [],
        fsBound: true,
        resourceCount: 3,
      }),
    );
    if (!isInvoke(withCount)) throw new Error("expected invoke");
    expect(withCount.resourceCount).toBe(3);
  });

  it("omits resourceCount when absent, zero, negative, fractional, or non-number — 'no resources' is always the ABSENT field", () => {
    const bare = parseControl(INVOKE);
    if (!isInvoke(bare)) throw new Error("expected invoke");
    expect("resourceCount" in bare).toBe(false);
    for (const bad of [0, -1, 1.5, "3", null, true]) {
      const msg = parseControl(
        JSON.stringify({
          type: "invoke",
          input: "go",
          identity: { userId: "u", authMode: "anonymous" },
          fs: { app: "/app", home: "/home", session: "/session" },
          resourceCount: bad,
        }),
      );
      if (!isInvoke(msg)) throw new Error("expected invoke");
      expect("resourceCount" in msg).toBe(false);
    }
  });

  it("omits memoryAttached when absent or non-boolean (never lands as undefined)", () => {
    const bare = parseControl(INVOKE);
    if (!isInvoke(bare)) throw new Error("expected invoke");
    expect("memoryAttached" in bare).toBe(false);
    // A non-boolean is dropped, not coerced.
    const nonBool = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "go",
        identity: { userId: "u", authMode: "authenticated" },
        fs: { app: "/app", home: "/home", session: "/session" },
        memoryAttached: "yes",
      }),
    );
    if (!isInvoke(nonBool)) throw new Error("expected invoke");
    expect("memoryAttached" in nonBool).toBe(false);
  });

  it("round-trips profileAccess (cross-app profile T7) onto the typed Invoke", () => {
    const rw = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "go",
        identity: { userId: "u", authMode: "authenticated" },
        fs: { app: "/app", home: "/home", session: "/session" },
        profileAccess: "read-write",
      }),
    );
    if (!isInvoke(rw)) throw new Error("expected invoke");
    expect(rw.profileAccess).toBe("read-write");
    const ro = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "go",
        identity: { userId: "u", authMode: "authenticated" },
        fs: { app: "/app", home: "/home", session: "/session" },
        profileAccess: "read",
      }),
    );
    if (!isInvoke(ro)) throw new Error("expected invoke");
    expect(ro.profileAccess).toBe("read");
  });

  it("omits profileAccess when absent or not a known enum value (never lands as undefined)", () => {
    const bare = parseControl(INVOKE);
    if (!isInvoke(bare)) throw new Error("expected invoke");
    expect("profileAccess" in bare).toBe(false);
    // An out-of-enum string (e.g. the reject-me 'write') is dropped, not coerced.
    const bad = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "go",
        identity: { userId: "u", authMode: "authenticated" },
        fs: { app: "/app", home: "/home", session: "/session" },
        profileAccess: "write",
      }),
    );
    if (!isInvoke(bad)) throw new Error("expected invoke");
    expect("profileAccess" in bad).toBe(false);
  });

  it("round-trips profileSections (cross-app profile T7 recall push), dropping malformed entries", () => {
    const msg = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "go",
        identity: { userId: "u", authMode: "authenticated" },
        fs: { app: "/app", home: "/home", session: "/session" },
        profileSections: [
          { app: "Todoist", content: "likes tea" },
          { app: "", content: "[…older profile sections from 1 app(s) omitted at 64 KiB…]" },
          { app: "no-content" }, // malformed — dropped
          { content: "no-app" }, // malformed — dropped
          "not-an-object", // malformed — dropped
        ],
      }),
    );
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect(msg.profileSections).toEqual([
      { app: "Todoist", content: "likes tea" },
      { app: "", content: "[…older profile sections from 1 app(s) omitted at 64 KiB…]" },
    ]);
  });

  it("omits profileSections when absent or when no entry survives", () => {
    const bare = parseControl(INVOKE);
    if (!isInvoke(bare)) throw new Error("expected invoke");
    expect("profileSections" in bare).toBe(false);
    const allBad = parseControl(
      JSON.stringify({
        type: "invoke",
        input: "go",
        identity: { userId: "u", authMode: "authenticated" },
        fs: { app: "/app", home: "/home", session: "/session" },
        profileSections: [{ app: 1, content: 2 }, "x"],
      }),
    );
    if (!isInvoke(allBad)) throw new Error("expected invoke");
    expect("profileSections" in allBad).toBe(false);
  });
});

describe("readEvent (Worker→Router fd-3 events)", () => {
  it("parses text / done / error", () => {
    expect(readEvent(JSON.stringify({ type: "text", text: "hi" }))).toEqual({
      type: "text",
      text: "hi",
    });
    const done = readEvent(JSON.stringify({ type: "done", stopReason: "end_turn", result: "ok" }));
    expect(isDone(done)).toBe(true);
    if (isDone(done)) expect(done.result).toBe("ok");
    expect(isError(readEvent(JSON.stringify({ type: "error", message: "boom" })))).toBe(true);
    expect(isText(readEvent(JSON.stringify({ type: "text", text: "x" })))).toBe(true);
  });

  it("done normalizes an unknown stopReason to end_turn + defaults a missing result", () => {
    const d = readEvent(JSON.stringify({ type: "done", stopReason: "weird" }));
    expect(d).toEqual({ type: "done", stopReason: "end_turn", result: "" });
  });

  it("throws on non-JSON, non-object and missing text", () => {
    expect(() => readEvent("nope")).toThrow(/non-JSON event line/);
    // A valid-JSON, non-object line (e.g. a bare number) is a protocol violation.
    expect(() => readEvent("42")).toThrow(/event line is not an object/);
    expect(() => readEvent(JSON.stringify({ type: "text" }))).toThrow(/text event missing string/);
  });

  it("returns an unknown event type as UnknownEvent, never throws (guuey#3434)", () => {
    expect(readEvent(JSON.stringify({ type: "frob" }))).toEqual({ type: "unknown", rawType: "frob" });
  });

  it("an event carries no identity: userId, appId, threadId or authMode on a worker line is never parsed into the event", () => {
    const planted = { userId: "u-other", appId: "app-other", threadId: "t-other", authMode: "authenticated" };
    const events = [
      readEvent(JSON.stringify({ type: "text", text: "hi", ...planted })),
      readEvent(JSON.stringify({ type: "done", stopReason: "end_turn", result: "ok", ...planted })),
      readEvent(JSON.stringify({ type: "error", message: "boom", ...planted })),
      readEvent(JSON.stringify({ type: "hello", framework: "vanilla", ...planted })),
    ];
    for (const event of events) {
      for (const key of Object.keys(planted)) expect(Object.keys(event)).not.toContain(key);
    }
  });

  it("parses hello with sdkName/sdkVersion present", () => {
    const ev = readEvent(
      JSON.stringify({
        type: "hello",
        framework: "claude-agent-sdk",
        sdkName: "@anthropic-ai/claude-agent-sdk",
        sdkVersion: "0.3.199",
      }),
    );
    expect(isHello(ev)).toBe(true);
    if (isHello(ev)) {
      expect(ev.framework).toBe("claude-agent-sdk");
      expect(ev.sdkName).toBe("@anthropic-ai/claude-agent-sdk");
      expect(ev.sdkVersion).toBe("0.3.199");
    }
  });

  it("parses hello, normalizing missing/null sdkName/sdkVersion to null", () => {
    const ev = readEvent(JSON.stringify({ type: "hello", framework: "vanilla" }));
    expect(isHello(ev)).toBe(true);
    if (isHello(ev)) {
      expect(ev.sdkName).toBeNull();
      expect(ev.sdkVersion).toBeNull();
    }
    const ev2 = readEvent(
      JSON.stringify({ type: "hello", framework: "vanilla", sdkName: null, sdkVersion: null }),
    );
    if (isHello(ev2)) {
      expect(ev2.sdkName).toBeNull();
      expect(ev2.sdkVersion).toBeNull();
    }
  });

  it("throws on hello missing string `framework`", () => {
    expect(() => readEvent(JSON.stringify({ type: "hello" }))).toThrow(
      /hello event missing string `framework`/,
    );
  });
});

describe("readEvent — hello capabilities (additive-optional)", () => {
  const hello = (extra: object) =>
    JSON.stringify({ type: "hello", framework: "google-adk", sdkName: "@google/adk", sdkVersion: "2.1.0", ...extra });

  it("keeps a list of strings", () => {
    expect(readEvent(hello({ capabilities: ["adk.host-completion", "future.thing"] }))).toEqual({
      type: "hello",
      framework: "google-adk",
      sdkName: "@google/adk",
      sdkVersion: "2.1.0",
      capabilities: ["adk.host-completion", "future.thing"],
    });
  });

  it("reads any other shape, an empty list, or absence as none: no key, never a throw", () => {
    const none = { type: "hello", framework: "google-adk", sdkName: "@google/adk", sdkVersion: "2.1.0" };
    for (const extra of [{}, { capabilities: [] }, { capabilities: "adk.host-completion" }, { capabilities: ["ok", 7] }, { capabilities: null }]) {
      expect(readEvent(hello(extra))).toEqual(none);
    }
  });
});

describe("readEvent — hello parts, one state per invoke part (additive-optional)", () => {
  const base = { type: "hello", framework: "claude-agent-sdk", sdkName: "@anthropic-ai/claude-agent-sdk", sdkVersion: "1.0.0" };
  const hello = (extra: object) => JSON.stringify({ ...base, ...extra });

  it("keeps an array of the known states, in order", () => {
    expect(readEvent(hello({ parts: ["native", "file", "file-unreadable"] }))).toEqual({
      ...base,
      parts: ["native", "file", "file-unreadable"],
    });
  });

  it("reads a state it does not know as \"unknown\" for that entry, never dropping the array", () => {
    expect(readEvent(hello({ parts: ["file", "transcribed", "native"] }))).toEqual({
      ...base,
      parts: ["file", "unknown", "native"],
    });
  });

  it("reads any other shape, or absence, as no parts: no key, never a throw", () => {
    for (const extra of [{}, { parts: "file" }, { parts: ["file", 7] }, { parts: null }, { parts: { 0: "file" } }]) {
      expect(readEvent(hello(extra))).toEqual(base);
    }
  });
});

describe("mcpAvailability (guuey#901) — each OAuth server's availability this turn", () => {
  const base = {
    type: "invoke",
    input: "go",
    identity: { userId: "u", authMode: "authenticated" },
    fs: { app: "/app", home: "/home", session: "/session" },
    history: [],
  };

  it("round-trips well-formed entries onto the typed Invoke, in order", () => {
    const msg = parseControl(
      JSON.stringify({
        ...base,
        mcpAvailability: [
          { server: "platform", state: "connected" },
          { server: "linear", state: "needs_authorization" },
        ],
      }),
    );
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect(msg.mcpAvailability).toEqual([
      { server: "platform", state: "connected" },
      { server: "linear", state: "needs_authorization" },
    ]);
  });

  it("drops a malformed entry (no server / empty server / out-of-enum state) and keeps the rest", () => {
    const msg = parseControl(
      JSON.stringify({
        ...base,
        mcpAvailability: [
          { server: "platform", state: "connected" },
          { state: "connected" },
          { server: "", state: "denied" },
          { server: "x", state: "ready" },
          "platform",
          null,
        ],
      }),
    );
    if (!isInvoke(msg)) throw new Error("expected invoke");
    expect(msg.mcpAvailability).toEqual([{ server: "platform", state: "connected" }]);
  });

  it("is ABSENT when the field is missing, not an array, or has no well-formed entry — never an empty list", () => {
    for (const bad of [undefined, [], {}, "connected", [{ server: "x", state: "nope" }]]) {
      const msg = parseControl(JSON.stringify({ ...base, mcpAvailability: bad }));
      if (!isInvoke(msg)) throw new Error("expected invoke");
      expect("mcpAvailability" in msg).toBe(false);
    }
  });
});

describe("suspend / resume — the pause offer and the resume on the invoke", () => {
  const base = {
    type: "invoke",
    input: "Approved: send_email",
    identity: { userId: "u1", authMode: "authenticated" },
    fs: { app: "/app", home: "/home", session: "/session" },
    history: [],
  };
  const answer = { askId: "approval_call_1", toolCallId: "call_1", status: "resolved" };
  const goodResume = { envelope: '{"state":"x"}', answers: [answer], pausedUserSeq: 4 };
  const invokeOf = (extra: object) => {
    const msg = parseControl(JSON.stringify({ ...base, ...extra }));
    if (!isInvoke(msg)) throw new Error("expected invoke");
    return msg;
  };

  it("round-trips a well-formed offer and resume onto the typed Invoke", () => {
    const msg = invokeOf({ suspend: { maxEnvelopeBytes: 1024 }, resume: goodResume });
    expect(msg.suspend).toEqual({ maxEnvelopeBytes: 1024 });
    expect(msg.resume).toEqual(goodResume);
  });

  it("keeps a resume without pausedUserSeq, and carries only the known fields", () => {
    const msg = invokeOf({
      suspend: { maxEnvelopeBytes: 8, extra: true },
      resume: { envelope: "e", answers: [{ ...answer, status: "declined", note: "x" }], other: 1 },
    });
    expect(msg.suspend).toEqual({ maxEnvelopeBytes: 8 });
    expect(msg.resume).toEqual({
      envelope: "e",
      answers: [{ askId: "approval_call_1", toolCallId: "call_1", status: "declined" }],
    });
  });

  it("omits both fields when absent: an ordinary turn", () => {
    const msg = invokeOf({});
    expect("suspend" in msg).toBe(false);
    expect("resume" in msg).toBe(false);
  });

  it("drops a malformed offer, never throwing", () => {
    for (const bad of [null, "yes", 5, [], {}, { maxEnvelopeBytes: 0 }, { maxEnvelopeBytes: -1 },
      { maxEnvelopeBytes: 1.5 }, { maxEnvelopeBytes: "1024" }]) {
      const msg = invokeOf({ suspend: bad });
      expect("suspend" in msg).toBe(false);
      expect(msg.input).toBe("Approved: send_email");
    }
  });

  it("drops the WHOLE resume when any part is malformed, never throwing", () => {
    const bads = [
      null,
      "resume",
      { ...goodResume, envelope: 7 },
      { ...goodResume, envelope: "" },
      { ...goodResume, answers: [] },
      { ...goodResume, answers: "all" },
      { ...goodResume, answers: [answer, { ...answer, status: "approved" }] },
      { ...goodResume, answers: [answer, { ...answer, askId: "" }] },
      { ...goodResume, answers: [answer, { askId: "a", status: "resolved" }] },
      { ...goodResume, answers: [answer, null] },
      { ...goodResume, pausedUserSeq: -1 },
      { ...goodResume, pausedUserSeq: 1.5 },
      { ...goodResume, pausedUserSeq: "4" },
    ];
    for (const bad of bads) {
      const msg = invokeOf({ suspend: { maxEnvelopeBytes: 64 }, resume: bad });
      expect("resume" in msg).toBe(false);
      // A bad resume never takes a good offer with it.
      expect(msg.suspend).toEqual({ maxEnvelopeBytes: 64 });
    }
  });
});

describe("readEvent — suspend (Router-plane, like hello)", () => {
  it("round-trips a suspend event", () => {
    const ev = readEvent(
      JSON.stringify({ type: "suspend", envelope: '{"s":1}', askIds: ["approval_a", "approval_b"] }),
    );
    expect(isSuspend(ev)).toBe(true);
    expect(ev).toEqual({ type: "suspend", envelope: '{"s":1}', askIds: ["approval_a", "approval_b"] });
  });

  it("throws on a malformed suspend, like any malformed line", () => {
    expect(() => readEvent(JSON.stringify({ type: "suspend", askIds: [] }))).toThrow(
      /suspend event missing string `envelope`/,
    );
    expect(() => readEvent(JSON.stringify({ type: "suspend", envelope: 3, askIds: [] }))).toThrow(
      /suspend event missing string `envelope`/,
    );
    expect(() => readEvent(JSON.stringify({ type: "suspend", envelope: "e" }))).toThrow(
      /suspend event `askIds` must be a list of strings/,
    );
    expect(() => readEvent(JSON.stringify({ type: "suspend", envelope: "e", askIds: ["a", 1] }))).toThrow(
      /suspend event `askIds` must be a list of strings/,
    );
  });
});
