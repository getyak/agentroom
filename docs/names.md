# Pile In 命名清单

| 场景 | 名称 |
| --- | --- |
| 官网、菜单、应用标题、公开发行 | **Pile In** |
| 官网标语 | **Bring your friends. Invite your AI.** |
| 产品介绍 | A group chat for you, your friends, and the AI you already use. |
| 内置向导、首次启动和安装引导 | **阿屋 Roo** |
| 聊天里的功能名称 | **Chats**／聊天、**Friends**／好友、**Agents**／助手、**Workspaces**／工作区。具体模型、第三方助手及用户自定义名字沿用来源。 |
| GitHub 仓库、URL 路径及技术命名的新前缀 | `pile-in`，例如 npm workspace 根、`@pile-in/marketing`。手动导出目录采用 `Pile-In-` 前缀。 |
| Mac 安装与更新 | 官网显示 **Download for Mac**。现有发行渠道提供签名 ZIP，解压后把应用移动到 **Applications**，再打开与 阿屋 Roo 见面。过渡 ZIP 的实际名称可能含 `AgentRoom`。 |

## GitHub

| 地址 | 用途与品牌迁移 |
| --- | --- |
| `getyak/agentroom` → `getyak/pile-in` | 主仓库，同一个 GitHub 仓库 ID `1454990006`。正式切换以签名的 Mac 桥接版本和上一签名版本的就地升级验收为准。官网当前的 GitHub Pages 项目路径也用这个仓库名。 |
| `cubxxw/pile-in`、`kubbot/pile-in` | 已更名的历史 fork。原 Git 地址分别解析到同一份 HEAD。 |
| `DolphinMiner/agentstudio` | 第三方上游和版权署名。Go module 的当前发布路径基于此地址。 |

## 代码盘点

以 `169931c5` 为基准，搜索 Git 跟踪的文本中大小写不敏感的 AgentRoom、AgentStudio（含空格、下划线、点或短横线变体）、整个词 Roo／Roomie 及阿屋／小伴，共 628 个文件、3,284 行。数字按匹配行计，包含协议、测试、历史记录，以及多个名字出现在同一行的情形。

| 现存名称 | 使用位置与处理方式 |
| --- | --- |
| `AgentRoom`、`AgentStudio` 的界面与操作标签 | 以 **Pile In** 作为界面、账号、导出、模型提示与连接辅助项的产品名。旧版已生成文件、已发行说明和用户数据保留原有值。 |
| `Kit`、`Roomie`、小伴 | 界面使用 **阿屋 Roo**。`roomie` 联系人和持久化键、现有资源目录、`roo-*`／`roomie-*` 测试选择器继续定位同一向导与原有历史。 |
| `@agentstudio/*`、`github.com/DolphinMiner/agentstudio/server`、`agentstudio-api`、`agentstudio-bridge-*` | 7 个内部 workspace 包、Go 模块和本地工具名。包名、锁文件、脚本和依赖方应在同一次版本化迁移中更换。 |
| `AGENTROOM_*`、`AGENTSTUDIO_*` | 基准分别检出 128 和 68 个不同变量名，包含开发、部署、通知和签名配置。迁移时需验证旧配置读取和覆盖顺序。 |
| `com.cubxxw.agentstudio`、`com.getyak.agentroom.ios`、`AgentStudio` 本机资料目录、Xcode `AgentRoom` scheme | macOS/iOS 安装身份、通知、Keychain、Electron Safe Storage 和资料定位。切换相关身份前须验证历史账号、目录读取、更新和回滚。 |
| `agentStudioPersonal`、`agentstudio://`、`X-AgentRoom-*`、`agentroom-runner`、`/.well-known/agentroom-node.json`、`com.agentstudio.contact.compat.v1` | 现有 preload、deep link、HTTP、Runner、节点发现与 Matrix 线协议，已发布客户端和工具仍按这些值解析。Matrix 历史兼容事件也按既定正文识别。 |
| `agentroom-friends.roamorrow.com`、历史 `AgentRoom.app` 和 ZIP 文件名 | 在用服务和自动更新坐标。主仓库切换的验收与地址读回见[品牌迁移步骤](./branding.md#发布顺序)。 |
| `AgentRoom-result-*.md` | 自动写入调用方工作区的结果路径。恢复写入回执时，同一次调用按该路径查找已存在的文件和验证内容。 |

复查基准时可用 `git grep -IinE 'agent[ _.-]?(room|studio)|\b(Roo|Roomie)\b|阿屋|小伴' 169931c5 --`。
