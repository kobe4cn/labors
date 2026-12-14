// 仓库分配的 id 的形状校验（#250）：命令层在把调用方传来的 id 交给仓库
// 之前先过这一关，非法形状按「不存在」处理，挡住 PG 会直接抛原始错误的
// 输入（含 NUL 的串，见 postgres-repository.test.ts 的 createOrganization
// WithAdmin 原子性用例）。用户输入永远不可信，即使形状合法也要走后续的
// 归属校验（如成员关系）。

/** org id 的形状：仓库 crypto.randomUUID() 生成的小写 36 位 UUID。 */
const ORG_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * org id 形状是否合法（写法同 isValidPhotoRef：先过 typeof 关卡再跑
 * 正则——RegExp.test 会把 [uuid] 这样的数组强转成字符串放行，对
 * Symbol 直接抛 TypeError）。类型谓词让调用方校验后直接收窄成 string。
 */
export function isValidOrgId(v: unknown): v is string {
  return typeof v === "string" && ORG_ID_PATTERN.test(v);
}

/** 用户 id 的字符集与长度上限：种子账号是 requester-1 一类（app/db/seed.ts），不是 UUID。 */
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * 用户 id 形状是否说得过去（plausible：不做存在性检查，只挡明显不是
 * id 的串——控制字符、斜杠、非 ASCII 近形字符、超长串都过不了）。
 */
export function isPlausibleUserId(v: unknown): v is string {
  return typeof v === "string" && USER_ID_PATTERN.test(v);
}

/**
 * 仓库读路径用的通用 id 形状检查（#325）：job / assignment 的 id 是
 * randomUUID()，category 是 kebab 形式（如 delivery、test-zero-fee），
 * 都落在 [A-Za-z0-9_-]{1,128} 里，与 USER_ID_PATTERN 同一字符集。
 * PostgresRepository 的 get* 在查库前先过这一关，非法形状（含 NUL 的
 * 路由参数会让 PG 抛 invalid byte sequence 的 500）按「不存在」返回
 * undefined，带 id 的路由于是统一 404。
 */
export function isPlausibleId(v: unknown): v is string {
  return typeof v === "string" && USER_ID_PATTERN.test(v);
}

/**
 * SetupIntent id 形状是否说得过去（#1243）：网关侧 id 以 seti_ 前缀起
 * （Fake 的是 seti_fake_<uuid>，字符集含连字符），只挡明显不是 id 的
 * 串——控制字符、斜杠、非 ASCII 近形字符、超长串都过不了。存在性与
 * 归属（是否本 Organization 的）不在这里查，由调用方核对。
 */
const SETUP_INTENT_ID_PATTERN = /^seti_[A-Za-z0-9_-]{1,128}$/;

export function isPlausibleSetupIntentId(v: unknown): v is string {
  return typeof v === "string" && SETUP_INTENT_ID_PATTERN.test(v);
}
