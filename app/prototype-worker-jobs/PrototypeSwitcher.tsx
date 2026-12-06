// PROTOTYPE — 底部浮动切换条：左右箭头 / ← → 键切换 ?variant=，可展开假数据状态面板。
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";

export function PrototypeSwitcher({
  variants,
  current,
  summary,
  children,
}: {
  variants: { key: string; name: string }[];
  current: string;
  summary: React.ReactNode;
  children?: React.ReactNode; // 展开的状态面板
}) {
  const [, setSearchParams] = useSearchParams();
  const [panelOpen, setPanelOpen] = useState(false);
  const idx = Math.max(0, variants.findIndex((v) => v.key === current));

  const go = (delta: number) => {
    const next = variants[(idx + delta + variants.length) % variants.length].key;
    setSearchParams(
      (sp) => {
        sp.set("variant", next);
        return sp;
      },
      { replace: true, preventScrollReset: true },
    );
  };

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (ev.key === "ArrowLeft") go(-1);
      if (ev.key === "ArrowRight") go(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!import.meta.env.DEV) return null;

  return (
    <div className="fixed inset-x-0 bottom-2 z-50 flex flex-col items-center gap-2 px-2 font-sans">
      {panelOpen && children && (
        <div className="max-h-[60vh] w-full max-w-[420px] overflow-y-auto rounded-2xl border-2 border-yellow-400 bg-zinc-900 p-3 text-xs text-zinc-100 shadow-2xl">
          {children}
        </div>
      )}
      <div className="flex w-full max-w-[420px] flex-col rounded-2xl border-2 border-yellow-400 bg-zinc-900 text-white shadow-2xl">
        <div className="flex items-center">
          <button className="px-4 py-2 text-lg" onClick={() => go(-1)} aria-label="上一个方案">
            ◀
          </button>
          <div className="flex-1 text-center text-sm">
            <span className="mr-1 rounded bg-yellow-400 px-1.5 font-bold text-black">{variants[idx].key}</span>
            {variants[idx].name}
            <span className="ml-1 text-zinc-400">
              {idx + 1}/{variants.length}
            </span>
          </div>
          <button className="px-4 py-2 text-lg" onClick={() => go(1)} aria-label="下一个方案">
            ▶
          </button>
        </div>
        <button className="border-t border-zinc-700 px-3 py-1 text-left text-[11px] text-zinc-300" onClick={() => setPanelOpen((v) => !v)}>
          {summary} <span className="float-right text-yellow-300">{panelOpen ? "收起 ▾" : "改状态 ▴"}</span>
        </button>
      </div>
    </div>
  );
}
