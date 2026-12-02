# 在 AgentRoom 网页使用本机 Agent

在 AgentRoom 网页登录已验证的账号，从「Agents」打开「本机 Agent」。旧的好友页也保留这个入口。运行器支持 Linux、Windows WSL 2 和 macOS。一份安装包可在这些系统上运行，需要 Node.js 22.13 或更新版本及已经配置的 Codex 或 Pi。

## 安装、配对和启动

1. 在要执行对话的设备上下载并解压运行器。可以使用网页的「下载运行器」，或复制网页给出的终端命令。Windows 用户在 WSL 2 的 Linux 终端执行，把 Node.js、助手和运行器都装在同一个发行版中。

   ```sh
   curl -fSLo agentroom-runner.tar.gz 'https://friends.example.org/downloads/agentroom-runner.tar.gz'
   tar -xzf agentroom-runner.tar.gz
   cd agentroom-runner
   node runner.mjs doctor
   ```

2. 在网页点击「连接本机 Agent」，选择本机配置可用的助手。在解压目录运行网页的配对命令。将网页生成的一次性配对码粘贴到终端提示。配对码五分钟过期，只能使用一次。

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
