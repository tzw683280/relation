import path from 'node:path'

/** 仅通过二进制管道传输数据。命令行不包含密钥、正文或文件内容。 */
export function dpapiCommand(operation: 'Protect' | 'Unprotect') {
  if (process.platform !== 'win32' || !process.env.SystemRoot) {
    throw new Error('本机数据保护需要 Windows DPAPI')
  }
  const program = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $buffer = New-Object System.IO.MemoryStream
    [Console]::OpenStandardInput().CopyTo($buffer)
    $result = [Security.Cryptography.ProtectedData]::${operation}($buffer.ToArray(), $null, 'CurrentUser')
    [Console]::OpenStandardOutput().Write($result, 0, $result.Length)
  `
  const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]
  return { program, args }
}
