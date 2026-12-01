-- 联系人长期关系档案：一份联系人对应一条持续积累的档案。
-- 基线来自首次关系分析报告的结构化提取，不额外调用模型。

CREATE TABLE IF NOT EXISTS relationship_archives (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  contact_name TEXT NOT NULL,
  baseline JSONB,
  baseline_report_id UUID REFERENCES relationship_reports(id) ON DELETE SET NULL,
  baseline_at TIMESTAMPTZ,
  -- 最近一次阶段分析得到的当前关系状态（结构化）
  current_state JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, contact_id)
);

CREATE INDEX IF NOT EXISTS idx_relationship_archives_user
  ON relationship_archives(user_id, updated_at DESC);

-- 阶段：每次新增时间范围的分析记录。历史阶段始终保留，不覆盖。
CREATE TABLE IF NOT EXISTS archive_stages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  archive_id UUID NOT NULL REFERENCES relationship_archives(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  stage_index INTEGER NOT NULL,
  -- baseline：首次基线；incremental：新增阶段；integrated：长期整合
  kind TEXT NOT NULL DEFAULT 'incremental',
  range_start TIMESTAMPTZ,
  range_end TIMESTAMPTZ,
  message_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  -- none / minor / partial / significant
  change_level TEXT NOT NULL DEFAULT 'none',
  change_summary JSONB,
  report_id UUID REFERENCES relationship_reports(id) ON DELETE SET NULL,
  provider TEXT,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'completed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (archive_id, stage_index)
);

CREATE INDEX IF NOT EXISTS idx_archive_stages_archive
  ON archive_stages(user_id, archive_id, stage_index);

-- 已纳入档案分析的消息：增量导入时用于精确去重，避免重复分析与重复计费。
CREATE TABLE IF NOT EXISTS archive_covered_messages (
  archive_id UUID NOT NULL REFERENCES relationship_archives(id) ON DELETE CASCADE,
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  stage_id UUID NOT NULL REFERENCES archive_stages(id) ON DELETE CASCADE,
  covered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (archive_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_archive_covered_stage
  ON archive_covered_messages(stage_id);
