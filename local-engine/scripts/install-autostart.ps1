﻿﻿﻿# Relation 本地引擎 - Windows 登录自启动安装（最小可行方案）
#
# 行为：
#   1. 校验 Node.js 与 Python 运行环境（缺少时尝试创建 .venv）；
#   2. 在“启动”文件夹创建快捷方式，登录 Windows 后自动运行 bridge.mjs；
#   3. 立即启动一次引擎（已有实例会自动退出，不会重复）；
#   4. 不修改、不复制、不上传任何 API Key。
#
# 卸载时使用 uninstall-autostart.ps1；默认保留 Windows 凭据管理器中的 Key。
#
# 生产/内测时可显式指定站点来源与云端 API：
#   powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 `
#     -AllowedOrigin https://relation.example.com -CloudApiUrl https://relation.example.com

param(
  [string]$AllowedOrigin = '',
  [string]$CloudApiUrl = ''
)

$ErrorActionPreference = 'Stop'

$engineDir = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  throw '未找到 Node.js 20+。请先安装 Node.js 后再运行本脚本。'
}

$python = Join-Path $engineDir '.venv\Scripts\python.exe'
if (-not (Test-Path $python)) {
  $systemPython = (Get-Command python -ErrorAction SilentlyContinue).Source
  if (-not $systemPython) {
    throw '未找到 Python 3.11+，且 local-engine\.venv 不存在。正式安装包应随包携带运行时；开发机请先安装 Python。'
  }
  Write-Output '正在创建本地 Python 环境…'
  & $systemPython -m venv (Join-Path $engineDir '.venv')
  & $python -m pip install --disable-pip-version-check -r (Join-Path $engineDir 'requirements.txt')
}

# 生成隐藏启动器，写入安装时解析到的 node 绝对路径，避免登录时 PATH 不一致。
$launcher = Join-Path $engineDir 'start-hidden.vbs'
$template = @'
Set fso = CreateObject("Scripting.FileSystemObject")
engineDir = fso.GetParentFolderName(WScript.ScriptFullName)
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = engineDir
Set env = shell.Environment("PROCESS")
env("RELATION_ALLOWED_ORIGINS") = "__ORIGIN__"
env("RELATION_CLOUD_API_URL") = "__CLOUD__"
shell.Run """__NODE__"" bridge.mjs", 0, False
'@
($template -replace '__NODE__', $node -replace '__ORIGIN__', $AllowedOrigin -replace '__CLOUD__', $CloudApiUrl) | Set-Content -Path $launcher -Encoding ASCII

$startup = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startup 'Relation Local Engine.lnk'
$wscript = Join-Path $env:WINDIR 'System32\wscript.exe'

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $wscript
$shortcut.Arguments = '"' + $launcher + '"'
$shortcut.WorkingDirectory = $engineDir
$shortcut.WindowStyle = 7
$shortcut.Description = 'Relation 本地引擎（Windows 登录后自动启动）'
$shortcut.Save()

Write-Output "已安装登录自启动：$shortcutPath"
Write-Output 'API Key 仍只保存在 Windows 凭据管理器中，安装/卸载不会清空。'
if ($AllowedOrigin) {
  Write-Output "已允许站点来源：$AllowedOrigin"
}
if ($CloudApiUrl) {
  Write-Output "已指定云端 API：$CloudApiUrl"
}

# 立即启动一次；若已有实例在运行，bridge.mjs 会自动退出。
Start-Process -FilePath $wscript -ArgumentList ('"' + $launcher + '"') -WindowStyle Hidden
Write-Output '已尝试启动 Relation 本地引擎（127.0.0.1:47653）。'

