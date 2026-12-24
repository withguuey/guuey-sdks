import { describe, expect, it, vi } from "vitest";
import { McpDeadlineError, connectUsableMcpServers, mcpFailureKind, type UsableMcpServer } from "./mcp-survive.js";

interface Tool {
  name: string;
}

function server(name: string, over: Partial<UsableMcpServer<Tool>> = {}): UsableMcpServer<Tool> & { close: ReturnType<typeof vi.fn<() => Promise<void>>> } {
  return { name, connect: async () => undefined, listTools: async () => [{ name: `${name}-tool` }], close: vi.fn(async () => undefined), ...over } as never;
}

const never = (): Promise<never> => new Promise<never>(() => undefined);
const refused = async (): Promise<never> => {
  throw new Error("HTTP 410 gone");
};

describe("connectUsableMcpServers", () => {
  it("returns every server that connects, in order, and reports nothing", async () => {
    const lines: string[] = [];
    const servers = [server("a"), server("b")];
    const usable = await connectUsableMcpServers(servers, { report: (line) => lines.push(line) });
    expect(usable).toEqual(servers);
    expect(await usable[1]!.listTools()).toEqual([{ name: "b-tool" }]);
    expect(lines).toEqual([]);
  });

  it("leaves out, closes and names a server that refuses, throws or never answers", async () => {
    const lines: string[] = [];
    const gone = server("gone", { connect: refused });
    const silent = server("silent", { connect: never, close: vi.fn(never) });
    const throws = server("throws", {
      connect: () => {
        throw new Error("at once");
      },
      close: vi.fn(refused),
    });
    const good = server("good");
    const usable = await connectUsableMcpServers([gone, silent, throws, good], { report: (line) => lines.push(line), deadlineMs: 30 });
    expect(usable).toEqual([good]);
    for (const bad of [gone, silent, throws]) expect(bad.close).toHaveBeenCalledTimes(1);
    expect(good.close).not.toHaveBeenCalled();
    expect(lines.sort()).toEqual([
      'MCP server "gone" not connected: refused (HTTP 410)',
      'MCP server "silent" not connected: no answer in time',
      'MCP server "throws" not connected: other error',
    ]);
  });

  it("goes on when a failed server's close throws at once", async () => {
    const bad = server("bad", {
      connect: refused,
      close: vi.fn(() => {
        throw new Error("close threw");
      }),
    });
    const good = server("good");
    expect(await connectUsableMcpServers([bad, good], { report: () => undefined })).toEqual([good]);
    expect(bad.close).toHaveBeenCalledTimes(1);
  });

  it("connects them side by side, so one slow server does not add to another", async () => {
    const started: string[] = [];
    const slow = (name: string) =>
      server(name, {
        connect: () => {
          started.push(name);
          return never();
        },
      });
    await connectUsableMcpServers([slow("a"), slow("b")], { report: () => undefined, deadlineMs: 20 });
    expect(started).toEqual(["a", "b"]);
  });

  it("answers no tools, and says so once, when a connected server dies later in the turn", async () => {
    const lines: string[] = [];
    let up = true;
    const dying = server("dying", { listTools: async () => (up ? [{ name: "t" }] : refused()) });
    const [usable] = await connectUsableMcpServers([dying], { report: (line) => lines.push(line) });
    expect(await usable!.listTools()).toEqual([{ name: "t" }]);
    up = false;
    expect(await usable!.listTools()).toEqual([]);
    expect(await usable!.listTools()).toEqual([]);
    expect(lines).toEqual(['MCP server "dying" did not list its tools: refused (HTTP 410)']);
    up = true;
    expect(await usable!.listTools()).toEqual([{ name: "t" }]);
  });

  it("does not wait for a listing that never comes", async () => {
    const lines: string[] = [];
    const listTools = vi.fn(never);
    const [usable] = await connectUsableMcpServers([server("s", { listTools })], { report: (line) => lines.push(line), deadlineMs: 20 });
    expect(await usable!.listTools()).toEqual([]);
    expect(await usable!.listTools()).toEqual([]);
    expect(listTools).toHaveBeenCalledTimes(1); // not waited for twice
    expect(lines).toEqual(['MCP server "s" did not list its tools: no answer in time']);
  });

  it("works without any server", async () => {
    expect(await connectUsableMcpServers([])).toEqual([]);
  });
});

describe("mcpFailureKind", () => {
  const withCause = (message: string, code: string) => Object.assign(new TypeError(message), { cause: Object.assign(new Error("x"), { code }) });

  it.each<[string, unknown, string]>([
    ["a status on the error", Object.assign(new Error("gone"), { code: 410 }), "refused (HTTP 410)"],
    ["a status in the text", new Error("Error POSTing to endpoint: gone (HTTP 410)"), "refused (HTTP 410)"],
    ["401", Object.assign(new Error("x"), { status: 401 }), "not signed in or not allowed (HTTP 401)"],
    ["503", new Error("(HTTP 503)"), "server error (HTTP 503)"],
    ["no such address", withCause("fetch failed", "ENOTFOUND"), "address not found"],
    ["nobody there", withCause("fetch failed", "ECONNREFUSED"), "could not connect"],
    ["a certificate", withCause("fetch failed", "CERT_HAS_EXPIRED"), "certificate problem"],
    ["the SDK's own timeout", new Error("Version negotiation probe timed out after 5000ms"), "no answer in time"],
    ["our deadline", new McpDeadlineError("no answer within 20 ms"), "no answer in time"],
    ["not JSON", new SyntaxError("Unexpected token < in JSON at position 0"), "answer not understood"],
    ["fetch failed and nothing else", new TypeError("fetch failed"), "could not connect"],
    ["a string", "something", "other error"],
    ["nothing", undefined, "other error"],
  ])("%s", (_name, error, kind) => {
    expect(mcpFailureKind(error)).toBe(kind);
  });

  it("never repeats the error's own text", () => {
    const words = ["someone@example.com", "abcdef0123456789", "Authorization"];
    const text = `${words[2]}: Bearer ${words[1]} for ${words[0]}`;
    expect(mcpFailureKind(new Error(text))).toBe("other error");
    for (const prefix of ["(HTTP 400) ", "timed out ", "JSON "]) {
      const kind = mcpFailureKind(new Error(prefix + text));
      for (const word of words) expect(kind).not.toContain(word);
    }
  });
});
