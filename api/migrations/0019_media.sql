-- 聊天媒体（图片 / 静态与动态表情）与视觉识别缓存。
-- 二进制文件按内容寻址保存在本机 media 目录，数据库只保存元数据与消息关联；
-- 不复制聊天正文，删除消息/联系人时由外键与清理任务同步处理。

CREATE TABLE IF NOT EXISTS message_media (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES conversations(id) ON DELETE CASCADE,
  message_id UUID REFERENCES messages(id) ON DELETE CASCADE,
  -- 原始平台消息标识，便于在消息尚未导入时回查
  external_message_id TEXT,
  -- image：普通聊天图片；sticker：静态或动态表情（动态表情不做视觉识别）
  kind TEXT NOT NULL CHECK (kind IN ('image', 'sticker')),
  -- 解码后媒体内容的 SHA-256，同时作为本机文件名，天然去重；
  -- 缺失/加密/失败状态没有可保存的文件，因此允许为空。
  sha256 TEXT CHECK (sha256 IS NULL OR sha256 ~ '^[a-f0-9]{64}$'),
  thumb_sha256 TEXT CHECK (thumb_sha256 IS NULL OR thumb_sha256 ~ '^[a-f0-9]{64}$'),
  file_name TEXT,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  byte_size BIGINT NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  -- ready：可显示；encrypted：源文件加密且本机未能解码；missing：源文件未下载；failed：解码失败
  status TEXT NOT NULL DEFAULT 'ready'
    CHECK (status IN ('ready', 'encrypted', 'missing', 'failed')),
  source TEXT NOT NULL DEFAULT 'wechat' CHECK (source IN ('wechat', 'qq', 'file')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_message_media_unique
  ON message_media(user_id, message_id, sha256) WHERE sha256 IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_message_media_contact
  ON message_media(user_id, contact_id, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_message_media_sha
  ON message_media(user_id, sha256);

-- 视觉模型对图片的简短描述缓存：同一用户 + 同一图片只识别一次。
-- summary 为加密正文；provider/model 仅用于诊断与缓存失效判断。
CREATE TABLE IF NOT EXISTS media_vision_cache (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  summary TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, sha256)
);

CREATE INDEX IF NOT EXISTS idx_media_vision_cache_user
  ON media_vision_cache(user_id, updated_at DESC);
