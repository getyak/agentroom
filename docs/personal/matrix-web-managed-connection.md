# Matrix Web 受管账号连接

## 资格检查

在已有独立 Matrix Web HTTPS 部署及受管 Matrix 配置的 Friends 服务上，设置 `AGENTROOM_WEB_MATRIX_MANAGED_ELIGIBILITY=1` 可启用资格检查。受管 homeserver 必须使用 HTTPS。现有 Matrix Web 准入接口和原生连接沿用各自的授权流程。

从已配置的同站 HTTPS Matrix Web 源站，先用 Friends 的 `POST /api/friends/matrix-web/authorize` 取得当前 Cookie 的 `sessionBinding`，再通过带凭据的 `GET /api/friends/matrix-web/managed-eligibility` 查询。把绑定值放在 `X-AgentRoom-Matrix-Session` 请求头。跨源预检只允许该源站、`GET` 和这个头。实际请求同时需要 `Sec-Fetch-Site: same-site` 和当前有效的 `__Host-agentroom_account` Cookie。Cookie 替换后，即使还是同一个账号，也要重新取得绑定。

- `200 {"eligible":true}` 表示当前账号已在本服务的受管 homeserver 登记，且此 Cookie 对应的登录时间距今少于五分钟。
- `200 {"eligible":false,"reason":"managed_account_required"}` 表示当前账号尚未登记。
- `200 {"eligible":false,"reason":"recent_sign_in_required"}` 表示需要重新完成 Friends 登录。开放区间在五分钟整时结束，缺失或未来的登录时间也需要重新登录。
- 关闭时返回 `404`。启用时，没有有效 Cookie 返回 `401`，来源或绑定校验失败返回 `403`。

响应使用 `Cache-Control: no-store`，只包含自己的资格和适用的原因。查询读取 Friends 的登录和登记记录。当前用户界面继续使用现有 Matrix 连接方式。

## 预留与取消

使用同一个部署开关从独立 Matrix Web 调用 `POST /api/friends/matrix-web/managed-reservation`。请求携带当前 Cookie 和 `X-AgentRoom-Matrix-Session`，使用 `Content-Type: application/json`，预检允许这两个头。请求体为 `{"action":"reserve","attemptId":"<小写 UUID v4>"}` 或 `{"action":"cancel","attemptId":"<同一个 UUID>"}`。同一个显式操作沿用同一个 UUID，新的操作使用新的 UUID。两种操作都会重验当前登录仍有效、当前 Cookie 对应的登录未满五分钟，而且账号仍已登记。

- 成功预留返回 `200 {"reservationId":"…","deviceId":"ARWEB_…","expiresAt":…}`。设备 ID 由服务端随机生成，`expiresAt` 为 Unix 毫秒。预留最多有效两分钟，且至多持续到本次近期登录窗口结束。同一个 Cookie 在有效期内重试会取回原结果。
- 成功取消返回 `200 {"cancelled":true}`。同一个 Cookie 重复取消返回相同结果。提前送达的取消也会阻止之后到达的同一预留请求。
- Cookie 缺失或失效返回 `401`。Cookie 与准入绑定不符、尝试属于另一会话或账号，均返回相同的 `403`。原会话尝试已经取消、过期，或该会话已有另一条有效预留时，返回 `409`。达到尝试上限返回 `429`。

有效预留的 Matrix 源站及预期 MXID 只保存在 Friends 服务。预留和取消只改 SQLite。会话、登记、过期清理和写入在同一个事务中检查。达到新尝试上限后，符合资格的原会话仍可读取已有的有效预留或取消已记录的尝试。

每个浏览器会话有一条有效预留和最多八条保留的尝试记录，每个 Friends 账号最多保留 32 条。取消和过期之后保留尝试 ID、经过散列的账号与会话范围以及保留期限。设备 ID、预留 ID、Matrix 源站和 MXID 会清空。已授权的后续操作按索引清理旧记录，原登录失去预留资格五分钟后即可释放配额，Cookie 先到期时按其到期时间。已结束的尝试在原会话符合资格时无法重用。此阶段使用 Friends 配置和本地账号记录，不签发 Matrix 凭据。

## 设备签发与退役门槛

后续兑换步骤重新检查同一会话和近期登录。一次预留只发起一次 Synapse JWT 登录，并在原会话下限时重放已验证的签发回执。JWT 留在签发服务。浏览器用实际 `/account/whoami` 核对预留的 MXID 和设备，再用当前 Cookie 重验 Friends，随后才保存设备会话、初始化独立加密存储并开放现有 SAS 核验。现有设备的私有密钥保留在各自设备中。

隔离的 Synapse 1.164.1 实验丢弃了一次已经完成的 JWT 登录响应。响应丢失后，预留设备和首枚令牌仍然有效。以同一设备 ID 再登录会生成另一枚令牌，首枚令牌也继续有效。使用管理员精确删除该账号与设备后，两枚令牌均失效，同账号的另一台设备和另一账号的同 ID 设备均保持有效；普通令牌执行管理删除返回 `403`。 [固定版本 JWT 登录](https://github.com/element-hq/synapse/blob/v1.164.1/synapse/rest/client/login.py#L472-L510) · [固定版本令牌写入](https://github.com/element-hq/synapse/blob/v1.164.1/synapse/handlers/auth.py#L1016-L1037) · [固定版本设备删除](https://github.com/element-hq/synapse/blob/v1.164.1/synapse/rest/admin/devices.py#L77-L91)

开始上游签发前记录精确设备。浏览器中断、Cookie 被撤销或回执无人领取时，清理任务只退役该预留设备。持有令牌时，先用 `/account/whoami` 核对令牌与预留设备一致，再使用 `POST /_matrix/client/v3/logout`。Synapse 已签发但回执未知时，保留预留并阻止同一连接重发，交由已授权的管理面处理。

开放签发前要验证浏览器关闭和服务重启后的退役。把 Friends 会话撤销和退出作为退役触发点，覆盖浏览器已经关闭的情况。对于拿不到令牌的预留，Synapse 管理面提供按 MXID 和设备 ID 精确删除的操作。部署需先证明独立管理面只接收预留的精确设备，或者有可验证的短期设备凭据自动过期机制。短期 JWT 的过期时间只适用于断言。 [Friends 撤销和退出](../../apps/personal/server/friends-account.mjs) · [Matrix 设备注销](https://spec.matrix.org/v1.19/client-server-api/#post_matrixclientv3logout) · [Synapse 精确删除设备](https://element-hq.github.io/synapse/latest/admin_api/user_admin_api.html#delete-a-device) · [Synapse 令牌有效期](https://element-hq.github.io/synapse/v1.164/usage/configuration/user_authentication/refresh_tokens.html)

签发验收应组合真实同站 HTTPS Cookie、两台隔离 Synapse、受管 JWT 与浏览器 SAS，覆盖首次连接、授权丢失、错设备响应、两种回执丢失、服务重启及仅退役浏览器设备。

## 从已登录的 Matrix 设备批准连接

下一条可独立验证的路线由用户的 Mac 或 iPhone 批准当前浏览器。已登录的 Matrix 设备用本人的会话请求一个短期登录令牌。Synapse 通过 `m.get_login_token` 宣告能力，默认关闭，启用后保留用户交互式认证。此前的 Friends 登录只确认 AgentRoom 账号。Matrix 账号仍由各自 homeserver 验证。曾通过托管 JWT 登录但没有可用交互认证方式的账号继续使用已有的 Matrix 登录入口。 [Matrix 能力](https://spec.matrix.org/v1.19/client-server-api/#mget_login_token-capability) · [Synapse 配置](https://element-hq.github.io/synapse/v1.164/usage/configuration/config_documentation.html#login_via_existing_session)

这条路线的签发权限来自批准设备的 Matrix 账号。Friends 持有连接请求、绑定和加密回执。浏览器持有独立设备凭据和本地加密密钥。初版沿用受管账号预留。适配自建 homeserver 时单独核对允许源站、账号绑定和交互认证支持。当前版本只预留设备，以下兑换交互进入隔离验收后再实现。

1. 浏览器在当前 Friends Cookie 下预留新设备。本标签页生成一次性回执密钥，提交公钥和尝试 ID。用户通过已登录的 Mac 或 iPhone 扫描浏览器显示的一次性连接码，核对浏览器源站、Matrix 账号、homeserver 和两端短码。连接码直接绑定浏览器公钥和预留标识。双方使用经审查的认证密钥交换，先对各自临时公钥作承诺，核对后才使用包含双方公钥、随机挑战、源站、新设备和预留 ID 的交换记录。Friends 作为消息转发方，持有公钥和记录，私钥保存在终端。上线验收覆盖中间人替换公钥和重放短码。当前 Friends 账号与已登录 Matrix 账号须同时匹配预留记录。
2. 用户确认来源与短码，并完成 homeserver 要求的交互认证。批准端先向自己的 homeserver 核对当前 MXID 和设备，再请求一次性令牌。保留令牌直到在批准端兑换或过期。批准端用持久操作 ID 和预留的精确设备 ID 进行一次兑换。原生登录令牌及用户认证内容只留在批准端这一跳。 [短期登录令牌](https://spec.matrix.org/v1.19/client-server-api/#post_matrixclientv1loginget_token) · [固定版本签发](https://github.com/element-hq/synapse/blob/v1.164.1/synapse/rest/client/login_token_request.py#L90-L124) · [固定版本兑换](https://github.com/element-hq/synapse/blob/v1.164.1/synapse/rest/client/login.py#L512-L540)
3. 批准端核对新凭据的 `/account/whoami`，然后再次核对批准设备的 Matrix 会话与当前 Friends 绑定。任一核验失败都停止交付，按预留范围退役新设备。只向同一预留提交有短期时限的加密回执，绑定协议版本、精确浏览器源站、新设备、预留 ID、当前 Friends 会话及原公钥。浏览器用本标签页私钥核验并解封，再用现有 `/account/whoami`、Friends 重新准入和设备确认流程激活。两套权威之间存在短暂的独立核验窗口。过期和撤销仍由原设备台账收敛。恢复 Matrix 历史沿用账号的交叉签名和密钥恢复。 [自我身份核验](https://spec.matrix.org/v1.19/client-server-api/#get_matrixclientv3accountwhoami)

| 失效场景 | 保留或结束操作 |
| --- | --- |
| 浏览器换账号、关闭原标签页或替换公钥 | 原 Cookie 和公钥绑定失效，未下发的凭据交给退役流程。用户在新的标签页重新确认。 |
| 批准前撤销原生 Matrix 会话或 Friends 关系 | 原生端重新核对两个来源。当前会话、预留和批准端在兑换前均须可用。 |
| 兑换成功后浏览器响应丢失 | 同一标签页与原 Cookie 可以恢复同一份加密回执。回执过期、原会话撤销或客户端失去私钥时，转入原设备退役。 |
| homeserver 已写入设备，批准端未收到 HTTP 成功回执 | 保留原设备和发送记录，禁止重发。用已取得的对应设备令牌可精确登出。结果未知时，已登录设备的删除动作仍受 homeserver 交互认证，自动退役须另有经过验收的权威。 |

首轮用固定版本 Synapse 和两台合成设备验证账号能力、交互认证挑战、一次性令牌兑换与精确设备 `whoami`。`node dev/matrix-existing-device-acceptance.mjs` 需要受管的 `DEV_ARTIFACT_DIR`、固定版本 Synapse 的 `AGENTROOM_SYNAPSE_PYTHON` 以及桌面工作区依赖，使用新建的隔离工作目录和合成账号。它检查重复兑换、另一账号读取和当前账号的精确删除。产品工作还需验证未确认的请求过期、另一标签页不能领取、撤销覆盖兑换后回执以及管理面只影响预留设备。批准端在网络断开时仍须保留待退役范围。源站未提供自动精确退役时，继续保持公开签发关闭。 [Matrix 设备删除](https://spec.matrix.org/v1.19/client-server-api/#delete_matrixclientv3devicesdeviceid)
