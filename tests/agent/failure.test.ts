import { redactSecrets } from "../../src/lib/redact.ts";
import { describe, expect, test } from "bun:test";
import {
  describeRequestFailure,
  extractHttpStatus,
  extractResetMoment,
  RequestStopped,
} from "../../src/agent/failure.ts";

describe("请求失败回执", () => {
  test("时限检查的中止原因随重启丢失时，仍说明是超过时限并带任务编号", () => {
    const reply = describeRequestFailure(new RequestStopped("时限检查已中止本次运行，服务随后重启（任务：abcd1234）", "watchdog_restart"));
    expect(reply).toContain("超时被停下");
    expect(reply).toContain("abcd1234");
    expect(reply).not.toContain("原因还不清楚");
  });
  test("额度用尽给出续费/换模型的结论，并附带 provider 原文", () => {
    const reply = describeRequestFailure(
      new Error(
        '模型未返回回复：429: {"error":{"message":"You exceeded your current quota","type":"insufficient_quota"}}'
      )
    );
    expect(reply).toContain("额度或余额已经用完");
    expect(reply).toContain("请联系管理员");
    expect(reply).toContain("错误信息：模型未返回回复：429:");
    expect(reply).toContain("insufficient_quota");
    // 额度耗尽也是 429，但「稍后再试」对它没有意义。
    expect(reply).not.toContain("正在限流");
  });

  test("套餐时间窗口用尽不当成限流，并把重置时刻提到结论里", () => {
    // 生产实例的原话：原文带 rate_limit_exceeded，但要等三小时，「稍等片刻」是误导。
    const reply = describeRequestFailure(
      new Error(
        "模型未返回回复：rate_limit_exceeded: 已达到 5 小时的使用上限。您的限额将在 2026-09-03 14:23:08 重置。[202609031203293d294c5d19c24baa]"
      )
    );
    expect(reply).toContain("用量已达套餐上限");
    expect(reply).toContain("额度将在 2026-09-03 14:23:08 重置。");
    expect(reply).not.toContain("稍等片刻");
    // 排查用的请求 id 留在原文里。
    expect(reply).toContain("[202609031203293d294c5d19c24baa]");
  });

  test("英文 usage limit 同样归到窗口用尽，时刻不带 JSON 尾巴", () => {
    const reply = describeRequestFailure(
      new Error('429: {"error":{"message":"Usage limit reached, resets at 2026-09-03T06:23:08Z"}}')
    );
    expect(reply).toContain("用量已达套餐上限");
    expect(reply).toContain("额度将在 2026-09-03T06:23:08Z 重置。");
  });

  test("纯限流与额度耗尽区分开", () => {
    const reply = describeRequestFailure(
      new Error('模型未返回回复：429: {"error":{"message":"Rate limit exceeded, retry later"}}')
    );
    expect(reply).toContain("正在限流");
    expect(reply).not.toContain("额度或余额已经用完");
  });

  test("凭证失效指向 configure，且不把 key 带进群", () => {
    const reply = describeRequestFailure(
      new Error(
        '401: {"error":{"message":"Incorrect API key provided: sk-abcdef1234567890"}} (api_key=sk-abcdef1234567890)'
      )
    );
    expect(reply).toContain("密钥无效");
    expect(reply).not.toContain("abcdef1234567890");
  });

  test("模型服务 5xx 说明会自行恢复", () => {
    const reply = describeRequestFailure(new Error("模型未返回回复：zai (503): upstream overloaded"));
    expect(reply).toContain("故障或者太忙");
    for (const status of [520, 524, 525]) {
      expect(describeRequestFailure(new Error(`HTTP ${status}: origin handshake failed`))).toContain("故障或者太忙");
    }
  });

  test("网络不通归到出网检查而不是模型侧", () => {
    const reply = describeRequestFailure(
      new Error("模型未返回回复：fetch failed: connect ETIMEDOUT 1.2.3.4:443")
    );
    expect(reply).toContain("连不上模型服务");
  });

  test("generic and whole-task timeouts do not claim the model is unreachable", () => {
    const generic = describeRequestFailure(new Error("The operation timed out."));
    expect(generic).toContain("原因还不清楚");
    expect(generic).not.toContain("连不上模型服务");
    const deadline = describeRequestFailure(new RequestStopped("任务总时限 1200 秒已到（阶段：压缩会话历史；任务：abcd1234）", "task_timeout"));
    expect(deadline).toContain("时间超过了上限");
    expect(deadline).toContain("abcd1234");
    expect(deadline).not.toContain("连不上模型服务");
  });

  test("model inactivity explains the early stop and retains the task ID", () => {
    const reply = describeRequestFailure(new RequestStopped("模型连续 180 秒无有效进展（阶段：接收模型输出；任务：555d838a）", "model_idle"));
    expect(reply).toContain("模型很久没有新的进展");
    expect(reply).toContain("这次先停下了");
    expect(reply).toContain("任务：555d838a");
    expect(reply).not.toContain("连不上模型服务");
    expect(reply).not.toContain("时间超过了上限");
  });

  test("model response deadline is distinct from inactivity and whole-task timeout", () => {
    const reply = describeRequestFailure(new RequestStopped("单次模型响应时限 600 秒已到（阶段：接收模型输出；任务：e78cd520）", "model_response_timeout"));
    expect(reply).toContain("模型这一步回答得太久");
    expect(reply).toContain("任务：e78cd520");
    expect(reply).not.toContain("连不上模型服务");
    expect(reply).not.toContain("没有产生新的有效内容");
    expect(reply).not.toContain("时间超过了上限");
  });

  test("上下文超限提示用户自己 /clear", () => {
    const reply = describeRequestFailure(
      new Error("模型未返回回复：400: This model's maximum context length is 128000 tokens")
    );
    expect(reply).toContain("/clear");
  });

  test("模型 id 失效指向 models.json 核对", () => {
    const reply = describeRequestFailure(
      new Error('模型未返回回复：404: {"error":{"message":"The model `glm-x` does not exist"}}')
    );
    expect(reply).toContain("当前配置的模型不可用");
  });

  test("配置缺失优先于状态码分类", () => {
    for (const message of [
      "无法读取 data/config/models.json。请先生成 AI 配置：运行 bun run configure",
      // Pi 存选型的文件读坏了，同样是配置问题，不该落到通用提示上。
      "data/runtime/pi/settings.json: JSON Parse error: Expected '}'",
      "provider zai 未配置可用凭证，请重新配置模型（控制台「模型」或 model-configure；本地开发运行 bun run configure）",
    ]) {
      expect(describeRequestFailure(new Error(message))).toContain("模型配置有问题");
    }
  });

  test("没有任何线索的空回复单独描述，可直接重发", () => {
    const reply = describeRequestFailure(new RequestStopped("Pi 未返回回复", "no_reply"));
    expect(reply).toContain("模型这次没有给出回复");
    expect(reply).toContain("错误信息：Pi 未返回回复");
  });

  test("运行被结束的结论只按原因给出：别处的报错里出现同样的字眼不算，Durable 的两种原因不靠英文原文", () => {
    // 收尾配置的报错里也有“任务总时限”，模型报文里也可能有“未返回回复”：都不是这次运行超时或空回复。
    const config = describeRequestFailure(new Error("收尾配置无效：收尾时间须小于任务总时限的一半"));
    expect(config).not.toContain("时间超过了上限");
    expect(describeRequestFailure(new Error("上游网关：模型未返回回复"))).toContain("原因还不清楚");
    const interrupted = describeRequestFailure(new RequestStopped("The run ended: the wording here may change with Durable", "interrupted"));
    expect(interrupted).toContain("回答到一半时服务意外停了");
    expect(interrupted).toContain("错误信息：The run ended");
    expect(describeRequestFailure(new RequestStopped("cut off 3 times", "restart_limit"))).toContain("接连几次被意外打断");
    // 没有原因的同一段英文按普通报错处理。
    expect(describeRequestFailure(new Error("The host stopped while the model was answering, on attempt 2"))).toContain("原因还不清楚");
  });

  test("认不出的失败保留原文并要求转给管理员", () => {
    const reply = describeRequestFailure(new Error("something went sideways"));
    expect(reply).toContain("原因还不清楚");
    expect(reply).toContain("错误信息：something went sideways");
  });

  test("非 Error 抛出物也能生成回执", () => {
    expect(describeRequestFailure("boom")).toContain("错误信息：boom");
    expect(describeRequestFailure(undefined)).toContain("⚠️");
  });

  test("无冒号 429 与 monthly allowance 归为套餐上限并干净提取重置时长", () => {
    const raw = "429 You've reached your monthly Google AI Ultra allowance (resets in 12d 4h). Use a Gemini API key";
    expect(extractHttpStatus(raw)).toBe(429);
    expect(extractResetMoment(raw)).toBe("12d 4h 后");
    const reply = describeRequestFailure(new Error(raw));
    expect(reply).toContain("用量已达套餐上限");
    expect(reply).toContain("\n额度将在 12d 4h 后 重置。\n");
    expect(describeRequestFailure(new Error("allowance reached"))).toContain("用量已达套餐上限");
    expect(extractHttpStatus("模型未返回回复：503 Service Unavailable")).toBe(503);
    expect(extractHttpStatus("任务总时限：500 秒")).toBeUndefined();
  });

  test("configured 等派生词不误判为机器人模型配置问题", () => {
    const reply = describeRequestFailure(new Error("No endpoint configured for this request"));
    expect(reply).not.toContain("模型配置有问题");
    expect(reply).toContain("原因还不清楚");
  });

  test("RequestStopped 不附加额度重置提示行", () => {
    const reply = describeRequestFailure(new RequestStopped("任务已中止 (resets in 12d 4h)", "task_timeout"));
    expect(reply).toContain("时间超过了上限");
    expect(reply).not.toContain("额度将在");
  });

  test("改写上游 /login TUI 引导，不要求群成员执行 /login", () => {
    const reply = describeRequestFailure(new Error("401: OAuth token expired. Run /login to sign in again."));
    expect(reply).toContain("密钥无效");
    expect(reply).not.toContain("/login");
    expect(reply).toContain("控制台");
    expect(describeRequestFailure(new Error("Please run `/login` to re-authenticate!"))).not.toContain("/login");
    expect(describeRequestFailure(new Error("see https://example.com/login for status"))).toContain("https://example.com/login");
  });

  test("原文压成一行并截断，不刷屏", () => {
    const reply = describeRequestFailure(new Error(`超长报文\n${"报文".repeat(400)}`));
    expect(reply).toContain("（已截断）");
    expect(reply).not.toContain("\n超长报文");
    expect(reply.length).toBeLessThan(600);
  });
});

describe("状态码识别", () => {
  test("覆盖 pi-ai 与各家 SDK 的常见写法", () => {
    expect(extractHttpStatus('429: {"error":"x"}')).toBe(429);
    expect(extractHttpStatus("zai (402): no balance")).toBe(402);
    expect(extractHttpStatus("Request failed with HTTP 503")).toBe(503);
    expect(extractHttpStatus("403 status code (no body)")).toBe(403);
    expect(extractHttpStatus("statusCode: 401")).toBe(401);
    expect(extractHttpStatus("no status here")).toBeUndefined();
    // 正文里的普通数字不能被当成状态码。
    expect(extractHttpStatus("used 429000 tokens")).toBeUndefined();
  });
});

describe("重置时刻识别", () => {
  test("认出中英文写法，相对时长补「后」", () => {
    expect(extractResetMoment("您的限额将在 2026-09-03 14:23:08 重置。")).toBe(
      "2026-09-03 14:23:08"
    );
    expect(extractResetMoment('resets at 2026-09-03T06:23:08Z"}}')).toBe("2026-09-03T06:23:08Z");
    expect(extractResetMoment("Your limit resets in 2 hours.")).toBe("2 hours 后");
    expect(extractResetMoment("resets in 12d 4h). Use a Gemini API key")).toBe("12d 4h 后");
    expect(extractResetMoment("resets in 12d 4h]. Next")).toBe("12d 4h 后");
    expect(extractResetMoment("resets in 1.5 hours. Try later")).toBe("1.5 hours 后");
    expect(extractResetMoment("resets at 2026-09-03T06:23:08.123Z). Next")).toBe("2026-09-03T06:23:08.123Z");
  });

  test("没写重置时刻就不编", () => {
    expect(extractResetMoment("Rate limit exceeded, retry later")).toBeUndefined();
  });
});

describe("凭据脱敏", () => {
  test.each(["sk-", "pk-", "ghp-", "ghp_", "github_pat_", "xoxb-", "hf-", "hf_"])("redacts standalone %s credentials in group failure replies", prefix => {
    const token = prefix + "fixtureSecret123456";
    expect(redactSecrets(`rejected (${token}), retry later`)).toBe(`rejected (${prefix}***), retry later`);
    const reply = describeRequestFailure(new Error(`401: rejected ${token}`));
    expect(reply).toContain("密钥无效");
    expect(reply).not.toContain("fixtureSecret123456");
  });

  test("抹掉 key、Bearer 与 URL 参数", () => {
    expect(redactSecrets("key sk-live-abcdef123456")).toBe("key sk-***");
    expect(redactSecrets("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9")).toContain("Bearer ***");
    expect(redactSecrets('{"api_key":"9f8e7d6c5b4a"}')).toBe('{"api_key":"***"}');
    expect(redactSecrets("https://example.com/send?key=abc123&type=text")).toBe(
      "https://example.com/send?key=***&type=text"
    );
  });

  test("不动普通报错文本", () => {
    const text = "You exceeded your current quota, please check your plan";
    expect(redactSecrets(text)).toBe(text);
  });
});
