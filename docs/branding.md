# Pile In 品牌与迁移

**Bring your friends. Invite your AI.**

A group chat for you, your friends, and the AI you already use.

## 显示名称

官网、发行说明、Mac 和 iPhone 采用 **Pile In**。**阿屋 Roo** 是内置向导，帮助发现本机助手、准备角色和开群。已有向导沿用其联系人、会话、历史消息和模型绑定。

仓库、功能和协议中各名称的用法见[命名清单](./names.md)。

## 发布顺序

1. 在现有主仓库合并桥接版本。该版本保留旧版更新器所需的 `AgentRoom.app` ZIP 路径、`AgentRoom-<version>-macOS-<arch>-update.zip` 文件名、签名身份和 bundle ID。界面显示 Pile In。新版本按不随仓库改名的 GitHub 仓库 ID 读取发布列表，并验证过渡前后的发布 URL、大小和 SHA-256。
2. 在 `getyak/agentroom` 发布递增版本的 Developer ID 签名、公证归档。使用上一版已签名安装走一次真正的应用内更新，读回既有会话、登录、向导和设备配对。单元测试或未公证的预览包只能覆盖各自的阶段。
3. 用同一个仓库 ID 验证新版能找到发布后，再将主仓库改为 `getyak/pile-in`。检查旧 Git 地址、查看 PR、下载归档和新版内更新。GitHub Pages、发布的 GitHub Action、外部部署 webhook 或其他绑定了旧名称的服务需要各自读回。
4. 向跳过桥接版本的用户提供 Pile In 签名包手动升级说明。改名前发行的更新器只接受旧 GitHub 地址且禁止 API 跳转，因此旧 GitHub 跳转本身不足以恢复它们的自动更新。

历史 fork 已更名为 [cubxxw/pile-in](https://github.com/cubxxw/pile-in) 和 [kubbot/pile-in](https://github.com/kubbot/pile-in)。原 Git 地址已验证可读，两个地址分别指向各自的同一份 HEAD。第三方上游及原项目署名依照历史归属保留。桥接版更新器识别 `AgentRoom.app` 和 `Pile In.app` 两种 ZIP 路径，后续发行仍须验证由原应用就地替换。

## 已安装身份

仓库网址、应用菜单和商店显示名属于品牌层。macOS 和 iOS 的 bundle ID、Apple 更新关系、APNs topic、Keychain / Safe Storage、Electron user data、协议路径、已有配对和 deep link 是已安装客户端的兼容契约。桥接版沿用这些值并更新显示名。

技术标识若要继续更名，先提供能打开原资料的兼容读路径和回滚入口，再用上一版的真实安装验证。Go module、JS workspace 包和 Runner 命令各自保持版本化迁移。运行中的共享 checkout、现有发布标签及外部依赖的旧链接继续用于恢复。

| 验收对象 | 验收内容 |
| --- | --- |
| macOS | 旧签名版就地更新，新应用显示名、相同 bundle ID、原会话和登录、阿屋 Roo 原会话及更新回滚。 |
| iPhone | 用原 App Store Connect 应用身份更新，原账号、通知、邀请链接和 Mac 配对可用。 |
| 官网 | 桌面和移动尺寸、互动示例和短片、减弱动效、发行下载及 GitHub 地址。 |
| 仓库 | 当前与旧 Git URL 使用同一仓库 ID，PR 与签名发布记录仍可访问。 |
