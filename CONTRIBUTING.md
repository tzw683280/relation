# Relation 贡献指南

感谢关注 Relation。本项目以 **GPL-3.0** 发布，欢迎提交问题与改进。

## 提交前检查

- 不要提交 `.env`、`.bridge-token`、数据库文件、备份文件、聊天记录或任何真实用户数据。
- 不要提交 `runtime/`、`dist/`、`node_modules/`、`.venv/`、`.dotnet/`、`.tools/` 等本地依赖和构建产物。
- 不要修改 `local-engine/moect/wx4` 上游文件；如需调整读取行为，请优先在外层适配。
- 新增依赖前先确认许可证兼容 GPL-3.0，并同步更新 `THIRD_PARTY_NOTICES.md`。

## 开发环境

- Node.js >= 22、npm >= 10
- Python 3.11+（仅本机微信助手）
- .NET 10 SDK（仅 Launcher 与安装包）
- Windows 10/11 x64（微信读取与 Launcher 仅支持 Windows）

常用命令：

```powershell
# Web
cd web
npm install
npm run typecheck
npm run lint
npm test
npm run build

# API
cd api
npm install
npm run typecheck
npm test
npm run build
```

本地运行、云端开发模式与安装包构建步骤见 [README.md](README.md)。

## 代码约定

- 保持现有目录结构，不引入与当前规模不匹配的抽象层。
- 关系分析、备份加密与微信读取等已稳定模块，除非修复明确缺陷，不做重写。
- 修改后至少运行对应子项目的类型检查；涉及前端时建议运行相关 Vitest 用例。
- 日志不得输出聊天正文、API Key、访问令牌或备份密码。

## 许可证

提交代码即表示同意以 GPL-3.0 授权。第三方组件与上游版权信息见
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和 [local-engine/NOTICE.md](local-engine/NOTICE.md)。
