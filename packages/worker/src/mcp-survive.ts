/**
 * One MCP server that cannot be used costs its own tools, never the turn.
 *
 * For a worker whose SDK takes connected servers and lists their tools before
 * each model round (the OpenAI Agents SDK): connect them with
 * {@link connectUsableMcpServers} and give the agent only what it returns.
 */

/** How long one server may take to connect, or to list its tools, before the turn goes on without it. */
export const MCP_SERVER_DEADLINE_MS = 30_000;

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

/**
 * What went wrong with a server, in fixed words plus the HTTP status when there
 * is one: `no answer in time`, `refused (HTTP 410)`, … The error's own text is
 * read to choose the words and is never repeated.
 */
export function mcpFailureKind(error: unknown): string {
  let text = "";
  let status: number | undefined;
  for (let at: unknown = error, depth = 0; at !== undefined && at !== null && depth < 5; depth += 1) {
    if (at instanceof McpDeadlineError) return "no answer in time";
    if (typeof at !== "object") {
      text += ` ${String(at)}`;
      break;
    }
    if ("message" in at) text += ` ${String(at.message)}`;
    for (const key of ["code", "status", "statusCode"] as const) {
      const value: unknown = Reflect.get(at, key);
      if (typeof value === "string") text += ` ${value}`;
      if (typeof value === "number" && isHttpError(value)) status ??= value;
    }
    at = "cause" in at ? at.cause : undefined;
  }
  const written = Number(/\bHTTP (\d{3})\b/.exec(text)?.[1]);
  if (isHttpError(written)) status ??= written;
  if (status !== undefined) {
    const kind = status === 401 || status === 403 ? "not signed in or not allowed" : status >= 500 ? "server error" : "refused";
    return `${kind} (HTTP ${String(status)})`;
  }
  return FAILURE_KINDS.find(([pattern]) => pattern.test(text))?.[1] ?? "other error";
}

function isHttpError(status: number): boolean {
  return Number.isInteger(status) && status >= 400 && status <= 599;
}

const FAILURE_KINDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/ENOTFOUND|EAI_AGAIN|getaddrinfo/i, "address not found"],
  [/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|bad port|unable to connect/i, "could not connect"],
  [/certificate|\bCERT_|self.signed|ERR_TLS/i, "certificate problem"],
  [/timed? ?out|ETIMEDOUT|-32001/i, "no answer in time"],
  [/unauthori[sz]ed|needs.auth|forbidden/i, "not signed in or not allowed"],
  [/JSON|content.type|protocol version|not supported/i, "answer not understood"],
  [/fetch failed/i, "could not connect"],
];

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
        report(`MCP server "${server.name}" not connected: ${mcpFailureKind(error)}`);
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
      if (!reported) report(`MCP server "${server.name}" did not list its tools: ${mcpFailureKind(error)}`);
      reported = true;
      silent = error instanceof McpDeadlineError;
      return [];
    }
  };
}
