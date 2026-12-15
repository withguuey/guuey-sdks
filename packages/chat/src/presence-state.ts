import type { AgentInvokeStatus } from "@guuey/agent-client";
import { isWaitingOnUser } from "./listen.js";
import type { HitlPromptInput } from "./types.js";

/**
 * What the agent is doing right now, in five states. One rule for every
 * surface that shows it, so a conversation never reads as thinking in one
 * place and waiting in another.
 */
export type PresenceState = "done" | "working" | "thinking" | "waiting" | "idle";

export interface PresenceStateInput {
  /** The invoke hook's status. */
  status: AgentInvokeStatus;
  /** The tool in flight, by wire name, or null. */
  activeTool: string | null;
  /**
   * The asks of the LATEST turn when it ended paused (`turn.done`
   * outcome `paused`), live or from the history fold; empty when the latest
   * turn did not pause. Only the latest turn counts: an older unanswered
   * ask never holds the state in Waiting.
   */
  latestTurnAsks: ReadonlyArray<Pick<HitlPromptInput, "state">>;
  threadClosed: boolean;
  /** True while the agent's pod is starting (agent-client's `isWakingRefusal`). */
  waking: boolean;
  /**
   * True while a person reviews or replies in the conversation. The caller
   * derives it from its hand-off rows; a person acting is not an agent
   * state, so the agent's state is idle.
   */
  personActing: boolean;
}

export interface PresenceStateResult {
  state: PresenceState;
  /** Thinking because the agent is waking (its pod is starting), not because a turn is running. */
  waking: boolean;
}

/**
 * First match wins: done, working, thinking, waiting, idle.
 *
 * - done: the answer's first words arrived.
 * - working: a tool is in flight, unless it is a listen.
 * - thinking: connecting or thinking, or the agent is waking.
 * - waiting: a listen is in flight, or the stream is ready, the thread is
 *   open, and the latest turn paused on an ask still pending.
 * - idle: anything else, and always while a person acts.
 *
 * An error is never a state here: it is the chat's own error item.
 */
export function presenceStateOf(input: PresenceStateInput): PresenceStateResult {
  const { status, activeTool } = input;
  if (input.personActing) return { state: "idle", waking: false };
  if (status === "responding") return { state: "done", waking: false };
  if (isWaitingOnUser(status, activeTool)) return { state: "waiting", waking: false };
  if (status === "using-tool") return { state: "working", waking: false };
  if (input.waking) return { state: "thinking", waking: true };
  if (status === "connecting" || status === "thinking") return { state: "thinking", waking: false };
  if (!input.threadClosed && input.latestTurnAsks.some((ask) => ask.state === "pending")) {
    return { state: "waiting", waking: false };
  }
  return { state: "idle", waking: false };
}
