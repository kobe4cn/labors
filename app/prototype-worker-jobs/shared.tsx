// PROTOTYPE — 各方案共用的小部件（只共享文案块，不共享布局）。
import { useState } from "react";
import {
  CATEGORIES,
  CREDENTIALS,
  EQUIPMENT,
  PHASES,
  langName,
  money,
  retentionOf,
  type EvaluatedJob,
  type Job,
  type JobStatus,
  type Lang,
  type WorkerState,
} from "./data";

export type VariantProps = {
  data: EvaluatedJob[];
  worker: WorkerState;
  setWorker: (fn: (w: WorkerState) => WorkerState) => void;
  simSec: number;
  grab: (jobId: string) => "ok" | "taken";
  statuses: Record<string, JobStatus>;
};

export function catName(job: Job, lang: Lang) {
  return CATEGORIES[job.category].name[lang];
}

export function equipmentText(job: Job) {
  return job.equipment.map((e) => EQUIPMENT[e]).join(" + ");
}

export function credentialText(job: Job) {
  return job.credentials.map((c) => CREDENTIALS[c]).join("、");
}

/** Job 标题与描述：按 Worker 语言显示机器翻译，可切换回原文 */
export function TranslatedJobText({
  job,
  lang,
  titleClass = "font-semibold",
  bodyClass = "text-sm text-gray-700",
  showBody = true,
}: {
  job: Job;
  lang: Lang;
  titleClass?: string;
  bodyClass?: string;
  showBody?: boolean;
}) {
  const [original, setOriginal] = useState(false);
  const translated = job.originalLang !== lang;
  const shown: Lang = original ? job.originalLang : lang;
  return (
    <div>
      <div className={titleClass}>{job.title[shown]}</div>
      {showBody && <p className={bodyClass + " mt-1"}>{job.description[shown]}</p>}
      {translated && (
        <div className="mt-1 flex items-center gap-2 text-[11px] text-gray-500">
          <span className="rounded bg-gray-100 px-1.5 py-0.5">
            {original ? `原文（${langName(job.originalLang)}）` : `机器翻译 · 原文为${langName(job.originalLang)}`}
          </span>
          <button
            type="button"
            className="text-blue-600 underline"
            onClick={(e) => {
              e.stopPropagation();
              setOriginal((v) => !v);
            }}
          >
            {original ? "查看译文" : "查看原文"}
          </button>
        </div>
      )}
    </div>
  );
}

/** 抢到之后的资金说明 */
export function SecuredFacts({ job, compact = false }: { job: Job; compact?: boolean }) {
  const r = retentionOf(job);
  return (
    <div className={compact ? "space-y-1 text-sm" : "space-y-2 text-sm"}>
      <div className="flex items-baseline justify-between">
        <span className="text-gray-600">Secured Amount</span>
        <span className="text-2xl font-bold text-emerald-700">{money(job.priceCents)}</span>
      </div>
      <p className="text-gray-600">
        Requester 已付清，由平台托管并锁定给你。<b>现在尚未打款</b>，Acceptance 之后才计入每周 Payout。
      </p>
      {r.pct > 0 ? (
        <div className="rounded-lg bg-amber-50 p-2 text-amber-900">
          Retention {r.pct}%（{money(r.retentionCents)}）：Acceptance 时先扣下，质保期 {r.warrantyDays} 天满且没有
          Warranty Claim 后再打给你。Acceptance 后先到账 {money(job.priceCents - r.retentionCents)}。
        </div>
      ) : (
        <div className="rounded-lg bg-emerald-50 p-2 text-emerald-900">
          {CATEGORIES[job.category].name["zh-Hans"]}类没有 Retention 和质保期，Acceptance 后全额计入下一次 Payout。
        </div>
      )}
    </div>
  );
}

/** Grab 前的 Retention 简述（spec 第 43 条：Grab 前就要能看到） */
export function retentionLine(job: Job) {
  const r = retentionOf(job);
  return r.pct > 0 ? `Retention ${r.pct}% · 质保 ${r.warrantyDays} 天` : "无 Retention · 无质保期";
}

export function phaseColor(phase: keyof typeof PHASES) {
  return phase === "favorite"
    ? "bg-pink-100 text-pink-800"
    : phase === "priority"
      ? "bg-violet-100 text-violet-800"
      : "bg-gray-100 text-gray-700";
}

/** Grab 之后才公开的信息 */
export function RevealedDetails({ e }: { e: EvaluatedJob }) {
  return (
    <div className="space-y-1 text-sm">
      <div>
        <span className="text-gray-500">详细地址：</span>
        {e.job.exactAddress}
      </div>
      <div>
        <span className="text-gray-500">Requester 电话：</span>
        {e.requester.phone}
      </div>
      {e.job.delivery && (
        <div>
          <span className="text-gray-500">Pickup Reference：</span>
          <span className="font-mono">{e.job.delivery.pickupReference}</span>
        </div>
      )}
    </div>
  );
}
