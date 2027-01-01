// Worker 设置页 /worker/me（#384）：Worker 自己维护接单可见性的三个
// 条件——常驻 suburb / city + 接单半径（Service Area，ADR 0009）、感兴趣
// 的 Category（只能勾启用的）、拥有的 Equipment。loader 把当前资料（第一
// 次打开为空）与启用 Category 的显示串下发；action 先挡跨站 POST（403
// throw 给 root ErrorBoundary，#226），再 parseWorkerProfileForm 逐类拦截
// 不可信输入，失败 400 + 字段错误、不写库，成功 saveWorkerProfile 覆盖
// 保存。常驻 suburb 是位置隐私数据：错误只带固定错误码，不回显、不进日志。
// #489 起页首另有只读的 Tier 卡片：当前档、统计、并发上限与下一档缺口
//（tierProgress 派生，只下发本人的统计和规则阈值）。
// #761 起 PageHeader 下有「我的 Credential」链接：有记录处于提醒期或
//（未续期的）过期时链接旁出现标记（credentialAttention 只下发布尔，
// 记录本身是隐私数据不离开服务端）。
// #651 起页尾多一张「短信推送」表单卡片：免打扰时段与每日短信上限。
// #635 起 Tier 卡片后另有一张只读的 Reliability 卡片：分数、抢单阈值与
// 逐条扣分记录（Abandonment 分档 / Dispute 败诉 / #1048 起的 Recovery
// 拒绝返修、返修超时）、暂停或过低提示。数据
// 来自 marketplace 的 getReliability（只读、每次现算），日期在 loader 按
// 界面语言格式化，factors 剥掉 assignmentId 再下发（关联哪张单是隐私）。
// 两张表单共用本 action，按表单里的 intent 键分开（不新增路由），各自
// 的 400 / saved 结果也带 intent，互不打乱回显。saveWorkerProfile 是整行
// 覆盖，两支都先 getWorkerProfile 读出已有资料再合并保存。
// #1306 起页尾另有「收款银行账户」表单卡片（ADR 0015）：第三张表单，
// intent=bank-account。账号经 parseNzBankAccount 规范化后存进单独的表
//（不经过 saveWorkerProfile）；完整账号是隐私数据，loader 只下发户名和
// 掩码，保存成功的返回值不带账号——loaderData / actionData 都会序列化
// 进 HTML 和 .data 响应。唯一的例外是校验失败（400）：回填 Worker 自己
// 这次刚提交、没通过校验的户名和账号原串（#1613），不用整串重填。
// #1606（#1511 拆 3/3）起保存前另查银行 / 支行号是否在登记范围内
//（isRegisteredNzBankBranch）：位数对了但不在范围内的报
// unknownBankBranch、同样 400 不写库；库里已有的历史账号不受影响。
// #1525（#1480 拆 2/4）起页尾另有「退出登录」按钮：独立的原生表单 POST
// /logout 作废会话、回到首页，不经过本 action。
// #2009（#1504 拆 2/5）起 PageHeader 下另有「已被平台暂停接单」提示
//（共用组件 app/worker/ban-notice.tsx，接单列表 #2010 复用）：命令层
// myActiveBan 按 marketplace 的 clock 判定是否生效，loader 只下发理由
// 与到期日（operatorId 不离开服务端），解除或到期后不渲染。
import { useEffect, useId, useRef, useState } from "react";
import {
  Form,
  Link,
  data,
  useActionData,
  useFetcher,
  useLoaderData,
  useNavigation,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import type { Route } from "./+types/worker.me";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { credentialAttention } from "../core/credential-attention";
import { EQUIPMENT_IDS } from "../core/equipment";
import { SPOKEN_LANGUAGE_IDS } from "../core/spoken-language";
import {
  identityStatusFromLatest,
  type IdentityStatusSummary,
} from "../core/identity-verification";
import {
  getServerIdentityVerificationStore,
  getServerMarketplace,
} from "../core/marketplace.server";
import {
  RELIABILITY_CONFIG,
  type AbandonmentSeverity,
} from "../core/reliability";
import type { WorkerProfile } from "../core/ports/worker-profile";
import { tierForWorker } from "../core/tier";
import { tierProgress, type TierProgress } from "../core/tier-progress";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import {
  categoryDisplayName,
  t,
  type Lang,
  type MessageKey,
} from "../i18n";
import { operatorTextContent } from "../i18n/content-lang";
import { formatDayKey, localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { fillTemplate } from "../i18n/template";
import { getServerContentTranslator } from "../translate/translator.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { Field, Input, Select } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import { useFocusFirstError } from "../ui/use-focus-first-error";
import {
  bankEchoValue,
  MAX_BANK_ACCOUNT_NAME_LENGTH,
  parseBankAccountName,
  parseNzBankAccount,
} from "../worker/bank-account";
import { isRegisteredNzBankBranch } from "../worker/nz-bank-branches";
import { WorkerBanNotice } from "../worker/ban-notice";
import {
  SuburbCombobox,
  applyCityChange,
  matchOption,
} from "../worker/suburb-combobox";
import {
  MAX_PROFILE_TEXT_LENGTH,
  parseWorkerProfileForm,
  type WorkerProfileErrorCode,
  type WorkerProfileField,
} from "../worker/profile-form";
import {
  workRightsStatusFrom,
  type WorkRightsStatusName,
} from "../worker/work-rights-status";
import {
  parseSmsPreferencesForm,
  type SmsPreferencesErrorCode,
  type SmsPreferencesField,
} from "../worker/sms-preferences-form";

/** loader 下发的当前资料：字符串形态（radiusKm 也是），组件直接回填。 */
type ProfileValues = {
  homeSuburb: string;
  homeCity: string;
  radiusKm: string;
  categoryIds: string[];
  equipment: string[];
  /** 会说的语言（#2814）：id 数组，按勾选提交顺序原样回填。 */
  spokenLanguages: string[];
  /** 短信偏好（#651）：缺键（不限）下发空串。 */
  quietStart: string;
  quietEnd: string;
  dailySmsLimit: string;
};

/** loader 下发的 Reliability 卡片数据（#635）：日期已按界面语言格式化成
 *  字符串，factors 已剥掉 assignmentId（关联哪张单是隐私）与 claimId
 *（#1048：Recovery 扣分同理不暴露关联的 Claim），页面只需要种类、日期
 *  与扣分，组件只做展示、不重算任何「现在」相关的判定。 */
type ReliabilityView = {
  score: number;
  minScoreToGrab: number;
  grabBlock: "suspended" | "reliabilityLow" | null;
  suspendedUntil: string | null;
  // 判别联合（同 core 的 ReliabilityFactor）：disputeLoss 没有 severity、
  // recovery 没有 cause 以外的关联字段，组件按 kind 收窄后取对应文案键。
  factors: Array<
    | {
        kind: "abandonment";
        severity: AbandonmentSeverity;
        at: string;
        deduction: number;
      }
    | { kind: "noShow"; overturned: boolean; at: string; deduction: number }
    | { kind: "disputeLoss"; at: string; deduction: number }
    | {
        kind: "recovery";
        cause: "refused" | "timedOut";
        at: string;
        deduction: number;
      }
  >;
};

/** 收款银行账户表单的字段与错误码（#1306）：校验都在
 *  app/worker/bank-account.ts（位数、户名）和 nz-bank-branches.ts（银行 /
 *  支行范围，#1606），这里只把失败落到对应字段。 */
type BankAccountField = "accountName" | "accountNumber";
type BankAccountErrorCode =
  | "invalidAccountName"
  | "invalidBankAccount"
  | "unknownBankBranch";

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const repo = getServerRepository();
  // credentialAttention 与 tier 的读数用同一个 now（#761）。
  const now = new Date();
  const today = localDayKey(now);
  const identityStore = getServerIdentityVerificationStore();
  // #1160：tierForWorker 已顺带带回当前档的规则（#978），本页不再单独
  // 读一次 listTierRules。
  const [
    profile,
    categories,
    assessment,
    credentials,
    reliabilityDetail,
    bankAccount,
    ban,
    latest,
    latestVerified,
    verified,
  ] = await Promise.all([
    repo.getWorkerProfile(user.id),
    repo.listCategories(),
    tierForWorker(repo, user.id, now),
    repo.listWorkerCredentials(user.id),
    // #3311：用 reliabilityDetailFor 取代 getReliability——assessment
    // 同口径（查库次数相同），另带已撤销的 No-show（#2692 读取层跳过、
    // 不在 factors 里）供明细展示。
    getServerMarketplace().reliabilityDetailFor(user.id),
    repo.getWorkerBankAccount(user.id),
    // 被 Ban 的提示（#2009）：是否生效由命令层按 marketplace 的 clock
    // 判定（不拿本页的 now，测试才拨得动钟）；到期那一刻起不再算 Ban。
    commandsFor(user, getServerMarketplace()).myActiveBan(),
    // 身份核验入口的状态（#2520）与工作权利状态（#2842）：latestFor +
    // latestVerifiedFor + verifiedWorkerIds 各 1 次，与核验页同口径；
    // today 用本地日（expiresOn / visaExpiresOn < today 才算过期）。
    identityStore.latestFor(user.id),
    identityStore.latestVerifiedFor(user.id),
    identityStore.verifiedWorkerIds([user.id], today),
  ]);
  const identity = identityStatusFromLatest(latest, verified.has(user.id));
  const workRights = workRightsStatusFrom(latest, latestVerified, today);
  // Ban 理由按阅读者语言机翻（#3533）：运营文字没有存语言，先推断原文
  // 语言再翻；同语言返回 undefined，上游失败记日志后也返回 undefined——
  // 两种情况都不下发 translatedReason，页面显示原文、照常 200。译文只
  // 落 content_translations（不进进程内缓存，多实例约定）。
  const translatedReason =
    ban === null
      ? undefined
      : await getServerContentTranslator()(
          operatorTextContent(ban.reason, lang),
          lang,
        );
  // 城区选择（#2460，资料页城区选择 2/4）：城市全量名单 + 回填城市的
  // 城区名单随资料一起下发，水合后城市换下拉、城区换可过滤 combobox。
  // nz-suburbs 动态 import（同 profile-form：模块没有 .server 后缀，
  // 静态 import 会把约 234KB 表数据带进客户端包，smoke:prod 的 bundle
  // 特征串检查会红）。
  const { listCities, listSuburbsForCity, resolveSuburb } = await import(
    "../core/nz-suburbs"
  );
  // 旧写法回填前先解析成 LINZ 规范名（大小写不同、带长音符号的写法都能
  // 选中对应项）。注意第 2、3 档匹配可能改写 city（Petone + Wellington
  // 解析成 Lower Hutt），回填一律用返回的 city，否则城市下拉选不中。
  // 查不到的组合退回原值、城区名单为空——页面照旧手动输入，保存仍走
  // action 的 lookupSuburb 校验。
  const resolvedHome = resolveSuburb(profile?.homeSuburb, profile?.homeCity);
  const values: ProfileValues = {
    homeSuburb: resolvedHome?.suburb ?? profile?.homeSuburb ?? "",
    homeCity: resolvedHome?.city ?? profile?.homeCity ?? "",
    radiusKm: profile === undefined ? "" : String(profile.radiusKm),
    categoryIds: profile?.categoryIds ?? [],
    equipment: profile?.equipment ?? [],
    spokenLanguages: profile?.spokenLanguages ?? [],
    quietStart: profile?.quietStart ?? "",
    quietEnd: profile?.quietEnd ?? "",
    dailySmsLimit:
      profile?.dailySmsLimit === undefined
        ? ""
        : String(profile.dailySmsLimit),
  };
  // Reliability 卡片（#635）：判定全以 reliabilityDetailFor 的 assessment
  // 为准（它用 marketplace 自己的 clock，与这里的 now 是两个时钟，路由
  // 不重算暂停 / 过低）；下发前序列化——日期按界面语言格式化，factors
  // 剥掉 assignmentId 与 claimId（隐私：页面只见种类、日期与扣分）。
  // 明细最新在前（#2693）：格式化成日期字符串之前先按原始时间戳倒序排
  // （格式化后的串只有日期，同日先后会丢）；复制后再排，不原地改
  // reliabilityFor 返回的数组。sort 稳定，同一时刻的事件保持传入顺序。
  // 已撤销的 No-show（#3311）不在 assessment.factors 里（#2692 读取层
  // 跳过），按原始 noShowAt 合并进同一份明细再一起倒序（写法同
  // operator.workers.$id.tsx 的 reliabilityViewOf）；分值用 config 的
  // No-show 扣分（撤销时如数退还），同样不带 assignmentId。
  const entries: Array<
    | {
        at: Date;
        factor: (typeof reliabilityDetail.assessment.factors)[number];
      }
    | { at: Date; overturnedNoShowAt: Date }
  > = [
    ...reliabilityDetail.assessment.factors.map((factor) => ({
      at: factor.at,
      factor,
    })),
    ...reliabilityDetail.overturnedNoShows.map((entry) => ({
      at: entry.noShowAt,
      overturnedNoShowAt: entry.noShowAt,
    })),
  ];
  entries.sort((a, b) => b.at.getTime() - a.at.getTime());
  const reliability: ReliabilityView = {
    score: reliabilityDetail.assessment.score,
    minScoreToGrab: RELIABILITY_CONFIG.minScoreToGrab,
    grabBlock: reliabilityDetail.assessment.grabBlock ?? null,
    suspendedUntil:
      reliabilityDetail.assessment.suspendedUntil === undefined
        ? null
        : formatDayKey(
            localDayKey(reliabilityDetail.assessment.suspendedUntil),
            lang,
          ),
    // 按 kind 分派（写法同 core reliabilityFor 的 switch）：三元链会把新
    // kind 悄悄落进错误分支且不报类型错，default 用 never 兜底。
    factors: entries.map((entry) => {
      const at = formatDayKey(localDayKey(entry.at), lang);
      if ("overturnedNoShowAt" in entry) {
        return {
          kind: "noShow" as const,
          overturned: true,
          at,
          deduction: RELIABILITY_CONFIG.deductions.noShow,
        };
      }
      const factor = entry.factor;
      switch (factor.kind) {
        case "abandonment":
          return {
            kind: "abandonment",
            severity: factor.severity,
            at,
            deduction: factor.deduction,
          };
        case "noShow":
          // 只取日期 / 扣分：assignmentId 不下发（同 Abandonment，隐私）。
          return { kind: "noShow", overturned: false, at, deduction: factor.deduction };
        case "disputeLoss":
          return { kind: "disputeLoss", at, deduction: factor.deduction };
        case "recovery":
          // 只取 cause / 日期 / 扣分：claimId 不下发（#1048）。
          return {
            kind: "recovery",
            cause: factor.cause,
            at,
            deduction: factor.deduction,
          };
        default: {
          const missing: never = factor;
          return missing;
        }
      }
    }),
  };
  return {
    lang,
    // 被 Ban 的提示（#2009）：只下发理由与到期（operatorId / bannedAt
    // 是 Operator 侧审计数据，不离开服务端），expiresAt 转 ISO 供组件
    // 按界面语言格式化。translatedReason 只在真的拿到译文时才加键
    // （#3533）：同语言与上游失败都不留这个键。
    ban:
      ban === null
        ? null
        : {
            reason: ban.reason,
            expiresAt:
              ban.expiresAt === null ? null : ban.expiresAt.toISOString(),
            ...(translatedReason === undefined
              ? {}
              : { translatedReason }),
          },
    // 身份核验入口（#2520）：只下发状态与「重新提交待审核」布尔，不带
    // 记录、照片 ref 与驳回理由。
    identityStatus: identity.status,
    identityPendingResubmission: identity.pendingResubmission === true,
    // 工作权利只下发状态名（#2842）：visaExpiresOn 是隐私数据，不下发。
    workRightsStatus: workRights.status,
    // tierProgress 只按当前档规则取并发上限，传 tierForWorker 带回的
    // 这一条即可；仓库缺当前档时传空数组，由它兜底 DEFAULT_TIER_RULES。
    tier: tierProgress(assessment, assessment.rule ? [assessment.rule] : []),
    reliability,
    // 只下发布尔：记录本身（photoRef、licenceNumber 是隐私数据）不离开
    // 服务端，标记的判定规则见 credentialAttention（#761）。
    credentialAttention: credentialAttention(credentials, now),
    // 城区选择（#2460）：城市名单（六个大城市排最前，其余按字母序）与
    // 回填城市的城区名单（只含名称、不带坐标）。名单只经 loaderData 与
    // /worker/suburbs 下发，不写进客户端模块的常量（Watch out）。
    cities: listCities(),
    suburbs:
      resolvedHome === undefined ? [] : listSuburbsForCity(resolvedHome.city),
    profile: values,
    // 收款银行账户（#1306，ADR 0015）：只下发户名和掩码。完整账号是
    // 隐私数据，只有财务路由和导出能读，不进 loaderData（它会被序列化
    // 进 HTML 和 .data 响应）。
    bankAccount:
      bankAccount === undefined
        ? null
        : {
            accountName: bankAccount.accountName,
            masked: bankAccount.accountNumberMasked,
          },
    // 只把启用的 Category 给表单：停用的不渲染复选框，已存 id 自然不勾
    // （票面）。显示名在服务端拼好（同 operator.categories）。
    categories: categories
      .filter((category) => category.active)
      .map((category) => ({
        id: category.id,
        name: categoryDisplayName(lang, category),
      })),
  };
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能写库：先挡来源再读请求体。403 要 throw 交给 root
  // ErrorBoundary：return 裸 Response 会变成 actionData（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  const repo = getServerRepository();
  const form = await readFormData(request);
  // intent 严格取值（getAll：重复键 / File / 未知值一律 400，写法同
  // operator.categories.$categoryId 的停用分支）：不提交 intent 是原有
  // 资料表单，"sms-preferences" 是短信偏好表单（#651），
  // "bank-account" 是收款银行账户表单（#1306）。伪造 intent 的表单不能
  // 落进任何一个保存分支。
  const intents = form.getAll("intent");
  let intent: "profile" | "sms-preferences" | "bank-account";
  if (intents.length === 0) {
    intent = "profile";
  } else if (
    intents.length === 1 &&
    intents[0] === "sms-preferences"
  ) {
    intent = "sms-preferences";
  } else if (intents.length === 1 && intents[0] === "bank-account") {
    intent = "bank-account";
  } else {
    return data(null, { status: 400 });
  }

  // 收款银行账户分支（#1306，ADR 0015）：两个输入各自校验，任一失败就
  // 400、不写库。不读也不写 WorkerProfile（资料表单是整行覆盖保存）；
  // userId 只取登录会话，表单里夹带的不认——仓库层不查角色，靠上面的
  // requireRole("worker") 挡其他角色。
  if (intent === "bank-account") {
    const accountName = parseBankAccountName(form.get("accountName"));
    const accountNumber = parseNzBankAccount(form.get("accountNumber"));
    // 先位数、后范围（#1606，#1511 拆 3/3）：格式不对报 invalidBankAccount；
    // 格式对了再查银行 / 支行号是否在登记范围内，不在的报
    // unknownBankBranch。范围校验只接在这个保存入口，查的是 parse 之后的
    // 规范形——不进 parseNzBankAccount（mask、加密、历史账号的显示都调
    // 它），库里的历史账号不受影响（#1511）。两处调用的是同一个纯函数，
    // 结果一致。
    if (
      !accountName.ok ||
      !accountNumber.ok ||
      !isRegisteredNzBankBranch(accountNumber.value)
    ) {
      const errors: Partial<Record<BankAccountField, BankAccountErrorCode>> =
        {};
      if (!accountName.ok) {
        errors.accountName = "invalidAccountName";
      }
      if (!accountNumber.ok) {
        errors.accountNumber = "invalidBankAccount";
      } else if (!isRegisteredNzBankBranch(accountNumber.value)) {
        errors.accountNumber = "unknownBankBranch";
      }
      // 回填 Worker 这次自己刚提交的原串（#1613：校验失败后不用整串
      // 重填），账号也一样——没写库，值只来自本次表单、只回到提交者本人
      // 的这一次响应里，不经 loader，也不进日志和错误文案（ADR 0015）。
      return data(
        {
          intent: "bank" as const,
          errors,
          values: {
            accountName: bankEchoValue(form.get("accountName")),
            accountNumber: bankEchoValue(form.get("accountNumber")),
          },
        },
        { status: 400 },
      );
    }
    await repo.saveWorkerBankAccount(
      {
        userId: user.id,
        accountName: accountName.value,
        accountNumber: accountNumber.value,
      },
      new Date(),
    );
    // 成功后框架默认重验证 loader，页面显示掩码。
    return data({ intent: "bank" as const, saved: true });
  }

  // 短信偏好分支：先校验再查资料（没有资料没法合并保存，见下），全程
  // 失败不写库。
  if (intent === "sms-preferences") {
    const parsed = parseSmsPreferencesForm(form);
    if (!parsed.ok) {
      return data(
        { intent: "sms" as const, errors: parsed.errors, values: parsed.values },
        { status: 400 },
      );
    }
    const existing = await repo.getWorkerProfile(user.id);
    if (existing === undefined) {
      // WorkerProfile 的必填字段（Service Area 等）没法凭空补：没有资料
      // 时先让 Worker 填资料（issue #651 的 decided 决定 1），不写库。
      return data(
        { intent: "sms" as const, profileRequired: true },
        { status: 400 },
      );
    }
    // 去掉旧短信键再放解析结果：清空的偏好（结果缺键）要能覆盖掉旧值
    //（存储层整行覆盖、缺键写 NULL）。
    const { quietStart, quietEnd, dailySmsLimit, ...base } = existing;
    await repo.saveWorkerProfile({ ...base, ...parsed.value });
    return data({ intent: "sms" as const, saved: true });
  }

  // 资料分支：解析用全部 Category（含停用）：停用 id 与未知 id 同样落
  // invalid。
  const parsed = await parseWorkerProfileForm(form, await repo.listCategories());
  const existing = await repo.getWorkerProfile(user.id);
  if (!parsed.ok) {
    return data(
      { intent: "profile" as const, errors: parsed.errors, values: parsed.values },
      { status: 400 },
    );
  }
  // 保存资料时带上已有的短信偏好（decided：两个表单互不覆盖）。
  await repo.saveWorkerProfile({
    ...(existing === undefined ? {} : smsPreferenceKeys(existing)),
    userId: user.id,
    ...parsed.value,
  });
  // 成功后框架默认重验证 loader，页面回到新资料并显示 saved 提示。
  return data({ intent: "profile" as const, saved: true });
}

/** existing 里已设的短信偏好键（缺键不放）：资料表单保存时原样带上。 */
function smsPreferenceKeys(
  profile: WorkerProfile,
): Pick<WorkerProfile, "quietStart" | "quietEnd" | "dailySmsLimit"> {
  const keys: Pick<WorkerProfile, "quietStart" | "quietEnd" | "dailySmsLimit"> =
    {};
  if (profile.quietStart !== undefined) {
    keys.quietStart = profile.quietStart;
  }
  if (profile.quietEnd !== undefined) {
    keys.quietEnd = profile.quietEnd;
  }
  if (profile.dailySmsLimit !== undefined) {
    keys.dailySmsLimit = profile.dailySmsLimit;
  }
  return keys;
}

// 换城市拉城区名单（#2460）是 fetcher 往 /worker/suburbs 发 POST：React
// Router 默认在任何 action 之后重跑页面 loader，这里资料没变，白查一轮库。
// 只跳过这一种提交，资料表单、银行卡等本页 action 仍按默认重跑。
export function shouldRevalidate({
  formAction,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (formAction === "/worker/suburbs") {
    return false;
  }
  return defaultShouldRevalidate;
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "worker.me.metaTitle") }];
}

/** 「我的」页核验入口旁的状态文字（#2520）：重新提交待审核单独一句；
 *  #2842 起身份已通过且（没有待审核的重新提交时）工作权利过期 / 缺失，
 *  换成对应的警示句——不叠加「请重新提交」：提交里会重新声明工作权利。 */
function identityStatusKey(
  status: IdentityStatusSummary["status"],
  pendingResubmission: boolean,
  workRightsStatus: WorkRightsStatusName,
) {
  if (status === "verified" && !pendingResubmission) {
    if (workRightsStatus === "expired") {
      return "identity.status.workRightsExpired";
    }
    if (workRightsStatus === "none") {
      return "identity.status.workRightsMissing";
    }
  }
  switch (status) {
    case "none":
      return "identity.status.none";
    case "pending":
      return "identity.status.pending";
    case "verified":
      return pendingResubmission
        ? "identity.status.verifiedPendingResubmission"
        : "identity.status.verified";
    case "rejected":
      return "identity.status.rejected";
    case "expired":
      return "identity.status.expired";
  }
}

export default function WorkerMePage() {
  // credentialAttention 在这里是 loader 下发的布尔（判定在服务端），
  // 改名避免遮蔽上面 import 的同名纯函数。
  const {
    lang,
    ban,
    identityStatus,
    identityPendingResubmission,
    workRightsStatus,
    tier,
    reliability,
    profile,
    categories,
    bankAccount,
    credentialAttention: attention,
    // 城区选择（#2460）：城市全量名单与回填城市的城区名单（loader 已把
    // 旧写法解析成规范名，名字里的城区属于 savedCity 那个城市）。
    cities,
    suburbs: savedSuburbs,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  // 核验入口旁的状态文字（#2520；#2842 起含工作权利警示句）：警示句用
  // 警示色，与核验页的警示卡片同一口径。
  const identityStatusText = identityStatusKey(
    identityStatus,
    identityPendingResubmission,
    workRightsStatus,
  );
  const identityWorkRightsBlocked =
    identityStatusText === "identity.status.workRightsExpired" ||
    identityStatusText === "identity.status.workRightsMissing";
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  // 三张表单各自的提交中：带 intent=sms-preferences 的是短信偏好表单，
  // 带 intent=bank-account 的是银行账户表单，都不带的是资料表单（写法同
  // operator.categories.$categoryId 的两分支）。
  const submittingSms =
    submitting && navigation.formData?.get("intent") === "sms-preferences";
  const submittingBank =
    submitting && navigation.formData?.get("intent") === "bank-account";
  const submittingProfile = submitting && !submittingSms && !submittingBank;

  // action 的结果先按 intent 收窄（#651 起多张表单共用 action，互不打乱
  // 回显）：各自的 400（errors + values）回填用户输入；首次进入 / 保存
  // 成功后用 loader 的当前资料（成功后 loader 重验证，值与刚保存的一致）。
  // intent 非法时 data 是 null，先排掉再取键。
  const profileFailure =
    actionData != null && actionData.intent === "profile" && "errors" in actionData
      ? actionData
      : undefined;
  const profileSaved =
    actionData != null && actionData.intent === "profile" && "saved" in actionData;
  const smsFailure =
    actionData != null && actionData.intent === "sms" && "errors" in actionData
      ? actionData
      : undefined;
  const smsSaved =
    actionData != null && actionData.intent === "sms" && "saved" in actionData;
  const smsProfileRequired =
    actionData != null &&
    actionData.intent === "sms" &&
    "profileRequired" in actionData;
  // 表单级错误关联到表单本身（WRK-026）：profileRequired 是「Worker 还没有
  // 资料」，三个输入框的值没错，不加 aria-invalid——focusFirstError 按
  // aria-invalid 找聚焦目标，标在框上会把焦点带进没错的字段。
  const smsProfileRequiredId = useId();
  const bankFailure =
    actionData != null && actionData.intent === "bank" && "errors" in actionData
      ? actionData
      : undefined;
  const bankSaved =
    actionData != null && actionData.intent === "bank" && "saved" in actionData;

  // 保存失败时滚动并聚焦本表单第一个出错字段（#2465）：trigger 各自用
  // 上面按 intent 收窄过的 failure，不能传整个 actionData——一张表单出错
  // 会把焦点带去别的表单。哪个字段错了由 aria-invalid 表达（Field 的
  // error prop、下面复选框组的组级错误），hook 不认识具体字段。
  const profileFormRef = useRef<HTMLFormElement>(null);
  const smsFormRef = useRef<HTMLFormElement>(null);
  const bankFormRef = useRef<HTMLFormElement>(null);
  useFocusFirstError(profileFormRef, profileFailure);
  useFocusFirstError(smsFormRef, smsFailure);
  useFocusFirstError(bankFormRef, bankFailure);

  // 银行账户表单（#1306，ADR 0015；#1613）：400 时两个框都回填 Worker
  // 自己这次刚提交、没通过校验的原串（没写库；已保存的账号仍然只显示
  // 掩码）。账号框是受控的，保存成功后清掉 Worker 刚敲的原串——此后页面
  // 上只有掩码；useActionData 每次提交都给新对象，连着保存两次也各清
  // 一次。初值取 400 的回显：SSR 首屏（无 JS 的整页提交）和重新挂载时
  // 输入框才有值；挂载之后不再跟着 actionData 改——带 JS 提交时框里就是
  // Worker 自己敲的值，提交期间继续敲的不该被回显覆盖（同页另外两张
  // 表单也是这样）。
  const bankErrors: Partial<Record<BankAccountField, BankAccountErrorCode>> =
    bankFailure?.errors ?? {};
  const bankErrorFor = (field: BankAccountField): string | undefined => {
    const code = bankErrors[field];
    return code === undefined ? undefined : t(lang, `worker.me.error.${code}`);
  };
  const [draftAccountNumber, setDraftAccountNumber] = useState(
    bankFailure?.values.accountNumber ?? "",
  );
  useEffect(() => {
    if (bankSaved) {
      setDraftAccountNumber("");
    }
  }, [actionData, bankSaved]);

  // 资料表单的回填：400 时用提交值，否则 loader 的当前资料（两种形状
  // 都有资料表单的五个字段；短信三项只来自 loader，见 smsFilled）。
  const filled = profileFailure?.values ?? profile;
  const errors: Partial<Record<WorkerProfileField, WorkerProfileErrorCode>> =
    profileFailure?.errors ?? {};
  const errorFor = (field: WorkerProfileField): string | undefined => {
    const code = errors[field];
    if (code === undefined) {
      return undefined;
    }
    // 接单半径的格式错误（abc、1.5，#3809）：也报写明 1–200 的那条——通用
    // 的 invalid 文案被 categoryIds、equipment、spokenLanguages 共用，不能改。
    if (field === "radiusKm" && code === "invalid") {
      return t(lang, "worker.me.error.outOfRange");
    }
    return t(lang, `worker.me.error.${code}`);
  };
  const categoryError = errorFor("categoryIds");
  const equipmentError = errorFor("equipment");
  const spokenLanguagesError = errorFor("spokenLanguages");

  // 短信偏好表单：回填与错误同上，只是另一组字段。
  const smsFilled = smsFailure?.values ?? {
    quietStart: profile.quietStart,
    quietEnd: profile.quietEnd,
    dailySmsLimit: profile.dailySmsLimit,
  };
  const smsErrors: Partial<
    Record<SmsPreferencesField, SmsPreferencesErrorCode>
  > = smsFailure?.errors ?? {};
  const smsErrorFor = (field: SmsPreferencesField): string | undefined => {
    const code = smsErrors[field];
    return code === undefined ? undefined : t(lang, `worker.me.error.${code}`);
  };

  // 城区选择（#2460）：水合后城市换成下拉、城区换成可过滤 combobox；SSR
  // 与水合前仍是两个原生 Input（不开 JS 照旧整页提交，服务端校验不变）。
  // 选中值只在挂载时从回填算一次（写法同上面的 draftAccountNumber：挂载
  // 后不跟着 loaderData / actionData 改——带 JS 提交后框里就是 Worker
  // 刚提交的值）。400 回显的是用户原文，可能不在名单里：按名单不区分
  // 大小写（含长音符号）匹配，匹配到换规范写法，匹配不到原样显示在输入框。
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    setHydrated(true);
  }, []);
  const [initialSelection] = useState(() => ({
    city: matchOption(cities, filled.homeCity) ?? "",
    suburb: matchOption(savedSuburbs, filled.homeSuburb) ?? filled.homeSuburb,
  }));
  const [cityDraft, setCityDraft] = useState(initialSelection.city);
  const [suburbDraft, setSuburbDraft] = useState(initialSelection.suburb);
  // 换城市拉新名单：/worker/suburbs 只有 action，POST 城市返回该城市的
  // 城区名（城区名单来自用户资料页，同照片一样只给当前会话，不进共享
  // 缓存）。没选城市不发请求（接口对空城市返回空名单，白拉一次）。
  const suburbsFetcher = useFetcher<{ suburbs: string[] }>();
  // 响应只带名单、不带城市：归属按最近一次提交的城市记（同一 fetcher 的
  // 再次 submit 会取代在途请求，响应只会是最后一次提交的）。到达后记进
  // state（ref 不触发重渲染，名单要在响应一到就换上）。
  const requestedCityRef = useRef<string | null>(null);
  const [fetchedSuburbs, setFetchedSuburbs] = useState<{
    city: string;
    suburbs: readonly string[];
  } | null>(null);
  useEffect(() => {
    const city = requestedCityRef.current;
    if (suburbsFetcher.data !== undefined && city !== null) {
      setFetchedSuburbs({ city, suburbs: suburbsFetcher.data.suburbs });
    }
  }, [suburbsFetcher.data]);
  const pickCity = (nextCity: string) => {
    const next = applyCityChange(
      { city: cityDraft, suburb: suburbDraft },
      nextCity,
    );
    setCityDraft(next.city);
    setSuburbDraft(next.suburb);
    if (nextCity !== "") {
      requestedCityRef.current = nextCity;
      suburbsFetcher.submit(
        { city: nextCity },
        { method: "post", action: "/worker/suburbs" },
      );
    }
  };
  // 请求失败时名单回退到「仍是挂载城市才有的 loader 名单」——不拿旧城市
  // 的名单冒充新城市，页面照旧手动输入，保存照样过 action 的服务端校验。
  let suburbOptions: readonly string[];
  if (cityDraft === "" || suburbsFetcher.state !== "idle") {
    // 没选城市，或换城市后的名单还在路上：不拿旧城市的名单冒充。
    suburbOptions = [];
  } else if (fetchedSuburbs !== null && fetchedSuburbs.city === cityDraft) {
    suburbOptions = fetchedSuburbs.suburbs;
  } else {
    suburbOptions = cityDraft === initialSelection.city ? savedSuburbs : [];
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "worker.me.title")}
        description={t(lang, "worker.me.description")}
      />
      {/* 被 Ban 的暂停接单提示（#2009）：锚点 id="ban" 整页唯一，后面的
          Ban 通知（#2011）点进来落在这里；ban 为 null 时不渲染。 */}
      <WorkerBanNotice lang={lang} ban={ban} />
      {/* 「我的 Credential」入口（#761）：有记录处于提醒期或（未续期的）
          过期时，链接旁出现标记，点进去处理；判定在 loader（布尔下发）。 */}
      {/* #2645：入口区分两行——资质（含 attention 徽章）与 Auto-Grab 一行，
          身份核验入口和它的状态文字独立成一行，状态归属一眼可见。 */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/worker/credentials"
            className="font-semibold text-primary hover:underline"
          >
            {t(lang, "worker.me.credentialsLink")}
          </Link>
          {attention && (
            <span className="inline-flex items-center rounded-full bg-warning-soft px-2.5 py-1 text-[13px] font-semibold text-warning">
              {t(lang, "worker.me.credentialsAttention")}
            </span>
          )}
          {/* 可工作时间入口（#3164）：每周时段在独立子页设置。 */}
          <Link
            to="/worker/me/availability"
            className="font-semibold text-primary hover:underline"
          >
            {t(lang, "worker.me.availabilityLink")}
          </Link>
          {/* Auto-Grab Rule 入口（#1907）：条件在独立子页设置。 */}
          <Link
            to="/worker/me/auto-grab"
            className="font-semibold text-primary hover:underline"
          >
            {t(lang, "worker.me.autoGrabLink")}
          </Link>
        </div>
        {/* 身份核验入口（#2520）：链接旁显示当前状态，状态在 loader 推导。
            #2645：链接和状态文字在 identity-entry 里成组、独立成行，不和
            资质入口挤在同一行。 */}
        <div data-testid="identity-entry" className="flex items-center gap-2">
          <Link
            to="/worker/identity"
            className="font-semibold text-primary hover:underline"
          >
            {t(lang, "identity.me.entry")}
          </Link>
          <span
            data-testid="identity-status"
            className={
              identityWorkRightsBlocked
                ? "text-sm text-destructive"
                : "text-sm text-muted-foreground"
            }
          >
            {t(lang, identityStatusText)}
          </span>
        </div>
      </div>
      {/* Tier 卡片是只读展示，不进下面的表单（#489）；Reliability 卡片
          同样只读（#635）。 */}
      {/* Card 不透传属性：外包一层带名称的 section，e2e 才能按 region 定位
          （#847，写法同 worker.credentials）。 */}
      <section aria-label={t(lang, "worker.me.tier.section")}>
        <TierCard lang={lang} tier={tier} />
      </section>
      <ReliabilityCard lang={lang} reliability={reliability} />
      <Form
        ref={profileFormRef}
        method="post"
        aria-label={t(lang, "worker.me.section.serviceArea")}
      >
        <div className="flex flex-col gap-6">
          <Card>
            <CardTitle>{t(lang, "worker.me.section.serviceArea")}</CardTitle>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              {/* 城区选择（#2460）：水合后城市换下拉、城区换可过滤
                  combobox（结构见 suburb-combobox.tsx）；SSR 与水合前仍是
                  两个原生 Input（不开 JS 照旧整页提交，提交字段名不变，
                  服务端校验不变）。换城市清空已选城区并拉新名单，名单
                  过滤与无匹配提示的文案由 t() 传入。城市排在城区前面：
                  与「先选城市，再输入城区名筛选」的提示顺序一致。 */}
              <Field
                label={t(lang, "worker.me.field.homeCity")}
                error={errorFor("homeCity")}
              >
                {(control) =>
                  hydrated ? (
                    <Select
                      {...control}
                      name="homeCity"
                      value={cityDraft}
                      onChange={(event) => pickCity(event.target.value)}
                    >
                      {/* 没选城市时的占位项：值为空串，提交空串走原有
                          校验（required）。 */}
                      <option value="">
                        {t(lang, "worker.me.field.homeCityPlaceholder")}
                      </option>
                      {cities.map((cityName) => (
                        <option key={cityName} value={cityName}>
                          {cityName}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <Input
                      {...control}
                      name="homeCity"
                      autoComplete="off"
                      maxLength={MAX_PROFILE_TEXT_LENGTH}
                      defaultValue={filled.homeCity}
                    />
                  )
                }
              </Field>
              <Field
                label={t(lang, "worker.me.field.homeSuburb")}
                help={
                  hydrated
                    ? t(lang, "worker.me.field.homeSuburbFilterHelp")
                    : undefined
                }
                error={errorFor("homeSuburb")}
              >
                {(control) =>
                  hydrated ? (
                    <SuburbCombobox
                      {...control}
                      name="homeSuburb"
                      value={suburbDraft}
                      onChange={setSuburbDraft}
                      suburbs={suburbOptions}
                      maxLength={MAX_PROFILE_TEXT_LENGTH}
                      listLabel={t(lang, "worker.me.field.homeSuburbOptions")}
                      noMatchText={t(
                        lang,
                        "worker.me.field.homeSuburbNoMatch",
                      )}
                    />
                  ) : (
                    <Input
                      {...control}
                      name="homeSuburb"
                      autoComplete="off"
                      maxLength={MAX_PROFILE_TEXT_LENGTH}
                      defaultValue={filled.homeSuburb}
                    />
                  )
                }
              </Field>
              <Field
                label={t(lang, "worker.me.field.radiusKm")}
                help={t(lang, "worker.me.field.radiusKmHelp")}
                error={errorFor("radiusKm")}
              >
                {(control) => (
                  <Input
                    {...control}
                    name="radiusKm"
                    inputMode="numeric"
                    maxLength={3}
                    defaultValue={filled.radiusKm}
                  />
                )}
              </Field>
            </div>
          </Card>
          {/* 多选复选框组（写法同 requester.jobs.new 的 Equipment 组，
              #383）：一项不勾也合法（没资料的 Worker 看不到任何 Job 是已知
              行为）；legend 用 sr-only，区块标题已在 CardTitle。 */}
          <Card>
            <CardTitle>{t(lang, "worker.me.section.categories")}</CardTitle>
            <fieldset className="mt-4">
              <legend className="sr-only">
                {t(lang, "worker.me.section.categories")}
              </legend>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {categories.map((category) => (
                  <label
                    key={category.id}
                    className="flex min-h-11 items-center gap-2 text-sm"
                  >
                    <input
                      type="checkbox"
                      name="categoryIds"
                      value={category.id}
                      defaultChecked={filled.categoryIds.includes(category.id)}
                      // 组级错误标在每个选项上：aria-invalid 是
                      // focusFirstError（#2465）的聚焦目标，读屏也播报
                      // （写法同 worker.assignments.$assignmentId 的评分组）。
                      aria-invalid={
                        categoryError !== undefined ? "true" : undefined
                      }
                      aria-describedby={
                        categoryError !== undefined
                          ? "worker-me-categories-error"
                          : undefined
                      }
                      className="size-4 accent-primary"
                    />
                    {category.name}
                  </label>
                ))}
              </div>
              {categoryError !== undefined && (
                <p
                  id="worker-me-categories-error"
                  className="mt-1.5 text-[13px] text-destructive"
                >
                  {categoryError}
                </p>
              )}
            </fieldset>
          </Card>
          <Card>
            <CardTitle>{t(lang, "worker.me.section.equipment")}</CardTitle>
            <fieldset className="mt-4">
              <legend className="sr-only">
                {t(lang, "worker.me.section.equipment")}
              </legend>
              <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-x-6">
                {EQUIPMENT_IDS.map((id) => (
                  <label
                    key={id}
                    className="flex min-h-11 items-center gap-2 text-sm"
                  >
                    <input
                      type="checkbox"
                      name="equipment"
                      value={id}
                      defaultChecked={filled.equipment.includes(id)}
                      aria-invalid={
                        equipmentError !== undefined ? "true" : undefined
                      }
                      aria-describedby={
                        equipmentError !== undefined
                          ? "worker-me-equipment-error"
                          : undefined
                      }
                      className="size-4 accent-primary"
                    />
                    {t(lang, `common.equipment.${id}`)}
                  </label>
                ))}
              </div>
              {equipmentError !== undefined && (
                <p
                  id="worker-me-equipment-error"
                  className="mt-1.5 text-[13px] text-destructive"
                >
                  {equipmentError}
                </p>
              )}
            </fieldset>
          </Card>
          {/* 会说的语言（#2814）：不必填，一项不勾存空数组；多选写法
              同上面的 Equipment 卡（fieldset + legend，错误提示用
              aria-describedby 关联到复选框）。 */}
          <Card>
            <CardTitle>{t(lang, "spokenLanguage.section")}</CardTitle>
            <fieldset className="mt-4">
              <legend className="sr-only">
                {t(lang, "spokenLanguage.section")}
              </legend>
              <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-x-6">
                {SPOKEN_LANGUAGE_IDS.map((id) => (
                  <label
                    key={id}
                    className="flex min-h-11 items-center gap-2 text-sm"
                  >
                    <input
                      type="checkbox"
                      name="spokenLanguages"
                      value={id}
                      defaultChecked={filled.spokenLanguages.includes(id)}
                      aria-invalid={
                        spokenLanguagesError !== undefined ? "true" : undefined
                      }
                      aria-describedby={
                        spokenLanguagesError !== undefined
                          ? "worker-me-spoken-languages-error"
                          : undefined
                      }
                      className="size-4 accent-primary"
                    />
                    {t(lang, `spokenLanguage.${id}`)}
                  </label>
                ))}
              </div>
              {spokenLanguagesError !== undefined && (
                <p
                  id="worker-me-spoken-languages-error"
                  className="mt-1.5 text-[13px] text-destructive"
                >
                  {spokenLanguagesError}
                </p>
              )}
            </fieldset>
            <p className="mt-1.5 text-[13px] text-muted-foreground">
              {t(lang, "spokenLanguage.help")}
            </p>
          </Card>
          <div className="flex items-center gap-3">
            <Button
              type="submit"
              loading={submittingProfile}
              loadingLabel={t(lang, "worker.me.saving")}
            >
              {t(lang, "worker.me.save")}
            </Button>
            {profileSaved && (
              <p role="status" className="text-sm text-muted-foreground">
                {t(lang, "worker.me.saved")}
              </p>
            )}
          </div>
        </div>
      </Form>
      {/* 短信推送（#651）：独立的表单卡片——与资料表单分开提交，资料表单
          的 400 回显不会被这张卡片打乱，反之亦然。 */}
      <Form
        ref={smsFormRef}
        method="post"
        aria-label={t(lang, "worker.me.sms.section")}
        aria-describedby={smsProfileRequired ? smsProfileRequiredId : undefined}
      >
        <input type="hidden" name="intent" value="sms-preferences" />
        <Card>
          <CardTitle>{t(lang, "worker.me.sms.section")}</CardTitle>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(lang, "worker.me.sms.description")}
          </p>
          {smsProfileRequired && (
            <p
              id={smsProfileRequiredId}
              className="mt-1.5 text-[13px] text-destructive"
            >
              {t(lang, "worker.me.error.profileRequired")}
            </p>
          )}
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Field
              label={t(lang, "worker.me.sms.field.quietStart")}
              error={smsErrorFor("quietStart")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="quietStart"
                  autoComplete="off"
                  maxLength={5}
                  defaultValue={smsFilled.quietStart}
                />
              )}
            </Field>
            <Field
              label={t(lang, "worker.me.sms.field.quietEnd")}
              error={smsErrorFor("quietEnd")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="quietEnd"
                  autoComplete="off"
                  maxLength={5}
                  defaultValue={smsFilled.quietEnd}
                />
              )}
            </Field>
            <Field
              label={t(lang, "worker.me.sms.field.dailySmsLimit")}
              error={smsErrorFor("dailySmsLimit")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="dailySmsLimit"
                  autoComplete="off"
                  inputMode="numeric"
                  maxLength={2}
                  defaultValue={smsFilled.dailySmsLimit}
                />
              )}
            </Field>
          </div>
          <div className="mt-4 flex items-center gap-3">
            <Button
              type="submit"
              loading={submittingSms}
              loadingLabel={t(lang, "worker.me.saving")}
            >
              {t(lang, "worker.me.sms.save")}
            </Button>
            {smsSaved && (
              <p role="status" className="text-sm text-muted-foreground">
                {t(lang, "worker.me.sms.saved")}
              </p>
            )}
          </div>
        </Card>
      </Form>
      {/* 收款银行账户（#1306，ADR 0015）：与另外两张表单分开提交。已存
          的账户只显示户名和掩码，账号输入框不预填；校验失败时两个框回填
          Worker 刚提交的原串（#1613）。id 是 payoutFailed 通知的跳转
          锚点（#2831 2/2）。 */}
      <Form
        ref={bankFormRef}
        method="post"
        id="bank-account"
        aria-label={t(lang, "worker.me.bank.section")}
      >
        <input type="hidden" name="intent" value="bank-account" />
        <Card>
          <CardTitle>{t(lang, "worker.me.bank.section")}</CardTitle>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(lang, "worker.me.bank.description")}
          </p>
          {bankAccount === null ? (
            <p className="mt-4 text-sm text-muted-foreground">
              {t(lang, "worker.me.bank.none")}
            </p>
          ) : (
            <div className="mt-4 border-t border-border pt-4">
              <p className="text-sm font-medium">
                {t(lang, "worker.me.bank.current")}
              </p>
              <dl className="mt-2 grid gap-4 sm:grid-cols-2">
                <TierStat
                  label={t(lang, "worker.me.bank.field.accountName")}
                  value={bankAccount.accountName}
                />
                <TierStat
                  label={t(lang, "worker.me.bank.field.accountNumber")}
                  value={bankAccount.masked}
                />
              </dl>
            </div>
          )}
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Field
              label={t(lang, "worker.me.bank.field.accountName")}
              error={bankErrorFor("accountName")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="accountName"
                  autoComplete="off"
                  maxLength={MAX_BANK_ACCOUNT_NAME_LENGTH}
                  // 改账号时户名默认带出原值（#3310）：400 回填刚提交的
                  // 原串，否则用 loader 下发的当前户名。账号不预填——
                  // 页面只有掩码，完整账号不出服务端（#1306）。
                  defaultValue={
                    bankFailure?.values.accountName ??
                    bankAccount?.accountName ??
                    ""
                  }
                />
              )}
            </Field>
            <Field
              label={t(lang, "worker.me.bank.field.accountNumber")}
              error={bankErrorFor("accountNumber")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="accountNumber"
                  autoComplete="off"
                  value={draftAccountNumber}
                  onChange={(event) => setDraftAccountNumber(event.target.value)}
                />
              )}
            </Field>
          </div>
          <div className="mt-4 flex items-center gap-3">
            <Button
              type="submit"
              loading={submittingBank}
              loadingLabel={t(lang, "worker.me.saving")}
            >
              {t(lang, "worker.me.bank.save")}
            </Button>
            {bankSaved && (
              <p role="status" className="text-sm text-muted-foreground">
                {t(lang, "worker.me.bank.saved")}
              </p>
            )}
          </div>
        </Card>
      </Form>
      {/* 退出登录（#1480 拆 2/4）：/logout 是没有组件的 resource route，必须用
          原生 <form> 整页提交（React Router 的 <Form> 走 fetch），也不能嵌进
          上面任何一张 intent 表单（HTML 不允许嵌套 form）。不经过本 action。 */}
      <form method="post" action="/logout">
        <Button type="submit" variant="secondary">
          {t(lang, "common.ui.signOut")}
        </Button>
      </form>
    </div>
  );
}

/** 只读卡片的一行统计：标签在上、数值在下（#489；Tier、Reliability
 *  与收款银行账户的已存账户共用）。 */
function TierStat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="mt-1 font-medium tabular-nums">{value}</dd>
    </div>
  );
}

/**
 * 只读的 Tier 卡片（#489）：当前档、统计与并发上限；有下一档时列出缺口
 * （还差的单数、平均分门槛、Credential），已是最高档则显示已达最高档。
 * 数字与文案分开渲染（t 不支持插值，写法同 warranty 的「数值 + 单位」）；
 * 平均分与门槛按一位小数显示（对齐 numeric(2,1)）。
 */
function TierCard({ lang, tier }: { lang: Lang; tier: TierProgress }) {
  const average =
    tier.stats.averageRating === null
      ? t(lang, "worker.me.tier.noRating")
      : tier.stats.averageRating.toFixed(1);
  const next = tier.next;
  return (
    <Card>
      <CardTitle>{t(lang, "worker.me.tier.section")}</CardTitle>
      <dl className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <TierStat
          label={t(lang, "worker.me.tier.current")}
          value={t(lang, `worker.me.tier.${tier.tier}`)}
        />
        <TierStat
          label={t(lang, "worker.me.tier.completedJobs")}
          value={String(tier.stats.completedJobs)}
        />
        <TierStat label={t(lang, "worker.me.tier.averageRating")} value={average} />
        <TierStat
          label={t(lang, "worker.me.tier.ratingCount")}
          value={String(tier.stats.ratingCount)}
        />
        <TierStat
          label={t(lang, "worker.me.tier.maxConcurrent")}
          value={String(tier.maxConcurrent)}
        />
      </dl>
      {next === undefined ? (
        <p className="mt-4 text-sm text-muted-foreground">
          {t(lang, "worker.me.tier.reachedTop")}
        </p>
      ) : (
        <div className="mt-4 border-t border-border pt-4">
          <p className="text-sm font-medium">
            {t(lang, "worker.me.tier.next")}
            {t(lang, "common.punct.colon")}
            {t(lang, `worker.me.tier.${next.tier}`)}
          </p>
          <ul className="mt-2 flex flex-col gap-1 text-sm text-muted-foreground">
            {next.jobsShort > 0 && (
              <li>
                {t(lang, "worker.me.tier.jobsShortBefore")}{" "}
                <span className="tabular-nums">{next.jobsShort}</span>{" "}
                {t(lang, "worker.me.tier.jobsShortAfter")}
              </li>
            )}
            {next.minAverageRating !== null && !next.ratingMet && (
              <li>
                {t(lang, "worker.me.tier.minAverageRating")}{" "}
                <span className="tabular-nums">
                  {next.minAverageRating.toFixed(1)}
                </span>
              </li>
            )}
            {next.requiresCredential && (
              <li>{t(lang, "worker.me.tier.requiresCredential")}</li>
            )}
          </ul>
        </div>
      )}
    </Card>
  );
}

/**
 * 按扣分记录种类取文案键：switch 按 kind 穷尽（写法同 loader 的序列化
 * 分派——三元链会把新 kind 悄悄显示成旧种类且不报类型错），default 用
 * never 兜底；recovery 按 cause 分两个键（#1048，拒绝返修 / 返修超时）。
 */
function reliabilityFactorKey(
  factor: ReliabilityView["factors"][number],
): MessageKey {
  switch (factor.kind) {
    case "abandonment":
      return `worker.me.reliability.${factor.severity}`;
    case "noShow":
      return "worker.me.reliability.noShow";
    case "disputeLoss":
      return "worker.me.reliability.disputeLoss";
    case "recovery":
      return factor.cause === "refused"
        ? "worker.me.reliability.recoveryRefused"
        : "worker.me.reliability.recoveryTimedOut";
    default: {
      const missing: never = factor;
      return missing;
    }
  }
}

/**
 * 一条扣分记录的分值文案：撤销的 No-show 已如数退还（#3311），显示
 * 「已撤销，已还 n 分」而不是 −n；其余种类仍显示 −扣分数。t 不支持
 * 插值，分值用 fillTemplate 填（写法同 operator.workers.$id.tsx）。
 */
function reliabilityFactorPoints(
  lang: Lang,
  factor: ReliabilityView["factors"][number],
): string {
  if (factor.kind === "noShow" && factor.overturned) {
    return fillTemplate(t(lang, "worker.me.reliability.overturned"), {
      n: String(factor.deduction),
    });
  }
  return `−${factor.deduction}`;
}

/**
 * 只读的 Reliability 卡片（#635）：分数、抢单阈值与逐条扣分记录
 * （Abandonment 分档 / No-show / Dispute 败诉 / Recovery 拒绝返修、
 * 返修超时，日期与扣分由 loader 下发）。已撤销的 No-show（#3311）
 * 同样一行，分值处显示「已撤销，已还 n 分」。暂停
 * （带到期日）与过低提示按 grabBlock 显示、同一时间只显示一种（暂停
 * 优先的判定在 core 的 reliabilityFor，路由不重算）；数字与文案分开
 * 渲染（t 不支持插值，写法同 TierCard）。
 */
function ReliabilityCard({
  lang,
  reliability,
}: {
  lang: Lang;
  reliability: ReliabilityView;
}) {
  return (
    <Card>
      <CardTitle>{t(lang, "worker.me.reliability.section")}</CardTitle>
      <dl className="mt-4 grid gap-4 sm:grid-cols-2">
        <TierStat
          label={t(lang, "worker.me.reliability.score")}
          value={String(reliability.score)}
        />
        <TierStat
          label={t(lang, "worker.me.reliability.minScoreToGrab")}
          value={String(reliability.minScoreToGrab)}
        />
      </dl>
      {reliability.grabBlock === "suspended" &&
        reliability.suspendedUntil !== null && (
          <div className="mt-4">
            <Alert tone="warning">
              {t(lang, "worker.me.reliability.suspendedBefore")}{" "}
              <span className="tabular-nums">
                {reliability.suspendedUntil}
              </span>
            </Alert>
          </div>
        )}
      {reliability.grabBlock === "reliabilityLow" && (
        <div className="mt-4">
          <Alert tone="warning">{t(lang, "worker.me.reliability.low")}</Alert>
        </div>
      )}
      {reliability.factors.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">
          {t(lang, "worker.me.reliability.empty")}
        </p>
      ) : (
        <div className="mt-4 border-t border-border pt-4">
          <p className="text-sm font-medium">
            {t(lang, "worker.me.reliability.factors")}
          </p>
          <ul className="mt-2 flex flex-col gap-1 text-sm text-muted-foreground">
            {reliability.factors.map((factor, index) => (
              <li key={index}>
                {t(lang, reliabilityFactorKey(factor))}{" "}
                · {factor.at} ·{" "}
                <span className="tabular-nums">
                  {reliabilityFactorPoints(lang, factor)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
