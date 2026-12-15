// 外部服务地址变量的校验（#1451，#1353 拆 1/2）：地址变量决定「带密钥的
// 请求发到哪里」，所以全仓只认这一个函数——Stripe 的 STRIPE_API_BASE，以及
// 后面地址补全（#1358）、翻译（#1359）各自的地址变量。启动判定
// （app/config/external-services.ts）和运行时读取（如建 Stripe 网关处）
// 都调它，两边的结论才一致：启动放行的值，运行时不会抛错。
//
// 只接受 `https://主机[:端口]`，或本机 `http://127.0.0.1[:端口]` /
// `http://localhost[:端口]`。http 只给本机的测试替身用：明文 http 到外域
// 等于把密钥明文发出去。不带路径、查询、片段和 userinfo——适配器只取
// 协议、主机、端口（如 Stripe SDK 的 host / port / protocol），路径由 SDK
// 自己拼，写进去的路径不会生效，只会让人误以为生效了。
//
// 报错只写变量名和规则，不拼接值：报错会进启动日志。本文件被
// vite.config.ts 经 external-services.ts 引用，所以只依赖全局的 URL，
// 不 import 仓库里的任何模块（理由见那边头注释）。

/** 地址变量最长 2048 个字符：够写任何地址，挡住误贴进来的大段内容。 */
const MAX_LENGTH = 2048;

/** 可打印 ASCII（不含空格）。 */
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

/** 必须以 https:// 或 http:// 开头：协议相对（//host）、单斜杠、别的协议都在这里挡下。 */
const SCHEME_PREFIX = /^https?:\/\//;

/** http 只允许这两个主机（按 URL 归一后的 hostname 比对，所以 127.1、0x7f.0.0.1 也算 127.0.0.1）。 */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);

/** 校验不通过时的固定文案：只写变量名和规则，不拼接值。 */
export function apiBaseUrlRequirement(name: string): string {
  return (
    `${name} 必须是 https:// 地址或本机 http 地址` +
    "（http://127.0.0.1 或 http://localhost），不带路径、查询、片段和用户名"
  );
}

/**
 * 解析一个地址变量：没配（undefined）或空串返回 undefined，其余值不合规
 * 就抛 Error。只有空串算没配——首尾空白、只有空白的串都抛错；要不要先
 * trim 由调用方的「配没配」约定决定（如环境变量先去首尾空白）。
 */
export function parseApiBaseUrl(name: string, raw: unknown): URL | undefined {
  if (raw === undefined) return undefined;
  const invalid = (): never => {
    throw new Error(apiBaseUrlRequirement(name));
  };
  // 非字符串直接拒（含数组、URL 对象）：不做隐式转字符串。
  if (typeof raw !== "string") return invalid();
  if (raw === "") return undefined;

  // 整串检查必须在 new URL 之前：WHATWG URL 解析会丢掉 TAB / LF / CR /
  // NUL 和首尾空格、把反斜杠当斜杠、把全角字符和除号斜杠并进主机名
  // （IDNA），解析之后再看就只剩一个合法地址了。
  // `@` 也在这里整串拒：地址的协议、主机、端口里用不到它，而空的
  // userinfo（http://@127.0.0.1）解析后 username 是空串，事后查不出来。
  // `?`、`#` 同理（#1452）：末尾只有一个空的 ? 或 #，解析后 search / hash
  // 都是空串。
  if (
    raw.length > MAX_LENGTH ||
    !PRINTABLE_ASCII.test(raw) ||
    raw.includes("\\") ||
    raw.includes("@") ||
    raw.includes("?") ||
    raw.includes("#") ||
    !SCHEME_PREFIX.test(raw)
  ) {
    return invalid();
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // 前缀已限定 https:// 或 http://，这里只会是主机为空或端口不合法。
    return invalid();
  }

  // 按 URL 归一后的值判：适配器拿到的就是这几个字段，请求实际去的地方
  // 由它们决定。（主机不会为空：前缀已是 https:// 或 http://，空主机在上
  // 面 new URL 那里就抛了。）
  const loopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (
    !(url.protocol === "https:" || loopbackHttp) ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return invalid();
  }
  return url;
}
