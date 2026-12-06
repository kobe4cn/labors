// PROTOTYPE — 浮动的方案切换条（仅开发环境）。用 ?variant= 切换，← → 键也可以。
import { useEffect } from "react";
import { useSearchParams } from "react-router";

export function PrototypeSwitcher({ variants }: { variants: { key: string; name: string }[] }) {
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
      if (t?.closest("input, textarea, select, [contenteditable]")) return;
      if (e.key === "ArrowLeft") go(-1);
      if (e.key === "ArrowRight") go(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (import.meta.env.PROD) return null;

  return (
    <div className="fixed bottom-2 left-1/2 z-50 flex -translate-x-1/2 items-center gap-1 rounded-full bg-fuchsia-600 px-1 py-1 text-sm text-white shadow-xl ring-2 ring-white">
      <button type="button" onClick={() => go(-1)} className="rounded-full px-3 py-1 hover:bg-fuchsia-500" aria-label="上一个方案">
        ←
      </button>
      <span className="px-2 whitespace-nowrap">
        <strong>{variants[idx].key}</strong> · {variants[idx].name}
      </span>
      <button type="button" onClick={() => go(1)} className="rounded-full px-3 py-1 hover:bg-fuchsia-500" aria-label="下一个方案">
        →
      </button>
    </div>
  );
}
