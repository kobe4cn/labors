// 读表单 POST 的请求体（#326，#281 拆 2/4）：request.formData() 遇到
// 畸形 multipart（boundary 与请求体不符）、Content-Type: application/json
// 等会抛 TypeError，冒出 action 就是 500。会读表单的 action 共用这一个
// helper，把解析失败统一收口成 400——全仓只有这一份（同 safeRedirectTo、
// rejectCrossSitePost 的约定）。不放进 app/http.server.ts：那个文件在
// sandcastle 的受保护路径里（登录 / 会话 / 同源检查），改它会挡自动合并。
import { data } from "react-router";

export async function readFormData(request: Request): Promise<FormData> {
  try {
    return await request.formData();
  } catch {
    // 要 throw 不能 return（同 #226 的 403）：return 的裸 Response 会变成
    // actionData，组件里对非对象做 in 收窄会抛 TypeError，页面反而 500。
    throw data(null, { status: 400 });
  }
}
