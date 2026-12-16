-- 文件清理重试任务（0017）。
-- 只记录待清理目标的文件名与重试次数，不记录聊天正文、账号或绝对路径。
-- 任务在 API 启动时执行一次；失败保留并累计 attempts，达到上限后不再处理。

CREATE TABLE IF NOT EXISTS cleanup_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cleanup_tasks_pending
  ON cleanup_tasks(attempts, created_at);
