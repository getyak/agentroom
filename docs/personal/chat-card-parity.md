# 聊天卡片能力调研与对齐清单

这里盘点四个参考项目的聊天输入、消息内容、查看器、交互和 Agent 发送能力，并参照 Claude 的作品流程。核对日期为 2026-12-05。桌面个人会话、Friends、Matrix 和共享 Agent 会话有不同的存储与授权路径。表里按具体入口记录现状，浏览器与原生客户端分别验收。

## 1. Telegram

- 普通用户可在输入框里搜索 Inline Bot，先看候选，点中即发送。多张图片或视频可组成一条相册，按发送顺序显示。网页摘要可以挑选链接、选择图的大小和摆放位置。长消息可把文件、文档和音乐放到指定位置。[Inline Bots](https://core.telegram.org/bots/inline) · [相册](https://telegram.org/blog/albums-saved-messages) · [预览设置](https://telegram.org/blog/reply-revolution#adjustable-link-previews) · [内联文件](https://telegram.org/blog/welcome-messages-buttons-TG-13#inline-documents-in-messages)
- 底层消息媒体区分照片、普通文件、视频、语音、视频便签、联系人、地理位置、场所、网页、投票、待办等。桌面客户端分别渲染照片、文档、分组媒体和网页，未知媒体另有占位。[MessageMedia](https://core.telegram.org/type/MessageMedia) · [桌面媒体源码](https://github.com/telegramdesktop/tdesktop/tree/dev/Telegram/SourceFiles/history/view/media)
- Bot API 10.5 提供照片、视频、视频便签、实况照片、动图、贴纸、音频、语音、文件、相册、地点、联系人、投票和待办等接口，也可以用 `sendRichMessage` 提交结构化块。它支持标题、列表、代码、表格、引用、公式、折叠、图片、拼图、轮播、地图、音视频和按钮。`sendRichMessageDraft` 是生成中预览，完成后用正式消息持久化。媒体发送仍核对目标聊天权限。按钮回调是单独的交互事件。[Bot API](https://core.telegram.org/bots/api#sendrichmessage) · [Bot 媒体功能](https://core.telegram.org/bots/features) · [待办](https://core.telegram.org/api/todo) · [消息按钮](https://core.telegram.org/api/bots/buttons) · [投票](https://core.telegram.org/api/poll)

## 2. Zulip

- 通过拖拽、粘贴、回形针或手机相册添加多文件。可以修改显示名，发送前预览。图像、视频和音频预览在正文中，文件显示下载链接。查看器支持组内翻阅、缩放、平移、还原和查看原图。[附件输入](https://zulip.com/help/share-and-upload-files) · [查看器](https://zulip.com/help/view-images-and-videos)
- 上传与发送分两步。上传返回文件引用，发送消息建立可访问范围。大文件走可恢复上传。客户端使用原图地址、缩略图、原始尺寸、MIME 和生成状态。外站图片经服务代理，收件人可以单独隐藏预览。Bot 通过同一个发消息接口发送 Markdown 和有权访问的文件引用。[上传协议](https://zulip.com/api/upload-file) · [发送 API](https://zulip.com/api/send-message) · [媒体渲染契约](https://zulip.com/api/message-formatting) · [预览选项](https://zulip.com/help/image-video-and-website-previews) · [投票](https://zulip.com/help/create-a-poll) · [上传源码](https://github.com/zulip/zulip/blob/main/zerver/actions/uploads.py) · [链接预览源码](https://github.com/zulip/zulip/tree/main/zerver/lib/url_preview) · [查看器源码](https://github.com/zulip/zulip/blob/main/web/src/lightbox.ts)

## 3. Matrix／Element

- 标准消息通过 `msgtype` 区分文本、图片、音频、视频、文件和位置，文本 `body` 提供旧端显示。带说明的媒体用 `filename` 存文件名、`body` 存说明。回覆、编辑、线程和反应通过事件关系关联。加密会话分别上传加密文件与缩略图，并在解密后校验文件完整性。客户端事务 ID 让重试与原发送对应。[Matrix Client-Server v1.19](https://spec.matrix.org/v1.19/client-server-api/) · [媒体说明](https://spec.matrix.org/v1.19/client-server-api/#media-captions) · [加密媒体](https://spec.matrix.org/v1.19/client-server-api/#sending-encrypted-attachments)
- Element 的 Files 和 Poll History 面板让收件人离开发送时的位置查找附件与投票。链接预览源码区分已附带的预览与另行请求预览。其预览打包选项按 Element 实现追踪，不能从中推断每个 Matrix 客户端都支持。[Element 房间信息](https://docs.element.io/latest/element-support/matrix-rooms/managing-a-room-room-info/) · [URL 预览实现](https://github.com/element-hq/element-web/blob/develop/apps/web/src/viewmodels/message-body/UrlPreviewGroupViewModel.ts) · [实验功能](https://github.com/element-hq/element-web/blob/develop/docs/labs.md)

## 4. Mattermost

- 二进制文件走文件接口，预览、缩略图、原件和搜索各有入口。旧消息附件在渲染时转换为 Blocks。结构由文本、字段、图片、分割线、按钮、选择菜单、分组、折叠和列组成。按钮与选择器在消息里引用动作 ID，服务端从独立的动作表查找回调。消息深链接的预览只给能访问原频道的人。[文件 API](https://docs.mattermost.com/api/reference/files) · [消息附件](https://docs.mattermost.com/developers/integrate/reference/message-attachments) · [Blocks 结构](https://docs.mattermost.com/developers/integrate/reference/mm-blocks) · [交互消息](https://docs.mattermost.com/developers/integrate/plugins/interactive-messages) · [频道和消息链接](https://docs.mattermost.com/end-user-guide/collaborate/share-links)
- Agent 可在回复中附多个生成的文本文件，也可以通过发帖工具附文件。用户主动运行已启用的 HTML 作品，下载前会看到文件名、类型和大小。工具调用、频道权限、视觉输入和外链策略分别控制。[Mattermost Agents](https://docs.mattermost.com/end-user-guide/agents#ask-for-output-as-a-file)

## 5. Claude 作品对照

Claude 会把可独立复用的文档、代码、图表、网页和互动工具放进单独的查看与编辑区域。作品可以在对话里继续迭代，也能从作品库找回。分享从私有作品开始，查看、评论和编辑各有角色。导出形式随内容变化。[创建和使用 Artifacts](https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them) · [分享角色](https://support.claude.com/en/articles/9547008-share-artifacts)

## 对齐清单

“已有”只用于表中注明的入口。“部分”表示存在一种入口、类型或流程。其余条目保留到对应的客户端和发送者都有验收为止。快捷键、字幕、焦点和窄屏布局随对应内容一起验收。

| 能力 | 已核对的 Pile In 现状 | 对齐时应验收 |
| --- | --- | --- |
| Agent 名片 | Matrix 加密私聊、群聊已支持 | 点击整卡查看，键盘可达。发送、查看资料和调用授权分别验证 |
| 联系人名片 | Matrix 和 Friends 各有入口 | 已加、未加、待审批、本人、隐藏联系人，账号与 QR／转发 |
| 独立网页地址 | 本轮统一桌面 Matrix、个人聊天、Friends 私聊和群聊、共享 Agent 时间线 | 人和 Agent 显示同一张域名卡。一般会话打开原地址，隔离的 Mac 共享 Agent 窗口点开后显示可复制的完整地址 |
| 正文里的网页 | 部分入口用 Markdown 链接 | 正文与卡片同条显示，多 URL 可选择预览一条 |
| 富网页预览 | 待实现标题、描述、站点和封面 | 发送前可预览、移除、换链接、切尺寸或位置，接收端可隐藏 |
| 链接加载与权限 | 独立地址卡无需网络预取 | 手动获取、加载失败降级、隐私链接、撤销、来源与实际目标提示 |
| 单图预览 | Matrix、Friends 和个人聊天各有预览 | 缩略图与原件、原始比例、占位、失败重试、原件保存 |
| 相册、拼图、轮播 | 待实现统一消息分组 | 多图混排、顺序调整、项目级字幕、组内左右切换、滚动定位 |
| 图像查看器 | Matrix 已能放大打开 | 缩放、平移、还原、保存、键盘与触屏、可访问替代文本 |
| 动图、贴纸和表情 | 有表情，其他媒体入口待对齐 | 静态占位、播放设置、减少动态、透明度与失败兜底 |
| 视频 | 现有通用文件路径，Matrix 尚无专用视频卡 | 封面、时长、播放、跳转、字幕、全屏、音量和原件保存 |
| 短视频与实况照片 | 待实现 | 分清静态封面、动态部分、播放与保存 |
| 语音和普通音频 | Matrix 与个人聊天已有录制或试听 | 区分语音与音乐、波形、时长、进度、倍速、下载 |
| 文件卡 | Matrix 已支持文件名、扩展名、大小和整卡保存 | 各聊天使用相同摘要，文件类型识别、上传与下载失败 |
| 文档预览 | 个人文本阅读器和作品预览已有 | PDF、Markdown、纯文本、代码、CSV、Office 可用时分别预览，保留原件 |
| 文件输入 | 个人、Matrix 和 Friends 入口各异 | 拖拽、剪贴板、选择器、手机相册和主动拍摄 |
| 多文件和附言 | 个人已有多资料，Matrix 附件单独发送 | 一次选择、排序、移除、重命名，一次回车提交正文和全部选中内容 |
| 长消息内联附件 | Markdown 图片仅链接，普通附件独立显示 | 正文、文件、媒体、代码和表格可按顺序混排 |
| 断点与重试 | 各路径已有部分事务和草稿恢复 | 大文件恢复、进度、暂停、取消、幂等重发、零重复消息和清除未发送文件 |
| 媒体与文件索引 | 待补跨会话一致的索引 | 聊天内查图片、链接、文件、语音，定位原消息及作者 |
| 引用与回覆 | 个人、Friends、Matrix 已有消息回覆 | 引用媒体及其摘要，精确选中文字，跳原处，撤销或无权时降级 |
| 编辑、撤回与回执 | 部分消息路径已有回执及状态 | 修改正文、换标题、撤回、重连后复现，附件和旧版本的一致性 |
| 转发、复制、分享 | 已有部分名片／群邀请／草稿转发 | 区分原作者和转发者，保持目标范围，跳原消息需源权限 |
| 消息标记、收藏和置顶 | 已有部分会话级状态 | 正文、文件、结果分别验证收藏、搜索、置顶和取消 |
| 位置、场所和地图 | 不是通用卡片 | 地图点、场所地址、实时位置时限、权限变化和纯文本坐标 |
| 投票、测验和待办 | 有群协作任务数据，通用卡片待实现 | 单选、多选、增项、关闭、匿名性、结果可见范围、重新投票 |
| 事件、邀请、运行状态 | 有群邀请、授权和运行状态 | 核对去哪里、谁能操作、期限、成功失败、取消和无效状态 |
| 按钮、选择器和表单 | 有专用审批与决定卡，通用组件待实现 | 打开链接、复制、回复、用户选择、参数确认，重复点击不重复执行 |
| Agent 内联候选 | 已有本机 Agent 选择和独立提问 | 输入框呼出已授权 Agent 给出多个候选，用户挑中后用同一发送键 |
| 人和 Agent 复用消息形态 | 网页渲染共用。本机 Agent 可申请在一条消息中发送当前输入的指定文件、生成的 UTF-8 文件和正文 | 任一媒体或结构块都测人发与 Agent 发，原作者可辨，权限与回执一致 |
| Agent 生成文件 | 本机 Agent 可随当前回复发送 UTF-8 文件，发往另一个会话时可提交审批。每个文件在时间流中单独显示，普通回复直接显示正文 | 其他生成格式、临时生成、回复完成确认、原件下载和版本核对 |
| Agent 多模态输入 | 本机路径可将已接纳的资料交给支持的运行时 | 按模型支持范围传图片、语音或可提取文本，失败时说明读到了什么 |
| Agent 流式富消息 | 已有文字进度与正式回复 | 渐增更新同一条草稿，结束后持久化同一身份的正式消息，停止后区分残稿 |
| Agent 自定义排版 | 已有 Markdown、代码和表格 | 引用、标题、脚注、公式、锚点、分割、折叠、表格与媒体块统一序列 |
| Agent 发送到其他会话 | 已有 `send_message`、`send_direct_message` 的正文和本轮文件审批 | 新增类型复用身份、目标、成员和来源审查，精确回执，不自动递归唤醒 |
| 作品卡片、固定版本 | 有作品库、固定共享和隔离预览；本轮是运行成果卡 | 人或 Agent 能选定作品版本发入会话，卡片读回版本和作者，切换版本明确 |
| 作品编辑与评论 | 已有共创版本及审批，角色和评论待补 | 查看、评论、编辑权限，版本比较、导出、历史记录和撤销 |
| 作品预览与交互 | 已有隔离静态网页预览 | 文档、简报、代码、图表、看板、网页分别查看，脚本仅在隔离查看器主动运行 |
| 作品下载、再分享和复用 | 已有部分导出与本机成果下载 | 预览类型、大小，导出指定版本，分享权限、复制派生、失效后的摘要 |
| 兼容和授权 | Matrix 有文本消息和既有加密权限 | 旧端文本摘要、未知块降级、加密缩略图、成员加入退出、分享撤销、无权读取 |
| 低频与商业媒体 | 参考中另有动态故事引用、小游戏、骰子、账单、付费媒体和抽奖 | 这些是独立产品模块。记录其媒体类型与占位要求，逐项决定是否接入其完整流程 |

## 实现顺序

[IM 架构评估](im-architecture.md)说明当前权限边界和跨传输的内容对齐方案。

1. **先复用收到的卡片。** 桌面各聊天用同一个地址卡。个人会话的 Agent 已保存成果可以在原回复处直接打开。用原有持久数据和阅读器核对，不产生额外分享。
2. **再统一输入和附件生命周期。** 保留草稿、回车、上传引用、发送事务和文本摘要。接入多文件、说明、相册、视频与文件索引。逐个验证个人、Friends、Matrix、Web、iPhone 的能力。
3. **让 Agent 通过相同消息模型提交。** 从现有授权工具传结构化内容引用。运行时校验资源归属、目标成员、允许的交互类型和已批准的具体操作。提交回复后再发布完整卡片。
4. **接入固定版本的作品和可操作卡片。** 利用已有作品版本、共享许可、审批回执和隔离预览。把投票、待办、位置、表单等独立行为逐项接到同一消息展示层。

每个能力以三个场景交付：人在正常入口发出，Agent 在对应授权后发出，接收方在重启或重连后仍可打开。额外检查转发或成员变化带来的权限变化，以及旧客户端只读到文本摘要时的可理解性。客户端只实现了展示时，清单继续保留发送与跨端验收项。
