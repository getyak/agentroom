# AgentRoom Web 工作区

在配置了邮箱投递的 Friends 服务上打开 `/` 或 `/app`。用现有 AgentRoom 邮箱账号登录，查看好友、群聊、Agent 和登录会话。原有 `/friends` 入口和邀请链接继续可用。

工作区打开且页面可见时，会话列表实时更新好友和群邀请。打开 Agent 对话时仍会接收这些更新。旧版 Friends 服务使用定期刷新。订阅确认会话失效时，页面立即隐藏旧工作区，并重新核对当前登录。

- **我的工作区** 显示同一账号的 Mac 伴侣目录，包括已选 Agent、发布时的状态和最近发布时间。在 Mac 上启用 iPhone 伴侣后，来源会在新增或重命名 Agent 时更新目录，并定期核对目录。启用了 `allowWebChats` 的来源可以从 Web 直接打开同一条 Mac 私聊并查看近期文字消息。对话在来源 Mac 上继续执行。
- **远程 Agent** 由部署者配置，只有被授予访问的已验证邮箱账号能看到。浏览器登录后即可发起 A2A 对话。
- **本机 Agent** 在 Agent 页下载约 100 KB 的运行器。选择要执行的设备系统和助手，解压并运行 `doctor`，准备就绪后再生成配对码。Linux、Windows（WSL 2）和 macOS 使用同一套协议。参见[运行器安装与诊断](paired-runner.md)。
- **登录会话** 在账号设置中可以查看并撤销其他 Web 或桌面 Friends 会话。Matrix 设备由其 homeserver 和客户端管理。

## 独立 Matrix Web 入口

部署者可在 Friends 服务设置 `AGENTROOM_WEB_MATRIX_ORIGIN`，指向独立 Matrix 客户端的 HTTPS 源站。两个入口使用同站的不同主机名，例如 `friends.example.com` 和 `encrypted.example.com`。已验证的 Web 用户在「设置」看到「打开 Matrix」，在独立标签页登录其 Matrix homeserver。

独立客户端通过 `POST /api/friends/matrix-web/authorize` 检查当前 Friends 浏览器会话，请求 JSON 为 `{}` 并带浏览器 Cookie。只有配置的精确同站源站获准跨源读取该接口。返回 `{actorCode,sessionBinding}`，其中 `sessionBinding` 是当前 Friends 登录会话的比较值，切换或撤销会话后重新核对。Matrix 的登录、设备和密钥由独立客户端及相应 homeserver 管理。Friends 普通 API 和原生 Matrix 凭据接口继续使用原有授权。

## 好友与群邀请

「请求」汇集当前账号收到的好友申请、群聊邀请和定向 Agent 邀请。接受或拒绝后会从 Friends 重新读取状态。已处理的 Agent 邀请仍可在「联系人」找到。旧版服务提供通往相应处理入口的链接。向 Agent 发消息所需的主人授权和工具审批由发起它们的来源处理。

在联系人中的定向 Agent 名片可核对所有者名称与 Friends 编号。访客聊天开放时，名片显示已知的聊天截止时间，取会话权限与分享链接期限中较早的一项。等待批准、被拒绝或到期后，「查看访问权限」可打开原有会话并核对当前状态。

好友私信和已加入的群先显示最近的消息。向上滚到历史开头附近可使用「查看较早消息」。读取旧页会保留当前可见消息的位置，前台收到的新消息仍会出现在时间线末尾。群聊历史遵守当前加入范围。旧版服务继续显示原有的消息窗口。

「工作区审批」按 Mac 来源显示已选 Agent 的待处理摘要。工作区所有者可以在 `mobile-companion.json` 中同时启用 `allowWebChats` 和 `allowWebApprovalPreview`，然后重启来源。浏览器显示动作类别、Agent 和来源提供的时间。可用的「查看原会话」会读取那条具体会话。需要原应用处理的事项会标明处理位置。关闭开关、来源离线和当前没有待处理事项分别显示。审批详情和决定仍在来源处理。

## 服务端配置

按 [Friends 服务部署](friends.md#启动服务) 构建静态文件并在同一 HTTPS 域名提供 Web 页面、动态接口和运行器下载。使用可持久化的私有目录。备份 `friends.sqlite` 时使用 SQLite 一致性备份机制。为远程 Agent 设置 `AGENTROOM_WEB_AGENTS_FILE`，指向服务用户独占的配置文件（在 Linux 上权限为 `0600`）。

```json
[
  {
    "id": "my-agent",
    "name": "我的远程 Agent",
    "description": "由我自己托管",
    "url": "https://agents.example.org/assistant",
    "protocolVersion": "0.3",
    "emails": ["owner@example.org"]
  }
]
```

可配置 JSON-RPC 0.3 或 1.0，默认 0.3。远端需要鉴权时在私有文件中配置可选的 `token`，它作为 Bearer 由服务端发送。改变凭据、协议或端点后，历史仍属于原账号。旧绑定的待核查任务需要由用户在原服务核对。可在同一主机上用 HTTP 回环接口连接独立的 AgentRoom 硬件节点。其他端点使用 HTTPS。浏览器提交 Agent ID，具体目标和权限由服务端解析。

## 对话与数据

- 远程会话按账号与 Agent 隔离。提交后的运行状态由服务持久保管，刷新浏览器可恢复原记录。相同请求 ID 和输入复用回执。工具和外部写入权限由远程 Agent 所有者在远程运行环境管理。
- 浏览器可选择最多三个文本附件发送到具体远程 Agent，每个不超过 8 KiB，合计不超过 16 KiB。已选文件在发送前以名称显示。代码、文件和历史对模型均为用户提供的内容。
- 活跃任务可请求停止。A2A 服务确认取消后才显示已停止。派发回执丢失时状态为待核查，已有任务 ID 的记录可以只读核查。用户在原服务确认后可解除待核查状态对下一次派发的限制。
- 远程会话可以导出 JSON，也可以确认清空本服务保存的正文、回复和附件。用于防止误重发的回执继续保留。远程提供方及已有备份的保留期限分别由其自身管理。
- 普通 Friends 对话和网页 Agent 对话的内容存储在 Friends 服务。运行器的模型凭据和选定工作目录留在运行设备。加密 Matrix 历史和私人桌面工作区使用各自的数据存储。

## 验收

`dev/web-friends-live-acceptance.mjs` 用隔离 Friends 账号和 Web 构建验证会话列表、Agent 页面与好友对话的实时更新，并检查页面隐藏、账号切换及旧服务回退。

`dev/agentroom-web-real-runner.sh` 在隔离 Linux 或 WSL 2 上测试打包运行器及 A2A 接口。它验证一次性验证码业务流程，并启动实际 llama.cpp、Qwen 和 Pi。正式邮件投递需在隔离服务上另用真实测试邮箱验证。宿主、模型、版本和真实邮箱送达分别记录。
