// PROTOTYPE — 底部切换条：左右箭头 / ← → 键切换 ?variant=，中文 / EN 切换 ?lang=，可展开假数据状态面板。
// 原型会发布成静态站点供评审，所以生产构建里也显示（不再只在 dev 显示）。
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { LANG_OPTIONS, useI18n, type Lang } from "./i18n";
import { Icon } from "./icons";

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
  const { t, lang } = useI18n();
  const [, setSearchParams] = useSearchParams();
  const [panelOpen, setPanelOpen] = useState(false);
  const idx = Math.max(0, variants.findIndex((v) => v.key === current));

  const setParam = (k: string, v: string) =>
    setSearchParams(
      (sp) => {
        sp.set(k, v);
        return sp;
      },
      { replace: true, preventScrollReset: true },
    );

  const go = (delta: number) => setParam("variant", variants[(idx + delta + variants.length) % variants.length].key);
  const setLang = (l: Lang) => setParam("lang", l);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const el = ev.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      if (ev.key === "ArrowLeft") go(-1);
      if (ev.key === "ArrowRight") go(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <div
      className="relative z-50 shrink-0 border-t border-foreground/20 bg-foreground text-on-primary [&_:focus-visible]:outline-on-primary"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
    >
      {panelOpen && children && (
        <div className="absolute inset-x-0 bottom-full flex justify-center px-2 pb-2">
          <div
            id="proto-state-panel"
            className="max-h-[60dvh] w-full max-w-[440px] overflow-y-auto rounded-2xl bg-foreground p-4 text-sm text-on-primary shadow-2xl ring-1 ring-on-primary/15"
          >
            {children}
          </div>
        </div>
      )}
      <div className="mx-auto flex w-full max-w-[440px] flex-col">
        <div className="flex items-center gap-1 px-1 pt-1">
          <button className={SW_ICON_BTN} onClick={() => go(-1)} aria-label={t("proto.prev")}>
            <Icon name="chevronLeft" size={22} />
          </button>
          <div className="min-w-0 flex-1 truncate text-center text-base">
            <span className="mr-1.5 rounded bg-on-primary px-1.5 font-bold text-foreground">{variants[idx].key}</span>
            {variants[idx].name}
            <span className="ml-1.5 text-sm tabular-nums text-on-primary/70">
              {idx + 1}/{variants.length}
            </span>
          </div>
          <button className={SW_ICON_BTN} onClick={() => go(1)} aria-label={t("proto.next")}>
            <Icon name="chevronRight" size={22} />
          </button>
          <div role="group" aria-label={t("proto.langGroup")} className="ml-1 flex rounded-lg bg-on-primary/10 p-0.5">
            {LANG_OPTIONS.map((o) => (
              <button
                key={o.key}
                onClick={() => setLang(o.key)}
                aria-pressed={lang === o.key}
                lang={o.key === "zh" ? "zh-Hans" : "en"}
                className={`min-h-11 min-w-11 rounded-md px-2 text-sm font-semibold transition-colors duration-150 ${
                  lang === o.key ? "bg-on-primary text-foreground" : "text-on-primary/80 hover:text-on-primary"
                }`}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
        <button
          className="flex min-h-11 items-center gap-2 px-3 text-left text-sm text-on-primary/80"
          onClick={() => setPanelOpen((v) => !v)}
          aria-expanded={panelOpen}
          aria-controls="proto-state-panel"
        >
          <span className="min-w-0 flex-1 truncate tabular-nums">{summary}</span>
          <span className="inline-flex shrink-0 items-center gap-1 font-medium text-on-primary">
            <Icon name="sliders" size={16} />
            {panelOpen ? t("proto.closeState") : t("proto.editState")}
            <Icon name={panelOpen ? "chevronDown" : "chevronUp"} size={16} />
          </span>
        </button>
      </div>
    </div>
  );
}

const SW_ICON_BTN =
  "inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-on-primary transition-colors duration-150 hover:bg-on-primary/10";
