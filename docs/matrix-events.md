# Matrix conventions and custom events

## Official welcome room

On Mac, a newly seeded Roo workspace with an authenticated Matrix session automatically joins the configured official room. Roo confirms joined state before offering to open it. The app uses the immutable room ID and federation routing hints from desktop release configuration. The room must be a standard Matrix room with Megolm, `joined` history visibility, and guests forbidden. Configure it to admit signed-in users across the participating homeservers.

An automatic join supplies the fixed Matrix membership reason `刚到「来都来了」，来打个招呼 👋`. Inside the configured room only, Pile In displays the confirmed self-join membership event as that member’s contact card. It uses the display name and full Matrix ID from the event, which participating servers already receive as membership state. Ordinary Matrix clients see the membership event. Chat messages still use Megolm. The desktop card list merges repeated welcomes for the same sender and ignores ordinary profile changes, redactions, and joins without the welcome reason.

An account-scoped attempt marker and a fresh room-scoped membership check prevent reopening or forgetting a room from silently enrolling the account again. Roo offers an explicit retry for an unresolved first attempt. The two release variables `AGENTROOM_WELCOME_ROOM_ID` and `AGENTROOM_WELCOME_ROOM_VIA` take the full room ID and up to three comma-separated Matrix server names. With either unset the feature stays off. Bundled room configuration is ignored in test and automation profiles unless these values are explicitly supplied at runtime for a fixture. [Matrix join endpoint](https://spec.matrix.org/latest/client-server-api/#post_matrixclientv3joinroomidoralias)

## 个人模式的联邦会话

桌面从「联系人 → 好友」发起加密好友申请和群聊，旧版好友、邀请及历史继续通过同一入口使用原 Friends 服务。配置托管 Matrix 后，登录 AgentRoom 邮箱账号会在后台连接同一托管 Matrix 身份。此前已经连接的 Matrix 账号继续使用原服务器。自建服务器与已有 Matrix 账号通过「设置 → 账号 → 高级 · Matrix 服务器」连接。Matrix 登录凭据通过系统安全存储加密保存，持久加密数据库按 homeserver、账号及设备分开。

homeserver 允许直接注册或提供单步骤 `m.login.dummy` 时，可以在该入口创建账号。需要验证码、条款确认或其他注册步骤的 homeserver 提供自己的注册流程，完成后使用已有账号登录。

iPhone 的「账号 → Matrix」支持显式连接当前好友服务提供的托管账号，也支持用主服务器地址、完整账号和密码连接自建 Matrix。手机按 AgentRoom 好友服务账号保存 Matrix 会话和加密本地存储，每次连接创建独立设备。标准 Megolm 房间在「聊天 → 加密聊天」显示，可向已加入的房间发消息及加载更早的历史。恢复需使用现有 Matrix 密钥备份的恢复密钥。已加入的自定义好友房可在「联系人房间」核验兼容接受通知，结果只在当前页面显示。 [iPhone 核验范围](../apps/ios/README.md)

桌面退出 AgentRoom 时会断开本机托管 Matrix 并请求注销该设备。再次登录同一账号时，桌面用新 Matrix 设备连接，在同步前从本机加密存储恢复旧设备留存的房间解密密钥。iPhone 退出 Friends 时暂停本机 Matrix 同步。本人再次登录同一好友服务和账号后可恢复已经保存的 Matrix 会话，选择「断开 Matrix」会移除保存的会话并请求注销设备。新设备的核验仍按 Matrix 流程进行。

「设置 → 账号 → 恢复加密历史」可从旧设备导出带密码的 Matrix 房间密钥文件，再在新设备登录同一账号并导入。导出只包含旧设备持有的房间密钥，消息仍由当前账号从 homeserver 同步。导入不会授予房间成员资格，也不会改变设备核验和 Agent 调用权限。若账号已启用加密密钥备份，SDK 可按现有备份设置同步导入的密钥。保存时使用新的文件名，可保留前一份备份。 [Matrix 房间密钥文件格式](https://spec.matrix.org/latest/client-server-api/#key-exports)

新房间启用 `m.megolm.v1.aes-sha2`、邀请制和 `joined` 历史范围。好友房用 `com.agentstudio.contact.v1` 记录双人用途。入房后校验双方和邀请，接收者的加密确认绑定两位成员的加入事件和本次邀请。接收者确认完成前，房间显示等待状态。持久回执指针只定位待核验的原加密事件。

双方同时发起好友申请可能创建两个加密房间。客户端按好友账号合并联系人入口，并从已确认的房间中按房间 ID 选择统一入口。已经确认的其他房间可从「其他会话」打开，各自保留加密历史和 Agent 权限。移除好友会立即在本机停用这些通道，并请求退出所有联系人房间。尚未退出的房间可重试。新好友申请需要明确建立新关系。

已接受的好友默认看到对方已添加且允许展示的 Agent 名称。可申请对话的 Agent 名片通过单独的目录同步，包含该目录的头像和可用性。「我 → 我的 Agent」可以逐个关闭。升级保留曾手动限定的好友可见范围和已经批准的对话。新好友申请里选择可申请对话的 Agent，选择只对该好友生效，绑定确认的邀请回执。

Mac 接受新的好友邀请并验证原有加密确认事件后，会另外发布一条 Megolm 加密的 `m.room.message`，使用 `m.notice` 和通用正文。加密内容内的 `com.agentstudio.contact.compat.v1` 含 `{version:1, roomId, initiator, recipient, membership:{initiatorJoin, recipientJoin, invitation}, receiptId}`。事务 ID 绑定房间、原确认事件及成员代次。发布前后均核对同一账号、当前成员和原确认事件。只有验证持久化的加密通知后，接受方才为自己的账号写入房间数据 `com.agentstudio.contact.compat.receipt.v1`（`{eventId, receiptId}`）。该字段提供按 ID 检索的入口。现有确认事件仍是授权凭据，读方须检查当前成员和原事件是否已撤回。Mac 在当前接受流程中有限重试兼容发布，既有会话不补发，目前仅接受方账号获得检索指针。 [Matrix 通知](https://spec.matrix.org/latest/client-server-api/#mnotice) · [房间账号数据](https://spec.matrix.org/latest/client-server-api/#put_matrixclientv3useruseridroomsroomidaccount_datatype)

在自有 Agent 设置中关闭好友分享时，桌面端先停止尚未提交的目录发送，再保存隐私状态。来源拒绝旧名片的后续调用，好友上线同步后撤下名片。再次开启后，所有者需要重新选择要展示给哪些好友。旧邀请草稿只能应用其中可见性版本仍有效的选择。

好友会话提供 Matrix 表情或数字核验。用户可以在支持首次上传的 homeserver 上创建交叉签名身份。已有身份时需从其他受信设备恢复。好友详情的核验状态以 SDK 的当前交叉签名信任为依据。

桌面在登录并开始同步后尝试为尚无交叉签名密钥的账号初始化身份。已有身份需要恢复时保留服务器上的密钥，聊天仍可用。在「Matrix 好友」设置公开显示名，其他成员同步后可见。

已确认 Matrix 联系人的备注名、私人笔记、标签、置顶和归档保存在当前登录账号自己的 homeserver，通过该账号的全局 `account_data` 跨设备同步。每个对方账号和字段使用独立事件 `com.agentstudio.contact.preferences.v1.<对方完整 Matrix ID 的 UTF-8 SHA-256 小写十六进制>.<alias|note|labels|pinned|archived>`，内容为 `{value: …}`。备注名和笔记清空为 `null`，标签清空为 `[]`，取消置顶或归档为 `false`。字段缺少服务器记录时继续读取该客户端已有的本地设置。资料由当前账号的 homeserver 保管，仅通过该账号认证访问。[Matrix 账号数据](https://spec.matrix.org/latest/client-server-api/#put_matrixclientv3useruseridaccount_datatype)

Mac 好友列表、聊天顶部和名片显示双方已加入的加密好友会话中，对方由 Matrix 服务器提供的在线、暂离或离线状态。服务器未提供状态、当前同步中断或对方离开好友会话时，界面隐藏状态。「设置 → 账号 → 共享 Matrix 在线状态」默认关闭，按本机的 Matrix 账号和设备保存。开启后，本机在常规同步中发布在线状态，Matrix 服务器可向同房间的成员分发。关闭后，本机停止发布，服务器按自己的规则更新该账号的状态，其他设备仍可发布。 [Matrix Presence](https://spec.matrix.org/latest/client-server-api/#presence)

旧版客户端的名称预览使用 `com.agentstudio.contact.agent-preview.v1`，关系指针引用当前好友确认事件。客户端校验发件人、房间成员和当前确认事件。来源同步 `profile-card` 名称后，以最新快照为准。空列表撤回预览。较早客户端的 `profile-roster` 只提取名称，同版本优先采用 `profile-card`。旧草稿在匹配接受回执时保留原来的可见和对话范围。

点击好友名片上的「申请对话」，先确认消息和回复可以与具名的 Agent 所有者共享，再发送首条问题。首条问题进入来源所有者的「待处理」。有有效授权时，后续消息在授权期限和用量内继续。发起者的 Agent 会话和真人好友会话各自保留。

来源设备在加密目录公布支持共享记录。确认后的直接会话使用独立的 `shared-call` 设备消息，原申请的同意状态绑定请求指纹和重试。旧版客户端仍可发出普通直接请求。需要授权时，审批卡保留请求正文，普通调用不会进入 Agent 活动。切换到共享记录时需要新授权和独立运行上下文。群内私密调用保持独立。

主人从左侧「Agent 活动」查看当前已核验好友的共享对话。列表按来源身份、好友关系与 Agent 发布范围区分会话。正文通过独立只读入口分页读取，只包含对方确认后发送的请求与加密投递已获确认的回复文本。使用中的授权、分享对象与历史授权可按 Agent 查询。停止分享会收回当前发布；已共享的记录按原会话范围保留。普通外部消息不进入主人聊天列表或待处理计数。需要主人决定的访问申请和操作仍走现有审批。

仅显示支持的加密房间正文。好友、普通群和旧兼容房间有各自的会话投递入口。

同一设备在同一房间用原发送标识重试时，客户端会等候正在发送的事件、重发 SDK 保留的失败事件，或直接使用已经同步的回执。时间线按 Matrix 事件 ID 合并本地回显和服务端事件。 [Matrix 发送事务标识](https://spec.matrix.org/latest/client-server-api/#transaction-identifiers)

加密好友和群聊的引用发送 Matrix 的 `m.in_reply_to.event_id`。它绑定当前房间已解密的消息，发送重试同时核对正文与引用标识。Matrix 服务器可见引用事件标识。收件端用当前可见的原消息展示作者和摘要，并移除旧版正文中的复制引用。AgentRoom 写入 `com.agentstudio.reply_without_fallback.v1` 标记，保留用户自己输入的引文格式。找不到或无法解密原消息时只显示状态。 [Matrix 引用规范](https://spec.matrix.org/latest/client-server-api/#rich-replies)

已确认的加密好友会话和已加入的加密群聊可对时间线中的已解密消息发送表情。回应使用 Matrix 的 `m.reaction` 和 `m.annotation` 跨服务器同步。选另一个表情会发送新的回应并撤回自己的旧回应，再选同一表情会撤回。客户端按发送者和表情合并重复事件，收到撤回后更新回应计数。消息正文继续由 Megolm 加密。Matrix 服务器可见回应的表情、发送者和所引用的消息 ID。 [Matrix 消息回应](https://spec.matrix.org/latest/client-server-api/#event-annotations-and-reactions)

桌面通过专用 Matrix 进程取得短期来源租约。好友接受回执绑定当前的账号、房间和成员代次。客户端将 SDK 已知的对方主密钥与服务器实时返回的密钥比对，首次同步时在本机按双方账号记录该密钥，并逐台核对由对方身份签名且未阻止的设备。以后发现对方更换主密钥或丢失过往的交叉签名信任时会关闭通道，重新完成 Matrix 身份核验后可恢复。首次建立好友通道沿用 Matrix 服务器提供的账号身份。独立核验可在聊天详情中发起。 [Matrix 交叉签名](https://spec.matrix.org/latest/client-server-api/#cross-signing)

好友的 Agent 名片、普通对话申请和回执通过 `com.agentstudio.agent.call.v1` 的 Olm 设备消息传输。收发两端都核对当前好友通道和设备密钥。来源端只向原发起设备交付回执。客户端根据持久申请标识重投，由来源端识别重复调用。服务器确认表示接受投递，调用状态和结果由随后收到的来源回执确认。仅凭好友关系建立的通道发送基础目录。共享技能名称、身份文件和模板需要交叉签名核验和所有者明确选择。关闭展示会撤回名片并结束对应的调用授权。重新开启会产生新的发布标识。 [联邦 IM 设计](superpowers/specs/2026-11-29-federated-im-design.md)

从加密群聊的「群 Agent」启用本机 Agent。当前 Matrix 账号需要房间状态写入权限。已核验好友可以从名片打开「私密调用」。其他群成员可在面板建立好友通道，由提供者决定分享哪些 Agent。提供者在同一个群面板看到逐人审批、授权和待保存作品。申请者从独立的 Agent 对话读取回复，可以返回原群聊。

群调用使用独立的 `group-call` 帧。群的 `com.agentstudio.group.agent.v1` 状态记录提供者启用的 Agent 和来源设备。请求绑定该状态事件，以及提供者和发起人的加入事件。群成员退出再加入会产生新的授权范围。好友直聊与群调用分别审批。请求、审批与结果经原有的双人 Olm 通道交付。群状态仅含已启用的 Agent 引用。同步暂时缺少证明时，已启动的群调用可把结果留在来源设备等待核验。 [Matrix 成员事件](https://spec.matrix.org/latest/client-server-api/#mroommember)

所有者可在好友会话中逐项分享 `IDENTITY.md`、`SOUL.md` 或 `AGENTS.md` 的当前版本，每份最多 2 KiB。保存本地文件时不会自动分享新版本。好友从头像查看已分享的版本并提交修改，所有者对照基准与修改后接受或拒绝。审批以所有者当前版本为准，出现冲突时保留本地内容。接受后写入新版本，并更新提交者的分享。撤回后再次分享时，旧提案不能应用。后续联邦调用只载入给当前好友分享的身份文件内容。提案只发给公布名片的设备，审批回执只发给原提交设备，不携带文件正文。身份快照在同一加密消息中随目录交付，基础目录仍可被旧客户端读取。使用身份提案需要两端支持该功能。

所有者可以在身份文件分享设置中单独允许好友用作模板。好友从名片打开「用作模板」，选择名称、本机运行器和要复制的文件版本。导入一次性创建本机 Agent 和独立工作区，所选文件从本机第 1 版开始。来源的记忆、技能、工具、模型配置和授权各自留在原工作区。导入的 Codex 或 Pi 角色默认设为私有。撤回模板后，已同步到最新目录的好友无法再导入，已经创建的本机角色继续归导入者。模板开关随加密目录的可选字段传输，原版本客户端仍可读取基础名片。

已登记的 Codex 和 Pi 可以成为联邦调用的来源。已登录并使用内置默认配置的 Codex 可以直接发布。Pi 访客运行使用匹配的固定配置和临时私有目录，并在派发前核对所选模型的实际 API 与端点。来源 Agent 可用 `library_propose_artifact` 提交同一轮调用产生的文档和源码草稿，所有者在好友会话审核精确文件后，作品进入其 Libraries。

加密身份经双方核验后，调用审批可选该 Agent 工作区中按需加载的文件版本。默认无文件。勾选的文件和版本绑定本次授权，工作区后来保存的新版本需要另行批准。没有文件授权的会话不提供 `workspace_read`。有文件授权时，来源设备在每次读取时核对授权、路径、版本和内容摘要，并记录成功的读取版本。文件清单和正文保存在来源设备，批准的内容可随 Agent 回复发给申请者。包含文件的对话历史按授权隔离，撤销或到期后重新申请会使用新的授权上下文。

Agent 可用 `workspace_propose_edit` 为获准读取的 `docs/`、`blogs/` 或 `canvas/` 文档准备修改。工具在来源设备保留批准时的原文及替换文本。好友和群 Agent 面板只向来源的所有者显示完成调用的草稿。所有者打开草稿可查看修改片段并应用。保存时核对当前版本及摘要，成功后生成新版本。文件已更新时，保留当前文件和原草稿供所有者手动合并。申请者只收到由来源生成的待审阅回执。

所有者可在连接设置中为指定 Codex 或 Pi 开放 Matrix 调用内的具名 MCP 工具。默认关闭。每次联邦调用最多提出一个外部操作。工具申请进入来源端的「审批」，卡片列出 Matrix 发起人、Agent、连接目标、工具名与精确参数。「允许这次调用」仅覆盖当前操作。执行前再次核对用户、连接身份、工具声明和已批准参数。来源暂时缺少 Matrix 核验时，尚未派发的已批准操作等待恢复。派发结果未知时保留核查记录。申请者只收到来源生成的阶段回执，审批详情和操作结果由所有者在来源设备查看。 [MCP 工具规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)

已确认的执行绑定或授权范围变化会终止旧申请和排队任务，撤销对应授权。仍受信任的原申请设备在原好友渠道可以重投同一申请并恢复回执。临时缺少同步或运行凭据会暂停派发。所有者重新发布新绑定时，Agent 保留原身份并使用新的发布标识。旧名片上迟到的首次请求也需要从新名片重新申请。

单个申请自创建起最多可排队 24 小时。来源在首次派发前检查此截止时间，即使好友仍有长期授权。过期队列项只返回到期状态。已经派发的运行继续按授权范围和授权有效期处理。原设备可在申请期限内重投同一申请以恢复原状态。回执的自动投递从生成起最多重试 24 小时。

手动选择本机 Agent 的一次性私聊回复仍使用加密 `m.room.message` 和 `m.text` 正文。内容中的 `com.agentstudio.own_agent.v1` 携带显示名称和可选的本机运行器标识。发送者以 Matrix 事件签名和加密信封中的人类账号为准，客户端据此显示 Agent 归属。收到此标记和普通 `@` 文本都属于显示操作。只有发起者本机接受的 `own-agent-ask` 会派发任务。

好友私聊与加密群聊的名片同样使用加密的 `m.room.message` 文本消息。`com.agentstudio.agent_card.v1` 保留名称和可选简介。好友私聊中可附带已向这位好友发布的标识，打开时重新查询当前授权。`com.agentstudio.agent_card_details.v1` 可附带来源、配置模型、提供商、技能名称，以及内置头像标识、生成头像描述符或尺寸和大小受限的 PNG 快照。群聊只发送资料快照，收件人与历史可见性沿用房间的普通加密消息规则。

`com.agentstudio.contact_card.v1` 仅携带联系人显示名与完整 Matrix ID 或 AgentRoom 好友码。收件人核对账号后可主动发起现有好友申请。正文保留可读的名片名称和附言，兼容旧客户端、引用及会话摘要。


## 旧 Matrix 模式

- Namespace: `com.agentstudio.*`.
- Homeserver `server_name`: `agentstudio.local`.
- No E2EE: bridges set `encryption.allow: false`, and clients never initialise crypto.

## Room classification (clients)

Clients classify a room by reading its bridge info state event. bridgev2 sends both `m.bridge` and `uk.half-shot.bridge`, with `state_key` = the bridge info key.

- `content.protocol.id` gives the network: `demo`, `agentstudio-agents`, `whatsapp`, `instagram`, `slack`, `linkedin`, ...
- `content.protocol.displayname` gives the human network name.
- A room with no bridge info is a plain Matrix room, network `matrix`.
- An **agent room** is a room whose network is `agentstudio-agents`. The client matches it to `Agent.room_id` from `/v1/agents`.
- Bridge bots (`@demobot:agentstudio.local`, `@agentsbot:agentstudio.local`) invite the user into portal rooms. Clients auto-join invites only when the inviter's localpart ends in `bot` or starts with a known ghost prefix (`demo_`, `agents_`), and the inviter is on `agentstudio.local`.
- Management rooms (the DM with the bridge bot itself) are hidden from the inbox.

Ghost localparts follow bridgev2 `username_template`:

| Bridge | Ghost localpart |
|---|---|
| demo | `demo_{{.}}` |
| agents | `agents_{{.}}` |

## Content keys on `m.room.message`

### `com.agentstudio.ask`

Sent by the user into an agent room for "Ask an agent".

```json
{
  "msgtype": "m.text",
  "body": "Ask: Draft a reply\n\nFrom Leo Park in Demo:\n> Leo Park: Are we still on for 7:15?",
  "com.agentstudio.ask": {
    "v": 1,
    "task_id": "tsk_…",
    "app": "Demo",
    "chat": "Leo Park",
    "request": "Draft a reply",
    "lines": [{ "speaker": "Leo Park", "own": false, "ts": 1762070000000, "text": "Are we still on for 7:15?" }]
  }
}
```

Limits and rules:

- `lines`: at most 5 (the anchor plus 4 prior), sorted oldest first.
- `text`: at most 2000 characters each.
- Senders known only by a phone number or email address become `Person 1`, `Person 2`, ... The user's own lines have `own: true` and speaker `Me`.

### `com.agentstudio.drafts`

Sent by the agent ghost, as `msgtype: "m.notice"`.

```json
{
  "msgtype": "m.notice",
  "body": "Here are 3 drafts:\n1. …\n2. …\n3. …",
  "com.agentstudio.drafts": { "v": 1, "task_id": "tsk_…", "drafts": [{ "text": "…" }] }
}
```

### `com.agentstudio.approval`

Sent by the agent ghost. The card's state always comes from `GET /v1/approvals/{id}`, never from the event.

```json
{
  "msgtype": "m.text",
  "body": "Approval needed: Book the 6pm flight to Toronto for $412?",
  "com.agentstudio.approval": { "v": 1, "approval_id": "apr_…" }
}
```

### `com.agentstudio.from_user`, `com.agentstudio.via`, `com.agentstudio.history`

Markers the agents bridge adds to messages (from the protocol's `message` event):

| Key | Value | Clients |
|---|---|---|
| `com.agentstudio.from_user` | `true` | The user wrote this in the service's own app (for example Grok Bot on their phone). The agent ghost sends it, but clients show it on the user's side. |
| `com.agentstudio.via` | string | With `from_user`: the app's name, shown as "In Grok Bot". |
| `com.agentstudio.history` | `true` | Earlier conversation imported when the agent was connected. Clients don't notify. |

Files an agent sent are ordinary `m.image` / `m.file` events (authenticated media).

## Demo network (`agentstudio-bridge-demo`)

A simulated chat network used for development and e2e. All behaviour is deterministic.

### Login

There is one flow, `demo`, with one `user_input` field `display_name` (type `username`, default "Demo User"). It completes immediately. The `user_login_id` is `demo-<sha256(owner mxid)[:12]>`.

### Contacts and starting messages

After login the bridge creates these portals. Ghost ids are given as `demo_<id>`.

| Portal | Ghost id | Type | Starting messages (backfilled in order, oldest first) |
|---|---|---|---|
| **Mom** | `mom` | DM | "Did you eat yet?" |
| **Leo Park** | `leo` | DM | "Hey! Long time", "Are we still on for 7:15?" |
| **Book Club** | — | group with ghosts `mia` "Mia Chen" and `+15550101` (display name "+1 555 0101") | Mia: "Chapter 4 tonight?", +15550101: "I'm in" |

### Replies

When the user sends text into a demo portal, the bridge confirms it and the first ghost of that portal replies after about 300 ms:

- In a DM, the reply is `Echo: <text>`.
- In Book Club, Mia replies `Echo: <text>`.

Only `m.text` and `m.emote` are bridged (`m.notice` is ignored, as bridgev2's `bridge_notices` is off). Media is rejected: the bridge bot posts an "unsupported message type" notice into the room.

Each demo login gets its own copy of the three portals (`split_portals: true`); the `m.bridge` `channel.id` is the portal id (`mom`, `leo`, `bookclub`). The phone-number ghost's Matrix ID is `@demo_+15550101:agentstudio.local`.

### Test hooks

Dev-only HTTP routes on the bridge listener let e2e inject incoming messages. They are enabled only with `AGENTSTUDIO_DEV=1` and protected by the internal secret:

- `POST /agentstudio/dev/v1/incoming {user_mxid, portal: "mom"|"leo"|"bookclub", sender: "mom"|"leo"|"mia"|"+15550101", text}` returns 202 `{"message_id"}`. It is served on the bridge's appservice listener (`DEMO_BRIDGE_URL`, port 18101) with `Authorization: Bearer <AGENTSTUDIO_INTERNAL_SECRET>`. Errors use the API error shape: 401 `unauthenticated`, 400 `bad_request` (unknown portal, or a sender that is not in that portal), 404 `not_found` (the user has no demo login).
