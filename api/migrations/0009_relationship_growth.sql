-- 关系成长 P1：
-- 1) 增量分析阶段的可恢复生命周期（pending → completed / failed）；
-- 2) 人物表达风格档案（云端持久化 + 版本历史 + 覆盖消息）；
-- 3) 沟通顾问咨询历史服务端化；
-- 4) 用户现实沟通反馈（明确与聊天事实分开保存）。
-- 全部使用 IF NOT EXISTS，兼容已有档案、阶段、覆盖与报告数据。

-- ---------- 1) 阶段：幂等恢复所需字段 ----------
ALTER TABLE archive_stages
  ADD COLUMN IF NOT EXISTS message_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE archive_stages
  ADD COLUMN IF NOT EXISTS report_content JSONB;
ALTER TABLE archive_stages
  ADD COLUMN IF NOT EXISTS last_error TEXT;

ALTER TABLE archive_stages
  DROP CONSTRAINT IF EXISTS archive_stages_status_check;
ALTER TABLE archive_stages
  ADD CONSTRAINT archive_stages_status_check
  CHECK (status IN ('pending', 'completed', 'failed'));

-- ---------- 2) 人物表达风格档案 ----------
CREATE TABLE IF NOT EXISTS contact_styles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  contact_name TEXT NOT NULL,
  profile JSONB NOT NULL,
  -- 建档来源：分析的消息数、时间范围、批次数量等
  source JSONB NOT NULL DEFAULT '{}'::jsonb,
  version INTEGER NOT NULL DEFAULT 1,
  provider TEXT,
  model TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, contact_id)
);

CREATE INDEX IF NOT EXISTS idx_contact_styles_user
  ON contact_styles(user_id, updated_at DESC);

-- 历史版本：每次建档或增量更新都保留旧版本，不覆盖历史。
CREATE TABLE IF NOT EXISTS contact_style_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  style_id UUID NOT NULL REFERENCES contact_styles(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  profile JSONB NOT NULL,
  source JSONB NOT NULL DEFAULT '{}'::jsonb,
  provider TEXT,
  model TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (style_id, version)
);

CREATE INDEX IF NOT EXISTS idx_contact_style_versions_style
  ON contact_style_versions(style_id, version DESC);

-- 已用于风格建档的消息：增量更新只处理未覆盖的消息，避免重复计费。
CREATE TABLE IF NOT EXISTS style_covered_messages (
  style_id UUID NOT NULL REFERENCES contact_styles(id) ON DELETE CASCADE,
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  covered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (style_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_style_covered_style
  ON style_covered_messages(style_id);

-- ---------- 3) 沟通顾问咨询历史（服务端，可跨浏览器恢复） ----------
CREATE TABLE IF NOT EXISTS advisor_consultations (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  report_id UUID REFERENCES relationship_reports(id) ON DELETE SET NULL,
  -- report：使用某份阶段/整合报告；archive：使用长期关系档案摘要；none：通用咨询
  context_kind TEXT NOT NULL DEFAULT 'none',
  report_title TEXT,
  contact_name TEXT,
  report_created_at TIMESTAMPTZ,
  title TEXT NOT NULL,
  problem TEXT NOT NULL,
  other_message TEXT NOT NULL DEFAULT '',
  intent TEXT NOT NULL DEFAULT '',
  messages JSONB NOT NULL DEFAULT '[]'::jsonb,
  feedback JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_advisor_consultations_user
  ON advisor_consultations(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_advisor_consultations_contact
  ON advisor_consultations(user_id, contact_id, updated_at DESC);

-- ---------- 4) 用户现实沟通反馈 ----------
-- 用户主动提供的主观信息，不代表聊天记录事实，也不代表对方真实想法。
CREATE TABLE IF NOT EXISTS contact_feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  consultation_id UUID REFERENCES advisor_consultations(id) ON DELETE SET NULL,
  stage_id UUID REFERENCES archive_stages(id) ON DELETE SET NULL,
  -- advisor_outcome：顾问建议在现实中的结果；correction：对 AI 判断的修正；note：其他补充
  kind TEXT NOT NULL DEFAULT 'note',
  adopted BOOLEAN,
  sent_text TEXT NOT NULL DEFAULT '',
  reaction TEXT NOT NULL DEFAULT '',
  -- achieved / partial / not_achieved / unknown
  expected_met TEXT,
  effective_points TEXT NOT NULL DEFAULT '',
  ai_misjudgements TEXT NOT NULL DEFAULT '',
  later_understanding TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_contact_feedback_contact
  ON contact_feedback(user_id, contact_id, created_at DESC);
