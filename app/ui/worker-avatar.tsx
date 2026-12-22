// Worker 头像（#2522，ADR 0021）：头像就是核验通过的那张自拍，src 由
// loader 按核验记录的 selfieRef 拼成 /photos/<ref>，可见窗口在 loader
// 判断（Requester 受 7 天窗口限制，Operator 不受），组件只负责显示。
// 不包 <Link>：头像不是进 Worker 资料的入口（Requester 页不暴露身份）。
// alt 由调用方按语言字典给出，组件不带文案。
export function WorkerAvatar({ src, alt }: { src: string; alt: string }) {
  return (
    <img
      src={src}
      alt={alt}
      className="size-16 flex-none rounded-full border border-border bg-muted object-cover"
    />
  );
}
