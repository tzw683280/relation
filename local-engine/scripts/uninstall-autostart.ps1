﻿﻿﻿# Relation 本地引擎 - 自启动卸载
#
# 默认只移除自启动与运行中的进程，保留 Windows 凭据管理器中的 API Key。
# 只有显式传入 -RemoveCredentials 才会删除 Relation/provider/* 凭据。

param(
  [switch]$RemoveCredentials
)

$ErrorActionPreference = 'Stop'

$engineDir = Split-Path -Parent $PSScriptRoot
$startup = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startup 'Relation Local Engine.lnk'

if (Test-Path $shortcutPath) {
  Remove-Item $shortcutPath -Force
  Write-Output "已移除登录自启动：$shortcutPath"
} else {
  Write-Output '未发现登录自启动快捷方式。'
}

# 只停止确实属于 Relation 的进程：通过 /health 返回的 pid 判断。
try {
  $health = Invoke-RestMethod -Uri 'http://127.0.0.1:47653/health' -TimeoutSec 3
  if ($health.data.engine -eq 'relation-wechat-engine' -and $health.data.pid) {
    Stop-Process -Id $health.data.pid -Force -ErrorAction SilentlyContinue
    Write-Output "已停止本地引擎进程（PID $($health.data.pid)）。"
  }
} catch {
  Write-Output '本地引擎当前未运行。'
}

if ($RemoveCredentials) {
  foreach ($provider in @('deepseek', 'zhipu', 'kimi', 'bailian')) {
    $target = "Relation/provider/$provider"
    $output = cmdkey /delete:$target 2>&1
    if ($LASTEXITCODE -eq 0) {
      Write-Output "已删除凭据：$target"
    } else {
      Write-Output "凭据不存在或删除失败：$target"
    }
  }
  foreach ($target in @('Relation/assistant/pairing', 'Relation/assistant/id')) {
    $output = cmdkey /delete:$target 2>&1
    if ($LASTEXITCODE -eq 0) {
      Write-Output "已删除凭据：$target"
    } else {
      Write-Output "凭据不存在或删除失败：$target"
    }
  }
  Write-Output '已按 -RemoveCredentials 要求删除 Relation 本地 API Key 与设备绑定。'
} else {
  Write-Output '已保留 Windows 凭据管理器中的 API Key（如需删除请加 -RemoveCredentials）。'
}

