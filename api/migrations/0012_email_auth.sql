-- 邮箱验证码认证（0012）。
-- 只新增结构，不修改、不删除任何已有用户与历史数据。

-- 已有账号的邮箱验证状态；历史账号保持 NULL，不因升级被锁定。
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;

-- 邮箱验证码：只保存哈希，不保存明文验证码。
CREATE TABLE IF NOT EXISTS email_verification_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  requested_ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT email_verification_codes_purpose_check
    CHECK (purpose IN ('register', 'reset'))
);

CREATE INDEX IF NOT EXISTS idx_email_verification_codes_lookup
  ON email_verification_codes(email, purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_verification_codes_ip
  ON email_verification_codes(requested_ip, created_at DESC);

-- 验证通过后的一次性票据：注册/重置密码必须凭票据完成，不能绕过验证码。
CREATE TABLE IF NOT EXISTS email_verification_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  purpose TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT email_verification_tickets_purpose_check
    CHECK (purpose IN ('register', 'reset'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_email_verification_tickets_token
  ON email_verification_tickets(token_hash);
CREATE INDEX IF NOT EXISTS idx_email_verification_tickets_email
  ON email_verification_tickets(email, purpose, created_at DESC);
