/**
 * The composer's two buttons (attach, the mic) share one shape, and the two
 * quiet lines above the input (the attachment notice, the mic's status) share
 * one small muted type. Each pair is written once, so this reads what each
 * selector resolves to: every declaration of every rule that names it, in
 * stylesheet order. A pair merged wrongly (a line that takes the buttons'
 * shape, or one that loses its type) turns a row red.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const raw = readFileSync(fileURLToPath(new URL("../styles.css", import.meta.url)), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations a selector receives from every rule (at any nesting) whose selector list names it exactly, last wins. */
function resolved(selector: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(raw); m !== null; m = re.exec(raw)) {
    const head = (m[1] ?? "").replace(/@media[^{]*\{/g, "");
    if (!head.split(",").map((s) => s.trim()).includes(selector)) continue;
    for (const decl of (m[2] ?? "").split(";")) {
      const at = decl.indexOf(":");
      if (at > 0) out.set(decl.slice(0, at).trim(), decl.slice(at + 1).trim());
    }
  }
  return out;
}

const MUTED = "var(--guuey-chat-ink-muted, var(--_guuey-chat-ink-muted))";

describe("the composer's paired rules", () => {
  it.each([".guuey-chat-attachment-notice", ".guuey-chat-voice-status"])(
    "%s is a quiet line: small muted type on a row of its own, never a button's shape",
    (selector) => {
      const d = resolved(selector);
      expect(d.get("font-size")).toBe("0.875em");
      expect(d.get("color")).toBe(MUTED);
      expect(d.get("flex-basis")).toBe("100%");
      for (const property of ["display", "padding", "cursor", "border-radius"]) expect(d.has(property)).toBe(false);
    },
  );

  it.each([".guuey-chat-composer-attach", ".guuey-chat-composer-voice"])("%s has the composer button's shape", (selector) => {
    const d = resolved(selector);
    expect(d.get("display")).toBe("inline-flex");
    expect(d.get("padding")).toBe("10px");
    expect(d.get("cursor")).toBe("pointer");
    expect(d.get("color")).toBe("var(--guuey-chat-ink, var(--_guuey-chat-ink))");
  });
});
