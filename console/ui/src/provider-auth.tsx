/** @jsxImportSource preact */
// Built-in provider credential control and generic Pi AuthInteraction modal.
// Saves API keys and completes OAuth / multi-step logins straight into Pi's official data/runtime/pi/auth.json
// without hardcoding provider-specific OAuth steps or keeping raw credentials in component state after submission.
import { useEffect, useRef, useState } from "preact/hooks";
import { api, loginGeneration, reportSessionLost } from "./api.ts";
import { Icon } from "./icons.tsx";
import { Banner, Chip, Countdown, Dialog, EmptyState, Field, Row, Segmented, Spinner } from "./ui.tsx";

export interface CatalogProvider {
  id: string;
  name?: string;
  apiKey?: boolean;
  apiKeyLogin?: boolean;
  oauth?: { name: string; loginLabel?: string; signedInLabel?: string; subscription?: boolean };
}

export type AuthMap = Record<string, "api_key" | "oauth">;

type AuthEvent =
  | { type: "auth_url"; url: string; instructions?: string }
  | { type: "device_code"; userCode: string; verificationUri: string; expiresInSeconds?: number }
  | { type: "info"; message: string; links?: { url: string; label?: string }[] }
  | { type: "progress"; message: string };

type AuthPrompt =
  | { type: "text" | "secret" | "manual_code"; message: string; placeholder?: string }
  | { type: "select"; message: string; options: { id: string; label: string; description?: string }[] };

type AuthStreamFrame =
  | { type: "event"; event: AuthEvent }
  | { type: "prompt"; id: number; prompt: AuthPrompt }
  | { type: "prompt_cleared"; id: number }
  | { type: "done"; provider: string; authType: "oauth" | "api_key"; label: string; credentials?: AuthMap }
  | { type: "error"; message: string };

interface LoginState {
  id: string | null;
  type: "oauth" | "api_key";
  authUrl: { url: string; instructions?: string } | null;
  deviceCode: { userCode: string; verificationUri: string; totalMs?: number; expiresAt?: number } | null;
  infos: { message: string; links?: { url: string; label?: string }[] }[];
  progress: string;
  prompt: { id: number; prompt: AuthPrompt } | null;
  reply: string;
  submitting: boolean;
  promptError: string;
  doneLabel: string | null;
  error: string;
}

const emptyLogin = (type: "oauth" | "api_key"): LoginState => ({
  id: null, type, authUrl: null, deviceCode: null, infos: [], progress: "正在连接官方登录流程…",
  prompt: null, reply: "", submitting: false, promptError: "", doneLabel: null, error: "",
});

/** Accept only HTTPS links returned by the host helper (no literal URL scheme in the bundle). */
function safeHttps(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.href : undefined;
  } catch { return undefined; }
}

const errorText = (value: unknown) => value instanceof Error ? value.message : String(value);

async function copyText(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch { return false; }
}

async function readAuthEvents(id: string, signal: AbortSignal, onFrame: (frame: AuthStreamFrame) => void): Promise<void> {
  const sentIn = loginGeneration();
  const idle = new AbortController();
  let timer = setTimeout(() => idle.abort(), 30_000);
  const heard = () => { clearTimeout(timer); timer = setTimeout(() => idle.abort(), 30_000); };
  try {
    const response = await fetch(`/api/configuration/auth/${id}/events`, {
      credentials: "same-origin", cache: "no-store", redirect: "error",
      headers: { "X-Console-Request": "1" },
      signal: AbortSignal.any([signal, idle.signal]),
    });
    if (response.status === 401) reportSessionLost(sentIn);
    if (!response.ok || !response.body) throw new Error(`登录事件连接失败（HTTP ${response.status}）`);
    heard();
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffer = "";
    idle.signal.addEventListener("abort", () => { void reader.cancel().catch(() => {}); }, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        heard();
        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = frame.split("\n").find(line => line.startsWith("data: "));
          if (!frame.includes("event: auth\n") || !data) continue;
          onFrame(JSON.parse(data.slice(6)) as AuthStreamFrame);
        }
      }
    } finally { reader.releaseLock(); }
  } catch (error) {
    if (signal.aborted) return;
    throw idle.signal.aborted ? new Error("登录连接长时间无响应，请重新发起") : error;
  } finally { clearTimeout(timer); }
}

export function ProviderAuthControl({
  providerId, meta, storedType, legacyModelsKey, disabled, onChanged,
}: {
  providerId: string;
  meta?: CatalogProvider;
  storedType?: "api_key" | "oauth";
  legacyModelsKey: boolean;
  disabled?: boolean;
  onChanged(credentials: AuthMap): void;
}) {
  const supportsOAuth = !!meta?.oauth;
  const supportsApiKey = meta ? meta.apiKey === true : true;
  const preferredMethod = (): "api_key" | "oauth" => storedType === "oauth" && supportsOAuth
    ? "oauth" : !supportsApiKey && supportsOAuth ? "oauth" : "api_key";

  const [method, setMethod] = useState<"api_key" | "oauth">(preferredMethod);
  const [keyInput, setKeyInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const [copyError, setCopyError] = useState("");
  const [login, setLogin] = useState<LoginState | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const streamAbort = useRef<AbortController | null>(null);
  const activeLoginId = useRef<string | null>(null);
  const runSeq = useRef(0);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const promptInput = useRef<HTMLInputElement>(null);

  const sendCancel = (id: string) => {
    void api("/api/configuration/auth/respond", { method: "POST", body: { id, cancel: true }, quiet: true }).catch(() => {});
  };

  const cancelActive = (notifyServer: boolean) => {
    runSeq.current++;
    streamAbort.current?.abort();
    streamAbort.current = null;
    const id = activeLoginId.current;
    activeLoginId.current = null;
    if (notifyServer && id) sendCancel(id);
  };

  useEffect(() => () => { clearTimeout(copyTimer.current); cancelActive(true); }, []);
  useEffect(() => {
    clearTimeout(copyTimer.current);
    cancelActive(true);
    setSaving(false);
    setLogin(null);
    setKeyInput("");
    setError("");
    setNotice("");
    setCopied("");
    setCopyError("");
    setMethod(preferredMethod());
  }, [providerId, supportsOAuth, supportsApiKey]);

  useEffect(() => {
    if (login?.prompt && login.prompt.prompt.type !== "select") promptInput.current?.focus();
  }, [login?.id, login?.prompt?.id]);

  useEffect(() => {
    if (!login?.deviceCode?.expiresAt || login.doneLabel || login.error) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [login?.deviceCode?.expiresAt, login?.doneLabel, login?.error]);

  const markCopied = (tag: string) => {
    clearTimeout(copyTimer.current);
    setCopyError("");
    setCopied(tag);
    copyTimer.current = setTimeout(() => setCopied(current => current === tag ? "" : current), 2000);
  };

  const copyAndReport = async (text: string, tag: string) => {
    const seq = runSeq.current;
    const ok = await copyText(text);
    if (seq !== runSeq.current) return;
    if (ok) markCopied(tag);
    else {
      clearTimeout(copyTimer.current);
      setCopied("");
      setCopyError("未能自动复制到剪贴板，请手动选中复制。");
    }
  };

  const trimmedProvider = providerId.trim();

  const saveKey = async () => {
    const value = keyInput.trim();
    if (!trimmedProvider || !value || saving || disabled) return;
    const seq = ++runSeq.current;
    setSaving(true); setError(""); setNotice("");
    try {
      const result = await api<{ status: "done"; credentials?: AuthMap; label: string }>("/api/configuration/auth/start", {
        method: "POST", intent: true, timeoutMs: 35_000,
        body: { provider: trimmedProvider, type: "api_key", key: value },
      });
      if (seq !== runSeq.current) return;
      setKeyInput("");
      setNotice("API 密钥已立即写入 data/runtime/pi/auth.json。若仅更新当前正在使用的服务商凭据，无需重启即可在下一次请求生效。");
      if (result.credentials) onChanged(result.credentials);
    } catch (caught) { if (seq === runSeq.current) setError(errorText(caught)); }
    finally { if (seq === runSeq.current) setSaving(false); }
  };

  const logout = async () => {
    if (!trimmedProvider || saving || disabled) return;
    const seq = ++runSeq.current;
    const wasOAuth = storedType === "oauth";
    setSaving(true); setError(""); setNotice("");
    try {
      const result = await api<{ ok: true; credentials?: AuthMap }>("/api/configuration/auth/logout", {
        method: "POST", intent: true, timeoutMs: 35_000,
        body: { provider: trimmedProvider },
      });
      if (seq !== runSeq.current) return;
      setNotice(wasOAuth ? "已退出账号并从 auth.json 移除 OAuth 令牌。" : "已从 auth.json 移除该服务商 API 密钥。");
      if (result.credentials) onChanged(result.credentials);
    } catch (caught) { if (seq === runSeq.current) setError(errorText(caught)); }
    finally { if (seq === runSeq.current) setSaving(false); }
  };

  const applyFrame = (frame: AuthStreamFrame) => {
    if (frame.type === "event") {
      const event = frame.event;
      setLogin(prev => {
        if (!prev) return prev;
        if (event.type === "auth_url") return { ...prev, authUrl: { url: event.url, instructions: event.instructions }, progress: "" };
        if (event.type === "device_code") {
          const totalMs = event.expiresInSeconds ? event.expiresInSeconds * 1000 : undefined;
          return {
            ...prev,
            deviceCode: { userCode: event.userCode, verificationUri: event.verificationUri, totalMs, expiresAt: totalMs ? Date.now() + totalMs : undefined },
            progress: "等待在浏览器中完成确认…",
          };
        }
        if (event.type === "info") return { ...prev, infos: [...prev.infos, { message: event.message, links: event.links }] };
        return { ...prev, progress: event.message };
      });
      return;
    }
    if (frame.type === "prompt") {
      setLogin(prev => prev ? { ...prev, prompt: { id: frame.id, prompt: frame.prompt }, reply: "", submitting: false, promptError: "" } : prev);
      return;
    }
    if (frame.type === "prompt_cleared") {
      setLogin(prev => prev && prev.prompt?.id === frame.id ? { ...prev, prompt: null, reply: "", submitting: false, promptError: "", progress: "正在完成授权验证…" } : prev);
      return;
    }
    activeLoginId.current = null;
    if (frame.type === "done") {
      setLogin(prev => prev ? { ...prev, prompt: null, progress: "", submitting: false, promptError: "", doneLabel: frame.label } : prev);
      setNotice(frame.authType === "oauth"
        ? "账号已登录并立即写入 data/runtime/pi/auth.json。若切换了服务商或模型，请继续校验并应用。"
        : "凭据已立即写入 data/runtime/pi/auth.json。");
      if (frame.credentials) onChanged(frame.credentials);
      return;
    }
    setLogin(prev => prev ? { ...prev, prompt: null, progress: "", submitting: false, error: frame.message } : prev);
  };

  const startInteractive = async (type: "oauth" | "api_key") => {
    if (!trimmedProvider || saving || disabled) return;
    cancelActive(true);
    const seq = ++runSeq.current;
    const controller = new AbortController();
    streamAbort.current = controller;
    clearTimeout(copyTimer.current);
    setError(""); setNotice(""); setCopied(""); setCopyError("");
    setLogin(emptyLogin(type));
    try {
      const started = await api<{ status: "pending"; id: string }>("/api/configuration/auth/start", {
        method: "POST", intent: true, timeoutMs: 35_000, signal: controller.signal,
        body: { provider: trimmedProvider, type },
      });
      if (seq !== runSeq.current) { if (started.id) sendCancel(started.id); return; }
      activeLoginId.current = started.id;
      setLogin(prev => prev ? { ...prev, id: started.id } : prev);
      await readAuthEvents(started.id, controller.signal, frame => {
        if (seq === runSeq.current) applyFrame(frame);
      });
      if (seq === runSeq.current && activeLoginId.current === started.id) {
        activeLoginId.current = null;
        sendCancel(started.id);
        setLogin(prev => prev && !prev.doneLabel && !prev.error ? { ...prev, progress: "", prompt: null, error: "登录连接提前结束，请重新发起" } : prev);
      }
    } catch (caught) {
      if (seq !== runSeq.current || controller.signal.aborted) return;
      const staleId = activeLoginId.current;
      activeLoginId.current = null;
      if (staleId) sendCancel(staleId);
      setLogin(prev => prev ? { ...prev, progress: "", prompt: null, error: errorText(caught) } : prev);
    }
  };

  const submitPrompt = async (promptId: number, rawValue: string) => {
    const loginId = login?.id;
    if (!loginId || login.submitting) return;
    const allowEmpty = login.prompt?.id === promptId && login.prompt.prompt.type === "text";
    const value = rawValue.trim();
    if (!value && !allowEmpty) return;
    setLogin(prev => prev && prev.id === loginId ? { ...prev, submitting: true, promptError: "" } : prev);
    try {
      await api("/api/configuration/auth/respond", {
        method: "POST", intent: true, timeoutMs: 15_000,
        body: { id: loginId, promptId, value },
      });
      setLogin(prev => prev && prev.id === loginId && prev.prompt?.id === promptId ? { ...prev, prompt: null, reply: "", submitting: false, promptError: "", progress: "正在验证授权…" } : prev);
    } catch (caught) {
      setLogin(prev => prev && prev.id === loginId ? { ...prev, submitting: false, promptError: errorText(caught) } : prev);
    }
  };

  const closeDialog = () => {
    clearTimeout(copyTimer.current);
    setCopied("");
    setCopyError("");
    const inFlight = !!activeLoginId.current;
    cancelActive(inFlight);
    setLogin(null);
  };

  const statusChip = storedType === "oauth"
    ? <Chip tone="ok">已登录（OAuth）</Chip>
    : storedType === "api_key"
      ? <Chip tone="ok">已保存 API 密钥</Chip>
      : legacyModelsKey
        ? <Chip tone="warn">旧密钥（models.json）</Chip>
        : <Chip>未配置凭据</Chip>;

  const statusDetail = storedType
    ? "凭据保存在 Pi 官方 data/runtime/pi/auth.json，重新登录或更换密钥会立即落盘；若切换了服务商或模型，仍需保存草稿并应用。"
    : legacyModelsKey
      ? "当前沿用 models.json 中的旧密钥；在此保存新密钥或登录账号后将切换至官方 auth.json。"
      : "内置服务商凭据统一写入 Pi 官方 data/runtime/pi/auth.json（保存或登录后立即落盘）。";

  const authHref = login?.authUrl ? safeHttps(login.authUrl.url) : undefined;
  const deviceHref = login?.deviceCode ? safeHttps(login.deviceCode.verificationUri) : undefined;
  const showGuidedApiKey = supportsApiKey && !!meta?.apiKeyLogin;

  return <>
    <Row title={<span class="auth-status-title">服务商凭据 {statusChip}</span>} detail={statusDetail}>
      {storedType && <button type="button" class="btn ghost small-btn" disabled={disabled || saving || !trimmedProvider} onClick={() => void logout()}>
        {storedType === "oauth" ? "退出登录" : "移除密钥"}
      </button>}
    </Row>
    {supportsApiKey && supportsOAuth && <Field group label="认证方式">
      <Segmented label="认证方式" size="small" value={method} onChange={value => { setMethod(value); setError(""); }}
        options={[{ value: "api_key", label: "API 密钥" }, { value: "oauth", label: "账号登录（OAuth）" }]} />
    </Field>}
    {method === "api_key" && supportsApiKey && <Field label="模型 API 密钥" note="支持直接粘贴密钥、$ENV_VAR 或 !command；原值不回显。">
      <span class="inline-control auth-key-row">
        <input aria-label="模型 API 密钥" type="password" autoComplete="new-password"
          placeholder={storedType === "api_key" || legacyModelsKey ? "输入新密钥以替换" : "输入 API 密钥、$ENV_VAR 或 !command"}
          value={keyInput} onInput={event => setKeyInput(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === "Enter" && keyInput.trim()) { event.preventDefault(); void saveKey(); } }} />
        <button type="button" class="btn small-btn primary" disabled={disabled || saving || !trimmedProvider || !keyInput.trim()} onClick={() => void saveKey()}>
          {saving ? "正在保存…" : "立即保存密钥"}
        </button>
        {showGuidedApiKey && <button type="button" class="btn ghost small-btn" disabled={disabled || saving || !trimmedProvider} onClick={() => void startInteractive("api_key")}>
          官方向导
        </button>}
      </span>
    </Field>}
    {method === "oauth" && supportsOAuth && <Row title={meta?.oauth?.name ?? "官方账号登录"}
      detail={meta?.oauth?.loginLabel ?? "通过 Pi 官方 OAuth 流程登录；支持本机自动回调、远程粘贴跳转地址及设备码。"}>
      <button type="button" class="btn small-btn primary" disabled={disabled || saving || !trimmedProvider} onClick={() => void startInteractive("oauth")}>
        <Icon name="lock" size={13} />{storedType === "oauth" ? "重新登录" : "登录账号"}
      </button>
    </Row>}
    {notice && <div class="group-note auth-notice" role="status">{notice}</div>}
    {error && <div class="group-note form-error" role="alert">{error}</div>}
    {login && <Dialog title={`${meta?.name ?? trimmedProvider} · ${login.type === "oauth" ? "账号登录" : "凭据配置"}`} icon="lock" onClose={closeDialog}
      footer={login.doneLabel
        ? <button type="button" class="btn primary" onClick={closeDialog}>完成</button>
        : login.error
          ? <div class="action-row"><button type="button" class="btn" onClick={closeDialog}>关闭</button>
              <button type="button" class="btn primary" onClick={() => void startInteractive(login.type)}>重试</button></div>
          : <button type="button" class="btn" onClick={closeDialog}>取消登录</button>}>
      <div class="auth-flow">
        {login.doneLabel ? <EmptyState icon="check" tone="ok" title={login.doneLabel}>
          <p>凭据已保存到 <code>data/runtime/pi/auth.json</code>。</p>
        </EmptyState> : login.error ? <Banner tone="danger" icon="alert" title="登录未完成">{login.error}</Banner> : <>
          {authHref && <div class="auth-card">
            <p class="auth-step-text">{login.authUrl?.instructions || "在新标签页完成服务商授权。本机部署会自动接回结果；Docker 或远程 SSH 环境下，授权后把浏览器地址栏的完整跳转网址粘贴到下方即可。"}</p>
            <div class="action-row">
              <a class="btn primary" href={authHref} target="_blank" rel="noopener noreferrer"><Icon name="link" size={14} />打开授权页</a>
              <button type="button" class="btn" onClick={() => void copyAndReport(authHref, "url")}>
                {copied === "url" ? "已复制链接" : "复制授权链接"}
              </button>
            </div>
            {copyError && <div class="form-error" role="alert">{copyError}</div>}
          </div>}
          {login.deviceCode && deviceHref && <div class="auth-card auth-device">
            <p class="auth-step-text">在浏览器打开验证页并输入以下验证码：</p>
            <code class="auth-device-code">{login.deviceCode.userCode}</code>
            <div class="action-row">
              <a class="btn primary" href={deviceHref} target="_blank" rel="noopener noreferrer"
                onClick={() => void copyAndReport(login.deviceCode!.userCode, "code")}>
                {copied === "code" ? "已复制并打开" : "复制验证码并打开验证页"}
              </a>
              <button type="button" class="btn" onClick={() => void copyAndReport(login.deviceCode!.userCode, "code-only")}>
                {copied === "code-only" ? "已复制验证码" : "复制验证码"}
              </button>
            </div>
            {copyError && <div class="form-error" role="alert">{copyError}</div>}
            {login.deviceCode.expiresAt !== undefined && login.deviceCode.totalMs !== undefined && (
              <div class="auth-countdown"><Countdown total={login.deviceCode.totalMs} left={login.deviceCode.expiresAt - now} label="验证码剩余有效期" /></div>
            )}
          </div>}
          {login.infos.map((info, index) => <Banner key={index} tone="info" icon="info" title="服务商说明">
            <p>{info.message}</p>
            {info.links && info.links.length > 0 && <p class="auth-links">{info.links.map(link => {
              const href = safeHttps(link.url);
              return href ? <a key={href} href={href} target="_blank" rel="noopener noreferrer">{link.label || href}</a> : null;
            })}</p>}
          </Banner>)}
          {login.prompt && (login.prompt.prompt.type === "select" ? <div class="auth-prompt">
            <p class="auth-prompt-label">{login.prompt.prompt.message}</p>
            <div class="auth-options">
              {login.prompt.prompt.options.map(option => <button key={option.id} type="button" class="auth-option" disabled={login.submitting}
                onClick={() => void submitPrompt(login.prompt!.id, option.id)}>
                <span class="auth-option-label">{option.label}</span>
                {option.description && <span class="auth-option-desc">{option.description}</span>}
              </button>)}
            </div>
            {login.promptError && <div class="form-error" role="alert">{login.promptError}</div>}
          </div> : <form class="auth-prompt" onSubmit={event => { event.preventDefault(); void submitPrompt(login.prompt!.id, login.reply); }}>
            <label class="auth-prompt-label" for={`auth-prompt-${login.prompt.id}`}>
              {login.prompt.prompt.type === "manual_code"
                ? "授权页跳转后若提示“无法访问此页面”，请粘贴浏览器地址栏完整网址或授权码："
                : login.prompt.prompt.message}
            </label>
            <div class="auth-reply-row">
              {login.prompt.prompt.type === "secret"
                ? <input ref={promptInput} id={`auth-prompt-${login.prompt.id}`} data-autofocus type="password" autoComplete="new-password" spellcheck={false}
                    placeholder={login.prompt.prompt.placeholder || ""} value={login.reply}
                    onInput={event => setLogin(prev => prev ? { ...prev, reply: event.currentTarget.value, promptError: "" } : prev)} />
                : <input ref={promptInput} id={`auth-prompt-${login.prompt.id}`} data-autofocus type="text" autoComplete="off" spellcheck={false}
                    placeholder={login.prompt.prompt.placeholder || (login.prompt.prompt.type === "manual_code" ? "粘贴完整回调 URL 或 code" : "")}
                    value={login.reply} onInput={event => setLogin(prev => prev ? { ...prev, reply: event.currentTarget.value, promptError: "" } : prev)} />}
              <button type="submit" class="btn primary" disabled={login.submitting || (login.prompt.prompt.type !== "text" && !login.reply.trim())}>
                {login.submitting ? "正在提交…" : "提交"}
              </button>
            </div>
            {login.promptError && <div class="form-error" role="alert">{login.promptError}</div>}
          </form>)}
          {login.progress && <div class="auth-progress"><Spinner label={login.progress} /></div>}
        </>}
      </div>
    </Dialog>}
  </>;
}
