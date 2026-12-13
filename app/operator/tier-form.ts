// /operator/tiers 表单（#603，Rating、Tier 与 Grab 限制 6a/11）的解析与
// 逐字段校验：纯函数，路由 action（后一张子票）与测试直接调。字段名
// `<tier>.<字段>`，错误按「档位 + 字段」定位，回填值随错误一起返回。
// 数值先挡格式（正则，不 trim——首尾带空白一律判错，与 category-form
// 的 #180 决定一致）再查范围：超 int32 的值要在表单层落 outOfRange，
// 否则只会撞到 validateTierRules 的无字段错误；平均分的两位小数（4.55）
// 交给 PG numeric(2,1) 会被静默四舍五入成 4.6，同样必须在表单层判错。
import type { Tier, TierRule } from "../core/ports";
import { PG_INT_MAX, TIERS, TierRulesInvalidError, validateTierRules } from "../core/tier";
import { singleString } from "./category-form";

/** 一档里的四个字段（字段名用 `<tier>.<suffix>`）。 */
export type TierFieldSuffix =
  | "minCompletedJobs"
  | "minAverageRating"
  | "requiresCredential"
  | "maxConcurrentAssignments";

/**
 * 错误 / 回填值的定位键（`<tier>.<字段>`）。多出来的 "form" 是整体错误
 * 的落点：返回前会再过一次 validateTierRules 兜底，它抛
 * TierRulesInvalidError 时归到 form（逐字段校验已覆盖它的全部规则，
 * 正常走不到，防的是两处规则日后漂移）。
 */
export type TierFieldKey = `${Tier}.${TierFieldSuffix}` | "form";

/**
 * 错误码照 category-form 的约定：格式 / 形态、范围、档位间单调性。
 * newcomerLocked 专给兜底档的三个门槛字段（#1159）：值本身在全局范围
 * 内合法，只是不允许出现在 newcomer 这一档，运营需要专门的提示。
 */
export type TierFieldError =
  | "invalid"
  | "outOfRange"
  | "notMonotonic"
  | "newcomerLocked";

export type TierFormResult =
  | { ok: true; rules: TierRule[] }
  | {
      ok: false;
      errors: Partial<Record<TierFieldKey, TierFieldError>>;
      /** 用户原样输入，失败时回填表单（非字符串值 / 重复键记成空串）。 */
      values: Record<TierFieldKey, string>;
    };

/**
 * 完成单数 / 并发上限：1–10 位 ASCII 数字（int32 上限 2147483647 是
 * 10 位）。位数先挡格式（连带挡掉负号、小数点、指数、全角数字、空白），
 * 再查范围。
 */
const TIER_INT = /^\d{1,10}$/;

/** 平均分：一位整数，可选一位小数（对齐 numeric(2,1)）；两位小数落 invalid。 */
const TIER_RATING = /^\d(?:\.\d)?$/;

const FIELD_SUFFIXES: readonly TierFieldSuffix[] = [
  "minCompletedJobs",
  "minAverageRating",
  "requiresCredential",
  "maxConcurrentAssignments",
];

function emptyValues(): Record<TierFieldKey, string> {
  // 先建骨架再由循环填满全部键（TIERS × FIELD_SUFFIXES 是固定集合），
  // 填满后的类型就是 Record<TierFieldKey, string>。
  const values = { form: "" } as Record<TierFieldKey, string>;
  for (const tier of TIERS) {
    for (const suffix of FIELD_SUFFIXES) {
      values[`${tier}.${suffix}`] = "";
    }
  }
  return values;
}

/** 整数字段（完成单数、并发上限）：先格式后范围。 */
function parseTierInt(
  raw: string,
  min: number,
): { value: number } | { error: "invalid" | "outOfRange" } {
  if (!TIER_INT.test(raw)) {
    return { error: "invalid" };
  }
  const parsed = Number(raw);
  // 上限统一是 int32（PG integer 列），越界在表单层落 outOfRange。
  if (parsed < min || parsed > PG_INT_MAX) {
    return { error: "outOfRange" };
  }
  return { value: parsed };
}

/** 平均分：空串是 null（这档不看平均分）；否则 1–5 的一位小数。 */
function parseAverageRating(
  raw: string,
): { value: number | null } | { error: "invalid" | "outOfRange" } {
  if (raw === "") {
    return { value: null };
  }
  if (!TIER_RATING.test(raw)) {
    return { error: "invalid" };
  }
  const parsed = Number(raw);
  if (parsed < 1 || parsed > 5) {
    return { error: "outOfRange" };
  }
  return { value: parsed };
}

/** 一档四个字段各自的解析结果（undefined = 该字段没过，errors 里已有）。 */
type TierParsed = {
  minCompletedJobs?: number;
  minAverageRating?: number | null;
  requiresCredential?: boolean;
  maxConcurrentAssignments?: number;
};

export function parseTierRulesForm(form: FormData): TierFormResult {
  const values = emptyValues();
  const errors: Partial<Record<TierFieldKey, TierFieldError>> = {};
  const parsed: Record<Tier, TierParsed> = {
    newcomer: {},
    skilled: {},
    senior: {},
    certified: {},
  };
  const rules: TierRule[] = [];

  // 第一遍：逐档逐字段。取不到唯一字符串值（缺字段 / File / 重复键）记
  // invalid，字符串原样进 values 供 400 回填。
  for (const tier of TIERS) {
    const jobsRaw = singleString(form, `${tier}.minCompletedJobs`);
    if (jobsRaw === null) {
      errors[`${tier}.minCompletedJobs`] = "invalid";
    } else {
      values[`${tier}.minCompletedJobs`] = jobsRaw;
      const jobs = parseTierInt(jobsRaw, 0);
      if ("error" in jobs) {
        errors[`${tier}.minCompletedJobs`] = jobs.error;
      } else {
        parsed[tier].minCompletedJobs = jobs.value;
      }
    }

    const ratingRaw = singleString(form, `${tier}.minAverageRating`);
    if (ratingRaw === null) {
      errors[`${tier}.minAverageRating`] = "invalid";
    } else {
      values[`${tier}.minAverageRating`] = ratingRaw;
      const rating = parseAverageRating(ratingRaw);
      if ("error" in rating) {
        errors[`${tier}.minAverageRating`] = rating.error;
      } else {
        parsed[tier].minAverageRating = rating.value;
      }
    }

    // Credential checkbox：未勾选时键不存在（按 false）；勾选必须是恰好
    // 一个 "on"，重复键或别的值都算篡改，判 invalid。
    const credentialName: `${Tier}.requiresCredential` = `${tier}.requiresCredential`;
    if (!form.has(credentialName)) {
      parsed[tier].requiresCredential = false;
    } else {
      const credentialRaw = singleString(form, credentialName);
      if (credentialRaw === null) {
        errors[credentialName] = "invalid";
      } else if (credentialRaw === "on") {
        values[credentialName] = "on";
        parsed[tier].requiresCredential = true;
      } else {
        values[credentialName] = credentialRaw;
        errors[credentialName] = "invalid";
      }
    }

    const concurrentRaw = singleString(form, `${tier}.maxConcurrentAssignments`);
    if (concurrentRaw === null) {
      errors[`${tier}.maxConcurrentAssignments`] = "invalid";
    } else {
      values[`${tier}.maxConcurrentAssignments`] = concurrentRaw;
      const concurrent = parseTierInt(concurrentRaw, 1);
      if ("error" in concurrent) {
        errors[`${tier}.maxConcurrentAssignments`] = concurrent.error;
      } else {
        parsed[tier].maxConcurrentAssignments = concurrent.value;
      }
    }

    // 四个字段都合法才攒进 rules（有任一错误时走不到下面的兜底）。
    const fields = parsed[tier];
    if (
      fields.minCompletedJobs !== undefined &&
      fields.minAverageRating !== undefined &&
      fields.requiresCredential !== undefined &&
      fields.maxConcurrentAssignments !== undefined
    ) {
      rules.push({
        tier,
        minCompletedJobs: fields.minCompletedJobs,
        minAverageRating: fields.minAverageRating,
        requiresCredential: fields.requiresCredential,
        maxConcurrentAssignments: fields.maxConcurrentAssignments,
      });
    }
  }

  // newcomer 是兜底档（一档都不满足时按它），门槛必须全空：错误落专用码
  // newcomerLocked——值在全局范围内合法，只是不允许出现在这一档。checkbox
  // 解析成 false 就有值，不用判 undefined。检查放在单调性循环之前：循环
  // 里据此跳过 newcomer 已锁定的字段，不再连带给 skilled 报 notMonotonic。
  const newcomer = parsed.newcomer;
  if (
    newcomer.minCompletedJobs !== undefined &&
    newcomer.minCompletedJobs !== 0
  ) {
    errors["newcomer.minCompletedJobs"] = "newcomerLocked";
  }
  if (
    newcomer.minAverageRating !== undefined &&
    newcomer.minAverageRating !== null
  ) {
    errors["newcomer.minAverageRating"] = "newcomerLocked";
  }
  if (newcomer.requiresCredential) {
    errors["newcomer.requiresCredential"] = "newcomerLocked";
  }

  // 第二遍：档位间单调性。完成单数、平均分、Credential 要求随档位单调
  // 不减，错误落在高一档的字段上，且只在两档该字段各自合法时才判；并发
  // 上限是权益不是门槛，不参与。平均分 null 只能出现在低一档也没设门槛
  // 时；Credential 从「要求」降为「不要求」也是降低门槛。低一档字段已报
  // newcomerLocked（该码只落在 newcomer 上）时跳过这一对：根因是同一个
  // 「兜底档不能设门槛」，重复报一条高一档的 notMonotonic 只会让运营
  // 以为要改两处。
  for (let i = 1; i < TIERS.length; i += 1) {
    const lower = TIERS[i - 1]!;
    const higher = TIERS[i]!;
    const lowerLocked = (suffix: TierFieldSuffix): boolean =>
      errors[`${lower}.${suffix}`] === "newcomerLocked";
    const lowerJobs = parsed[lower].minCompletedJobs;
    const higherJobs = parsed[higher].minCompletedJobs;
    if (
      !lowerLocked("minCompletedJobs") &&
      lowerJobs !== undefined &&
      higherJobs !== undefined &&
      higherJobs < lowerJobs
    ) {
      errors[`${higher}.minCompletedJobs`] = "notMonotonic";
    }
    const lowerRating = parsed[lower].minAverageRating;
    const higherRating = parsed[higher].minAverageRating;
    if (
      !lowerLocked("minAverageRating") &&
      lowerRating !== undefined &&
      lowerRating !== null &&
      higherRating !== undefined &&
      (higherRating === null || higherRating < lowerRating)
    ) {
      errors[`${higher}.minAverageRating`] = "notMonotonic";
    }
    const lowerCredential = parsed[lower].requiresCredential;
    const higherCredential = parsed[higher].requiresCredential;
    if (
      !lowerLocked("requiresCredential") &&
      lowerCredential !== undefined &&
      higherCredential !== undefined &&
      lowerCredential &&
      !higherCredential
    ) {
      errors[`${higher}.requiresCredential`] = "notMonotonic";
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors, values };
  }

  // 兜底：逐字段 + 单调性校验已覆盖 validateTierRules 的全部规则，这里
  // 再过一遍是为了防两处规则漂移；抛 TierRulesInvalidError 时归到整体
  // 错误（理论上走不到）。
  try {
    return { ok: true, rules: validateTierRules(rules) };
  } catch (error) {
    if (error instanceof TierRulesInvalidError) {
      return { ok: false, errors: { form: "invalid" }, values };
    }
    throw error;
  }
}
