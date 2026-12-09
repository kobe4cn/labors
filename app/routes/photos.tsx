// 照片读取路由（#79）：按 ref 从服务端 PhotoStore 读回字节。
// 权限检查（谁能看哪张照片）等 #7 登录做完后接上；照片可能拍到人，算
// 隐私数据，目前只在开发环境开放，生产构建下 requireDev 直接 404。
import { data } from "react-router";
import type { Route } from "./+types/photos";

import { requireDev } from "../dev-session.server";
import { isValidPhotoRef } from "../photos/disk-photo-store";
import { getServerPhotoStore } from "../photos/photo-store.server";

export async function loader({ params }: Route.LoaderArgs) {
  requireDev();

  // 非法或未知的 ref 一律 404，不区分「格式错」和「不存在」。
  const photo =
    params.ref !== undefined && isValidPhotoRef(params.ref)
      ? await getServerPhotoStore().get(params.ref)
      : undefined;
  if (photo === undefined) {
    throw data(null, { status: 404 });
  }
  // 存储层可能给出 ArrayBuffer 视图（如 Buffer），BodyInit 要 ArrayBuffer
  // 背书的 Uint8Array，复制一份装进新 buffer。
  return new Response(new Uint8Array(photo.data), {
    headers: {
      "Content-Type": photo.contentType ?? "application/octet-stream",
      "Cache-Control": "private, no-store",
    },
  });
}
