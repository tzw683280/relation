-- 长期记忆：三层归属（self / contact / relationship）。
-- 只保存对理解人物与关系有持续价值的信息；正文与画像加密，索引字段保持明文。
-- 版本表只追加，重要变化不覆盖历史；画像表按 scope + contact 唯一。

CREATE TABLE IF NOT EXISTS memory_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- self：我的个人画像；contact：联系人画像；relationship：关系记忆
  scope TEXT NOT NULL CHECK (scope IN ('self', 'contact', 'relationship')),
  -- self 记忆不归属联系人；联系人与关系记忆必须绑定联系人
  contact_id UUID REFERENCES contacts(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  content TEXT NOT NULL,
  detail TEXT,
  -- confirmed：用户已确认；observed：长期观察；inferred：AI 推断；pending：尚待确认
  status TEXT NOT NULL DEFAULT 'observed'
    CHECK (status IN ('confirmed', 'observed', 'inferred', 'pending')),
  confidence TEXT NOT NULL DEFAULT 'medium'
    CHECK (confidence IN ('high', 'medium', 'low')),
  -- ai / user / import；用户确认或纠正后以 user 优先
  origin TEXT NOT NULL DEFAULT 'ai' CHECK (origin IN ('ai', 'user', 'import')),
  source_kind TEXT,
  source_id TEXT,
  -- 可回查的消息 ID；不复制聊天正文
  evidence_message_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- 归一化内容哈希，仅用于精确去重；相似度判断在服务层完成
  dedupe_key TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (scope = 'self' AND contact_id IS NULL)
    OR (scope IN ('contact', 'relationship') AND contact_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_memory_entries_user_scope
  ON memory_entries(user_id, scope, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_entries_contact
  ON memory_entries(user_id, contact_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_entries_dedupe
  ON memory_entries(user_id, scope, dedupe_key);

-- 版本历史：每次内容、状态或可信度变化都保留旧版本。
CREATE TABLE IF NOT EXISTS memory_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  memory_id UUID NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  detail TEXT,
  category TEXT NOT NULL,
  status TEXT NOT NULL,
  confidence TEXT NOT NULL,
  origin TEXT NOT NULL,
  evidence_message_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  changed_by TEXT NOT NULL DEFAULT 'ai' CHECK (changed_by IN ('ai', 'user', 'system')),
  change_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (memory_id, version)
);

CREATE INDEX IF NOT EXISTS idx_memory_versions_memory
  ON memory_versions(memory_id, version DESC);

-- 画像：由记忆条目确定性整理出的结构化摘要，可由用户随时重新整理。
CREATE TABLE IF NOT EXISTS memory_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('self', 'contact', 'relationship')),
  contact_id UUID REFERENCES contacts(id) ON DELETE CASCADE,
  profile JSONB NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'derived',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (scope = 'self' AND contact_id IS NULL)
    OR (scope IN ('contact', 'relationship') AND contact_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_profiles_unique
  ON memory_profiles(
    user_id,
    scope,
    COALESCE(contact_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

-- 增量更新记录：同一分析会话/来源只应用一次，避免重复写入记忆。
CREATE TABLE IF NOT EXISTS memory_update_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES contacts(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  stats JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, source_kind, source_id)
);

CREATE INDEX IF NOT EXISTS idx_memory_update_runs_contact
  ON memory_update_runs(user_id, contact_id, created_at DESC);

-- 已用于记忆提取的消息：增量提取只处理未覆盖的消息，避免重复发送与重复计费。
CREATE TABLE IF NOT EXISTS memory_covered_messages (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  covered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, contact_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_memory_covered_contact
  ON memory_covered_messages(user_id, contact_id);
