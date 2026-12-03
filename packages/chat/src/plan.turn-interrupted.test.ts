/**
 * TURN_INTERRUPTED: the reply was cut off before it finished, for a reason on
 * the platform's side. Nothing the reader or the agent did was wrong: the
 * kit's own line in place of the transient family's "something went wrong",
 * the family's in-place Retry, the RETRY tone, and the text already written
 * stays above it. A retry is a new turn whose agent does not see which tools
 * the cut turn ran, so a cut turn that SHOWED a tool row gets a line that asks
 * the reader to check those tools first. Live and reloaded read the same.
 */
import { describe, expect, it } from "vitest";
import type { AgMessage, AgReduceResult } from "@silverprotocol/core";
import {
  threadHistoryRowsToCards,
  threadHistoryRowsToMessages,
  threadHistoryRowsToToolCalls,
  threadHistoryRowsToToolResults,
  type ThreadHistoryRow,
} from "@guuey/agent-client";
import { transcriptInputsFromHistory } from "./history-inputs.js";
import { planTranscript } from "./plan.js";
import { calmPolicy, type TranscriptPolicy } from "./policy.js";
import { defaultChatStrings } from "./strings.js";
import type { DisplayItem, ErrorItem, NoticeItem, TranscriptInputs } from "./types.js";

const CODE = "TURN_INTERRUPTED";
const LINE = "This reply was cut off before it finished. Please try again.";
const TOOLS_LINE =
  "This reply was cut off before it finished. Some tools above may already have run, so check them before you try again.";
/** The sender's own reader sentence (the Router's), which a verbatim-all host shows. */
const SOURCE = LINE;
const PARTIAL = "I sent the email and I am now";
const widgetPolicy = () => calmPolicy({ error: { verbatim: false, copyByCode: {}, verbatimCodes: "all" } });

const toolCall = (): AgMessage => ({
  id: "m1",
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: "t1", name: "send_email", input: {} }],
});
const toolResult = (): AgMessage => ({
  id: "m1_result",
  role: "tool",
  content: [{ type: "tool-result", toolCallId: "t1", content: [] }],
});
const partialText = (): AgMessage => ({ id: "m2", role: "assistant", content: [{ type: "text", text: PARTIAL }] });

function fold(messages: AgMessage[]): AgReduceResult {
  return { messages, artifacts: [], memory: [], turns: [] };
}

/** A live turn cut off after `messages` streamed, ending in the in-band code. */
function liveInputs(messages: AgMessage[], code: string | null = CODE): TranscriptInputs {
  return {
    result: fold(messages),
    assistantText: "",
    status: "ready",
    statusElapsedMs: 0,
    activeTool: null,
    error: { message: SOURCE, code },
    prompts: [],
    messages: [{ role: "user", text: "email the team the plan", precedingTurnCount: 0 }],
  };
}

function errorItem(inputs: TranscriptInputs, policy: TranscriptPolicy = calmPolicy()): ErrorItem {
  const item = planTranscript(inputs, policy).items.find((i) => i.kind === "error");
  if (item === undefined || item.kind !== "error") throw new Error("no error item planned");
  return item;
}

const texts = (items: readonly DisplayItem[]) =>
  items.flatMap((i) => (i.kind === "text" ? [i.text] : []));

/** A reloaded thread: the cut turn's rows, then the error row that stands in its place. */
function reloadedInputs(withTool: boolean): TranscriptInputs {
  const rows: ThreadHistoryRow[] = [
    { seq: 1, at: "2026-12-03T00:00:01.000Z", kind: "text", authorRole: "user", text: "email the team the plan", clientMessageId: "cm_1" },
    ...(withTool
      ? ([
          { seq: 2, at: "2026-12-03T00:00:02.000Z", kind: "text", authorRole: "agent", text: null, clientMessageId: "cm_1#agent#0", toolCalls: [{ toolCallId: "t1", name: "send_email", input: {} }] },
          { seq: 3, at: "2026-12-03T00:00:03.000Z", kind: "text", authorRole: "agent", text: null, clientMessageId: "cm_1#agent#1", toolResults: [{ toolCallId: "t1", toolName: "send_email", block: { type: "tool-result", toolCallId: "t1", content: [] } }] },
        ] satisfies ThreadHistoryRow[])
      : []),
    { seq: 4, at: "2026-12-03T00:00:04.000Z", kind: "text", authorRole: "agent", text: PARTIAL, clientMessageId: "cm_1#agent#2" },
    { seq: 5, at: "2026-12-03T00:00:05.000Z", kind: "text", authorRole: "agent", text: SOURCE, clientMessageId: "cm_1#agent#error", failure: { code: CODE } },
  ];
  return transcriptInputsFromHistory({
    messages: threadHistoryRowsToMessages(rows),
    cards: threadHistoryRowsToCards(rows),
    toolResults: threadHistoryRowsToToolResults(rows),
    toolCalls: threadHistoryRowsToToolCalls(rows),
  });
}

function failureNotice(inputs: TranscriptInputs, policy: TranscriptPolicy = calmPolicy()): NoticeItem {
  const item = planTranscript(inputs, policy).items.find((i) => i.kind === "notice" && i.failure !== undefined);
  if (item === undefined || item.kind !== "notice") throw new Error("no failure notice planned");
  return item;
}

describe("TURN_INTERRUPTED", () => {
  it("the kit's two lines, exactly (marketing's read of 2026-12-03)", () => {
    expect(defaultChatStrings.errorInterrupted).toBe(LINE);
    expect(defaultChatStrings.errorInterruptedAfterTools).toBe(TOOLS_LINE);
  });

  it("names nothing internal: no banned word in either line", () => {
    for (const line of [defaultChatStrings.errorInterrupted, defaultChatStrings.errorInterruptedAfterTools]) {
      expect(line).not.toMatch(/\b(pool|pods?|workers?|machines?|servers?|restart\w*|capacity|spot|reclaim\w*)\b/i);
    }
  });

  describe("live", () => {
    it("a cut turn with no tool row: the kit's line, transient family, retry tone, and the text written so far stays", () => {
      const inputs = liveInputs([partialText()]);
      const item = errorItem(inputs);
      expect(item).toMatchObject({ code: CODE, copy: LINE, family: "transient", tone: "retry" });
      expect(item.copy).not.toBe(defaultChatStrings.errorTransient);
      expect(item.copy).not.toBe(defaultChatStrings.errorNoReply);
      expect(texts(planTranscript(inputs, calmPolicy()).items)).toContain(PARTIAL);
    });

    it("a cut turn that showed a tool row: the check-the-tools line, same family and tone", () => {
      const inputs = liveInputs([toolCall(), toolResult(), partialText()]);
      const { items } = planTranscript(inputs, calmPolicy());
      expect(items.some((i) => i.kind === "tool" || i.kind === "tool-group")).toBe(true);
      expect(errorItem(inputs)).toMatchObject({ copy: TOOLS_LINE, family: "transient", tone: "retry" });
    });

    it("a host that hides tool rows: no row was shown, so the plain line (the check would point at nothing)", () => {
      const hidden = calmPolicy({ tool: { ...calmPolicy().tool, showToolRows: "none" } });
      expect(errorItem(liveInputs([toolCall(), toolResult(), partialText()]), hidden).copy).toBe(LINE);
    });

    it("only THIS turn's tools count: a tool row in an earlier turn does not change the line", () => {
      const inputs: TranscriptInputs = {
        ...liveInputs([toolCall(), toolResult(), { id: "m3", role: "assistant", content: [{ type: "text", text: "Sent." }] }, partialText()]),
        messages: [
          { role: "user", text: "email the team the plan", precedingTurnCount: 0 },
          { role: "user", text: "and summarise it", precedingTurnCount: 1 },
        ],
      };
      // The fold's second agent turn (the cut one) holds text only.
      const turns = planTranscript(inputs, calmPolicy()).items.map((i) => i.kind);
      expect(turns.lastIndexOf("user")).toBeGreaterThan(turns.findIndex((k) => k === "tool" || k === "tool-group"));
      expect(errorItem(inputs).copy).toBe(LINE);
    });

    it("the widget's verbatim-all posture shows the sender's sentence, but the check outranks it after a tool row", () => {
      expect(errorItem(liveInputs([partialText()]), widgetPolicy())).toMatchObject({ copy: SOURCE, tone: "retry" });
      expect(errorItem(liveInputs([toolCall(), toolResult(), partialText()]), widgetPolicy()).copy).toBe(TOOLS_LINE);
    });

    it("a host's exact per-code sentence wins over both lines", () => {
      const hosted = calmPolicy({ error: { verbatim: false, copyByCode: { [CODE]: "Unterbrochen." }, verbatimCodes: [] } });
      expect(errorItem(liveInputs([partialText()]), hosted).copy).toBe("Unterbrochen.");
      expect(errorItem(liveInputs([toolCall(), toolResult(), partialText()]), hosted).copy).toBe("Unterbrochen.");
    });

    it("N−1: an unknown code keeps the transient family's fault line with no tone, tools or not", () => {
      const unknown = errorItem(liveInputs([toolCall(), toolResult(), partialText()], "SOME_FUTURE_CODE"));
      expect(unknown.copy).toBe(defaultChatStrings.errorTransient);
      expect(unknown.family).toBe("transient");
      expect(unknown).not.toHaveProperty("tone");
    });
  });

  describe("reloaded", () => {
    it("the error row reloads in the live error's words, and the cut turn's text stays", () => {
      const inputs = reloadedInputs(false);
      expect(failureNotice(inputs)).toMatchObject({ text: LINE, failure: { code: CODE } });
      expect(texts(planTranscript(inputs, calmPolicy()).items)).toContain(PARTIAL);
    });

    it("a reloaded cut turn that showed a tool row reloads with the check-the-tools line", () => {
      expect(failureNotice(reloadedInputs(true)).text).toBe(TOOLS_LINE);
    });
  });
});
