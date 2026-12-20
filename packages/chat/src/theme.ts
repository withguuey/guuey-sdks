/**
 * Theme = platform data (wave-3a design §6).
 *
 * ONE serializable token schema, four consumers: this package's default
 * theme, the per-app theme configured on platform.guuey.com (console editor
 * + app-record field + runtime delivery — a platform-lane slice sharing this
 * schema), the widget (defaults to the app's configured theme), and portal
 * (defaults to the GUUEY theme, per-app override).
 *
 * EVOLUTION RULE (spec §6): this schema becomes PERSISTED platform data —
 * changes are additive-only, parsing is LENIENT (unknown keys pass through,
 * never rejected), and every new token ships with a default-theme fallback.
 * A stored theme from any earlier schema version must always parse:
 * `resolveTheme` merges per-token over the default, so a half-configured (or
 * old-schema) app theme can never produce an unreadable surface.
 *
 * The React kit (3b) projects these as `--guuey-chat-*` CSS custom
 * properties; RN (3c) maps the same object to style values — the schema is
 * the cross-platform contract, CSS is one projection.
 */
import { z } from "zod";

/**
 * One mode's palette — grounded in the widget's shipped `--guuey-*`
 * custom-property precedent (`apps/widget/src/app/globals.css`).
 *
 * The theming revision (guuey#1128 §1/§3, the joint spec with ggui#987):
 * the palette carries the ANCHORS a card's whole colour system derives
 * from — ggui's `deriveThemeVariables` is the ONE producer of every ladder,
 * container pair and on-colour (OKLCH, from these anchors), so the theme
 * states anchors only. The nine below map onto ggui's roles: `canvas` →
 * `ground`, `surface` → `container`, `canvasMuted` → `sunken`, `ink` →
 * `onGround`/`onContainer`, `inkMuted` → `onSunken`, `accent` →
 * `primary-500`, `error` → `error-500`. The optional five are the
 * revision's additions; absent means "derive" (tertiary = primary) or
 * "family absent" (the tones).
 */
export const GuueyChatPalette = z
  .object({
    accent: z.string(),
    onAccent: z.string(),
    ink: z.string(),
    inkMuted: z.string(),
    surface: z.string(),
    canvas: z.string(),
    canvasMuted: z.string(),
    error: z.string(),
    /**
     * Anchor color (guuey#528) — OPTIONAL by the evolution rule (a stored
     * pre-#528 theme must keep passing the strict write gate); the default
     * theme states it, so RESOLVED themes always carry it. Stated wins on
     * the card side; unstated derives `primary-600`.
     */
    link: z.string().optional(),
    /** The second accent (ggui `tertiary-500` / `onTertiary`) — the host evidence's "two accent roles". */
    secondaryAccent: z.string().optional(),
    onSecondaryAccent: z.string().optional(),
    /** Tone anchors (ggui `{family}-500`); a family is absent on the card until its anchor is stated. */
    success: z.string().optional(),
    warning: z.string().optional(),
    info: z.string().optional(),
    /**
     * The cue: the one-bit strokes that say "something is live" (the
     * streaming caret, a status dot, a spinner arc, a pulse) and the focus
     * ring. OPTIONAL by the evolution rule. A cue is chosen against an accent
     * and a canvas, so an unstated one derives from them (`paletteCue`), and
     * a layer that restates either drops the cue it would inherit.
     */
    cue: z.string().optional(),
  })
  .loose();
export type GuueyChatPalette = z.infer<typeof GuueyChatPalette>;

/** One opaque sRGB colour, 8 bits a channel. */
export interface OpaqueRgb {
  r: number;
  g: number;
  b: number;
}

/**
 * Parse `#rgb`, `#rrggbb`, `rgb(r, g, b)` or `rgba(...)` at alpha 0.99 or
 * more. Anything else (named, translucent, another colour space) is null,
 * and a caller that needs a measurement takes its safe answer instead.
 */
export function parseOpaqueColor(input: string): OpaqueRgb | null {
  const s = input.trim().toLowerCase();
  let m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(s);
  if (m !== null) {
    const [r, g, b] = [m[1], m[2], m[3]].map((c) => Number.parseInt(`${c ?? "0"}${c ?? "0"}`, 16));
    return { r: r ?? 0, g: g ?? 0, b: b ?? 0 };
  }
  m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(s);
  if (m !== null) {
    const [r, g, b] = [m[1], m[2], m[3]].map((c) => Number.parseInt(c ?? "0", 16));
    return { r: r ?? 0, g: g ?? 0, b: b ?? 0 };
  }
  m = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/.exec(s);
  if (m !== null) {
    const alphaText = m[4];
    const alpha =
      alphaText === undefined
        ? 1
        : alphaText.endsWith("%")
          ? Number.parseFloat(alphaText) / 100
          : Number.parseFloat(alphaText);
    if (!(alpha >= 0.99)) return null;
    const [r, g, b] = [m[1], m[2], m[3]].map((c) => Math.min(255, Number.parseInt(c ?? "0", 10)));
    return { r: r ?? 0, g: g ?? 0, b: b ?? 0 };
  }
  return null;
}

/** WCAG 2.x contrast ratio between two opaque colours. */
export function contrastRatio(a: OpaqueRgb, b: OpaqueRgb): number {
  const luminance = (c: OpaqueRgb): number => {
    const [r, g, bl] = [c.r, c.g, c.b].map((v) => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (bl ?? 0);
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

/** A cue must be seen: WCAG 2.x non-text contrast, 3:1 against the canvas. */
export const CUE_CONTRAST_FLOOR = 3;

/**
 * The palette's cue colour. A stated `cue` wins. Unstated, the cue is the
 * accent when the accent clears 3:1 against the canvas, and the muted ink
 * otherwise, which also covers an accent or canvas this cannot measure.
 * Painting the stroke in the accent alone would leave a light accent
 * invisible on a light canvas.
 */
export function paletteCue(palette: GuueyChatPalette): string {
  if (palette.cue !== undefined) return palette.cue;
  return accentStandsOut(palette) ? palette.accent : palette.inkMuted;
}

/**
 * Whether the palette's accent clears 3:1 against its canvas: false when it
 * does not, or when either is a colour this cannot measure. It decides the
 * unstated cue and the face of a small accent control (`paletteChipFace`).
 */
export function accentStandsOut(palette: GuueyChatPalette): boolean {
  const accent = parseOpaqueColor(palette.accent);
  const canvas = parseOpaqueColor(palette.canvas);
  return accent !== null && canvas !== null && contrastRatio(accent, canvas) >= CUE_CONTRAST_FLOOR;
}

/**
 * The words colour for a new accent: whichever of the palette's own `ink` or `canvas` reads better on it, so a
 * changed accent never brings a colour the palette did not already have. When the accent or either candidate does
 * not parse, the palette's stated `onAccent` stands.
 */
export function paletteOnAccent(palette: GuueyChatPalette, accent: string): string {
  const fill = parseOpaqueColor(accent);
  const ink = parseOpaqueColor(palette.ink);
  const canvas = parseOpaqueColor(palette.canvas);
  if (fill === null || ink === null || canvas === null) return palette.onAccent;
  return contrastRatio(ink, fill) >= contrastRatio(canvas, fill) ? palette.ink : palette.canvas;
}

/**
 * The face of a small action chip that sits on the canvas (Retry on a
 * failed send). `"accent"`: the accent fill under its on-accent words, when
 * the accent stands out on the canvas. `"hollow"`: the surface fill, a 1px
 * ink edge and ink words, when it does not, so a light accent on a light
 * canvas still reads as a control.
 */
export type ChipFace = "accent" | "hollow";

export function paletteChipFace(palette: GuueyChatPalette): ChipFace {
  return accentStandsOut(palette) ? "accent" : "hollow";
}

/** The palette colours a chip face draws with; no edge means the face has none. */
export interface ChipFaceTokens {
  fill: "accent" | "surface";
  ink: "onAccent" | "ink";
  edge: "ink" | undefined;
}

/** The one table of chip faces: each renderer maps these token names to its own form. */
export const CHIP_FACES: Readonly<Record<ChipFace, ChipFaceTokens>> = {
  accent: { fill: "accent", ink: "onAccent", edge: undefined },
  hollow: { fill: "surface", ink: "ink", edge: "ink" },
};

/**
 * The SENT user bubble's face, one definition for both tiers: the ink fill
 * under canvas words. It is the kit's primary idiom, it holds a high contrast
 * in every shipped palette, and it never depends on the accent standing out
 * on the canvas. Native reads these palette keys and the web stylesheet's
 * `.guuey-chat-user-bubble` reads the same tokens, pinned by
 * `user-bubble-twin.test.tsx`. In flight dims it; not sent draws the hollow
 * face (surface fill, muted-ink border, ink words), which both tiers state
 * on their own.
 */
export const USER_BUBBLE_FACE: Readonly<{ fill: "ink"; ink: "canvas" }> = { fill: "ink", ink: "canvas" };

/**
 * One declared face (D3 — "theme declares faces; widget loads, hands to
 * cards"). `src` MUST be an `https:` URL on an admitted host — the
 * platform's write gate enforces the allow-list; this schema is shape only.
 * The widget injects the `@font-face` rule and hands it to the card via
 * `hostContext.styles.css.fonts`; the card never fetches on its own.
 */
export const GuueyChatFace = z
  .object({
    family: z.string(),
    src: z.string(),
    weight: z.string().optional(),
    style: z.string().optional(),
    display: z.string().optional(),
  })
  .loose();
export type GuueyChatFace = z.infer<typeof GuueyChatFace>;

/**
 * One type role of the host's design language (ggui#1093 P1b): `size` and
 * `tracking` are CSS lengths, `weight` numeric, `leading` a RATIO (never a
 * length — the projection writes `line-height: <ratio>`). Every field
 * optional; an unstated field is derived by ggui.
 */
export const GuueyChatTypeRole = z
  .object({
    size: z.string().optional(),
    weight: z.number().optional(),
    tracking: z.string().optional(),
    leading: z.number().optional(),
  })
  .loose();
export type GuueyChatTypeRole = z.infer<typeof GuueyChatTypeRole>;

/**
 * The kit's theme document.
 *
 * `motion` validates here and this kit never reads it: it ships no timed
 * motion. Two painters read it. ggui's projection, since
 * `@ggui-ai/design@0.21.0`, derives every stated duration and easing into
 * `--ggui-motion-*`, which ggui-rendered cards consume (ggui#1106). guuey's
 * embeddable widget, in the shell around this kit, fades its panel with two of
 * the members (guuey#1420). See the member's own comment. Repeated here because
 * a comment on an inner member is dropped from the emitted `.d.ts` and this
 * declaration's is not.
 */
export const GuueyChatTheme = z
  .object({
    name: z.string(),
    /**
     * The app's DEFAULT APPEARANCE (theme-as-code §3, revised by D4): the
     * mode the overlay pins when the host announces nothing. OPTIONAL and
     * default-less on purpose: absent = "not stated". The VIEWER's runtime
     * light/dark choice outranks it everywhere and stays a component prop —
     * chat components never read this field.
     */
    mode: z.enum(["light", "dark"]).optional(),
    /** BOTH palettes always present — mode is the consumer's runtime choice. */
    colors: z.object({ light: GuueyChatPalette, dark: GuueyChatPalette }).loose(),
    typography: z
      .object({
        fontFamily: z.string().optional(),
        monoFontFamily: z.string().optional(),
        /** Display face (ggui `font-family-heading`); falls back to the body family. */
        headingFontFamily: z.string().optional(),
        /**
         * ONE size knob, reaching BOTH surfaces — the half that used to go
         * undocumented is the chrome:
         *  - chat chrome: `react/theme-css.ts` emits `--_guuey-chat-scale`;
         *    `native/theme-native.ts` scales the native body size.
         *  - drawn cards: the platform boundary projects it to ggui's
         *    `font.ramp.base` (`backend/.../ggui-app-theme.ts`), and ggui's
         *    `derive-theme-variables.ts` derives every `--ggui-font-size-*`
         *    stop from `font.ramp {base, ratio}` by the exponent ladder.
         * A builder setting this moves the chrome AND the card type.
         */
        scale: z.number().optional(),
        /** Declared faces — see {@link GuueyChatFace}. Replaces wholesale on resolution. */
        faces: z.array(GuueyChatFace).optional(),
      })
      .loose(),
    shape: z
      .object({
        radius: z.enum(["none", "soft", "round"]),
        /** The WIDGET's own knob (D7: density is a generator PROFILE — never projected to cards). */
        density: z.enum(["compact", "comfortable"]),
        /**
         * Shadow colour / intensity (0–1) — the per-app half of elevation;
         * the ladder is ggui's. Both shipped themes state guuey.com's
         * ({@link DEFAULT_CHAT_SHADOW}, guuey#1176): the widget's host-page
         * chrome (panel, bar, launcher) casts it, so a theme that states no
         * shadow inherits that one; a stated shadow wins whole.
         */
        shadow: z
          .object({ color: z.string().optional(), intensity: z.number().optional() })
          .loose()
          .optional(),
        /**
         * Glass (guuey#1151) — the widget CHROME's translucency: `opacity`
         * is the chrome fill's alpha in 0–1 (1 = opaque, i.e. glass off),
         * `blur` the backdrop blur in px (0–64; the loader applies the
         * default's 14px when unstated). CHROME ONLY: the host-page panel,
         * ask bar and cold-open shell, and inside the frame the full-bleed
         * canvas strips (page root, header, composer strip, footer). It
         * never reaches generated cards or bubbles — the (1b) coverage
         * attestation lists it as uncovered BY DESIGN. Shape only here (the
         * platform's write gate holds the bands); one value in the document,
         * next to `shadow`, so it is never a migration.
         *
         * FROSTED IS THE DEFAULT (guuey#1176): both
         * shipped themes state guuey.com's own glass
         * ({@link DEFAULT_CHAT_GLASS}), so an unthemed app and a theme that
         * states no glass both paint frosted; `{ opacity: 1 }` is the opt-out
         * — a statement, which wins whole over the base like any other.
         */
        glass: z
          .object({ opacity: z.number(), blur: z.number().optional() })
          .loose()
          .optional(),
      })
      .loose(),
    /**
     * ggui#1093 R1 — the four `ThemeDocumentV2` token members the platform's
     * Design page WRITES (guuey#1364; #1365 folded in). Every one is optional
     * and default-less: ABSENT ⇒ ggui derives it (INVARIANT 1, byte-identical
     * to a document that never stated it), so a previous-release document
     * loads and renders unchanged. Member blocks are `.loose()` like their
     * siblings: unknown keys inside them survive the write and are stripped
     * by the read gate, never fatal (rolling-release N−1).
     *
     * ONE WRITER FOR THE FONT BASE (the hazard documented in
     * `shared/ggui-app-theme.ts`): `typography.scale` already feeds ggui's
     * `font.ramp.base`, and R1's `typeScale.body.size` OVERWRITES the same
     * stops. The wire gate refuses a document stating both; the projection
     * DERIVES `typeScale.body.size` from `typography.scale` when only the
     * scale is stated. They never diverge silently.
     */
    typeScale: z
      .object({
        display: GuueyChatTypeRole.optional(),
        h1: GuueyChatTypeRole.optional(),
        h2: GuueyChatTypeRole.optional(),
        body: GuueyChatTypeRole.optional(),
        label: GuueyChatTypeRole.optional(),
      })
      .loose()
      .optional(),
    /** Spacing rhythm: `base` re-derives ggui's spacing scale; `section` / `inset` are named steps. CSS lengths. */
    rhythm: z
      .object({ base: z.string(), section: z.string().optional(), inset: z.string().optional() })
      .loose()
      .optional(),
    /**
     * Motion TEMPO override (ggui#1093 P1c) — never the shipped scale. Durations
     * are CSS times; easings CSS easing functions.
     *
     * This kit ships no timed motion and never reads this member. Two surfaces
     * paint it. On ggui-rendered cards, ggui's projection derives every stated
     * member into `--ggui-motion-duration-{fast,base,slow}` and
     * `--ggui-motion-easing-{standard,emphasized,exit}`, and the cards' own CSS
     * consumes all six. That was measured at `@ggui-ai/design@0.21.0`, the first
     * version whose `derive-theme-variables` has the branch; 0.20.0 had none
     * (ggui#1106, guuey#1419). Around this kit, guuey's embeddable widget fades
     * its panel open and closed at `duration.base` with `easing.standard`
     * (guuey#1420).
     */
    motion: z
      .object({
        duration: z
          .object({ fast: z.string().optional(), base: z.string().optional(), slow: z.string().optional() })
          .loose()
          .optional(),
        easing: z
          .object({ standard: z.string().optional(), emphasized: z.string().optional(), exit: z.string().optional() })
          .loose()
          .optional(),
      })
      .loose()
      .optional(),
    /** Scrim KNOBS (ggui#1083 / #1093): tone, opacity 0–1, blur px. All three when stated; the colours derive in ggui's completion. */
    scrim: z
      .object({ tone: z.enum(["light", "dark"]), opacity: z.number(), blur: z.number() })
      .loose()
      .optional(),
    /**
     * Per-court override DOCUMENTS (guuey#519), keyed by serving court —
     * declared vocabulary (guuey#536: the manifest grammar mirrors this
     * schema key-for-key, so the member must be stated, not passthrough).
     * Entries are partial theme documents; `resolveCourtTheme` owns the
     * per-token layering and resolved themes are always court-free.
     */
    courts: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();
export type GuueyChatTheme = z.infer<typeof GuueyChatTheme>;

/**
 * The DEFAULT look of the widget's chrome is guuey.com's frosted glass
 * (guuey#1176 — blurred frosted glass with a shadow fits naturally over a
 * host's background without the theme being customized). The two values below are the home hero's embedded chat
 * verbatim — `apps/landing/src/components/HomeChat.css`, `.homechat.on`:
 *
 *   line 36  `background: rgba(246, 245, 238, 0.82);`   → glass.opacity 0.82
 *   line 37  `backdrop-filter: blur(14px);`             → glass.blur    14
 *   line 39  `box-shadow: 0 24px 60px rgba(14, 16, 20, 0.22);`
 *                                                       → shadow.color  #0e1014
 *                                                         shadow.intensity 0.22
 *
 * The landing states ONE set of numbers (no dark-mode variant), so both
 * modes carry the same values. Both shipped themes state them; every theme
 * resolves over one of the two, so a theme that says nothing about glass or
 * shadow inherits them (`resolveTheme`'s base fallback), and a theme that
 * wants an opaque chrome states `glass: { opacity: 1 }`.
 *
 * The loader (`apps/widget/loader/v1.ts`) cannot import this package (its
 * byte budget) and MIRRORS both values as constants — `v1.test.ts` pins the
 * mirror against these exports, so a change here reds that test.
 */
export const DEFAULT_CHAT_GLASS: NonNullable<GuueyChatTheme["shape"]["glass"]> = {
  opacity: 0.82,
  blur: 14,
};
export const DEFAULT_CHAT_SHADOW: NonNullable<GuueyChatTheme["shape"]["shadow"]> = {
  color: "#0e1014",
  intensity: 0.22,
};

/**
 * The brand-neutral-but-polished package default — the theme a builder gets
 * before configuring anything, and the per-token fallback floor every other
 * theme resolves against.
 *
 * The accent is MONOCHROME (= ink) by design (guuey#521): an
 * unthemed embed must never carry a foreign accent into a host's product —
 * the old `#2f6bff` blue made every zero-config embed read "off-the-shelf
 * chat vendor" inside someone else's brand (#414's lesson, mirrored). Ink
 * as accent means the send button and user pill render as neutral
 * ink-on-canvas and disappear into any host; a brand accent is a CHOICE
 * (theme prop or one `--guuey-chat-accent` CSS variable), never a default.
 */
export const DEFAULT_CHAT_THEME: GuueyChatTheme = {
  name: "default",
  colors: {
    light: {
      accent: "#111318",
      onAccent: "#ffffff",
      ink: "#111318",
      inkMuted: "#5b6270",
      surface: "#ffffff",
      canvas: "#f7f7f5",
      canvasMuted: "#eceded",
      // Clears 4.5:1 (AA, normal text) on every light ground: 5.82 on the
      // surface, 5.43 on the canvas, 4.96 on the muted canvas. The previous
      // #d64545 failed all three (4.38 / 4.08 / 3.73). Pinned by
      // theme.contrast.test.ts.
      error: "#c02a2a",
      link: "#111318",
    },
    dark: {
      accent: "#e8e9ee",
      onAccent: "#0b0d12",
      ink: "#e8e9ee",
      inkMuted: "#9aa0ac",
      surface: "#1b1e26",
      canvas: "#0f1116",
      canvasMuted: "#1b1e26",
      error: "#ff6b6b",
      link: "#e8e9ee",
    },
  },
  typography: {},
  shape: {
    radius: "soft",
    density: "comfortable",
    shadow: { ...DEFAULT_CHAT_SHADOW },
    glass: { ...DEFAULT_CHAT_GLASS },
  },
};

/**
 * The guuey visual identity — portal's default, and the look an app
 * "unleashes" its own theme against. Values are the widget's shipped
 * slime/ink/fog tokens verbatim; the saturated accents deliberately do not
 * change between modes (they read the same on any canvas — the widget's own
 * documented posture).
 */
export const GUUEY_CHAT_THEME: GuueyChatTheme = {
  name: "guuey",
  colors: {
    light: {
      accent: "#b8ff3a",
      onAccent: "#0e1014",
      ink: "#0e1014",
      inkMuted: "#1a1d24",
      surface: "#ffffff",
      canvas: "#f6f5ee",
      canvasMuted: "#ecebe0",
      // Clears 4.5:1 (AA, normal text) on every light ground: 5.95 on the
      // surface, 5.44 on the canvas, 4.96 on the muted canvas, and 5.35 on
      // the error panel. Pinned by theme.contrast.test.ts.
      error: "#b23a2a",
      // The brand link green, one shade darker than the original slime-4 so
      // it clears 4.5:1 on every light ground: 5.85 on the surface, 5.35 on
      // the canvas, 4.88 on the muted canvas. Pinned by theme.contrast.test.ts.
      link: "#47700d",
      // The slime is a fill on light, never a stroke: on fog it measures
      // 1.10:1. The cue takes the brand's stroke green, 5.02:1 on the canvas.
      // Pinned by theme.contrast.test.ts.
      cue: "#4e740d",
    },
    dark: {
      accent: "#b8ff3a",
      onAccent: "#0e1014",
      ink: "#e7e8ec",
      inkMuted: "#9aa0ac",
      surface: "#1a1d24",
      canvas: "#0e1014",
      canvasMuted: "#1a1d24",
      error: "#ff5b5b",
      // On dark the ladder's own slime IS readable at link weight — the
      // #528 ruling minted slime-4 for LIGHT, where #b8ff3a is not.
      link: "#b8ff3a",
      cue: "#b8ff3a",
    },
  },
  typography: {},
  shape: {
    radius: "soft",
    density: "comfortable",
    shadow: { ...DEFAULT_CHAT_SHADOW },
    glass: { ...DEFAULT_CHAT_GLASS },
  },
};

/**
 * Guuey's own look on the design kit 14.2 (guuey#4549): the values of the kit's `tokens.json` (`private/kit`), so the
 * chat drawn on Guuey's pages and in a widget whose host the analyzer could not read matches the rest of the brand.
 * Values only: this package never imports the kit, and the widget's sync test pins every value here to `tokens.json`
 * (`apps/widget/src/lib/guuey-theme-kit-sync.test.ts`). A host-derived or builder theme still wins colour by colour.
 *
 * The map: accent and onAccent = the kit's control pair; ink, inkMuted, surface,
 * canvas = text, muted, surface, ground; canvasMuted = the side ground; error = status-error; link = text (the
 * underline carries a link); cue = muted (a pending mark is not pressable, so it never takes the control colour).
 *
 * It replaces `GUUEY_CHAT_THEME` (the lime look) surface by surface; that export goes once nothing draws with it.
 * Unlike that look and the package default, it is flat: no frosted glass, no shadow.
 */
export const GUUEY_THEME: GuueyChatTheme = {
  name: "guuey",
  colors: {
    light: {
      accent: "#15171C",
      onAccent: "#FAFAF8",
      ink: "#15171C",
      inkMuted: "#636467",
      surface: "#FFFFFF",
      canvas: "#FAFAF8",
      canvasMuted: "#EFEFED",
      error: "#B3261E",
      link: "#15171C",
      cue: "#636467",
    },
    dark: {
      accent: "#FAFAF8",
      onAccent: "#15171C",
      ink: "#FAFAF8",
      inkMuted: "#ACADAD",
      surface: "#27292E",
      canvas: "#15171C",
      canvasMuted: "#202227",
      error: "#FF9A8F",
      link: "#FAFAF8",
      cue: "#ACADAD",
    },
  },
  typography: {},
  shape: {
    radius: "soft",
    density: "comfortable",
    // Flat: an opaque panel with no blur and no shadow; its edge is a 1px line. Glass and shadow stay things a
    // builder's theme may state, and a stated value wins whole. The colour is the kit's ink, so a theme that turns
    // the shadow on without naming a colour casts ink. A stated `{ opacity: 1 }` is the documented glass opt-out.
    shadow: { color: "#15171C", intensity: 0 },
    glass: { opacity: 1, blur: 0 },
  },
};

/** The candidate shape `resolveTheme` accepts: anything partial, unknown, or stale. */
const PartialPalette = GuueyChatPalette.partial();
const PartialTheme = z
  .object({
    typeScale: GuueyChatTheme.shape.typeScale,
    rhythm: GuueyChatTheme.shape.rhythm,
    motion: GuueyChatTheme.shape.motion,
    scrim: GuueyChatTheme.shape.scrim,
    name: z.string().optional(),
    mode: GuueyChatTheme.shape.mode.optional(),
    colors: z
      .object({ light: PartialPalette.optional(), dark: PartialPalette.optional() })
      .loose()
      .optional(),
    typography: GuueyChatTheme.shape.typography.optional(),
    shape: GuueyChatTheme.shape.shape.partial().loose().optional(),
  })
  .loose();

/** The known token set — the per-token fallback iterates THIS, so unknown
 * (future-schema) keys are preserved by the parse but never projected.
 * DERIVED from the schema so a palette addition cannot be forgotten here. */
const PALETTE_TOKENS = Object.keys(GuueyChatPalette.shape) as ReadonlyArray<
  keyof typeof GuueyChatPalette.shape
>;

function mergePalette(
  base: GuueyChatPalette,
  over: z.infer<typeof PartialPalette> | undefined,
): GuueyChatPalette {
  if (!over) return { ...base };
  const merged: GuueyChatPalette = { ...base };
  // A cue was chosen against its layer's accent and canvas. A layer that
  // restates either, and states no cue of its own, drops the inherited cue
  // so it derives (`paletteCue`): the guuey green never rides under a
  // builder's or a host's accent.
  if (over.cue === undefined && (typeof over.accent === "string" || typeof over.canvas === "string")) {
    delete merged.cue;
  }
  for (const token of PALETTE_TOKENS) {
    const value = over[token];
    if (typeof value === "string") merged[token] = value;
  }
  return merged;
}

/**
 * Resolve a stored (possibly partial, possibly old-schema, possibly not even
 * object-shaped) theme against a base — per-token fallback, lenient parse.
 * NEVER throws: unparseable input resolves to the base theme untouched.
 */
export function resolveTheme(
  candidate: unknown,
  base: GuueyChatTheme = DEFAULT_CHAT_THEME,
): GuueyChatTheme {
  const parsed = PartialTheme.safeParse(candidate);
  if (!parsed.success) return { ...base, colors: { light: { ...base.colors.light }, dark: { ...base.colors.dark } } };
  const p = parsed.data;
  const mode = p.mode ?? base.mode;
  const shadow = p.shape?.shadow ?? base.shape.shadow;
  const glass = p.shape?.glass ?? base.shape.glass;
  return {
    name: p.name ?? base.name,
    // `mode` is default-less (the package themes state none): it appears on
    // the resolved theme only when SOME layer stated it — an absent
    // statement must stay visibly absent, not become a default. The same
    // holds for the optional palette anchors, `faces`, `shadow` and `glass`.
    ...(mode !== undefined ? { mode } : {}),
    colors: {
      light: mergePalette(base.colors.light, p.colors?.light),
      dark: mergePalette(base.colors.dark, p.colors?.dark),
    },
    // Member-wise over the base; a stated `faces` list REPLACES the base's
    // (a face list is one declaration, never merged per element).
    typography: { ...base.typography, ...(p.typography ?? {}) },
    shape: {
      radius: p.shape?.radius ?? base.shape.radius,
      density: p.shape?.density ?? base.shape.density,
      ...(shadow !== undefined ? { shadow } : {}),
      ...(glass !== undefined ? { glass } : {}),
    },
    // ggui#1093 R1 members (guuey#1364): a stated member REPLACES the base's
    // whole (one declaration, like `faces`); an unstated one stays visibly
    // absent so ggui derives it — INVARIANT 1, never a default.
    ...((p.typeScale ?? base.typeScale) !== undefined ? { typeScale: p.typeScale ?? base.typeScale } : {}),
    ...((p.rhythm ?? base.rhythm) !== undefined ? { rhythm: p.rhythm ?? base.rhythm } : {}),
    ...((p.motion ?? base.motion) !== undefined ? { motion: p.motion ?? base.motion } : {}),
    ...((p.scrim ?? base.scrim) !== undefined ? { scrim: p.scrim ?? base.scrim } : {}),
  };
}

/**
 * The court-override member a theme DOCUMENT may carry (guuey#519).
 * Values are theme documents themselves (validated by `resolveTheme`'s own
 * lenient parse at resolution time, so a partial or future-schema court
 * entry degrades per-token like any stored theme).
 */
const CourtOverrides = z
  .object({ courts: z.record(z.string(), z.unknown()).optional() })
  .loose();

/**
 * Per-court theme resolution (guuey#519 — the #414 rule generalized).
 *
 * A theme document may carry `courts`: explicit per-court override
 * documents keyed by serving court (`"guuey"`, `"ggui"`, …). A surface
 * resolves ITS court: the court's override resolved per-token OVER the
 * resolved base document when declared, else the base alone. **Brand is
 * never a default** — an undeclared or unknown court gets the neutral
 * base by construction, and readers that never heard of `courts`
 * (lenient parsers projecting only known tokens) keep reading the base
 * untouched, so no court can inherit another court's brand.
 *
 * Resolved themes are court-free: `courts` never survives resolution.
 * NEVER throws; unparseable input degrades exactly as `resolveTheme`.
 */
export function resolveCourtTheme(
  candidate: unknown,
  court: string,
  base: GuueyChatTheme = DEFAULT_CHAT_THEME,
): GuueyChatTheme {
  const resolvedBase = resolveTheme(candidate, base);
  const parsed = CourtOverrides.safeParse(candidate);
  if (!parsed.success) return resolvedBase;
  const override = parsed.data.courts?.[court];
  if (override === undefined) return resolvedBase;
  return resolveTheme(override, resolvedBase);
}
