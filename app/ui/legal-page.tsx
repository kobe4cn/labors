// 两份公开法务页（/privacy、/terms，#1717）共用的渲染组件：标题、更新
// 日期、「待律师定稿」标记（draft 时）与小节列表。正文来自 app/legal 的
// 文案文件，外框文字由调用方从字典取——组件不 import 字典、不写死文案
// （no-hardcoded-text 守卫，同 alert.tsx 的约定），律师定稿只改文案文件、
// 不用动这里。
import type { LegalDoc } from "../legal";
import { Alert } from "./alert";

export function LegalPage({
  doc,
  updatedLine,
  draftTitle,
  draftBody,
}: {
  doc: LegalDoc;
  /** 更新日期整行（前缀 + 日期），含标点，由调用方按语言拼好。 */
  updatedLine: string;
  /** status 为 draft 时顶部的「待律师定稿」标记标题。 */
  draftTitle: string;
  /** 标记下的一句说明。 */
  draftBody: string;
}) {
  return (
    <main className="container mx-auto flex max-w-2xl flex-col gap-6 px-4 py-12">
      <div>
        <h1 className="text-3xl font-semibold">{doc.title}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{updatedLine}</p>
      </div>
      {doc.status === "draft" && (
        <Alert tone="warning" title={draftTitle}>
          {draftBody}
        </Alert>
      )}
      <div className="flex flex-col gap-6">
        {doc.sections.map((section) => (
          <section key={section.heading} className="flex flex-col gap-2">
            <h2 className="text-lg font-semibold">{section.heading}</h2>
            {section.paragraphs.map((paragraph, i) => (
              <p key={i} className="text-sm leading-relaxed">
                {paragraph}
              </p>
            ))}
          </section>
        ))}
      </div>
    </main>
  );
}
