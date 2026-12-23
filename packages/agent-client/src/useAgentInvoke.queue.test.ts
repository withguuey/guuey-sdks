// @vitest-environment jsdom
/**
 * The per-thread queue on the invoke stream, the client side: a send while a reply runs goes at once,
 * and each ending reads right: a waiting message ("waiting" from `queued`), one answered with others (`done` with
 * `merged`: sent, no empty reply row, no reload), one that did not run (E4/E6: failed, Retry), Stop (the running turn
 * keeps its text, each waiting message comes back to the composer), Cancel on one waiting message, a full queue (not
 * retried, its own code) and a server without the queue (busy: the message waits here and goes after the reply).
 *
 * The server is a stub driven frame by frame, one channel per request, with the frames the paper names.
 */
import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useAgentInvoke } from "./useAgentInvoke.js";
import { withSaturationRetry } from "./saturation-retry.js";
import { AGENT_ERROR_CODES, CLIENT_ERROR_CODES } from "./error-codes.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentResponseErrorFrom, AgentResponseError, NOT_RUN_MESSAGE } from "./errors.js";
import type {
  AgentInvokeAdapters,
  AgentMessage,
  InvokeRequest,
  UseAgentInvokeOptions,
} from "./types.js";

/**
 * A refusal pinned in `fixtures/` (status, headers and body bytes), read the way every transport reads one: through
 * `agentResponseErrorFrom`. `session-busy.queue-full.router.json` is the ONE fixture the Router's test reads too.
 */
async function refusal(file: "session-busy.queue-full.router.json" | "session-busy.release-router.json"): Promise<AgentResponseError> {
  // Under jsdom `import.meta.url` is an http URL, so the file is found from the package root, where vitest runs.
  const raw: unknown = JSON.parse(readFileSync(join(process.cwd(), "src", "fixtures", file), "utf8"));
  if (typeof raw !== "object" || raw === null) throw new Error(`${file}: not an object`);
  const status: unknown = Reflect.get(raw, "status");
  const headers: unknown = Reflect.get(raw, "headers");
  const body: unknown = Reflect.get(raw, "body");
  if (typeof status !== "number" || typeof body !== "string" || typeof headers !== "object" || headers === null) {
    throw new Error(`${file}: not a refusal face`);
  }
  const h = new Headers();
  for (const [name, value] of Object.entries(headers)) if (typeof value === "string") h.set(name, value);
  return agentResponseErrorFrom(new Response(body, { status, headers: h }));
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
const PING = ": ping\n\n";

/** One request on the stub server: the test pushes its frames, ends it, or refuses it before the head. */
interface Channel {
  readonly body: unknown;
  readonly signal: AbortSignal;
  push(chunk: string): void;
  end(): void;
  refuse(err: unknown): void;
}

type Item = { kind: "chunk"; chunk: string } | { kind: "end" } | { kind: "refuse"; err: unknown };

function stubServer() {
  const calls: Channel[] = [];
  let n = 0;
  const adapters: AgentInvokeAdapters = {
    storage: { load: () => null, save: () => {} },
    generateId: () => `cmid-${++n}`,
    transport: async function* (req: InvokeRequest): AsyncGenerator<string> {
      const items: Item[] = [];
      let wake: (() => void) | null = null;
      const put = (item: Item): void => {
        items.push(item);
        wake?.();
      };
      calls.push({
        body: req.body,
        signal: req.signal,
        push: (chunk) => put({ kind: "chunk", chunk }),
        end: () => put({ kind: "end" }),
        refuse: (err) => put({ kind: "refuse", err }),
      });
      for (;;) {
        if (req.signal.aborted) return;
        const item = items.shift();
        if (item === undefined) {
          await new Promise<void>((resolve) => {
            wake = resolve;
            req.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          wake = null;
          continue;
        }
        if (item.kind === "end") return;
        if (item.kind === "refuse") throw item.err;
        yield item.chunk;
      }
    },
  };
  return { adapters, calls };
}

function hook(adapters: AgentInvokeAdapters, extra: Partial<UseAgentInvokeOptions> = {}) {
  return renderHook(() =>
    useAgentInvoke({
      endpointUrl: "https://pod.example.com",
      appId: "app-queue",
      adapters,
      stallRecovery: false,
      ...extra,
    }),
  );
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/** Push frames on a channel and let the hook draw them. */
async function frames(channel: Channel | undefined, ...chunks: string[]): Promise<void> {
  if (channel === undefined) throw new Error("no such request");
  await act(async () => {
    for (const chunk of chunks) channel.push(chunk);
    await settle();
  });
}

async function close(channel: Channel | undefined): Promise<void> {
  if (channel === undefined) throw new Error("no such request");
  await act(async () => {
    channel.end();
    await settle();
  });
}

/** Start a send without waiting for its stream to end. */
async function sendNow(send: () => Promise<void>): Promise<void> {
  await act(async () => {
    void send();
    await settle();
  });
}

const SESSION = sse("session", { threadId: "t-1" });
const DONE = sse("done", { stopReason: "end_turn", threadId: "t-1" });
const text = (delta: string): string => sse("message", { type: "text.delta", delta });
const merged = (into: string, seq: number): string =>
  sse("done", { stopReason: "end_turn", threadId: "t-1", merged: { into, seq } });

function emptyReplies(rows: readonly AgentMessage[]): number {
  return rows.filter((m) => m.role === "assistant" && m.text === "").length;
}

function shape(rows: readonly AgentMessage[]): string[] {
  return rows.map((m) => `${m.role}:${m.text}`);
}

describe("useAgentInvoke: the per-thread queue, client side", () => {
  it("a send while a reply runs goes at once, waits from `queued`, and draws its reply after its own row", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("first"));
    await frames(calls[0], SESSION, text("One"));
    expect(result.current.status).toBe("responding");

    await sendNow(() => result.current.send("second"));
    expect(calls).toHaveLength(2);
    // No reply row before its turn starts; the running turn keeps its status.
    expect(shape(result.current.messages)).toEqual(["user:first", "assistant:One", "user:second"]);
    expect(result.current.sendStates).toEqual({ "cmid-2": "sending" });
    await frames(calls[1], sse("queued", { position: 1 }), PING);
    expect(result.current.sendStates).toEqual({ "cmid-2": "waiting" });
    expect(result.current.status).toBe("responding");

    await frames(calls[0], text(" done."), DONE);
    await close(calls[0]);
    expect(result.current.status).toBe("ready");
    expect(result.current.sendStates).toEqual({ "cmid-2": "waiting" });

    await frames(calls[1], sse("session", { threadId: "t-1", members: ["cmid-2"] }));
    expect(result.current.sendStates).toEqual({});
    expect(result.current.status).toBe("thinking");
    await frames(calls[1], text("Two."), DONE);
    await close(calls[1]);
    expect(shape(result.current.messages)).toEqual(["user:first", "assistant:One done.", "user:second", "assistant:Two."]);
    expect(result.current.status).toBe("ready");
    unmount();
  });

  it("`done` with `merged` into this hook's own later message is sent: no empty reply row, one answer after the batch", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("first"));
    await frames(calls[0], SESSION, text("One."));
    await sendNow(() => result.current.send("second"));
    await sendNow(() => result.current.send("third"));
    await frames(calls[1], sse("queued", { position: 1 }));
    await frames(calls[2], sse("queued", { position: 2 }));
    await frames(calls[0], DONE);
    await close(calls[0]);

    // The flush: the carrier (the latest arrival) runs, the earlier waiting message is merged into it.
    await frames(calls[2], sse("session", { threadId: "t-1", members: ["cmid-2", "cmid-3"] }));
    await frames(calls[1], merged("cmid-3", 3));
    await close(calls[1]);
    expect(result.current.sendStates).toEqual({});
    await frames(calls[2], text("Both."), DONE);
    await close(calls[2]);
    expect(shape(result.current.messages)).toEqual([
      "user:first",
      "assistant:One.",
      "user:second",
      "user:third",
      "assistant:Both.",
    ]);
    expect(emptyReplies(result.current.messages)).toBe(0);
    expect(result.current.status).toBe("ready");
    unmount();
  });

  it("a message sent alone, queued behind another device and merged there, reads sent at once: no stuck state, no empty row", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("from here"));
    await frames(calls[0], sse("queued", { position: 1 }));
    expect(result.current.sendStates).toEqual({ "cmid-1": "waiting" });
    expect(result.current.status).toBe("connecting");

    await frames(calls[0], merged("phone-1", 7));
    await close(calls[0]);
    // The old client's face (stuck "sending", an empty reply row until reload) is gone. The answer runs on the other
    // device's request; the next read of the conversation draws it.
    expect(result.current.sendStates).toEqual({});
    expect(emptyReplies(result.current.messages)).toBe(0);
    expect(result.current.status).toBe("ready");
    expect(result.current.error).toBeNull();
    expect(shape(result.current.messages)).toEqual(["user:from here"]);
    unmount();
  });

  it("E4: a waiting message the server did not run fails with the server's words, and Retry can send it again", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("hello"));
    await frames(
      calls[0],
      sse("queued", { position: 1 }),
      sse("error", { message: "There was no room to run this message.", code: "EXECUTION_UNPLACED" }),
      DONE,
    );
    await close(calls[0]);
    expect(result.current.sendStates).toEqual({ "cmid-1": "failed" });
    expect(result.current.error).toBe("There was no room to run this message.");
    expect(result.current.errorCode).toBe("EXECUTION_UNPLACED");
    unmount();
  });

  it("a send never queued whose stream ends with `done` and no `session` (an in-band refusal) fails with the server's words; it used to stay sending", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("hello"));
    await frames(
      calls[0],
      sse("error", { message: "This conversation is briefly unavailable.", code: "SESSION_UNAVAILABLE" }),
      sse("done", { stopReason: "error" }),
    );
    await close(calls[0]);
    expect(result.current.sendStates).toEqual({ "cmid-1": "failed" });
    expect(result.current.errorCode).toBe("SESSION_UNAVAILABLE");
    expect(result.current.error).toBe("This conversation is briefly unavailable.");
    expect(result.current.status).toBe("ready");
    unmount();
  });

  it("E4 without words, and E6 (the stream ends after `queued`): failed, NOT_RUN", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("one"));
    await frames(calls[0], sse("queued", { position: 1 }), DONE);
    await close(calls[0]);
    expect(result.current.sendStates).toEqual({ "cmid-1": "failed" });
    expect(result.current.errorCode).toBe(CLIENT_ERROR_CODES.NOT_RUN);
    expect(result.current.error).toBe(NOT_RUN_MESSAGE);

    await sendNow(() => result.current.send("two"));
    await frames(calls[1], sse("queued", { position: 1 }), PING);
    await close(calls[1]);
    expect(result.current.sendStates).toEqual({ "cmid-1": "failed", "cmid-2": "failed" });
    expect(result.current.errorCode).toBe(CLIENT_ERROR_CODES.NOT_RUN);
    unmount();
  });

  it("Stop: the running turn keeps its text; every waiting message leaves and comes back for the composer", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("first"));
    await frames(calls[0], SESSION, text("Partial"));
    await sendNow(() => result.current.send("second"));
    await frames(calls[1], sse("queued", { position: 1 }));
    // Not yet heard `queued`: still behind the running reply, so it comes back too.
    await sendNow(() => result.current.send("third"));

    let withdrawn: unknown;
    await act(async () => {
      withdrawn = result.current.abort();
      await settle();
    });
    expect(withdrawn).toEqual([
      { clientMessageId: "cmid-2", text: "second" },
      { clientMessageId: "cmid-3", text: "third" },
    ]);
    expect(calls.every((c) => c.signal.aborted)).toBe(true);
    expect(shape(result.current.messages)).toEqual(["user:first", "assistant:Partial"]);
    expect(result.current.sendStates).toEqual({});
    expect(result.current.aborted).toBe(true);
    expect(result.current.status).toBe("ready");
    unmount();
  });

  it("abortKeepingWaiting (a host with no composer): the waiting messages stay as sends that did not run, with Retry", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("first"));
    await frames(calls[0], SESSION, text("Partial"));
    await sendNow(() => result.current.send("second"));
    await frames(calls[1], sse("queued", { position: 1 }));
    await sendNow(() => result.current.send("third"));

    await act(async () => {
      result.current.abortKeepingWaiting();
      await settle();
    });
    // Nothing taken back: the words stay in the transcript, where the reader sees what did not go.
    expect(calls.every((c) => c.signal.aborted)).toBe(true);
    expect(shape(result.current.messages)).toEqual(["user:first", "assistant:Partial", "user:second", "user:third"]);
    expect(result.current.sendStates).toEqual({ "cmid-2": "failed", "cmid-3": "failed" });
    expect(result.current.errorCode).toBe(CLIENT_ERROR_CODES.NOT_RUN);
    expect(result.current.error).toBe(NOT_RUN_MESSAGE);
    expect(result.current.status).toBe("ready");
    unmount();
  });

  it("Cancel takes back one waiting message; a running or merged one is locked", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("first"));
    await frames(calls[0], SESSION, text("One"));
    await sendNow(() => result.current.send("second"));
    await sendNow(() => result.current.send("third"));
    await frames(calls[1], sse("queued", { position: 1 }));
    await frames(calls[2], sse("queued", { position: 2 }));

    let taken: unknown;
    await act(async () => {
      taken = result.current.cancelWaiting("cmid-2");
      await settle();
    });
    expect(taken).toEqual({ clientMessageId: "cmid-2", text: "second" });
    expect(calls[1]?.signal.aborted).toBe(true);
    expect(calls[2]?.signal.aborted).toBe(false);
    expect(shape(result.current.messages)).toEqual(["user:first", "assistant:One", "user:third"]);
    expect(result.current.sendStates).toEqual({ "cmid-3": "waiting" });
    // The running turn is not a waiting message.
    expect(result.current.cancelWaiting("cmid-1")).toBeNull();
    expect(result.current.status).toBe("responding");

    // Once merged (or started), the message is locked.
    await frames(calls[2], merged("other-1", 9));
    expect(result.current.cancelWaiting("cmid-3")).toBeNull();
    await act(async () => {
      result.current.abort();
      await settle();
    });
    unmount();
  });

  it("a full queue is refused before anything is stored: failed, QUEUE_FULL, and the waiting ones stay", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("first"));
    await frames(calls[0], SESSION, text("One"));
    await sendNow(() => result.current.send("second"));
    const full = await refusal("session-busy.queue-full.router.json");
    expect(full.retryAfterSeconds).toBe(5);
    await act(async () => {
      calls[1]?.refuse(full);
      await settle();
    });
    expect(calls).toHaveLength(2);
    expect(result.current.sendStates).toEqual({ "cmid-2": "failed" });
    expect(result.current.errorCode).toBe(CLIENT_ERROR_CODES.QUEUE_FULL);
    expect(result.current.error).toBe("Not sent. Your earlier messages are still waiting for a reply. Try again once it arrives.");
    // The reader's words stay, on the failed row.
    expect(shape(result.current.messages)).toContain("user:second");
    expect(result.current.status).toBe("responding");
    await frames(calls[0], DONE);
    await close(calls[0]);
    unmount();
  });

  it("a SESSION_BUSY WITHOUT `reason` (a Router before the reason) takes the plain busy path: words kept, the server's line shown", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("hello"));
    const busy = await refusal("session-busy.release-router.json");
    expect(busy.code).toBe(AGENT_ERROR_CODES.SESSION_BUSY);
    expect(busy.retryAfterSeconds).toBe(5);
    await act(async () => {
      calls[0]?.refuse(busy);
      await settle();
    });
    expect(result.current.sendStates).toEqual({ "cmid-1": "failed" });
    expect(result.current.errorCode).toBe(AGENT_ERROR_CODES.SESSION_BUSY);
    expect(result.current.error).toBe("This conversation is still answering a message. Try again in a few seconds.");
    expect(shape(result.current.messages)).toContain("user:hello");
    unmount();
  });

  it("N-1: a server without the queue refuses a message sent behind a reply as busy; it waits here and goes after", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("first"));
    await frames(calls[0], SESSION, text("One."));
    await sendNow(() => result.current.send("second"));
    // The released Router's own answer, byte for byte: the ground the hold-back rests on.
    const busy = await refusal("session-busy.release-router.json");
    await act(async () => {
      calls[1]?.refuse(busy);
      await settle();
    });
    expect(result.current.sendStates).toEqual({ "cmid-2": "waiting" });
    expect(calls).toHaveLength(2);

    await frames(calls[0], DONE);
    await close(calls[0]);
    // Sent once more, under the same key, only now.
    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls[2]?.body)).toBe(JSON.stringify(calls[1]?.body));
    expect(result.current.sendStates).toEqual({ "cmid-2": "sending" });
    await frames(calls[2], SESSION, text("Two."), DONE);
    await close(calls[2]);
    expect(shape(result.current.messages)).toEqual(["user:first", "assistant:One.", "user:second", "assistant:Two."]);
    expect(result.current.sendStates).toEqual({});
    unmount();
  });

  it("a send while nothing else is open draws as before: its reply row at once, the status from `connecting`", async () => {
    const { adapters, calls } = stubServer();
    const { result, unmount } = hook(adapters);
    await sendNow(() => result.current.send("hello"));
    expect(shape(result.current.messages)).toEqual(["user:hello", "assistant:"]);
    expect(result.current.status).toBe("connecting");
    await frames(calls[0], SESSION, text("Hi."), DONE);
    await close(calls[0]);
    expect(shape(result.current.messages)).toEqual(["user:hello", "assistant:Hi."]);
    unmount();
  });

  describe("N-1, the order: a server without the queue, behind the retry every shipped transport wears", () => {
    /** The stub server behind the real busy retry, whose waits the test ends by hand. */
    function released(sent: ReturnType<typeof stubServer>) {
      const waits: Array<() => void> = [];
      const adapters: AgentInvokeAdapters = {
        ...sent.adapters,
        transport: withSaturationRetry(sent.adapters.transport, {
          sleep: (_ms, signal) =>
            new Promise<void>((resolve) => {
              waits.push(resolve);
              signal.addEventListener("abort", () => resolve(), { once: true });
            }),
        }),
      };
      return { adapters, waits };
    }
    const wordsOf = (channel: Channel | undefined): string => /"(?:text|input)":"([^"]*)"/.exec(JSON.stringify(channel?.body))?.[1] ?? "";
    async function busyOn(channel: Channel | undefined): Promise<void> {
      if (channel === undefined) throw new Error("no such request");
      const busy = await refusal("session-busy.release-router.json");
      await act(async () => {
        channel.refuse(busy);
        await settle();
      });
    }

    it("a message sent while an earlier one waits out a busy refusal goes after it, never before", async () => {
      const server = stubServer();
      const { adapters, waits } = released(server);
      const { calls } = server;
      const { result, unmount } = hook(adapters);
      await sendNow(() => result.current.send("one"));
      await frames(calls[0], SESSION, text("1."));
      await sendNow(() => result.current.send("two"));
      await busyOn(calls[1]);
      // Behind a running reply there is nothing to wait out by the clock: it goes when that reply ends.
      expect(waits).toHaveLength(0);
      expect(result.current.sendStates).toEqual({ "cmid-2": "waiting" });
      await frames(calls[0], DONE);
      await close(calls[0]);
      expect(calls.map(wordsOf)).toEqual(["one", "two", "two"]);
      await sendNow(() => result.current.send("three"));
      expect(calls).toHaveLength(3);
      expect(result.current.sendStates).toEqual({ "cmid-2": "sending", "cmid-3": "waiting" });
      await frames(calls[2], SESSION, text("2."), DONE);
      await close(calls[2]);
      expect(calls.map(wordsOf)).toEqual(["one", "two", "two", "three"]);
      await frames(calls[3], SESSION, text("3."), DONE);
      await close(calls[3]);
      expect(shape(result.current.messages)).toEqual(["user:one", "assistant:1.", "user:two", "assistant:2.", "user:three", "assistant:3."]);
      expect(result.current.sendStates).toEqual({});
      unmount();
    });

    it("the reply just ended and the server still says busy: that message waits by the clock, and a later one behind it", async () => {
      const server = stubServer();
      const { adapters, waits } = released(server);
      const { calls } = server;
      const { result, unmount } = hook(adapters);
      await sendNow(() => result.current.send("one"));
      await busyOn(calls[0]);
      expect(waits).toHaveLength(1);
      await sendNow(() => result.current.send("two"));
      expect(calls).toHaveLength(1);
      expect(result.current.sendStates).toEqual({ "cmid-1": "sending", "cmid-2": "waiting" });
      await act(async () => {
        waits[0]?.();
        await settle();
      });
      await frames(calls[1], SESSION, text("1."), DONE);
      await close(calls[1]);
      expect(calls.map(wordsOf)).toEqual(["one", "one", "two"]);
      unmount();
    });

    it("an earlier message refused for good lets the later one go, and both stay on the page", async () => {
      const server = stubServer();
      const { adapters } = released(server);
      const { calls } = server;
      const { result, unmount } = hook(adapters);
      await sendNow(() => result.current.send("one"));
      await frames(calls[0], SESSION, text("1."));
      await sendNow(() => result.current.send("two"));
      await busyOn(calls[1]);
      await sendNow(() => result.current.send("three"));
      expect(calls).toHaveLength(2);
      await frames(calls[0], DONE);
      await close(calls[0]);
      await act(async () => {
        calls[2]?.refuse(new Error("the connection was lost"));
        await settle();
      });
      expect(calls.map(wordsOf)).toEqual(["one", "two", "two", "three"]);
      expect(result.current.sendStates).toEqual({ "cmid-2": "failed", "cmid-3": "sending" });
      expect(shape(result.current.messages)).toContain("user:two");
      unmount();
    });

    it("taking back a waiting message lets the next one go in its place; Stop takes both back and sends neither", async () => {
      const server = stubServer();
      const { adapters } = released(server);
      const { calls } = server;
      const { result, unmount } = hook(adapters);
      await sendNow(() => result.current.send("one"));
      await frames(calls[0], SESSION, text("1."));
      await sendNow(() => result.current.send("two"));
      await busyOn(calls[1]);
      await sendNow(() => result.current.send("three"));
      await sendNow(() => result.current.send("four"));
      await act(async () => {
        expect(result.current.cancelWaiting("cmid-2")?.text).toBe("two");
        await settle();
      });
      expect(calls).toHaveLength(2);
      await frames(calls[0], DONE);
      await close(calls[0]);
      expect(calls.map(wordsOf)).toEqual(["one", "two", "three"]);
      await frames(calls[2], SESSION, text("3."));
      let taken: readonly { text: string }[] = [];
      await act(async () => {
        taken = result.current.abort();
        await settle();
      });
      expect(taken.map((t) => t.text)).toEqual(["four"]);
      expect(calls).toHaveLength(3);
      unmount();
    });

    it("messages written while the first one waits out a full agent go in order, and into its conversation", async () => {
      const server = stubServer();
      const { adapters, waits } = released(server);
      const { calls } = server;
      const { result, unmount } = hook(adapters);
      await sendNow(() => result.current.send("one"));
      await act(async () => {
        calls[0]?.refuse(new AgentResponseError("full", 503, AGENT_ERROR_CODES.POD_SATURATED, 15));
        await settle();
      });
      expect(waits).toHaveLength(1);
      await sendNow(() => result.current.send("two"));
      await sendNow(() => result.current.send("three"));
      expect(calls).toHaveLength(1);
      expect(result.current.sendStates).toEqual({ "cmid-1": "sending", "cmid-2": "waiting", "cmid-3": "waiting" });
      await act(async () => {
        waits[0]?.();
        await settle();
      });
      await frames(calls[1], SESSION, text("1."));
      // The server has the first one: the second goes now, the third once the server has the second.
      expect(calls.map(wordsOf)).toEqual(["one", "one", "two"]);
      expect(JSON.stringify(calls[2]?.body)).toContain("t-1");
      await frames(calls[2], sse("queued", { position: 1 }));
      expect(calls.map(wordsOf)).toEqual(["one", "one", "two", "three"]);
      unmount();
    });

    it("a first message refused as busy (another conversation is answering) does not make a queueing server one without", async () => {
      const server = stubServer();
      const { adapters, waits } = released(server);
      const { calls } = server;
      const { result, unmount } = hook(adapters);
      await sendNow(() => result.current.send("one"));
      await busyOn(calls[0]);
      await act(async () => {
        waits[0]?.();
        await settle();
      });
      await frames(calls[1], SESSION, text("1."));
      await sendNow(() => result.current.send("two"));
      // The server has the first one, which still runs: the second goes at once, to be queued there.
      expect(calls.map(wordsOf)).toEqual(["one", "one", "two"]);
      unmount();
    });

    it("another app is another server: what the last one said about queueing is forgotten", async () => {
      const server = stubServer();
      const { adapters } = released(server);
      const { calls } = server;
      const { result, rerender, unmount } = renderHook(
        ({ appId }: { appId: string }) => useAgentInvoke({ endpointUrl: "https://pod.example.com", appId, adapters, stallRecovery: false }),
        { initialProps: { appId: "app-one" } },
      );
      await sendNow(() => result.current.send("one"));
      await frames(calls[0], SESSION, text("1."));
      await sendNow(() => result.current.send("two"));
      await busyOn(calls[1]);
      expect(result.current.sendStates).toEqual({ "cmid-2": "waiting" });
      await act(async () => {
        rerender({ appId: "app-two" });
        await settle();
      });
      const before = calls.length;
      await sendNow(() => result.current.send("three"));
      await frames(calls[before], SESSION, text("3."));
      await sendNow(() => result.current.send("four"));
      expect(calls.slice(before).map(wordsOf)).toEqual(["three", "four"]);
      unmount();
    });

    it("a server that queues still gets a message sent behind a reply at once", async () => {
      const server = stubServer();
      const { adapters } = released(server);
      const { calls } = server;
      const { result, unmount } = hook(adapters);
      await sendNow(() => result.current.send("one"));
      await frames(calls[0], SESSION, text("1."));
      await sendNow(() => result.current.send("two"));
      expect(calls.map(wordsOf)).toEqual(["one", "two"]);
      unmount();
    });
  });
});
