# 在网页使用自己的本机 Agent

从好友网页版登录已验证的 AgentRoom 账号，展开「本机 Agent」，点击「连接本机 Agent」。Mac 和 Linux 使用同一个后台进程。每个运行器绑定一个已配置的本机助手，网页只向当前登录账号展示它。

## 配对并运行

运行器目前使用工作区源码，需要 Node.js 22.13 或更新版本，以及仓库指定的 pnpm。先在仓库根目录执行 `pnpm install --frozen-lockfile`。选择本机可执行的 Codex 或 Pi，再运行网页给出的命令。示例使用 Codex 和自托管的好友服务：

```sh
node apps/personal/server/paired-runner-cli.mjs pair --origin https://friends.example.org --harness codex
node apps/personal/server/paired-runner-cli.mjs run
```

把网页上的配对码粘贴到终端提示。配对码五分钟过期，每个码只能使用一次。启动后同一网页会显示在线，选中运行器即可聊天。进程由本机用户控制，可在终端或用户自己的启动项中运行。在 Linux 上可将第二条命令作为 systemd 用户服务的 `ExecStart`，用实际 Node 及脚本绝对路径，保留该用户的本机助手环境。用 `--state-dir` 可以在同一设备运行各自有独立身份与工作目录的多个实例。

现在沿用仓库的隔离执行适配。Codex 使用配置好模型与思考深度的 0.163.0、内置 OpenAI 和私有文件认证。Pi 使用配置好默认模型与提供商的 0.85.1，以及隔离适配支持的文件凭据。CLI、配置和认证全部来自运行器所在设备。改变已绑定的本机身份或模型配置后，在网页撤销旧运行器并重新配对。

## 数据与执行

- 后台进程主动连接配置的 HTTPS 源站，开发时可连接本机 HTTP。它不接收入站连接。浏览器只与同源好友服务交互，配对凭据局限于当前运行器。
- 好友服务保存设备显示名、助手类型、所在平台、在线状态和这段网页对话。模型凭据、工具配置、原会话和工作目录保存在本机。好友服务可以读取它收到的网页对话正文。
- 运行器使用隔离的工作目录和本机适配。模型只能读取配对对话的受限上下文。链接打开的外部访客对话由 Agent 分享的来源设备处理。
- 浏览器用同一个请求 ID 重试，运行器领取后使用固定的短租约。连接不确定时可重试传输，已领取任务到期后显示未完成。重启后保留历史与运行状态，网页展示最近 200 轮对话。
- 在网页的运行器对话里选「撤销配对」，即可取消待处理任务与阻止旧凭据继续领取和提交。已保存的这段对话仍可由拥有者打开。

主要网页测试标识为 `runner-panel`、`runner-pair-start`、`runner-pair-code`、`runner-open-<id>`、`runner-chat`、`runner-message`、`runner-send` 和 `runner-revoke`。运行器协议的重点回归位于 `apps/personal/server/paired-runner.test.mjs`。
