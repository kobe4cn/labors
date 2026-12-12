import type { Translator } from "../core/ports";

/**
 * Google Cloud Translation API Basic v2 的生产适配器（#805，#28 人的
 * 决定）。Key 放在 X-goog-api-key 头，不进 URL；报错只带 HTTP 状态码
 * （超时 / 网络错误用 "timeout"）——app/entry.server.tsx 的 handleError
 * 会原样打印非 Drizzle 错误的 message，Google 的错误体可能回显 Key
 * 和正文（写法同 app/sms/aws-sms-sender.ts 的 SmsSendError）。
 */

const TRANSLATE_URL =
  "https://translation.googleapis.com/language/translate/v2";

const DEFAULT_TIMEOUT_MS = 5000;

/** Google 翻译调用失败：只带状态信息，不带原错误（cause 里也藏着回显）。 */
export class TranslateError extends Error {
  constructor(readonly status: number | "timeout") {
    super(
      status === "timeout"
        ? "Google 翻译请求超时或未完成"
        : `Google 翻译请求失败：HTTP ${status}`,
    );
    this.name = "TranslateError";
  }
}

export interface GoogleTranslatorOptions {
  apiKey: string;
  /** 请求超时，默认 5000：译文缓存在 advisory lock 里等这次请求，要短。 */
  timeoutMs?: number;
}

export class GoogleTranslator implements Translator {
  // ES 私有字段：不可枚举，util.inspect、JSON.stringify 和测试断言的
  // diff 都打印不出 Key（PR #915 审查）。
  readonly #apiKey: string;
  private readonly timeoutMs: number;

  constructor(options: GoogleTranslatorOptions) {
    this.#apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async translate(text: string, toLang: string): Promise<string> {
    let response: Response;
    try {
      response = await fetch(TRANSLATE_URL, {
        method: "POST",
        headers: {
          "X-goog-api-key": this.#apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({ q: text, target: toLang, format: "text" }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // 超时（AbortError / TimeoutError）和其他网络错误都没有 HTTP
      // 状态码，原错误信息不带出（可能回显请求内容）。
      throw new TranslateError("timeout");
    }
    if (!response.ok) {
      throw new TranslateError(response.status);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new TranslateError(response.status);
    }
    const translated = translatedTextOf(body);
    if (translated === undefined) {
      throw new TranslateError(response.status);
    }
    return translated;
  }
}

/** 从 v2 响应体里取 data.translations[0].translatedText，形状不对返回 undefined。 */
function translatedTextOf(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const data = (body as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) {
    return undefined;
  }
  const translations = (data as { translations?: unknown }).translations;
  if (!Array.isArray(translations) || translations.length === 0) {
    return undefined;
  }
  const first = translations[0];
  if (typeof first !== "object" || first === null) {
    return undefined;
  }
  const text = (first as { translatedText?: unknown }).translatedText;
  return typeof text === "string" ? text : undefined;
}
