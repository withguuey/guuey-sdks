/**
 * The widget's canonical invoke bodies, as builder inputs (guuey#1213, the
 * rolling-release rule). Test-only: `src/fixtures/**` is excluded from the
 * build and the npm pack, and no runtime module imports this file, so the
 * corpus ships in no bundle and no tarball. Its consumers are
 * `invoke-body.test.ts` and `write-widget-invoke-bodies.ts`.
 */
import type { InvokeBodyInput } from "../invoke-body.js";

/**
 * The canonical bodies the guuey WIDGET sends (`apps/widget` composes them
 * through `useAgentInvoke` with `preserveBlocks: true`, so the default
 * capabilities ride; a `guuey("page", …)` call adds the page block, and the
 * INIT origin stands in before any page call — guuey#1105). This list IS the
 * fixture: `invoke-body.test.ts` pins `fixtures/widget-invoke-bodies.json` to
 * it byte-for-byte, and the pod's rolling-release test consumes that file.
 * Add a case here when the widget starts sending a new shape.
 */
export const WIDGET_INVOKE_BODY_CASES: ReadonlyArray<{ name: string; why: string; input: InvokeBodyInput }> = [
  {
    name: "session-open-init-origin",
    why: "first contact: no threadId; the INIT origin stands in as a hostOrigin-only block (guuey#1105); default block-preserving capabilities",
    input: {
      input: "Hello",
      clientMessageId: "cm_0001",
      capabilities: { hitl: { ask: true, grantModes: true }, uiResources: { viewMessageTurns: true } },
      pageContext: { hostOrigin: "https://customer.example" },
    },
  },
  {
    name: "turn-with-page",
    why: "a later turn after a guuey(\"page\", …) call: threadId replayed, full page block with context",
    input: {
      input: "What does this page say about pricing?",
      threadId: "thr_01J8ZK3Q9X",
      clientMessageId: "cm_0002",
      capabilities: { hitl: { ask: true, grantModes: true }, uiResources: { viewMessageTurns: true } },
      pageContext: {
        path: "/pricing",
        title: "Pricing — Acme",
        context: "Plans: Starter, Pro, Scale.",
        hostOrigin: "https://customer.example",
      },
    },
  },
  {
    name: "turn-with-page-no-context",
    why: "a page call without a host-declared context line (the common case)",
    input: {
      input: "Book a demo",
      threadId: "thr_01J8ZK3Q9X",
      clientMessageId: "cm_0003",
      capabilities: { hitl: { ask: true, grantModes: true }, uiResources: { viewMessageTurns: true } },
      pageContext: { path: "/", title: "Acme", hostOrigin: "https://customer.example" },
    },
  },
  {
    name: "guest-mode-pin",
    why: "the embed pinned agent mode 'guest' (guuey#566) — carried verbatim",
    input: {
      input: "Hi",
      clientMessageId: "cm_0004",
      capabilities: { hitl: { ask: true, grantModes: true }, uiResources: { viewMessageTurns: true } },
      pageContext: { hostOrigin: "https://customer.example" },
      mode: "guest",
    },
  },
  {
    name: "sdk-minimal",
    why: "an SDK consumer with preserveBlocks off and no page: input + clientMessageId only",
    input: { input: "ping", clientMessageId: "cm_0005" },
  },
  {
    name: "card-tap-with-labels",
    why: "a card tap's doorbell turn (guuey#2031): the directive stays the input, and the tap's own words ride beside it as tapLabels, one entry per tap, null for a tap with no words",
    input: {
      input: [
        'Your REQUIRED FIRST TOOL CALL is ggui_consume with arguments {"sessionId":"render_00000000-0000-4000-8000-000000002031"}.',
        "",
        '<ggui_directive kind="user-action">',
        "  <session_id>render_00000000-0000-4000-8000-000000002031</session_id>",
        "  <next_tool>ggui_consume</next_tool>",
        '  <next_args>{"sessionId":"render_00000000-0000-4000-8000-000000002031"}</next_args>',
        "</ggui_directive>",
      ].join("\n"),
      threadId: "thr_01J8ZK3Q9X",
      clientMessageId: "cm_0006",
      capabilities: { hitl: { ask: true, grantModes: true }, uiResources: { viewMessageTurns: true } },
      pageContext: { hostOrigin: "https://customer.example" },
      tapLabels: ["What are your opening hours?", null],
    },
  },
  {
    name: "turn-with-image",
    why: "a turn with a photo (guuey#2293): the image rides inline as base64 on the runtime's existing InvokeAttachment union, as the last key; a runtime that predates attachments parses it and ignores it, which is why the client waits for the session frame's acknowledgement",
    input: {
      input: "Make flashcards from this page.",
      threadId: "thr_01J8ZK3Q9X",
      clientMessageId: "cm_0007",
      capabilities: { hitl: { ask: true, grantModes: true }, uiResources: { viewMessageTurns: true } },
      pageContext: { hostOrigin: "https://customer.example" },
      attachments: [
        {
          kind: "inline",
          mimeType: "image/png",
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        },
      ],
    },
  },
  {
    name: "turn-with-image-link",
    why: "a turn with a photo by link (guuey#2293, the link door): an https URL the app already has rides on the same InvokeAttachment union as its `url` member, which every released runtime parses (and, before the link door, ignores, so the client's acknowledgement gate stops the turn there)",
    input: {
      input: "What is in this photo?",
      threadId: "thr_01J8ZK3Q9X",
      clientMessageId: "cm_0011",
      capabilities: { hitl: { ask: true, grantModes: true }, uiResources: { viewMessageTurns: true } },
      pageContext: { hostOrigin: "https://customer.example" },
      attachments: [{ kind: "url", url: "https://assets.customer.example/photos/receipt.jpg", mimeType: "image/jpeg" }],
    },
  },
  {
    name: "turn-context-only",
    why: "a turn without words (guuey#2549): an empty input beside inputKind 'context-only', as the last key; the content rode on the page context. A runtime that predates input kinds refuses it before the stream by design, and the client reads that refusal as INPUT_KIND_NOT_ADVERTISED",
    input: {
      input: "",
      threadId: "thr_01J8ZK3Q9X",
      clientMessageId: "cm_0008",
      capabilities: { hitl: { ask: true, grantModes: true }, uiResources: { viewMessageTurns: true } },
      pageContext: {
        path: "/ask",
        title: "Ask",
        context: "Photo: lesson-7.jpg",
        hostOrigin: "https://customer.example",
      },
      inputKind: "context-only",
    },
  },
  {
    name: "a2ui-action-turn",
    why: "an A2UI form's submit (guuey#2384): the action text form is the input, a plain user turn whose action id is the turn's clientMessageId; line 1 is the human summary, then the tagged block with the payload as one escaped JSON line. No new body field, so a runtime that predates actions reads the values as text",
    input: {
      input: [
        "Book: Name = Ada Lovelace; Guests = 2; Note = Window seat <please>; Newsletter = Yes",
        '<guuey_a2ui_action surface="booking" action="submit_booking" source="submit" id="cm_0009">',
        '{"name":"Ada Lovelace","guests":2,"note":"Window seat \\u003cplease\\u003e","newsletter":true}',
        "</guuey_a2ui_action>",
      ].join("\n"),
      threadId: "thr_01J8ZK3Q9X",
      clientMessageId: "cm_0009",
      capabilities: { hitl: { ask: true, grantModes: true }, uiResources: { viewMessageTurns: true } },
      pageContext: { hostOrigin: "https://customer.example" },
    },
  },
  {
    name: "capabilities-a2ui-catalogs",
    why: "a surface that draws A2UI and wires its actions advertises the catalogs it renders (guuey#2386), merged into uiResources beside viewMessageTurns; a runtime that predates the field parses it as an ordinary capability",
    input: {
      input: "Book a table for four",
      threadId: "thr_01J8ZK3Q9X",
      clientMessageId: "cm_0010",
      capabilities: {
        hitl: { ask: true, grantModes: true },
        uiResources: { viewMessageTurns: true, catalogs: ["guuey.a2ui.v1", "guuey.json-render.v1"] },
      },
      pageContext: { hostOrigin: "https://customer.example" },
    },
  },
  {
    name: "client-version",
    why: "every turn names the client's own published version (guuey#4289) as a top-level clientVersion, in the body and never a header (an older Router's CORS preflight would refuse a new header); a runtime that predates it ignores the key, since the parse picks named fields",
    input: {
      input: "What are your opening hours?",
      threadId: "thr_01J8ZK3Q9X",
      clientMessageId: "cm_0011",
      capabilities: { hitl: { ask: true, grantModes: true }, uiResources: { viewMessageTurns: true } },
      pageContext: { hostOrigin: "https://customer.example" },
      clientVersion: "0.39.0",
    },
  },
];
