// 发布表单的最小解析（#168）：只做「字段是字符串、非空、价格能解析、
// 日期时间能按新西兰本地墙钟换算成 UTC」。Core 的拒绝（开始时间在
// 过去、领先超 60 天、开始晚于结束）映射到字段归 #144 拆出的下一张
// 子票；完整的不可信输入校验归第三张子票。纯函数，路由 action 与测试
// 都直接调。
import type { Cents } from "../core/money";
import { parseNzdToCents } from "../i18n/money";
import { nzLocalToUtc } from "../i18n/nz-time";

export type PublishField =
  | "title"
  | "description"
  | "price"
  | "date"
  | "start"
  | "end";

/**
 * 可扩展的错误码：本票只有最小解析四种，后续子票往里加（Core 拒绝映射、
 * 完整不可信输入校验）。
 */
export type PublishErrorCode =
  | "required"
  | "invalidPrice"
  | "invalidDate"
  | "invalidTime";

export type PublishFormResult =
  | {
      ok: true;
      input: {
        title: string;
        description: string;
        price: Cents;
        timeWindow: { start: Date; end: Date };
      };
    }
  | {
      ok: false;
      errors: Partial<Record<PublishField, PublishErrorCode>>;
      /** 用户原样输入，失败时回填表单（非字符串值记成空串）。 */
      values: Record<PublishField, string>;
    };

const DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

/** 日历上存在的日期（2027-02-30 这类进位日期不算）：与时区无关。 */
function isRealDate(date: string): boolean {
  const [year, month, day] = date.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

/** 取一个字段：字符串原样返回，File / null 记成空串（统一按 required 处理）。 */
function fieldString(form: FormData, name: PublishField): string | null {
  const value = form.get(name);
  return typeof value === "string" ? value : null;
}

export function parsePublishForm(form: FormData): PublishFormResult {
  const values = {
    title: "",
    description: "",
    price: "",
    date: "",
    start: "",
    end: "",
  } as Record<PublishField, string>;
  const errors: Partial<Record<PublishField, PublishErrorCode>> = {};

  for (const name of Object.keys(values) as PublishField[]) {
    const raw = fieldString(form, name);
    if (raw === null || raw.trim() === "") {
      errors[name] = "required";
    } else {
      values[name] = raw;
    }
  }

  const title = values.title.trim();
  const description = values.description.trim();

  let price: number | null = null;
  if (errors.price === undefined) {
    price = parseNzdToCents(values.price.trim());
    if (price === null) {
      errors.price = "invalidPrice";
    }
  }

  // 日期格式不对或日历上不存在就不再换算 start/end：
  // 一个 invalidDate 比连带的 invalidTime 都报清楚。
  let start: Date | null = null;
  let end: Date | null = null;
  if (errors.date === undefined) {
    if (!DATE_FORMAT.test(values.date) || !isRealDate(values.date)) {
      errors.date = "invalidDate";
    } else {
      if (errors.start === undefined) {
        start = nzLocalToUtc(values.date, values.start);
        if (start === null) {
          errors.start = "invalidTime";
        }
      }
      if (errors.end === undefined) {
        end = nzLocalToUtc(values.date, values.end);
        if (end === null) {
          errors.end = "invalidTime";
        }
      }
    }
  }

  if (Object.keys(errors).length > 0 || price === null || !start || !end) {
    return { ok: false, errors, values };
  }
  return {
    ok: true,
    input: { title, description, price, timeWindow: { start, end } },
  };
}
