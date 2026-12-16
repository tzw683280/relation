-- 本次重点分析：保存在分析会话上，增量分析继续沿用，修改重点只影响新的任务。
ALTER TABLE analysis_sessions
  ADD COLUMN IF NOT EXISTS focus jsonb;
