# 不向 Worker 预付定金，只分两次打款

> **部分被取代**：Retention 的部分已被 [ADR 0004](0004-no-retention-platform-funded-guarantee-and-bonus.md) 取代，Worker 改为在 Acceptance 时一次拿到全额。"不预付定金"的决定仍然有效。

最初设想的"定金"在 Worker 抢单或到场时就打给 Worker，但这会带来"抢单拿钱不干活"的风险。我们决定 Worker 在 Acceptance 前拿不到任何钱：抢单后只能看到全额的 Secured Amount（平台已托管、锁定给他），实际打款只有两次——Acceptance 时打出"全款减 Retention"，质保期满后打出 Retention。原文需求中的 "deposit" 一词因此不再使用。
