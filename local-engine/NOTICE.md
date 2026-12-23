# 第三方代码与许可声明（local-engine）

本目录是 Relation 的**独立本地组件**，以 **GPL-3.0** 分发，不是 Relation 主程序的
一部分。Relation 的 `web/`（React 前端）与 `api/`（Node 后端）通过进程边界调用本组件，
不链接、不内嵌下列代码。

## 1. 来源

| 项目 | 位置 | 许可证 | 说明 |
| --- | --- | --- | --- |
| Moect | `moect/`（`wx4` 包、`LICENSE`、`THIRD_PARTY_NOTICES.md`） | GPL-3.0 | Windows 微信 4.x 读取/导出工具 |
| WeChatMsg-4x | 上游 `wx4/` 的原始出处 | GPL-3.0 | 版权归 SiYuan 及贡献者，Moect 在其基础上修改 |

- 上游仓库：<https://github.com/mofan6/Moect>
- 上游提交：见 `moect/UPSTREAM-REVISION.txt`
- 复制范围：`wx4/` 中 `__init__.py`、`__main__.py`、`cli.py`、`common.py`、
  `decrypt.py`、`export.py`、`forward.py`、`game_emojis.py`、`key.py`、
  `media.py`、`paths.py`、`reader.py`，以及上游 `LICENSE` 与
  `THIRD_PARTY_NOTICES.md`。
- 基线为 Moect v1.3.1（c954e112b8501548e81d95f21cc865b935610328，wx4 4.0.0）。Relation 修改了 `wx4/reader.py`，对照 [v2.0.1 reader.py](https://github.com/mofan6/Moect/blob/26f9f176321880453c8681630e1bf4a7dee637c0/wx4/reader.py) 的线程隔离、限长 Zstd 读取和拍一拍识别，并加入分片异常标记、纯文本读取路径。保留原版权和 GPL-3.0。没有整体升级上游应用。

- Relation 后续修正了 `wx4/reader.py` 的 Zstd 完整帧检查与 4 MiB 输出限制、缺失群表与会话表的状态提示，并将消息与媒体的分片号绑定到物理库编号。

## 2. Relation 自己编写的部分

- `engine_cli.py`：命令行包装，调用 `wx4` 提供 JSON 输出（状态、账号、会话、消息）。
- `bridge.mjs`：受限本地 HTTP 桥，只监听 `127.0.0.1`，令牌鉴权。

以上两个文件同样以 **GPL-3.0** 发布，因为它们在进程内导入了 `wx4`。

## 3. 许可证义务

- 分发本目录时必须同时提供：完整源码（本目录即源码）、`moect/LICENSE`（GPL-3.0 全文）、
  `moect/THIRD_PARTY_NOTICES.md`、本说明与上游提交号。
- 不得删除或替换原作者版权声明，不得把 `wx4` 宣称为 Relation 原创。
- 若修改 `wx4/` 任何文件，修改后的版本仍须以 GPL-3.0 提供，并注明修改内容。
- 若把 `wx4` 代码**复制进** Relation 的 `web/` 或 `api/` 并与之链接，Relation 相应部分
  将构成衍生作品，需要整体以 GPL-3.0 开源；当前架构刻意避免这种做法。
- 本组件与 Relation 主程序通过子进程/HTTP 通信，属于「独立程序聚合」。这一判断是
  工程约定，不构成法律意见；正式商业分发前建议由法务复核。

## 4. 运行期依赖

`psutil`（BSD-3-Clause）、`pycryptodomex`（BSD-2-Clause / Public Domain）、
`zstandard`（BSD-3-Clause）。均为宽松许可证，不改变本组件的 GPL-3.0 性质。
