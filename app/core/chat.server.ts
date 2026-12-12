// 服务端 Chat 组装（#105）：聊天页的 loader / action 经 commandsFor 的
// 第六个参数从这里拿 Chat。依赖全部来自注入的 ports（ADR 0005）：时钟读
// 系统时间、repo 用服务端 Repository、store 用 PostgreSQL 适配器（与
// Repository 共享 getServerPool 的同一个连接池）、notifier 复用
// marketplace.server 的站内通知单例（#538）。顶层不建实例：路由模块在
// `npm run build` 时会被静态执行（collect exports），顶层组装会在构建期
// 就建出数据库连接（写法同 marketplace.server.ts）——懒加载单例。
import { PostgresChatStore } from "../db/postgres-chat-store";
import { getServerPool, getServerRepository } from "../db/repository.server";
import { createChat, type Chat } from "./chat";
import { getServerNotifier } from "./marketplace.server";

/** serverClock 在 marketplace.server.ts 没有导出（只供自己用），这里同款。 */
const serverClock = { now: () => new Date() };

let chatSingleton: Chat | undefined;

/**
 * Chat 的服务端单例（#105）：与 getServerMarketplace 共享时钟和
 * Repository；notifier 复用 getServerNotifier 的同一个单例（发消息后
 * 提醒对方）。懒加载——getServerPool 会读 env、建池，不能在模块加载时
 * 执行。
 */
export function getServerChat(): Chat {
  if (chatSingleton === undefined) {
    chatSingleton = createChat({
      clock: serverClock,
      repo: getServerRepository(),
      store: new PostgresChatStore(getServerPool()),
      notifier: getServerNotifier(),
    });
  }
  return chatSingleton;
}
