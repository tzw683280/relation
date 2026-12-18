# Windows CI check: PowerShell parse + compile the Inno Setup script with harmless fixture files.
[CmdletBinding()]
param([string]$ISCCPath)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$scriptPaths = @(
    (Join-Path $PSScriptRoot 'build.ps1'),
    (Join-Path $PSScriptRoot 'Test-CleanInstall.ps1'),
    (Join-Path $PSScriptRoot 'Test-InstallerScripts.ps1')
)
foreach ($path in $scriptPaths) {
    $tokens = $null
    $parseErrors = $null
    [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$parseErrors) | Out-Null
    if ($parseErrors.Count -gt 0) {
        throw "PowerShell parse error in $path`: $($parseErrors -join '; ')"
    }
}

if (-not $ISCCPath) {
    # Prefer the actual installation path over Get-Command: Chocolatey may expose a shim
    # in its bin directory, which is not the compiler directory and has no .isl files.
    $programFilesX86 = [Environment]::GetFolderPath('ProgramFilesX86')
    foreach ($version in @('7', '6')) {
        $candidate = Join-Path $programFilesX86 "Inno Setup $version\ISCC.exe"
        if (Test-Path -LiteralPath $candidate) { $ISCCPath = $candidate; break }
    }
}
if (-not $ISCCPath) {
    $command = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($command) { $ISCCPath = $command.Source }
}
if (-not $ISCCPath -or -not (Test-Path -LiteralPath $ISCCPath)) {
    throw '找不到 ISCC.exe。请先安装 Inno Setup。'
}

$work = Join-Path ([System.IO.Path]::GetTempPath()) ("relation-installer-ci-" + [Guid]::NewGuid().ToString('N'))
$fixtureStage = Join-Path $work 'dist\staging'
$fixtureInstallerDir = Join-Path $work 'installer'
$output = Join-Path $work 'out'
New-Item -ItemType Directory -Path $fixtureStage, $fixtureInstallerDir, $output -Force | Out-Null
Set-Content -LiteralPath (Join-Path $fixtureStage 'fixture-only.txt') -Value 'This is a CI compile fixture, not a distributable application.' -Encoding ASCII
$fixtureScriptPath = Join-Path $fixtureInstallerDir 'Relation.iss'
$fixtureScript = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'Relation.iss') -Raw
$compilerDir = Split-Path -Parent $ISCCPath
$chineseLanguage = Join-Path $compilerDir 'Languages\ChineseSimplified.isl'
if (-not (Test-Path -LiteralPath $chineseLanguage)) {
    $defaultLanguage = Join-Path $compilerDir 'Default.isl'
    if (-not (Test-Path -LiteralPath $defaultLanguage)) {
        throw "Inno Setup Default.isl was not found beside the compiler at '$compilerDir'. Pass the real ISCC.exe path, not a package-manager shim."
    }
    # GitHub-hosted Windows images may ship Inno Setup without the optional Chinese translation.
    # Keep the product script unchanged; substitute only the locale in this disposable compile fixture.
    $fixtureScript = $fixtureScript.Replace('compiler:Languages\ChineseSimplified.isl', 'compiler:Default.isl')
    Write-Host 'ChineseSimplified.isl is absent from the runner image; compile fixture uses the compiler Default.isl.'
}
Set-Content -LiteralPath $fixtureScriptPath -Value $fixtureScript -Encoding utf8BOM
$iconDir = Join-Path $work 'assets\branding'
New-Item -ItemType Directory -Path $iconDir -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $root 'assets\branding\relation.ico') -Destination (Join-Path $iconDir 'relation.ico')

try {
    $arguments = @('/Qp', "-o$output", '-fRelation-Installer-CI', (Join-Path $fixtureInstallerDir 'Relation.iss'))
    & $ISCCPath @arguments
    if ($LASTEXITCODE -ne 0) { throw "ISCC fixture compile failed (exit=$LASTEXITCODE)." }
    $compiled = Join-Path $output 'Relation-Installer-CI.exe'
    if (-not (Test-Path -LiteralPath $compiled)) { throw 'ISCC did not produce the expected fixture installer.' }
    Write-Host 'PASS: PowerShell scripts parse and the current Inno Setup script compiles with an isolated fixture.'
}
finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
