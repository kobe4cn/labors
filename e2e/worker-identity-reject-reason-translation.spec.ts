// 身份认证驳回理由按 Worker 语言机翻（#3535，写法照 worker-ban.spec.ts
// 与 credential-reject-reason-scenario.spec.ts 的 #3536 用例）：驳回记录
// 用 PostgresIdentityVerificationStore 直接造（不走审核页），en 界面的
// /worker/identity 显示预置的英文译文、「Machine translated」标记与
// 「Show original」展开区，中文原文收在展开区里；切 zh-CN 后理由同语言，
// 翻译层直接短路——显示原文、没有标记。e2e 的翻译上游是一律回 503 的
// 桩，en 译文直接往 content_translations 预置（sourceHashOf 定位，用完
// 删掉）。专用账号（workers=1、共享库，号段按议题号 3535），重跑先删
// 本 Worker 的核验残留（超时重启 / 重试都自洁）。
import { expect, test } from "@playwright/test";

import { sourceHashOf } from "../app/core/translation";
import { PostgresIdentityVerificationStore } from "../app/db/postgres-identity-verification-store";
import { pool, rawRepo } from "./support/db";
import { loginSoon } from "./support/login";
import { switchLang } from "./support/lang";
import { isoDateYearsAhead } from "./support/dates";

const WORKER_ID = "worker-3535";
const WORKER_PHONE = "+642100035351";

/** Operator 写的中文驳回理由（Worker 端按原文语言推断成 zh-CN）。 */
const REJECT_REASON = "证件照片模糊，无法读取证件号码。";

/** REJECT_REASON 的英文机器译文：预置进 content_translations（e2e 的
 *  翻译上游一律 503，不预置就回落原文）。 */
const REJECT_REASON_EN =
  "The ID photo is blurry; the licence number cannot be read.";

test(
  "身份认证驳回理由按 Worker 语言机翻：en 显示译文与机翻标记、可查看原文，zh-CN 显示原文（#3535）",
  async ({ page }) => {
    test.setTimeout(120_000);
    if ((await rawRepo.getUser(WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: WORKER_ID,
        phone: WORKER_PHONE,
        role: "worker",
      });
    }
    await pool.query(
      "delete from worker_identity_verifications where worker_id = $1",
      [WORKER_ID],
    );
    const store = new PostgresIdentityVerificationStore(pool);
    const submitted = await store.submit({
      id: crypto.randomUUID(),
      workerId: WORKER_ID,
      documentType: "passport",
      expiresOn: isoDateYearsAhead(3, "06-30"),
      idPhotoRef: crypto.randomUUID(),
      selfieRef: crypto.randomUUID(),
      submittedAt: new Date(),
    });
    if (!submitted.ok) {
      throw new Error(`submit: ${submitted.error}`);
    }
    const rejected = await store.review(submitted.record.id, {
      verified: false,
      reason: REJECT_REASON,
      reviewerId: "operator-2",
      at: new Date(),
    });
    if (!rejected.ok) {
      throw new Error(`review: ${rejected.error}`);
    }

    const sourceHash = sourceHashOf({ text: REJECT_REASON, lang: "zh-CN" });
    await pool.query(
      `insert into content_translations (source_hash, target_lang, translated, created_at)
       values ($1, 'en', $2, now())
       on conflict (source_hash, target_lang) do update set translated = excluded.translated`,
      [sourceHash, REJECT_REASON_EN],
    );
    try {
      // en 界面（默认语言）：驳回理由显示英文译文与「Machine translated」
      // 标记，中文原文收在「Show original」展开区里（收起时不可见）。
      await loginSoon(page, WORKER_PHONE, "/worker/identity");
      const reason = page.getByTestId("identity-reject-reason");
      await expect(reason).toHaveCount(1);
      await expect(
        reason.getByText(REJECT_REASON_EN, { exact: true }),
      ).toBeVisible();
      await expect(
        reason.getByText("Machine translated", { exact: true }),
      ).toBeVisible();
      await expect(reason.getByText(REJECT_REASON)).toBeHidden();

      // 点「Show original」：展开区里看到中文原文。
      await reason.getByText("Show original", { exact: true }).click();
      await expect(
        reason.getByText(REJECT_REASON, { exact: true }),
      ).toBeVisible();

      // 切 zh-CN：理由同语言，显示原文、没有「机器翻译」标记（标记在
      // 上面的 en 段出现过，这里的否定断言不是空过）。
      await switchLang(page, "zh-CN", "/worker/identity");
      const zhReason = page.getByTestId("identity-reject-reason");
      await expect(zhReason).toHaveCount(1);
      await expect(
        zhReason.getByText(REJECT_REASON, { exact: true }),
      ).toBeVisible();
      await expect(zhReason.getByText(REJECT_REASON_EN)).toHaveCount(0);
      await expect(
        zhReason.getByText("机器翻译", { exact: true }),
      ).toHaveCount(0);
    } finally {
      await pool.query(
        `delete from content_translations where source_hash = $1 and target_lang = 'en'`,
        [sourceHash],
      );
    }
  },
);
