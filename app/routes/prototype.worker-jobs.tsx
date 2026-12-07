// PROTOTYPE — 「Worker 在手机上浏览 Job 列表、查看 Job 详情并 Grab 时界面应该是什么样？」
// 三个方案挂在 /prototype/worker-jobs，通过 ?variant=A|B|C 切换，?lang=zh|en 切换界面语言；全部内存假数据，不接后端。
// 会以 ssr:false + prerender 发布成静态站点：URL 参数只在客户端读取（首帧用默认值，hydrate 之后再读），不用 loader/action。
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import type { Route } from "./+types/prototype.worker-jobs";
import {
  CREDENTIALS,
  DEFAULT_WORKER,
  EQUIPMENT,
  JOBS,
  REQUESTERS,
  TIERS,
  attemptGrab,
  evaluate,
  mmss,
  reliabilityLevel,
  type CredentialKey,
  type EquipmentKey,
  type HiddenReason,
  type JobStatus,
  type TierKey,
  type WorkerState,
} from "../prototype-worker-jobs/data";
import { I18nContext, makeT, parseLang, type T } from "../prototype-worker-jobs/i18n";
import { Icon } from "../prototype-worker-jobs/icons";
import { PrototypeSwitcher } from "../prototype-worker-jobs/PrototypeSwitcher";
import { joinList } from "../prototype-worker-jobs/shared";
import { VariantA } from "../prototype-worker-jobs/VariantA";
import { VariantB } from "../prototype-worker-jobs/VariantB";
import { VariantC } from "../prototype-worker-jobs/VariantC";

export function meta({}: Route.MetaArgs) {
  return [{ title: "PROTOTYPE · Worker Jobs / 工人端工作列表" }];
}

const VARIANTS = [
  { key: "A", nameKey: "a.name", C: VariantA },
  { key: "B", nameKey: "b.name", C: VariantB },
  { key: "C", nameKey: "c.name", C: VariantC },
] as const;

export default function PrototypeWorkerJobs() {
  const [searchParams] = useSearchParams();
  // 静态预渲染的 HTML 没有查询参数；首帧统一用默认值，hydrate 后再读 URL，避免 hydration 不一致
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  const variantKey = hydrated ? (searchParams.get("variant") ?? "A") : "A";
  const lang = parseLang(hydrated ? searchParams.get("lang") : null);
  const variant = VARIANTS.find((v) => v.key === variantKey) ?? VARIANTS[0];
  const i18n = useMemo(() => ({ lang, t: makeT(lang) }), [lang]);
  const { t } = i18n;

  useEffect(() => {
    document.documentElement.lang = lang === "zh" ? "zh-Hans" : "en";
  }, [lang]);

  const [worker, setWorkerState] = useState<WorkerState>(DEFAULT_WORKER);
  const [statuses, setStatuses] = useState<Record<string, JobStatus>>({});
  const [simSec, setSimSec] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return;
    const timer = setInterval(() => setSimSec((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [paused]);

  const { list, hidden } = useMemo(() => evaluate(worker, statuses, simSec), [worker, statuses, simSec]);

  const setWorker = (fn: (w: WorkerState) => WorkerState) => setWorkerState(fn);
  const grab = (jobId: string) => {
    const job = JOBS.find((j) => j.id === jobId)!;
    const r = attemptGrab(job, worker);
    setStatuses((s) => ({ ...s, [jobId]: r === "ok" ? "mine" : "taken" }));
    return r;
  };

  const V = variant.C;
  const toggle = <X,>(arr: X[], v: X) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
  const rl = reliabilityLevel(worker.reliability);

  return (
    <I18nContext.Provider value={i18n}>
      <div className="flex h-dvh flex-col bg-background font-sans text-foreground [color-scheme:light]">
        <main className="flex min-h-0 flex-1 justify-center sm:px-4 sm:py-4">
          <div className="relative h-full w-full max-w-[440px] overflow-hidden bg-card sm:rounded-2xl sm:border sm:shadow-sm">
            <V key={variant.key} data={list} worker={worker} setWorker={setWorker} simSec={simSec} grab={grab} statuses={statuses} />
          </div>
        </main>

        <PrototypeSwitcher
          variants={VARIANTS.map(({ key, nameKey }) => ({ key, name: t(nameKey) }))}
          current={variant.key}
          summary={
            <>
              {t("proto.summary", { tier: t(`tier.${worker.tier}` as const), score: worker.reliability, time: mmss(simSec) })}
              {rl !== "ok" && <Icon name="alert" size={14} className="ml-1 inline align-[-2px]" />}
              {paused && t("proto.paused")}
            </>
          }
        >
          <div className="space-y-3">
            <p className="text-on-primary/80">{t("proto.panelIntro")}</p>
            <Field label={t("proto.fieldTier")}>
              {(Object.keys(TIERS) as TierKey[]).map((k) => (
                <Pill key={k} on={worker.tier === k} onClick={() => setWorker((w) => ({ ...w, tier: k }))}>
                  {t(`tier.${k}` as const)}
                </Pill>
              ))}
            </Field>
            <Field label={t("proto.fieldReliability")}>
              {([
                [92, "proto.relOk"],
                [72, "proto.relWarn"],
                [50, "proto.relRestricted"],
              ] as const).map(([r, k]) => (
                <Pill key={r} on={worker.reliability === r} onClick={() => setWorker((w) => ({ ...w, reliability: r }))}>
                  <span className="tabular-nums">{r}</span> {t(k)}
                </Pill>
              ))}
            </Field>
            <Field label={t("proto.fieldBan")}>
              <Pill on={worker.banned} onClick={() => setWorker((w) => ({ ...w, banned: !w.banned }))}>
                {t("proto.banPill")}
              </Pill>
            </Field>
            <Field label={t("proto.fieldFavorite")}>
              {["r1", "r2"].map((id) => (
                <Pill key={id} on={worker.favoriteOf.includes(id)} onClick={() => setWorker((w) => ({ ...w, favoriteOf: toggle(w.favoriteOf, id) }))}>
                  {REQUESTERS[id].name}
                </Pill>
              ))}
            </Field>
            <Field label={t("proto.fieldBlock")}>
              {["r5", "r4"].map((id) => (
                <Pill key={id} on={worker.blockedBy.includes(id)} onClick={() => setWorker((w) => ({ ...w, blockedBy: toggle(w.blockedBy, id) }))}>
                  {REQUESTERS[id].name}
                </Pill>
              ))}
            </Field>
            <Field label={t("proto.fieldEquipment")}>
              {(Object.keys(EQUIPMENT) as EquipmentKey[]).map((e) => (
                <Pill key={e} on={worker.equipment.includes(e)} onClick={() => setWorker((w) => ({ ...w, equipment: toggle(w.equipment, e) }))}>
                  {EQUIPMENT[e][lang]}
                </Pill>
              ))}
            </Field>
            <Field label={t("proto.fieldCredential")}>
              {(Object.keys(CREDENTIALS) as CredentialKey[]).map((c) => (
                <Pill key={c} on={worker.credentials.includes(c)} onClick={() => setWorker((w) => ({ ...w, credentials: toggle(w.credentials, c) }))}>
                  {CREDENTIALS[c][lang]}
                </Pill>
              ))}
            </Field>
            <Field label={t("proto.fieldOther")}>
              <Pill on={worker.forceFail} onClick={() => setWorker((w) => ({ ...w, forceFail: !w.forceFail }))}>
                {t("proto.forceFail")}
              </Pill>
            </Field>
            <Field label={t("proto.fieldClock")}>
              <Pill on={paused} onClick={() => setPaused((v) => !v)}>
                <Icon name={paused ? "play" : "pause"} size={14} />
                {paused ? t("proto.resume") : t("proto.pause")}
              </Pill>
              <Pill on={false} onClick={() => setSimSec((s) => s + 300)}>
                <Icon name="fastForward" size={14} />
                {t("proto.ff")}
              </Pill>
              <Pill on={false} onClick={() => setSimSec(0)}>
                {t("proto.clockReset")}
              </Pill>
            </Field>
            <Field label={t("proto.fieldReset")}>
              <Pill on={false} onClick={() => setStatuses({})}>
                {t("proto.clearGrabs")}
              </Pill>
              <Pill
                on={false}
                onClick={() => {
                  setWorkerState(DEFAULT_WORKER);
                  setStatuses({});
                  setSimSec(0);
                }}
              >
                <Icon name="rotateCcw" size={14} />
                {t("proto.resetAll")}
              </Pill>
            </Field>
            <div className="border-t border-on-primary/20 pt-3">
              <div className="mb-1 text-on-primary/80">{t("proto.visibility", { v: list.length, h: hidden.length })}</div>
              <ul className="space-y-0.5 text-on-primary/80">
                {hidden.map((h) => (
                  <li key={h.job.id}>
                    {h.job.id} {h.job.title[lang]}：{hiddenText(h.reason, t, lang)}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </PrototypeSwitcher>
      </div>
    </I18nContext.Provider>
  );
}

function hiddenText(r: HiddenReason, t: T, lang: "zh" | "en") {
  switch (r.code) {
    case "blocked":
      return t("hidden.blocked", { name: r.requester });
    case "taken":
      return t("hidden.taken");
    case "area":
      return t("hidden.area", { km: r.km, radius: r.radius });
    case "equipment":
      return t("hidden.equipment", { list: joinList(r.missing.map((e) => EQUIPMENT[e][lang]), t) });
    case "filter":
      return t("hidden.filter");
    case "favoriteOnly":
      return t("hidden.favoriteOnly");
  }
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:gap-3">
      <div className="shrink-0 text-on-primary/70 sm:w-28 sm:pt-2.5">{label}</div>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </div>
  );
}

function Pill({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={on}
      className={`inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-sm transition-colors duration-150 ${
        on ? "border-on-primary bg-on-primary font-medium text-foreground" : "border-on-primary/30 text-on-primary hover:bg-on-primary/10"
      }`}
    >
      {children}
    </button>
  );
}
