# AgentRoom 联邦 IM 实施计划

> **For agentic workers:** Implement each independently testable task with superpowers:subagent-driven-development or superpowers:executing-plans.

**目标**为让不同 homeserver 的三位用户在 AgentRoom 里建立好友关系、聊天、授权并真实调用彼此的 Agent，在独立的 Agent 工作区和已授权的文件范围内协作。

**设计**见 [联邦 IM 架构设计](../specs/2026-11-29-federated-im-design.md)。继续使用个人 Messenger 的桌面壳、版本化作品、Decisions 和 PersonalWorker。Matrix 只持有联邦房间和传输，来源工作区决定调用、执行及资源访问。现有会话依其原后端读取。

## 实施顺序

1. **Matrix 会话。** 采用现有 Matrix SDK 版本。建立个人 utility 可用的加密会话、账号隔离的持久密钥和同步读取，再接固定 IPC 路由及 Messenger 会话列表。实现跨服邀请、好友卡、加密私聊和邀请制群。先跑加密恢复与同步回归，再用两个独立 homeserver 和三个测试账号验证。
2. **来源准入。** 在 `apps/personal/server/agent-call-permissions.mjs` 实现持久的请求、带版本的允许与拒绝、一次或长期授权、预算、幂等派发及撤销。用存储测试证明同一请求只被领取一次。将权限入口接到加密邀请及请求/回执，使用 PersonalWorker 真实运行，并以联系人和授权范围隔离会话。启用群中的调用与资料时重新验证受众。
3. **Agent 工作区。** 为既有 Agent ID 配置独立资料。常驻身份文件在每轮上下文中按权限加载。心跳和首次初始化有独立触发记录，按需目录只有经批准的操作才可访问。将选定的工作区内容和修订固定到接受记录，所有者可从 Agent 头像进入配置，远程编辑流转为面向所有者的版本化提案。公开名片和技能只显示已选中的字段。
4. **好友侧使用。** 好友接受时选择对该好友展示的 Agent，已采用且可共享的候选默认选中。好友详情展示对应名片，用户可从头像打开资料、申请使用或在授权期内进入独立对话。拒绝和撤销以来源回执显示。工具产物通过现有作品版本入口进入 Libraries。
5. **过渡与验收。** 为原 Friends 会话提供可核验的账号绑定和逐会话切换，保留旧历史入口。完成 [24 条 Eval 清单](2026-11-29-federated-im-eval.md) 的代码与真实运行证据，单独记录账号、设备、Agent 提供方、房间及可核验回执。

本机开发验证可以使用合成事件和适配器。E01–E24 的通过证据使用真实运行环境。切换到新会话、传输失联、密钥恢复、期限、重复请求和撤销优先做回归。
