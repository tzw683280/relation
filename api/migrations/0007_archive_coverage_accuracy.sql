-- 关系档案 P0.1：让“已分析消息”有精确依据，并区分无法确认的历史覆盖。

-- 1) 分析会话记录真正发送给模型的消息 ID（按块追加，服务端去重合并）。
ALTER TABLE analysis_sessions
  ADD COLUMN IF NOT EXISTS analyzed_message_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 2) 覆盖记录区分「确认已分析」与「历史情况无法确认」。
--    stage_id 改为可空：历史回填没有对应的新阶段记录。
ALTER TABLE archive_covered_messages
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'analyzed';
ALTER TABLE archive_covered_messages
  ALTER COLUMN stage_id DROP NOT NULL;
ALTER TABLE archive_covered_messages
  DROP CONSTRAINT IF EXISTS archive_covered_messages_status_check;
ALTER TABLE archive_covered_messages
  ADD CONSTRAINT archive_covered_messages_status_check
  CHECK (status IN ('analyzed', 'uncertain'));

CREATE INDEX IF NOT EXISTS idx_archive_covered_status
  ON archive_covered_messages(archive_id, status);

-- 3) 同一批消息只允许一个阶段记录，避免重复提交产生重复阶段或重复计费。
ALTER TABLE archive_stages
  ADD COLUMN IF NOT EXISTS batch_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_stages_batch
  ON archive_stages(archive_id, batch_key);
