// Worker 设置页（/worker/me，#384）的表单解析：纯函数（suburb 中心点
// 查表是异步动态 import，见下），路由 action 与测试都直接调。字段：
// 常驻 suburb / city（单值文本，复用 parseStrictText 的 required →
// invalidCharacters → tooLong，再查内置中心点表，查不到 notFound——
// GLOSSARY「Service Area」：查不到的常驻地意味着无法计算可见性）、
// 接单半径（1–200 的整数 km，先 ASCII 数字正则再查范围）、Category 多选
//（只能是传入 categories 里启用的 id，不重复）、Equipment 多选（白名单
// EQUIPMENT_IDS，不重复）与「会说的语言」多选（白名单 SPOKEN_LANGUAGE_IDS，
// 不重复，#2814；一项不勾是空数组，全部取消才能清空）。所有非法输入在这里拦下并落到对应字段
//（400），不进 saveWorkerProfile；常驻 suburb 是位置隐私数据，错误码
// 不带用户输入。多选一项不勾是合法输入（空数组，没资料的 Worker 看
// 不到任何 Job 是已知行为）。
import { isEquipmentId, type EquipmentId } from "../core/equipment";
import {
  isSpokenLanguageId,
  type SpokenLanguageId,
} from "../core/spoken-language";
import type { Category } from "../core/ports";
import type { WorkerProfile } from "../core/ports/worker-profile";
import { parseStrictText, type TextErrorCode } from "../form-text";
import { singleString } from "../operator/category-form";

/** suburb / city 的长度上限（票面建议的 100 字符）。 */
export const MAX_PROFILE_TEXT_LENGTH = 100;
/** 接单半径（km）：整数、1–200（1–200 由表单挡，表里只有 > 0 的 CHECK）。 */
export const MIN_RADIUS_KM = 1;
export const MAX_RADIUS_KM = 200;

export type WorkerProfileTextField = "homeSuburb" | "homeCity" | "radiusKm";
export type WorkerProfileField =
  | WorkerProfileTextField
  | "categoryIds"
  | "equipment"
  | "spokenLanguages";

/**
 * 错误码：文本三码与全仓共用的 TextErrorCode 同一份；invalid 是
 * 非字符串 / 重复提交 / 多选里的未知值；outOfRange 只给半径；
 * notFound 只给 suburb（city 由查表连带判定，同一条错误）。
 */
export type WorkerProfileErrorCode = TextErrorCode | "invalid" | "outOfRange" | "notFound";

/** 失败时回填表单的值：单值字段原样字符串（非字符串记空串），多选只含字符串条目。 */
export interface WorkerProfileFormValues {
  homeSuburb: string;
  homeCity: string;
  radiusKm: string;
  categoryIds: string[];
  equipment: string[];
  spokenLanguages: string[];
}

export type WorkerProfileFormResult =
  | { ok: true; value: Omit<WorkerProfile, "userId"> }
  | {
      ok: false;
      errors: Partial<Record<WorkerProfileField, WorkerProfileErrorCode>>;
      values: WorkerProfileFormValues;
    };

/** 半径：只认 ASCII 数字（全角数字、小数点、符号、空白一律先挡格式）。 */
const RADIUS_FORMAT = /^[0-9]+$/;

export async function parseWorkerProfileForm(
  form: FormData,
  categories: Category[],
): Promise<WorkerProfileFormResult> {
  const errors: Partial<Record<WorkerProfileField, WorkerProfileErrorCode>> = {};
  const values: WorkerProfileFormValues = {
    homeSuburb: "",
    homeCity: "",
    radiusKm: "",
    categoryIds: [],
    equipment: [],
    spokenLanguages: [],
  };

  // 第一遍：单值字段取唯一字符串。取不到（File / 重复）记 invalid，
  // 字符串原样进 values 供 400 回填（同 parseCategoryForm）。
  const raws: Partial<Record<WorkerProfileTextField, string>> = {};
  for (const field of ["homeSuburb", "homeCity", "radiusKm"] as const) {
    const raw = singleString(form, field);
    if (raw === null) {
      errors[field] = "invalid";
    } else {
      raws[field] = raw;
      values[field] = raw;
    }
  }

  // suburb / city：共用文本判定，通过后再连起来查中心点表（查不到的
  // 常驻地无法计算 Service Area 可见性，ADR 0009）。
  const suburb =
    raws.homeSuburb === undefined
      ? undefined
      : parseStrictText(raws.homeSuburb, MAX_PROFILE_TEXT_LENGTH);
  if (suburb && "error" in suburb) {
    errors.homeSuburb = suburb.error;
  }
  const city =
    raws.homeCity === undefined
      ? undefined
      : parseStrictText(raws.homeCity, MAX_PROFILE_TEXT_LENGTH);
  if (city && "error" in city) {
    errors.homeCity = city.error;
  }
  // lookupSuburb 动态 import（同 requester.jobs.new.tsx）：nz-suburbs 的
  // 数据约 234KB，本模块被路由模块静态引用，静态 import 会进客户端包。
  if (
    suburb !== undefined &&
    city !== undefined &&
    !("error" in suburb) &&
    !("error" in city)
  ) {
    const { lookupSuburb } = await import("../core/nz-suburbs");
    if (lookupSuburb(suburb.text, city.text) === undefined) {
      errors.homeSuburb = "notFound";
    }
  }

  // 半径：先格式后范围（同 parseSmallInt 的次序）。
  if (raws.radiusKm !== undefined && errors.radiusKm === undefined) {
    if (!RADIUS_FORMAT.test(raws.radiusKm)) {
      errors.radiusKm = "invalid";
    } else {
      const radius = Number(raws.radiusKm);
      if (radius < MIN_RADIUS_KM || radius > MAX_RADIUS_KM) {
        errors.radiusKm = "outOfRange";
      }
    }
  }

  // Category 多选：每项必须是字符串、在 categories 里且 active、不重复。
  // 停用的类目不让选（票面），直发停用 id 与未知 id 同样 invalid。
  const selectable = new Set(
    categories.filter((category) => category.active).map((c) => c.id),
  );
  const categoryIds = parseMultiChoice(
    form.getAll("categoryIds"),
    (value) => selectable.has(value),
  );
  values.categoryIds = categoryIds.kept;
  if (!categoryIds.ok) {
    errors.categoryIds = "invalid";
  }

  // Equipment 多选：白名单 EQUIPMENT_IDS，不重复。
  const equipment = parseMultiChoice(form.getAll("equipment"), isEquipmentId);
  values.equipment = equipment.kept;
  if (!equipment.ok) {
    errors.equipment = "invalid";
  }

  // 会说的语言多选（#2814）：白名单 SPOKEN_LANGUAGE_IDS，不重复。
  const spokenLanguages = parseMultiChoice(
    form.getAll("spokenLanguages"),
    isSpokenLanguageId,
  );
  // 回填只留白名单内、去重后的 id，不回显白名单外的原文。
  values.spokenLanguages = [...new Set(spokenLanguages.kept)].filter(
    isSpokenLanguageId,
  );
  if (!spokenLanguages.ok) {
    errors.spokenLanguages = "invalid";
  }

  if (
    Object.keys(errors).length > 0 ||
    suburb === undefined ||
    "error" in suburb ||
    city === undefined ||
    "error" in city ||
    raws.radiusKm === undefined
  ) {
    return { ok: false, errors, values };
  }

  return {
    ok: true,
    value: {
      homeSuburb: suburb.text,
      homeCity: city.text,
      radiusKm: Number(raws.radiusKm),
      categoryIds: categoryIds.kept,
      equipment: equipment.kept as EquipmentId[],
      // 一项不勾也带空数组：saveWorkerProfile 是整行覆盖，全部取消要能清空。
      spokenLanguages: spokenLanguages.kept as SpokenLanguageId[],
    },
  };
}

/**
 * 多选字段（Category / Equipment）的判定：每个条目必须是字符串、过
 * 白名单且不重复（File 等非字符串条目一律拒绝，#383 的约定）；返回
 * 只含字符串条目的勾选值（400 回填复选框用，未知值对应不上任何复选
 * 框，自然不勾）。合法时 kept 就是入库值。
 */
function parseMultiChoice(
  entries: FormDataEntryValue[],
  isKnown: (value: string) => boolean,
): { ok: boolean; kept: string[] } {
  const seen = new Set<string>();
  const kept: string[] = [];
  let ok = true;
  for (const entry of entries) {
    if (typeof entry !== "string") {
      ok = false;
      continue;
    }
    kept.push(entry);
    if (!isKnown(entry) || seen.has(entry)) {
      ok = false;
      continue;
    }
    seen.add(entry);
  }
  return { ok, kept };
}
