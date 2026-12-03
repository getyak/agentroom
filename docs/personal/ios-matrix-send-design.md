# iPhone Matrix 发送状态和取消语义

范围为 iPhone 已加入的标准 Megolm 房间。纯文本继续通过原来的 `Timeline.send` 和 SDK 加密队列发送。[iPhone 传输层](../../apps/ios/Sources/RoomMatrixTransport.swift) · [固定 SDK 26.11.23](https://github.com/matrix-org/matrix-rust-components-swift/releases/tag/26.11.23) · [Swift 发送接口](https://github.com/matrix-org/matrix-rust-components-swift/blob/73da84886b8858695e579b6d50d5c845704dc11f/Sources/MatrixRustSDK/matrix_sdk_ffi.swift#L20112-L20156)

## 两个独立 homeserver 的合成证据

前一轮宿主探针完成 6 个检查点。`sendReply` 返回句柄时，最终加密请求仍在代理处扣留。关闭所选时间线后，原房间队列恢复并继续发送。两次成功的 SDK 事务、服务器事件和独立对端解密的消息及引用一致。

取消探针使用同一固定 SDK，完成 4 个检查点并记录 2 个布尔结果。队列暂停时显式调用 `abort` 返回 `true`，恢复队列后该事务仍无 HTTP 请求、远端事件和撤回。第二次在服务端提交密文、独立对端已解密、SDK 成功响应仍被扣留时调用，结果也为 `true`。释放响应后 SDK 用独立事务发出撤回，两个服务都记录了同一个目标和理由，对端已打开的时间线清除了正文。实验覆盖一次延迟成功响应。永久丢失响应、撤回被拒和签名 iPhone UI 的结果仍需另行验证。 [固定 Rust 版本的取消入口](https://github.com/matrix-org/matrix-rust-sdk/blob/f4a94ad6141846f9ddaa8be5117260d1311196b9/crates/matrix-sdk/src/send_queue/mod.rs#L3211-L3271) · [进行中的取消与后续撤回](https://github.com/matrix-org/matrix-rust-sdk/blob/f4a94ad6141846f9ddaa8be5117260d1311196b9/crates/matrix-sdk/src/send_queue/mod.rs#L1802-L1831) · [撤回派发](https://github.com/matrix-org/matrix-rust-sdk/blob/f4a94ad6141846f9ddaa8be5117260d1311196b9/crates/matrix-sdk/src/send_queue/mod.rs#L2582-L2610)

## 输入、队列和回执

| 阶段 | 应用可使用的事实与界面行为 |
| --- | --- |
| 草稿 | 文本留在当前编辑器内存。发送捕获不可变正文、草稿修订号和一次提交 ID。预检期间可以继续编辑。同一编辑器一次只交付一份草稿。 |
| SDK 未调用 | 房间、账号、选择、生命周期或内容预检未通过时，保留草稿，可再次主动提交。进入 SDK 前复用现有房间资格和 Megolm 检查。 |
| SDK 接收入队 | `Timeline.send` 返回句柄后，只清空仍匹配原修订的草稿。用户改动后又输入相同文本时，新修订保留。时间线用既有本地回声显示队列状态。 |
| 服务器接受 | SDK 的 `sentEvent(transactionId,eventId)` 将该房间的实际事务关联到服务器事件。没有收到这条通知时，只能以同一房间可确认的远端事件为准。服务器接受之后，对端同步、解密和已读仍是独立事实。 |
| 结果未知 | 调用 SDK 后抛出时，保留原草稿并提示在会话核对。当前编辑器在内存中保留每次未知提交的文本指纹，阻止相同内容再次提交，仍允许发送不同内容。后续提交的结果不会清除先前记录。应用层不重新调用发送或生成第二份事务来补旧结果。 |
| 取消草稿、取消发送和撤回 | 交付 SDK 前取消只影响本地草稿。日后若加队列取消，用户须看到可能撤回已经发出的消息，且明确确认该操作。`true` 与 `cancelledLocalEvent` 只说明队列处理了取消。已知事件 ID 的撤回另行确认，完成状态以该事件的服务器撤回证据为准，接收方此前可能已看到明文。 |
| 换房间、退后台和换账号 | 路由或账号退出时丢弃它的编辑器状态，旧提交无法清除新编辑器内容。当前页面消失不会撤回 SDK 队列中的消息。SDK 继续处理已接的用户意图，最终写入仍受 Matrix 服务的权限判断。 |

SDK 的 Swift `SendHandle` 暴露取消与重试方法，事务在房间队列通知和本地回声上出现。通知可能包含已有队列项或其他来源的发送。后续若增加详细回执，只在明确的同一设备、房间和实际事务之间关联，不能用正文、时间或下一个 `newLocalEvent` 猜配。Matrix 的重复提交范围为具体设备和请求路径。同一动作换成新的 SDK 调用会使用新的事务。 [固定 SDK Swift 句柄](https://github.com/matrix-org/matrix-rust-components-swift/blob/73da84886b8858695e579b6d50d5c845704dc11f/Sources/MatrixRustSDK/matrix_sdk_ffi.swift#L16786-L16819) · [SDK 发出服务器回执通知的顺序](https://github.com/matrix-org/matrix-rust-sdk/blob/f4a94ad6141846f9ddaa8be5117260d1311196b9/crates/matrix-sdk/src/send_queue/mod.rs#L871-L891) · [Matrix 事务标识](https://spec.matrix.org/latest/client-server-api/#transaction-identifiers) · [Matrix 撤回](https://spec.matrix.org/latest/client-server-api/#redactions)

## 可交付范围

1. 纯文本先交付精确修订和三种提交结果。宿主回归覆盖未调用、相同文本的新修订、未知状态和旧路由迟到的回调。后续原生验收可用现有发送入口压住最终 HTTP，验证一次点击只入队一次，换房间和恢复后不会重复投递或自动撤回。
2. 精确文本回复使用标准 SDK `sendReply`。首版仅支持当前标准房间中已载入、已解密、未经编辑或撤回的 `m.text` 原事件，排除已有回复关系、线程成员和线程根。选中时只保存事件 ID、发送者和时间线标识，摘要从当前可见事件取。调用 SDK 前核对设备身份，核对服务端房间创建、Megolm 和当前成员状态与 SDK 的事件 ID 一致，再核对当前 SDK 原事件。最后通过相同设备令牌读取指定房间的原始事件，要求准确的房间、事件、发送者和 Megolm 密文，且外层没有关系、撤回或替换。设备或时间线变化时拒绝提交。无法验证原消息时保留草稿，用户可以重新选择，或明确移除引用后再按发送。 [固定 SDK 回复实现](https://github.com/matrix-org/matrix-rust-sdk/blob/f4a94ad6141846f9ddaa8be5117260d1311196b9/crates/matrix-sdk-ui/src/timeline/mod.rs#L473-L484) · [Matrix 事件关系](https://spec.matrix.org/latest/client-server-api/#forming-relationships-between-events)
3. 如果将来要求在最后一个 HTTP 请求发出前再次应用当前页面授权，固定 Swift 接口还缺这层公有钩子。先以 SDK 自身房间队列和 Matrix 授权为边界，收窄对用户的承诺。保持附件发送、自定义联系人房写入、重启后的应用层恢复和显式撤回各自有独立的验收。

发送前身份确认到交付 SDK 最多接受 10 秒，最后一次原事件读取最多接受 4 秒。Friends 会话变更（包括同账号重新登录）、离开前台或切换时间线会使旧预检失效。原事件仍可能在最后一次响应之后被撤回，SDK 队列得以继续处理已提交的用户操作。两服 iPhone 夹具覆盖原事件精确引用、对端解密、已有引用不可选，以及发送前撤回后保留输入。压住最终 HTTP 与切换账号的设备验收需要单独运行。
