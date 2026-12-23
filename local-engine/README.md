# Relation 本地微信读取引擎

独立于 Relation 主程序的本地组件，基于 [Moect](https://github.com/mofan6/Moect) 的
`wx4` 适配层读取 Windows 微信 4.x 的聊天记录。以 **GPL-3.0** 分发，详见
[NOTICE.md](NOTICE.md)。

- 只读：不改微信原始数据库、不写微信目录。
- 密钥仅在内存中使用，验证后立即丢弃，不落盘、不上传。
- 解密产物写入 `%LOCALAPPDATA%\Relation\wechat-cache\<wxid>`。
- 本地桥只监听 `127.0.0.1`，不接受任意路径或命令。
- 不再向浏览器下发长期令牌；浏览器通过一次性配对与短期会话访问本机能力。

## 目录

```
local-engine/
├─ moect/            # 上游 wx4 源码（GPL-3.0，reader.py 差异见 NOTICE.md）+ LICENSE + 第三方声明
├─ engine_cli.py     # 引擎命令行（输出 JSON）
├─ bridge.mjs        # 受限本地 HTTP 桥
├─ credential_store.py # Windows Credential Manager 读写
├─ requirements.txt  # psutil / pycryptodomex / zstandard / sqlcipher3
└─ .bridge-token     # 旧版本遗留文件，当前版本不再使用
```

## 启动与自启动

完整本机开发在 web/ 运行 `npm run dev:codex`，已有服务无需重复启动。以下为独立调试流程，版本参考[运行时说明](../docs/WINDOWS-DISTRIBUTION.md)。

```powershell
cd local-engine
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
node bridge.mjs      # http://127.0.0.1:47653
```

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `RELATION_ALLOWED_ORIGINS` | 允许访问本机助手的生产站点来源，逗号分隔；未配置时只信任本机 loopback 页面 |
| `RELATION_CLOUD_API_URL` | 本机模式由 Launcher 或开发脚本指向实际回环 API。旧部署可使用站点同源，独立开发回退到 `http://localhost:3000` |
| `RELATION_ENGINE_PORT` | 本地端口，默认 `47653` |
| `RELATION_ENGINE_NAME` | 配对时显示的设备名称 |
| `RELATION_ENGINE_PYTHON` | 显式路径优先，其次 `runtime/python/python.exe`，最后回退到 `local-engine/.venv/Scripts/python.exe`。Launcher 和完整开发脚本指定内置解释器。QQ 可通过 `RELATION_QQ_PYTHON` 单独覆盖。 |

### Windows 登录自启动（开发/内测）

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1
powershell -ExecutionPolicy Bypass -File scripts\uninstall-autostart.ps1
```

- 安装后由 `wscript.exe` 以隐藏窗口运行，不弹出命令行。
- 单实例：端口已由 Relation 引擎占用时，新启动的进程会自动退出。
- 引擎仅监听 `127.0.0.1`，不接受局域网访问。

首次 `connect` 需要微信正在运行且已登录（密钥只能在登录状态下从进程内存读取，
只读、不注入、不 Hook）。之后可直接复用本地解密缓存。

## 配对与访问模型

除 `/health` 与 `/pair/status` 外，所有接口都需要短期本机会话头
`x-relation-session`。本地模式下，浏览器用 Launcher 注入的本机 API 令牌换取配对码与会话；
云端模式则改用登录账号。会话默认 15 分钟有效，只存在内存中；解绑后最迟 15 分钟失效。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 存活检查（无凭据） |
| GET | `/pair/status` | 是否已配对、绑定账号邮箱（不返回凭据） |
| POST | `/pair/claim` | 用一次性配对码完成首次绑定（本地模式由本机 API 生成）；body `{ code, token }` |
| POST | `/session/attach` | 用本机访问令牌（或云端登录态）换取短期本机会话 |
| POST | `/pair/unbind` | 解除本机绑定（需本机会话） |
| GET | `/engine/status` | 安装路径、数据目录、账号、微信进程（需会话） |
| GET | `/wechat/accounts` | 本机微信账号列表（需会话） |
| POST | `/wechat/connect` | 提取密钥 + 解密文本类数据库（需会话） |
| GET | `/wechat/sessions?wxid=` | 会话列表（需会话） |
| GET | `/wechat/messages?session=&start=&end=&limit=&offset=` | 消息分页（需会话） |

统一响应：`{ "ok": true, "data": ... }` 或 `{ "ok": false, "error": { "code", "message" } }`。

## 凭据接口（浏览器只拿状态，不拿明文）

- `GET /secrets/<name>/presence`：只返回 `{ present }`。
- `PUT /secrets/<name>`：写入 Windows Credential Manager。
- `POST /secrets/<name>/verify`：在引擎进程内比对写入值，只返回 `{ matches }`。
- `DELETE /secrets/<name>`：删除指定供应商的 Key，不影响其它供应商。
- `POST /provider/invoke`：以 `{ providerId, endpoint }` 代理模型请求，Key 只在引擎内读取；
  只允许固定的供应商地址与端点，不接受任意 URL。
- `GET /secrets/<name>` 明文读取对页面关闭（`403 SECRET_READ_DISABLED`）。

所有凭据接口都需要短期本机会话；长期绑定信息只保存在 Credential Manager：
`Relation/assistant/id` 与 `Relation/assistant/pairing`。

## 安全边界

- 进程内存读取仅用于取得数据库密钥（`ReadProcessMemory`，只读），不注入、不修改微信。
- 不采集账号密码、登录凭证，不关闭安全软件。
- 不暴露局域网接口；Host 头与来源均做本机/白名单校验，防 DNS rebinding。
- `session`、`wxid` 参数走正则白名单，杜绝路径穿越与任意读取。
- 一个助手实例同时只绑定一个 Relation 账号；不同账号登录同一台电脑时，
  助手会拒绝校验并保留原绑定，必须由原账号先解绑。
- 服务端不保存任何长期本机访问密钥；配对码只存哈希、5 分钟有效、一次性使用。

## Windows 分发

正式分发不要求普通用户安装 Node.js 或 Python：

- 安装包内置便携 Node.js，由 Launcher 启动 `bridge.mjs`；
- Python 侧使用内置便携 Python 3.15.3；
- Launcher 注入 `RELATION_ENGINE_PYTHON`、`RELATION_ALLOWED_ORIGINS` 和 `RELATION_CLOUD_API_URL`；
- 用户数据和 API Key 不随升级或卸载删除；
- 继续使用 GPL-3.0 的 `wx4`，保留许可证、版权和第三方声明。

Launcher 与 Inno Setup 安装包已实现，构建方式见 [../docs/WINDOWS-DISTRIBUTION.md](../docs/WINDOWS-DISTRIBUTION.md)
和 [../installer/Relation.iss](../installer/Relation.iss)。

## 已知限制

- 对话内容全部来自本地数据库；未缓存到本机的媒体无法还原，只保留类型与元数据。
- 极早期的群聊消息可能缺少 `real_sender_id` 映射，发言人会退化为群名。
- 每次微信写入新消息后需要重新 `connect`（带 `force`）以刷新解密缓存。
- 媒体、朋友圈、收藏不在本阶段范围。
- 正式安装包已提供，但尚未在未安装 Node/Python/.NET 的干净 Windows 虚拟机完成端到端验证。
