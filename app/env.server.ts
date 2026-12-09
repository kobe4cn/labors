// 服务端「是否生产环境」的统一判断（#74 review）：不能只看构建时的
// import.meta.env.PROD——bundle 若不是 production 模式构建（例如构建时
// NODE_ENV=development），运行时就算 NODE_ENV=production 也会被误判成
// 开发，进而用仓库里公开的开发密钥签会话 cookie、往日志输出验证码。
// 凡「生产才允许 / 开发才允许」的行为都用这里的判断，不要各看各的。
// 调用时才读，不在模块顶层读 env。import.meta.env 要用可选链读：
// tsx 直跑（npm run db:seed）没有这个对象，直读会 TypeError；
// 构建时 Vite 仍会把整句静态替换成字面量（生产构建即 true）。
export function isProduction(): boolean {
  return import.meta.env?.PROD || process.env.NODE_ENV === "production";
}
