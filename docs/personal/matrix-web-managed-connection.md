# Matrix Web 受管账号连接

## 资格检查

在已有独立 Matrix Web HTTPS 部署及受管 Matrix 配置的 Friends 服务上，设置 `AGENTROOM_WEB_MATRIX_MANAGED_ELIGIBILITY=1` 可启用资格检查。受管 homeserver 必须使用 HTTPS。现有 Matrix Web 准入接口和原生连接沿用各自的授权流程。

从已配置的同站 HTTPS Matrix Web 源站，先用 Friends 的 `POST /api/friends/matrix-web/authorize` 取得当前 Cookie 的 `sessionBinding`，再通过带凭据的 `GET /api/friends/matrix-web/managed-eligibility` 查询。把绑定值放在 `X-AgentRoom-Matrix-Session` 请求头。跨源预检只允许该源站、`GET` 和这个头。实际请求同时需要 `Sec-Fetch-Site: same-site` 和当前有效的 `__Host-agentroom_account` Cookie。Cookie 替换后，即使还是同一个账号，也要重新取得绑定。

- `200 {"eligible":true}` 表示当前账号已在本服务的受管 homeserver 登记，且此 Cookie 对应的登录时间距今少于五分钟。
- `200 {"eligible":false,"reason":"managed_account_required"}` 表示当前账号尚未登记。
- `200 {"eligible":false,"reason":"recent_sign_in_required"}` 表示需要重新完成 Friends 登录。开放区间在五分钟整时结束，缺失或未来的登录时间也需要重新登录。
- 关闭时返回 `404`。启用时，没有有效 Cookie 返回 `401`，来源或绑定校验失败返回 `403`。

响应使用 `Cache-Control: no-store`，只包含自己的资格和适用的原因。查询读取 Friends 的登录和登记记录。当前用户界面继续使用现有 Matrix 连接方式。

## 设备签发与退役门槛

后续独立的、显式连接操作可使用两个步骤。先持久化一次预留，绑定当前 Friends 账号、浏览器会话、受管源站、预期 MXID 和服务端生成的新浏览器设备 ID。兑换前重新检查同一会话和近期登录。一次预留只发起一次 Synapse JWT 登录，并在原会话下限时重放已验证的签发回执。JWT 留在签发服务。浏览器用实际 `/account/whoami` 核对预留的 MXID 和设备，再用当前 Cookie 重验 Friends，随后才保存设备会话、初始化独立加密存储并开放现有 SAS 核验。现有设备的私有密钥保留在各自设备中。

开始上游签发前记录精确设备。浏览器中断、Cookie 被撤销或回执无人领取时，清理任务只退役该预留设备。持有令牌时，先用 `/account/whoami` 核对令牌与预留设备一致，再使用 `POST /_matrix/client/v3/logout`。Synapse 已签发但回执未知时，保留预留并阻止同一连接重发，交由已授权的管理面处理。

开放签发前要验证浏览器关闭和服务重启后的退役。把 Friends 会话撤销和退出作为退役触发点，覆盖浏览器已经关闭的情况。对于拿不到令牌的预留，Synapse 管理面提供按 MXID 和设备 ID 精确删除的操作。部署需先证明独立管理面只接收预留的精确设备，或者有可验证的短期设备凭据自动过期机制。短期 JWT 的过期时间只适用于断言。 [Friends 撤销和退出](../../apps/personal/server/friends-account.mjs) · [Matrix 设备注销](https://spec.matrix.org/v1.19/client-server-api/#post_matrixclientv3logout) · [Synapse 精确删除设备](https://element-hq.github.io/synapse/latest/admin_api/user_admin_api.html#delete-a-device) · [Synapse 令牌有效期](https://element-hq.github.io/synapse/v1.164/usage/configuration/user_authentication/refresh_tokens.html)

签发验收应组合真实同站 HTTPS Cookie、两台隔离 Synapse、受管 JWT 与浏览器 SAS，覆盖首次连接、授权丢失、错设备响应、两种回执丢失、服务重启及仅退役浏览器设备。
