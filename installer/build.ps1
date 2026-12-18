# 构建 Relation Windows x64 安装包。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File installer\build.ps1
#   powershell -ExecutionPolicy Bypass -File installer\build.ps1 -SkipPublish
#
# 前置：
#   * .dotnet\dotnet.exe（或 PATH 中的 dotnet）可发布 net10.0-windows；
#   * runtime\node、runtime\python、local-engine 已准备好；
#   * .tools\InnoSetup\ISCC.exe 存在。
# 签名发行（可选）：设置 RELATION_SIGN_CERT_SHA1 为 CurrentUser\My 中的公开代码签名证书指纹；
# 并设置 RELATION_REQUIRE_SIGNATURE=1，构建会拒绝未签名安装包。私钥/密码不进入仓库或脚本参数。

[CmdletBinding()]
param(
    [switch]$SkipPublish,
    [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$releaseVersion = & (Join-Path $PSScriptRoot 'Test-ReleaseVersion.ps1')
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $root 'dist' }
if (-not [System.IO.Path]::IsPathRooted($OutputDirectory)) {
    $OutputDirectory = Join-Path $root $OutputDirectory
}
$OutputDirectory = [System.IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null

function Invoke-Robocopy {
    param([string]$Source, [string]$Destination, [string[]]$ExcludeDirs, [string[]]$ExcludeFiles)

    $arguments = @($Source, $Destination, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
    if ($ExcludeDirs) { $arguments += '/XD'; $arguments += $ExcludeDirs }
    if ($ExcludeFiles) { $arguments += '/XF'; $arguments += $ExcludeFiles }

    robocopy @arguments | Out-Null
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy 失败：$Source -> $Destination（exit=$LASTEXITCODE）"
    }
}

function Remove-Staging {
    param([string]$Path)

    if (-not (Test-Path $Path)) { return }

    for ($attempt = 1; $attempt -le 5; $attempt++) {
        try {
            Get-ChildItem -Path $Path -Recurse -Force -File -ErrorAction SilentlyContinue |
                ForEach-Object {
                    if ($_.Attributes -band [System.IO.FileAttributes]::ReadOnly) {
                        $_.Attributes = $_.Attributes -bxor [System.IO.FileAttributes]::ReadOnly
                    }
                }
            Remove-Item -Path $Path -Recurse -Force -ErrorAction Stop
            return
        }
        catch {
            if ($attempt -eq 5) { throw }
            Start-Sleep -Seconds 2
        }
    }
}

function Assert-File {
    param([string]$Path, [string]$Description)
    if (-not (Test-Path $Path)) { throw "缺少$Description：$Path" }
}

$dotnet = Join-Path $root '.dotnet\dotnet.exe'
if (-not (Test-Path $dotnet)) { $dotnet = 'dotnet' }

$iscc = Join-Path $root '.tools\InnoSetup\ISCC.exe'
Assert-File -Path $iscc -Description 'Inno Setup 编译器（.tools\InnoSetup\ISCC.exe）'

$signingThumbprint = $env:RELATION_SIGN_CERT_SHA1
if ($null -eq $signingThumbprint) { $signingThumbprint = '' }
$signingThumbprint = $signingThumbprint.Replace(' ', '').Trim().ToUpperInvariant()
$requireSignature = $env:RELATION_REQUIRE_SIGNATURE -eq '1'
if ($requireSignature -and -not $signingThumbprint) {
    throw 'RELATION_REQUIRE_SIGNATURE=1，但未设置 RELATION_SIGN_CERT_SHA1；拒绝生成未签名发行包。'
}
if ($signingThumbprint) {
    if ($signingThumbprint -notmatch '^[0-9A-F]{40}$') {
        throw 'RELATION_SIGN_CERT_SHA1 必须是 40 位十六进制 SHA-1 证书指纹。'
    }
    $signingCertificate = Get-ChildItem -Path 'Cert:\CurrentUser\My' -ErrorAction SilentlyContinue |
        Where-Object { $_.Thumbprint -eq $signingThumbprint -and $_.HasPrivateKey } |
        Select-Object -First 1
    if (-not $signingCertificate) {
        throw '当前用户证书存储区 Cert:\CurrentUser\My 中找不到对应且可用私钥的代码签名证书。'
    }
    if (-not (Get-Command signtool.exe -ErrorAction SilentlyContinue)) {
        throw '已配置签名证书，但 PATH 中找不到 signtool.exe。请安装 Windows SDK 或使用已配置的签名环境。'
    }
}

$publishDir = Join-Path $root 'launcher\publish'
$staging = Join-Path $root 'dist\staging'
$webBuild = Join-Path $root 'dist\installer-web'

if (-not $SkipPublish) {
    Write-Host '发布 Launcher（net10.0-windows，self-contained，单文件）…'
    & $dotnet publish (Join-Path $root 'launcher\Relation.Launcher.csproj') `
        -c Release -r win-x64 --self-contained true `
        -p:PublishSingleFile=true `
        -p:IncludeNativeLibrariesForSelfExtract=true `
        -p:DebugType=None `
        -o $publishDir
    if ($LASTEXITCODE -ne 0) { throw "dotnet publish 失败（exit=$LASTEXITCODE）" }
}

Assert-File -Path (Join-Path $publishDir 'Relation.Launcher.exe') -Description 'Launcher 发布文件'
$launcherVersion = (Get-Item (Join-Path $publishDir 'Relation.Launcher.exe')).VersionInfo.ProductVersion
if ($launcherVersion -ne $releaseVersion) {
    throw "Launcher 产品版本为 $launcherVersion，要求 $releaseVersion"
}
Assert-File -Path (Join-Path $root 'launcher\launcher.json') -Description 'Launcher 默认配置'
Assert-File -Path (Join-Path $root 'runtime\node\node.exe') -Description 'Node 运行时'
Assert-File -Path (Join-Path $root 'runtime\python\python.exe') -Description 'Python 运行时'
Assert-File -Path (Join-Path $root 'local-engine\bridge.mjs') -Description 'Bridge 脚本'

# API 与前端必须在打包前构建为生产产物；不使用 Vite 开发服务器作为正式运行方式。
Write-Host '构建 API（TypeScript → dist）…'
Push-Location (Join-Path $root 'api')
try {
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "API 构建失败（exit=$LASTEXITCODE）" }
}
finally { Pop-Location }

Write-Host '构建 Web（Vite 生产产物）…'
Push-Location (Join-Path $root 'web')
try {
    & npm run build -- --outDir $webBuild --emptyOutDir
    if ($LASTEXITCODE -ne 0) { throw "Web 构建失败（exit=$LASTEXITCODE）" }
}
finally { Pop-Location }

Assert-File -Path (Join-Path $root 'api\dist\index.js') -Description 'API 构建产物'
Assert-File -Path (Join-Path $webBuild 'index.html') -Description 'Web 生产产物'

Write-Host '整理安装暂存目录…'
if (Test-Path $staging) { Remove-Staging -Path $staging }
New-Item -ItemType Directory -Path $staging -Force | Out-Null

# 1. Launcher：默认配置不含任何云端地址。
Copy-Item (Join-Path $publishDir 'Relation.Launcher.exe') (Join-Path $staging 'Relation.Launcher.exe')
if ($signingThumbprint) {
    $stagedLauncher = Join-Path $staging 'Relation.Launcher.exe'
    & signtool.exe sign /sha1 $signingThumbprint /s My /fd SHA256 /tr https://timestamp.digicert.com /td SHA256 $stagedLauncher
    if ($LASTEXITCODE -ne 0) { throw 'Launcher 签名失败' }
    $signature = Get-AuthenticodeSignature -LiteralPath $stagedLauncher
    if ($signature.Status -ne 'Valid' -or -not $signature.TimeStamperCertificate -or $signature.SignerCertificate.Thumbprint -ne $signingThumbprint) {
        throw 'Launcher 签名、时间戳或发布者校验失败'
    }
}
Copy-Item (Join-Path $root 'launcher\launcher.json') (Join-Path $staging 'launcher.json')

# 2. 本机 API（Hono + PGlite）与生产前端。
Invoke-Robocopy -Source (Join-Path $root 'api\dist') -Destination (Join-Path $staging 'api\dist')
Invoke-Robocopy -Source (Join-Path $root 'api\migrations') -Destination (Join-Path $staging 'api\migrations')
Copy-Item (Join-Path $root 'api\package.json') (Join-Path $staging 'api\package.json')
Invoke-Robocopy -Source (Join-Path $root 'api\node_modules') -Destination (Join-Path $staging 'api\node_modules') `
    -ExcludeDirs @('.cache', '.bin') `
    -ExcludeFiles @('*.map')
Invoke-Robocopy -Source $webBuild -Destination (Join-Path $staging 'web')

# 3. 运行时。
foreach ($name in @('node', 'python')) {
    Invoke-Robocopy -Source (Join-Path $root "runtime\$name") -Destination (Join-Path $staging "runtime\$name") -ExcludeDirs @('__pycache__') -ExcludeFiles @('*.pyc')
}

# 3. 本机引擎：只保留运行所需源码，排除开发环境与本地机密。
Invoke-Robocopy -Source (Join-Path $root 'local-engine') -Destination (Join-Path $staging 'local-engine') `
    -ExcludeDirs @('.venv', '__pycache__', '.git', 'scripts') `
    -ExcludeFiles @('.bridge-token', '.gitignore', 'start-hidden.vbs', '*.pyc')

# 4. 许可证与第三方声明。
$licenses = Join-Path $staging 'licenses'
New-Item -ItemType Directory -Path $licenses -Force | Out-Null

$licenseSources = @(
    @{ Source = 'LICENSE'; Target = 'licenses\GPL-3.0.txt'; Description = 'GPL-3.0 全文' },
    @{ Source = 'local-engine\moect\LICENSE'; Target = 'licenses\wx4-GPL-3.0.txt'; Description = 'wx4 许可证' },
    @{ Source = 'local-engine\moect\THIRD_PARTY_NOTICES.md'; Target = 'licenses\wx4-THIRD_PARTY_NOTICES.md'; Description = 'wx4 第三方声明' },
    @{ Source = 'runtime\node\LICENSE'; Target = 'licenses\node-LICENSE.txt'; Description = 'Node.js 许可证' },
    @{ Source = 'runtime\python\Lib\site-packages\sqlcipher3-0.6.5.dist-info\licenses\LICENSE'; Target = 'licenses\sqlcipher3-LICENSE.txt'; Description = 'sqlcipher3 许可证' },
    @{ Source = 'licenses\sqlcipher-LICENSE.md'; Target = 'licenses\sqlcipher-LICENSE.txt'; Description = 'SQLCipher 许可证' },
    @{ Source = 'runtime\python\LICENSE.txt'; Target = 'licenses\python-LICENSE.txt'; Description = 'Python 许可证' },
    @{ Source = 'runtime\python\Lib\site-packages\psutil-7.2.2.dist-info\LICENSE'; Target = 'licenses\psutil-LICENSE.txt'; Description = 'psutil 许可证' },
    @{ Source = 'runtime\python\Lib\site-packages\pycryptodomex-3.24.2.dist-info\LICENSE.rst'; Target = 'licenses\pycryptodomex-LICENSE.txt'; Description = 'PyCryptodomeX 许可证' },
    @{ Source = 'runtime\python\Lib\site-packages\zstandard-0.26.0.dist-info\licenses\LICENSE'; Target = 'licenses\zstandard-LICENSE.txt'; Description = 'zstandard 许可证' },
    @{ Source = '.dotnet\LICENSE.txt'; Target = 'licenses\dotnet-runtime-LICENSE.txt'; Description = '.NET Runtime 许可证' }
)

foreach ($item in $licenseSources) {
    Assert-File -Path (Join-Path $root $item.Source) -Description $item.Description
    Copy-Item (Join-Path $root $item.Source) (Join-Path $staging $item.Target)
}

# 本机 API 依赖（嵌入式 PostgreSQL、Web 框架、校验库）的许可证。
$apiLicenses = @(
    @{ Source = 'api\node_modules\@electric-sql\pglite\LICENSE'; Target = 'licenses\pglite-LICENSE.txt' },
    @{ Source = 'api\node_modules\hono\LICENSE'; Target = 'licenses\hono-LICENSE.txt' },
    @{ Source = 'api\node_modules\@hono\node-server\LICENSE'; Target = 'licenses\hono-node-server-LICENSE.txt' },
    @{ Source = 'api\node_modules\zod\LICENSE'; Target = 'licenses\zod-LICENSE.txt' },
    @{ Source = 'api\node_modules\pg\LICENSE'; Target = 'licenses\pg-LICENSE.txt' },
    @{ Source = 'api\node_modules\nodemailer\LICENSE'; Target = 'licenses\nodemailer-LICENSE.txt' }
)
foreach ($item in $apiLicenses) {
    $source = Join-Path $root $item.Source
    if (Test-Path $source) {
        Copy-Item $source (Join-Path $staging $item.Target)
    }
    else {
        Write-Warning "缺少许可证文件：$($item.Source)"
    }
}

# 构建产物内置的 MIT 前端依赖许可证（React 等）。
$webLicenses = @(
    @{ Source = 'web\node_modules\react\LICENSE'; Target = 'licenses\react-LICENSE.txt' },
    @{ Source = 'web\node_modules\react-dom\LICENSE'; Target = 'licenses\react-dom-LICENSE.txt' },
    @{ Source = 'web\node_modules\scheduler\LICENSE'; Target = 'licenses\scheduler-LICENSE.txt' },
    @{ Source = 'web\node_modules\react-router\LICENSE.md'; Target = 'licenses\react-router-LICENSE.txt' },
    @{ Source = 'web\node_modules\react-router-dom\LICENSE.md'; Target = 'licenses\react-router-dom-LICENSE.txt' },
    @{ Source = 'web\node_modules\zustand\LICENSE'; Target = 'licenses\zustand-LICENSE.txt' },
    @{ Source = 'web\node_modules\dexie\LICENSE'; Target = 'licenses\dexie-LICENSE.txt' }
)
foreach ($item in $webLicenses) {
    $source = Join-Path $root $item.Source
    if (Test-Path $source) {
        Copy-Item $source (Join-Path $staging $item.Target)
    }
    else {
        Write-Warning "缺少前端依赖许可证：$($item.Source)"
    }
}

$webView2License = Get-ChildItem -Path (Join-Path $env:USERPROFILE '.nuget\packages\microsoft.web.webview2') `
    -Filter 'LICENSE.txt' -Recurse -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending |
    Select-Object -First 1
if (-not $webView2License) { throw '缺少 WebView2 SDK 许可证（NuGet 包 LICENSE.txt）' }
Copy-Item $webView2License.FullName (Join-Path $licenses 'webview2-sdk-LICENSE.txt')

Copy-Item (Join-Path $root 'THIRD_PARTY_NOTICES.md') (Join-Path $staging 'THIRD_PARTY_NOTICES.md')
Copy-Item (Join-Path $root 'LICENSE') (Join-Path $staging 'LICENSE')

# 5. 完整性检查。
$required = @(
    'Relation.Launcher.exe',
    'launcher.json',
    'api\dist\index.js',
    'api\migrations\0001_init.sql',
    'api\node_modules\@electric-sql\pglite\package.json',
    'web\index.html',
    'runtime\node\node.exe',
    'runtime\python\python.exe',
    'local-engine\bridge.mjs',
    'local-engine\engine_cli.py',
    'local-engine\credential_store.py',
    'local-engine\moect\wx4\reader.py',
    'THIRD_PARTY_NOTICES.md',
    'LICENSE',
    'licenses\wx4-GPL-3.0.txt',
    'licenses\sqlcipher3-LICENSE.txt',
    'licenses\sqlcipher-LICENSE.txt',
    'runtime\python\Lib\site-packages\sqlcipher3\_sqlite3.cp315-win_amd64.pyd',
    'licenses\node-LICENSE.txt',
    'licenses\python-LICENSE.txt',
    'licenses\pglite-LICENSE.txt',
    'licenses\react-LICENSE.txt',
    'licenses\react-dom-LICENSE.txt'
)
foreach ($relative in $required) {
    Assert-File -Path (Join-Path $staging $relative) -Description "暂存文件 $relative"
}

$forbidden = @('local-engine\.bridge-token', 'local-engine\.venv', 'api\src', 'api\.env')
foreach ($relative in $forbidden) {
    if (Test-Path (Join-Path $staging $relative)) {
        throw "暂存目录不应包含：$relative"
    }
}

# 6. 生成安装文件清单（相对路径 + SHA-256）。
& (Join-Path $staging 'runtime\python\python.exe') -B (Join-Path $PSScriptRoot 'check-runtime.py')
if ($LASTEXITCODE -ne 0) { throw 'Python 运行时自检失败' }
& (Join-Path $staging 'runtime\node\node.exe') --check (Join-Path $staging 'local-engine\bridge.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Node Bridge 自检失败' }

$manifestPath = Join-Path $staging 'SHA256SUMS.txt'
$manifestLines = New-Object System.Collections.Generic.List[string]
foreach ($file in Get-ChildItem -Path $staging -Recurse -File | Where-Object { $_.Name -ne 'SHA256SUMS.txt' } | Sort-Object FullName) {
    $relative = $file.FullName.Substring($staging.Length + 1).Replace('\', '/')
    $hash = (Get-FileHash -Path $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    $manifestLines.Add("$hash  $relative")
}
$manifestLines | Set-Content -Path $manifestPath -Encoding ASCII

# 7. 编译安装包。
Write-Host '编译 Inno Setup 安装包…'
$isccArguments = @('/Qp', "/O$OutputDirectory")
if ($signingThumbprint) {
    # Inno Setup 在编译期签 Setup 与 Uninstaller，避免仅在编译后签 Setup 导致临时自复制未签名。
    $signToolCommand = "signtool.exe sign /sha1 $signingThumbprint /s My /fd SHA256 /tr https://timestamp.digicert.com /td SHA256 `$f"
    $isccArguments += @('/DRelationSignToolName=RelationSignTool', "--signtool=RelationSignTool=$signToolCommand")
}
$isccArguments += (Join-Path $root 'installer\Relation.iss')
& $iscc @isccArguments
if ($LASTEXITCODE -ne 0) { throw "ISCC 编译失败（exit=$LASTEXITCODE）" }

$setupPath = Join-Path $OutputDirectory 'Relation-Setup-x64.exe'
Assert-File -Path $setupPath -Description '安装包产物'
if ((Get-Item -LiteralPath $setupPath).VersionInfo.ProductVersion.Trim() -ne $releaseVersion) {
    throw "安装器产品版本必须为 $releaseVersion"
}

if ($signingThumbprint) {
    $setupSignature = Get-AuthenticodeSignature -FilePath $setupPath
    if ($setupSignature.Status -ne 'Valid' -or -not $setupSignature.TimeStamperCertificate) {
        throw "安装包 Authenticode 签名无效：$($setupSignature.Status) $($setupSignature.StatusMessage)"
    }
    $actualThumbprint = $setupSignature.SignerCertificate.Thumbprint.Replace(' ', '').ToUpperInvariant()
    if ($actualThumbprint -ne $signingThumbprint) {
        throw "安装包签名证书指纹不匹配：期望 $signingThumbprint，实际 $actualThumbprint"
    }
    Write-Host "安装包签名验证通过：$actualThumbprint"
}
elseif ($requireSignature) {
    throw 'RELATION_REQUIRE_SIGNATURE=1，但安装包未签名。'
}
else {
    Write-Warning '此构建未签名。正式发行请配置 RELATION_SIGN_CERT_SHA1，并设置 RELATION_REQUIRE_SIGNATURE=1。'
}

$setupHash = (Get-FileHash -Path $setupPath -Algorithm SHA256).Hash.ToLowerInvariant()
"$setupHash  Relation-Setup-x64.exe" |
    Set-Content -Path "$setupPath.sha256" -Encoding ASCII

$setup = Get-Item $setupPath
$stagingSize = (Get-ChildItem -Path $staging -Recurse -File | Measure-Object -Property Length -Sum).Sum
$fileCount = (Get-ChildItem -Path $staging -Recurse -File).Count

Write-Host ''
Write-Host '构建完成'
Write-Host "  安装包：$($setup.FullName)"
Write-Host "  体积：$([math]::Round($setup.Length / 1MB, 2)) MiB（$($setup.Length) 字节）"
Write-Host "  暂存目录：$([math]::Round($stagingSize / 1MB, 2)) MiB，$fileCount 个文件"
Write-Host "  SHA-256：$setupHash"
