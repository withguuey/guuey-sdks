import { describe, expect, it } from "vitest";
import type { AgentInvokeStatus } from "@guuey/agent-client";
import { presenceStateOf, type PresenceStateInput } from "./presence-state.js";

const base: PresenceStateInput = {
  status: "ready",
  activeTool: null,
  latestTurnAsks: [],
  threadClosed: false,
  waking: false,
  personActing: false,
};

function stateOf(over: Partial<PresenceStateInput>) {
  return presenceStateOf({ ...base, ...over });
}

describe("presenceStateOf: the five states, first match wins", () => {
  it("responding is done", () => {
    expect(stateOf({ status: "responding" })).toEqual({ state: "done", waking: false });
  });

  it("using a tool is working", () => {
    expect(stateOf({ status: "using-tool", activeTool: "mcp__docs__search" }).state).toBe("working");
  });

  it("a listen is not working: ggui_consume in flight is waiting", () => {
    expect(stateOf({ status: "using-tool", activeTool: "ggui_consume" }).state).toBe("waiting");
    expect(stateOf({ status: "using-tool", activeTool: "mcp__ggui__ggui_consume" }).state).toBe("waiting");
  });

  it.each<AgentInvokeStatus>(["connecting", "thinking"])("%s is thinking", (status) => {
    expect(stateOf({ status }).state).toBe("thinking");
  });

  it("ready with the latest turn paused on a pending ask is waiting", () => {
    expect(stateOf({ latestTurnAsks: [{ state: "resolved" }, { state: "pending" }] }).state).toBe("waiting");
  });

  it("ready with every ask of the latest turn settled is idle", () => {
    for (const state of ["resolved", "declined", "cancelled"] as const) {
      expect(stateOf({ latestTurnAsks: [{ state }] }).state).toBe("idle");
    }
  });

  it("a closed thread is never waiting", () => {
    expect(stateOf({ latestTurnAsks: [{ state: "pending" }], threadClosed: true }).state).toBe("idle");
  });

  it("a live turn outranks a pending ask (the customer typed instead: only the latest turn counts)", () => {
    expect(stateOf({ status: "thinking", latestTurnAsks: [{ state: "pending" }] }).state).toBe("thinking");
  });

  it("ready with nothing pending is idle", () => {
    expect(stateOf({})).toEqual({ state: "idle", waking: false });
  });
});

describe("presenceStateOf: waking", () => {
  it("waking is thinking, flagged as waking", () => {
    expect(stateOf({ waking: true })).toEqual({ state: "thinking", waking: true });
  });

  it("waking outranks a stale pending ask", () => {
    expect(stateOf({ waking: true, latestTurnAsks: [{ state: "pending" }] })).toEqual({ state: "thinking", waking: true });
  });

  it("waking while connecting stays flagged as waking", () => {
    expect(stateOf({ waking: true, status: "connecting" })).toEqual({ state: "thinking", waking: true });
  });

  it("once the stream is answering, waking is over", () => {
    expect(stateOf({ waking: true, status: "responding" })).toEqual({ state: "done", waking: false });
  });
});

describe("presenceStateOf: a person acting is not an agent state", () => {
  it.each<Partial<PresenceStateInput>>([
    {},
    { status: "thinking" },
    { status: "using-tool", activeTool: "x" },
    { status: "responding" },
    { latestTurnAsks: [{ state: "pending" }] },
    { waking: true },
  ])("personActing gives idle whatever else holds (%o)", (over) => {
    expect(stateOf({ ...over, personActing: true })).toEqual({ state: "idle", waking: false });
  });
});
