// @vitest-environment jsdom
/**
 * `<GuueyChat>` — the composer's state matrix over the REAL hook stack
 * (guuey#135 wave 3c): send/Enter/Shift+Enter/IME, the Send↔Stop swap,
 * unavailable mode, string overrides. The transport is scripted; nothing
 * else is faked.
 */
import { createRef, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AgentInvokeAdapters, InvokeRequest } from "@guuey/agent-client";
import { GuueyChat, kitSinkInEffect, viewPropsWithThemeAnnounce, type GuueyChatHandle } from "./guuey-chat.js";
import { VIEW_MESSAGE_TURN_CAPABILITIES } from "@guuey/agent-client/react";
import { AgClientCapabilities } from "@silverprotocol/core";
import type { PlanViewSummary, ViewMountItem } from "../types.js";
import { defaultChatStrings } from "../strings.js";
import { GUUEY_CHAT_THEME,
  DEFAULT_CHAT_THEME,
} from "../theme.js";
import { hostStyleVariablesRecord, type ResolvedViewMount } from "@guuey/mcp-apps-host";
import { hostStyleVariables } from "../host-style-variables.js";

afterEach(cleanup);

const SESSION_FRAME = 'event: session\ndata: {"threadId":"t-3c"}\n\n';
const TEXT_FRAME = 'event: message\ndata: {"type":"text.delta","delta":"Hello."}\n\n';
const DONE_FRAME = 'event: done\ndata: {"stopReason":"end"}\n\n';

/** Scripted adapters: an openable gate holds the stream mid-turn. */
function scriptedAdapters(opts: { holdOpen?: boolean } = {}) {
  const calls: InvokeRequest[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = new Map<string, string>();
  const adapters: AgentInvokeAdapters = {
    storage: {
      load: (key) => store.get(key) ?? null,
      save: (key, threadId) => {
        store.set(key, threadId);
      },
    },
    generateId: (() => {
      let n = 0;
      return () => `cmid-${n++}`;
    })(),
    transport: async function* (req) {
      calls.push(req);
      yield SESSION_FRAME;
      yield TEXT_FRAME;
      if (opts.holdOpen === true) {
        // Hold the stream open, but honor the abort signal the way a real
        // transport does — aborting unwinds the hook's read loop.
        await Promise.race([
          gate,
          new Promise<never>((_, reject) => {
            const abort = (): void => reject(new DOMException("aborted", "AbortError"));
            if (req.signal.aborted) abort();
            else req.signal.addEventListener("abort", abort, { once: true });
          }),
        ]);
      }
      yield DONE_FRAME;
    },
  };
  return { adapters, calls, release: () => release() };
}

function renderChat(
  adapters: AgentInvokeAdapters,
  extra: Partial<Parameters<typeof GuueyChat>[0]> = {},
) {
  return render(
    <GuueyChat endpointUrl="https://pod.example/agent/invoke" adapters={adapters} {...extra} />,
  );
}

/**
 * The view-message-turn declaration: a card's `ui/message` becomes the next
 * turn only through the kit's own sink, so the kit declares it only where that
 * sink is provably in effect. Without it the pod cannot draw a bound greeting
 * itself, and the generative-UI server holds every render turn open until the
 * view answers.
 */
describe("<GuueyChat> advertises the view-message-turn capability only where its own sink delivers", () => {
  /** The first invoke's advertised capabilities, read through the protocol's own schema (as the pod reads them). */
  async function firstBody(extra: Partial<Parameters<typeof GuueyChat>[0]> = {}) {
    const { adapters, calls } = scriptedAdapters();
    renderChat(adapters, extra);
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(calls).toHaveLength(1));
    const body = calls[0]!.body;
    expect(typeof body === "object" && body !== null && "capabilities" in body).toBe(true);
    const raw = typeof body === "object" && body !== null && "capabilities" in body ? body.capabilities : undefined;
    return { capabilities: AgClientCapabilities.parse(raw) };
  }

  it("declares it with no viewProps (the kit's sink is every slot's)", async () => {
    const body = await firstBody();
    expect(body.capabilities.uiResources?.viewMessageTurns).toBe(true);
    expect(body.capabilities.hitl).toEqual(VIEW_MESSAGE_TURN_CAPABILITIES.hitl);
  });

  it("declares it with an object viewProps that leaves onUserMessage to the kit", async () => {
    const body = await firstBody({ viewProps: { autoResize: true } });
    expect(body.capabilities.uiResources?.viewMessageTurns).toBe(true);
  });

  // guuey#2386: uiResources carries the A2UI catalogs whenever the kit draws them
  // (the default), so "not declared" reads the viewMessageTurns key itself.
  it("does NOT declare it when the host replaces onUserMessage (even with undefined, which leaves the slot no sink), or passes a function-form viewProps", async () => {
    const replaced = await firstBody({ viewProps: { onUserMessage: async () => ({ delivered: false, reason: "host" }) } });
    expect(replaced.capabilities.uiResources?.viewMessageTurns).toBeUndefined();
    cleanup();
    const blanked = await firstBody({ viewProps: { onUserMessage: undefined } });
    expect(blanked.capabilities.uiResources?.viewMessageTurns).toBeUndefined();
    cleanup();
    const perItem = await firstBody({ viewProps: () => ({ autoResize: true }) });
    expect(perItem.capabilities.uiResources?.viewMessageTurns).toBeUndefined();
  });

  it("a host-stated viewMessageTurns wins either way, and never drops the default hitl set", async () => {
    const stated = await firstBody({ viewProps: () => ({ autoResize: true }), viewMessageTurns: true });
    expect(stated.capabilities.uiResources?.viewMessageTurns).toBe(true);
    expect(stated.capabilities.hitl).toEqual(VIEW_MESSAGE_TURN_CAPABILITIES.hitl);
    cleanup();
    const withheld = await firstBody({ viewMessageTurns: false });
    expect(withheld.capabilities.uiResources?.viewMessageTurns).toBeUndefined();
    expect(withheld.capabilities.hitl).toEqual(VIEW_MESSAGE_TURN_CAPABILITIES.hitl);
  });

  it("kitSinkInEffect: absent, or an object with no onUserMessage key, is the kit's sink; a function form or any onUserMessage key is not", () => {
    expect(kitSinkInEffect(undefined)).toBe(true);
    expect(kitSinkInEffect({ autoResize: true })).toBe(true);
    expect(kitSinkInEffect({ onUserMessage: async () => ({ delivered: true }) })).toBe(false);
    expect(kitSinkInEffect({ onUserMessage: undefined })).toBe(false);
    expect(kitSinkInEffect(() => ({}))).toBe(false);
  });
});

describe("<GuueyChat> composer", () => {
  it("sends on Enter, clears the input, and the turn round-trips", async () => {
    const { adapters, calls } = scriptedAdapters();
    renderChat(adapters);
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hi there" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(JSON.stringify(calls[0].body)).toContain("hi there");
    expect((input as HTMLTextAreaElement).value).toBe("");
    // The turn settles: user bubble + assistant text render.
    await waitFor(() => expect(screen.getByText("hi there")).toBeTruthy());
    await waitFor(() => expect(screen.getByText("Hello.")).toBeTruthy());
  });

  it("Shift+Enter does not send", () => {
    const { adapters, calls } = scriptedAdapters();
    renderChat(adapters);
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "line one" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(calls).toHaveLength(0);
  });

  it("Send is disabled for empty and whitespace-only input", () => {
    const { adapters } = scriptedAdapters();
    renderChat(adapters);
    const send = screen.getByRole("button", { name: "Send" });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "   " } });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "x" } });
    expect((send as HTMLButtonElement).disabled).toBe(false);
  });

  it("swaps Send for Stop while a turn streams; Stop aborts and marks the partial", async () => {
    const { adapters } = scriptedAdapters({ holdOpen: true });
    renderChat(adapters);
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "go" } });
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });

    const stop = await screen.findByRole("button", { name: "Stop" });
    fireEvent.click(stop);
    // Back to Send (status ready); "Stopped." marks BOTH the kept partial
    // (R1) and the status line (§4.2) — two sightings is the contract.
    await screen.findByRole("button", { name: "Send" });
    await waitFor(() => expect(screen.getAllByText("Stopped.").length).toBeGreaterThan(0));
  });

  it("null endpoint disables the input with the unavailable placeholder", () => {
    const { adapters } = scriptedAdapters();
    render(<GuueyChat endpointUrl={null} adapters={adapters} />);
    const input = screen.getByLabelText("Message");
    expect((input as HTMLTextAreaElement).disabled).toBe(true);
    expect((input as HTMLTextAreaElement).placeholder).toBe("Chat is unavailable.");
  });

  it("string overrides reach both chrome and plan copy", async () => {
    const { adapters } = scriptedAdapters();
    renderChat(adapters, { strings: { send: "Fire", composerPlaceholder: "Ask me…" } });
    expect(screen.getByRole("button", { name: "Fire" })).toBeTruthy();
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).placeholder).toBe("Ask me…");
  });
});

/** The per-thread queue: the first request runs and holds; every later one is queued and holds, until aborted. */
function queueAdapters() {
  const calls: InvokeRequest[] = [];
  const held = (signal: AbortSignal): Promise<never> =>
    new Promise<never>((_, reject) => {
      const abort = (): void => reject(new DOMException("aborted", "AbortError"));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  const adapters: AgentInvokeAdapters = {
    storage: { load: () => null, save: () => {} },
    generateId: (() => {
      let n = 0;
      return () => `cmid-${n++}`;
    })(),
    transport: async function* (req) {
      calls.push(req);
      if (calls.length === 1) {
        yield SESSION_FRAME;
        yield TEXT_FRAME;
      } else {
        yield 'event: queued\ndata: {"position":1}\n\n';
      }
      await held(req.signal);
    },
  };
  return { adapters, calls };
}

describe("<GuueyChat> the per-thread queue (sending while the agent answers)", () => {
  async function queueOne() {
    const q = queueAdapters();
    renderChat(q.adapters);
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "first" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByRole("button", { name: "Stop" });
    // Typed words bring Send back beside Stop, and Enter sends at once.
    fireEvent.change(input, { target: { value: "second" } });
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(q.calls).toHaveLength(2));
    expect((input as HTMLTextAreaElement).value).toBe("");
    await screen.findByText(defaultChatStrings.userWaiting);
    return { ...q, input: input as HTMLTextAreaElement };
  }

  it("a message sent mid-reply goes at once and waits under its bubble, with Edit and Remove", async () => {
    const { calls } = await queueOne();
    expect(screen.getByText("second")).toBeTruthy();
    expect(screen.getByRole("button", { name: defaultChatStrings.userEditWaitingLabel })).toBeTruthy();
    expect(screen.getByRole("button", { name: defaultChatStrings.userRemoveWaitingLabel })).toBeTruthy();
    expect(calls[0]?.signal.aborted).toBe(false);
  });

  it("Remove takes the waiting message out: its request closes and its bubble leaves; the reply runs on", async () => {
    const { calls } = await queueOne();
    fireEvent.click(screen.getByRole("button", { name: defaultChatStrings.userRemoveWaitingLabel }));
    await waitFor(() => expect(screen.queryByText("second")).toBeNull());
    expect(calls[1]?.signal.aborted).toBe(true);
    expect(calls[0]?.signal.aborted).toBe(false);
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
  });

  it("Edit puts its words back in the field and takes it out of the queue", async () => {
    const { calls, input } = await queueOne();
    fireEvent.change(input, { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: defaultChatStrings.userEditWaitingLabel }));
    await waitFor(() => expect(input.value).toBe("second\n\ndraft"));
    expect(calls[1]?.signal.aborted).toBe(true);
    expect(screen.queryByText(defaultChatStrings.userWaiting)).toBeNull();
  });

  it("Stop ends the reply and puts every waiting message's words back in the field", async () => {
    const { calls, input } = await queueOne();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(input.value).toBe("second"));
    expect(calls.every((c) => c.signal.aborted)).toBe(true);
    await waitFor(() => expect(screen.getAllByText("Stopped.").length).toBeGreaterThan(0));
    expect(screen.queryByText(defaultChatStrings.userWaiting)).toBeNull();
  });
});

/** Render with a ref and return the attached handle (throws if missing). */
function renderWithHandle(
  adapters: AgentInvokeAdapters,
  extra: Partial<Parameters<typeof GuueyChat>[0]> = {},
) {
  const ref = createRef<GuueyChatHandle>();
  const view = render(
    <GuueyChat
      ref={ref}
      endpointUrl="https://pod.example/agent/invoke"
      adapters={adapters}
      {...extra}
    />,
  );
  const handle = ref.current;
  if (handle === null) throw new Error("handle not attached");
  return { handle, view };
}

// guuey#1038 — his prod walk (2026-09-08): after the card rendered, the agent
// called ggui's `ggui_consume` (the LISTEN: wait for the user to interact with
// the card) and the composer stayed disabled until he stopped the tool call by
// hand — "honestly this wasn't a good experience". A listen is a turn waiting
// on the USER, and the user must be able to answer in either channel: the
// card, or the composer. ggui's contract (their read on the row): the wait is
// bounded and abort-aware; the host ends it by cancelling the in-flight call —
// exactly what his manual Stop did. So a reply during a listen aborts the
// listen and sends, in one gesture.
const wireEvents = (events: object[]): string => `event: message\ndata: ${JSON.stringify(events)}\n\n`;
const LISTEN_FRAMES = [
  wireEvents([
    { type: "turn.start", threadId: "t-3c", turnId: "turn-listen", seq: 1 },
    { type: "message.start", id: "m-listen", role: "assistant", turnId: "turn-listen", threadId: "t-3c", seq: 2 },
  ]),
  // The STATUS derivation reads `type` off a single-object frame
  // (`invoke-turn.ts`); the array form above feeds only the transcript reducer.
  'event: message\ndata: {"type":"tool.start","toolCallId":"c-listen","name":"ggui_consume","seq":3}\n\n',
];

function listeningAdapters() {
  const calls: InvokeRequest[] = [];
  const store = new Map<string, string>();
  const adapters: AgentInvokeAdapters = {
    storage: { load: (key) => store.get(key) ?? null, save: (key, id) => void store.set(key, id) },
    generateId: (() => {
      let n = 0;
      return () => `cmid-${n++}`;
    })(),
    transport: async function* (req) {
      calls.push(req);
      yield SESSION_FRAME;
      if (calls.length === 1) {
        // Turn 1: the agent starts listening on the card and stays there
        // until the host cancels — as ggui's handler does on abort.
        for (const f of LISTEN_FRAMES) yield f;
        await new Promise<never>((_, reject) => {
          const abort = (): void => reject(new DOMException("aborted", "AbortError"));
          if (req.signal.aborted) abort();
          else req.signal.addEventListener("abort", abort, { once: true });
        });
      }
      yield TEXT_FRAME;
      yield DONE_FRAME;
    },
  };
  return { adapters, calls };
}

describe("<GuueyChat> composer during a ggui_consume listen (guuey#1038)", () => {
  it("a handle send during a listen returns false and never ends the listen (only the person's reply does)", async () => {
    const { adapters, calls } = listeningAdapters();
    const { handle } = renderWithHandle(adapters);
    await waitFor(() => expect(handle.send("render a card")).toBe(true));
    await waitFor(() => expect(calls).toHaveLength(1));
    const input = screen.getByRole("textbox");
    await waitFor(() =>
      expect(input.getAttribute("placeholder")).toBe("The card is waiting for you — use it, or just reply."),
    );
    act(() => {
      expect(handle.send("from the host")).toBe(false);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal.aborted).toBe(false);
  });

  it("keeps Send ENABLED while the agent listens on a card, and a reply aborts the listen then sends — one gesture, no manual Stop", async () => {
    const { adapters, calls } = listeningAdapters();
    renderChat(adapters);
    const input = screen.getByRole("textbox");

    fireEvent.change(input, { target: { value: "render a card" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(calls).toHaveLength(1));
    // The listen reached the composer: the placeholder says the card is
    // waiting for the user (the transport yielded the listen's `tool.start`
    // before holding the stream open).
    await waitFor(() =>
      expect(input.getAttribute("placeholder")).toBe("The card is waiting for you — use it, or just reply."),
    );
    // Stop is NOT what a listen offers — Send is (disabled until text).
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    const idleSend = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(idleSend.disabled).toBe(true);

    // The composer is OPEN: text typed during the listen enables Send.
    fireEvent.change(input, { target: { value: "ack" } });
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);

    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(calls).toHaveLength(2));
    // The listen was cancelled (abort on the in-flight call) and the reply went out as the next turn.
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(JSON.stringify(calls[1]!.body)).toContain("ack");
  });

  it("an ordinary turn is never ended by a reply — only a listen is: Stop stays, and Send (beside it) queues", async () => {
    const { adapters, calls } = scriptedAdapters({ holdOpen: true });
    renderChat(adapters);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "go" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(calls).toHaveLength(1));
    // Held mid-turn by a normal response: Stop is offered; with words typed, Send is offered beside it.
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    fireEvent.change(input, { target: { value: "again" } });
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeNull();
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(calls).toHaveLength(2));
    // The per-thread queue: the reply goes as its own request and the running turn is not cut.
    expect(calls[0]!.signal.aborted).toBe(false);
  });
});

describe("<GuueyChat> zero-effort native look (guuey#521)", () => {
  it("composer={false} renders no composer form — the imperative handle is the input", () => {
    const { adapters } = scriptedAdapters();
    const { container } = renderChat(adapters, { composer: false });
    expect(container.querySelector(".guuey-chat-composer")).toBeNull();
    expect(container.querySelector(".guuey-chat")).not.toBeNull();
  });

  it("the composer renders by default", () => {
    const { adapters } = scriptedAdapters();
    const { container } = renderChat(adapters);
    expect(container.querySelector(".guuey-chat-composer")).not.toBeNull();
  });

  it("surface='bare' reaches the transcript root through <GuueyChat>", () => {
    const { adapters } = scriptedAdapters();
    const { container } = renderChat(adapters, { surface: "bare" });
    expect(container.querySelector(".guuey-chat")?.className).toContain("guuey-chat--bare");
  });
});

describe("<GuueyChat> imperative seam (guuey#210)", () => {
  it("handle.send sends through the composer gate and leaves the typed draft untouched", async () => {
    const { adapters, calls } = scriptedAdapters();
    const { handle } = renderWithHandle(adapters);
    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "half-typed draft" } });

    let ok = false;
    act(() => {
      ok = handle.send("What can you do?");
    });
    expect(ok).toBe(true);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(JSON.stringify(calls[0].body)).toContain("What can you do?");
    // A chip send must not eat the half-typed message.
    expect(input.value).toBe("half-typed draft");
    await waitFor(() => expect(screen.getByText("Hello.")).toBeTruthy());
  });

  it("send while a turn is in flight goes at once, as Send does (the per-thread queue), and never cuts the running turn", async () => {
    const { adapters, calls } = scriptedAdapters({ holdOpen: true });
    const { handle } = renderWithHandle(adapters);

    // `send` reads the in-flight flag the component settles in an effect;
    // under load (the 2-vCPU `Unit (oss)` runner, guuey#864 run 33969609440)
    // a bare synchronous read raced it. `waitFor` retries the read until it
    // holds — a refused send issues nothing, so the retry cannot double-send.
    await waitFor(() => expect(handle.send("first")).toBe(true));
    await screen.findByRole("button", { name: "Stop" });
    act(() => {
      expect(handle.send("while busy")).toBe(true);
    });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(JSON.stringify(calls[1]?.body)).toContain("while busy");
    expect(calls[0]?.signal.aborted).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await screen.findByRole("button", { name: "Send" });
    await waitFor(() => expect(handle.send("after stop")).toBe(true));
    await waitFor(() => expect(calls).toHaveLength(3));
  });

  it("send returns false for blank text, and always when the endpoint is null", () => {
    const { adapters, calls } = scriptedAdapters();
    const { handle } = renderWithHandle(adapters);
    act(() => {
      expect(handle.send("   ")).toBe(false);
    });
    expect(calls).toHaveLength(0);

    cleanup();
    const second = scriptedAdapters();
    const ref = createRef<GuueyChatHandle>();
    render(<GuueyChat ref={ref} endpointUrl={null} adapters={second.adapters} />);
    act(() => {
      expect(ref.current?.send("hello")).toBe(false);
    });
    expect(second.calls).toHaveLength(0);
  });

  it("prefill replaces, appends with a single space, and owns focus", () => {
    const { adapters } = scriptedAdapters();
    const { handle } = renderWithHandle(adapters);
    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;

    act(() => {
      handle.prefill("hello");
    });
    expect(input.value).toBe("hello");
    expect(document.activeElement).toBe(input);

    act(() => {
      handle.prefill("world", { append: true });
    });
    expect(input.value).toBe("hello world");

    input.blur();
    act(() => {
      handle.prefill("replaced", { focus: false });
    });
    expect(input.value).toBe("replaced");
    expect(document.activeElement).not.toBe(input);
  });

  it("onReady fires once with the SAME stable handle the ref receives, across re-renders", async () => {
    const { adapters, calls } = scriptedAdapters();
    const onReady = vi.fn<(handle: GuueyChatHandle) => void>();
    const { handle, view } = renderWithHandle(adapters, { onReady });

    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady.mock.calls[0][0]).toBe(handle);

    view.rerender(
      <GuueyChat
        endpointUrl="https://pod.example/agent/invoke"
        adapters={adapters}
        onReady={onReady}
        strings={{ send: "Fire" }}
      />,
    );
    expect(onReady).toHaveBeenCalledTimes(1);
    // The captured handle still drives the CURRENT instance.
    act(() => {
      expect(handle.send("still wired")).toBe(true);
    });
    await waitFor(() => expect(calls).toHaveLength(1));
  });

  it("suggested-prompt chips: the filing use case works batteries-included", async () => {
    const { adapters, calls } = scriptedAdapters();
    function ChipsHost() {
      const ref = useRef<GuueyChatHandle>(null);
      return (
        <div>
          <button type="button" onClick={() => ref.current?.send("Plan my week")}>
            Plan my week
          </button>
          <GuueyChat ref={ref} endpointUrl="https://pod.example/agent/invoke" adapters={adapters} />
        </div>
      );
    }
    render(<ChipsHost />);
    fireEvent.click(screen.getByRole("button", { name: "Plan my week" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(JSON.stringify(calls[0].body)).toContain("Plan my week");
    // The chip text lands as the user bubble; the turn round-trips.
    await waitFor(() => expect(screen.getAllByText("Plan my week").length).toBe(2));
    await waitFor(() => expect(screen.getByText("Hello.")).toBeTruthy());
  });
});

/**
 * Adapters whose transport stamps a caller-chosen thread id per turn, so a
 * test can drive a REAL thread change through the wire (the pod's session
 * frame is the only thing that ever moves the hook's threadId).
 */
function threadedAdapters(ids: string[]) {
  const queue = [...ids];
  const store = new Map<string, string>();
  const adapters: AgentInvokeAdapters = {
    storage: {
      load: (key) => store.get(key) ?? null,
      save: (key, threadId) => {
        store.set(key, threadId);
      },
    },
    generateId: (() => {
      let n = 0;
      return () => `cmid-${n++}`;
    })(),
    transport: async function* () {
      const id = queue.shift() ?? "t-last";
      yield `event: session\ndata: {"threadId":"${id}"}\n\n`;
      yield TEXT_FRAME;
      yield DONE_FRAME;
    },
  };
  return adapters;
}

describe("<GuueyChat> thread identity on the handle (guuey#210 pairing)", () => {
  it("handle.threadId is null before hydration and reflects the live id after the session frame", async () => {
    const { adapters } = scriptedAdapters();
    const { handle } = renderWithHandle(adapters);
    expect(handle.threadId).toBeNull();
    act(() => {
      expect(handle.send("hi")).toBe(true);
    });
    await waitFor(() => expect(handle.threadId).toBe("t-3c"));
  });

  it("onThread fires once per DISTINCT id — not for null, not on rerender — and again on a real change", async () => {
    const adapters = threadedAdapters(["t-a", "t-b"]);
    const onThread = vi.fn<(id: string) => void>();
    const { handle, view } = renderWithHandle(adapters, { onThread });
    // Nothing hydrated yet: no null notification.
    expect(onThread).not.toHaveBeenCalled();

    act(() => {
      expect(handle.send("first")).toBe(true);
    });
    await waitFor(() => expect(onThread).toHaveBeenCalledTimes(1));
    expect(onThread).toHaveBeenLastCalledWith("t-a");
    expect(handle.threadId).toBe("t-a");

    // A rerender with the same thread does not re-fire.
    view.rerender(
      <GuueyChat
        endpointUrl="https://pod.example/agent/invoke"
        adapters={adapters}
        onThread={onThread}
        className="rerendered"
      />,
    );
    expect(onThread).toHaveBeenCalledTimes(1);

    // The next turn arrives on a different thread (a fresh session): one more fire.
    await waitFor(() => expect(handle.send("second")).toBe(true));
    await waitFor(() => expect(onThread).toHaveBeenCalledTimes(2));
    expect(onThread).toHaveBeenLastCalledWith("t-b");
    expect(handle.threadId).toBe("t-b");
  });

  it("existing #210 handle members are unchanged beside threadId", () => {
    const { adapters } = scriptedAdapters();
    const { handle } = renderWithHandle(adapters);
    expect(typeof handle.send).toBe("function");
    expect(typeof handle.prefill).toBe("function");
    expect(typeof handle.focusComposer).toBe("function");
    expect("threadId" in handle).toBe(true);
  });
});

describe("<GuueyChat> default reader (guuey#221)", () => {
  const LOCATOR = "ui://ggui/render/render_dark/h1";
  // A meta-less ggui render on the wire (guuey#209 route-A shape): the
  // locator rides structuredContent, no uiData, no _meta.
  const wire = (events: object[]): string => `event: message\ndata: ${JSON.stringify(events)}\n\n`;
  const TOOL_FRAMES = [
    wire([
      { type: "turn.start", threadId: "t-3c", turnId: "turn-1", seq: 1 },
      { type: "message.start", id: "m1", role: "assistant", turnId: "turn-1", threadId: "t-3c", seq: 2 },
    ]),
    wire([
      { type: "tool.start", toolCallId: "t1", name: "ggui_render", seq: 3 },
      { type: "tool.args.assembled", toolCallId: "t1", input: { q: "ggui_render" }, seq: 4 },
      {
        type: "tool.done",
        toolCallId: "t1",
        content: [{ type: "text", text: "rendered" }],
        outcome: "ok",
        isError: false,
        structuredContent: { resourceUri: LOCATOR, sessionId: "render_dark" },
        seq: 5,
      },
    ]),
  ];

  function locatorAdapters(): AgentInvokeAdapters {
    const store = new Map<string, string>();
    return {
      storage: {
        load: (key) => store.get(key) ?? null,
        save: (key, threadId) => {
          store.set(key, threadId);
        },
      },
      generateId: (() => {
        let n = 0;
        return () => `cmid-${n++}`;
      })(),
      transport: async function* () {
        yield SESSION_FRAME;
        for (const f of TOOL_FRAMES) yield f;
        yield DONE_FRAME;
      },
    };
  }

  /** Capture every fetch the reader makes; answer the pod door with a mountable payload. */
  function mockReadFetch() {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const impl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({ uri: LOCATOR, mimeType: "text/html", text: "<html>card</html>" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    return { calls, impl };
  }

  function sendRender(): void {
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "render a slot picker" } });
    fireEvent.keyDown(input, { key: "Enter" });
  }

  it("with apiBaseUrl and no explicit reader, resolves a locator through the pod door first, in cookie mode", async () => {
    const { calls, impl } = mockReadFetch();
    const original = globalThis.fetch;
    globalThis.fetch = impl;
    try {
      render(
        <GuueyChat
          endpointUrl="https://pod.example/agent/invoke"
          apiBaseUrl="https://api.example/v1"
          adapters={locatorAdapters()}
        />,
      );
      sendRender();
      await waitFor(() => expect(calls.length).toBeGreaterThan(0));
      const first = calls[0]!;
      // Pod door first (guuey#209 C1), scoped to the locator…
      expect(first.url).toBe(
        `https://pod.example/agent/ui-resource?uri=${encodeURIComponent(LOCATOR)}`,
      );
      // …with the cookie arm: no bearer, no guest header, credentials included.
      expect(first.init?.credentials).toBe("include");
      const headers = (first.init?.headers ?? {}) as Record<string, string>;
      expect(headers["authorization"]).toBeUndefined();
      expect(headers["x-guuey-guest"]).toBeUndefined();
    } finally {
      globalThis.fetch = original;
    }
  });

  it("a HISTORY card through the DEFAULT reader never dials the pod door (guuey#421 — the dropped-hints hole)", async () => {
    // The live-capture find: the default-reader WRAPPER took only
    // `resourceUri`, silently dropping the hints param — so the inner
    // reader never learned `origin: "history"` and pod-dialed every
    // old-conversation load (the 404 pair, pod warm/cold dependent).
    // This pin drives the REAL wrapper: a rehydrated card must resolve
    // through the PLATFORM door alone.
    const { calls, impl } = mockReadFetch();
    const original = globalThis.fetch;
    globalThis.fetch = impl;
    const adapters = locatorAdapters();
    // Seed a persisted thread + a history adapter returning one card.
    await adapters.storage.save("guuey:thread:app-h", "t-hist");
    adapters.history = {
      load: async () => ({
        messages: [{ role: "user", text: "earlier" }],
        cards: [
          {
            seq: 1,
            at: "2026-08-26T00:00:00Z",
            cardSnapshot: {
              parts: [
                { type: "tool-result", toolCallId: "c1", content: [], uiData: { resourceUri: LOCATOR } },
              ],
            },
          },
        ],
      }),
    };
    try {
      render(
        <GuueyChat
          endpointUrl="https://pod.example/agent/invoke"
          apiBaseUrl="https://api.example/v1"
          appId="app-h"
          adapters={adapters}
        />,
      );
      await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(1));
      for (const c of calls) {
        expect(c.url).not.toContain("pod.example"); // NEVER the pod door
        expect(c.url).toContain("/threads/t-hist/ui-resource"); // platform only
      }
    } finally {
      globalThis.fetch = original;
    }
  });

  it("without apiBaseUrl the POD door still reads — the pod-only default (guuey#368)", async () => {
    // The old pin here asserted zero reads ("behavior unchanged") — that
    // WAS the docs-lab bug: an endpoint-only surface (the guuey dev
    // scaffold) starved the pod door to zero requests and every live card
    // expired. The default reader is now pod-only-legal.
    const { calls, impl } = mockReadFetch();
    const original = globalThis.fetch;
    globalThis.fetch = impl;
    try {
      render(<GuueyChat endpointUrl="https://pod.example/agent/invoke" adapters={locatorAdapters()} />);
      sendRender();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(calls.length).toBeGreaterThanOrEqual(1);
      expect(calls[0]!.url).toContain("https://pod.example/agent/ui-resource?uri=");
      // Pod-only: no half-built platform URL is ever guessed at.
      for (const c of calls) expect(c.url).not.toContain("/threads/");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("an explicit reader wins over the default", async () => {
    const { calls, impl } = mockReadFetch();
    const original = globalThis.fetch;
    globalThis.fetch = impl;
    const explicit = vi.fn(async () => undefined);
    try {
      render(
        <GuueyChat
          endpointUrl="https://pod.example/agent/invoke"
          apiBaseUrl="https://api.example/v1"
          adapters={locatorAdapters()}
          reader={explicit}
        />,
      );
      sendRender();
      await waitFor(() => expect(explicit).toHaveBeenCalled());
      expect(calls).toHaveLength(0);
    } finally {
      globalThis.fetch = original;
    }
  });
});

// ─── Identity churn (guuey#303 QA — the chat-rail template's render loop) ──
//
// The failing shape, live-reproduced by the agentic-app shell: a host that
// (a) passes `policy` as an INLINE literal, and (b) stores the roster from
// `onViewsChange` in state. Every emission re-rendered the host, the fresh
// literal re-minted the policy → plan → views-emission effect → host
// setState → re-render → "Maximum update depth exceeded". The second leg:
// with `promotedViewKey` set, the inputs spread was re-minted per render —
// same loop through the plan's identity path even with a hoisted policy.
describe("<GuueyChat> host-identity churn", () => {
  // The breaker caps a regressed loop at 50 renders so the test FAILS
  // fast instead of starving the event loop for the suite timeout (the
  // un-broken loop never yields to timers — observed, not theorized).
  function HostWithInlineLiterals({ adapters }: { adapters: AgentInvokeAdapters }) {
    const renders = useRef(0);
    renders.current += 1;
    const [, setViews] = useState<PlanViewSummary[]>([]);
    const onViewsChange = renders.current > 50 ? undefined : (next: PlanViewSummary[]) => setViews(next);
    return (
      <div data-testid="renders" data-renders={renders.current}>
        <GuueyChat
          endpointUrl="https://pod.example/agent/invoke"
          adapters={adapters}
          policy={{ view: { timeoutMs: 8000, presentation: "chips" } }}
          onViewsChange={onViewsChange}
        />
      </div>
    );
  }

  it("an inline policy literal + roster-in-state host settles instead of looping", async () => {
    const { adapters } = scriptedAdapters();
    const { getByTestId } = render(<HostWithInlineLiterals adapters={adapters} />);
    // One roster emission lands post-mount; give effects a beat to cascade
    // if they are going to. Pre-fix this line never resolves — React throws
    // "Maximum update depth exceeded" out of render.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    const renders = Number(getByTestId("renders").dataset["renders"]);
    expect(renders).toBeLessThan(10);
  });

  const RAIL_POLICY = { view: { timeoutMs: 8000, presentation: "chips" as const } };

  function HostWithPromotedKey({ adapters }: { adapters: AgentInvokeAdapters }) {
    const renders = useRef(0);
    renders.current += 1;
    const [, setViews] = useState<PlanViewSummary[]>([]);
    const onViewsChange = renders.current > 50 ? undefined : (next: PlanViewSummary[]) => setViews(next);
    return (
      <div data-testid="renders-promoted" data-renders={renders.current}>
        <GuueyChat
          endpointUrl="https://pod.example/agent/invoke"
          adapters={adapters}
          policy={RAIL_POLICY}
          promotedViewKey="view-1"
          onViewsChange={onViewsChange}
        />
      </div>
    );
  }

  it("a set promotedViewKey does not re-open the loop (hoisted policy, per-render spread leg)", async () => {
    const { adapters } = scriptedAdapters();
    const { getByTestId } = render(<HostWithPromotedKey adapters={adapters} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    const renders = Number(getByTestId("renders-promoted").dataset["renders"]);
    expect(renders).toBeLessThan(10);
  });

  it("fresh getter arrows per render keep one adapter/reader identity (no transport re-mint)", async () => {
    // No `adapters` prop here — the getter props feed createWebAdapters, so
    // this covers the default-construction path the templates use.
    function GetterHost() {
      const [, setViews] = useState<PlanViewSummary[]>([]);
      return (
        <GuueyChat
          endpointUrl="https://pod.example/agent/invoke"
          apiBaseUrl="https://api.example/v1"
          policy={RAIL_POLICY}
          getGuestSecret={() => "guest-secret"}
          onViewsChange={(next) => setViews(next)}
        />
      );
    }
    render(<GetterHost />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    // Settling at all is the assertion — pre-fix the getter arrows churned
    // the adapters memo every render on this path.
  });
});

// ─── The kit-tier theme announce (guuey#302) ───────────────────────────────
describe("viewPropsWithThemeAnnounce", () => {
  it("guuey#1128: announces the host palette beside the mode; a caller's own variables win", () => {
    const css = "@font-face{font-family:x}";
    const vars = hostStyleVariables(DEFAULT_CHAT_THEME, "light");
    const out = viewPropsWithThemeAnnounce(undefined, "light", {}, css, vars);
    const ctx = typeof out === "object" && out !== null ? out.hostContext : undefined;
    expect(ctx?.theme).toBe("light");
    expect(ctx?.styles?.css).toEqual({ fonts: css });
    // the spec-typed record carries every key; the WIRE (JSON) carries exactly the announced slots
    expect(JSON.parse(JSON.stringify(ctx?.styles?.variables))).toEqual(vars);
    const noFonts = viewPropsWithThemeAnnounce(undefined, "dark", {}, "", vars);
    const noFontsCtx = typeof noFonts === "object" && noFonts !== null ? noFonts.hostContext : undefined;
    expect(noFontsCtx?.styles?.css).toBeUndefined();
    expect(JSON.parse(JSON.stringify(noFontsCtx?.styles?.variables))).toEqual(vars);
    const mine = hostStyleVariablesRecord({ "--color-text-primary": "#000000" });
    const own = viewPropsWithThemeAnnounce({ hostContext: { styles: { variables: mine } } }, "light", {}, css, vars);
    const ownCtx = typeof own === "object" && own !== null ? own.hostContext : undefined;
    expect(JSON.parse(JSON.stringify(ownCtx?.styles?.variables))).toEqual({ "--color-text-primary": "#000000" });
  });

  it("guuey#1195: hands the theme's @font-face CSS to every slot as hostContext.styles.css.fonts; a caller's own styles win; nothing without faces", () => {
    const css = '@font-face{font-family:"Archivo";src:url("https://fonts.gstatic.com/a.woff2");font-display:swap}';
    const out = viewPropsWithThemeAnnounce(undefined, "light", {}, css);
    expect(typeof out === "object" && out !== null ? out.hostContext : undefined).toEqual({ theme: "light", styles: { css: { fonts: css } } });
    const own = viewPropsWithThemeAnnounce({ hostContext: { styles: { css: { fonts: "@font-face{}" } } } }, "light", {}, css);
    expect(typeof own === "object" && own !== null ? own.hostContext?.styles?.css?.fonts : undefined).toBe("@font-face{}");
    const none = viewPropsWithThemeAnnounce(undefined, "light", {}, "");
    expect(typeof none === "object" && none !== null ? none.hostContext : undefined).toEqual({ theme: "light" });
  });

  it("fills hostContext.theme from the mode when the host passes nothing", () => {
    const out = viewPropsWithThemeAnnounce(undefined, "dark");
    expect(out).toEqual({ hostContext: { theme: "dark" } });
  });

  it("merges under a static viewProps object — other keys pass through, theme fills in", () => {
    const out = viewPropsWithThemeAnnounce({ autoResize: true, hostContext: { locale: "de" } }, "light");
    expect(out).toEqual({ autoResize: true, hostContext: { theme: "light", locale: "de" } });
  });

  it("a caller-declared theme WINS over the mode default", () => {
    const out = viewPropsWithThemeAnnounce({ hostContext: { theme: "dark" } }, "light");
    expect(out).toEqual({ hostContext: { theme: "dark" } });
  });

  it("wraps the FUNCTION form — per-item results get the same merge", () => {
    const wrapped = viewPropsWithThemeAnnounce(() => ({ autoResize: true }), "dark");
    expect(typeof wrapped).toBe("function");
    if (typeof wrapped !== "function") throw new Error("unreachable");
    const mount: ResolvedViewMount = {
      channel: "inline",
      resource: { uri: "ui://tool/card", mimeType: "text/html", text: "<p>card</p>" },
    };
    const item: ViewMountItem = {
      kind: "view",
      key: "view.k",
      expanded: true,
      mount,
      channel: "inline",
      phase: "negotiating",
      label: null,
      diagnosis: null,
      attribution: null,
      toolTitle: "show card",
      actionScope: null,
    };
    expect(wrapped(item, mount)).toEqual({
      autoResize: true,
      hostContext: { theme: "dark" },
    });
  });
});

// ─── Kit-default host wiring (guuey#335 — the Confirm bug) ─────
describe("kit-default view-host wiring (guuey#335)", () => {
  it("viewPropsWithThemeAnnounce fills the default wires; caller-declared slots win", () => {
    const kitRelay = async () => ({ content: [] });
    const kitSink = () => {};
    const out = viewPropsWithThemeAnnounce(undefined, "light", {
      onCallTool: kitRelay,
      onUpdateModelContext: kitSink,
    });
    expect(out).toEqual({
      onCallTool: kitRelay,
      onUpdateModelContext: kitSink,
      hostContext: { theme: "light" },
    });

    const own = async () => ({ content: [] });
    const withOwn = viewPropsWithThemeAnnounce({ onCallTool: own }, "light", {
      onCallTool: kitRelay,
      onUpdateModelContext: kitSink,
    });
    if (typeof withOwn === "function") throw new Error("static in, static out");
    expect(withOwn?.onCallTool).toBe(own);
    expect(withOwn?.onUpdateModelContext).toBe(kitSink);
  });

  it("handle.viewSlotProps() hands a canvas host the relay + sink + theme announce", async () => {
    const { adapters } = scriptedAdapters();
    let handle: GuueyChatHandle | null = null;
    renderChat(adapters, {
      apiBaseUrl: "https://api.example/v1",
      mode: "dark",
      onReady: (h) => {
        handle = h;
      },
    });
    await waitFor(() => expect(handle).not.toBeNull());
    const slot = handle!.viewSlotProps();
    expect(typeof slot.onCallTool).toBe("function");
    expect(typeof slot.onUpdateModelContext).toBe("function");
    // guuey#1128: the announce now carries the theme's palette as the spec's
    // `--color-*` slots beside the mode (ggui's fallback layer); the default
    // theme states every anchor, so the dark canvas rides as background-primary.
    expect(slot.hostContext).toMatchObject({ theme: "dark" });
    expect(slot.hostContext?.styles?.variables?.["--color-background-primary"]).toBe(DEFAULT_CHAT_THEME.colors.dark.canvas);
  });

  it("without apiBaseUrl there is no default relay — the slot stays honest", async () => {
    const { adapters } = scriptedAdapters();
    let handle: GuueyChatHandle | null = null;
    renderChat(adapters, {
      onReady: (h) => {
        handle = h;
      },
    });
    await waitFor(() => expect(handle).not.toBeNull());
    expect(handle!.viewSlotProps().onCallTool).toBeUndefined();
    expect(typeof handle!.viewSlotProps().onUpdateModelContext).toBe("function");
  });

  it("the default model-context sink records to the debug surface (fact + size, not payload)", async () => {
    const { adapters } = scriptedAdapters();
    const events: Array<{ type: string }> = [];
    let handle: GuueyChatHandle | null = null;
    renderChat(adapters, {
      apiBaseUrl: "https://api.example/v1",
      preset: "debug",
      onDebugEvent: (e) => events.push(e),
      onReady: (h) => {
        handle = h;
      },
    });
    await waitFor(() => expect(handle).not.toBeNull());
    const sink = handle!.viewSlotProps().onUpdateModelContext;
    if (sink === undefined) throw new Error("sink expected");
    sink({ structuredContent: { slot: "tuesday-3pm" } });
    const recorded = events.find((e) => e.type === "model-context-update");
    expect(recorded).toEqual({
      type: "model-context-update",
      byteSize: JSON.stringify({ structuredContent: { slot: "tuesday-3pm" } }).length,
    });
  });
});

// ─── Post-turn actions RELAY; ui/message starts the turn (guuey#422) ──────
describe("kit defaults — relay-through + the ui/message doorbell (guuey#422)", () => {
  it("an idle semantic card action RELAYS (no staging): pre-thread it answers the honest in-band unavailable, composer untouched", async () => {
    const { adapters } = scriptedAdapters();
    let handle: GuueyChatHandle | null = null;
    renderChat(adapters, {
      apiBaseUrl: "https://api.example/v1",
      onReady: (h) => {
        handle = h;
      },
    });
    await waitFor(() => expect(handle).not.toBeNull());
    const onCallTool = handle!.viewSlotProps().onCallTool;
    if (onCallTool === undefined) throw new Error("default relay expected");
    const result = await onCallTool({
      resourceUri: "ui://x/1",
      name: "ggui_runtime_submit_action",
      arguments: { actionId: "selectSlot", slot: "9am" },
    });
    // No thread yet ⇒ the relay's in-band unavailable — a RESULT envelope
    // the #440 classifier can grade, never the staged text acceptance.
    expect(result.isError).toBe(true);
    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    expect(input.value).toBe("");
  });

  it("the ui/message sink sends the doorbell text through the composer gate — a real turn starts", async () => {
    const { adapters, calls } = scriptedAdapters();
    let handle: GuueyChatHandle | null = null;
    renderChat(adapters, {
      apiBaseUrl: "https://api.example/v1",
      onReady: (h) => {
        handle = h;
      },
    });
    await waitFor(() => expect(handle).not.toBeNull());
    const sink = handle!.viewSlotProps().onUserMessage;
    if (sink === undefined) throw new Error("message sink expected");
    sink({
      role: "user",
      content: [{ type: "text", text: "Your REQUIRED FIRST TOOL CALL is ggui_consume…" }],
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(JSON.stringify(calls[0].body)).toContain("ggui_consume");
  });

  it("the doorbell is gate-respecting: empty content or unavailable chat sends nothing", async () => {
    const { adapters, calls } = scriptedAdapters();
    let handle: GuueyChatHandle | null = null;
    renderChat(adapters, {
      apiBaseUrl: "https://api.example/v1",
      onReady: (h) => {
        handle = h;
      },
    });
    await waitFor(() => expect(handle).not.toBeNull());
    const sink = handle!.viewSlotProps().onUserMessage;
    if (sink === undefined) throw new Error("message sink expected");
    sink({ role: "user", content: [] });
    sink({ role: "user", content: "not-an-array" });
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toHaveLength(0);
  });

  // ── Queue-and-drain (guuey#422 close-condition 1, ggui review): the
  // machine ACKs the doorbell BEFORE delivery, so a busy drop would be an
  // ACKed-then-silently-dropped message. The sink queues instead and the
  // idle transition drains — and the one genuinely undrainable case
  // (unavailable chat) is LOUD, never silent.
  it("a doorbell during a live turn QUEUES and drains on idle — never silently dropped", async () => {
    const { adapters, calls } = scriptedAdapters({ holdOpen: true });
    let handle: GuueyChatHandle | null = null;
    renderChat(adapters, {
      apiBaseUrl: "https://api.example/v1",
      onReady: (h) => {
        handle = h;
      },
    });
    await waitFor(() => expect(handle).not.toBeNull());
    const sink = handle!.viewSlotProps().onUserMessage;
    if (sink === undefined) throw new Error("message sink expected");

    act(() => {
      expect(handle!.send("first")).toBe(true);
    });
    await screen.findByRole("button", { name: "Stop" });
    sink({
      role: "user",
      content: [{ type: "text", text: "Your REQUIRED FIRST TOOL CALL is ggui_consume…" }],
    });
    // Queued, not sent, not dropped: still exactly the live turn's call.
    expect(calls).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    // Idle transition drains the queued doorbell as a real send.
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(JSON.stringify(calls[1].body)).toContain("ggui_consume");
  });

  it("repeat doorbells while busy collapse to ONE drain (exact-text dedupe — the consume pipe holds the gestures)", async () => {
    const { adapters, calls } = scriptedAdapters({ holdOpen: true });
    let handle: GuueyChatHandle | null = null;
    renderChat(adapters, {
      apiBaseUrl: "https://api.example/v1",
      onReady: (h) => {
        handle = h;
      },
    });
    await waitFor(() => expect(handle).not.toBeNull());
    const sink = handle!.viewSlotProps().onUserMessage;
    if (sink === undefined) throw new Error("message sink expected");

    act(() => {
      expect(handle!.send("first")).toBe(true);
    });
    await screen.findByRole("button", { name: "Stop" });
    const doorbell = {
      role: "user",
      content: [{ type: "text", text: "Your REQUIRED FIRST TOOL CALL is ggui_consume…" }],
    };
    sink(doorbell);
    sink(doorbell);
    sink(doorbell);
    expect(calls).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    // The drained send starts a fresh held turn; no further drain follows
    // once THAT settles — the queue held one entry, not three.
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toHaveLength(2);
  });

  it("onActivity fires the per-turn edges — submit on send, settled on turn end; never per token (guuey#403)", async () => {
    const { adapters, calls } = scriptedAdapters();
    const events: Array<"submit" | "settled"> = [];
    renderChat(adapters, { onActivity: (e) => events.push(e.type) });
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hi there" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect(screen.getByText("Hello.")).toBeTruthy());
    await waitFor(() => expect(events).toEqual(["submit", "settled"]));
  });

  it("an unavailable chat drops the doorbell LOUDLY (console.warn), never silently", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { adapters, calls } = scriptedAdapters();
      let handle: GuueyChatHandle | null = null;
      renderChat(adapters, {
        endpointUrl: null,
        apiBaseUrl: "https://api.example/v1",
        onReady: (h) => {
          handle = h;
        },
      });
      await waitFor(() => expect(handle).not.toBeNull());
      const sink = handle!.viewSlotProps().onUserMessage;
      if (sink === undefined) throw new Error("message sink expected");
      sink({ role: "user", content: [{ type: "text", text: "ggui_consume now" }] });
      await new Promise((r) => setTimeout(r, 30));
      expect(calls).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("doorbell dropped"));
    } finally {
      warn.mockRestore();
    }
  });
});

describe("ui/open-link — the kit's disclosure affordance (guuey#522)", () => {
  it("the default sink SURFACES the URL — host label, full URL, a real anchor with the safety rel; nothing auto-opens", async () => {
    const { adapters } = scriptedAdapters();
    let handle: GuueyChatHandle | null = null;
    renderChat(adapters, {
      onReady: (h) => {
        handle = h;
      },
    });
    await waitFor(() => expect(handle).not.toBeNull());
    const sink = handle!.viewSlotProps().onOpenLink;
    if (typeof sink !== "function") throw new Error("default open-link sink expected");
    act(() => sink("https://docs.guuey.com/hosting"));
    expect(screen.getByText("This card wants to open docs.guuey.com")).toBeTruthy();
    expect(screen.getByText("https://docs.guuey.com/hosting")).toBeTruthy();
    const open = screen.getByRole("link", { name: "Open" });
    expect(open.getAttribute("href")).toBe("https://docs.guuey.com/hosting");
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("Open and Dismiss both clear the ask; a newer ask REPLACES the pending one (anti-spam cap of one)", async () => {
    const { adapters } = scriptedAdapters();
    let handle: GuueyChatHandle | null = null;
    renderChat(adapters, {
      onReady: (h) => {
        handle = h;
      },
    });
    await waitFor(() => expect(handle).not.toBeNull());
    const sink = handle!.viewSlotProps().onOpenLink;
    if (typeof sink !== "function") throw new Error("default open-link sink expected");
    act(() => sink("https://a.example/1"));
    act(() => sink("https://b.example/2"));
    // Newest replaces — only one ask ever pending.
    expect(screen.queryByText("https://a.example/1")).toBeNull();
    expect(screen.getByText("https://b.example/2")).toBeTruthy();
    fireEvent.click(screen.getByText("Dismiss"));
    expect(screen.queryByText("https://b.example/2")).toBeNull();
    act(() => sink("https://c.example/3"));
    fireEvent.click(screen.getByRole("link", { name: "Open" }));
    expect(screen.queryByText("https://c.example/3")).toBeNull();
  });

  it("a host-declared onOpenLink wins over the kit default (the slot-prop precedence rule)", async () => {
    const { adapters } = scriptedAdapters();
    const custom = vi.fn();
    let handle: GuueyChatHandle | null = null;
    renderChat(adapters, {
      viewProps: { onOpenLink: custom },
      onReady: (h) => {
        handle = h;
      },
    });
    await waitFor(() => expect(handle).not.toBeNull());
    expect(handle!.viewSlotProps().onOpenLink).toBe(custom);
  });
});

describe("forget this device — clearConversation + the guest affordance (guuey#526)", () => {
  it("handle.clearConversation forgets everything on-device: transcript, pointer, storage key, draft; the next send mints fresh", async () => {
    const { adapters, calls } = scriptedAdapters();
    const { handle } = renderWithHandle(adapters);
    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect(screen.getByText("Hello.")).toBeTruthy());
    expect(handle.threadId).toBe("t-3c");
    fireEvent.change(input, { target: { value: "half-typed secret" } });

    act(() => handle.clearConversation());
    expect(handle.threadId).toBeNull();
    expect(screen.queryByText("Hello.")).toBeNull();
    expect(input.value).toBe(""); // the draft is part of the record
    // The next send mints a FRESH thread: the request body carries no
    // threadId (the durable pointer is gone, storage emptied).
    fireEvent.change(input, { target: { value: "fresh start" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(JSON.stringify(calls[1].body)).not.toContain("t-3c");
  });

  it("the affordance is guest-gated by default, two-tap, and opt-out-able", async () => {
    const { adapters, calls } = scriptedAdapters();
    // Guest mode + a message on screen → the affordance renders.
    const view = renderChat(adapters, { getGuestSecret: () => "0".repeat(64) });
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hi" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect(screen.getByText("Hello.")).toBeTruthy());
    const clear = screen.getByRole("button", { name: "Clear conversation" });
    // Tap 1 arms; tap 2 clears.
    fireEvent.click(clear);
    expect(screen.getByRole("button", { name: "Tap again to clear this device" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Tap again to clear this device" }));
    expect(screen.queryByText("Hello.")).toBeNull();
    expect(screen.queryByRole("button", { name: /Clear conversation|Tap again/ })).toBeNull();

    // Opt-out beats the guest default.
    view.rerender(
      <GuueyChat
        endpointUrl="https://pod.example/agent/invoke"
        adapters={adapters}
        getGuestSecret={() => "0".repeat(64)}
        clearAffordance={false}
      />,
    );
    expect(screen.queryByRole("button", { name: /Clear conversation/ })).toBeNull();
  });

  it("no guest secret (signed-in surface) → no affordance by default; clearAffordance={true} forces it on", async () => {
    const { adapters, calls } = scriptedAdapters();
    const view = renderChat(adapters);
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hi" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(screen.queryByRole("button", { name: /Clear conversation/ })).toBeNull();
    view.rerender(
      <GuueyChat
        endpointUrl="https://pod.example/agent/invoke"
        adapters={adapters}
        clearAffordance={true}
      />,
    );
    expect(screen.getByRole("button", { name: "Clear conversation" })).toBeTruthy();
  });
});

describe("clearConversation server fold-in — DELETE + rotation (guuey#526 ask 3)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fires DELETE /threads/:id with the PRE-rotation guest secret, then rotates — and the debug line says deleted", async () => {
    const deletes: Array<{ url: string; init: RequestInit | undefined }> = [];
    vi.stubGlobal(
      "fetch",
      (async (url: unknown, init?: RequestInit) => {
        deletes.push({ url: String(url), init });
        return new Response('{"deleted":true,"threadId":"t-3c"}', { status: 200 });
      }) as typeof fetch,
    );
    const { adapters, calls } = scriptedAdapters();
    let secret = "1".repeat(64);
    const rotations: string[] = [];
    const debugEvents: Array<{ type: string; outcome?: string }> = [];
    const { handle } = renderWithHandle(adapters, {
      apiBaseUrl: "https://api.example/v1",
      getGuestSecret: () => secret,
      onGuestSecretRotate: () => {
        rotations.push(secret);
        secret = "2".repeat(64); // the host mints fresh — synchronously, like the widget would
      },
      onDebugEvent: (e) => debugEvents.push(e as { type: string; outcome?: string }),
    });
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect(handle.threadId).toBe("t-3c"));

    act(() => handle.clearConversation());
    // The delete was dispatched against the platform door, method DELETE,
    // carrying the OLD identity — rotation already swapped the getter's
    // value, so a post-rotation read here would be "2…" (the 403 bug the
    // contract's capture-first rule exists to prevent).
    expect(deletes).toHaveLength(1);
    expect(deletes[0].url).toBe("https://api.example/v1/threads/t-3c");
    expect(deletes[0].init?.method).toBe("DELETE");
    expect((deletes[0].init?.headers as Record<string, string>)["x-guuey-guest"]).toBe("1".repeat(64));
    expect(rotations).toEqual(["1".repeat(64)]); // rotated exactly once, after dispatch
    expect(handle.threadId).toBeNull(); // local clear never waited on the wire
    await waitFor(() =>
      expect(debugEvents).toContainEqual({ type: "thread-delete", threadId: "t-3c", outcome: "deleted" }),
    );
  });

  it("no platform door (no apiBaseUrl) → no fetch, outcome 'skipped', local clear + rotation still run", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy as unknown as typeof fetch);
    const { adapters, calls } = scriptedAdapters();
    const rotations: number[] = [];
    const debugEvents: Array<{ type: string; outcome?: string }> = [];
    const { handle } = renderWithHandle(adapters, {
      getGuestSecret: () => "3".repeat(64),
      onGuestSecretRotate: () => rotations.push(1),
      onDebugEvent: (e) => debugEvents.push(e as { type: string; outcome?: string }),
    });
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hi" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect(handle.threadId).toBe("t-3c"));

    act(() => handle.clearConversation());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(handle.threadId).toBeNull();
    expect(rotations).toHaveLength(1);
    expect(debugEvents).toContainEqual({ type: "thread-delete", threadId: "t-3c", outcome: "skipped" });
  });

  it("a denied delete still clears the device (the unlinkability fallback) — nothing louder than the debug line", async () => {
    vi.stubGlobal(
      "fetch",
      (async () => new Response("{}", { status: 403 })) as typeof fetch,
    );
    const { adapters, calls } = scriptedAdapters();
    const debugEvents: Array<{ type: string; outcome?: string }> = [];
    const { handle } = renderWithHandle(adapters, {
      apiBaseUrl: "https://api.example/v1",
      getGuestSecret: () => "4".repeat(64),
      onDebugEvent: (e) => debugEvents.push(e as { type: string; outcome?: string }),
    });
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect(screen.getByText("Hello.")).toBeTruthy());

    act(() => handle.clearConversation());
    expect(screen.queryByText("Hello.")).toBeNull(); // cleared regardless
    expect(handle.threadId).toBeNull();
    await waitFor(() =>
      expect(debugEvents).toContainEqual({ type: "thread-delete", threadId: "t-3c", outcome: "denied" }),
    );
    // Nothing louder: no error row appeared for the failed erasure.
    expect(screen.queryByText(/went wrong|couldn't|failed/i)).toBeNull();
  });
});

describe("suggestion chips — empty-state, one-tap-sends (guuey#533)", () => {
  it("renders on the empty transcript, a tap SENDS the chip text verbatim through the gate, and the row retires", async () => {
    const { adapters, calls } = scriptedAdapters();
    renderChat(adapters, { suggestions: ["What does this cost?", "Track my order"] });
    const row = screen.getByRole("navigation", { name: "Suggestions" });
    expect(row).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "What does this cost?" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(JSON.stringify(calls[0].body)).toContain("What does this cost?");
    // Retired: a message now exists (the optimistic push counts).
    expect(screen.queryByRole("navigation", { name: "Suggestions" })).toBeNull();
    // The turn completes; the row stays retired (history is non-empty).
    await waitFor(() => expect(screen.getByText("Hello.")).toBeTruthy());
    expect(screen.queryByRole("navigation", { name: "Suggestions" })).toBeNull();
  });

  it("a chip tap never eats the typed draft, and a busy surface ignores the tap (the #210 gate verbatim)", async () => {
    const { adapters, calls, release } = scriptedAdapters({ holdOpen: true });
    renderChat(adapters, { suggestions: ["Ask me"] });
    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "half-typed" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask me" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(input.value).toBe("half-typed"); // draft untouched
    release();
    await waitFor(() => expect(screen.getByText("Hello.")).toBeTruthy());
  });

  it("mirrors the emit caps render-side: 4 shown, >80-char and blank chips dropped; suggestions={false} opts out", () => {
    const { adapters } = scriptedAdapters();
    const view = renderChat(adapters, {
      suggestions: ["a", "b", "c", "d", "e", "  ", "x".repeat(81)],
    });
    const row = screen.getByRole("navigation", { name: "Suggestions" });
    expect(row.querySelectorAll("button")).toHaveLength(4);
    expect(screen.queryByRole("button", { name: "e" })).toBeNull();
    view.rerender(
      <GuueyChat
        endpointUrl="https://pod.example/agent/invoke"
        adapters={adapters}
        suggestions={false}
      />,
    );
    expect(screen.queryByRole("navigation", { name: "Suggestions" })).toBeNull();
  });

  it("no content → no row (the kit never invents chips); chips REAPPEAR after clearConversation empties the transcript", async () => {
    const { adapters, calls } = scriptedAdapters();
    renderChat(adapters);
    expect(screen.queryByRole("navigation", { name: "Suggestions" })).toBeNull();

    cleanup();
    const second = scriptedAdapters();
    const { handle } = renderWithHandle(second.adapters, { suggestions: ["Start over?"] });
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(second.calls).toHaveLength(1));
    await waitFor(() => expect(screen.getByText("Hello.")).toBeTruthy());
    expect(screen.queryByRole("navigation", { name: "Suggestions" })).toBeNull();
    act(() => handle.clearConversation());
    // The transcript is empty again — the cold-start affordance returns.
    expect(screen.getByRole("navigation", { name: "Suggestions" })).toBeTruthy();
    expect(calls).toHaveLength(0); // and nothing ever sent on the first render's adapters
  });
});

// ── guuey#605: require sign-in before use ────────────────────────────────────
//
// The pod REFUSES the turn on an `authMode:'upfront'` OAuth server with no
// live connection: no model call, no agent answer — the consent card is the
// stream's only turn, stamped `metadata.authMode:"upfront"`. These pin the
// composer's answer to that: it holds, says why, and releases on a dismissal
// so nobody dead-ends on a card they said no to.
describe("<GuueyChat> connect-first gate (guuey#605)", () => {
  const AUTHORIZE = "https://mcp.dev.sandbox.guuey.com/oauth/start?state=" + "a".repeat(64);

  /** The exact frames the held (card-only) stream carries. */
  function heldFrames(authMode: "upfront" | null): string[] {
    const ask = {
      askId: "mcp-oauth:app_1:linear:t-3c",
      kind: "auth",
      message: "Trip Planner wants to use your Linear account",
      authConfig: { scheme: "oauth2", authorizationUrl: AUTHORIZE },
      grantModes: [{ id: "always", label: "Always allow" }],
      metadata: {
        appId: "app_1",
        serverName: "linear",
        displayName: "Linear",
        ...(authMode !== null ? { authMode } : {}),
      },
    };
    return [
      SESSION_FRAME,
      `event: message\ndata: ${JSON.stringify({ type: "turn.start", seq: 0, turnId: `${ask.askId}#turn`, threadId: "t-3c" })}\n\n`,
      `event: message\ndata: ${JSON.stringify({ type: "hitl.ask", seq: 1, turnId: `${ask.askId}#turn`, continuation: "turn", ...ask })}\n\n`,
      `event: message\ndata: ${JSON.stringify({ type: "turn.done", seq: 2, turnId: `${ask.askId}#turn`, finishReason: "paused", outcome: { type: "paused", asks: [ask] } })}\n\n`,
      DONE_FRAME,
    ];
  }

  function heldAdapters(authMode: "upfront" | null) {
    const calls: InvokeRequest[] = [];
    const store = new Map<string, string>();
    const adapters: AgentInvokeAdapters = {
      storage: {
        load: (key) => store.get(key) ?? null,
        save: (key, threadId) => {
          store.set(key, threadId);
        },
      },
      generateId: (() => {
        let n = 0;
        return () => `cmid-${n++}`;
      })(),
      transport: async function* (req) {
        calls.push(req);
        for (const frame of heldFrames(authMode)) yield frame;
      },
    };
    return { adapters, calls };
  }

  async function sendOnce(calls: InvokeRequest[]): Promise<HTMLElement> {
    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "hi" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(calls).toHaveLength(1));
    return input;
  }

  it("an upfront refusal holds the composer, says why, and names the server as the step", async () => {
    const { adapters, calls } = heldAdapters("upfront");
    renderChat(adapters);
    const input = await sendOnce(calls);

    await waitFor(() => expect(screen.getByText("Connect Linear to start")).toBeTruthy());
    await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(true));
    expect((input as HTMLTextAreaElement).placeholder).toBe("Connect the account above to start.");
    // The card is still the door — the authorize action is present.
    expect(screen.getByText("Always allow")).toBeTruthy();
    // Send is gated, and Enter cannot slip past the disabled attribute.
    fireEvent.change(input, { target: { value: "please answer" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(calls).toHaveLength(1);
  });

  it("an ON-DEMAND consent card leaves the composer exactly as it was (lazy is unchanged)", async () => {
    const { adapters, calls } = heldAdapters(null);
    renderChat(adapters);
    const input = await sendOnce(calls);

    await waitFor(() => expect(screen.getByText("Always allow")).toBeTruthy());
    expect(screen.queryByText("Connect Linear to start")).toBeNull();
    expect((input as HTMLTextAreaElement).disabled).toBe(false);
    expect((input as HTMLTextAreaElement).placeholder).toBe("Message the agent…");
    fireEvent.change(input, { target: { value: "carry on" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(calls).toHaveLength(2));
  });

  it("dismissing the card RELEASES the composer — the pod re-cards next turn, so a 'no' never bricks the chat", async () => {
    const { adapters, calls } = heldAdapters("upfront");
    renderChat(adapters);
    const input = await sendOnce(calls);
    await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(true));

    fireEvent.click(screen.getByText("Not now"));
    await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
    expect(screen.queryByText("Connect Linear to start")).toBeNull();
    fireEvent.change(input, { target: { value: "try anyway" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(calls).toHaveLength(2));
  });

  it("the strings are overridable like every other surface string", async () => {
    const { adapters, calls } = heldAdapters("upfront");
    renderChat(adapters, {
      strings: {
        authRequiredHeading: (labels: string) => `Sign in to ${labels} first`,
        composerAuthRequired: "Sign in above.",
      },
    });
    await sendOnce(calls);
    await waitFor(() => expect(screen.getByText("Sign in to Linear first")).toBeTruthy());
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).placeholder).toBe("Sign in above.");
  });
});

// ─── Theme scope: the kit's chrome is themed too (guuey#1126, audit G24) ──
describe("theme scope — composer, chips, clear-row, link-ask resolve the theme (guuey#1126)", () => {
  /** The nearest ancestor carrying the kit's internal accent stamp. */
  const stampedAncestorOf = (el: Element | null): Element | null =>
    el?.closest('[style*="--_guuey-chat-accent"]') ?? null;

  it("stamps the resolved theme on the OUTER surface, so chips + composer (siblings of the transcript root) resolve it", () => {
    const { adapters } = scriptedAdapters();
    const { container } = renderChat(adapters, {
      theme: GUUEY_CHAT_THEME,
      mode: "dark",
      suggestions: ["Track my order"],
    });
    const surface = container.querySelector<HTMLElement>(".guuey-chat-surface");
    expect(surface).not.toBeNull();
    // The surface itself carries the stamp (internal names — the
    // documented `--guuey-chat-*` channel stays the host's, guuey#521).
    expect(surface?.style.getPropertyValue("--_guuey-chat-accent")).toBe("#b8ff3a");
    expect(surface?.style.getPropertyValue("--_guuey-chat-canvas")).toBe("#0e1014");
    const declared = (surface?.getAttribute("style") ?? "").split(";").map((d) => d.split(":")[0]?.trim() ?? "");
    expect(declared.filter((name) => name.startsWith("--guuey-chat-"))).toEqual([]);

    // Every piece of chrome that sits OUTSIDE the transcript root reads
    // `var(--guuey-chat-X, var(--_guuey-chat-X))` — it resolves only when
    // a stamped element is an ANCESTOR. Before #1126 the stamp lived on
    // the `.guuey-chat` root, a SIBLING of these, so they never themed.
    const chips = container.querySelector(".guuey-chat-chips-row");
    const composer = container.querySelector(".guuey-chat-composer");
    expect(chips).not.toBeNull();
    expect(composer).not.toBeNull();
    expect(stampedAncestorOf(chips)).toBe(surface);
    expect(stampedAncestorOf(composer)).toBe(surface);
    // The transcript root keeps its own stamp for standalone <Transcript>
    // consumers — same values, so nesting never disagrees.
    const root = container.querySelector<HTMLElement>(".guuey-chat");
    expect(root?.style.getPropertyValue("--_guuey-chat-accent")).toBe("#b8ff3a");
  });

  it("the caller's `style` still lands on the surface, merged over the stamp", () => {
    const { adapters } = scriptedAdapters();
    const { container } = renderChat(adapters, {
      theme: GUUEY_CHAT_THEME,
      style: { maxHeight: "400px" },
    });
    const surface = container.querySelector<HTMLElement>(".guuey-chat-surface");
    expect(surface?.style.maxHeight).toBe("400px");
    expect(surface?.style.getPropertyValue("--_guuey-chat-accent")).toBe("#b8ff3a");
  });

  it("the default theme + light mode stamp the surface too (zero-config embeds theme their chrome)", () => {
    const { adapters } = scriptedAdapters();
    const { container } = renderChat(adapters);
    const surface = container.querySelector<HTMLElement>(".guuey-chat-surface");
    // DEFAULT_CHAT_THEME light ink — the monochrome accent (guuey#521).
    expect(surface?.style.getPropertyValue("--_guuey-chat-accent")).toBe("#111318");
    expect(surface?.style.getPropertyValue("--_guuey-chat-gap")).toBe("10px");
  });
});

// ─── The header slot (guuey#1150) — one head row, the host's design ───────
describe("header slot — the kit's one head row (guuey#1150)", () => {
  /** `a` sits before `b` in document order (both must exist). */
  const precedes = (a: Element | null | undefined, b: Element | null | undefined): boolean => {
    if (!a || !b) throw new Error("precedes: both elements must exist");
    return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  };

  it("renders the header INSIDE the surface as its FIRST child, carrying the title", () => {
    const { adapters } = scriptedAdapters();
    const { container } = renderChat(adapters, {
      header: { title: <span data-testid="brand">Guuey Rep.</span> },
    });
    const surface = container.querySelector<HTMLElement>(".guuey-chat-surface");
    const header = container.querySelector<HTMLElement>(".guuey-chat-header");
    expect(header).not.toBeNull();
    // Inside the surface — so the #1126 theme stamp is an ancestor and the
    // header's `var(--guuey-chat-X, var(--_guuey-chat-X))` reads resolve.
    expect(surface?.firstElementChild).toBe(header);
    expect(header?.tagName).toBe("HEADER");
    const title = header?.querySelector(".guuey-chat-header-title");
    expect(title).not.toBeNull();
    expect(title?.querySelector('[data-testid="brand"]')?.textContent).toBe("Guuey Rep.");
    // The transcript root follows the header, never precedes it.
    expect(header?.nextElementSibling?.classList.contains("guuey-chat")).toBe(true);
  });

  it("onClose renders the close control with the kit's accessible name, and fires it", () => {
    const { adapters } = scriptedAdapters();
    const onClose = vi.fn();
    const { container } = renderChat(adapters, {
      header: { title: "Agent", onClose },
    });
    const close = screen.getByRole("button", { name: "Close" });
    expect(close.classList.contains("guuey-chat-header-close")).toBe(true);
    expect(close.closest(".guuey-chat-header")).toBe(container.querySelector(".guuey-chat-header"));
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("the close control's name comes from the strings seam (overridable like every other string)", () => {
    const { adapters } = scriptedAdapters();
    renderChat(adapters, {
      header: { title: "Agent", onClose: () => {} },
      strings: { headerClose: "Schließen" },
    });
    expect(screen.getByRole("button", { name: "Schließen" })).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("without onClose there is no close control", () => {
    const { adapters } = scriptedAdapters();
    const { container } = renderChat(adapters, { header: { title: "Agent" } });
    expect(container.querySelector(".guuey-chat-header")).not.toBeNull();
    expect(container.querySelector(".guuey-chat-header-close")).toBeNull();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("caller `actions` render in the actions slot, right of the title, before the close control", () => {
    const { adapters } = scriptedAdapters();
    const onStop = vi.fn();
    const { container } = renderChat(adapters, {
      header: {
        title: "Agent",
        actions: (
          <button type="button" data-testid="host-stop" onClick={onStop}>
            Stop
          </button>
        ),
        onClose: () => {},
      },
    });
    const header = container.querySelector<HTMLElement>(".guuey-chat-header");
    const title = header?.querySelector(".guuey-chat-header-title");
    const actions = header?.querySelector(".guuey-chat-header-actions");
    expect(actions).not.toBeNull();
    const hostStop = screen.getByTestId("host-stop");
    expect(hostStop.closest(".guuey-chat-header-actions")).toBe(actions);
    // Order: title → actions; inside actions the host's controls precede
    // the kit's close (close is the rightmost, as on every head row today).
    expect(precedes(title, actions)).toBe(true);
    const close = actions?.querySelector(".guuey-chat-header-close");
    expect(close).not.toBeNull();
    expect(precedes(hostStop, close)).toBe(true);
    fireEvent.click(hostStop);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("no `header` ⇒ nothing is added: no .guuey-chat-header, and the surface's children are exactly today's", () => {
    const { adapters } = scriptedAdapters();
    const { container } = renderChat(adapters);
    expect(container.querySelector(".guuey-chat-header")).toBeNull();
    expect(container.querySelector("header")).toBeNull();
    const surface = container.querySelector<HTMLElement>(".guuey-chat-surface");
    // The pin: the slot contributes NO node when absent — no wrapper, no
    // empty header, no placeholder. The default idle surface is the
    // transcript root followed by the composer form, nothing else.
    expect(
      [...(surface?.children ?? [])].map((el) => `${el.tagName}.${el.className}`),
    ).toEqual(["DIV.guuey-chat", "FORM.guuey-chat-composer"]);
    expect(surface?.innerHTML).not.toContain("guuey-chat-header");
  });
});

describe("agentMode (guuey#566 carriage, added for guuey#1152)", () => {
  it("rides every turn's invoke body as `mode`; absent → the body carries none", async () => {
    const pinned = scriptedAdapters();
    render(
      <GuueyChat endpointUrl="https://pod.example/agent/invoke" adapters={pinned.adapters} agentMode="guest" />,
    );
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "hi" } });
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    await waitFor(() => expect(pinned.calls).toHaveLength(1));
    // Request shape 2: the mode rides the AgInput's guuey metadata.
    expect(pinned.calls[0].body).toMatchObject({ metadata: { "guuey/mode": "guest" } });
    cleanup();

    const unpinned = scriptedAdapters();
    render(<GuueyChat endpointUrl="https://pod.example/agent/invoke" adapters={unpinned.adapters} />);
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "hi" } });
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    await waitFor(() => expect(unpinned.calls).toHaveLength(1));
    expect(unpinned.calls[0].body).not.toHaveProperty(["metadata", "guuey/mode"]);
  });
});

/**
 * guuey#1195 — a themed mount injects its declared faces into THIS document
 * (jsdom has no constructed sheets, so the marked <style> path is what shows).
 */
describe("the face transport on a mount (guuey#1195)", () => {
  it("a theme with faces → one <style data-guuey-faces> in <head> carrying the family; a theme without → none added", () => {
    for (const el of Array.from(document.head.querySelectorAll("style[data-guuey-faces]"))) el.remove();
    const { adapters } = scriptedAdapters();
    render(
      <GuueyChat
        endpointUrl="https://pod.example/invoke"
        adapters={adapters}
        theme={{ ...GUUEY_CHAT_THEME, typography: { ...GUUEY_CHAT_THEME.typography, faces: [{ family: "Archivo", src: "https://fonts.gstatic.com/s/archivo/v1/a.woff2", weight: "400" }] } }}
      />,
    );
    const styles = document.head.querySelectorAll("style[data-guuey-faces]");
    expect(styles).toHaveLength(1);
    expect(styles[0]!.textContent).toContain('font-family:"Archivo"');
    expect(styles[0]!.textContent).toContain('src:url("https://fonts.gstatic.com/s/archivo/v1/a.woff2")');
    cleanup();
    render(<GuueyChat endpointUrl="https://pod.example/invoke" adapters={adapters} theme={GUUEY_CHAT_THEME} />);
    expect(document.head.querySelectorAll("style[data-guuey-faces]")).toHaveLength(1);
  });
});

// guuey#1706 — the default ui/message sink REPORTS delivery, and the view host answers the view from it
// (`{}` once the doorbell BECAME a turn, `{ isError: true }` when it could not).
describe("kit default ui/message sink — delivery outcomes (guuey#1706)", () => {
  async function readySink(options: { holdOpen?: boolean } = {}) {
    const { adapters, calls } = scriptedAdapters(options);
    let handle: GuueyChatHandle | null = null;
    renderChat(adapters, {
      apiBaseUrl: "https://api.example/v1",
      onReady: (h) => {
        handle = h;
      },
    });
    await waitFor(() => expect(handle).not.toBeNull());
    const sink = handle!.viewSlotProps().onUserMessage;
    if (sink === undefined) throw new Error("message sink expected");
    return { sink, calls, handle: handle! };
  }
  const doorbell = { role: "user", content: [{ type: "text", text: "Your REQUIRED FIRST TOOL CALL is ggui_consume…" }] };

  it("idle: delivered — the send started the turn", async () => {
    const { sink, calls } = await readySink();
    expect(await sink(doorbell)).toEqual({ delivered: true });
    await waitFor(() => expect(calls).toHaveLength(1));
  });

  it("no text content: NOT delivered (nothing could start a turn)", async () => {
    const { sink } = await readySink();
    expect(await sink({ role: "user", content: [] })).toMatchObject({ delivered: false });
  });

  it("busy: NOT resolved while the turn is live — delivered only when the idle transition sends it", async () => {
    const { sink, calls, handle } = await readySink({ holdOpen: true });
    act(() => {
      expect(handle.send("first")).toBe(true);
    });
    await screen.findByRole("button", { name: "Stop" });
    let outcome: unknown = "pending";
    void Promise.resolve(sink(doorbell)).then((d) => (outcome = d));
    await new Promise((r) => setTimeout(r, 30));
    expect(outcome).toBe("pending");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    await waitFor(() => expect(outcome).toEqual({ delivered: true }));
  });
});

describe("<GuueyChat> handle: a turn without words (guuey#2549)", () => {
  it("send('', { inputKind }) sends the turn without words; the offer reads null, then the latest frame's", async () => {
    const { adapters, calls } = scriptedAdapters();
    const { handle } = renderWithHandle(adapters);
    expect(handle.acceptedInputKinds).toBeNull();
    let ok = false;
    act(() => {
      ok = handle.send("  ", { inputKind: "context-only" });
    });
    expect(ok).toBe(true);
    await waitFor(() => expect(calls).toHaveLength(1));
    // Request shape 2: no text block, the kind in the guuey metadata.
    expect(calls[0]?.body).toMatchObject({ metadata: { "guuey/inputKind": "context-only" }, messages: [{ content: [] }] });
    await waitFor(() => expect(screen.getByText("Hello.")).toBeTruthy());
    // The scripted frame offers no kinds.
    await waitFor(() => expect(handle.acceptedInputKinds).toEqual([]));
    // The turn draws its own line, never an empty bubble.
    expect(screen.getByText("Sent from the page")).toBeTruthy();
  });

  it("beside words the kind is ignored, and a blank send without one is still refused", async () => {
    const { adapters, calls } = scriptedAdapters();
    const { handle } = renderWithHandle(adapters);
    act(() => {
      expect(handle.send("  ")).toBe(false);
    });
    expect(calls).toHaveLength(0);
    act(() => {
      expect(handle.send("what is this?", { inputKind: "context-only" })).toBe(true);
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).not.toHaveProperty(["metadata", "guuey/inputKind"]);
  });
});
