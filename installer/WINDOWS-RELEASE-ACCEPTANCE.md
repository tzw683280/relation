# Windows 安装包签名与验收

## 发行签名

`installer/build.ps1` 可选地用 Windows Authenticode 证书对 Inno Setup 的 Setup 与 Uninstaller 在编译期签名。证书私钥不需要导出到仓库，也不应写入命令行、日志、工作流文件或提交历史。

在受控的 Windows 发布机上，将已获信任的代码签名证书及其可访问私钥安装到当前用户 `Cert:\CurrentUser\My`，然后：

```powershell
$env:RELATION_SIGN_CERT_SHA1 = '<证书 SHA-1 指纹，不含空格>'
$env:RELATION_REQUIRE_SIGNATURE = '1'
powershell -ExecutionPolicy Bypass -File installer\build.ps1
```

构建要求 `signtool.exe` 可从 `PATH` 调用，并通过 RFC 3161 时间戳服务 `https://timestamp.digicert.com` 添加时间戳。脚本会在开始打包前检查指纹格式、证书私钥和签名工具；完成后验证安装包的 Authenticode 状态及签名者指纹。启用 `RELATION_REQUIRE_SIGNATURE=1` 后，缺少配置或签名校验失败都会使构建失败。未设置这两个变量时仍可做本地未签名构建，但会显式警告，不代表可发布。

签名证书应来自受信任的代码签名 CA。这个仓库没有证书、私钥、密码、云签名凭据或已配置的签名供应商；团队需自行选择并配置安全的证书托管/签名方式。不要把私钥或密码提交到仓库，也不要把自签名证书误认为可消除 Windows 的未知发布者提示。

`.github/workflows/installer-validation.yml` 只在 Windows runner 上解析 PowerShell 并用隔离的虚构暂存文件编译 Inno Setup 脚本，不会生成可分发产品包，也不会执行签名或实际安装。若 runner 自带的 Inno Setup 未附简体中文语言文件，CI 只在临时副本中用 Inno 自带的 `Default.isl` 替代该引用；发布构建仍需用包含项目所需简体中文语言文件的 Inno Setup 环境。

## 干净 Windows 生命周期验收

要验证真正的首次安装、WebView2 缺失引导安装、覆盖升级、卸载和数据保留，请使用可回滚、无旧版 Relation 与用户数据的 Windows 11 25H2+ x64 **工作站 VM**。不要在日常主机或包含真实聊天数据的环境运行。初次安装步骤为交互式，以便观察缺少 WebView2 时的微软官方下载安装提示；需保持网络可用。要验证缺失分支，请在开始前确认 WebView2 Runtime 未安装。

先准备两个不同版本、均已签名且带 `.sha256` 文件的安装包，然后在 VM 的 PowerShell 中运行：

```powershell
powershell -ExecutionPolicy Bypass -File installer\Test-CleanInstall.ps1 `
  -InitialInstaller C:\tests\Relation-old-Setup-x64.exe `
  -UpgradeInstaller C:\tests\Relation-new-Setup-x64.exe `
  -ConfirmDisposableVm `
  -RequireMissingWebView2
```

脚本会校验 sidecar SHA-256、签名状态和两版签名者一致；确认安装目录和用户数据目录原本不存在；引导完成首次安装；创建独立的验收哨兵文件；静默覆盖升级；检查卸载器签名并卸载；最后检查程序移除且哨兵保留。`-RequireMissingWebView2` 会在 VM 起始状态已安装 Runtime 时拒绝运行，避免把已有 Runtime 的安装误报为缺失分支测试。

该脚本不打开、不伪造也不验证真实 PGlite 数据库或 Credential Manager 内容。哨兵只能证明卸载过程没有删除用户数据根目录，不能替代数据库备份/恢复、凭据保留或应用功能验收。失败后不要把 VM 当成干净基线；销毁或恢复快照后再重试。

## 当前证据边界

Windows GitHub-hosted runner 上的脚本编译检查是自动化门禁，不等同于 Relation 支持范围内的干净 Windows 11 工作站验收。只有在上述目标 VM 实际运行生命周期脚本并保存结果后，才能宣称这些安装场景已验收。
