import type { Translator } from "../core/ports";
import { protectTerms, unprotect } from "./glossary";

/**
 * Google Cloud Translation API Basic v2 的生产适配器（#805，#28 人的
 * 决定）。Key 放在 X-goog-api-key 头，不进 URL；报错只带 HTTP 状态码
 * （超时 / 网络错误用 "timeout"）——app/entry.server.tsx 的 handleError
 * 会原样打印非 Drizzle 错误的 message，Google 的错误体可能回显 Key
 * 和正文（写法同 app/sms/aws-sms-sender.ts 的 SmsSendError）。
 * - 上游地址默认是官方的 translation.googleapis.com；调用方可以传 apiBase
 *   换掉协议、主机、端口（#1359，#1302 的 E2，e2e / smoke 指到本地桩），
 *   路径不变。带密钥的请求不能发到没校验过的地址：apiBase 必须是接线处
 *   经 parseApiBaseUrl（app/config/api-base-url.ts）校验过的 URL。
 */

/** 没传 apiBase 时的上游：Google 翻译官方地址。 */
const DEFAULT_API_BASE = "https://translation.googleapis.com";
const TRANSLATE_PATH = "/language/translate/v2";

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
  /**
   * 可选的上游地址（#1359）：只用它的协议、主机、端口，路径写死在下面。
   * 不传用官方地址。必须是接线处经 parseApiBaseUrl 校验过的 URL。
   */
  apiBase?: URL;
  /** 请求超时，默认 5000：页面串行等这次请求（不占数据库连接），要短。 */
  timeoutMs?: number;
}

export class GoogleTranslator implements Translator {
  // ES 私有字段：不可枚举，util.inspect、JSON.stringify 和测试断言的
  // diff 都打印不出 Key（PR #915 审查）。
  readonly #apiKey: string;
  private readonly timeoutMs: number;
  /** 请求地址：构造时算好，「apiBase + 原来的路径」。不含 Key。 */
  private readonly url: string;

  constructor(options: GoogleTranslatorOptions) {
    this.#apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    // 以 / 开头的路径会整个替换 base 的路径：apiBase 即使带路径也只用它的
    // 协议、主机、端口。
    this.url = new URL(TRANSLATE_PATH, options.apiBase ?? DEFAULT_API_BASE).href;
  }

  async translate(
    text: string,
    toLang: string,
    fromLang?: string,
  ): Promise<string> {
    // 领域术语 / 金额先包成 translate="no" 的 span（#3303）：命中时按
    // html 格式送翻，Google 原样保留 span 内文、只翻其余部分；返回后
    // 去掉 span、反转义再返回——缓存与页面拿到的仍是纯文本。没命中时
    // 请求体与原来一致（q 是原文、format 是 text）。
    const { html, protectedCount } = protectTerms(text, toLang);
    const asHtml = protectedCount > 0;
    // fromLang 有值时带上 source（#3676）：span 里是中文固定译法，Google
    // 自动检测会把整段判成中文、英文部分原样返回；zh-CN 直接传，Google 认。
    const requestBody: Record<string, string> = {
      q: asHtml ? html : text,
      target: toLang,
      format: asHtml ? "html" : "text",
    };
    if (fromLang !== undefined && fromLang !== "") {
      requestBody.source = fromLang;
    }
    let response: Response;
    try {
      response = await fetch(this.url, {
        method: "POST",
        headers: {
          "X-goog-api-key": this.#apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify(requestBody),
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
    return asHtml ? unprotect(translated) : translated;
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
