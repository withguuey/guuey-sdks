/**
 * One MCP server that cannot be used costs its own tools, never the turn.
 *
 * For a worker whose SDK takes connected servers and lists their tools before
 * each model round (the OpenAI Agents SDK): connect them with
 * {@link connectUsableMcpServers} and give the agent only what it returns.
 */

/** How long one server may take to connect, or to list its tools, before the turn goes on without it. */
export const MCP_SERVER_DEADLINE_MS = 30_000;

const REASON_MAX_CHARS = 200;

/** The part of an MCP server client the functions here use. */
export interface UsableMcpServer<Tool> {
  readonly name: string;
  connect(): Promise<void>;
  close(): Promise<void>;
  listTools(): Promise<Tool[]>;
}

export interface UsableMcpServersOptions {
  /** Receives one line per problem. Default: `[guuey] <line>` on stderr. */
  report?: (line: string) => void;
  deadlineMs?: number;
}

/** An error as one short line without addresses: a server's URL can be a capability, and its answer can be any text. */
export function mcpFailureReason(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<address>").replace(/\s+/g, " ").trim();
  return text.length <= REASON_MAX_CHARS ? text : `${text.slice(0, REASON_MAX_CHARS)}…`;
}

/** A server gave no answer in time. */
export class McpDeadlineError extends Error {}

/** `work`, or an {@link McpDeadlineError} once `deadlineMs` has passed. */
export async function withMcpDeadline<T>(work: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new McpDeadlineError(`no answer within ${String(deadlineMs)} ms`)), deadlineMs);
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Connect every server at once and return the ones that connected, in order.
 * A server that fails is closed, reported and left out. On those returned, a
 * later `listTools` that fails answers an empty list and is reported once, so a
 * server that dies in the middle of a turn costs only its own tools too. One
 * that did not answer in time is not waited for again.
 */
export async function connectUsableMcpServers<Tool, Server extends UsableMcpServer<Tool>>(
  servers: readonly Server[],
  options: UsableMcpServersOptions = {},
): Promise<Server[]> {
  const report = options.report ?? ((line: string) => void process.stderr.write(`[guuey] ${line}\n`));
  const deadlineMs = options.deadlineMs ?? MCP_SERVER_DEADLINE_MS;
  const connected = await Promise.all(
    servers.map(async (server) => {
      try {
        await withMcpDeadline(server.connect(), deadlineMs);
        surviveListing(server, report, deadlineMs);
        return true;
      } catch (error) {
        report(`MCP server "${server.name}" not connected: ${mcpFailureReason(error)}`);
        // Never awaited: a server that does not answer may not answer a close either.
        // Inside an async function, so a close that throws at once is caught like one that rejects.
        void (async () => server.close())().catch(() => undefined);
        return false;
      }
    }),
  );
  return servers.filter((_server, index) => connected[index]);
}

function surviveListing<Tool>(server: UsableMcpServer<Tool>, report: (line: string) => void, deadlineMs: number): void {
  const list = server.listTools.bind(server);
  let reported = false;
  let silent = false;
  server.listTools = async () => {
    if (silent) return [];
    try {
      return await withMcpDeadline(list(), deadlineMs);
    } catch (error) {
      if (!reported) report(`MCP server "${server.name}" did not list its tools: ${mcpFailureReason(error)}`);
      reported = true;
      silent = error instanceof McpDeadlineError;
      return [];
    }
  };
}
