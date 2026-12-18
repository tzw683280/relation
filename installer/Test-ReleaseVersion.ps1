$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$versions = [ordered]@{}
foreach ($component in @('web', 'api', 'local-engine')) {
    $file = "$component/package.json"
    $versions[$file] = (Get-Content (Join-Path $root $file) -Raw -Encoding UTF8 | ConvertFrom-Json).version
    if ($component -ne 'local-engine') {
        $file = "$component/package-lock.json"
        # Windows PowerShell cannot deserialize an empty property name.
        $lockJson = (Get-Content (Join-Path $root $file) -Raw -Encoding UTF8) -replace '(?m)^(\s*)"":\s*\{', '$1"__root_package__": {'
        $lock = $lockJson | ConvertFrom-Json
        $versions[$file] = $lock.version
        $versions["$file (root package)"] = $lock.packages.__root_package__.version
    }
}
$launcher = [xml](Get-Content (Join-Path $root 'launcher/Relation.Launcher.csproj') -Raw)
$versions['Launcher Version'] = $launcher.Project.PropertyGroup.Version
$versions['Launcher InformationalVersion'] = $launcher.Project.PropertyGroup.InformationalVersion
$macro = Select-String -LiteralPath (Join-Path $root 'installer/Relation.iss') -Pattern '^#define AppVersion "([^"]+)"'
$versions['Inno Setup'] = $macro.Matches[0].Groups[1].Value
$version = $versions['web/package.json']
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "无效的 Relation 版本号 $version" }
foreach ($entry in $versions.GetEnumerator()) {
    if ($entry.Value -ne $version) { throw "$($entry.Key) 的版本为 $($entry.Value)，应为 $version" }
}
$version
