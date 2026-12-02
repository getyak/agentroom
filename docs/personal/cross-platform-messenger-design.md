# AgentRoom 跨端 Messenger 设计

用户在 Mac、iPhone 和 Web 可用同一账号继续找人、聊天和处理当前设备获准操作的请求。会话列表可汇集多个来源。每条会话都有确定的消息权威、收件范围和发送目标，点击名片、通知或审批都回到原记录。

## 现状与交付顺序

三端可在同一 Friends 服务使用同一验证账号，同步名片、关系、未读及文字私聊或群。Mac 已支持托管及自建 Matrix、加密好友房和联邦 Agent 调用。iPhone 可独立登录 Matrix，在已加入的标准加密房间读写文字、恢复历史，并识别验证过的加密图片类型。配对 Mac 可提供自有 Agent 聊天、审批以及指定运行的前台活动。Web 有 Friends 工作区和定向 Agent 邀请，也可使用获准的远程 Agent、配对运行器与工作区 Agent。已互加且验证身份的 Friends 私聊可按部署能力在三端发送 JPEG 图片。 [Friends](friends.md) · [联邦会话](../matrix-events.md) · [iPhone](../../apps/ios/README.md) · [Web 工作区](web-workspace.md)

| 顺序 | 交付范围 | 放行条件 |
| --- | --- | --- |
| 1 | Friends 真人群消息推送及 iPhone 安全打开 | 消息、修订号与推送记录同事务提交。新旧客户端、重启补投、退出群、切账号和失效设备通过验证。 |
| 2 | 三端 Friends 前台同步、会话历史与个人已读 | 已读和前台修订跟随账号。历史续读按权限分页，翻页、重连、各端同时写入和更换账号均有回归覆盖。 |
| 3 | 扩大标准 Matrix 房间媒体能力，逐步接入 Mac 加密好友房 | 两个 homeserver 的同步、恢复、撤回和历史边界逐项验收。先在新接受的好友房确认凭证，随后在可信设备验收历史和只读访问。发送、接受邀请及旧房迁移分别放行。 |
| 4 | 扩大 Agent 名片、调用、审批和运行活动 | 原执行端核验授权和版本。后台活动在已签名真机核对投递、点击、令牌轮换和撤销。Web 先核对实际来源及可审批范围。 |

## 账号、工作区与多服务器

| 对象 | 权威与命名范围 |
| --- | --- |
| Friends 账号和真人会话 | `(Friends HTTPS origin, 名片码)`；私聊以双方名片码、群以群 ID 寻址。邮箱用于该服务内验证和绑定，Apple 中继按独立邮箱处理。 |
| Matrix 身份和房间 | 完整 MXID、受信 homeserver URL、Matrix 设备 ID；时间线由房间 ID 与事件 ID 寻址。托管绑定以 Friends 账号为入口，已有自建账号显式连接。 |
| 私有工作区与 Agent | `(来源工作区 ID, 对象 ID)`；工作区保管聊天、运行配置、作品和授权。使用配对证明访问已开放的对象，跨服务器连接按原来源鉴权。 |

官方发行配置统一预设同一个 Friends HTTPS 源站，自建部署仍可指定自己的源站。客户端按账号、来源和会话保存缓存、游标及待发项，切换后清空当前投影并取消旧请求。链接、通知、草稿及搜索结果携带原来源，遇到账号或源站不匹配时显示对应入口。设备页分别管理 Friends 会话、Matrix 设备和工作区配对，撤销操作读回原服务结果。Mac 使用系统安全存储或私有 vault，iPhone 使用 Keychain，Web Friends 使用同源 HttpOnly Cookie。浏览器 Matrix 使用自己的加密设备和客户端密钥存储，分别校验源站、CORS、会话和本地数据边界。 [数据所有权](../architecture.md#数据所有权) · [配对 API](../api.md#iphone-companion) · [Matrix 客户端发现](https://spec.matrix.org/latest/client-server-api/#server-discovery) · [Matrix 浏览器客户端](https://spec.matrix.org/latest/client-server-api/#web-browser-clients)

Friends 自建实例各自持有账号和关系。跨服务器聊天走 Matrix 联邦，账号仍连接自己的 homeserver，恢复后用同步游标和历史分页补齐。新 Matrix 房间采用邀请制、Megolm 和 `joined` 历史范围。每个设备独立核验，历史用加密密钥备份或受支持的安全导入恢复，密钥缺失时清楚地显示未能解密。账号绑定、取得凭据与能处理加密好友邀请分别确认。在 iPhone 能核对邀请、成员和接受回执前，托管登录仅可用于支持的房间。交叉签名身份变化时暂停依赖该身份的 Agent 调用，待重新核验。已有 Friends 和 Matrix 会话各循原路线，迁移时显式开启新会话。 [现有联邦约定](../matrix-events.md#个人模式的联邦会话) · [联邦补取](https://spec.matrix.org/latest/server-server-api/#backfilling-and-retrieving-missing-events) · [历史可见性](https://spec.matrix.org/latest/client-server-api/#room-history-visibility) · [端到端加密](https://spec.matrix.org/latest/client-server-api/#end-to-end-encryption)

### 现有 Mac 加密好友房

只有在房间内解密并复核的事件才可证明联系人接受。账号数据里的事件 ID 用于定位。用两台隔离 Synapse 和原版 MatrixRustSDK 26.11.23 的 macOS 组件实测，旧自定义事件在按 ID 定位的时间线中缺席，标准加密 `m.notice` 则在实时及按 ID 定位的时间线上均有可读的类型与完整扩展。同内容的明文事件可识别并排除。原生发布仍需验收 iPhone 端的历史密钥恢复、设备信任和切账号。 [SDK 版本](https://github.com/matrix-org/matrix-rust-components-swift/releases/tag/26.11.23) · [Matrix 通知型事件](https://spec.matrix.org/v1.19/client-server-api/#mnotice)

先由接受邀请的 Mac 验证并保存原加密回执，再在同一房间发布一条标准加密通知。版本化扩展绑定该回执、原邀请、双方加入事件、双方 MXID 和房间 ID。通知正文只描述接受动作。发布使用由原回执确定的事务 ID，失败后按有限次数重试。接收账户可在自己的房间账号数据中定位该通知，初版从这个账户打开。 [房间账号数据](https://spec.matrix.org/v1.19/client-server-api/#put_matrixclientv3useruseridroomsroomidaccount_datatype) · [事务标识](https://spec.matrix.org/v1.19/client-server-api/#transaction-identifiers)

读端按当前账号、房间和两个事件 ID 向原 homeserver 取证。房间须保持仅邀请加入、加入后历史可见、Megolm 加密和原两人范围。接收方须是加密通知及原回执的确切作者。读端核对原回执未撤回，当前成员事件能追溯到凭证中的加入与邀请，并在解密后再次核对房间状态。成员增减、重新加入、事件编辑或撤回、账号切换、密钥缺失及证据超时均收起受保护内容。浏览先开放只读核验，后续读消息或发送各自验收。

旧房延续原回执规则。后续可让接受邀请的账号逐房生成兼容通知。若需要直接读取已有自定义回执，可评估由固定版本 SwiftPM 提供的窄接口，只投影 Rust `TimelineEventKind::Decrypted` 中证实的事件。需换对话时由用户明确创建新房，原对话继续保留。独立 Web 先支持标准加密房间，每个浏览器作为独立 Matrix 设备连接所选服务器。 [现有事件接口](https://github.com/matrix-org/matrix-rust-sdk/blob/f4a94ad6141846f9ddaa8be5117260d1311196b9/bindings/matrix-sdk-ffi/src/room/mod.rs#L1431)

## 时间线、已读与漫游

Friends 前台在每个有效会话内合并订阅 `watch`，拿到新修订号后读回账户快照及当前相关聊天。断线、限流和旧服务走退避和轮询回退，恢复时按服务端快照继续。读取、重试和通知打开均核对当前会话，快照成功时才推进游标。聊天详情读取失败时保留待刷新状态，下一次心跳可以补读。Matrix 由客户端 SDK 管理 `/sync`、历史分页和事件去重，配对来源独立刷新。

Friends 用服务器写入顺序保存每账号、每会话的个人已读边界。提交时校验成员权限和目标事件，只向前推进。客户端在最新正文进入前台可视区域后提交，搜索结果、旧历史和收到通知只改变展示。历史续读以当前可见消息 ID 分页，群另核对加入范围和 Agent 原消息的可见性。收到新页时以未移位的可见消息作锚点，滚回最新后再推进已读。快照在断线后出现断层时，从最新可信窗口向过去补取。Matrix 的个人已读沿用 `m.read.private`。 [Friends 修订号](friends.md#实时投递和好友群) · [Matrix 同步](https://spec.matrix.org/latest/client-server-api/#get_matrixclientv3sync) · [Matrix 私人已读](https://spec.matrix.org/latest/client-server-api/#private-read-receipts)

时间线投影使用稳定消息 ID、作者身份、内容类型和服务端回执。先统一文本和引用，再按能力开放表情、媒体、Agent 名片及运行回执。引用和表情只指向当前会话的可见消息。媒体沿用来源的上传、下载和加密规则。扩展事件携带版本，旧端显示可读文本或「此消息类型暂不支持」，收到名片、提及和引用只产生展示。发送复用同一路线的幂等键，确认后用服务端事件 ID 合并本地回显。 [现有媒体与消息 API](../api.md#matrix-chat-attachments) · [Matrix 事务标识](https://spec.matrix.org/latest/client-server-api/#transaction-identifiers) · [Matrix 消息事件](https://spec.matrix.org/latest/client-server-api/#mroommessage-msgtypes)

| 内容扩展 | 发送、读取与降级 |
| --- | --- |
| 文字、引用、回应 | 使用原会话的稳定消息身份。引用只显示已获准读取的正文摘要，旧端显示文字占位。撤回传达变更并清理关联预览。 |
| 照片和语音 | Friends 上传先限制尺寸和体积，向允许的对话参与者返回受授权的描述符。Matrix 媒体保留加密描述符，设备在用户打开时限量下载、校验密文和解码边界，再展示对应媒体。 |
| 通用文件与 Agent 结果 | 聊天项展示文件名、体积和来源。打开前再次核对账号和当前权限。Agent 只接收用户明确选中的输入。执行端核对获准上传的文件和版本，结果回到原运行和会话。 |
| 名片、邀请和审批回执 | 名片携带来源和发布版本，审批携带原请求和决定版本。用户在详情明确选择后提交命令。旧端展示可读的来源和打开入口。 |

## 联系人、Agent 名片与审批

联系人卡片用稳定身份展示名称、账号所在服务器和关系状态。关注、互关、好友、群成员和加密身份核验各有状态。加好友接受或撤回由关系权威处理。好友关系撤销后，依赖它的调用授权随之失效。联系人备注按本人账号保存。Agent 名片另列所有者、用途、可调用范围和来源状态，引用稳定 Agent 身份与发布代际。依受众读取，撤回后停止新调用。

| 发送目标 | 路线和授权 |
| --- | --- |
| 真人私聊或群 | 用户选择的 Friends 或 Matrix 会话，按接收方关系或群成员身份验证。 |
| 我的 Agent | 原工作区或获准远端执行节点，iPhone 使用配对来源。一次性请 Agent 帮写时，发送目标仍由用户确认。 |
| 好友的 Agent | 明确选中名片和发布版本，首条请求进入来源方审批。群调用还要验证房间启用状态和当前成员证明，结果按授权回到对应会话。 |
| Agent 回复自己的主人 | 结果进入引发它的原会话，与对应运行绑定。来源保管任务和投递回执。确切归属使主人可继续追问、核对历史或在其他获准设备打开。 |
| Agent 向真人或另一个 Agent 发消息 | 原工作区显示发送对象、执行者和范围供主人确认。对方 Agent 路线另核对接收方发布和批准。授权只给具名方向、会话、作用域和时限。对方看到实际发起身份及其所属账号，运行结果保留双方对应的原会话引用。 |

审批列表投影各来源的待处理、已发出和历史。详情展示发起身份、来源、时限、允许的文件版本或具名操作。批准绑定来源请求、版本和幂等键，经原权威写回。Agent 来源在派发、读取资源和交付结果时重核授权。界面分别显示等待决定、已批准、运行、失败、撤销和结果待核查。未获操作权限的设备提供打开原端的入口。 [联邦调用设计](../superpowers/specs/2026-11-29-federated-im-design.md#5-调用与审批) · [审批中心](approval-center.md) · [名片访客授权](friends.md#agent-名片和访客对话)

Web 来源审批按两步推进。来源先明示允许浏览器查看哪些待处理摘要，浏览器会话与来源发布会话独立核验。首批只返回可公开给该浏览器的动作分类、发起 Agent、时限和确切请求标识，离线或授权撤销后收起摘要。随后为可远程处理的动作单独启用审批。每次提交绑定来源会话代际、请求版本与原选择，来源再次核对操作详情，对终端或文件权限等要求原端处理的条目给出原端入口。两个客户端并发处理同一请求时，以来源发布的一个决定回执为准。

### 人与 Agent 的跨服务器转交

首个可交付的转交方式是让用户从自有 Agent 的回复中选取正文，在对方已授权的 Agent 对话中生成草稿。沿用 Mac「作为草稿发给好友」的两步交互。草稿标明原回复和最终接收者，允许用户复核、删改并明确发送。输出、名片或提及在时间线中仍是可查看的内容。接收端按原有 Agent 调用协议和批准范围决定是否运行。 [原有消息与调用协议](../matrix-events.md#个人模式的联邦会话)

| 用户可见信息 | 绑定及权限 |
| --- | --- |
| 撰写者 | 明确区分发送的真人、生成选段的 Agent，以及该 Agent 的所属账号与来源设备。显示名称可更新，事件保留原始身份引用。 |
| 原对话 | 选段绑定当前账号、来源、会话、消息 ID 和内容摘要。会话或来源变化时收起草稿预览，用户可回到原处重新选择。 |
| 接收者 | 目标绑定已打开的原会话、对方账号、Agent 发布 ID 和来源设备。再次启用的 Agent 使用新的发布代际。跨服请求在发起设备取得当前的成员与信任证明。 |
| 内容和授权 | 用户明确选取要发送的正文。后续开放附件时，允许列表逐项显示名称、版本和接收者。接收侧审批绑定显示内容、允许资源、具名操作、作用域和有效期。 |
| 回执 | 草稿、发送、等待对方批准、正在运行与结果各有可核对的状态。队列保护同一个请求 ID 及内容；网络恢复后向原来源查询同一回执。 |

```mermaid
sequenceDiagram
    participant Owner as 发起人
    participant First as 自有 Agent 会话
    participant Peer as 对方 Agent 来源
    participant Reviewer as 对方所有者
    Owner->>First: 选择已授权读取的选段
    First-->>Owner: 显示选段和目标草稿
    Owner->>Peer: 提交核对后的内容和请求 ID
    Peer->>Reviewer: 按来源规则申请本次授权
    Reviewer-->>Peer: 记录具作用域的决定
    Peer-->>Owner: 返回原请求的状态和获准结果
```

后续若开放 Agent 主动提出接力，先创建可检查的发送建议。发起所有者批准所选内容后，才可在原通道提交同一请求。接收所有者仍可单独批准、拒绝或撤销。执行许可绑定一跳、一个发起者、一个具体目标和截止时间。每次接力填写来源运行和父请求标识。新一跳沿用明确的审阅流程。运行产生的文本作为下一次审阅的输入，权限由用户与来源的当前授权给出。

联验使用两台独立服务器、两个所有者和各自的 Agent。逐条核对真人直聊、真人向自己的 Agent、真人向对方的 Agent、Agent 在自己的原会话返回结果，以及经用户审阅的跨 Agent 转交。每条路线覆盖发起者真实归属、来源设备暂停、换账号、发布被移除后重新建立、网络中断重试和结果回原会话。涉及附件时核对两侧各自的内容边界，核对第三方会话无法取得原正文、批准选项或运行回执。

## 三端界面与通知

Mac 保留会话列表和时间线并排，联系人或授权详情按需展开。iPhone 以前台原生列表和单页详情为主，保留返回到原会话及草稿。Web 宽屏并排、窄屏单列，URL 恢复当前会话和账号校验。发送栏集中展示真人、我的 Agent 或好友 Agent 目标。每端用文本标注离线、待核验、加密及待审批状态，支持键盘焦点顺序、VoiceOver、动态字号、对比度和减少动态效果。新消息及刷新保留正在输入的位置，避免抢焦点。 [客户端契约](../clients.md) · [Apple 无障碍设计](https://developer.apple.com/design/human-interface-guidelines/accessibility)

首批推送覆盖 Friends 人类成员提交的群消息。发送方以外、当时已加入且可见消息的成员进入事务发件箱，按事件和接收账号去重，按有效设备会话保存投递。提交后异步发送并有限重试，发送前复核群成员、设备和会话。新 iPhone 取得系统许可后按设备声明支持群推送，旧设备登记继续接收原有类型。通知负载只带通用提示、类型和打开所需标识。点击后 iPhone 重新读取当前账号的群详情并核对加入状态，再进入原会话。APNs 是尽力投递，遗漏或乱序由前台同步收敛。 [Friends 推送配置](../../apps/ios/README.md#signed-links-and-push) · [APNs 请求](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns) · [通知负载](https://developer.apple.com/documentation/usernotifications/generating-a-remote-notification)

ActivityKit 由用户在具体 Agent 运行上主动开启。卡片呈现通用进度及返回原会话的入口，超时标记过期，停止或完成时结束。后台投递由 Friends 的开关、来源 Mac 能力与签名环境共同决定。每项活动使用独立可轮换的令牌，来源只报告粗粒度阶段并维持续约。对话正文、审批选项和工作区信息留在原端。App 打开后重新确认运行和权限，审批继续在 App 内处理。上线按前台、后台、锁屏以及 APNs 环境分别验收，记录失效令牌和脱离来源的活动能否正确结束。 [ActivityKit 推送契约](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications)

## 上线门槛

服务端验证事务回滚、重复发送、进程重启、成员退出、会话撤销和新旧客户端共存。浏览器和模拟器验收实际点击路径、切账号及离线恢复。APNs 另在授权真机用对应签名和环境验证系统展示及点击。联邦验收使用两台 homeserver 和已核验设备，覆盖双向送达、离线补取、历史恢复与权限撤销。发布分别核对 Mac 签名与旧版升级、iOS 签名构建与 TestFlight、Web 生产入口及受控账号。上线先灰度，记录消息提交与更新延迟、发件箱积压和最老记录、APNs 结果、同步失败及撤销拒绝计数。日志仅留脱敏状态和必要计数。备份验证 Friends SQLite、homeserver 数据和密钥的隔离恢复，回滚能停新能力并继续读取已提交消息。 [测试约定](testing.md) · [分发与验收口径](../roadmap.md#交付口径)
