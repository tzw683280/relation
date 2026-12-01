-- 数据修正：旧版「基线覆盖」是按报告时间范围推算的，不能证明消息真正参与过分析。
-- 把这些记录降级为 uncertain（待确认），避免继续被当成已分析而漏掉真实消息。
-- 只调整派生覆盖记录，不删除任何报告、阶段或原始聊天记录。

UPDATE archive_covered_messages c
SET status = 'uncertain',
    stage_id = NULL
FROM archive_stages s
WHERE c.stage_id = s.id
  AND s.kind = 'baseline';
