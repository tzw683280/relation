import { resetRelationDatabaseForTests } from '@/lib/db'
import { clearSession } from '@/lib/vault/keys'
import { ensureVault } from '@/lib/vault/vault'

/** 每个用例从空库开始，自动生成设备密钥（无需密码）。 */
export async function freshVault(): Promise<void> {
  clearSession('test-reset')
  await resetRelationDatabaseForTests()
  await ensureVault()
}
