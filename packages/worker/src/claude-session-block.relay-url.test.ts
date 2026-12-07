/**
 * guuey#4386: an MCP server's session identity is its NAME and transport TYPE, never its URL.
 *
 * The shared Router's MCP relay hands every turn a new capability URL for the same server
 * (`<router>/_executor/mcp/<64 random hex>`), so a hash over the URL changed on every turn and no app with an MCP server
 * ever resumed on the shared Router. Hash form 2 drops the URL; a changed name or type still changes the hash.
 */
import { describe, expect, it } from "vitest";
import { claudeHeaderShas, type ClaudeSessionHeader, type ClaudeSessionServer } from "./claude-session-block.js";
import { sha256OfFields } from "./cli-session-hash.js";
import { CLI_SESSION_HASH_VERSION } from "./protocol.js";

const HEADER: ClaudeSessionHeader = { model: "claude-opus-5-5", allowedTools: ["mcp__todo"] };

/** A relay-shaped capability URL, as the shared Router mints one per turn (fixed fake ids, never real ones). */
const relayUrl = (hex: string): string => `http://router.example/_executor/mcp/${hex.repeat(64 / hex.length)}`;

const turn = (url: string, name = "todo", type = "http"): Readonly<Record<string, ClaudeSessionServer>> => {
  // The SDK's server object, as a turn passes it: the per-turn header rides along and is never hashed either.
  const server = { type, url, headers: { authorization: "Bearer per-turn-token" } };
  return { [name]: server };
};

describe("guuey#4386: the per-turn relay URL is never hashed", () => {
  it("two turns, the same server, two relay URLs: the same mcpConfig (resume can apply)", () => {
    const first = claudeHeaderShas(HEADER, turn(relayUrl("a1")));
    const second = claudeHeaderShas(HEADER, turn(relayUrl("b2")));
    expect(relayUrl("a1")).not.toBe(relayUrl("b2"));
    expect(second.mcpConfig).toBe(first.mcpConfig);
    expect(second).toEqual(first);
  });

  it("the form is the name and the type, sorted by name", () => {
    const shas = claudeHeaderShas(HEADER, { todo: { type: "http", url: relayUrl("c3") }, local: { type: "stdio" } });
    expect(shas.mcpConfig).toBe(sha256OfFields(["mcp", "local", "stdio", "todo", "http"]));
  });

  it("twin: a changed server NAME still changes mcpConfig (the session does not continue)", () => {
    const before = claudeHeaderShas(HEADER, turn(relayUrl("a1"), "todo"));
    const after = claudeHeaderShas(HEADER, turn(relayUrl("a1"), "tasks"));
    expect(after.mcpConfig).not.toBe(before.mcpConfig);
  });

  it("twin: a changed transport TYPE still changes mcpConfig", () => {
    const before = claudeHeaderShas(HEADER, turn(relayUrl("a1"), "todo", "http"));
    const after = claudeHeaderShas(HEADER, turn(relayUrl("a1"), "todo", "sse"));
    expect(after.mcpConfig).not.toBe(before.mcpConfig);
  });

  it("a server added or removed still changes mcpConfig", () => {
    const one = claudeHeaderShas(HEADER, turn(relayUrl("a1")));
    const two = claudeHeaderShas(HEADER, { ...turn(relayUrl("a1")), local: { type: "stdio" } });
    expect(two.mcpConfig).not.toBe(one.mcpConfig);
  });

  it("the other header shas never read the servers", () => {
    const a = claudeHeaderShas(HEADER, turn(relayUrl("a1")));
    const b = claudeHeaderShas(HEADER, {});
    expect([b.model, b.permissionMode, b.tools]).toEqual([a.model, a.permissionMode, a.tools]);
  });

  it("the hash form is version 2 (form 1 hashed the URL): a Router resets a v1 stamp once, benignly", () => {
    expect(CLI_SESSION_HASH_VERSION).toBe(2);
  });

  it("compile-level (cto T1): a builder's `{ type, url }` literal is still a ClaudeSessionServer", () => {
    // An excess-property error here would break every builder that passes its SDK servers object as written.
    const server: ClaudeSessionServer = { type: "http", url: "https://todo.example/mcp" };
    const servers: Readonly<Record<string, ClaudeSessionServer>> = { todo: server };
    expect(claudeHeaderShas(HEADER, servers).mcpConfig).toBe(sha256OfFields(["mcp", "todo", "http"]));
  });
});
