// PROTOTYPE — 「Worker 在手机上浏览 Job 列表、查看 Job 详情并 Grab 时界面应该是什么样？」
// 三个方案挂在 /prototype/worker-jobs，通过 ?variant=A|B|C 切换；全部内存假数据，不接后端。
// 界面文案固定为简体中文；语言设置只影响 Job 内容（机器翻译）和 Category 名称。
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import type { Route } from "./+types/prototype.worker-jobs";
import {
  CREDENTIALS,
  DEFAULT_WORKER,
  EQUIPMENT,
  JOBS,
  LANGS,
  REQUESTERS,
  TIERS,
  attemptGrab,
  evaluate,
  mmss,
  reliabilityLevel,
  type CredentialKey,
  type EquipmentKey,
  type JobStatus,
  type TierKey,
  type WorkerState,
} from "../prototype-worker-jobs/data";
import { PrototypeSwitcher } from "../prototype-worker-jobs/PrototypeSwitcher";
import { VariantA, name as nameA } from "../prototype-worker-jobs/VariantA";
import { VariantB, name as nameB } from "../prototype-worker-jobs/VariantB";
import { VariantC, name as nameC } from "../prototype-worker-jobs/VariantC";

export function meta({}: Route.MetaArgs) {
  return [{ title: "PROTOTYPE · Worker Job 列表与 Grab" }];
}

const VARIANTS = [
  { key: "A", name: nameA, C: VariantA },
  { key: "B", name: nameB, C: VariantB },
  { key: "C", name: nameC, C: VariantC },
];

export default function PrototypeWorkerJobs() {
  const [searchParams] = useSearchParams();
  const variantKey = searchParams.get("variant") ?? "A";
  const variant = VARIANTS.find((v) => v.key === variantKey) ?? VARIANTS[0];

  const [worker, setWorkerState] = useState<WorkerState>(DEFAULT_WORKER);
  const [statuses, setStatuses] = useState<Record<string, JobStatus>>({});
  const [simSec, setSimSec] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return;
    const t = setInterval(() => setSimSec((s) => s + 1), 1000);
    return () => clearInterval(t);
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
  const toggle = <T,>(arr: T[], v: T) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
  const rl = reliabilityLevel(worker.reliability);

  return (
    <div className="min-h-dvh bg-zinc-300 text-gray-900">
      {/* Tailwind 4 默认边框色是 currentColor，原型里统一成浅灰 */}
      <style>{"@layer base { *, ::before, ::after { border-color: #e5e7eb; } }"}</style>
      <div className="mx-auto h-[calc(100dvh-84px)] w-full max-w-[400px] overflow-hidden bg-white sm:mt-2 sm:rounded-2xl sm:border sm:border-zinc-400">
        <V
          key={variant.key}
          data={list}
          worker={worker}
          setWorker={setWorker}
          simSec={simSec}
          grab={grab}
          statuses={statuses}
        />
      </div>

      <PrototypeSwitcher
        variants={VARIANTS.map(({ key, name }) => ({ key, name }))}
        current={variant.key}
        summary={
          <>
            Tier {TIERS[worker.tier].label} · Reliability {worker.reliability}
            {rl !== "ok" && (rl === "warn" ? "⚠" : "⛔")} · {LANGS.find((l) => l.key === worker.lang)!.label} · 时钟 +
            {mmss(simSec)}
            {paused && "⏸"}
          </>
        }
      >
        <div className="space-y-3">
          <div className="text-[11px] text-yellow-300">PROTOTYPE 状态面板：修改假 Worker，看不同 Worker 看到的效果</div>
          <Field label="Tier">
            {(Object.keys(TIERS) as TierKey[]).map((t) => (
              <Pill key={t} on={worker.tier === t} onClick={() => setWorker((w) => ({ ...w, tier: t }))}>
                {TIERS[t].label}
              </Pill>
            ))}
          </Field>
          <Field label="Reliability">
            {[92, 72, 50].map((r) => (
              <Pill key={r} on={worker.reliability === r} onClick={() => setWorker((w) => ({ ...w, reliability: r }))}>
                {r} {r === 92 ? "正常" : r === 72 ? "预警" : "受限"}
              </Pill>
            ))}
          </Field>
          <Field label="语言">
            {LANGS.map((l) => (
              <Pill key={l.key} on={worker.lang === l.key} onClick={() => setWorker((w) => ({ ...w, lang: l.key }))}>
                {l.label}
              </Pill>
            ))}
          </Field>
          <Field label="Favorite">
            {["r1", "r2"].map((id) => (
              <Pill key={id} on={worker.favoriteOf.includes(id)} onClick={() => setWorker((w) => ({ ...w, favoriteOf: toggle(w.favoriteOf, id) }))}>
                {REQUESTERS[id].name}
              </Pill>
            ))}
          </Field>
          <Field label="被 Block">
            {["r5", "r4"].map((id) => (
              <Pill key={id} on={worker.blockedBy.includes(id)} onClick={() => setWorker((w) => ({ ...w, blockedBy: toggle(w.blockedBy, id) }))}>
                {REQUESTERS[id].name}
              </Pill>
            ))}
          </Field>
          <Field label="Equipment">
            {(Object.keys(EQUIPMENT) as EquipmentKey[]).map((e) => (
              <Pill key={e} on={worker.equipment.includes(e)} onClick={() => setWorker((w) => ({ ...w, equipment: toggle(w.equipment, e) }))}>
                {EQUIPMENT[e]}
              </Pill>
            ))}
          </Field>
          <Field label="Credential">
            {(Object.keys(CREDENTIALS) as CredentialKey[]).map((c) => (
              <Pill key={c} on={worker.credentials.includes(c)} onClick={() => setWorker((w) => ({ ...w, credentials: toggle(w.credentials, c) }))}>
                {CREDENTIALS[c]}
              </Pill>
            ))}
          </Field>
          <Field label="其他">
            <Pill on={worker.showUpcoming} onClick={() => setWorker((w) => ({ ...w, showUpcoming: !w.showUpcoming }))}>
              预告未轮到我的 Job
            </Pill>
            <Pill on={worker.forceFail} onClick={() => setWorker((w) => ({ ...w, forceFail: !w.forceFail }))}>
              下次 Grab 必失败
            </Pill>
          </Field>
          <Field label="时钟">
            <Pill on={paused} onClick={() => setPaused((v) => !v)}>
              {paused ? "▶ 继续" : "⏸ 暂停"}
            </Pill>
            <Pill on={false} onClick={() => setSimSec((s) => s + 300)}>
              快进 5 分钟
            </Pill>
            <Pill on={false} onClick={() => setSimSec(0)}>
              时钟归零
            </Pill>
          </Field>
          <Field label="重置">
            <Pill on={false} onClick={() => setStatuses({})}>
              清空 Grab 结果
            </Pill>
            <Pill
              on={false}
              onClick={() => {
                setWorkerState(DEFAULT_WORKER);
                setStatuses({});
                setSimSec(0);
              }}
            >
              全部重置
            </Pill>
          </Field>
          <div className="border-t border-zinc-700 pt-2">
            <div className="mb-1 text-zinc-400">
              可见 {list.length} 个 · 隐藏 {hidden.length} 个（Worker 看不到隐藏原因，这里仅供评审）
            </div>
            <ul className="space-y-0.5 text-zinc-400">
              {hidden.map((h) => (
                <li key={h.job.id}>
                  {h.job.id} {h.job.title["zh-Hans"]}：{h.reason}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </PrototypeSwitcher>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2">
      <div className="w-16 shrink-0 pt-1 text-zinc-400">{label}</div>
      <div className="flex flex-wrap gap-1">{children}</div>
    </div>
  );
}

function Pill({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button onClick={onClick} className={`rounded-full border px-2 py-0.5 ${on ? "border-yellow-400 bg-yellow-400 text-black" : "border-zinc-600"}`}>
      {children}
    </button>
  );
}
