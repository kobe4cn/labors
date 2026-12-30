// 确认裁决按钮的忙碌态（#2145）：loading 只跟 intent=confirmVerdict 的
// 提交走——裁决表单提交（intent=submitVerdict）或普通导航转页时，确认
// 按钮不转圈也不禁用。createRoutesStub 的初始渲染只有 idle 的
// navigation，「提交中」的忙碌态靠 mock useNavigation 切出提交中的表单
// 体（写法同 operator.payouts.$payoutId.render.test.tsx）；mock 放在本
// 文件，不进 operator.disputes.warranty.$claimId.test.ts——那边所有
// 渲染用例都依赖真实 navigation，掺进 mock 会互相影响。db 与
// marketplace 两个 server 模块照 sibling .test.ts mock 掉：组件渲染不
// 碰库，只是别把 pg / Stripe 拉进测试环境；门禁、404、loader 下发的
// 字段在 sibling .test.ts。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import OperatorWarrantyDisputeEvidencePage, {
  type loader,
} from "./operator.disputes.warranty.$claimId";

type LoaderData = Awaited<ReturnType<typeof loader>>;

const navigationState = vi.hoisted(() => ({
  state: "idle" as string,
  formData: undefined as FormData | undefined,
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useNavigation: () => ({
      state: navigationState.state,
      formData: navigationState.formData,
    }),
  };
});

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => new InMemoryRepository(),
    closeServerRepository: async () => {},
  };
});

vi.mock("../core/marketplace.server", async () => {
  const { createWarrantyClaims, InMemoryWarrantyClaimStore } =
    await import("../core/warranty-claim");
  const { createMarketplace } = await import("../core/marketplace");
  const {
    FakeClock,
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
    InMemoryRepository,
  } = await import("../core/fakes");
  const repo = new InMemoryRepository();
  const store = new InMemoryWarrantyClaimStore(repo);
  return {
    getServerWarrantyClaims: () =>
      createWarrantyClaims({
        clock: new FakeClock(new Date("2026-12-08T08:00:00.000Z")),
        repo,
        store,
        photos: new InMemoryPhotoStore(),
      }),
    getServerWarrantyClaimStore: () => store,
    getServerMarketplace: () =>
      createMarketplace({
        clock: new FakeClock(new Date("2026-12-08T08:00:00.000Z")),
        repo,
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
  };
});

beforeEach(() => {
  navigationState.state = "idle";
  navigationState.formData = undefined;
});

/** 待财务确认的退款裁决，财务视角（canConfirm / canReject 都为 true，
 * 页面上依次是确认、驳回两个按钮）。 */
const AWAITING: LoaderData = {
  lang: "en",
  claimId: "c-1",
  description: "Tap leaking again",
  workerName: "Alice Worker",
  statusLabel: "Refused",
  statement: "Worker refused to fix it.",
  photos: [{ src: "/photos/p-1" }],
  raisedAt: "11 Dec 2026, 8:30 pm",
  verdict: {
    status: "awaitingConfirmation",
    kind: "refund",
    amount: "NZ$10.00",
  },
  submittedAtIso: "2026-12-08T08:00:00.000Z",
  canConfirm: true,
  canReject: true,
  selfSubmitted: false,
  confirmBlockedReason: null,
};

function renderPage(): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.disputes.warranty.$claimId",
      path: "/operator/disputes/warranty/:claimId",
      Component: OperatorWarrantyDisputeEvidencePage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/disputes/warranty/c-1"]}
      hydrationData={{
        loaderData: {
          "routes/operator.disputes.warranty.$claimId": AWAITING,
        },
      }}
    />,
  );
}

/** 待裁的 Dispute：裁决表单渲染出来（amount 超额报错显示在表单里）。 */
const PENDING: LoaderData = {
  ...AWAITING,
  verdict: { status: "pending", kind: null, amount: null },
};

/** 待裁页面 + 指定的 actionData（formStateOf 的输入形状），loader 数据可改（zh-CN 用例改 lang）。 */
function renderPageWithActionData(
  actionData: unknown,
  overrides: Partial<LoaderData> = {},
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.disputes.warranty.$claimId",
      path: "/operator/disputes/warranty/:claimId",
      Component: OperatorWarrantyDisputeEvidencePage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/disputes/warranty/c-1"]}
      hydrationData={{
        loaderData: {
          "routes/operator.disputes.warranty.$claimId": {
            ...PENDING,
            ...overrides,
          },
        },
        actionData: {
          "routes/operator.disputes.warranty.$claimId": actionData,
        },
      }}
    />,
  );
}

/** 页面上的提交按钮：文字（去掉读屏的 sr-only 文案）、是否禁用、是否转圈。 */
function buttons(html: string) {
  return [...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)].map(
    (button) => ({
      text: textOf(button[2]!.replace(/<span class="sr-only">.*?<\/span>/, "")),
      disabled: /\bdisabled=""/.test(button[1]!),
      loading: /animate-spin/.test(button[2]!),
    }),
  );
}

/** 去标签文本。 */
function textOf(html: string): string {
  return html.replace(/<[^>]+>/g, "");
}

describe("确认裁决按钮的忙碌态", () => {
  it("确认提交中（intent=confirmVerdict）：确认按钮转圈并禁用，读屏文案 Confirming", () => {
    const form = new FormData();
    form.set("intent", "confirmVerdict");
    navigationState.state = "submitting";
    navigationState.formData = form;

    const html = renderPage();

    expect(buttons(html)).toEqual([
      { text: "Confirm ruling", disabled: true, loading: true },
      {
        text: "Return for resubmission",
        disabled: false,
        loading: false,
      },
    ]);
    expect(
      html.match(/<span class="sr-only">Confirming<\/span>/g),
    ).toHaveLength(1);
  });

  // 旧实现用 navigation.state !== "idle"：裁决表单提交时确认按钮也跟着
  // 转圈。这条用例锁住「只认本表单的 intent」。
  it("裁决表单提交中（intent=submitVerdict）：确认按钮不转圈也不禁用", () => {
    const form = new FormData();
    form.set("intent", "submitVerdict");
    navigationState.state = "submitting";
    navigationState.formData = form;

    const html = renderPage();

    expect(buttons(html)).toEqual([
      { text: "Confirm ruling", disabled: false, loading: false },
      {
        text: "Return for resubmission",
        disabled: false,
        loading: false,
      },
    ]);
    expect(html).not.toContain('class="sr-only"');
  });

  // 普通导航转页没有 formData：同样不能转圈（旧实现同样会误判）。
  it("导航 loading（没有表单在提交）：确认按钮不转圈也不禁用", () => {
    navigationState.state = "loading";
    navigationState.formData = undefined;

    const html = renderPage();

    expect(buttons(html)).toEqual([
      { text: "Confirm ruling", disabled: false, loading: false },
      {
        text: "Return for resubmission",
        disabled: false,
        loading: false,
      },
    ]);
  });
});

// 退回重填按钮的忙碌态（#3186）：同确认按钮，loading 只跟
// intent=rejectVerdict 的提交走——确认表单提交或普通导航转页时，退回
// 重填按钮不转圈也不禁用。
describe("退回重填按钮的忙碌态", () => {
  it("退回重填提交中（intent=rejectVerdict）：退回重填按钮转圈并禁用，读屏文案 Returning…，确认按钮不转圈", () => {
    const form = new FormData();
    form.set("intent", "rejectVerdict");
    navigationState.state = "submitting";
    navigationState.formData = form;

    const html = renderPage();

    expect(buttons(html)).toEqual([
      { text: "Confirm ruling", disabled: false, loading: false },
      {
        text: "Return for resubmission",
        disabled: true,
        loading: true,
      },
    ]);
    expect(html.match(/<span class="sr-only">(.*?)<\/span>/g)).toEqual([
      '<span class="sr-only">Returning…</span>',
    ]);
  });

  it("确认提交中（intent=confirmVerdict）：驳回按钮不转圈也不禁用", () => {
    const form = new FormData();
    form.set("intent", "confirmVerdict");
    navigationState.state = "submitting";
    navigationState.formData = form;

    const html = renderPage();

    expect(buttons(html)[1]).toEqual({
      text: "Return for resubmission",
      disabled: false,
      loading: false,
    });
    expect(html).not.toContain("Returning…");
  });

  it("导航 loading（没有表单在提交）：确认、驳回两个按钮都不转圈", () => {
    navigationState.state = "loading";
    navigationState.formData = undefined;

    const html = renderPage();

    expect(buttons(html)).toEqual([
      { text: "Confirm ruling", disabled: false, loading: false },
      {
        text: "Return for resubmission",
        disabled: false,
        loading: false,
      },
    ]);
    expect(html).not.toContain('class="sr-only"');
  });
});

/**
 * 控件 aria-describedby 指向的错误段文字（读屏软件念的就是它）：找
 * name 的控件，取 -error 结尾的那一段。控件或错误元素找不到直接失败
 *（按字段错误元素断言完整文案，不在整页标记里搜字——别处碰巧出现同样
 * 的词时漏渲染也不会变红，#1101）。
 */
function fieldErrorOf(html: string, inputName: string): string {
  const tag = [...html.matchAll(/<input([^>]*)>/g)]
    .map((match) => match[1])
    .find((candidate) => candidate.match(/\sname="([^"]*)"/)?.[1] === inputName);
  if (tag === undefined) {
    throw new Error(`没有 name="${inputName}" 的控件`);
  }
  const errorId = (tag.match(/aria-describedby="([^"]*)"/)?.[1] ?? "")
    .split(/\s+/)
    .find((id) => id.endsWith("-error"));
  if (errorId === undefined) {
    throw new Error(`name="${inputName}" 的控件没有挂错误段`);
  }
  const fragment = html.match(
    new RegExp(`<p[^>]*\\sid="${errorId}"[^>]*>([\\s\\S]*?)</p>`),
  )?.[1];
  if (fragment === undefined) {
    throw new Error(`没有 id="${errorId}" 的错误元素`);
  }
  return fragment.replace(/<[^>]+>/g, "");
}

// 金额超额报错带剩余额度（#3320）：提交超过剩余 Guarantee 额度且 core
// 带出 remainingCents 时，金额字段下显示带具体金额的超额报错（与确认
// 失败的 overCap 提示一致）；core 没带（0 / 负数等格式错误）仍用通用文案。
describe("金额超额报错带剩余额度", () => {
  /** 裁决表单的段落数量：先断言表单唯一，否定断言才有意义。 */
  function formCount(html: string): number {
    return (html.match(/data-testid="warranty-verdict-form"/g) ?? []).length;
  }

  it("actionData 带 remainingCents=9000：金额字段错误整句含 NZ$90.00 的新文案，通用文案不出现", () => {
    const html = renderPageWithActionData({
      error: "amount",
      echo: { kind: "refund", amount: "90.01" },
      remainingCents: 9_000,
    });

    expect(formCount(html)).toBe(1);
    expect(fieldErrorOf(html, "amount")).toBe(
      "The refund amount exceeds the remaining Guarantee allowance of NZ$90.00 for this job. Enter a smaller amount and submit again.",
    );
    // 已填金额照常回显
    expect(html).toContain('value="90.01"');
  });

  it("actionData 不带 remainingCents（0 / 负数等格式错误）：金额字段仍用通用文案", () => {
    const html = renderPageWithActionData({
      error: "amount",
      echo: { kind: "refund", amount: "0" },
    });

    expect(formCount(html)).toBe(1);
    expect(fieldErrorOf(html, "amount")).toBe(
      "Enter a refund amount above NZ$0 and no more than the remaining Guarantee allowance for this job (refunds already paid and repair fees are deducted).",
    );
  });

  it("zh-CN：金额字段错误整句走字典（#3447）", () => {
    const html = renderPageWithActionData(
      {
        error: "amount",
        echo: { kind: "refund", amount: "90.01" },
        remainingCents: 9_000,
      },
      { lang: "zh-CN" },
    );

    expect(formCount(html)).toBe(1);
    expect(fieldErrorOf(html, "amount")).toBe(
      "退款金额超过本单剩余 Guarantee 额度 NZ$90.00，请改小后重新提交。",
    );
    expect(html).toContain('value="90.01"');
  });
});
