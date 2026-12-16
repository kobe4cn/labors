// 开发 / 测试没有 SESSION_SECRET 时的回退密钥（#74 的决定，#1711 拆出）。
// 只放这一个常量、不 import 任何模块：external-services.ts（被
// vite.config.ts 引用）要在生产启动判定里比对「会话密钥等于开发回退密钥」，
// 但它不能 import secret.server.ts——那个文件依赖 node 专有模块
//（env.server、fs），会把 Vite 8 对配置文件的兼容性警告带回来（见
// external-services.ts 头部注释）。值公开在仓库里，只保证本地会话的有效性，
// 不碰存储；生产用它等于没有签名，启动判定会拒绝。
export const DEV_SESSION_SECRET = "labors-dev-session-secret";
