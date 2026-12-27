// 三个角色的导航项（MASTER.md 第 6 节）：布局路由（app/routes/worker.tsx、
// requester.tsx、operator.tsx）与登记在布局外的页面（Assignment 聊天页
// #105）共用同一组入口，避免每个页面再抄一份。布局原本各自内联这三组
// 数组；抽到这里后文案仍走字典（t），本模块只做拼装、不写死文案。
// 当前项（activeKey）由调用方按各自路由的匹配规则传入，不在这里判断。
import { t, type Lang } from "../i18n";
import {
  Banknote,
  Briefcase,
  Building2,
  Camera,
  ClipboardList,
  Percent,
  Plus,
  Receipt,
  Scale,
  ScrollText,
  Settings,
  ShieldCheck,
  Star,
  User,
  Users,
  Wallet,
} from "./icons";
import type { NavItem } from "./nav";

/** Worker 底部标签栏的四项：都有页面、都是链接（收入项随 #910 恢复，
 * #797 隐藏期间曾是三项）。 */
export function workerNavItems(lang: Lang): NavItem[] {
  return [
    {
      key: "jobs",
      label: t(lang, "common.nav.worker.jobs"),
      icon: Briefcase,
      to: "/worker/jobs",
    },
    {
      key: "assignments",
      label: t(lang, "common.nav.worker.assignments"),
      icon: ClipboardList,
      to: "/worker/assignments",
    },
    {
      key: "earnings",
      label: t(lang, "common.nav.worker.earnings"),
      icon: Wallet,
      to: "/worker/earnings",
    },
    {
      key: "me",
      label: t(lang, "common.nav.worker.me"),
      icon: User,
      to: "/worker/me",
    },
  ];
}

/**
 * Requester 的两套导航：PC 顶栏与手机底栏是同一组入口的两套摆法；
 * 「我的工单」与发布项两边 key 相同（postJob），发布页两边同时高亮
 * （#799）。名单入口（Favorite / Block 名单页，#2318）两边都有链接，
 * 顺序照 MASTER.md 第 6 节排在发布项之后；账单、手机「我的」还没有
 * 页面，仍不进导航（字典键保留，/dev/ui 演示与 #686 还要用）。
 */
export function requesterNavItems(lang: Lang): {
  nav: NavItem[];
  mobileNav: NavItem[];
} {
  return {
    nav: [
      {
        key: "myJobs",
        label: t(lang, "common.nav.requester.myJobs"),
        icon: ClipboardList,
        to: "/requester/jobs",
      },
      {
        key: "postJob",
        label: t(lang, "common.nav.requester.postJob"),
        icon: Plus,
        to: "/requester/jobs/new",
      },
      // #2318：Favorite / Block 名单页，名单页与该前缀下的子页面高亮这一项。
      {
        key: "favorites",
        label: t(lang, "common.nav.requester.favorites"),
        icon: Star,
        to: "/requester/workers",
      },
      // #2177：「我的 Organization」列表；付款方式页也在这个前缀下。
      {
        key: "organizations",
        label: t(lang, "organizations.nav"),
        icon: Building2,
        to: "/requester/organizations",
      },
    ],
    mobileNav: [
      {
        key: "myJobs",
        label: t(lang, "common.nav.requesterMobile.jobs"),
        icon: ClipboardList,
        to: "/requester/jobs",
      },
      {
        key: "postJob",
        label: t(lang, "common.nav.requesterMobile.post"),
        icon: Plus,
        to: "/requester/jobs/new",
      },
      // #2318：Favorite / Block 名单页，名单页与该前缀下的子页面高亮这一项。
      {
        key: "favorites",
        label: t(lang, "common.nav.requesterMobile.favorites"),
        icon: Star,
        to: "/requester/workers",
      },
      // #2177：「我的 Organization」列表；付款方式页也在这个前缀下。
      {
        key: "organizations",
        label: t(lang, "organizations.nav"),
        icon: Building2,
        to: "/requester/organizations",
      },
    ],
  };
}

/**
 * Operator 侧栏：顺序照 app/routes/dev.ui.tsx 的 operatorNav（jobs、
 * credentials、disputes、payouts 在 config 之前）；Jobs（#840）、资质审核
 * （credentials）、身份核验（identity，#2517，紧接资质审核之后）、
 * Dispute（#1292）、质保（#1545，紧接 Dispute 之后）、Worker（#1940，
 * 紧接质保之后）与审计记录（auditLog，#3177，紧接 Worker 之后）两档
 * Operator 都显示，财务专属入口（Payouts 与 Recovery，#375、#1027）只对
 * finance 显示、排在 Worker 与审计记录之后，权限判断
 *（user.operatorPermission === "finance"，未设按 general，ADR 0006）
 * 由调用方做完再把 isFinance 传进来。
 */
export function operatorNavItems(lang: Lang, isFinance: boolean): NavItem[] {
  const nav: NavItem[] = [];
  nav.push({
    key: "jobs",
    label: t(lang, "common.nav.operator.jobs"),
    icon: Briefcase,
    to: "/operator/jobs",
  });
  nav.push({
    key: "credentials",
    label: t(lang, "common.nav.operator.credentials"),
    icon: ShieldCheck,
    to: "/operator/credentials",
  });
  // 身份核验审核（#2517）：与资质审核一样两档 Operator 都显示。
  nav.push({
    key: "identity",
    label: t(lang, "identity.review.nav"),
    icon: Camera,
    to: "/operator/identity",
  });
  nav.push({
    key: "disputes",
    label: t(lang, "common.nav.operator.disputes"),
    icon: Scale,
    to: "/operator/disputes",
  });
  nav.push({
    key: "warranty",
    label: t(lang, "common.nav.operator.warranty"),
    icon: ClipboardList,
    to: "/operator/warranty-claims",
  });
  // Worker 列表（#2013）与 Ban 历史（#2015）的入口（#1940）：文案复用
  // operator.workers.title（en "Workers"、zh-CN「工人」）。
  nav.push({
    key: "workers",
    label: t(lang, "operator.workers.title"),
    icon: Users,
    to: "/operator/workers",
  });
  // 审计记录（#3177，Audit Log 10b/11）：两档 Operator 都显示；general
  // 在页面里看不到资金类动作（服务端过滤），入口本身不区分档位。
  nav.push({
    key: "auditLog",
    label: t(lang, "common.nav.operator.auditLog"),
    icon: ScrollText,
    to: "/operator/audit-log",
  });
  if (isFinance) {
    nav.push({
      key: "payouts",
      label: t(lang, "common.nav.operator.payouts"),
      icon: Banknote,
      to: "/operator/payouts",
    });
    nav.push({
      key: "recoveries",
      label: t(lang, "common.nav.operator.recoveries"),
      icon: Receipt,
      to: "/operator/recoveries",
    });
    // 财务对账页（#1446）：只对 finance Operator 显示。
    nav.push({
      key: "reconciliation",
      label: t(lang, "common.nav.operator.reconciliation"),
      icon: Wallet,
      to: "/operator/reconciliation",
    });
    // 全局费率页（#2934）：只读，只对 finance Operator 显示，排在「对账」
    // 之后。文案在页面字典（common.nav.operator.feeRates），不动 common.ts。
    nav.push({
      key: "feeRates",
      label: t(lang, "common.nav.operator.feeRates"),
      icon: Percent,
      to: "/operator/fee-rates",
    });
  }
  nav.push({
    key: "config",
    label: t(lang, "common.nav.operator.config"),
    icon: Settings,
    to: "/operator/categories",
  });
  return nav;
}
