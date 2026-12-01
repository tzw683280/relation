-- 待办事项（0011）。
-- 只新增结构，不修改、不清空任何已有数据。
-- 所有表均带 user_id，读写必须按 user_id 过滤，保证用户之间严格隔离。

-- 扫描批次：记录用户主动发起的每一次聊天记录扫描。
CREATE TABLE IF NOT EXISTS todo_scan_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'running',
  provider TEXT,
  model TEXT,
  -- 本次扫描对象快照：[{ conversationId, contactId, name, kind, messageCount }]
  targets JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- 本次扫描时间范围：{ mode: 'all' } 或 { mode: 'custom', start, end }
  "range" JSONB NOT NULL DEFAULT '{}'::jsonb,
  message_count INTEGER NOT NULL DEFAULT 0,
  candidate_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT todo_scan_batches_status_check
    CHECK (status IN ('running', 'completed', 'failed', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS idx_todo_scan_batches_user
  ON todo_scan_batches(user_id, created_at DESC);

-- 正式待办：用户确认后的任务，长期保存。
CREATE TABLE IF NOT EXISTS todos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  category TEXT NOT NULL DEFAULT 'other',
  due_at TIMESTAMPTZ,
  note TEXT,
  -- 来源快照；manual 表示用户手动新建。
  source_kind TEXT NOT NULL DEFAULT 'manual',
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  source_name TEXT,
  proposer TEXT,
  -- 原始聊天证据；只保存真实消息 ID，展示前会再次校验归属。
  evidence_message_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
  attribution TEXT NOT NULL DEFAULT 'manual',
  attribution_reason TEXT,
  confidence TEXT,
  origin TEXT NOT NULL DEFAULT 'manual',
  scan_id UUID REFERENCES todo_scan_batches(id) ON DELETE SET NULL,
  dedupe_key TEXT NOT NULL,
  completed_at TIMESTAMPTZ,
  shelved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT todos_status_check CHECK (status IN ('pending', 'completed', 'shelved')),
  CONSTRAINT todos_category_check
    CHECK (category IN ('study', 'work', 'client', 'meeting', 'material', 'reply', 'life', 'other')),
  CONSTRAINT todos_source_kind_check CHECK (source_kind IN ('manual', 'group', 'direct')),
  CONSTRAINT todos_attribution_check CHECK (attribution IN ('user', 'uncertain', 'manual')),
  CONSTRAINT todos_confidence_check
    CHECK (confidence IS NULL OR confidence IN ('high', 'medium', 'low')),
  CONSTRAINT todos_origin_check CHECK (origin IN ('manual', 'scan')),
  UNIQUE (user_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_todos_user_status ON todos(user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_todos_user_due ON todos(user_id, due_at);

-- 扫描候选：AI 识别结果，必须由用户确认后才转化为正式待办。
CREATE TABLE IF NOT EXISTS todo_scan_candidates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scan_id UUID NOT NULL REFERENCES todo_scan_batches(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'other',
  due_at TIMESTAMPTZ,
  -- 模型给出的原始截止描述（如「周五之前」），无法可靠换算时保留在界面展示。
  due_hint TEXT,
  source_kind TEXT NOT NULL DEFAULT 'group',
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  source_name TEXT,
  proposer TEXT,
  task_kind TEXT NOT NULL DEFAULT 'explicit',
  attribution TEXT NOT NULL DEFAULT 'user',
  attribution_reason TEXT,
  confidence TEXT,
  evidence_message_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
  dedupe_key TEXT NOT NULL,
  todo_id UUID REFERENCES todos(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT todo_scan_candidates_status_check
    CHECK (status IN ('pending', 'added', 'ignored')),
  CONSTRAINT todo_scan_candidates_category_check
    CHECK (category IN ('study', 'work', 'client', 'meeting', 'material', 'reply', 'life', 'other')),
  CONSTRAINT todo_scan_candidates_task_kind_check
    CHECK (task_kind IN ('explicit', 'promise', 'reply', 'followup', 'inferred')),
  CONSTRAINT todo_scan_candidates_attribution_check
    CHECK (attribution IN ('user', 'uncertain')),
  CONSTRAINT todo_scan_candidates_confidence_check
    CHECK (confidence IS NULL OR confidence IN ('high', 'medium', 'low')),
  CONSTRAINT todo_scan_candidates_source_kind_check
    CHECK (source_kind IN ('group', 'direct')),
  -- 同一来源、同一任务内容与同一批证据只保留一条候选；重复扫描直接复用。
  UNIQUE (user_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_todo_scan_candidates_user
  ON todo_scan_candidates(user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_todo_scan_candidates_scan
  ON todo_scan_candidates(scan_id);
