/**
 * guuey#4396: CONVERSATION_UNAVAILABLE. The Router answers a 409 when a
 * conversation cannot take a message for now (its saved place is being moved,
 * or the move stopped). Nothing is broken: the kit's own line in place of the
 * transient family's "something went wrong", the family's in-place Retry, and
 * the RETRY tone. The Router's message is these same bytes (its pod-side sync
 * row pins them), so the widget's verbatim-all posture reads the same sentence.
 */
import { describe, expect, it } from "vitest";
import { planTranscript } from "./plan.js";
import { calmPolicy } from "./policy.js";
import { defaultChatStrings } from "./strings.js";
import type { ErrorItem, TranscriptInputs } from "./types.js";

const LINE = "This conversation can't continue right now. Please try again later.";
const CODE = "CONVERSATION_UNAVAILABLE";
const widgetPolicy = () => calmPolicy({ error: { verbatim: false, copyByCode: {}, verbatimCodes: "all" } });

function inputsWithError(message: string, code: string | null): TranscriptInputs {
  return {
    result: null,
    assistantText: "",
    status: "ready",
    statusElapsedMs: 0,
    activeTool: null,
    error: { message, code },
    prompts: [],
    messages: [],
  };
}

function errorItem(inputs: TranscriptInputs, policy = calmPolicy()): ErrorItem {
  const item = planTranscript(inputs, policy).items.find((i) => i.kind === "error");
  if (item === undefined || item.kind !== "error") throw new Error("no error item planned");
  return item;
}

describe("guuey#4396: a conversation that cannot take a message for now", () => {
  it("the kit's line, exactly (the Router copies these bytes)", () => {
    expect(defaultChatStrings.errorConversationUnavailable).toBe(LINE);
  });

  it("plans the kit's line in the transient family, on the retry tone, never the fault copy", () => {
    const item = errorItem(inputsWithError("anything the Router said", CODE));
    expect(item.copy).toBe(LINE);
    expect(item.copy).not.toBe(defaultChatStrings.errorTransient);
    expect(item.family).toBe("transient");
    expect(item.tone).toBe("retry");
  });

  it("the widget's verbatim-all posture shows the Router's own sentence, on the retry tone", () => {
    const item = errorItem(inputsWithError(LINE, CODE), widgetPolicy());
    expect(item.copy).toBe(LINE);
    expect(item.tone).toBe("retry");
  });

  it("a builder's string override wins over the default line", () => {
    const policy = calmPolicy({ strings: { ...defaultChatStrings, errorConversationUnavailable: "Gerade nicht möglich." } });
    expect(errorItem(inputsWithError(LINE, CODE), policy).copy).toBe("Gerade nicht möglich.");
  });
});
