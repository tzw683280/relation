-- 数据永久保留与历史遗留兼容（0010）。
-- 只新增结构，不删除、不清空、不覆盖任何已有用户数据。

-- 1) 初始基线的逐维度证据（旧基线为 NULL，读取时可按旧报告保守补齐）。
ALTER TABLE relationship_archives
  ADD COLUMN IF NOT EXISTS baseline_dimensions JSONB;

-- 2) 人工关联历史孤儿报告时保留审计来源，不修改报告本身。
ALTER TABLE archive_stages
  ADD COLUMN IF NOT EXISTS report_link_source TEXT;

-- 3) 旧本地数据迁移记录：幂等、可重试、保留逐条状态。
CREATE TABLE IF NOT EXISTS legacy_import_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- persona_style：旧人物表达风格档案；advisor_history：旧沟通顾问历史
  source TEXT NOT NULL,
  -- 本地记录 ID 的 SHA-256，避免重复迁移创建重复数据
  source_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'imported',
  target_contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  target_entity_id UUID,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT legacy_import_records_source_check
    CHECK (source IN ('persona_style', 'advisor_history')),
  CONSTRAINT legacy_import_records_status_check
    CHECK (status IN ('imported', 'existing', 'skipped_unlinked', 'unsupported', 'failed')),
  UNIQUE (user_id, source, source_key)
);

CREATE INDEX IF NOT EXISTS idx_legacy_import_records_user
  ON legacy_import_records(user_id, source, updated_at DESC);

-- 4) 已迁移的旧 Persona 风格档案。
-- 与新版 contact_styles 分开保存，避免旧档案覆盖新版归纳结果。
CREATE TABLE IF NOT EXISTS contact_legacy_styles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  legacy_source_key TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  profile JSONB NOT NULL,
  source JSONB NOT NULL DEFAULT '{}'::jsonb,
  legacy_updated_at TIMESTAMPTZ,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, legacy_source_key)
);

CREATE INDEX IF NOT EXISTS idx_contact_legacy_styles_contact
  ON contact_legacy_styles(user_id, contact_id, imported_at DESC);
