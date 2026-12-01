import nodemailer, { type Transporter } from 'nodemailer'

import { config } from '../config.js'
import { AppError, errorCodes } from './errors.js'
import { logger } from './logger.js'

/**
 * 验证码邮件发送。
 *
 * 只使用用户自行配置的 SMTP（QQ 邮箱、Gmail、Outlook、163、126 等均可），
 * 未配置时明确返回「邮件服务未配置」，绝不返回假验证码冒充发送成功。
 */

let cachedTransporter: Transporter | null = null

export function mailConfigured(): boolean {
  return Boolean(config.mail.host && config.mail.from)
}

function transport(): Transporter {
  if (!config.mail.host || !config.mail.from) {
    throw new AppError(
      errorCodes.mailUnavailable,
      '邮件服务未配置：请在 api/.env 中设置 SMTP_HOST、SMTP_USER、SMTP_PASS 与 MAIL_FROM 后重启后端。',
      503,
    )
  }
  if ((config.mail.user && !config.mail.pass) || (!config.mail.user && config.mail.pass)) {
    throw new AppError(
      errorCodes.mailUnavailable,
      '邮件服务配置不完整：SMTP_USER 与 SMTP_PASS 必须同时填写。',
      503,
    )
  }
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      host: config.mail.host,
      port: config.mail.port,
      secure: config.mail.secure,
      auth: config.mail.user
        ? { user: config.mail.user, pass: config.mail.pass ?? '' }
        : undefined,
      connectionTimeout: config.mail.timeoutMs,
      greetingTimeout: config.mail.timeoutMs,
      socketTimeout: config.mail.timeoutMs,
      tls: { minVersion: 'TLSv1.2' },
    })
  }
  return cachedTransporter
}

function friendlySendError(error: unknown): string {
  const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : ''
  if (code === 'EAUTH') return '邮件服务认证失败，请检查 SMTP 账号与授权码'
  if (code === 'ECONNECTION' || code === 'ETIMEDOUT' || code === 'ESOCKET') {
    return '无法连接邮件服务器，请检查 SMTP_HOST、端口与网络'
  }
  if (code === 'EENVELOPE') return '收件地址被邮件服务器拒绝'
  if (code === 'EDNS') return '无法解析邮件服务器域名'
  const message = error instanceof Error ? error.message.trim() : ''
  return message ? message.slice(0, 200) : '邮件服务器返回未知错误'
}

export interface VerificationMailInput {
  to: string
  code: string
  purpose: 'register' | 'reset'
}

export async function sendVerificationCodeMail(input: VerificationMailInput): Promise<void> {
  const transporter = transport()
  const appName = config.mail.fromName || 'Relation'
  const purposeText = input.purpose === 'register' ? '注册账号' : '重置登录密码'
  const subject = `${appName} 邮箱验证码`
  const text = [
    `你正在${purposeText}，验证码为：${input.code}`,
    '',
    '验证码 10 分钟内有效，且只能使用一次。',
    '如果这不是你本人的操作，请忽略本邮件，不要向任何人透露验证码。',
    '',
    `— ${appName}`,
  ].join('\n')

  try {
    await transporter.sendMail({
      from: {
        name: appName,
        address: config.mail.from as string,
      },
      to: input.to,
      subject,
      text,
    })
    logger.info('mail_verification_sent', { purpose: input.purpose })
  } catch (error) {
    logger.warn('mail_verification_failed', {
      purpose: input.purpose,
      reason: friendlySendError(error),
    })
    throw new AppError(
      errorCodes.mailDeliveryFailed,
      `验证码邮件发送失败：${friendlySendError(error)}`,
      502,
    )
  }
}

/** 仅测试使用：重置缓存的连接，避免配置变更后仍使用旧连接。 */
export function resetMailTransportForTests(): void {
  cachedTransporter = null
}
