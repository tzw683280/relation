-- 设备配对（0014）。
-- 只新增结构，不修改、不删除任何已有业务数据。
-- 云端只保存一次性配对码哈希与设备标识，不保存任何可用于访问本机的长期密钥。

CREATE TABLE IF NOT EXISTS device_pairing_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  requested_ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_device_pairing_codes_hash
  ON device_pairing_codes(code_hash);
CREATE INDEX IF NOT EXISTS idx_device_pairing_codes_user
  ON device_pairing_codes(user_id, created_at DESC);

-- 已配对设备。engine_id 由本机助手生成，仅用于识别设备，不是访问凭据。
-- 一个 engine_id 同时只能绑定一个账号，避免同一台电脑上的助手被多个账号共用。
CREATE TABLE IF NOT EXISTS devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  engine_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT 'Windows 本地助手',
  platform TEXT NOT NULL DEFAULT 'windows',
  paired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT devices_engine_id_unique UNIQUE (engine_id)
);

CREATE INDEX IF NOT EXISTS idx_devices_user
  ON devices(user_id, paired_at DESC);
