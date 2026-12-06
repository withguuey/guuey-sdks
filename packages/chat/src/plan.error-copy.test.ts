/**
 * R11 voice knobs (guuey#135 wave-3c, dogfood finding 3): per-code copy +
 * verbatim-source voice as pure policy, so the widget's #162 posture — two
 * capacity codes in its own words, every other message verbatim — is
 * configuration, not a component override.
 */
import { describe, expect, it } from "vitest";
import { planTranscript } from "./plan.js";
import { DEFAULT_VERBATIM_CODES, calmPolicy, debugPolicy } from "./policy.js";
import type { ErrorItem, TranscriptInputs } from "./types.js";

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

describe("R11 voice: copyByCode", () => {
  it("an exact per-code sentence wins over family copy", () => {
    const policy = calmPolicy({
      error: {
        verbatim: false,
        copyByCode: { POD_SATURATED: "High demand right now — please try again in a moment." },
        verbatimCodes: [],
      },
    });
    const item = errorItem(inputsWithError("503 saturated", "POD_SATURATED"), policy);
    expect(item.copy).toBe("High demand right now — please try again in a moment.");
    // The source message still rides the item for overrides (3b's addition).
    expect(item.message).toBe("503 saturated");
  });

  it("wins over a verbatim match too (precedence: copyByCode → verbatim → family)", () => {
    const policy = calmPolicy({
      error: { verbatim: false, copyByCode: { DRAINING: "Restarting." }, verbatimCodes: "all" },
    });
    expect(errorItem(inputsWithError("pod draining", "DRAINING"), policy).copy).toBe("Restarting.");
  });
});

describe("R11 voice: verbatimCodes", () => {
  it("a listed code renders its source message instead of family copy", () => {
    const policy = calmPolicy({
      error: { verbatim: false, copyByCode: {}, verbatimCodes: ["QUOTA_EXCEEDED"] },
    });
    const item = errorItem(
      inputsWithError("Monthly turn quota exhausted; resets Sep 1.", "QUOTA_EXCEEDED"),
      policy,
    );
    expect(item.copy).toBe("Monthly turn quota exhausted; resets Sep 1.");
    expect(item.family).toBe("quota");
  });

  it('"all" covers code-less client errors (the widget identity-copy case)', () => {
    const policy = calmPolicy({
      error: { verbatim: false, copyByCode: {}, verbatimCodes: "all" },
    });
    const item = errorItem(inputsWithError("The sign-in service didn't respond.", null), policy);
    expect(item.copy).toBe("The sign-in service didn't respond.");
  });

  it("a listed-form match never fires for code-less errors", () => {
    const policy = calmPolicy({
      error: { verbatim: false, copyByCode: {}, verbatimCodes: ["TIMEOUT"] },
    });
    const item = errorItem(inputsWithError("client-side failure", null), policy);
    expect(item.copy).toBe(policy.strings.errorTransient);
  });

  it("an EMPTY source message falls back to family copy, never a blank notice", () => {
    const policy = calmPolicy({
      error: { verbatim: false, copyByCode: {}, verbatimCodes: "all" },
    });
    const item = errorItem(inputsWithError("", "TIMEOUT"), policy);
    expect(item.copy).toBe(policy.strings.errorTransient);
  });
});

describe("R11 voice: defaults + debug formatting stay independent", () => {
  it("calm defaults keep family copy exactly as before", () => {
    const item = errorItem(inputsWithError("boom", "TIMEOUT"));
    expect(item.copy).toBe(calmPolicy().strings.errorTransient);
    expect(item.verbatim).toBeNull();
  });

  it("DRAINING reads the plain briefly-unavailable line by default, never the pod's envelope (guuey#2604)", () => {
    const drainingCopy = "this pod is shutting down; retry shortly, traffic is re-routing to a healthy pod";
    const draining = errorItem(inputsWithError(drainingCopy, "DRAINING"));
    expect(draining.copy).toBe("This agent is briefly unavailable. Please try again in a moment.");
    expect(draining.copy).toBe(calmPolicy().strings.errorDraining);
    expect(draining.family).toBe("transient");
    expect(draining.verbatim).toBeNull(); // the DEBUG line stays off: voice, not formatting
    expect(DEFAULT_VERBATIM_CODES).toEqual([]);
    // A host that wants the pod's own sentence back lists the code.
    const verbatim = calmPolicy({ error: { verbatimCodes: ["DRAINING"] } });
    expect(errorItem(inputsWithError(drainingCopy, "DRAINING"), verbatim).copy).toBe(drainingCopy);
  });

  it("POD_SATURATED reads the plain busy line by default, never the pod's envelope with its turn cap (guuey#2604)", () => {
    const saturatedCopy = "this conversation's agent is at capacity (7 concurrent turns); retry in 15s";
    const saturated = errorItem(inputsWithError(saturatedCopy, "POD_SATURATED"));
    // Byte-equal to the widget's and the landing's sentence.
    expect(saturated.copy).toBe("High demand right now. Please try again in a moment.");
    expect(saturated.copy).toBe(calmPolicy().strings.errorPodSaturated);
    // Transient family: the Retry stays.
    expect(saturated.family).toBe("transient");
    // An empty envelope reads the same line, never a blank notice.
    expect(errorItem(inputsWithError("", "POD_SATURATED")).copy).toBe(calmPolicy().strings.errorPodSaturated);
  });

  it("POD_SATURATED overrides still win: copyByCode, strings, and a verbatim opt-in", () => {
    const saturatedCopy = "this conversation's agent is at capacity (7 concurrent turns); retry in 15s";
    const hosted = calmPolicy({ error: { copyByCode: { POD_SATURATED: "Busy, one moment." } } });
    expect(errorItem(inputsWithError(saturatedCopy, "POD_SATURATED"), hosted).copy).toBe("Busy, one moment.");
    const worded = calmPolicy({ strings: { ...calmPolicy().strings, errorPodSaturated: "Lots of people here." } });
    expect(errorItem(inputsWithError(saturatedCopy, "POD_SATURATED"), worded).copy).toBe("Lots of people here.");
    // A host that wants the pod's own sentence back lists the code.
    const verbatim = calmPolicy({ error: { verbatimCodes: [...DEFAULT_VERBATIM_CODES, "POD_SATURATED"] } });
    expect(errorItem(inputsWithError(saturatedCopy, "POD_SATURATED"), verbatim).copy).toBe(saturatedCopy);
  });

  it("debug's verbatim raw line coexists with a verbatim VOICE", () => {
    const policy = debugPolicy({
      error: { verbatim: true, copyByCode: {}, verbatimCodes: "all" },
    });
    const item = errorItem(inputsWithError("readable body", "PLATFORM_ERROR"), policy);
    expect(item.copy).toBe("readable body");
    expect(item.verbatim).toBe("PLATFORM_ERROR: readable body");
  });
});

describe("R11 built-in code voices (guuey#417)", () => {
  it("THREAD_HISTORY_UNAVAILABLE renders the guard's honest notice, never the failure banner", () => {
    const item = errorItem(
      inputsWithError(
        "Couldn't restore your previous conversation — started a new one.",
        "THREAD_HISTORY_UNAVAILABLE",
      ),
    );
    expect(item.copy).toBe(calmPolicy().strings.errorHistoryUnavailable);
    expect(item.copy).not.toBe(calmPolicy().strings.errorTransient);
  });

  it("CONTENT_BLOCKED renders the kit's own neutral sentence on a default-policy host, never the transient 'our side' banner", () => {
    const item = errorItem(inputsWithError("whatever the pod said", "CONTENT_BLOCKED"));
    expect(item.copy).toBe(calmPolicy().strings.errorContentBlocked);
    expect(item.copy).not.toBe(calmPolicy().strings.errorTransient);
    expect(item.copy).not.toMatch(/our side|safety|gemini/i);
  });

  it("CONTENT_BLOCKED is not the transient family, so no renderer offers a Retry that would re-send the refused message", () => {
    const item = errorItem(inputsWithError("whatever the pod said", "CONTENT_BLOCKED"));
    expect(item.family).toBe("invalid");
    // The built-in sentence still wins over the invalid family's copy.
    expect(item.copy).toBe(calmPolicy().strings.errorContentBlocked);
    expect(item.copy).not.toBe(calmPolicy().strings.errorInvalid);
  });

  it("NO_REPLY renders the kit's own line, never the 'our side' banner, and keeps the transient family's Retry", () => {
    const item = errorItem(inputsWithError("whatever the pod said", "NO_REPLY"));
    expect(item.copy).toBe(calmPolicy().strings.errorNoReply);
    expect(item.copy).not.toBe(calmPolicy().strings.errorTransient);
    expect(item.copy).not.toMatch(/our side|gemini|claude|token|model/i);
    expect(item.family).toBe("transient");
  });

  it("the host's copyByCode still wins over the built-in voice", () => {
    const policy = calmPolicy({
      error: {
        verbatim: false,
        copyByCode: { THREAD_HISTORY_UNAVAILABLE: "Session refreshed." },
        verbatimCodes: [],
      },
    });
    const item = errorItem(inputsWithError("x", "THREAD_HISTORY_UNAVAILABLE"), policy);
    expect(item.copy).toBe("Session refreshed.");
  });

  it("verbatimCodes beats the built-in too (explicit host intent)", () => {
    const policy = calmPolicy({
      error: { verbatim: false, copyByCode: {}, verbatimCodes: "all" },
    });
    const item = errorItem(inputsWithError("source words", "THREAD_HISTORY_UNAVAILABLE"), policy);
    expect(item.copy).toBe("source words");
  });
});

describe("guuey#1652: the pod's one voice for a refused configuration (the #1213 pin of the new payload)", () => {
  // The pod strips the CLI's fabricated error text and voices the failure as
  // ONE in-band frame: code AGENT_UNAVAILABLE, a reader line that names no
  // provider, key or fault. No assistant text rides the turn.
  const LINE = "This assistant isn't available right now.";

  it("plans exactly one error item and no text item", () => {
    const plan = planTranscript(inputsWithError(LINE, "AGENT_UNAVAILABLE"), calmPolicy());
    expect(plan.items.filter((i) => i.kind === "error")).toHaveLength(1);
    expect(plan.items.filter((i) => i.kind === "text")).toHaveLength(0);
  });

  it("the widget's verbatim posture renders the pod's line as written", () => {
    const policy = calmPolicy({ error: { verbatim: false, copyByCode: {}, verbatimCodes: "all" } });
    expect(errorItem(inputsWithError(LINE, "AGENT_UNAVAILABLE"), policy).copy).toBe(LINE);
  });

  it("a client that does not know the code falls back to its transient family (N−1), never a blank notice", () => {
    const item = errorItem(inputsWithError(LINE, "AGENT_UNAVAILABLE"), calmPolicy({ error: { verbatim: false, copyByCode: {}, verbatimCodes: [] } }));
    expect(item.family).toBe("transient");
    expect(item.copy).not.toBe("");
    expect(item.message).toBe(LINE);
  });
});
