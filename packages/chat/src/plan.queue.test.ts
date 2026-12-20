/**
 * The per-thread queue in the plan: a message waiting for its turn draws as `waiting` and carries its id (its Edit and
 * Remove name it); a full queue and a waiting message that did not run each have their own line, on the retry tone,
 * with the in-place Retry. The SDK's NOT_RUN sentence and the kit's default are the same words, so a host that shows
 * source messages shows them too.
 */
import { describe, expect, it } from "vitest";
import { CLIENT_ERROR_CODES, NOT_RUN_MESSAGE } from "@guuey/agent-client";
import { planTranscript } from "./plan.js";
import { calmPolicy } from "./policy.js";
import { defaultChatStrings } from "./strings.js";
import type { DisplayItem, TranscriptInputs, UserMessageItem } from "./types.js";

function inputs(over: Partial<TranscriptInputs>): TranscriptInputs {
  return {
    result: null,
    assistantText: "",
    status: "ready",
    statusElapsedMs: 0,
    activeTool: null,
    error: null,
    prompts: [],
    messages: [],
    ...over,
  };
}

function users(items: readonly DisplayItem[]): UserMessageItem[] {
  return items.filter((i): i is UserMessageItem => i.kind === "user");
}

describe("the per-thread queue in the plan", () => {
  it("a waiting message draws as waiting, with its id and no Retry", () => {
    const { items } = planTranscript(
      inputs({
        status: "responding",
        messages: [
          { role: "user", text: "first", clientMessageId: "c1" },
          { role: "assistant", text: "One" },
          { role: "user", text: "second", clientMessageId: "c2" },
        ],
        sendStates: { c2: "waiting" },
      }),
      calmPolicy(),
    );
    const [first, second] = users(items);
    expect(first).toMatchObject({ state: "sent" });
    expect(first?.clientMessageId).toBeUndefined();
    expect(second).toMatchObject({ state: "waiting", clientMessageId: "c2", retry: false });
  });

  it("a full queue: the failed bubble carries the kit's line, keeps Retry and wears the retry tone", () => {
    const { items } = planTranscript(
      inputs({
        error: { message: "Not sent.", code: CLIENT_ERROR_CODES.QUEUE_FULL },
        messages: [{ role: "user", text: "third", clientMessageId: "c3" }],
        sendStates: { c3: "failed" },
      }),
      calmPolicy(),
    );
    expect(items.filter((i) => i.kind === "error")).toHaveLength(0);
    expect(users(items)[0]).toMatchObject({
      state: "failed",
      retry: true,
      failureLine: defaultChatStrings.errorQueueFull,
      failureTone: "retry",
    });
  });

  it("a waiting message that did not run: the same, with the NOT_RUN line, which is the SDK's own sentence", () => {
    expect(defaultChatStrings.errorNotRun).toBe(NOT_RUN_MESSAGE);
    const { items } = planTranscript(
      inputs({
        error: { message: NOT_RUN_MESSAGE, code: CLIENT_ERROR_CODES.NOT_RUN },
        messages: [{ role: "user", text: "fourth", clientMessageId: "c4" }],
        sendStates: { c4: "failed" },
      }),
      calmPolicy(),
    );
    expect(users(items)[0]).toMatchObject({
      state: "failed",
      retry: true,
      failureLine: defaultChatStrings.errorNotRun,
      failureTone: "retry",
    });
  });

  it("the words are marketing's, exactly", () => {
    expect(defaultChatStrings.errorQueueFull).toBe(
      "Not sent. Your earlier messages are still waiting for a reply. Try again once it arrives.",
    );
    expect(defaultChatStrings.errorNotRun).toBe("Not sent. Try again.");
    expect(defaultChatStrings.userWaiting).toBe("Waiting to send");
    expect([defaultChatStrings.userEditWaiting, defaultChatStrings.userRemoveWaiting]).toEqual(["Edit", "Remove"]);
    expect([defaultChatStrings.userEditWaitingLabel, defaultChatStrings.userRemoveWaitingLabel]).toEqual([
      "Edit waiting message",
      "Remove waiting message",
    ]);
  });
});
