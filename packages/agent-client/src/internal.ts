/**
 * `@guuey/agent-client/internal`: UNSUPPORTED. For `@guuey/chat` only; it may change or go in any release, without notice.
 * Build on `useAgentInvoke` (`@guuey/agent-client/react`).
 *
 * `useConversationInvoke` is `useAgentInvoke` without the turn's context (guuey#4016): its send takes no `turnContext`
 * and its result has no `turnContextDelivered`. One hook body serves both, so this is the same hook with one feature
 * left out, never a second way to send a context. A chat that never sends one (GuueyChat) builds on it, and its bundle
 * carries none of that feature's code.
 */
import type { SendOptions, UseAgentInvokeOptions, UseAgentInvokeReturn } from "./types.js";
import { useInvokeBody } from "./useAgentInvoke.js";

/** A send without a turn context: a `turnContext` key is a compile error, never a silent drop. */
export type ConversationSendOptions = Omit<SendOptions, "turnContext"> & { turnContext?: never };

/** `useAgentInvoke`'s result without the turn-context state, and its `send` without a turn context. */
export interface ConversationInvokeReturn extends Omit<UseAgentInvokeReturn, "send" | "turnContextDelivered"> {
  send: (input: string, opts?: ConversationSendOptions) => Promise<void>;
}

export function useConversationInvoke(opts: UseAgentInvokeOptions): ConversationInvokeReturn {
  return useInvokeBody(opts, null);
}
