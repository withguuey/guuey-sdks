/**
 * The refusal error's shape and the ONE place a non-OK `Response` becomes an
 * {@link AgentResponseError}: status, the pod's `{ code, message }`, the
 * `Retry-After` hint, and the waking marker (`X-Guuey-Waking: 1` on a 503).
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AgentResponseError,
  WAKING_HEADER,
  WakeTimedOutError,
  agentResponseErrorFrom,
  hasWakingMarker,
  isQueueFullRefusal,
  isWakingRefusal,
  parseRetryAfterSeconds,
  QUEUE_FULL_REASON,
} from "./errors.js";
import { AGENT_ERROR_CODES } from "./error-codes.js";

/** A waking answer as the wake path sends it: 503, no body, the marker, a hint. */
function wakingResponse(retryAfter = "10", marker = "1"): Response {
  return new Response(null, {
    status: 503,
    headers: { [WAKING_HEADER]: marker, "Retry-After": retryAfter },
  });
}

describe("AgentResponseError — waking", () => {
  it("is unset unless the constructor says otherwise: every existing call shape reads as not waking", () => {
    for (const err of [
      new AgentResponseError("x", 503),
      new AgentResponseError("x", 503, undefined, 10),
      new AgentResponseError("x", 0, "WIDGET_UNREACHABLE"),
    ]) {
      expect(err.waking).toBeUndefined();
      expect(isWakingRefusal(err)).toBe(false);
    }
  });

  it("carries waking through its constructor", () => {
    const err = new AgentResponseError("agent responded 503", 503, undefined, 10, true);
    expect(err.waking).toBe(true);
    expect(err.retryAfterSeconds).toBe(10);
    expect(err.status).toBe(503);
    expect(err.code).toBeUndefined();
  });
});

describe("isWakingRefusal", () => {
  it("matches only an envelope-less 503 that carried the marker", () => {
    expect(isWakingRefusal(new AgentResponseError("x", 503, undefined, 10, true))).toBe(true);
  });

  it("never matches on the status alone: a plain 503 is the cold-start shape, not a wake", () => {
    expect(isWakingRefusal(new AgentResponseError("x", 503))).toBe(false);
    expect(isWakingRefusal(new AgentResponseError("x", 503, undefined, 10))).toBe(false);
  });

  it("a coded answer is the pod refusing, never a wake, even with the marker", () => {
    expect(
      isWakingRefusal(new AgentResponseError("x", 503, AGENT_ERROR_CODES.POD_SATURATED, 5, true)),
    ).toBe(false);
  });

  it("is false for anything that is not the error class", () => {
    expect(isWakingRefusal(new TypeError("Failed to fetch"))).toBe(false);
    expect(isWakingRefusal(null)).toBe(false);
  });
});

/** A refusal pinned in `fixtures/` (status, headers, body bytes) and a fresh Response of it. */
function pinned(file: "session-busy.queue-full.router.json" | "session-busy.release-router.json"): {
  body: string;
  response: () => Response;
} {
  const raw: unknown = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", file), "utf8"));
  if (typeof raw !== "object" || raw === null) throw new Error(`${file}: not an object`);
  const status: unknown = Reflect.get(raw, "status");
  const headers: unknown = Reflect.get(raw, "headers");
  const body: unknown = Reflect.get(raw, "body");
  if (typeof status !== "number" || typeof body !== "string" || typeof headers !== "object" || headers === null) {
    throw new Error(`${file}: not a refusal face`);
  }
  const h = new Headers();
  for (const [name, value] of Object.entries(headers)) if (typeof value === "string") h.set(name, value);
  return { body, response: () => new Response(body, { status, headers: h }) };
}

describe("agentResponseErrorFrom — the one Response → error builder", () => {
  it("reads the pod's code, message, status and Retry-After hint", async () => {
    const err = await agentResponseErrorFrom(
      new Response(JSON.stringify({ code: "QUOTA_EXCEEDED", message: "plan limit" }), {
        status: 429,
        headers: { "Retry-After": "30" },
      }),
    );
    expect(err).toBeInstanceOf(AgentResponseError);
    expect(err.message).toBe("plan limit");
    expect(err.status).toBe(429);
    expect(err.code).toBe("QUOTA_EXCEEDED");
    expect(err.retryAfterSeconds).toBe(30);
    expect(err.waking).toBe(false);
  });

  it("reads resendSafe only as a literal true; a Router that predates it (no key) reads false (#4384)", async () => {
    const marked = await agentResponseErrorFrom(
      new Response(JSON.stringify({ code: "SESSION_UNAVAILABLE", message: "m", resendSafe: true }), {
        status: 503,
        headers: { "Retry-After": "1" },
      }),
    );
    expect(marked.resendSafe).toBe(true);
    expect(marked.code).toBe("SESSION_UNAVAILABLE");
    expect(marked.retryAfterSeconds).toBe(1);
    for (const body of [
      '{"code":"SESSION_UNAVAILABLE","message":"m"}',
      '{"code":"SESSION_UNAVAILABLE","message":"m","resendSafe":false}',
      '{"code":"SESSION_UNAVAILABLE","message":"m","resendSafe":"true"}',
      '{"code":"SESSION_UNAVAILABLE","message":"m","resendSafe":1}',
      "not json",
    ]) {
      expect((await agentResponseErrorFrom(new Response(body, { status: 503 }))).resendSafe, body).toBe(false);
    }
  });

  it("reads the body's string `reason`: the Router's pinned queue-full bytes are the full-queue refusal, and nothing else is", async () => {
    // The ONE fixture the Router's own test reads too (infra-router's exact bytes).
    const face = pinned("session-busy.queue-full.router.json");
    expect(face.body).toBe(
      '{"code":"SESSION_BUSY","message":"Not sent. Your earlier messages are still waiting for a reply. Try again once it arrives.","reason":"queue_full"}',
    );
    const full = await agentResponseErrorFrom(face.response());
    expect(full.reason).toBe(QUEUE_FULL_REASON);
    expect(full.retryAfterSeconds).toBe(5);
    expect(isQueueFullRefusal(full)).toBe(true);
    // A Router before the reason (the released one's busy answer, byte for byte) reads as plain SESSION_BUSY.
    const plain = await agentResponseErrorFrom(pinned("session-busy.release-router.json").response());
    expect(plain.code).toBe("SESSION_BUSY");
    expect(plain.reason).toBeUndefined();
    expect(isQueueFullRefusal(plain)).toBe(false);
    for (const body of [
      '{"code":"SESSION_BUSY","message":"m","reason":""}',
      '{"code":"SESSION_BUSY","message":"m","reason":7}',
      '{"code":"POD_SATURATED","message":"m","reason":"queue_full"}',
      "not json",
    ]) {
      const err = await agentResponseErrorFrom(new Response(body, { status: 409 }));
      expect(isQueueFullRefusal(err), body).toBe(false);
    }
    expect(isQueueFullRefusal(new Error("queue_full"))).toBe(false);
  });

  it("an unknown extra key in the refusal body is never fatal: the known fields still read (N-1)", async () => {
    const err = await agentResponseErrorFrom(
      new Response(JSON.stringify({ code: "SESSION_UNAVAILABLE", message: "m", resendSafe: true, someFutureField: { a: 1 } }), {
        status: 503,
      }),
    );
    expect(err.code).toBe("SESSION_UNAVAILABLE");
    expect(err.message).toBe("m");
    expect(err.resendSafe).toBe(true);
  });

  it("reads a plain { error } body's sentence as the message, with no code (the guuey dev server's shape)", async () => {
    const err = await agentResponseErrorFrom(
      new Response(JSON.stringify({ error: "body.input must be a string" }), { status: 400, headers: { "Content-Type": "application/json" } }),
    );
    expect(err.message).toBe("body.input must be a string");
    expect(err.status).toBe(400);
    expect(err.code).toBeUndefined();
  });

  it("the envelope's message wins over an error sentence, whichever comes first in the body", async () => {
    for (const body of ['{"error":"the error","message":"the message"}', '{"message":"the message","error":"the error"}']) {
      const err = await agentResponseErrorFrom(new Response(body, { status: 400 }));
      expect(err.message).toBe("the message");
    }
    // An empty or non-string message is no message: the error sentence stands in.
    for (const body of ['{"message":"","error":"the error"}', '{"message":7,"error":"the error"}']) {
      expect((await agentResponseErrorFrom(new Response(body, { status: 400 }))).message).toBe("the error");
    }
    // An empty or non-string error is no sentence either.
    for (const body of ['{"error":""}', '{"error":{"text":"x"}}']) {
      expect((await agentResponseErrorFrom(new Response(body, { status: 400 }))).message).toBe("agent responded 400");
    }
  });

  it("falls back to the bare status for a body that is not JSON", async () => {
    const err = await agentResponseErrorFrom(new Response("Service Unavailable", { status: 503 }));
    expect(err.message).toBe("agent responded 503");
    expect(err.code).toBeUndefined();
    expect(err.retryAfterSeconds).toBeUndefined();
    expect(err.waking).toBe(false);
  });

  it("reads the waking marker off a 503 with no body", async () => {
    const err = await agentResponseErrorFrom(wakingResponse("10"));
    expect(err.status).toBe(503);
    expect(err.code).toBeUndefined();
    expect(err.retryAfterSeconds).toBe(10);
    expect(err.waking).toBe(true);
    expect(isWakingRefusal(err)).toBe(true);
  });

  it("the marker's name is case-insensitive on the wire, as every header is", async () => {
    const err = await agentResponseErrorFrom(
      new Response(null, { status: 503, headers: { "x-guuey-waking": "1" } }),
    );
    expect(err.waking).toBe(true);
  });

  it("only the value 1 is the marker", async () => {
    expect((await agentResponseErrorFrom(wakingResponse("10", "0"))).waking).toBe(false);
    expect((await agentResponseErrorFrom(wakingResponse("10", "yes"))).waking).toBe(false);
  });

  it("the marker on anything but a 503 is not a wake", async () => {
    const err = await agentResponseErrorFrom(
      new Response(null, { status: 502, headers: { [WAKING_HEADER]: "1" } }),
    );
    expect(err.waking).toBe(false);
  });
});

describe("hasWakingMarker", () => {
  it("reads the marker off the headers alone, leaving the body unread", () => {
    const res = new Response(JSON.stringify({ code: "DRAINING" }), {
      status: 503,
      headers: { [WAKING_HEADER]: " 1 " },
    });
    expect(hasWakingMarker(res)).toBe(true);
    expect(res.bodyUsed).toBe(false);
  });

  it("is false without the marker, with another value, or on another status", () => {
    expect(hasWakingMarker(new Response(null, { status: 503 }))).toBe(false);
    expect(hasWakingMarker(wakingResponse("10", "0"))).toBe(false);
    expect(hasWakingMarker(new Response(null, { status: 502, headers: { [WAKING_HEADER]: "1" } }))).toBe(false);
  });
});

describe("parseRetryAfterSeconds", () => {
  it("reads whole seconds and nothing else", () => {
    expect(parseRetryAfterSeconds("10")).toBe(10);
    expect(parseRetryAfterSeconds(" 7 ")).toBe(7);
    expect(parseRetryAfterSeconds(null)).toBeUndefined();
    expect(parseRetryAfterSeconds("1.5")).toBeUndefined();
    expect(parseRetryAfterSeconds("Wed, 21 Oct 2026 07:28:00 GMT")).toBeUndefined();
  });
});

describe("one construction path", () => {
  it("no module but errors.ts builds an AgentResponseError: every transport goes through agentResponseErrorFrom", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const builders = readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "errors.ts")
      .filter((f) => readFileSync(join(dir, f), "utf8").includes("new AgentResponseError("));
    expect(builders).toEqual([]);
  });
});

describe("WakeTimedOutError (guuey#2453)", () => {
  it("the package entry exports it and its one sentence beside AgentResponseError", async () => {
    const entry = await import("./index.js");
    expect(entry.WakeTimedOutError).toBe(WakeTimedOutError);
    expect(entry.WAKE_TIMED_OUT_MESSAGE).toBe("This agent didn't wake up in time. Please try again.");
    const err = new entry.WakeTimedOutError(new AgentResponseError("agent responded 503", 503, undefined, 4, true));
    expect(err).toBeInstanceOf(entry.AgentResponseError);
    expect(err.name).toBe("WakeTimedOutError");
  });
});
