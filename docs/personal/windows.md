# Windows 使用说明

Pile In 在 Windows 上的支持范围是：**网页聊天可用，本机 Agent 通过 WSL 2 运行**。原生 Windows 的桌面端与运行器尚未支持。本页说明可用路径、当前限制和排查方法。

## 支持范围

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 网页工作区（好友、群聊、请求、远程 Agent） | 可用 | 任何 Windows 浏览器 |
| 本机 Agent（运行器） | 可用，需 WSL 2 | 见[配对运行器](paired-runner.md) |
| 本机助手发现（网页工作区） | 可用 | 发现 `.exe` / `.com` / `.bat` / `.cmd`；`.bat` / `.cmd` 经 `cmd.exe` 启动，参数与停止语义受限，见下文 |
| 原生 Windows 桌面端 | 未支持 | 桌面端是 macOS 形态，没有 Windows 的打包、更新与通知 |
| 原生 Windows 运行器 | 未支持 | 运行器只接受 Linux、Windows（WSL 2）和 macOS |

## 在 Windows 上使用网页工作区

用现有 Pile In 账号登录 Web 工作区即可，好友、群聊、请求、远程 Agent 和本机 Agent 的入口与 Mac 端一致。同一个已验证邮箱在 Mac、iPhone 和网页看到同一张名片与好友关系。参见[独立 Web 工作区](web-workspace.md)。

从源码在本机启动属于开发用途，原生 Windows 尚未纳入验收；此时使用 Node.js 22.13+ 和 `package.json` 锁定的 pnpm 版本：

```sh
pnpm install --frozen-lockfile
pnpm build:personal
pnpm start:personal
```

### 本机助手发现

发现逻辑按 `PATHEXT` 的顺序展开命令名（`.exe` / `.com` / `.bat` / `.cmd`），接受用双引号包裹的 `PATH` 项，并补充 `%APPDATA%\npm`、`%LOCALAPPDATA%\pnpm` 与 `NPM_CONFIG_PREFIX`。不探测无扩展名文件：Windows 的 `PATH` 搜索不会优先它，而 npm 的 cmd-shim 会在 `.cmd` 旁边写一个无扩展名脚本。

显式的 `AGENTSTUDIO_*_BIN` 覆盖保持精确：不展开扩展名，也不回退到 `PATH`。

### `.bat` / `.cmd` 的限制

Node 在 Windows 上不能用 `shell: false` 启动它们（会抛 `EINVAL`），因此改由 `cmd.exe /d /v:off /s /c` 启动。`cmd.exe` 自己解析命令行，以下情况**无法安全转义**，一旦出现就明确失败（`windows_shell_argument_unsupported`），不会带着被改写的参数继续：

- **包含 `"` 的参数**：它会结束引号区域，使 `& | < >` 变成命令分隔符（可导致命令注入）。
- **包含 `%` 的参数**：`%NAME%` 会被展开，而且展开会跨参数配对。
- **包含控制字符的参数**：CR/LF 会被丢弃或截断。
- **过长的命令行**：本模块在约 8000 字符处拒绝（`cmd.exe` 自身上限约 8190）。

同样的规则也用于命令路径：从 `PATH` 找到的 `.bat` / `.cmd` 若路径含这些字符，不会被发现；`.exe` / `.com` 与显式覆盖不受影响。显式覆盖会被发现，但执行会在启动前被拒绝、不会运行任何内容（当前界面可能把它显示为「登录配置无法确认」）。提示词走标准输入，不受影响。

**停止无法确认**：`cmd.exe` 拥有子进程树，结束它无法证明助手进程已停止。因此对 `.bat` / `.cmd` 助手，取消、超时或输出超限一律报告 `stop_unconfirmed`，而不是声称已干净停止（仍会先尝试结束整棵进程树）。需要可靠取消时请使用原生 `.exe`，或在 WSL 2 中运行。

## 在 WSL 2 中运行 Agent

1. 确认发行版为版本 2：`wsl --list --verbose`
2. 在该发行版的 Linux 文件系统内安装 Node.js 22.13+ 和运行器要求的助手版本（Codex 0.163.0 或 Pi 0.85.1），并完成登录
3. 在网页「Agent → 本机 Agent → 接入主机」选择主机系统「Windows」（界面标注「需要 WSL 2」）与助手，生成五分钟内有效的配对码
4. 在 WSL 中下载并校验运行器，依次执行 `doctor`、`pair`、`run`

Node、助手、运行器和私有状态目录都应放在同一个发行版内，不要放在 `/mnt/c`。完整步骤、状态目录与撤销说明见[配对运行器](paired-runner.md)。

运行器按**精确版本**校验助手。npm 上没有运行器要求的版本时，该助手无法用于配对（截至 2026-12-05，`@mariozechner/pi-coding-agent` 的最高版本为 0.73.1，低于运行器要求的 0.85.1）。

## 原生 Windows 的现状

- **桌面端**：`apps/desktop` 是 macOS 形态的 Electron 应用，窗口、通知、更新器、麦克风授权与打包脚本都按 macOS 分支。保存个人服务清单时不对目录执行 `fsync`（Windows 上该操作返回 `EPERM`，会让再次启动报告 `native_restore_failed`）。除此之外，Windows 上没有桌面端的打包、更新与验收。
- **运行器**：`pairedRunnerPlatform()` 只接受 `darwin`、`linux` 和 WSL 2 内核，原生 `win32` 会拒绝启动。原生 Windows 需要的凭据与状态目录独占、整棵进程树回收和真实模型验收尚未实现，参见[配对运行器的注册设计](paired-runner.md#注册设计)。
- **访客隔离**：`codex-isolation` 在 `win32` 上不提供隔离的访客认证。
- **进程树**：Windows 上没有进程组，取消、断线、撤销与退出时的进程树回收未做原生验收。

## 排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 设置里显示助手「尚未安装」，但终端能运行 | `PATH` 中只有无扩展名脚本（npm 的 cmd-shim 会写一个）、命令不在 `PATH` 中，或该 `.bat` / `.cmd` 的路径包含 `"`、`%`、控制字符 | 把 `AGENTSTUDIO_*_BIN` 指向可执行文件的绝对路径，或改用 WSL 2 |
| 助手已发现但无法使用（可能显示「登录配置无法确认」） | 参数或显式覆盖的路径包含 `"`、`%`、控制字符，或命令行过长；执行在启动前被拒绝 | 去掉这些字符、改用原生 `.exe`，或改用 WSL 2 |
| 取消后显示「停止尚未确认」 | `.bat` / `.cmd` 经 `cmd.exe` 启动，进程树无法确认已停止 | 手动确认本机进程已退出；需要可靠取消时改用原生 `.exe` 或 WSL 2 |
| 运行器拒绝启动 | 原生 Windows 不在支持范围 | 在 WSL 2 内运行 |
| 桌面端再次启动返回 503 | 目录 `fsync` 在 Windows 上 `EPERM` | 已跳过目录 `fsync`；桌面端在 Windows 上仍属未支持范围 |

## 验证范围

- WSL 2 与 Linux 的真实模型验收由 `.github/workflows/agentroom-web-wsl.yml` 覆盖；该工作流由 `workflow_dispatch` 或推送到 `codex/agentroom-web-acceptance` 触发，不在 PR 必跑 CI 内。
- 本机助手发现的 Windows 分支由 `apps/personal/server/local-agents.test.mjs` 的单元测试覆盖（注入平台，不依赖宿主系统），包括 `PATHEXT` 顺序、不选中无扩展名 shim，以及 POSIX 行为不变。
- `.bat` / `.cmd` 的参数往返由同一文件中仅在 Windows 运行的测试验证（真实 `cmd.exe`）。
- 拒绝规则（含 `"`、`%`、控制字符与长度上限）由同一文件的单元测试在任何平台验证，注入载荷 `x" & echo … & "y` 也在其中。
- 桌面端目录 `fsync` 的 Windows 分支由 `apps/desktop/test/personal-services-sync.node.test.ts` 覆盖（断言 `fsyncSync` 在 `win32` 分支不被调用）。
- 原生 Windows 尚未进入 CI；本页描述的原生行为以单元测试和 issue #236 的复现为准。
