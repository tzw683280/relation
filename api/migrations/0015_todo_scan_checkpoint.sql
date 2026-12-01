-- 待办扫描的长任务控制（0015）。
-- 只扩展已有表，不新增数据库、不修改任何历史候选或待办数据。

-- 精确恢复位置：{ targetIndex, chunkIndex, processed }。
-- 由服务端保存，刷新页面或换设备后仍可从最后一个成功批次继续。
ALTER TABLE todo_scan_batches
  ADD COLUMN IF NOT EXISTS checkpoint JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 允许暂停/停止状态；旧的 running/completed/failed/cancelled 继续有效。
ALTER TABLE todo_scan_batches
  DROP CONSTRAINT IF EXISTS todo_scan_batches_status_check;
ALTER TABLE todo_scan_batches
  ADD CONSTRAINT todo_scan_batches_status_check
  CHECK (status IN ('running', 'paused', 'stopped', 'completed', 'failed', 'cancelled'));
