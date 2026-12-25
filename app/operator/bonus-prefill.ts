// 打款页发放 Bonus 表单的预填（#2872）：名单页每行的「发放 Bonus」链接
// 带着 workerId / reason 查询参数跳到 /operator/payouts#grant-bonus，这两个
// 参数是不可信输入（地址栏可手拼），形状不合法就回落空串、表单保持空白，
// 页面不 400——金额不预填（ADR 0004 边界 2：金额由财务填写）。预填值只经
// defaultValue 进输入框，不拼进 HTML 或日志；没有进程内状态，预填只从
// URL 来，发放成功后 loader 按原网址重跑也只重填这两项。
import { MAX_ADDITIONAL_BONUS_REASON_LENGTH } from "../core/additional-bonus";
import { isPlausibleUserId } from "../core/ids";
import { parseStrictText } from "../form-text";

/** Worker id 预填：isPlausibleUserId（与 core 的 grant 命令同一份形状
 *  校验）为真才原样返回，否则空串。 */
export function prefillWorkerId(raw: unknown): string {
  return isPlausibleUserId(raw) ? raw : "";
}

/** 原因预填：parseStrictText 成功才返回 trim 后的 text，失败（空串、
 *  控制字符含 TAB/LF/CR、不可见字符、超长）回落空串。不是字符串返回
 *  空串（parseStrictText 对非字符串回 required，不会抛；URLSearchParams
 *  的 getAll 只给字符串，unknown 参数留给直接调用的测试）。
 *  比表单 action 的 parseFreeText 严一档（LF 也清空）：预填只能来自名单
 *  页自己生成的单行文案，URL 里出现换行就是手拼的地址，按验收标准一律
 *  不预填；财务手填多行原因仍由 action 的 parseFreeText 放行。 */
export function prefillReason(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  const parsed = parseStrictText(raw, MAX_ADDITIONAL_BONUS_REASON_LENGTH);
  return "text" in parsed ? parsed.text : "";
}

/** 从查询参数取两项预填：每个键取 getAll，恰好 1 个值时把那个值交给
 *  上面的函数，否则把整个数组交给它（数组不是字符串，结果是空串）。
 *  两项分别判断，一项不合格只清空那一项。 */
export function bonusPrefillFrom(params: URLSearchParams): {
  workerId: string;
  reason: string;
} {
  const workerId = params.getAll("workerId");
  const reason = params.getAll("reason");
  return {
    workerId: prefillWorkerId(workerId.length === 1 ? workerId[0] : workerId),
    reason: prefillReason(reason.length === 1 ? reason[0] : reason),
  };
}
