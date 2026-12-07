// PROTOTYPE — 底部的方案切换条。用 ?variant= 切换，← → 键也可以；右侧插槽放语言切换等。
// 静态发布的原型站点也需要它，所以生产构建同样显示。
import { useEffect } from "react";
import { useSearchParams } from "react-router";

export function PrototypeSwitcher({
  variants,
  labels,
  right,
}: {
  variants: { key: string; name: string }[];
  labels: { prev: string; next: string; prototype: string };
  right?: React.ReactNode;
}) {
  const [params, setParams] = useSearchParams();
  const current = params.get("variant") ?? variants[0].key;
  const idx = Math.max(0, variants.findIndex((v) => v.key === current));

  const go = (delta: number) => {
    const next = variants[(idx + delta + variants.length) % variants.length];
    const p = new URLSearchParams(params);
    p.set("variant", next.key);
    setParams(p, { replace: true, preventScrollReset: true });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest("input, textarea, select, [contenteditable], [role=dialog]")) return;
      if (e.key === "ArrowLeft") go(-1);
      if (e.key === "ArrowRight") go(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const arrow = "flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-card transition-colors duration-150 hover:bg-card/15";

  return (
    <nav
      aria-label={labels.prototype}
      className="fixed inset-x-0 bottom-0 z-50 h-14 border-t border-foreground bg-foreground text-card"
    >
      <div className="mx-auto flex h-full max-w-6xl items-center gap-1 px-2 sm:gap-2 sm:px-4">
        <span className="hidden rounded border border-card/40 px-1.5 py-0.5 text-xs font-semibold tracking-wider sm:inline">PROTOTYPE</span>
        <button type="button" onClick={() => go(-1)} className={arrow} aria-label={labels.prev}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m15 18-6-6 6-6" />
          </svg>
        </button>
        <span className="min-w-0 flex-1 truncate text-sm sm:flex-none" aria-live="polite">
          <strong className="font-semibold">{variants[idx].key}</strong>
          <span className="text-card/80"> · {variants[idx].name}</span>
        </span>
        <button type="button" onClick={() => go(1)} className={arrow} aria-label={labels.next}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m9 18 6-6-6-6" />
          </svg>
        </button>
        <div className="ml-auto shrink-0">{right}</div>
      </div>
    </nav>
  );
}
