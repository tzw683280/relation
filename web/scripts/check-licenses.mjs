#!/usr/bin/env node
/**
 * 许可证白名单检查。
 * 规则：读取已安装依赖的 package.json，按 SPDX 表达式拆解 AND / OR，
 * 所有原子许可证都必须在白名单内。缺失元数据时仅接受已核对的版本和许可证文件哈希。
 * 用法：npm run license:check
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NODE_MODULES = join(ROOT, 'node_modules')

const ALLOWED = new Set([
  'MIT',
  'ISC',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  '0BSD',
  'Unlicense',
  'CC0-1.0',
  'CC-BY-3.0',
  'CC-BY-4.0',
  'Python-2.0',
  'BlueOak-1.0.0',
  'MPL-2.0',
  'Apache-2.0 WITH LLVM-exception',
  'Zlib',
])

/** @param {string} expression */
function isAllowed(expression) {
  const atoms = expression
    .replace(/[()]/g, ' ')
    .split(/\s+(?:AND|OR)\s+/i)
    .map((part) => part.trim())
    .filter(Boolean)
  if (atoms.length === 0) return false
  return atoms.every((atom) => ALLOWED.has(atom))
}

const failures = []
const checked = []
const REVIEWED_LICENSE_FILES = new Map([
  ['webgl-constants@1.1.1', '0969fa65680b694452c2c65981df14af5c192da24f2b1f87bdd51d8ed24efcfa'],
])

/** @param {string} dir */
function scan(dir) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.startsWith('.')) continue
    const full = join(dir, entry)
    if (!statSync(full).isDirectory()) continue

    if (entry.startsWith('@')) {
      scan(full)
      continue
    }

    const manifestPath = join(full, 'package.json')
    let manifest
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch {
      continue
    }

    const label = `${manifest.name}@${manifest.version}`
    let license = manifest.license ?? manifest.licenses?.[0]?.type ?? ''
    if (!license && REVIEWED_LICENSE_FILES.has(label)) {
      try {
        const hash = createHash('sha256')
          .update(readFileSync(join(full, 'LICENSE')))
          .digest('hex')
        if (hash === REVIEWED_LICENSE_FILES.get(label)) license = 'MIT'
      } catch {
        // Missing or changed license files still fail the check.
      }
    }
    if (!license) {
      failures.push(`${label}: 缺少 license 字段`)
    } else if (!isAllowed(String(license))) {
      failures.push(`${label}: ${license}`)
    } else {
      checked.push(label)
    }

    const nested = join(full, 'node_modules')
    if (readdirSync(dir).includes('node_modules')) scan(nested)
  }
}

scan(NODE_MODULES)

console.log(`[license:check] 已检查 ${checked.length} 个包`)
if (failures.length > 0) {
  console.error('[license:check] 以下依赖许可证不在白名单内：')
  for (const item of failures) console.error(`  - ${item}`)
  process.exit(1)
}
console.log('[license:check] 通过：全部依赖许可证在白名单内')
