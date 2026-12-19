import { describe, it, expect } from "vitest";
import { invokeTurn, toInvokeUrl, type InvokeTurnEvent } from "./invoke-turn.js";
import type { InvokeRequest, InvokeTransport } from "./types.js";

function request(): InvokeRequest {
  return {
    url: "https://pod.example.com/agent/invoke",
    body: { input: "hi", clientMessageId: "cmid-1" },
    signal: new AbortController().signal,
  };
}

/** A transport that replays fixed SSE chunks. */
function transportOf(...chunks: string[]): InvokeTransport {
  return async function* () {
    for (const chunk of chunks) yield chunk;
  };
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function collect(transport: InvokeTransport): Promise<InvokeTurnEvent[]> {
  const events: InvokeTurnEvent[] = [];
  for await (const ev of invokeTurn(request(), transport)) events.push(ev);
  return events;
}

describe("toInvokeUrl", () => {
  it("appends /agent/invoke to a pod base", () => {
    expect(toInvokeUrl("https://pod.example.com")).toBe("https://pod.example.com/agent/invoke");
  });

  it("keeps a full invoke URL as-is — never a double /agent/invoke", () => {
    expect(toInvokeUrl("https://pod.example.com/agent/invoke")).toBe(
      "https://pod.example.com/agent/invoke",
    );
  });

  it("drops trailing slashes from either shape", () => {
    expect(toInvokeUrl("https://pod.example.com/")).toBe("https://pod.example.com/agent/invoke");
    expect(toInvokeUrl("https://pod.example.com/agent/invoke/")).toBe(
      "https://pod.example.com/agent/invoke",
    );
  });
});

describe("invokeTurn", () => {
  it("walks a full turn: session → tool → text → done, with semantic events", async () => {
    const events = await collect(
      transportOf(
        sse("session", { sessionId: "s1", userId: "u1", threadId: "t1" }),
        sse("message", { type: "tool.start", name: "web_search" }),
        sse("message", { type: "tool.done", name: "web_search" }),
        sse("message", { type: "text.delta", delta: "Hello" }),
        sse("message", { type: "text.delta", delta: " world" }),
        sse("done", { stopReason: "end_turn", threadId: "t1" }),
      ),
    );
    expect(events).toEqual([
      { kind: "session", threadId: "t1", acceptedInputKinds: [], partKinds: [] },
      {
        kind: "message",
        status: "using-tool",
        activeTool: "web_search",
        assistantText: "",
        agEvents: [],
      },
      { kind: "message", status: "thinking", activeTool: null, assistantText: "", agEvents: [] },
      { kind: "message", status: "responding", assistantText: "Hello", agEvents: [] },
      { kind: "message", status: "responding", assistantText: "Hello world", agEvents: [] },
      { kind: "done", stopReason: "end_turn" },
    ]);
  });

  it("folds the text CUMULATIVELY — every message event carries the whole turn so far", async () => {
    const events = await collect(
      transportOf(
        sse("message", { type: "text.delta", delta: "a" }),
        sse("message", { type: "text.delta", delta: "b" }),
        sse("message", { type: "text.delta", delta: "c" }),
      ),
    );
    expect(
      events.map((ev) => (ev.kind === "message" ? ev.assistantText : "")),
    ).toEqual(["a", "ab", "abc"]);
  });

  it("reassembles SSE frames split across transport chunks", async () => {
    const whole = sse("message", { type: "text.delta", delta: "split" });
    const events = await collect(transportOf(whole.slice(0, 12), whole.slice(12)));
    expect(events).toEqual([
      { kind: "message", status: "responding", assistantText: "split", agEvents: [] },
    ]);
  });

  it("yields a session with a null threadId when the pod sent none", async () => {
    const events = await collect(transportOf(sse("session", { sessionId: "s1", userId: "u1" })));
    expect(events).toEqual([{ kind: "session", threadId: null, acceptedInputKinds: [], partKinds: [] }]);
  });

  it("reads the pod's image acknowledgement off the session frame's accepts block, and only a whole non-negative count (guuey#2293, guuey#2876)", async () => {
    expect(await collect(transportOf(sse("session", { threadId: "t1", accepts: { attachments: 2 } })))).toEqual([
      { kind: "session", threadId: "t1", attachmentsAccepted: 2, acceptedInputKinds: [], partKinds: [] },
    ]);
    expect(await collect(transportOf(sse("session", { threadId: "t1", accepts: { attachments: 0 } })))).toEqual([
      { kind: "session", threadId: "t1", attachmentsAccepted: 0, acceptedInputKinds: [], partKinds: [] },
    ]);
    // One block says both: the count beside the input kinds.
    expect(
      await collect(transportOf(sse("session", { threadId: "t1", accepts: { inputKinds: ["context-only"], attachments: 1 } }))),
    ).toEqual([{ kind: "session", threadId: "t1", attachmentsAccepted: 1, acceptedInputKinds: ["context-only"], partKinds: [] }]);
    // A pod that predates attachments sends no count: the event carries none either.
    for (const attachments of [undefined, null, "2", -1, 1.5, [2], { accepted: 2 }]) {
      const events = await collect(transportOf(sse("session", { threadId: "t1", accepts: { attachments } })));
      expect(events).toEqual([{ kind: "session", threadId: "t1", acceptedInputKinds: [], partKinds: [] }]);
    }
    for (const accepts of [undefined, null, 2, [2]]) {
      const events = await collect(transportOf(sse("session", { threadId: "t1", accepts })));
      expect(events).toEqual([{ kind: "session", threadId: "t1", acceptedInputKinds: [], partKinds: [] }]);
    }
    // The key before the fold is no acknowledgement: no runtime ever sent it.
    expect(await collect(transportOf(sse("session", { threadId: "t1", attachments: { accepted: 2 } })))).toEqual([
      { kind: "session", threadId: "t1", acceptedInputKinds: [], partKinds: [] },
    ]);
  });

  it("reads the request shape, the part kinds and the per-kind counts off the accepts block, whole counts and known kinds only", async () => {
    expect(
      await collect(
        transportOf(
          sse("session", {
            threadId: "t1",
            accepts: { requestShape: 2, partKinds: ["image", "audio", "video", "audio"], parts: { image: 2, audio: 1, file: -1, video: 3 } },
          }),
        ),
      ),
    ).toEqual([
      {
        kind: "session",
        threadId: "t1",
        acceptedInputKinds: [],
        requestShape: 2,
        partKinds: ["image", "audio"],
        partsAccepted: { image: 2, audio: 1 },
      },
    ]);
    // A runtime before shape 2 sends none of them: no shape, no counts, no kinds.
    expect(await collect(transportOf(sse("session", { threadId: "t1", accepts: { requestShape: "2", partKinds: "image" } })))).toEqual([
      { kind: "session", threadId: "t1", acceptedInputKinds: [], partKinds: [] },
    ]);
  });

  it("leaves status AND activeTool absent for an unknown frame type", async () => {
    const events = await collect(transportOf(sse("message", { type: "telemetry" })));
    expect(events).toEqual([{ kind: "message", assistantText: "", agEvents: [] }]);
    const [ev] = events;
    if (ev.kind !== "message") throw new Error("expected a message event");
    expect("status" in ev).toBe(false);
    expect("activeTool" in ev).toBe(false);
  });

  it("derives the error envelope, with null for a codeless frame", async () => {
    const events = await collect(
      transportOf(
        sse("error", { code: "QUOTA_EXCEEDED", message: "plan limit reached" }),
        sse("error", {}),
      ),
    );
    expect(events).toEqual([
      { kind: "error", message: "plan limit reached", code: "QUOTA_EXCEEDED" },
      { kind: "error", message: "agent error", code: null },
    ]);
  });

  it("yields the link event only for a well-formed payload — a malformed one drops", async () => {
    const events = await collect(transportOf(sse("profile-link-needed", { alsoBotched: true })));
    expect(events).toEqual([]);
  });

  it("the retired `profile-consent-needed` event is just an unknown event now (guuey#207) — consent rides the AgJSON fold", async () => {
    // A `hitl.ask` frame is a valid AgEvent: it surfaces as a message event's
    // agEvents (for the caller's Reducer), never as a bespoke hook state.
    const events = await collect(
      transportOf(
        sse("profile-consent-needed", { appId: "app_1", requested: "read" }),
        sse("message", {
          type: "hitl.ask",
          seq: 7,
          turnId: "profile-consent:app_1:t1#turn",
          askId: "profile-consent:app_1:t1",
          kind: "approval",
          grantModes: [{ id: "always", label: "Always allow" }],
        }),
      ),
    );
    expect(events).toEqual([
      {
        kind: "message",
        assistantText: "",
        agEvents: [
          expect.objectContaining({ type: "hitl.ask", askId: "profile-consent:app_1:t1" }),
        ],
      },
    ]);
  });

  it("silently ignores unknown SSE events — additive wire events cost consumers nothing", async () => {
    const events = await collect(
      transportOf(
        sse("some-future-event", { anything: 1 }),
        sse("message", { type: "text.delta", delta: "still fine" }),
      ),
    );
    expect(events).toEqual([
      { kind: "message", status: "responding", assistantText: "still fine", agEvents: [] },
    ]);
  });

  it("propagates a transport throw out of iteration", async () => {
    const failing: InvokeTransport = async function* () {
      yield sse("session", { threadId: "t1" });
      throw new Error("pod unreachable");
    };
    const seen: InvokeTurnEvent[] = [];
    await expect(
      (async () => {
        for await (const ev of invokeTurn(request(), failing)) seen.push(ev);
      })(),
    ).rejects.toThrow("pod unreachable");
    expect(seen).toEqual([{ kind: "session", threadId: "t1", acceptedInputKinds: [], partKinds: [] }]);
  });

  it("surfaces validated AgEvents from a silver frame for the caller's reducer", async () => {
    // A minimal VALID AgJSON event — `text.delta` requires { type, id, delta, seq }.
    const agEvent = { type: "text.delta", id: "b1", delta: "hi", seq: 1 };
    const events = await collect(transportOf(sse("message", agEvent)));
    const [ev] = events;
    if (ev.kind !== "message") throw new Error("expected a message event");
    expect(ev.status).toBe("responding");
    expect(ev.assistantText).toBe("hi");
    expect(ev.agEvents.map((e) => e.type)).toEqual(["text.delta"]);
  });
});

describe("invokeTurn: the per-thread queue (router's wire v3)", () => {
  it("a waiting request that is answered on another request: queued, heartbeats, then done with merged", async () => {
    const events = await collect(
      transportOf(
        sse("queued", { position: 2 }),
        ": ping\n\n",
        ": ping\n\n",
        sse("done", { merged: { into: "cmid-9", seq: 14 } }),
      ),
    );
    expect(events).toEqual([
      { kind: "queued", position: 2 },
      { kind: "done", stopReason: null, merged: { into: "cmid-9", seq: 14 } },
    ]);
  });

  it("a waiting request that carries the batch's answer: queued, then its own session and the answer", async () => {
    const events = await collect(
      transportOf(sse("queued", { position: 1 }), ": ping\n\n", sse("session", { threadId: "t-1" }), sse("done", {})),
    );
    expect(events.map((ev) => ev.kind)).toEqual(["queued", "session", "done"]);
    const done = events[2];
    if (done?.kind !== "done") throw new Error("expected done");
    expect("merged" in done).toBe(false);
  });

  it("a queued frame without a whole position from 1 still yields, with no position", async () => {
    const events = await collect(
      transportOf(sse("queued", {}), sse("queued", { position: 0 }), sse("queued", { position: 1.5 }), sse("queued", null)),
    );
    expect(events).toEqual([{ kind: "queued" }, { kind: "queued" }, { kind: "queued" }, { kind: "queued" }]);
  });

  it("a malformed merged is ignored, never half-read: the done stays a plain done", async () => {
    const events = await collect(
      transportOf(
        sse("done", { merged: { into: "", seq: 3 } }),
        sse("done", { merged: { into: "cmid-9", seq: -1 } }),
        sse("done", { merged: { into: "cmid-9" } }),
        sse("done", { merged: "cmid-9" }),
      ),
    );
    expect(events).toEqual([
      { kind: "done", stopReason: null },
      { kind: "done", stopReason: null },
      { kind: "done", stopReason: null },
      { kind: "done", stopReason: null },
    ]);
  });
});
