import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseA2uiActionText, writeA2uiActionText } from "@guuey/mcp-apps-host/narrowing";
import { buildInvokeBody } from "./invoke-body.js";
import { WIDGET_INVOKE_BODY_CASES } from "./fixtures/widget-invoke-body-cases.js";

/**
 * guuey#1213 — the wire shape has a fixture, and the fixture is the code's
 * truth. `fixtures/widget-invoke-bodies.json` is consumed by the pod's
 * `rolling-release.test.ts` (current bodies vs the PREVIOUS release's frozen
 * validator) and copied into the pod's `prev-release/<tag>/` set at each
 * release tag (previous bodies vs the CURRENT validator). Regenerate with
 * `npx tsx src/fixtures/write-widget-invoke-bodies.ts` from this package (tsx is not one of its dependencies)
 * — never by hand.
 */
const FIXTURE = new URL("./fixtures/widget-invoke-bodies.json", import.meta.url);

describe("buildInvokeBody — the one wire shape", () => {
  it("omits absent optional keys entirely (never an undefined-valued key on the wire)", () => {
    const body = buildInvokeBody({ input: "ping", clientMessageId: "cm_1" });
    expect(Object.keys(body)).toEqual(["input", "clientMessageId"]);
    expect(JSON.parse(JSON.stringify(body))).toEqual({ input: "ping", clientMessageId: "cm_1" });
  });

  it("a null threadId (first contact) is not sent; a minted one is", () => {
    expect(buildInvokeBody({ input: "a", clientMessageId: "c", threadId: null })).not.toHaveProperty("threadId");
    expect(buildInvokeBody({ input: "a", clientMessageId: "c", threadId: "thr_1" }).threadId).toBe("thr_1");
  });

  it("carries a card tap's labels verbatim when given, as the last key; a plain turn carries no tapLabels key (guuey#2031)", () => {
    const body = buildInvokeBody({ input: "<ggui_directive", clientMessageId: "c", tapLabels: ["Opening hours", null] });
    expect(Object.keys(body)).toEqual(["input", "clientMessageId", "tapLabels"]);
    expect(body.tapLabels).toEqual(["Opening hours", null]);
    expect(buildInvokeBody({ input: "hi", clientMessageId: "c" })).not.toHaveProperty("tapLabels");
  });

  it("carries image attachments verbatim as the last key; a turn without them carries no attachments key (guuey#2293)", () => {
    const image = { kind: "inline" as const, mimeType: "image/png" as const, data: "iVBORw0KGgo=" };
    const body = buildInvokeBody({ input: "make flashcards", clientMessageId: "c", tapLabels: ["x"], attachments: [image] });
    expect(Object.keys(body)).toEqual(["input", "clientMessageId", "tapLabels", "attachments"]);
    expect(body.attachments).toEqual([image]);
    expect(buildInvokeBody({ input: "hi", clientMessageId: "c" })).not.toHaveProperty("attachments");
    expect(buildInvokeBody({ input: "hi", clientMessageId: "c", attachments: [] })).not.toHaveProperty("attachments");
  });

  it("carries an input kind only beside an empty input, as the last key; beside text the text is the turn (guuey#2549)", () => {
    const body = buildInvokeBody({ input: "", clientMessageId: "c", tapLabels: ["x"], inputKind: "context-only" });
    expect(Object.keys(body)).toEqual(["input", "clientMessageId", "tapLabels", "inputKind"]);
    expect(body.inputKind).toBe("context-only");
    expect(buildInvokeBody({ input: "hi", clientMessageId: "c", inputKind: "context-only" })).not.toHaveProperty("inputKind");
    expect(buildInvokeBody({ input: "hi", clientMessageId: "c" })).not.toHaveProperty("inputKind");
  });

  it("carries the message's context verbatim as the last key; an empty list or none carries no turnContext key", () => {
    const turnContext = [{ type: "text" as const, text: "The visitor is on the Pro plan." }];
    const body = buildInvokeBody({ input: "", clientMessageId: "c", inputKind: "context-only", turnContext });
    expect(Object.keys(body)).toEqual(["input", "clientMessageId", "inputKind", "turnContext"]);
    expect(body.turnContext).toEqual(turnContext);
    expect(buildInvokeBody({ input: "hi", clientMessageId: "c" })).not.toHaveProperty("turnContext");
    expect(buildInvokeBody({ input: "hi", clientMessageId: "c", turnContext: [] })).not.toHaveProperty("turnContext");
  });

  it("carries capabilities, pageContext and mode verbatim, in the wire's key order", () => {
    const body = buildInvokeBody({
      input: "x",
      threadId: "t",
      clientMessageId: "c",
      capabilities: { hitl: { ask: true, grantModes: true } },
      pageContext: { hostOrigin: "https://h.example" },
      mode: "guest",
    });
    expect(Object.keys(body)).toEqual(["input", "threadId", "clientMessageId", "capabilities", "pageContext", "mode"]);
  });
});

describe("the widget's canonical bodies are pinned as the fixture (guuey#1213)", () => {
  it("fixtures/widget-invoke-bodies.json equals the builder's output for every canonical case, byte for byte", () => {
    const expected = {
      $schema: "guuey/widget-invoke-bodies@1",
      generatedBy: "oss/packages/agent-client/src/fixtures/widget-invoke-body-cases.ts WIDGET_INVOKE_BODY_CASES",
      cases: WIDGET_INVOKE_BODY_CASES.map((c) => ({ name: c.name, why: c.why, body: buildInvokeBody(c.input) })),
    };
    const onDisk = readFileSync(FIXTURE, "utf8");
    expect(onDisk).toBe(`${JSON.stringify(expected, null, 2)}\n`);
  });

  it("the case list covers the shapes the widget actually sends: init-origin-only, a full page block, a page block without context, a mode pin, the SDK minimum, a card tap with its labels, a turn with an image, a turn with an image by link, a turn without words, an A2UI action turn, the A2UI catalogs advertisement, and the client's own version", () => {
    const names = WIDGET_INVOKE_BODY_CASES.map((c) => c.name);
    expect(names).toEqual([
      "session-open-init-origin",
      "turn-with-page",
      "turn-with-page-no-context",
      "guest-mode-pin",
      "sdk-minimal",
      "card-tap-with-labels",
      "turn-with-image",
      "turn-with-image-link",
      "turn-context-only",
      "a2ui-action-turn",
      "capabilities-a2ui-catalogs",
      "client-version",
    ]);
    const withPath = WIDGET_INVOKE_BODY_CASES.filter((c) => c.input.pageContext?.path !== undefined);
    // Every path-bearing block the widget builds also carries title + hostOrigin (WidgetChat's onPage).
    for (const c of withPath) {
      expect(c.input.pageContext?.title).toBeDefined();
      expect(c.input.pageContext?.hostOrigin).toBeDefined();
    }
  });
});

describe("the A2UI action turn's case is the writer's own text (guuey#2384, spec §9.3, §10 F3)", () => {
  it("its input is exactly what writeA2uiActionText writes for the press, under the turn's own clientMessageId, and it rides no new body field", () => {
    const c = WIDGET_INVOKE_BODY_CASES.find((x) => x.name === "a2ui-action-turn");
    if (c === undefined) throw new Error("the a2ui-action-turn case is missing");
    const written = writeA2uiActionText(
      {
        surfaceId: "booking",
        name: "submit_booking",
        sourceComponentId: "submit",
        actionId: "cm_0009",
        context: { name: "Ada Lovelace", guests: 2, note: "Window seat <please>", newsletter: true },
      },
      {
        label: "Book",
        pairs: [
          { label: "Name", value: "Ada Lovelace" },
          { label: "Guests", value: "2" },
          { label: "Note", value: "Window seat <please>" },
          { label: "Newsletter", value: "Yes" },
        ],
      },
    );
    expect(c.input.input).toBe(written);
    expect(parseA2uiActionText(c.input.input)?.actionId).toBe(c.input.clientMessageId);
    // V1 adds no invoke-body field: the body's keys are an ordinary turn's.
    expect(Object.keys(buildInvokeBody(c.input))).toEqual(["input", "threadId", "clientMessageId", "capabilities", "pageContext"]);
  });
});

describe("the widget cases carry exactly what the widget sends", () => {
  // guuey#2386: a widget that wires A2UI actions advertises the catalogs on top of
  // VIEW_MESSAGE_TURN_CAPABILITIES. The earlier cases keep the pre-catalog body: a
  // widget build from before the advertisement still sends it (the N-1 shape), and
  // the one new case pins the advertisement itself, so each shape is pinned once.
  it("every widget case's capabilities equal VIEW_MESSAGE_TURN_CAPABILITIES, or for the catalogs case the same with the A2UI catalogs merged in; the SDK-minimal case advertises nothing", async () => {
    const { DEFAULT_BLOCK_PRESERVING_CAPABILITIES, VIEW_MESSAGE_TURN_CAPABILITIES, withA2uiCatalogs } = await import("./useAgentInvoke.js");
    expect(VIEW_MESSAGE_TURN_CAPABILITIES).toEqual({ ...DEFAULT_BLOCK_PRESERVING_CAPABILITIES, uiResources: { viewMessageTurns: true } });
    for (const c of WIDGET_INVOKE_BODY_CASES) {
      if (c.name === "sdk-minimal") expect(c.input.capabilities).toBeUndefined();
      else if (c.name === "capabilities-a2ui-catalogs") expect(c.input.capabilities, c.name).toEqual(withA2uiCatalogs(VIEW_MESSAGE_TURN_CAPABILITIES));
      else expect(c.input.capabilities, c.name).toEqual(VIEW_MESSAGE_TURN_CAPABILITIES);
    }
  });
});

describe("the A2UI catalogs advertisement (guuey#2386, spec §13)", () => {
  it("names the two catalogs this kit renders, and merges into a base without losing its uiResources", async () => {
    const { A2UI_CAPABILITIES, DEFAULT_BLOCK_PRESERVING_CAPABILITIES, VIEW_MESSAGE_TURN_CAPABILITIES, withA2uiCatalogs } = await import("./useAgentInvoke.js");
    expect(A2UI_CAPABILITIES).toEqual({ uiResources: { catalogs: ["guuey.a2ui.v1", "guuey.json-render.v1"] } });
    expect(withA2uiCatalogs(VIEW_MESSAGE_TURN_CAPABILITIES)).toEqual({
      hitl: { ask: true, grantModes: true },
      uiResources: { viewMessageTurns: true, catalogs: ["guuey.a2ui.v1", "guuey.json-render.v1"] },
    });
    expect(withA2uiCatalogs(DEFAULT_BLOCK_PRESERVING_CAPABILITIES)).toEqual({
      hitl: { ask: true, grantModes: true },
      uiResources: { catalogs: ["guuey.a2ui.v1", "guuey.json-render.v1"] },
    });
  });
});

// The corpus is test-only. A test corpus in a runtime module rides into every
// bundle that imports the builder — its private notes reached a production
// bundle's public JS that way. `src/fixtures/**` is excluded from the build and
// the npm pack; this holds the other half: no runtime module imports from it.
// Every way a module names another: `import … from` / `export … from`, a side-effect
// `import "…"`, and a dynamic `import("…")` with a literal — the pack guard reads the same
// forms. A specifier built at runtime cannot be read here; none exists in this package.
const SPECIFIER = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;

/** The relative specifiers in `source` (a module at `file`) that resolve inside `fixtures`. */
function specifiersIntoFixtures(file: string, source: string, fixtures: string): string[] {
  return [...source.matchAll(SPECIFIER)]
    .flatMap((m) => (m[1] === undefined ? [] : [m[1]]))
    .filter((s) => s.startsWith("."))
    .filter((s) => {
      const target = resolve(dirname(file), s);
      return target === fixtures || target.startsWith(fixtures + sep);
    });
}

describe("the case corpus ships in no bundle and no tarball", () => {
  it("no runtime module anywhere under src/ (any depth) reaches src/fixtures/", () => {
    const src = dirname(fileURLToPath(import.meta.url));
    const fixtures = join(src, "fixtures");
    // any depth: a module in a subdirectory reaches the corpus as `../fixtures/…`, so the walk
    // recurses and every relative specifier is RESOLVED against its own file, never pattern-matched
    const runtime = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
      .filter((f) => !join(src, f).startsWith(fixtures + sep));
    expect(runtime.length).toBeGreaterThan(0);
    const offenders = runtime.flatMap((f) =>
      specifiersIntoFixtures(join(src, f), readFileSync(join(src, f), "utf8"), fixtures).map(
        (s) => `${f} → ${s}`
      )
    );
    expect(offenders).toEqual([]);
  });

  it("the resolver: `../fixtures/` from a subdirectory is caught; a sibling `fixtures` dir elsewhere is not", () => {
    const src = "/pkg/src";
    const fixtures = "/pkg/src/fixtures";
    const from = (file: string, source: string): string[] =>
      specifiersIntoFixtures(file, source, fixtures);
    expect(from("/pkg/src/a.ts", 'import { X } from "./fixtures/cases.js";')).toEqual([
      "./fixtures/cases.js",
    ]);
    expect(from("/pkg/src/sub/b.ts", 'export * from "../fixtures/cases.js";')).toEqual([
      "../fixtures/cases.js",
    ]);
    expect(from("/pkg/src/sub/deep/c.ts", 'const m = await import("../../fixtures/x.js");')).toEqual(
      ["../../fixtures/x.js"]
    );
    expect(from("/pkg/src/sub/d.ts", 'import "./fixtures/own.js";')).toEqual([]);
    expect(from(`${src}/e.ts`, 'import { y } from "@guuey/mcp-apps-host";')).toEqual([]);
  });
});
