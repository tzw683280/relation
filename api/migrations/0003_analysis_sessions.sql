-- 关系分析会话：把阅读进度、上下文记忆、请求记录持久化到云端。
-- 刷新页面、重新登录后仍可继续，避免重复发送已经成功阅读的内容。

CREATE TABLE analysis_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- contact：读取云端聊天记录；file：解析用户上传的聊天文件
  source TEXT NOT NULL,
  contact_id UUID REFERENCES contacts(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  -- 用于识别同一联系人/同一份文件，避免重复创建任务
  fingerprint TEXT NOT NULL,
  contact_name TEXT,
  conversation_title TEXT,
  is_group BOOLEAN NOT NULL DEFAULT false,
  -- 文件来源需要保存标准化后的消息，联系人来源则按会话重新读取
  messages JSONB,
  message_total INTEGER NOT NULL DEFAULT 0,
  message_chars INTEGER NOT NULL DEFAULT 0,
  -- 已成功阅读到的消息序号（不含）
  cursor INTEGER NOT NULL DEFAULT 0,
  memory JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'ready',
  provider TEXT,
  model TEXT,
  requests JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_error JSONB,
  report_id UUID REFERENCES relationship_reports(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, fingerprint)
);

CREATE INDEX idx_analysis_sessions_user ON analysis_sessions(user_id, created_at DESC);
CREATE INDEX idx_analysis_sessions_contact ON analysis_sessions(user_id, contact_id);
