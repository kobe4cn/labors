// 三个角色的导航项（MASTER.md 第 6 节）：布局路由（app/routes/worker.tsx、
// requester.tsx、operator.tsx）与登记在布局外的页面（Assignment 聊天页
// #105）共用同一组入口，避免每个页面再抄一份。布局原本各自内联这三组
// 数组；抽到这里后文案仍走字典（t），本模块只做拼装、不写死文案。
// 当前项（activeKey）由调用方按各自路由的匹配规则传入，不在这里判断。
import { t, type Lang } from "../i18n";
import {
  Banknote,
  Briefcase,
  ClipboardList,
  Plus,
  Receipt,
  Settings,
  ShieldCheck,
  Star,
  User,
  Wallet,
} from "./icons";
import type { NavItem } from "./nav";

/** Worker 底部标签栏的四项：已实现的给 to，收入渲染为禁用项。 */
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
 * 「我的工单」两边 key 相同，发布项 PC 用 postJob、手机用 post
 * （发布页两边分别高亮）。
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
      },
      {
        key: "favorites",
        label: t(lang, "common.nav.requester.favorites"),
        icon: Star,
      },
      {
        key: "billing",
        label: t(lang, "common.nav.requester.billing"),
        icon: Receipt,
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
        key: "post",
        label: t(lang, "common.nav.requesterMobile.post"),
        icon: Plus,
      },
      {
        key: "favorites",
        label: t(lang, "common.nav.requesterMobile.favorites"),
        icon: Star,
      },
      {
        key: "me",
        label: t(lang, "common.nav.requesterMobile.me"),
        icon: User,
      },
    ],
  };
}

/**
 * Operator 侧栏：顺序照 app/routes/dev.ui.tsx 的 operatorNav（credentials、
 * payouts 在 config 之前）；资质审核（credentials）两档 Operator 都显示，
 * 财务专属入口（Payouts）只对 finance 显示，权限判断
 * （user.operatorPermission === "finance"，未设按 general，ADR 0006）
 * 由调用方做完再把 isFinance 传进来。
 */
export function operatorNavItems(lang: Lang, isFinance: boolean): NavItem[] {
  const nav: NavItem[] = [];
  nav.push({
    key: "credentials",
    label: t(lang, "common.nav.operator.credentials"),
    icon: ShieldCheck,
    to: "/operator/credentials",
  });
  if (isFinance) {
    nav.push({
      key: "payouts",
      label: t(lang, "common.nav.operator.payouts"),
      icon: Banknote,
      to: "/operator/payouts",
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
