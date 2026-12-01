-- 云端正式数据源补齐（0013）。
-- 只新增结构，不修改、不删除任何已有业务数据。

-- 1) 导入批次：让导入进度与结果跨设备可见，而不是只存在旧设备 localStorage。
CREATE TABLE IF NOT EXISTS import_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- 前端任务标识（session|start|end），保证同一会话同一范围只保留一条记录。
  job_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'friend',
  "range" JSONB NOT NULL DEFAULT '{}'::jsonb,
  total INTEGER NOT NULL DEFAULT 0,
  offset_count INTEGER NOT NULL DEFAULT 0,
  read_count INTEGER NOT NULL DEFAULT 0,
  saved_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  batch_count INTEGER NOT NULL DEFAULT 0,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  cloud_total INTEGER,
  status TEXT NOT NULL DEFAULT 'running',
  last_error TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, job_key),
  CONSTRAINT import_batches_kind_check CHECK (kind IN ('friend', 'group'))
);

CREATE INDEX IF NOT EXISTS idx_import_batches_user
  ON import_batches(user_id, updated_at DESC);

-- 2) 用户设置：主题等非敏感偏好可跨设备恢复；API Key 永远不会进入这张表。
CREATE TABLE IF NOT EXISTS user_settings (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3) 审计记录：只记录操作类型与对象，不记录聊天正文、验证码、密码或密钥。
CREATE TABLE IF NOT EXISTS audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_events_user
  ON audit_events(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_action
  ON audit_events(action, created_at DESC);

-- 4) 旧本地报告的稳定迁移键：重复迁移不会创建重复报告。
ALTER TABLE relationship_reports
  ADD COLUMN IF NOT EXISTS legacy_source_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_reports_legacy_key
  ON relationship_reports(user_id, legacy_source_key)
  WHERE legacy_source_key IS NOT NULL;

-- 5) 旧本地数据迁移记录允许新的来源类型。
ALTER TABLE legacy_import_records
  DROP CONSTRAINT IF EXISTS legacy_import_records_source_check;
ALTER TABLE legacy_import_records
  ADD CONSTRAINT legacy_import_records_source_check
  CHECK (source IN ('persona_style', 'advisor_history', 'local_vault'));
