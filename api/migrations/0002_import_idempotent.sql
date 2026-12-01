-- 导入幂等：外部消息 ID 唯一，重复导入不产生重复记录
ALTER TABLE messages ADD COLUMN external_id TEXT;
CREATE UNIQUE INDEX idx_messages_external
  ON messages(user_id, conversation_id, external_id)
  WHERE external_id IS NOT NULL;

CREATE UNIQUE INDEX idx_conversations_external
  ON conversations(user_id, external_id)
  WHERE external_id IS NOT NULL;
