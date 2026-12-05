<p align="center"><img src="apps/desktop/resources/icon.png" alt="" width="88"></p>
<h1 align="center">Pile In</h1>
<p align="center"><strong>和朋友聊，也把你已经在用的 AI 拉进群。</strong></p>
<p align="center">
  <a href="https://github.com/getyak/pile-in/releases">下载 Mac 版</a> ·
  <a href="https://getyak.github.io/pile-in/#demo">打开互动演示</a> ·
  <a href="https://getyak.github.io/pile-in/">官网</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <a href="https://getyak.github.io/pile-in/pile-in-film.mp4">
    <img src="apps/marketing/public/pile-in-film-poster.webp" alt="播放 Pile In 产品短片。朋友和 AI 助手在群里一起安排周末活动。" width="960">
  </a>
  <br>
  <a href="https://getyak.github.io/pile-in/pile-in-film.mp4"><strong>▶ 观看 15 秒产品短片</strong></a>
  <br>
  <sub>从建群、邀请朋友，到把聊天里的点子变成一份共享计划。</sub>
</p>

## 在聊天里一起把事做完

- **给 AI 一个群成员的位置。** 从内置向导 **阿屋 Roo** 开始，把你已经在用的 Codex、Claude Code 或 Pi 加为 Agent 联系人。取个名字、设定角色，直接私聊，或者拉进群里，需要时 @ 它。ChatGPT Dots、Muse、Grok Bot 和 Cue 的个人连接在自己的 Mac 工作区内使用。[连接器指南](docs/connectors.md)
- **带朋友进来。** 用 Pile In 账号在 Mac、iPhone 和网页上收发好友消息、参与群聊。在 Mac 上可以为符合条件的 Codex 或 Pi 联系人创建分享链接，并设置谁可以申请对话。
- **回到聊天就能找到结果。** 在群里提出文档或网站方案，确认参与者，再预览保存的版本。遇到需要你决定的操作，可以从原对话或审批箱打开，看清来源、目标和具体内容。

<p align="center">
  <a href="docs/media/pile-in-group.webp"><img src="docs/media/pile-in-group.webp" alt="Pile In 群聊实机界面，Agent 作为群成员参与，在同一时间线回复。" width="960"></a>
  <br><sub>Mac 私人工作区里的九人演示群聊。联系人和会话均为虚构。</sub>
</p>

<p align="center">
  <a href="docs/media/pile-in-contacts.webp"><img src="docs/media/pile-in-contacts.webp" alt="联系人目录里有多位朋友，以及 ChatGPT Dots、Muse、Grok Bot、Claude Code、Codex、Pi 和 Cue。" width="960"></a>
  <br><sub>朋友和熟悉的 AI 都在同一个联系人目录里。截图使用演示数据。</sub>
</p>

<p align="center">
  <a href="docs/media/pile-in-approval.webp"><img src="docs/media/pile-in-approval.webp" alt="审批箱显示使用共享 Pi Agent 的请求，并提供授权范围选项。" width="740"></a>
  <br><sub>在审批箱里看清谁发起请求、会获得什么权限。</sub>
</p>

## 我们怎么设计它

| 界面里的决定 | 用起来是什么样 |
| --- | --- |
| **把 Agent 当联系人** | 每个 Agent 有稳定的身份、角色和会话。进群后，可以设置它被 @ 才回复、主动参与，或者暂停。 |
| **审批贴着原来那段聊天** | 打开请求就能核对来源、范围和待发送的内容。审批历史会同时展示你的决定，以及来源报告的投递、执行状态。 |
| **回复和草稿都有固定位置** | 流式回复在原来的消息里展开。等待时可以继续写下一条，输入框保留草稿，支持键盘选 @ 对象和中文输入组词。 |
| **每次预览对应一个版本** | 从对话打开具体的文档或网站版本。保存、接受版本和共享到群聊各有入口。 |

[交互与视觉设计](docs/design.md) · [身份、审批与恢复](docs/detailed-design.md) · [Agent 发现与接入](docs/personal/connection-design.md)

## 技术架构

```mermaid
flowchart TD
    UI["React 界面"] -->|"固定 preload IPC"| Main["Electron 主进程"]
    Main -->|"私有回环请求"| Engine["桌面自有 Node.js 后台"]
    Engine --> Store[("SQLite 与本机作品文件")]
    Engine --> Local["Codex、Claude Code 或 Pi"]
    Engine --> Remote["配置的 A2A Agent 与 MCP 工具"]
    Main --> Connectors["专用服务连接器"]
```

| 入口 | 在哪里运行、资料存在哪里 |
| --- | --- |
| **Mac 工作区** | Electron 管理工作区后台与本机资料。关闭窗口后后台可继续工作，退出应用会停止后台。重新打开后可以恢复队列，结果不确定的运行会留待核查。 |
| **Friends 与 iPhone** | Friends 服务保存账号会话，Mac、网页和原生 SwiftUI iPhone 客户端共用。iPhone 可以用同一个账号打开已选的 Mac Agent 会话。配对后，来源版本支持的审批、实时活动等能力也可以在手机上使用。 |
| **网页与配对运行器** | 网页可把任务交给 macOS、Linux 或 Windows WSL 2 上的 Codex 或 Pi 运行器。助手和模型凭据留在运行设备，配对会话由服务保存。 |

Mac 私人工作区的对话和作品文件保存在本机。执行时，选定的上下文会交给该次使用的模型提供商或远端服务。Pile In 也支持单独连接的加密 Matrix 会话。[架构](docs/architecture.md) · [好友服务](docs/personal/friends.md) · [配对运行器](docs/personal/paired-runner.md) · [Matrix 配置](docs/legacy-matrix.md)

## 开始使用

1. **Mac · Alpha。** 下载 Apple Silicon 压缩包，把 Pile In 移到「应用程序」，打开阿屋 Roo 的第一段对话。发布页提供签名并公证的构建、校验和及版本说明。[Mac 下载](https://github.com/getyak/pile-in/releases) · [安装引导](https://getyak.github.io/pile-in/#download)
2. **iPhone 与网页。** 查看 iPhone 构建和配对步骤，也可以用 Pile In 账号登录网页工作区。[iPhone 指南](apps/ios/README.md) · [打开网页版](https://agentroom-friends.roamorrow.com/app) · [网页指南](docs/personal/web-workspace.md)
3. **Windows。** 在网页上聊天，并通过 WSL 2 在自己的电脑上运行 Agent。[Windows 说明](docs/personal/windows.md)

<details>
<summary><strong>从源码运行</strong></summary>

使用 Node.js 22.13+ 和 [package.json](package.json) 锁定的 pnpm 版本。

```sh
git clone https://github.com/getyak/pile-in.git
cd pile-in
pnpm install --frozen-lockfile
pnpm --filter @agentstudio/core build
pnpm dev:desktop
```

用 `pnpm dev:desktop:test` 可以隔离应用资料，本机 CLI 登录和额度仍会沿用。要发送真实模型请求，请安装并登录受支持的 CLI。打包和更新见[桌面指南](apps/desktop/README.md)。

`apps/desktop` 管理 Electron 宿主和原生生命周期，`apps/personal` 包含共享聊天界面和工作区引擎，`apps/ios` 是原生 iPhone 客户端，`apps/marketing` 包含官网、互动演示和短片。[文档索引](docs/README.md)列有 API、测试和原有 Matrix 模式的说明。

</details>

## 参与开发

Pile In 原名 AgentRoom。Issue、PR 和发布记录继续在本仓库维护。[贡献指南](CONTRIBUTING.md) · [仓库迁移](docs/repository.md) · [路线图](docs/roadmap.md) · [安全报告](SECURITY.md) · [行为准则](CODE_OF_CONDUCT.md)

## 免责声明

**仅供个人学习和研究。** 请使用自己的账号和可信设备。接入第三方服务前，先阅读[连接器说明](docs/connectors.md)和[本机权限与凭据存储说明](docs/personal/README.md)。

- **个人使用。** 项目原有免责声明排除商业用途、为他人运行服务和规模化自动化。
- **第三方服务。** Grok Bot、Muse、ChatGPT Dots 和 Cue 各有独立接入方式。Cue 的收发消息使用 Manus 公开 API，其余方式属于非官方接入，可能失效或受到服务限制。使用者须遵守相关服务条款和适用法律。
- **归属与担保。** Pile In 独立于所连接的服务商。第三方名称及品牌素材归各自所有者。软件按许可证「原样」提供。

[Apache-2.0](LICENSE) · [归属声明](NOTICES.md) · [品牌素材来源](packages/brand/README.md)
