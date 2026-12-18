# Relation signed installer lifecycle acceptance test.
# Run only in a disposable Windows 11 25H2+ x64 VM with a desktop session.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$InitialInstaller,

    [Parameter(Mandatory = $true)]
    [string]$UpgradeInstaller,

    [switch]$ConfirmDisposableVm,

    # Allows unsigned local test builds only. Never use this switch for release acceptance.
    [switch]$AllowUnsignedForLocalTest,
    [switch]$AllowPublishedUnsignedV013,

    # Use this on a VM snapshot intended to verify the missing-WebView2 bootstrap path.
    [switch]$RequireMissingWebView2
)

$ErrorActionPreference = 'Stop'
if (-not $ConfirmDisposableVm) {
    throw '拒绝执行：该脚本会安装、升级并卸载 Relation。仅在可回滚的临时 Windows VM 中运行，并传入 -ConfirmDisposableVm。'
}

$os = Get-CimInstance Win32_OperatingSystem
if ($os.ProductType -ne 1 -or [int]$os.BuildNumber -lt 26200 -or -not [Environment]::Is64BitOperatingSystem) {
    throw "验收目标必须是 Windows 11 25H2+ x64 工作站；当前 OS=$($os.Caption)，Build=$($os.BuildNumber)，ProductType=$($os.ProductType)。"
}

$initialPath = (Resolve-Path -LiteralPath $InitialInstaller).Path
$upgradePath = (Resolve-Path -LiteralPath $UpgradeInstaller).Path
if ($initialPath -eq $upgradePath) { throw '初始安装包与升级安装包必须是两个不同版本。' }

function Get-WebView2RuntimeVersion {
    $keys = @(
        'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
        'HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    )
    foreach ($key in $keys) {
        $pv = (Get-ItemProperty -LiteralPath $key -Name pv -ErrorAction SilentlyContinue).pv
        if ($pv -and $pv -ne '0.0.0.0') { return [string]$pv }
    }
    return $null
}

function Assert-InstallerIntegrity {
    param([string]$Path, [switch]$InitialPackage)
    $hashFile = "$Path.sha256"
    if (-not (Test-Path -LiteralPath $hashFile)) { throw "缺少 SHA-256 sidecar：$hashFile" }
    $expected = ((Get-Content -LiteralPath $hashFile -Raw).Trim() -split '\s+')[0].ToLowerInvariant()
    $actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($expected -notmatch '^[0-9a-f]{64}$' -or $expected -ne $actual) {
        throw "安装包 SHA-256 与 sidecar 不匹配：$Path"
    }
    $signature = Get-AuthenticodeSignature -FilePath $Path
    if ($InitialPackage -and $AllowPublishedUnsignedV013 -and $signature.Status -eq 'NotSigned' -and
        $actual -eq '540ab3eee95fc527a1239f19e7317f9f4040af25122e20de3cfbe50baf0507ba') {
        return 'PUBLISHED-UNSIGNED-V013'
    }
    if (-not $AllowUnsignedForLocalTest -and $signature.Status -ne 'Valid') {
        throw "安装包签名不是 Valid：$Path，状态=$($signature.Status)"
    }
    if ($signature.Status -eq 'Valid') {
        if (-not $signature.TimeStamperCertificate) { throw "已签名的安装包缺少可信时间戳：$Path" }
        return $signature.SignerCertificate.Thumbprint.Replace(' ', '').ToUpperInvariant()
    }
    return 'UNSIGNED-LOCAL-TEST'
}

$initialSigner = Assert-InstallerIntegrity -Path $initialPath -InitialPackage
$upgradeSigner = Assert-InstallerIntegrity -Path $upgradePath
if ($initialSigner -ne 'PUBLISHED-UNSIGNED-V013' -and $initialSigner -ne $upgradeSigner) {
    throw '两个已签名安装包的签名者不一致。'
}
$initialVersion = [version](Get-Item -LiteralPath $initialPath).VersionInfo.ProductVersion.Trim()
$upgradeVersion = [version](Get-Item -LiteralPath $upgradePath).VersionInfo.ProductVersion.Trim()
if ($upgradeVersion -le $initialVersion) { throw '升级包产品版本必须高于初始安装包。' }
if ((Get-FileHash -LiteralPath $initialPath -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $upgradePath -Algorithm SHA256).Hash) {
    throw '两个安装包内容相同，无法验证升级路径。'
}

$installDir = Join-Path $env:LOCALAPPDATA 'Programs\Relation'
$userDataDir = Join-Path $env:LOCALAPPDATA 'Relation'
if (Test-Path -LiteralPath $installDir) { throw "安装目录已存在，拒绝覆盖：$installDir" }
if (Test-Path -LiteralPath $userDataDir) { throw "用户数据目录已存在，拒绝触碰已有数据：$userDataDir" }

$webView2Before = Get-WebView2RuntimeVersion
if ($RequireMissingWebView2 -and $webView2Before) {
    throw "此验收要求 WebView2 缺失，但检测到版本 $webView2Before。请恢复干净 VM 快照后重试。"
}
if ($webView2Before) {
    Write-Warning "本次 VM 已有 WebView2 Runtime ($webView2Before)，只能验收安装/升级/卸载，不能证明缺失时的引导安装分支。"
}
else {
    Write-Host '检测到 WebView2 Runtime 缺失。初次安装时请在向导中确认从微软下载安装，并保持联网。'
}

Write-Host '步骤 1/4：启动初始安装器。请按向导完成安装；如 WebView2 缺失，确认安装微软官方 Runtime。'
$initialArgs = '/DIR="' + $installDir + '" /SP-'
$initialProcess = Start-Process -FilePath $initialPath -ArgumentList $initialArgs -Wait -PassThru
if ($initialProcess.ExitCode -ne 0) { throw "初始安装器退出码为 $($initialProcess.ExitCode)。" }
$launcherPath = Join-Path $installDir 'Relation.Launcher.exe'
if (-not (Test-Path -LiteralPath $launcherPath)) { throw '初始安装完成后未找到 Launcher。' }
$manifestPath = Join-Path $installDir 'SHA256SUMS.txt'
if (-not (Test-Path -LiteralPath $manifestPath)) { throw '初始安装后未找到 SHA256SUMS.txt。' }
$initialManifestHash = (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash
if (-not $webView2Before -and -not (Get-WebView2RuntimeVersion)) {
    throw 'WebView2 缺失分支未完成：安装结束后仍检测不到 Runtime。'
}

# Sentinel is outside the application directory and does not modify the database itself.
$sentinelDir = Join-Path $userDataDir 'installer-acceptance'
$sentinelPath = Join-Path $sentinelDir 'preserve-me.txt'
New-Item -ItemType Directory -Path $sentinelDir -Force | Out-Null
$sentinelValue = [Guid]::NewGuid().ToString('N')
Set-Content -LiteralPath $sentinelPath -Value $sentinelValue -Encoding ASCII
Write-Host '步骤 2/4：升级到第二个不同版本。'
$upgradeArgs = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR="' + $installDir + '"'
$upgradeProcess = Start-Process -FilePath $upgradePath -ArgumentList $upgradeArgs -Wait -PassThru
if ($upgradeProcess.ExitCode -ne 0) { throw "升级安装器退出码为 $($upgradeProcess.ExitCode)。" }
if (-not (Test-Path -LiteralPath $launcherPath)) { throw '升级后 Launcher 文件不存在。' }
if ([version](Get-Item -LiteralPath $launcherPath).VersionInfo.ProductVersion.Trim() -ne $upgradeVersion) {
    throw '升级后 Launcher 的产品版本与安装包不一致。'
}
if (-not $AllowUnsignedForLocalTest) {
    $launcherSignature = Get-AuthenticodeSignature -LiteralPath $launcherPath
    if ($launcherSignature.Status -ne 'Valid' -or -not $launcherSignature.TimeStamperCertificate -or
        $launcherSignature.SignerCertificate.Thumbprint -ne $upgradeSigner) {
        throw 'Launcher 的签名、时间戳或签名者校验失败。'
    }
}
$upgradeManifestHash = (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash
if ($upgradeManifestHash -eq $initialManifestHash) { throw '升级后安装清单未变化；请提供确实更新过应用文件的两个版本。' }
if ((Get-Content -LiteralPath $sentinelPath -Raw).Trim() -ne $sentinelValue) { throw '升级覆盖或修改了用户数据目录中的验收哨兵文件。' }

$uninstaller = Get-ChildItem -LiteralPath $installDir -Filter 'unins*.exe' -File | Select-Object -First 1
if (-not $uninstaller) { throw '未找到 Inno Setup 卸载器。' }
$uninstallerSignature = Get-AuthenticodeSignature -FilePath $uninstaller.FullName
if (-not $AllowUnsignedForLocalTest -and ($uninstallerSignature.Status -ne 'Valid' -or -not $uninstallerSignature.TimeStamperCertificate)) {
    throw "卸载器签名不是 Valid：状态=$($uninstallerSignature.Status)"
}
if ($uninstallerSignature.Status -eq 'Valid' -and $uninstallerSignature.SignerCertificate.Thumbprint.Replace(' ', '').ToUpperInvariant() -ne $upgradeSigner) {
    throw '卸载器签名者与安装包签名者不一致。'
}

Write-Host '步骤 3/4：静默卸载升级版。'
$uninstallProcess = Start-Process -FilePath $uninstaller.FullName -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -Wait -PassThru
if ($uninstallProcess.ExitCode -ne 0) { throw "卸载器退出码为 $($uninstallProcess.ExitCode)。" }
if (-not (Test-Path -LiteralPath $sentinelPath)) { throw '卸载移除了用户数据目录中的验收哨兵文件。' }
if ((Get-Content -LiteralPath $sentinelPath -Raw).Trim() -ne $sentinelValue) { throw '卸载后用户数据哨兵文件内容发生变化。' }
if (Test-Path -LiteralPath $launcherPath) { throw '卸载后 Launcher 仍在安装目录中。' }

Write-Host '步骤 4/4：检查结果。'
Write-Host 'PASS：首次安装、不同版本覆盖升级、卸载与用户数据目录保留均通过。'
if (-not $webView2Before) {
    Write-Host "PASS：初始 WebView2 缺失；安装后 Runtime=$((Get-WebView2RuntimeVersion))。"
}
else {
    Write-Host 'NOT TESTED：WebView2 缺失引导分支（VM 开始前已安装 Runtime）。'
}
Write-Host "注意：此脚本不读写真实 Relation 数据库或凭据；哨兵只验证用户数据目录未被卸载器删除。验收结束后可销毁 VM 快照。"
