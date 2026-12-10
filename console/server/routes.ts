// Shapes shared by the server and the API modules: a route gets the session and the parsed body, and answers a JSON
// value or throws an ApiProblem. Bot and audit failures map to the page's error codes here.
import type { ApiErrorCode, SessionView } from "../ui/src/contract.ts";
import { redactSecrets } from "../../src/lib/redact.ts";
import { AuditUnavailable } from "./audit.ts";
import { BotOffline, BotReadError } from "./bot.ts";

/** Redact credentials and mask Chinese mobile numbers in operator-facing text and audit notes. */
export const redactText = (value: unknown, empty = ""): string =>
  redactSecrets(String(value ?? empty)).replace(/\b1[3-9]\d{9}\b/g, number => `${number.slice(0, 3)}****${number.slice(-4)}`);

export interface RouteContext {
  session: SessionView;
  body: unknown;
  /** Aborts when the page goes away (the connection closes). */
  signal: AbortSignal;
  request?: Request;
  params?: Record<string, string>;
  /** Long-lived streams must recheck without renewing the idle deadline. */
  sessionAlive?: () => boolean;
}

export interface Route {
  run(context: RouteContext): Promise<unknown>;
  /** Allowed to take longer than the server's idle timeout; a number supplies the route's seconds. */
  slow?: boolean | number;
  /** Authenticated streaming upload; the route enforces a declared byte limit before writing. */
  raw?: boolean;
  /** A larger JSON body than the server's default, for a route whose own limits allow more. */
  maxBody?: number;
}

export class ApiProblem extends Error {
  override name = "ApiProblem";
  constructor(readonly status: number, readonly code: ApiErrorCode, message: string) { super(message); }
}

export const input = (message: string): never => { throw new ApiProblem(400, "input", message); };

const BOT_CODES: Record<string, [number, ApiErrorCode, string?]> = {
  SpaceChanged: [409, "space-changed", "会话库已更换（例如清空全部后重建），请重新打开这个空间"],
  SpaceAbsent: [404, "space-absent", "这个会话空间已不存在"],
  ReadBusy: [429, "busy", "机器人正忙于其他读取，请稍后重试"],
  ReadLimit: [413, "too-large"],
  ReadExpired: [504, "timeout", "读取超过期限，请稍后重试"],
  TimeoutError: [504, "timeout"],
  ReadRequestError: [400, "input"],
  TakeoverRefused: [409, "input"],
};

/**
 * The page's answer for a failure, or the error itself when it is the console's own (the server reports it as internal).
 * `clean` rewrites a message that may name members (the bot's own text) before it leaves the host.
 */
export function problemOf(error: unknown, clean: (text: string) => string = text => text): unknown {
  if (error instanceof ApiProblem) return error;
  if (error instanceof BotOffline) return new ApiProblem(503, "bot-offline", error.message);
  if (error instanceof AuditUnavailable) return new ApiProblem(503, "audit", `${error.message}，未执行这次操作`);
  if (error instanceof BotReadError) {
    const [status, code, text] = BOT_CODES[error.code] ?? [502, "bot-error" as const];
    return new ApiProblem(status, code, text ?? clean(error.message));
  }
  return error;
}

/** Shared slow-route error boundary that preserves aborts, `ApiProblem`, bot errors and `AuditUnavailable`. */
export function wrapRoute(run: Route["run"], toMessage: (error: unknown) => string, options: Omit<Route, "run"> = { slow: true }): Route {
  return {
    ...options,
    run: async context => {
      try { return await run(context); }
      catch (error) {
        if (context.signal.aborted) throw error;
        const mapped = problemOf(error);
        if (mapped instanceof ApiProblem) throw mapped;
        throw new ApiProblem(409, "input", toMessage(error));
      }
    },
  };
}
