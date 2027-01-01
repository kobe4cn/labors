// Assignment 的聊天页（#105）：/assignments/:assignmentId/chat。登记在三个
// 角色布局之外（页面自己按 user.role 选外壳），所以门禁全在本路由：
// 未登录 302 到 /login；能否查看由核心 canViewAssignment 经命令层
// listChatMessages 判定（非当事人 / 不存在都是同一个 403，不暴露 id 是否
// 存在）；Operator 只读（sendChatMessage 在命令层 denyIfNot，403）。
// 只读（#2685 修订 #27 口径）：accepted、被判 No-show（withdrawn +
// noShowAt）或 Job 已 cancelled 后 loader 下发 canSend=false 不渲染发送
// 表单，表单渲染期间状态被推进的竞态由 action 收口成 409；历史消息
// 任何时候都能查看。只读原因走核心 chatReadOnlyReason，不在路由里另写。
// 正文按阅读者语言带译文（#806 的 TranslatedText；同语言、翻译失败（记
// `console.error`）都只显示原文）、只经 React 默认转义渲染（JSX 文本节点）；
// 不做轮询定时器（多实例约束），刷新页面才看到新消息。
// 入口：Worker 的 Assignment 详情页（#1528）、Requester Job 详情页（#1529，
// 有未放弃的 Assignment 才显示）。页面顶部的返回详情链接由 loader 按角色
// 下发地址（backHref）：
// Worker 回 Assignment 详情，Requester（含组织单的 Member）回 Job 详情，
// Operator 为 null、不渲染（Operator 外壳自带侧栏）。
// 角色无效的已登录账号（users.role 是白名单外的脏值，#3893）：能走到这里
// 的这类账号一定是本单当事人（可见性按 id 放行），只看到异常说明与退出
// 登录，不进任何角色外壳、看不到聊天内容——loader 只下发 invalidRole，
// Operator 外壳只在 role === "operator" 时渲染，没有「其余全部」的默认分支。
import {
  Form,
  data,
  redirect,
  useActionData,
  useLoaderData,
  type ShouldRevalidateFunctionArgs,
} from "react-router";

import type { Route } from "./+types/assignments.$assignmentId.chat";

import { commandsFor } from "../auth/commands";
import { roleHomePath } from "../auth/role-home";
import { requireUser } from "../auth/session.server";
import {
  ChatBodyError,
  chatReadOnlyReason,
  validateChatBody,
  type ChatReadOnlyReason,
} from "../core/chat";
import { getServerChat } from "../core/chat.server";
import { getServerDisputes, getServerMarketplace } from "../core/marketplace.server";
import type { UserRole } from "../core/ports";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, type Lang, type MessageKey } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { userDisplayName } from "../operator/user-names";
import { getServerContentTranslator } from "../translate/translator.server";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { Field, Textarea } from "../ui/field";
import { InvalidRolePage } from "../ui/invalid-role-notice";
import { PageHeader } from "../ui/page-header";
import { TranslatedText } from "../ui/translated-text";
import {
  operatorNavItems,
  requesterNavItems,
  workerNavItems,
} from "../ui/role-navs";
import { OperatorShell } from "../ui/shell-operator";
import { RequesterShell } from "../ui/shell-requester";
import { WorkerShell } from "../ui/shell-worker";

// 只读提示按原因选文案（#2685）：accepted 沿用原键（e2e/main-flow.spec.ts
// 断言了原文，不改文案），No-show 与 Job 取消用新键。
const readOnlyTextKey: Record<ChatReadOnlyReason, MessageKey> = {
  accepted: "chat.readOnly",
  noShow: "chat.readOnly.noShow",
  jobCancelled: "chat.readOnly.jobCancelled",
};

// No-show 误判成立（申诉裁定 noShowOverturned，#2731）后聊天仍只读
//（#2685 口径不变，chatReadOnlyReason 不看 Dispute），但提示不再是
// 「被判 No-show」——工人已不在这张单上；裁定维持或未裁定仍是原键。
function readOnlyTextKeyFor(
  reason: ChatReadOnlyReason,
  noShowOverturned: boolean,
): MessageKey {
  if (reason === "noShow" && noShowOverturned) {
    return "chat.readOnly.noShowOverturned";
  }
  return readOnlyTextKey[reason];
}

/** 下发给页面的单条消息：时间在服务端格式化，正文带按阅读者语言取的
 * 译文（原文始终下发），senderId 只以角色标签和 mine 标记出现。 */
type ChatMessageView = {
  id: string;
  text: string;
  translated: string | undefined;
  senderRole: "worker" | "requester";
  mine: boolean;
  sentAtText: string;
};

/** 有效角色的 loader 数据：外壳与聊天内容要的全部字段。 */
type ValidRoleData = {
  lang: Lang;
  invalidRole: false;
  role: UserRole;
  operatorName: string | null;
  isFinance: boolean;
  canSend: boolean;
  readOnly: boolean;
  readOnlyReason: ChatReadOnlyReason | null;
  noShowOverturned: boolean;
  backHref: string | null;
  messages: ChatMessageView[];
};

/** 角色无效时的 loader 数据（#3893）：只有语言和 invalidRole。脏 role 原值
 * 不进 loader 数据，外壳与聊天内容才用的字段运行时也不带。类型上把这几个
 * 字段写成「可选、且只会是 undefined」（键集合从 ValidRoleData 派生，加
 * 字段时不用再抄一份名单）：没先按 invalidRole 收窄就读，读到的只能是
 * undefined，不会把这类数据当成有效角色的数据用。 */
type InvalidRoleData = { lang: Lang; invalidRole: true } & {
  [K in Exclude<keyof ValidRoleData, "lang" | "invalidRole">]?: undefined;
};

/** 聊天页的 loader 数据（#3893）：有效角色带全字段，角色无效只带语言和
 * invalidRole，页面按 invalidRole 分流。 */
type ChatLoaderData = ValidRoleData | InvalidRoleData;

export async function loader({
  request,
  params,
}: Route.LoaderArgs): Promise<ChatLoaderData> {
  const user = await requireUser(request);
  const lang = await getLang(request);
  const commands = commandsFor(
    user,
    getServerMarketplace(),
    undefined,
    undefined,
    undefined,
    getServerChat(),
  );
  // 403（非当事人 / Assignment 不存在，两者同响应）由命令层抛出、原样
  // 冒泡到 root ErrorBoundary 出错误页。
  const messages = await commands.listChatMessages(params.assignmentId);
  // 角色无效的已登录账号（#3893）只下发 invalidRole，不下发脏 role 原值，
  // 也不带 messages 等任何字段（写法同 /account）。判断放在
  // listChatMessages 之后：不是当事人的脏值账号在上面已经 403，可见性
  // 结果不变；能走到这里的都是本单当事人。只认 roleHomePath 认识的三个
  // 角色，其余（未知值、大小写不同、带空格……）一律按角色无效处理。
  if (roleHomePath(user.role) === "/") {
    return { lang, invalidRole: true };
  }
  // listChatMessages 已过 canViewAssignment，这里只为算 canSend / 只读
  // 提示再读一次 Assignment（getAssignment 对所有登录用户开放，#236）。
  const assignment = await commands.getAssignment(params.assignmentId);
  // 只读口径与核心同一份（#2685 修订 #27）：accepted、No-show（withdrawn
  // + noShowAt）与 Job 已取消后只读，其余状态（含普通 withdrawn）双方仍
  // 可发。原因判断用核心 chatReadOnlyReason，不在这里另写；Job 状态经
  // commands.getJob 补一次按主键查询（所有登录用户可调）。listChatMessages
  // 只放行三类人：双方本人、发布该 Job 的 Organization 的 Member（#106，
  // 核心实时查成员关系）和 Operator。能走到这里且不是 Operator 的就是
  // 参与者——不能只比 requesterId（Organization 名下的 Job 那是 orgId，
  // Member 会看不到发送框）。
  const job =
    assignment === undefined ? undefined : await commands.getJob(assignment.jobId);
  const readOnlyReason =
    assignment === undefined
      ? null
      : chatReadOnlyReason(assignment, job?.status);
  const readOnly = readOnlyReason !== null;
  // No-show 误判是否成立（#2731）：只影响提示文案（readOnlyTextKeyFor），
  // 不影响只读与否。reason 为 noShow 时为此多读一次 Dispute 记录（每次
  // 请求固定 1 次，不随全表数据量增长）；其余原因不读，恒 false。
  const noShowOverturned =
    readOnlyReason === "noShow" &&
    (await getServerDisputes().get(params.assignmentId))?.noShowVerdict ===
      "noShowOverturned";
  const isParty = assignment !== undefined && user.role !== "operator";
  // 返回详情的链接（#1528）：地址只由服务端读到的 Assignment 按角色拼，
  // 不接受请求里的地址。能走到这里的一定过了 listChatMessages 的可见性
  // 判定：worker 角色就是本单 Worker（回 Worker 的 Assignment 详情）；
  // requester 角色是本单 Requester 或该 Organization 的 Member（都回
  // Requester 的 Job 详情）。Operator 不显示返回链接——外壳自带侧栏。
  let backHref: string | null = null;
  if (assignment !== undefined) {
    if (user.role === "worker") {
      backHref = `/worker/assignments/${assignment.id}`;
    } else if (user.role === "requester") {
      backHref = `/requester/jobs/${assignment.jobId}`;
    }
  }
  // 按阅读者语言逐条取译文：逐条串行（for…of + await，不用 Promise.all）——
  // #806 的 decided 评论；#2475 起翻译不再占数据库连接，串行仍保留。同语言、翻译失败（记 `console.error`）都返回
  // undefined，页面照常只显示原文。
  const translateContent = getServerContentTranslator();
  const translated: Array<string | undefined> = [];
  for (const message of messages) {
    translated.push(await translateContent(message.body, lang));
  }
  // 下发前串行化：时间在服务端格式化（组件不格式化 Date）、正文带按阅读者
  // 语言取的译文（原文始终下发，用户内容保存原文与原文语言，#5）、senderId
  // 只以角色标签和 mine 标记的形式出现（不下发对方 / 自己的用户 id）。
  return {
    lang,
    invalidRole: false,
    role: user.role,
    // Operator 外壳的顶栏显示名与侧栏入口要用；只给 Operator 下发本人
    // 名字（displayName → 种子预置名 → id，同 #1396 打款页），其余角色
    // 不用（外壳不是 Operator 的，下发也用不上，ADR 0013）。
    operatorName:
      user.role === "operator"
        ? userDisplayName(lang, user.id, user.displayName)
        : null,
    isFinance: user.operatorPermission === "finance",
    canSend: isParty && !readOnly,
    readOnly,
    // 只读原因（#2685）：渲染按原因选提示文案；canSend=true 时为 null。
    readOnlyReason,
    // No-show 误判是否成立（#2731）：文案见 readOnlyTextKeyFor；只在
    // reason 为 noShow 时可能为 true，其余原因恒 false。
    noShowOverturned,
    backHref,
    messages: messages.map((message, index) => ({
      id: message.id,
      text: message.body.text,
      translated: translated[index],
      // 按 workerId 判：Organization 名下的 Job，Requester 侧的发送者是
      // Member 本人（senderId 不等于 orgId），不能按 requesterId 判。
      senderRole:
        assignment !== undefined && message.senderId === assignment.workerId
          ? ("worker" as const)
          : ("requester" as const),
      mine: message.senderId === user.id,
      sentAtText: formatDateTime(message.sentAt, lang),
    })),
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta（root ErrorBoundary 渲染），loaderData 是
  // undefined：回退默认语言 en（写法同 worker.assignments.$assignmentId.tsx）。
  return [{ title: t(loaderData?.lang ?? "en", "chat.metaTitle") }];
}

export async function action({ request, params }: Route.ActionArgs) {
  // 跨站 POST 不能写库：先挡来源再读请求体。403 要 throw 交给 root
  // ErrorBoundary（return 裸 Response 会变成 actionData，#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireUser(request);
  const commands = commandsFor(
    user,
    getServerMarketplace(),
    undefined,
    undefined,
    undefined,
    getServerChat(),
  );
  // 畸形请求体（boundary 不符等）由 readFormData 统一收口成 400（#347）。
  const fd = await readFormData(request);
  // 正文先在路由里校验（共用核心的 validateChatBody，同一份实现）：失败
  // 返回 400 供页面内联显示字典文案，不进命令层、不碰存储和通知。
  // 非字符串（缺字段 / File）与空串、超长串在这里一并挡下。bodyError 带
  // 错误码（#3398）：孤立代理项 / U+FFFD 是 invalidCharacters（专门的
  // 非法字符提示），其余仍归 length（长度提示）；非 ChatBodyError 的
  // 兜底也按 length 收口。
  try {
    validateChatBody(fd.get("body"));
  } catch (error) {
    return data(
      {
        bodyError:
          error instanceof ChatBodyError ? error.code : ("length" as const),
      },
      { status: 400 },
    );
  }
  try {
    await commands.sendChatMessage(params.assignmentId, fd.get("body"));
    return redirect(`/assignments/${params.assignmentId}/chat`);
  } catch (error) {
    // 只收口命令层映射出的 409（ChatReadOnlyError）：核心 send 先判参与者
    // （双方本人 + 该 Organization 的 Member，#106）再判 accepted，能拿到
    // 409 的一定是参与者——Operator（命令层 denyIfNot）与非当事人拿到的
    // 都是 403，原样抛出，不会被改写成 409 探出单已验收。命令层抛的是
    // data(null, {status})（DataWithResponseInit，不是 Response），读 init。
    if ((error as { init?: ResponseInit } | null)?.init?.status === 409) {
      return data({ conflict: true }, { status: 409 });
    }
    throw error;
  }
}

// action 返回 409 时强制重读（写法同 worker.assignments.$assignmentId.tsx）：
// 页面从可发送切到只读；400 不重读，表单留在原地显示字段错误。
export function shouldRevalidate({
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionStatus === 409) {
    return true;
  }
  return defaultShouldRevalidate;
}

export default function AssignmentChatPage() {
  const data = useLoaderData<typeof loader>();
  const { lang } = data;

  // 角色无效的已登录账号（#3893）：与 / 、/account 一样只给异常说明与
  // 退出登录，不进任何角色外壳、不渲染聊天内容。之前这类账号走不到
  // worker / requester 分支，落进「其余全部」的默认分支渲染 OperatorShell
  // （运营导航与权限标签）。
  if (data.invalidRole) {
    return <InvalidRolePage lang={lang} />;
  }
  return <RoleChatPage loaderData={data} />;
}

/** 有效角色的聊天页：消息列表（可发时带发送表单）+ 本角色的外壳。 */
function RoleChatPage({ loaderData }: { loaderData: ValidRoleData }) {
  const {
    lang,
    role,
    operatorName,
    isFinance,
    canSend,
    readOnly,
    readOnlyReason,
    noShowOverturned,
    messages,
    backHref,
  } = loaderData;
  const actionData = useActionData<typeof action>();
  // 字段错误按错误码选文案（#3398）：invalidCharacters（孤立代理项 /
  // U+FFFD）用专门的非法字符提示，length（空 / 空白 / 超长 / 控制字符）
  // 仍用长度提示。
  let bodyError: string | undefined;
  if (actionData !== undefined && "bodyError" in actionData) {
    bodyError = t(
      lang,
      actionData.bodyError === "invalidCharacters"
        ? "chat.error.invalidCharacters"
        : "chat.error.body",
    );
  }
  const conflict = actionData !== undefined && "conflict" in actionData;

  const content = (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t(lang, "chat.title")}
        description={t(lang, "chat.description")}
        // backHref 为 null（Operator）时不传 actions：PageHeader 不渲染
        // 操作区，页面不出空的返回链接。
        actions={
          backHref === null ? undefined : (
            <Button as="link" variant="secondary" to={backHref}>
              {t(lang, "chat.backToDetail")}
            </Button>
          )
        }
      />
      {/* 消息列表：正文是 JSX 文本节点（React 默认转义），whitespace-pre-line
          （在 TranslatedText 里）保留发送时的换行；自己的消息靠右、对方
          的靠左。气泡容器用 div：有译文时里面要放 <details>，p 装不下
          （解析器会拆开 p 导致水合报错）。 */}
      {messages.length === 0 ? (
        <Card>
          <EmptyState
            title={t(lang, "chat.empty.title")}
            description={t(lang, "chat.empty.description")}
          />
        </Card>
      ) : (
        <Card>
          <ul className="flex flex-col gap-4">
            {messages.map((message) => (
              <li
                key={message.id}
                className={`flex flex-col ${message.mine ? "items-end" : "items-start"}`}
              >
                <p className="text-xs text-muted-foreground">
                  {t(lang, `common.role.${message.senderRole}`)}
                  <span className="mx-1.5" aria-hidden="true">
                    ·
                  </span>
                  <span className="tabular-nums">{message.sentAtText}</span>
                </p>
                {/* min-w-0 + wrap-anywhere：无空格长消息（EXE-017）在 flex
                    子项里撑破气泡与页面；break-words 对无空格串不够，
                    overflow-wrap:anywhere 才在任意字符处断行，且能继承进
                    TranslatedText 的正文。正文仍是纯文本（React 转义）。 */}
                <div className="max-w-[80%] min-w-0 wrap-anywhere rounded-control bg-muted px-3 py-2 text-sm">
                  <TranslatedText
                    lang={lang}
                    original={message.text}
                    translated={message.translated}
                  />
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {/* 只读后不渲染发送表单，提示按原因选文案（#2685；No-show 误判成立
          换成「工人已不在这张单上」，#2731；Operator 只是没有表单，同样
          看得到原因提示）。 */}
      {readOnly && readOnlyReason !== null && (
        <p className="text-sm text-muted-foreground">
          {t(lang, readOnlyTextKeyFor(readOnlyReason, noShowOverturned))}
        </p>
      )}
      {/* 发送撞上只读（409）：revalidate 前还不知道原因，先用通用的只读
          文案收口；revalidate 后 readOnly 变 true，只显示上面那条原因提示，
          不出两条。 */}
      {conflict && !readOnly && (
        <p className="text-sm text-destructive">{t(lang, "chat.readOnly")}</p>
      )}
      {canSend && (
        <Card>
          {/* key 随消息数变：发送成功 redirect 回本页时组件不重新挂载，非受控
              textarea 会留着原文、容易重复发送；消息数一变就重挂载清空。
              400 时消息数不变，输入保留供用户修改。 */}
          <Form
            key={messages.length}
            method="post"
            className="flex flex-col gap-4"
          >
            <Field label={t(lang, "chat.bodyLabel")} error={bodyError}>
              {(control) => (
                <Textarea
                  name="body"
                  required
                  placeholder={t(lang, "chat.bodyPlaceholder")}
                  rows={3}
                  {...control}
                />
              )}
            </Field>
            <Button type="submit" className="self-start">
              {t(lang, "chat.send")}
            </Button>
          </Form>
        </Card>
      )}
    </div>
  );

  // 页面在三个角色布局之外，自己按角色选外壳（导航共用
  // app/ui/role-navs.ts，与布局同款）。activeKey 给所属业务入口。只认
  // 三个有效角色（显式白名单，#3893）：Operator 外壳不再给「其余全部」
  // 兜底。loader 已经按 invalidRole 把角色无效的账号拦在
  // AssignmentChatPage 里，这里不依赖它——三个分支都不是时落到函数末尾
  // 的异常说明，不进任何外壳。
  if (role === "worker") {
    return (
      <WorkerShell
        title={t(lang, "chat.title")}
        nav={workerNavItems(lang)}
        activeKey="assignments"
        navLabel={t(lang, "worker.shell.navLabel")}
      >
        {content}
      </WorkerShell>
    );
  }
  if (role === "requester") {
    const { nav, mobileNav } = requesterNavItems(lang);
    return (
      <RequesterShell
        nav={nav}
        mobileNav={mobileNav}
        activeKey="myJobs"
        postJobLabel={t(lang, "common.nav.requester.postJob")}
        postJobTo="/requester/jobs/new"
        userMenuLabel={t(lang, "common.ui.userMenu")}
        navLabel={t(lang, "requester.shell.navLabel")}
        mobileNavLabel={t(lang, "requester.shell.mobileNavLabel")}
        signOutLabel={t(lang, "common.ui.signOut")}
      >
        {content}
      </RequesterShell>
    );
  }
  // Operator 两档（general / finance）都走这里，由 isFinance 区分导航与
  // 权限标签。loader 只在 Operator 角色下发名字；?? "" 只是给类型收口的
  // 兜底，正常不会渲染空名。
  if (role === "operator") {
    return (
      <OperatorShell
        nav={operatorNavItems(lang, isFinance)}
        activeKey="config"
        operatorName={operatorName ?? ""}
        permissionLabel={t(
          lang,
          isFinance
            ? "common.operator.permission.finance"
            : "common.operator.permission.general",
        )}
        collapseLabel={t(lang, "common.ui.collapseSidebar")}
        expandLabel={t(lang, "common.ui.expandSidebar")}
        navLabel={t(lang, "operator.shell.navLabel")}
        badgeLabel={t(lang, "operator.shell.badge")}
      >
        {content}
      </OperatorShell>
    );
  }
  return <InvalidRolePage lang={lang} />;
}
