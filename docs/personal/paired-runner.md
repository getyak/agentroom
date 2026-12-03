# 在 AgentRoom 网页使用本机 Agent

在 AgentRoom 网页登录已验证的账号，从「Agent → 本机 Agent」点击「接入主机」。个人工作区的「设置 → 连接」也可直接打开这个流程。旧的好友页也保留这个入口。运行器支持 Linux、Windows WSL 2 和 macOS。一份安装包可在这些系统上运行，需要 Node.js 22.13 或更新版本及已经配置的 Codex 或 Pi。

## 安装、配对和启动

1. 选择实际执行 Agent 的主机系统。Linux 和 macOS 使用该设备的终端。Windows 用户先在 PowerShell 运行 `wsl --list --verbose` 核对发行版为版本 2，再用 `wsl --distribution <发行版>` 进入该环境，再运行 `cd ~`。Node.js、助手、运行器和私有状态目录都放在同一个发行版的 Linux 文件系统内。首次使用可参考 [Microsoft 的 WSL 安装指南](https://learn.microsoft.com/windows/wsl/install)。

   在运行设备上使用「下载运行器」或复制网页命令，下载并解压：

   ```sh
   curl -fSLo agentroom-runner.tar.gz 'https://friends.example.org/downloads/agentroom-runner.tar.gz'
   tar -xzf agentroom-runner.tar.gz
   cd agentroom-runner
   node runner.mjs doctor
   ```

2. `doctor` 确认可用后，在网页选择对应助手并点击「生成配对码」。在解压目录运行网页的配对命令，按提示粘贴配对码。配对码绑定所选系统和助手，五分钟过期，只能使用一次。重新生成会使上一个未使用的码失效。

   ```sh
   node runner.mjs pair --origin 'https://friends.example.org' --harness codex
   ```

3. 启动运行器。等网页显示「在线 · 就绪」，选择这个运行器开始对话。

   ```sh
   node runner.mjs run
   ```

`doctor --json` 输出平台、Node.js 版本、支持的助手及其本机配置状态。配对后还会检查凭据是否被源站接受，并显示服务记录的运行状态。`--harness codex` 或 `--harness pi` 可缩小检查范围。诊断不会领取任务或改变设备在线状态。若卸载运行器或更换账号，在网页先撤销旧配对。

## 本机配置

- Codex 需要 0.163.0、内置 OpenAI 提供商、默认模型和思考深度，以及当前用户拥有的私有文件认证。
- Pi 需要 0.85.1、默认模型和提供商，以及隔离适配支持的文件凭据和模型配置。
- 运行器配置默认位于 `$XDG_CONFIG_HOME/agentroom/runner`，未设置时用 `~/.config/agentroom/runner`。如需在同一台设备上启动多个助手，可在 `doctor`、`pair` 和 `run` 三个命令中各自传相同的 `--state-dir`。每个目录有独立配对凭据和工作区。
- 运行器根据本机配置和认证身份校验配对。更换已绑定的助手配置或身份后，撤销配对并用新的私有目录重新配对。
- 可以在前台保持 `run` 开启，或配置 systemd 用户服务。使用本机 Node 和脚本的绝对路径，在启动环境中保留助手所在的 `PATH` 和配对时使用的助手配置目录。WSL 发行版关闭后，运行器也会离线。

升级时重新下载、解压，重启 `run`。使用原配置目录即可保留配对。若此前从仓库内运行，同一个配置目录可继续使用。

## 数据和运行状态

- 运行器主动连接配置的 HTTPS 源站。开发环境允许本机 HTTP。每次执行使用独立的工作环境，受限上下文只包含配对对话。模型凭据、机器上的工具配置和既有 CLI 会话留在本机。源站保存设备信息及这段对话正文。
- 网页可区分尚未启动、已就绪、已停止、离线、本机配置需要检查和停止未确认。成功通信中断后，设备状态约 25 秒转为离线。
- 运行器一次处理一条消息。网页显示排队、运行中和等待取消确认等状态。排队任务可以立即取消。正在执行的任务等本机确认该进程停止后才显示已取消。
- 发送使用相同请求 ID 去重。草稿和待重试发送在同一浏览器标签页按账号与运行器保存。领取使用短租约，连接恢复时重试提交结果。同一条已领取任务在重启后不会重新派发。没有可确认结果的任务显示失败原因。
- 网页默认加载最近 30 轮，可以继续加载历史。模型的下一轮上下文最多包含前八次成功的来回对话。
- 如果不能确认上次本机助手进程已停止，运行器会停止领取。通过 `doctor` 检查状态并确认旧进程退出后，再用原配置启动。
- 撤销配对后，旧凭据立即失效，网页历史继续对账号拥有者可见。

程序回归位于 `apps/personal/server/paired-runner.test.mjs`。浏览器选择器见[客户端合约](../clients.md#agent-名片与运行器)。

下载页提供同源 `/downloads/agentroom-runner.sha256`。在保存两个文件后，用 Linux 或 WSL 的 `sha256sum -c agentroom-runner.sha256`，或 Mac 的 `shasum -a 256 -c agentroom-runner.sha256` 核对压缩包。解压目录中的 `VERSION` 记录协议和源码摘要。升级时先停止自己启动的旧进程，验证并解压新包到独立目录，用新包运行 `doctor`，再用原有状态目录启动。若助手身份和配置仍匹配，配对继续有效。


## 注册设计

个人工作区的系统标签由工作区后端提供。浏览器只展示标签。Friends 页面由操作者明确选择待注册设备，CLI 从自身的执行环境报告系统。浏览器所在设备和运行设备可以不同。已有配对沿用原 ID 与凭据，配对码只用于新增运行器。

这套接入借鉴 [GitHub 自托管 Runner 的平台选择与注册](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners) 和 [Kubernetes 使用独立租约判断节点可达性](https://kubernetes.io/docs/reference/node/node-status/#heartbeats)。[Raft](https://raft.github.io/raft.pdf) 的成员配置和短期联络状态分开。AgentRoom 的设备是由账号控制面授权的执行端，账号控制面使用现有事务持久化注册与撤销，并以轮询及任务租约确认运行状态。配对或诊断成功只表示凭据有效，首次成功轮询后才显示就绪。

Windows 当前通过 WSL 2 执行。后续支持原生 Windows 需要在原生 NTFS 上验证当前用户独享的凭据和状态目录、固定的 CLI 启动方式，以及取消、断线、撤销和退出时整棵进程树的回收。Windows 原生验收需覆盖从下载、配对到真实模型回复及撤销，平台值应区别于 `wsl2`。进程树可评估 [Windows Job Objects](https://learn.microsoft.com/windows/win32/procthread/job-objects)。
