// 失败回执：把一次请求失败翻成群里能读、管理员能照着排查的一段话。
//
// 「请稍后再试」对群成员和管理员都是死路：群成员不知道该不该重试，管理员拿到的转述里没有
// 任何可定位的信息，而日志躺在服务器上通常没人去翻。所以给一句「出了什么事、这边还能不能
// 自救」，再附上模型服务自己的原文（脱敏、压成一行、截断）。修复步骤不写进群——管理员看
// 原文就知道该动哪里，写出来只是刷屏。
//
// Pi 把 provider 的报错写在 assistant 消息的
// errorMessage 上，额度耗尽、key 失效、限流都长这样。
import { isContextOverflow, type AssistantMessage } from "@earendil-works/pi-ai";
import { redactSecrets } from "../lib/redact.ts";

/** 群聊里放不下 provider 动辄几千字的报文，原文只留够定位的一段。 */
const MAX_DETAIL_CHARS = 300;

const CONTEXT_OVERFLOW_HINT = "这次对话的内容太多，超出了模型能处理的长度。发送 /clear 开启新会话后，再发送你的问题。";

/** 模型请求以错误结束；`reason` 来自产生这条错误的 assistant 原消息，而不是报错文本。 */
export class ModelRequestError extends Error {
  constructor(message: string, readonly reason?: "context_overflow") {
    super(message);
    this.name = "ModelRequestError";
  }
}

/**
 * 本轮的失败。上下文溢出交给 Pi 的 isContextOverflow 判定：各家报文（例如 Z.AI 国内端点的
 * `Prompt exceeds max length`）由官方维护，这里不再复制正则；只认带这条错误的原消息，不拿文本拼一条。
 */
export function modelRequestError(errorMessage: string, messages: readonly unknown[], contextWindow?: number): ModelRequestError {
  const source = messages.findLast((message): message is AssistantMessage =>
    (message as AssistantMessage | undefined)?.role === "assistant" && (message as AssistantMessage).errorMessage === errorMessage);
  return new ModelRequestError(errorMessage, source && isContextOverflow(source, contextWindow) ? "context_overflow" : undefined);
}

/**
 * 不是模型报错、而是这次运行被结束的几种情况：本服务的时限检查（三种时限，以及重启后只知道“被时限检查中止”）、
 * 运行正常结束却没有任何回复、Durable 结束运行的两种原因（`pi.live.runFailure` 的 `interrupted` 与 `restart_limit`）。
 */
export type StopKind = "model_response_timeout" | "model_idle" | "task_timeout" | "watchdog_restart" | "no_reply" | "interrupted" | "restart_limit" | "turn_limit";

/** 运行被结束。结论按 `kind` 给出，不从报错文字里猜：文字是写给管理员看的原文，改了措辞也不影响结论。 */
export class RequestStopped extends Error {
  constructor(message: string, readonly kind: StopKind) {
    super(message);
    this.name = "RequestStopped";
  }
}

const STOP_HINTS: Record<StopKind, string> = {
  model_idle: "模型很久没有新的进展，这次先停下了。请把下面的任务编号发给管理员。",
  model_response_timeout: "模型这一步回答得太久，这次先停下了。请把下面的任务编号发给管理员。",
  task_timeout: "这次处理的时间超过了上限，先停下了。请把下面的任务编号发给管理员。",
  watchdog_restart: "这次处理超时被停下，服务也重启了一次。请再发一次问题；总是这样的话，把下面的任务编号发给管理员。",
  // 模型回答途中服务意外停止（崩溃、断电、被强行结束），次数超过了重试次数。
  interrupted: "回答到一半时服务意外停了，这次没有答完。请再发一次问题；总是这样的话请联系管理员。",
  // 生成任务连续 restartLimit 次被异常中断。
  restart_limit: "这个任务接连几次被意外打断，不再继续了。请再发一次问题；总是这样的话请联系管理员。",
  turn_limit: "这次处理涉及的工具调用轮次超过了上限，先停下了。请把任务拆小再试，或联系管理员调整上限。",
  no_reply: "模型这次没有给出回复。请再发一次问题；还是没有的话请联系管理员。",
};

// pi-ai 的 formatProviderError 会把状态码拼成 `429: <body>` 或 `<provider> (429): <body>`；
// 各家 SDK 自己的 message 则多是 `HTTP 401` / `403 status code (no body)` 这类写法。
const STATUS_PATTERNS: readonly RegExp[] = [
  /^\s*(?:[^\n()]{0,40}\()?(\d{3})\)?\s*:/,
  /\b(?:HTTP|status(?:\s*code)?)\s*[:=]?\s*(\d{3})\b/i,
  /\b(\d{3})\s+(?:status code|error\b)/i,
  /^\s*(?:[^\n:：()]{0,40}[:：]\s*)?([45]\d{2})\s+(?=[A-Za-z{["'])/,
];

/** 从报错原文里认出 HTTP 状态码；认不出返回 undefined。 @internal */
export function extractHttpStatus(raw: string): number | undefined {
  for (const pattern of STATUS_PATTERNS) {
    const match = raw.match(pattern);
    if (!match) continue;
    const status = Number(match[1]);
    if (status >= 100 && status <= 599) return status;
  }
  return undefined;
}

interface FailureRule {
  /** 报错原文特征。 */
  pattern?: RegExp;
  /** 命中的 HTTP 状态码。 */
  statuses?: readonly number[];
  /** 一句话结论：出了什么事，以及用户自己还能不能补救。 */
  hint: string;
}

// 顺序即优先级：特征更具体的排前面。窗口用尽和额度耗尽都必须排在限流之前——它们的响应
// 同样是 429、原文里同样带 rate_limit_exceeded，但「过一会儿再发一次」对要等几小时才重置
// 的窗口纯属误导。运行被结束的几种情况（时限、服务中断、空回复）不在这里：它们按 RequestStopped 的 kind 给结论。
const FAILURE_RULES: readonly FailureRule[] = [
  {
    // settings.json 是 Pi 存选型的地方，读坏了和 models.json 坏了一样属于配置问题。
    pattern: /models\.json|settings\.json|\bconfigure\b|未配置可用凭证/i,
    hint: "机器人的模型配置有问题，暂时无法回答，请联系管理员。",
  },
  {
    // 按时间窗口滚动的套餐上限（如「已达到 5 小时的使用上限」），要等到重置时刻才恢复。
    pattern:
      /(?:使用|用量|使用量)上限|已达到?[^。\n]{0,12}上限|usage limit|limit reached|\ballowance\b|(?:限额|额度|配额)[^。\n]{0,12}重置|will reset/i,
    hint: "模型服务的用量已达套餐上限，额度重置前无法继续回答，请联系管理员。",
  },
  {
    pattern:
      /insufficient[_ ]?(?:quota|balance|credits?)|out of (?:quota|credits?)|exceeded your current quota|no credits?\b|quota|余额不足|额度(?:已)?(?:用完|用尽|不足)|欠费|arrears|billing|payment required/i,
    statuses: [402],
    hint: "模型服务的额度或余额已经用完，请联系管理员。",
  },
  {
    pattern: /rate[_ ]?limit|too many requests|请求过于频繁|并发上限/i,
    statuses: [429],
    hint: "模型服务正在限流，过一会儿再发一次；总是这样的话请联系管理员。",
  },
  {
    pattern:
      /invalid[_ ]?api[_ ]?key|incorrect api key|invalid token|unauthorized|authentication|permission denied|forbidden|鉴权失败/i,
    statuses: [401, 403],
    hint: "机器人连接模型服务的密钥无效、已过期或权限不足，请联系管理员。",
  },
  {
    pattern: /model[^\n]{0,24}(?:not found|does not exist|不存在|未找到)|unknown model|no such model/i,
    statuses: [404],
    hint: "机器人当前配置的模型不可用，请联系管理员。",
  },
  {
    pattern:
      /context[_ ]?length|maximum context|context window|too many tokens|prompt is too long|上下文(?:过长|超限)/i,
    hint: CONTEXT_OVERFLOW_HINT,
  },
  {
    pattern:
      /etimedout|econnreset|econnrefused|enotfound|eai_again|socket hang up|fetch failed|network error|连接失败/i,
    hint: "机器人连不上模型服务（网络不通或超时），请联系管理员。",
  },
  {
    pattern: /timed?\s?out|timeout|超时/i,
    hint: "这次处理超时了，原因还不清楚。请把这条消息转给管理员。",
  },
  {
    statuses: [500, 502, 503, 504, 520, 524, 525, 529],
    hint: "模型服务暂时出了故障或者太忙，过几分钟再发一次问题；总是这样的话请联系管理员。",
  },
];

const FALLBACK_HINT = "原因还不清楚，请把这条消息和下面的错误信息一起转给管理员。";

// 报错原文里的重置时刻。有它才知道是「等一分钟」还是「等三小时」，可它埋在原文中段，
// 而群里真正会被读的只有结论那一行，所以单独拎出来。
// 时刻往往紧贴着 JSON 的引号和括号，字符类必须把它们排除掉，否则会把 `"}}` 一起念出来。
const RESET_PATTERNS: readonly { pattern: RegExp; relative?: boolean }[] = [
  { pattern: /(?:限额|额度|配额|用量)[^。\n"'{})\]]{0,8}将?在\s*([^。\n"'{})\]]{4,40}?)\s*(?:才|后)?重置/ },
  { pattern: /\breset(?:s|ting)?\s+(?:at|on)\s+((?:(?!\.(?:\s|$))[^\n"'{},)\]]){4,40})/i },
  // 「resets in 2 hours」给的是时长而非时刻，补个「后」才通顺。
  { pattern: /\breset(?:s|ting)?\s+in\s+((?:(?!\.(?:\s|$))[^\n"'{},)\]]){2,20})/i, relative: true },
];

/** 报错原文里写明的额度重置时刻；没写返回 undefined。 @internal */
export function extractResetMoment(raw: string): string | undefined {
  for (const { pattern, relative } of RESET_PATTERNS) {
    const moment = raw.match(pattern)?.[1]?.trim().replace(/[.。;；]+$/u, "");
    if (moment) return relative ? `${moment} 后` : moment;
  }
  return undefined;
}

function classifyFailure(raw: string, status: number | undefined): string {
  for (const rule of FAILURE_RULES) {
    if (rule.pattern?.test(raw)) return rule.hint;
    if (status !== undefined && rule.statuses?.includes(status)) return rule.hint;
  }
  return FALLBACK_HINT;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  return String(error);
}

const TUI_LOGIN_GUIDANCE = /\b(?:please\s+)?(?:run|use)\s+[`'"]?\/login[`'"]?(?:\s+to\s+[^.!?"'}\n]+)?[.!?]?/gi;

/** 脱敏、压成一行并截断后的报错原文；没有可展示内容时返回空串。 */
function formatDetail(raw: string): string {
  const flat = redactSecrets(raw)
    .replace(/\s+/gu, " ")
    .replace(TUI_LOGIN_GUIDANCE, "请联系管理员在控制台更新凭证。")
    .trim();
  if (!flat) return "";
  return flat.length > MAX_DETAIL_CHARS
    ? `${flat.slice(0, MAX_DETAIL_CHARS)}…（已截断）`
    : flat;
}

/** 群里那条失败回执的正文：一句能照着动手的结论 + 报错原文。 */
export function describeRequestFailure(error: unknown): string {
  const raw = errorText(error);
  const stopped = error instanceof RequestStopped;
  const hint = stopped ? STOP_HINTS[error.kind]
    : error instanceof ModelRequestError && error.reason === "context_overflow" ? CONTEXT_OVERFLOW_HINT : classifyFailure(raw, extractHttpStatus(raw));
  const reset = stopped ? undefined : extractResetMoment(raw);
  const detail = formatDetail(raw);
  const lines = ["⚠️ 抱歉，这次没有处理成功。", hint];
  if (reset) lines.push(`额度将在 ${reset} 重置。`);
  if (detail) lines.push(`错误信息：${detail}`);
  return lines.join("\n");
}
