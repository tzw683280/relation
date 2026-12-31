# Relation v0.1.4

本次统一桌面启动器、安装程序、前端、API 和 Bridge 的产品版本，修复跨午夜互动频率统计，并增加发布版本一致性检查。

## 安装

- Windows 11 25H2 或更新版本，x64，内部版本 26200 起。需要 WebView2 Evergreen Runtime。
- 下载 Relation-Setup-x64.exe 和同版 .sha256 文件。安装包为 96,855,859 字节（92.37 MiB），**未签名**。Windows 若提示无法运行，点开「详细信息」，再选择「保留」或「仍要运行」。请从本仓库下载并核对 SHA-256。
- 升级前请导出加密备份并退出 Relation。

```text
83bcd4c166927be18fc06d74d457b4ffee7b53111593e9c39f60c7738130f4ad  Relation-Setup-x64.exe
```

## 验证范围

已检查产品版本、暂存运行时和 Bridge 健康状态，代码质量、端到端测试及 Windows 安装脚本编译检查通过。尚未在干净 Windows 11 上完成安装、升级、WebView2 首次启动、重启与卸载保留数据验收。本版未重新实测微信、QQ 真实导入或付费 AI 分析。
