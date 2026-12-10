# 可信来源机器人通知（默认关闭）安全说明

本文件记录 `feat/card-content-and-trusted-review` 工作树中可信通知入口的设计、已核实事实、未实测项与残余风险。该分支只包含卡片读取（A）、可信通知的识别与只读诊断（B）以及面板名单与群选择（D），**不包含自动评审派发**。只做了本地代码与合成事件测试，未安装、未修改线上配置或租户权限、未访问真实群消息或凭据、未推送、未对真实 PR 发起评审或批准。

## 1. 现有过滤与本次改动位置

- 原有入口在 `src/worker/feishu/messageParser.ts` 的 `parseFeishuMessageEvent`：`sender.sender_type !== 'user'` 直接丢弃，因此机器人/应用消息（`sender_type` 为 `app` 或 `bot`）在用户路径上永远不触发。
- 本次新增独立入口 `src/worker/feishu/trustedNotification.ts`，在 `src/worker/feishu/botManager.ts` 的 `im.message.receive_v1` 处理器里先于用户解析器执行。
- 用户消息返回 `not-applicable`，仍走原解析器与 `evaluateTriggerRules`；白名单、管理员、私聊与 @ 规则完全不变。可信入口不会把来源机器人加入 `allowUsers` / `adminUsers`。

## 2. 事件与身份字段（已核对的公开资料）

`@larksuiteoapi/node-sdk` 的 `im.message.receive_v1` 处理参数（`types/index.d.ts`）包含：

- `sender.sender_type: string`（SDK 类型只标 `string`，没有枚举）
- `sender.sender_id.open_id? / user_id? / union_id?`
- `message.chat_id`、`chat_type`、`message_id`、`message_type`、`content`
- `message.mentions[]`（`id.open_id`、`mentioned_type`、`name`）
- 顶层与 `sender` 上的 `tenant_key`

`sender_type` 的实际取值来自公开文档，不是猜测：

1. `im.message.receive_v1` 事件文档把 `sender_type` 描述为 `"user"（用户）` 或 `"bot"（机器人）`，并说明可用它区分 user/bot：<https://open.feishu.cn/document/server-docs/im-v1/message/events/receive>
2. 消息列表 API 文档把 `sender_type` 列为 `user` / `app` / `anonymous` / `unknown`：<https://open.feishu.cn/document/server-docs/im-v1/message/list>
3. Lark 国际站的事件页只写了 `user`：<https://open.larksuite.com/document/server-docs/im-v1/message/events/receive>

因此本实现把 **`app` 与 `bot` 视为同一种应用发送者**，只做精确白名单匹配；`anonymous`、`unknown`、`system` 及其他任何值一律拒绝，不因“看起来像机器人”而放宽。诊断里的 `senderTypeToken` 会记录脱敏后的真实 token（见第 5 节），下一次真实事件即可核实当前租户到底发的是 `bot` 还是别的值。

关键结论：

1. 事件里**没有**来源应用的 `app_id` 字段，可用稳定身份只有 `sender_id.open_id`。
2. `sender_type` 为 `app`/`bot` 时 Feishu 是否一定填充 `sender_id.open_id`，**无法从本地源码或离线类型确定**，必须在真实租户实测；缺失时以 `sender_identity_missing` fail closed。
3. 结构化提及以 `message.mentions[].id.open_id` 为准；显示名、正文里的 `@名字`、卡片自称身份都不是身份证明。

## 3. 接受条件（缺一即拒绝）

同时满足以下全部条件才视为“已验证通知”（也仅到此为止，见第 4 节）：

1. `sender_type` 归一化后属于精确白名单 `app` / `bot`（用户消息交给原路径，应用发送者永不进入用户解析器、管理员或 GitHub 写入路径；`anonymous` / `unknown` / `system` 等一律拒绝）。
2. 配置 `trustedNotifications.enabled === true`。
3. 群范围可解析：缺失按旧的 `chat` 处理，`anyGroup` 必须显式保存；其他值一律拒绝（`scope_invalid`），不猜测、不隐式放宽。
4. 统一的允许发送者名单 `triggers.allowUsers` 非空；用户与多个受信通知机器人可混填，不再有第二份来源机器人名单。
5. `chat` 范围需要至少一个群：优先使用旧配置的非空 `chatId`（保持旧范围，不在加载时扩大）；否则使用合并后的 `triggers.allowChats` 列表，事件 `message.chat_id` 必须与其中一项精确相等。两者都为空时报 `chat_unset`，绝不自动变成 `anyGroup`；群不匹配报 `chat_mismatch`。`anyGroup` 不要求群绑定，但事件仍必须是本机器人收到、可见的群消息。
6. 本机器人 `botOpenId` 非空。
7. `sender.sender_id.open_id` 存在，且精确出现在 `triggers.allowUsers` 中（不按显示名、正文 @ 或 ID 外观猜身份）。
8. 发送者不等于本机器人 `botOpenId`（拒绝自身，防回环）。
9. 若顶层与 `sender.tenant_key` 同时存在，则必须相等。
10. 群类型属于 `group` / `topic` / `topic_group`。
11. `message.mentions[]` 中存在 `id.open_id === 本机器人 botOpenId` 的结构化提及。
12. 可见内容（文本、富文本、卡片可见文本与可见链接）中**恰好一个**不同的 GitHub PR。以下形式都归一化到同一个 `.../pull/<n>`，不会因按钮而误判为两个 PR：`/files`、`/commits`、`?query`、`#fragment`、`.diff`、`.patch`；但指向另一个编号的 `.diff` 仍算第二个 PR。回调值、表单值、隐藏模板数据不参与提取。
13. **卡片正文回退**（仅 `message_type === 'interactive'` 且事件自带内容里一个 PR 都没有时）：用已认证的飞书 client 调 `im.v1.message.get`，以 `card_msg_content_type=user_card_content` 读取同一条消息的原始卡片 JSON，失败时回退普通格式，再交给**同一个**共享解析器与唯一 PR 归一化。只有同时满足以下条件才采用返回值：返回条目的 `message_id` 与事件一致、`chat_id` 与事件一致（绝不跨群）、未被删除、`msg_type` 仍为 `interactive`。任何不一致、`chat_id` 缺失（权限不足）、读取失败、空内容，都维持原来的 `pr_missing` 拒绝。事件自身已经出现两个不同 PR 时为 `pr_ambiguous`，不再回退（原始卡片只能增加链接、不能减少，避免猜测）。
14. 消息 ID 未在冷却窗口内处理过（同一事件重投只处理一次），且同一 `(群, 来源机器人, PR, head 提交)` 未在 10 分钟冷却内重复触发。去重键包含 head，因此作者推送新提交后可以再次评审；冷却只抑制同一 head 的短时间重复通知，绝不跨 head 生效。

任一不满足都 fail closed。

## 4. 执行通道：仅诊断，不派发

通过全部证明的通知**不会**启动 Agent，也**不会**写 GitHub。`src/worker/feishu/botManager.ts` 在接收后只做两件事：

1. 写一条脱敏诊断：`verified dispatch=disabled reason=feature_not_enabled github=none`；
2. 调用 `VerifiedTrustedSenderRegistry.record()` 记住“同一机器人、同一群、同一租户、同一 app 发送者 open_id”这一事实，供面板复用。

随后立即 `return`。普通用户消息路径（`parseFeishuMessageEvent` → `evaluateTriggerRules` → `handlers.onMessage`）完全不受影响。

本工作树中不存在以下内容：

- `src/worker/feishu/trustedReview.ts`；
- `MessagePipeline.handleTrustedNotification` 或任何 `onTrustedNotification` 派发回调；
- 任何 `gh` 调用、PR 读取、评论、批准、合并、auto-merge、merge queue 或 `git push` 代码；
- 任何以操作者身份启动评审 Agent 的路径。

`trustedNotification.ts` 中也不存在评审提示词或执行策略代码：没有固定评审 system prompt、没有构造评审提示词的函数、没有隔离执行器的判定与降级逻辑。`TrustedNotificationGate` 中基于 head 的冷却函数（`admitReview` / `admitSkipNotice`）保留在模块中并有单元测试，但本工作树没有任何派发路径消费它们；运行期只使用消息级去重（`admitMessage`）。

### 4.1 为什么本 PR 不含自动评审派发

以操作者身份派发 Agent、并代表操作者发表 GitHub 评论或批准，属于维护者内部的评审流程，涉及权限与责任边界，不适合随上游插件发布。本工作树因此不包含任何评审派发、提示词或执行策略代码；若未来要引入，必须先由宿主提供可验证的隔离只读执行器（独立身份、无 GitHub 写入、无任意命令），并另行提交设计。

### 4.2 保留的既有安全约束

来源机器人精确 `open_id`、结构化 @、唯一 PR、租户一致性、自身消息防回环、卡片内容仅作数据、消息级去重等全部保持不变（见第 3 节）。可信通道不会把来源机器人加入 `adminUsers`，也不给它审批卡片、切换工作区或命令能力。

## 5. 诊断（最小隐私）

日志 scope 为 `trusted-notify`，拒绝行只含枚举与布尔，以及一个脱敏的发送者类型 token：

```
arrival=yes senderType=app senderTypeToken=bot msgType=text chatType=group scope=chat chatMatch=no senderMatch=yes mentionMatch=no prFound=no reason=chat_mismatch
```

通过校验的通知只有两行：

```
arrival=yes senderType=app senderTypeToken=bot msgType=interactive chatType=group scope=chat chatMatch=yes senderMatch=yes mentionMatch=yes prFound=yes reason=accepted
verified dispatch=disabled reason=feature_not_enabled github=none
```

同一 `message_id` 重投时额外标记：

```
arrival=yes ... reason=accepted gate=duplicate_message
```

- 没有任何 `dispatch=started` / `dispatch=failed` / `github=comment` / `github=approve` 行，因为不存在派发与 GitHub 写路径。
- `senderTypeToken` 只保留 `[a-z0-9_-]`、最多 16 个字符的小写原始值；缺失为 `none`，超长或含其他字符一律为 `invalid`（不会截断成半截 ID）。它用于核实租户真实的 `sender_type`（例如现场日志只显示归一化后的 `other`，新 token 会直接给出 `bot`/`app`/其他值）。
- `msgType` 是事件 `message_type` 的枚举化脱敏值：只保留 `[a-z0-9_-]`、最多 32 个字符的小写原值；缺失为 `none`，超长或含其他字符一律为 `invalid`。用于区分“这次到底是文本还是卡片（`interactive`）”，不含正文、消息 ID、群 ID 或其他标识。
- 不记录正文、消息 ID、群 ID、open_id、tenant_key、PR URL、命令输出、密钥或原始事件。
- 拒绝原因包括：`trusted_disabled`、`not_configured`、`scope_invalid`、`bot_identity_unavailable`、`unsupported_sender_type`、`malformed_event`、`untrusted_chat`、`chat_unset`（`chat` 范围没有任何群）、`chat_mismatch`（配置了别的群）、`sender_identity_missing`、`self_message`、`untrusted_sender_bot`、`tenant_mismatch`、`mention_missing`、`pr_missing`、`pr_ambiguous`、`non_canonical_pr`；去重时额外标记 `gate=duplicate_message`。
- 面板在「允许的发送者（Open ID）」附近固定显示一行“仅诊断”说明：通过校验的通知只记录诊断并记住来源发送者，不启动 Agent、不评论、不批准、不合并、不推送；没有独立的「可信来源机器人通知」卡片或专用勾选框。

## 6. 所需配置

```json
{
  "triggers": {
    "allowUsers": ["ou_某个用户", "ou_通知机器人A", "ou_通知机器人B"],
    "allowChats": ["oc_指定群的真实 chat_id"]
  },
  "trustedNotifications": {
    "enabled": true,
    "scope": "chat",
    "chatId": ""
  }
}
```

- 只有一份「允许的发送者（Open ID）」名单（`triggers.allowUsers`），用户与多个受信通知机器人混填；每行一个或逗号分隔，空白清理并去重。`adminUsers` 与拒绝名单保持独立。
- 面板只有一处群列表输入，位于「可选群范围」内，且只在「指定群」时渲染；它写入 `triggers.allowChats`。这个列表同时用于普通用户消息的群放行，因此合并界面不会静默丢失已保存的群；切到「不限群」时会明确提示这些群仍放行普通用户消息、但不再约束可信通知。
- `scope: "chat"` 为默认：优先使用旧配置的非空 `chatId`（保持旧范围），否则使用 `allowChats`；两者都为空时报 `chat_unset`。`scope: "anyGroup"` 是显式选择，不要求群，但空列表、字段缺失或旧配置迁移**都不会**自动变成这一范围。
- 旧配置的 `trustedNotifications.chatId` 在加载时原样保留，**不会**被复制进 `triggers.allowChats`（那会顺带放宽普通用户消息的群访问）。面板显示“旧配置的指定群仍只对可信通知生效”；操作者显式编辑群列表并保存后，`chatId` 清空，改由 `allowChats` 统一决定两个用途。
- 旧配置的 `trustedNotifications.senderBotOpenId` 在加载时合并进上述同一名单，不丢 ID、不新增第二份名单；旧配置默认保持 `chat` 与原有 `chatId`，普通编辑不会放宽。
- 未提供或 `enabled: false` 时完全关闭（默认）。启用后也只记录诊断，不需要 `gh`，不会产生任何 GitHub 写操作。
- 面板没有独立的启用开关：在统一名单区域选择可选群范围（或编辑「允许的群」/ 使用已核实发送者）并保存，才写入 `enabled: true`；仅打开页面、保存无关设置或删除旧控件都不会改变原有的 `enabled` 值，也不会把旧配置放宽到 `anyGroup`。若「指定群」下群列表为空且没有旧 pin，保存会被拒绝并提示明确选择「不限群」，不会静默放宽。
- 群列表按钮只读取当前机器人已加入的群，按需分页/按名称搜索；无法读取时提示并保留手动输入，不自动申请权限、不读取群消息。

## 7. 可以安全上线的部分与仍需真群验证的点

### 可以安全上线（纯本地、失败即关闭、无副作用）

1. 默认关闭、按统一允许发送者名单中的精确 `open_id` 判定；`chat` 范围再叠加合并后的群列表（或旧 pin），`anyGroup` 必须显式选择，缺任一证明即拒绝。
2. 自身拒绝与消息级去重（防回环、防重投）；运行期不读取 GitHub、不调用 `gh`。
3. `.diff` / `.patch` / `/files` 等同一 PR 子资源归一化，避免把一个 PR 误判为两个，同时不让不同编号的 `.diff` 逃过歧义检测。
4. 卡片正文回退范围极窄：仅 `interactive` 且事件自带内容无 PR 时，才按事件自身的 `chat_id` + `message_id` 读取同一条消息的原始卡片；严格校验返回条目的 `message_id`/`chat_id` 一致、未删除、仍为卡片，不一致或读取失败一律维持 `pr_missing`。绝不跨群、不按标题/正文猜 PR、不用 GitHub 搜索兜底。
5. 最小隐私日志（枚举、布尔、脱敏 `senderTypeToken` 与 `msgType`、固定的 `dispatch=disabled github=none`）与面板“仅诊断”说明。
6. 普通用户流程完全不变（白名单、管理员、私聊、@ 规则原样保留）；合并群列表不会把旧通知 pin 复制进用户放行范围。
7. **不派发**：合法通知的终点是一条诊断日志和一条已核实发送者记录；工作树中没有 Agent 派发、评论、批准、合并或推送代码。

### 仍需真群 / 真租户验证（未实测）

1. **租户授权未核实**：仓库当前只申请 `im:message.group_at_msg:readonly`（`qrOnboarding.ts`、README）。要接收“其他机器人 @ 本机器人”的群消息，通常需要 `im:message.group_at_msg.include_bot:readonly`。本环境无法访问该租户的权限管理，也未从官方文档页取到可解析的 scope 列表，因此该 scope 的准确 ID、是否已开通、事件是否真的会推送，**均未实测**。若未授予，事件不会到达，诊断里不会出现 `arrival` 日志。
2. **真实 `sender_type` token 未实测**：公开文档在 receive 事件写 `user`/`bot`，在消息列表写 `user`/`app`/`anonymous`/`unknown`。本实现只按精确白名单接受 `app` 与 `bot`，并新增 `senderTypeToken` 记录真实值；下一次真实事件即可确认当前租户给的是哪一个，不需要再猜。`app`/`bot` 是否一定带 `sender_id.open_id` 仍未知；缺失时 `sender_identity_missing` fail closed，不会误触发。
3. **长连接无逐事件签名**：来源真实性依赖 SDK 用应用凭据建立的已认证长连接与 Feishu 填充的 sender 字段；未做 webhook 那类逐事件签名校验。
4. **未做真实群消息、真实卡片、真实凭据测试**；PR 提取只支持 `https://github.com/<owner>/<repo>/pull/<n>`（含 `.diff`/`.patch` 子资源），不含 GitLab/企业域名。
5. **卡片正文回退的租户权限与返回格式未实测**：需要机器人能以自身身份读取该条群消息（`im:message` / 群历史读取类权限）。`im.v1.message.get` 的 `card_msg_content_type=user_card_content` 是否对“其他机器人发出的卡片”返回带按钮 URL 的原始 JSON、旧租户是否支持该参数（失败会回退普通格式），都只能在真群确认。若返回的 `body.content` 仍只是已渲染内容（不含按钮目标），结果会维持 `pr_missing`，这是预期内的 fail closed，不会猜测。

## 8. 已运行的校验

- `npm test`：99 个用例全部通过（20 个 suite）。覆盖：`app` 与 `bot` 两个精确应用发送者类型、`anonymous`/`unknown`/`system` 仍拒绝、历史上下文把 `bot`/`app` 都标为 Bot 而不是用户、脱敏 `senderTypeToken`、`msgType` 枚举化脱敏、`chat` 范围跟随合并 `allowChats`、`chat_unset` 与 `chat_mismatch` 的区分、`anyGroup` 忽略群列表、旧 `chatId` pin 优先且不复制进 `allowChats`、迁移保留群值且不扩大用户访问、跳过通知每 PR 每窗口一次、消息级去重、按 head 的冷却单元（gate 单元测试）、面板群输入仅在「指定群」渲染、不限群无群输入、隐藏列表提示、旧 pin 提示、空列表启用前警告、无开关启用规则。
- 卡片正文回退覆盖：事件为 `interactive` 但内容无 URL、原始卡片有唯一 PR 时接受（且只取按钮可见 `open_url`，隐藏 `value` 中的另一 PR 不参与）；原始卡片含两个不同 PR 仍 `pr_ambiguous`；`chat_id`/`message_id` 不匹配、`chat_id` 缺失、已删除、`msg_type` 非 `interactive`、权限错误、读取抛错等情况均维持 `pr_missing`。
- 合成事件实测（esbuild 打包源码后运行）：`sender_type=bot` 被接受；`app` 同样接受；`anonymous`/`unknown`/`system` 均为 `unsupported_sender_type`；`chat` 范围分别得到 `chat_mismatch` 与 `chat_unset`；`anyGroup` 在别的群仍接受；旧 pin 迁移后仍优先，`allowChats` 未被注入。
- `npx tsc --noEmit`：通过。
- `npm run build`：通过（`dist/worker.mjs`、`dist/panel.js`、`dist/panel.css`）。
- `npm run validate`：`orca-plugin.json: ok`。
- 未安装、未修改真实配置、未推送；未实际打开 Orca 面板、未对真实 PR 运行 `gh`。组件渲染断言由测试内的 Preact + 最小 DOM 完成。
