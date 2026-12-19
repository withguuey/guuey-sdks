// @vitest-environment jsdom
/**
 * `useConversationInvoke` (`@guuey/agent-client/internal`, guuey#4016) is `useAgentInvoke` without the turn's context:
 * the same body, so everything else is covered by the hook's own suites. These pin the one difference: nothing about a
 * turn context is judged, sent or reported, even when a caller hands one in past the type.
 */
import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useConversationInvoke } from "./internal.js";
import type { AgentInvokeAdapters, InvokeRequest } from "./types.js";
import type { ConversationSendOptions } from "./internal.js";

/** Options with a turn context set past the type (`turnContext?: never` refuses it at compile time), as a JS caller could. */
function smuggling(blocks: ReadonlyArray<{ type: "text"; text: string }>): ConversationSendOptions {
  const opts: ConversationSendOptions = {};
  Reflect.set(opts, "turnContext", blocks);
  return opts;
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function podAdapters() {
  const bodies: unknown[] = [];
  let n = 0;
  const adapters: AgentInvokeAdapters = {
    storage: { load: () => null, save: () => {} },
    generateId: () => `cmid-${++n}`,
    transport: async function* (req: InvokeRequest): AsyncGenerator<string> {
      bodies.push(req.body);
      yield sse("session", { threadId: "t-1", accepts: { turnContext: "ignored" } });
      yield sse("message", { type: "text.delta", delta: "Hi." });
      yield sse("done", { stopReason: "end_turn" });
    },
  };
  return { adapters, bodies };
}

describe("useConversationInvoke (guuey#4016)", () => {
  it("sends a turn like useAgentInvoke, with no context on the wire, even one set past the type", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { adapters, bodies } = podAdapters();
    const { result, unmount } = renderHook(() => useConversationInvoke({ endpointUrl: "https://pod.example.com", appId: "app-c", adapters }));
    const smuggled = smuggling([{ type: "text", text: "Pro plan." }]);
    await act(async () => {
      await result.current.send("which plan?", smuggled);
    });
    expect(bodies).toHaveLength(1);
    expect(JSON.stringify(bodies[0])).not.toContain("Pro plan.");
    expect(result.current.errorCode).toBeNull();
    expect(result.current.messages.map((m) => m.text)).toEqual(["which plan?", "Hi."]);
    // No delivery notice: no context was sent, whatever the Router said.
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("turnContext"))).toHaveLength(0);
    warn.mockRestore();
    unmount();
  });

  it("refuses nothing on a context's counts: a list useAgentInvoke would refuse is simply not part of this send", async () => {
    const { adapters, bodies } = podAdapters();
    const { result, unmount } = renderHook(() => useConversationInvoke({ endpointUrl: "https://pod.example.com", adapters }));
    const tooMany = smuggling(Array.from({ length: 33 }, () => ({ type: "text" as const, text: "a" })));
    await act(async () => {
      await result.current.send("which plan?", tooMany);
    });
    expect(bodies).toHaveLength(1);
    expect(result.current.errorCode).toBeNull();
    unmount();
  });
});
