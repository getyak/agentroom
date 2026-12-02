# AgentRoom 跨端 Messenger 设计

用户在 Mac、iPhone 和 Web 可用同一账号继续找人、聊天和处理当前设备获准操作的请求。会话列表可汇集多个来源。每条会话都有确定的消息权威、收件范围和发送目标，点击名片、通知或审批都回到原记录。

## 现状与交付顺序

以 `main` 的 `4a955b8` 为基线。三端可在同一个 Friends 服务使用同一验证账号，读取同一名片、关系和文字私聊或群。Mac 已支持托管及自建 Matrix、加密好友房和联邦 Agent 调用。iPhone 以独立 Matrix 密码会话读取已加入的标准加密房间，另可经配对设备使用工作区 Agent。Web 有独立的 Friends 工作区、获准远程 Agent 和配对运行器。各端能力和发布证据分别记录。 [Friends](friends.md) · [联邦会话](../matrix-events.md) · [iPhone](../../apps/ios/README.md) · [Web 工作区](web-workspace.md)

| 顺序 | 交付范围 | 放行条件 |
| --- | --- | --- |
| 1 | Friends 真人群消息推送及 iPhone 安全打开 | 消息、修订号与推送记录同事务提交。新旧客户端、重启补投、退出群、切账号和失效设备通过验证。 |
| 2 | 三端 Friends 前台同步、会话历史与个人已读 | 同账号多端在重连和并发时收敛，私信和群按权限补齐历史，已读跟随账号。 |
| 3 | iPhone 托管 Matrix、加密好友房和群；随后接入 Web | 两个实际 homeserver 可离线补同步，新增与移除设备、密钥恢复和历史可见性通过验收。 |
| 4 | 按客户端逐步开放 Agent 名片、调用、审批和运行活动 | 原执行端核验授权与版本，撤销、重试、停止和回执在三端的含义一致。 |

## 账号、工作区与多服务器

| 对象 | 权威与命名范围 |
| --- | --- |
| Friends 账号和真人会话 | `(Friends HTTPS origin, 名片码)`；私聊以双方名片码、群以群 ID 寻址。邮箱用于该服务内验证和绑定，Apple 中继按独立邮箱处理。 |
| Matrix 身份和房间 | 完整 MXID、受信 homeserver URL、Matrix 设备 ID；时间线由房间 ID 与事件 ID 寻址。托管绑定以 Friends 账号为入口，已有自建账号显式连接。 |
| 私有工作区与 Agent | `(来源工作区 ID, 对象 ID)`；工作区保管聊天、运行配置、作品和授权。使用配对证明访问已开放的对象，跨服务器连接按原来源鉴权。 |

官方发行配置统一预设同一个 Friends HTTPS 源站，自建部署仍可指定自己的源站。客户端按账号、来源和会话保存缓存、游标及待发项，切换后清空当前投影并取消旧请求。链接、通知、草稿及搜索结果携带原来源，遇到账号或源站不匹配时显示对应入口。设备页分别管理 Friends 会话、Matrix 设备和工作区配对，撤销操作读回原服务结果。Mac 使用系统安全存储或私有 vault，iPhone 使用 Keychain，Web Friends 使用同源 HttpOnly Cookie。浏览器 Matrix 使用自己的加密设备和客户端密钥存储，分别校验源站、CORS、会话和本地数据边界。 [数据所有权](../architecture.md#数据所有权) · [配对 API](../api.md#iphone-companion) · [Matrix 客户端发现](https://spec.matrix.org/latest/client-server-api/#server-discovery) · [Matrix 浏览器客户端](https://spec.matrix.org/latest/client-server-api/#web-browser-clients)

Friends 自建实例各自持有账号和关系。跨服务器聊天走 Matrix 联邦，账号仍连接自己的 homeserver，恢复后用同步游标和历史分页补齐。新 Matrix 房间采用邀请制、Megolm 和 `joined` 历史范围。每个设备独立核验，历史用加密密钥备份或受支持的安全导入恢复，密钥缺失时清楚地显示未能解密。账号绑定、取得凭据与能处理加密好友邀请分别确认。在 iPhone 能核对邀请、成员和接受回执前，托管登录仅可用于支持的房间。交叉签名身份变化时暂停依赖该身份的 Agent 调用，待重新核验。已有 Friends 和 Matrix 会话各循原路线，迁移时显式开启新会话。 [现有联邦约定](../matrix-events.md#个人模式的联邦会话) · [联邦补取](https://spec.matrix.org/latest/server-server-api/#backfilling-and-retrieving-missing-events) · [历史可见性](https://spec.matrix.org/latest/client-server-api/#room-history-visibility) · [端到端加密](https://spec.matrix.org/latest/client-server-api/#end-to-end-encryption)

## 时间线、已读与漫游

Friends 前台在每个有效会话内合并订阅 `watch`，拿到新修订号后读回账户快照及当前相关聊天。断线、限流和旧服务走退避和轮询回退，恢复时按服务端快照继续。读取、重试和通知打开均核对当前会话，快照成功时才推进游标。聊天详情读取失败时保留待刷新状态，下一次心跳可以补读。Matrix 由客户端 SDK 管理 `/sync`、历史分页和事件去重，配对来源独立刷新。

Friends 计划以服务器可见序号保存每账号、每会话的个人已读边界，提交时校验成员权限和目标事件，只向前推进。客户端在正文进入前台可视区域后提交，搜索结果和收到通知只改变展示。历史分页使用稳定游标并遵守加入有效范围，迟到设备恢复后合并权威已读与当前发送状态。Matrix 先用 `m.read.private` 同步个人已读。漫游优先覆盖服务端历史、已读和显式置顶或静音，草稿和私有备注待独立同步契约。 [Friends 修订号](friends.md#实时投递和好友群) · [Matrix 同步](https://spec.matrix.org/latest/client-server-api/#get_matrixclientv3sync) · [Matrix 私人已读](https://spec.matrix.org/latest/client-server-api/#private-read-receipts)

时间线投影使用稳定消息 ID、作者身份、内容类型和服务端回执。先统一文本和引用，再按能力开放表情、媒体、Agent 名片及运行回执。引用和表情只指向当前会话的可见消息。媒体沿用来源的上传、下载和加密规则。扩展事件携带版本，旧端显示可读文本或「此消息类型暂不支持」，收到名片、提及和引用只产生展示。发送复用同一路线的幂等键，确认后用服务端事件 ID 合并本地回显。 [现有媒体与消息 API](../api.md#matrix-chat-attachments) · [Matrix 事务标识](https://spec.matrix.org/latest/client-server-api/#transaction-identifiers) · [Matrix 消息事件](https://spec.matrix.org/latest/client-server-api/#mroommessage-msgtypes)

## 联系人、Agent 名片与审批

联系人卡片用稳定身份展示名称、账号所在服务器和关系状态。关注、互关、好友、群成员和加密身份核验各有状态。加好友接受或撤回由关系权威处理。好友关系撤销后，依赖它的调用授权随之失效。联系人备注按本人账号保存。Agent 名片另列所有者、用途、可调用范围和来源状态，引用稳定 Agent 身份与发布代际。依受众读取，撤回后停止新调用。

| 发送目标 | 路线和授权 |
| --- | --- |
| 真人私聊或群 | 用户选择的 Friends 或 Matrix 会话，按接收方关系或群成员身份验证。 |
| 我的 Agent | 原工作区或获准远端执行节点，iPhone 使用配对来源。一次性请 Agent 帮写时，发送目标仍由用户确认。 |
| 好友的 Agent | 明确选中名片和发布版本，首条请求进入来源方审批。群调用还要验证房间启用状态和当前成员证明，结果按授权回到对应会话。 |

审批列表投影各来源的待处理、已发出和历史。详情展示发起身份、来源、时限、允许的文件版本或具名操作。批准绑定来源请求、版本和幂等键，经原权威写回。Agent 来源在派发、读取资源和交付结果时重核授权。界面分别显示等待决定、已批准、运行、失败、撤销和结果待核查。未获操作权限的设备提供打开原端的入口。 [联邦调用设计](../superpowers/specs/2026-11-29-federated-im-design.md#5-调用与审批) · [审批中心](approval-center.md) · [名片访客授权](friends.md#agent-名片和访客对话)

## 三端界面与通知

Mac 保留会话列表和时间线并排，联系人或授权详情按需展开。iPhone 以前台原生列表和单页详情为主，保留返回到原会话及草稿。Web 宽屏并排、窄屏单列，URL 恢复当前会话和账号校验。发送栏集中展示真人、我的 Agent 或好友 Agent 目标。每端用文本标注离线、待核验、加密及待审批状态，支持键盘焦点顺序、VoiceOver、动态字号、对比度和减少动态效果。新消息及刷新保留正在输入的位置，避免抢焦点。 [客户端契约](../clients.md) · [Apple 无障碍设计](https://developer.apple.com/design/human-interface-guidelines/accessibility)

首批推送覆盖 Friends 人类成员提交的群消息。发送方以外、当时已加入且可见消息的成员进入事务发件箱，按事件和接收账号去重，按有效设备会话保存投递。提交后异步发送并有限重试，发送前复核群成员、设备和会话。新 iPhone 取得系统许可后按设备声明支持群推送，旧设备登记继续接收原有类型。通知负载只带通用提示、类型和打开所需标识。点击后 iPhone 重新读取当前账号的群详情并核对加入状态，再进入原会话。APNs 是尽力投递，遗漏或乱序由前台同步收敛。 [Friends 推送配置](../../apps/ios/README.md#signed-links-and-push) · [APNs 请求](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns) · [通知负载](https://developer.apple.com/documentation/usernotifications/generating-a-remote-notification)

后续 ActivityKit 限用户主动发起、可追踪的 Agent 运行。只呈现通用进度和去原会话的入口，超时标记过期，停止或完成时结束。每项活动独立使用可轮换更新令牌，权限关闭、设备注销和任务结束时回收。审批仍在 App 中验权后操作。 [ActivityKit 推送契约](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications)

## 上线门槛

服务端验证事务回滚、重复发送、进程重启、成员退出、会话撤销和新旧客户端共存。浏览器和模拟器验收实际点击路径、切账号及离线恢复。APNs 另在授权真机用对应签名和环境验证系统展示及点击。联邦验收使用两台 homeserver 和已核验设备，覆盖双向送达、离线补取、历史恢复与权限撤销。发布分别核对 Mac 签名与旧版升级、iOS 签名构建与 TestFlight、Web 生产入口及受控账号。上线先灰度，记录消息提交与更新延迟、发件箱积压和最老记录、APNs 结果、同步失败及撤销拒绝计数。日志仅留脱敏状态和必要计数。备份验证 Friends SQLite、homeserver 数据和密钥的隔离恢复，回滚能停新能力并继续读取已提交消息。 [测试约定](testing.md) · [分发与验收口径](../roadmap.md#交付口径)
