# 聊天卡片设计

发卡片沿用普通消息的发送方式。搜索 Agent 后，回车可以直接发名片，Tab 可以先选中再编辑。从附件菜单选文件或图片后也应能用同一个发送键。附言始终可选。

聊天里的卡片只留识别内容所需的信息，整张卡片可点。点开后的页面取决于内容类型。Agent 名片打开资料，图片打开查看器，网页打开外部浏览器。下载等次要操作在卡片右侧或详情里。长描述、技能列表、文件清单和版本记录放进详情。

| 类型 | 聊天里 | 点开后 |
| --- | --- | --- |
| Agent、联系人 | 头像、名称、简短用途 | 详情。已获许可的人可打开 Agent 对话或现有聊天 |
| 图片、相册 | 单图预览。多张用一组缩略图 | 大图和组内切换，可保存原件 |
| 语音、视频 | 时长和播放入口。视频可带封面 | 按需读取，用户主动播放 |
| 文件、文档 | 文件名、格式、大小，保留下载 | PDF、纯文本、Markdown 等走对应查看器，其余保留保存动作 |
| 网页 | 域名、标题和可选缩略图。只有地址时显示域名和路径 | 外部浏览器 |
| Agent 产物（Artifact） | 类型、标题、作者、固定版本，可选静态截图 | 打开该版本的预览、文件和版本历史 |
| 邀请、审批、运行结果 | 当前状态和下一步 | 在原会话核对请求，打开详情后决定是否操作 |

Agent 资料随消息被保存。能看见消息的成员可以查看同一张名片，执行权限使用现有申请和审批流程。聊天中的产物应指向明确分享的版本。打开详情时重新核对查看权限。新版另发或明确提示可切换版本，历史消息仍能表达当时分享了什么。作品网页可以复用现有隔离预览，聊天气泡只显示静态封面。

可以沿用 Matrix 对文本、图片、音频、视频和文件的事件区分。外部客户端和旧客户端仍可读文本摘要。网页地址第一步直接在本地显示域名和路径。标题和封面可以作为发送方明确附上的预览数据，收件人打开时间线时无需访问外站。涉及本地文件和产物时，发送前先用已有分享流程确认范围。

## 参考项目

按产品的实现调研、Agent 发送能力及逐项验收见[功能对齐清单](chat-card-parity.md)。

- Telegram 把同一次发送的照片和视频做成相册。用户能在发出前核对顺序，打开一张后在组内浏览。[Telegram 相册](https://telegram.org/blog/albums-saved-messages)
- Telegram 在发送前可以选择预览哪条链接、缩略图尺寸和预览位置。[Telegram 链接预览](https://telegram.org/blog/reply-revolution#adjustable-link-previews)
- Zulip 提供聊天内媒体预览、独立查看器，以及按条隐藏预览。[Zulip 图片、视频和网页预览](https://zulip.com/help/image-video-and-website-previews)
- Matrix 用明确的消息类型描述内容，每种 `m.room.message` 都保留文本 `body` 供兼容显示。[Matrix 消息事件](https://spec.matrix.org/v1.16/client-server-api/#mroommessage)
- Telegram 也支持把文件放到长消息的指定位置。Pile In 可以先支持常用的单文件卡片和同条消息附言，再扩展由正文和多个附件组成的消息。[Telegram 内联文件](https://telegram.org/blog/welcome-messages-buttons-TG-13#inline-documents-in-messages)
- Telegram Desktop 将照片、文档、相册和网页分别交给相应的消息渲染组件。可以复用统一的气泡位置和消息操作，每种内容保留自己的查看方式。[Telegram Desktop 媒体渲染代码](https://github.com/telegramdesktop/tdesktop/tree/dev/Telegram/SourceFiles/history/view/media)
- Zulip 的上传图片会区分缩略图和原始文件地址，客户端还能读取原始宽高以预留版面。[Zulip 图片实现](https://zulip.com/api/message-formatting#images)
- Mattermost 的消息预览沿用原频道的访问权限。对于聊天中引用的 Agent 产物，也应让详情入口复用源作品的权限检查。[Mattermost 消息链接](https://docs.mattermost.com/end-user-guide/collaborate/share-links.html)
