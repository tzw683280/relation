-- 分析项目：把同一联系人/同一份文件的多批分析归入同一个项目。
-- 超长聊天记录可在项目内拆成多个批次，每批生成一份独立报告，之后可再整合。

CREATE TABLE IF NOT EXISTS analysis_projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  -- 文件内容校验值：同一文件重复上传时复用已有项目，避免重复分析与重复扣费。
  file_checksum TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_analysis_projects_user
  ON analysis_projects(user_id, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_analysis_projects_user_checksum
  ON analysis_projects(user_id, file_checksum)
  WHERE file_checksum IS NOT NULL;

-- 批次元数据：所属项目、批次序号、文件标识、消息范围与时间范围。
ALTER TABLE analysis_sessions
  ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES analysis_projects(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS batch_index INTEGER,
  ADD COLUMN IF NOT EXISTS batch_total INTEGER,
  ADD COLUMN IF NOT EXISTS file_name TEXT,
  ADD COLUMN IF NOT EXISTS file_checksum TEXT,
  ADD COLUMN IF NOT EXISTS range_from INTEGER,
  ADD COLUMN IF NOT EXISTS range_to INTEGER,
  ADD COLUMN IF NOT EXISTS range_first_at BIGINT,
  ADD COLUMN IF NOT EXISTS range_last_at BIGINT;

CREATE INDEX IF NOT EXISTS idx_analysis_sessions_project
  ON analysis_sessions(user_id, project_id, batch_index);

-- 报告归属项目；整合报告记录来源报告 ID，原始批次报告保持独立可查。
ALTER TABLE relationship_reports
  ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES analysis_projects(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS report_kind TEXT NOT NULL DEFAULT 'single',
  ADD COLUMN IF NOT EXISTS source_report_ids JSONB;

CREATE INDEX IF NOT EXISTS idx_reports_project
  ON relationship_reports(user_id, project_id, created_at DESC);
