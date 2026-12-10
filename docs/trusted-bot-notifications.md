# 可信来源机器人通知（默认关闭）安全说明

本文件记录 `feat/read-interactive-card-content` 工作树中可信通知入口的设计、已核实事实、未实测项与残余风险。只做了本地代码与合成事件测试，未安装、未修改线上配置或租户权限、未访问真实群消息或凭据、未推送、未对真实 PR 发起评审或批准。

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

## 4. 执行通道：已启用自动评审（可评论与批准，不合并）

用户在确认风险后决定：通过全部证明的通知不再只记录，而是启动一次**固定的自动评审任务**。评审 Agent 在本机 Orca 工作区执行；GitHub 写操作由桥接在核对后完成，Agent 本身不被要求也不被信任去写 GitHub。

### 4.1 固定任务

- 复用 `dispatchPrompt` / `executeAgentTask` 的会话与工作区机制，但会话键固定为 `trusted-pr-review::<chatId>`，每个来源群一个专用评审会话。
- system prompt 固定为 `TRUSTED_REVIEW_SYSTEM_PROMPT`，**不使用**操作者为机器人配置的 system prompt；因此卡片/通知无法借自定义提示词扩大行为。
- 用户提示固定为 `buildTrustedReviewPrompt(prUrl)`，唯一变量是已校验的规范化 PR URL；卡片正文、标题、提及者、来源机器人文字都不进入提示词。
- `safetyMode` 固定为 `read-only`（仍只是提示词层面的附加约束，不是沙箱）。
- 评审 Agent 必须给出结论，并以机器可读的一行结束：`<<<TRUSTED_REVIEW_VERDICT: approve>>>` 或 `<<<TRUSTED_REVIEW_VERDICT: comment>>>`。缺少 approve 标记时一律按“仅评论”处理。

### 4.1.1 Agent 与工作区解析（与普通消息一致）

- 可信评审与普通消息共用 `resolveDispatchAgentId()`：会话覆盖 → `bot.agentId` → 工作区 `defaultAgentId` → `getDefaultAvailableId()`。因此 `bot.agentId` 为空、绑定工作区 `defaultAgentId` 也为空时，仍会退回本机默认可用智能体，而不是空 id 启动。
- 解析结果以 `dispatch=resolving agentSource=…` 记入日志，便于确认真实取值来源。
- 工作目录按“绑定工作区路径 → `bot.cwd` → Orca 默认目录”依次取第一个**在本机实际存在**的目录；绑定路径不可用时不再直接失败。若全部不存在，保留第一个候选并交由 Agent 报错，行为与普通路径一致。
- 评审会话正忙（同一群已有评审在跑）与机器人并发上限命中都会给出 `session_busy`；会话启动阶段解析不出会话则给出 `session_start_timeout`，两者文案与 code 不同。

### 4.2 绝不合并

代码层面**没有** merge / auto-merge / merge queue / push 的调用：

- 桥接对 GitHub 只暴露四个动作：读取 `gh` 当前账号、读取 PR 状态/head/CI、发一条评论、批准（可选）。
- `assertNoMergeOrPushArgs()` 在 runner 入口再次拒绝 `gh pr merge`、`gh pr merge-queue`、`gh repo sync`、`git push`、`--auto` / `--auto-merge` 等命令形态。
- systemPrompt 明确禁止合并、auto-merge、合并队列、推送与 force-push；回复群的消息也写明“不合并、不开启 auto-merge、不加入合并队列、不推送代码”。

### 4.3 批准前的核对与降级

评审完成后，桥接先发一条 PR 评论，再决定是否批准：

1. 重新读取 `gh` 当前账号；账号为空或与评审开始时不同 → 只评论。
2. PR 状态必须仍是 `OPEN`；已关闭/已合并 → 只评论。
3. head commit 必须与评审开始前捕获的提交一致；head 已变化 → 只评论，绝不批准。
4. CI 仍在进行 → 只评论；CI 未通过 → 只评论。
5. PR 仍是草稿 → 只评论。
6. `gh pr review --approve` 被拒绝（例如审批权不足、作者不能批准自己的 PR、状态刚变化）→ 评论保留，如实回复“已评论 / 未批准”。

评审 Agent 失败、超时、返回空结论，或评论写入失败时，桥接回复一条简短失败说明（`未写 GitHub，未批准`），不会静默，也绝不会声称已批准。

### 4.4 复审：同一 PR 的新提交

首次评审未批准后，作者可以继续推送。桥接按下述规则区分“同一提交的重复通知”和“新提交的复审”：

1. **消息级去重**：同一 `message_id` 只处理一次，事件重投不会重复派发。
2. **PR 级去重带上 head**：键为 `(群, 来源机器人, PR, head SHA)`。同一 head 在短冷却内重复通知会被抑制；head 变化则是新的键，立即允许再次派发。冷却绝不跨 head 生效。
3. **派发前先读 head**：用 `gh` 读取当前 head、state、draft 与 CI。拿不到 head（`gh` 未安装/未登录/读取失败/账号不可用）时**不盲目放行**：本次跳过、不调用评审 Agent、不写 GitHub，并向来源群回复一次“无法确认 PR 的当前提交版本，已跳过”。同一 PR 在窗口内的重复通知只回复一次，避免刷屏。
4. **复审的批准仍按 4.3 全量核对**：gh 账号、PR 仍 `OPEN`、未合并、未草稿、head 仍等于本次评审开始时读到的提交；任一不满足只评论不批准。
5. **结论区分轮次**：回复与 GitHub 评论都会标注“首次评审”或“更新后复审”，并区分“首次评审未批准 / 复审未通过，未批准 / 首次评审通过并已批准 / 更新后的提交复审通过，已批准”。

### 4.5 保留的既有安全约束

来源机器人精确 `open_id`、结构化 @、唯一 PR、租户一致性、自身消息防回环、消息级去重与按 head 的 `(群, 来源机器人, PR, head)` 冷却、卡片内容仅作数据等全部保持不变（见第 3 节）。评审路径不会把来源机器人加入 `adminUsers`，也不给它审批卡片、切换工作区或命令能力。

### 4.6 残余风险：提示词不是沙箱

本插件是 `trusted-worker`，以操作者用户权限运行。评审 Agent 仍是一个拥有本机工具权限的通用 Coding Agent；固定提示词与 `read-only` 只是指令，**无法从技术上阻止**它自行调用 `gh pr merge`、`git push` 或执行任意命令。桥接自身的代码只会评论/批准、绝不合并，但这不构成对 Agent 进程的隔离。PR 正文、diff 与评论同样可能包含提示词注入，Agent 的 `approve` 结论也只应视为评审意见，不能当作权限证明。

若要彻底消除该风险，需要 Orca/宿主提供可验证的隔离只读执行器（独立身份、无 GitHub 写入、无任意命令），并通过 `resolveExecutionPolicy` 的 `host-sandbox` 校验。本版本没有该执行器，`resolveExecutionPolicy` 仍返回 `diagnostics-only`，日志会保留该事实；派发与核对由桥接承担，而不是由提示词承担。


## 5. 诊断（最小隐私）

日志 scope 为 `trusted-notify`，拒绝行只含枚举与布尔，以及一个脱敏的发送者类型 token：

```
arrival=yes senderType=app senderTypeToken=bot msgType=text chatType=group scope=chat chatMatch=no senderMatch=yes mentionMatch=no prFound=no reason=chat_mismatch
```

通过校验的通知用固定字段记录派发与结果：

```
verified mode=diagnostics-only reason=no_isolated_executor dispatch=resolving agentSource=default agent=set
verified mode=diagnostics-only reason=no_isolated_executor dispatch=started
verified mode=diagnostics-only reason=no_isolated_executor dispatch=started round=first github=comment reason=agent_suggested_comment
verified mode=diagnostics-only reason=no_isolated_executor dispatch=started round=revision github=approve reason=approved
verified mode=diagnostics-only reason=no_isolated_executor dispatch=failed round=first stage=launch code=session_start_timeout elapsedMs=6100 error="Agent launched in Orca, but session ID could not be resolved. (<path>)" github=none
verified mode=diagnostics-only reason=no_isolated_executor dispatch=failed stage=launch code=agent_unavailable elapsedMs=12 github=none
verified mode=diagnostics-only reason=no_isolated_executor dispatch=refused reason=head_unverified github=none
verified gate=duplicate_message dispatch=refused github=none
verified gate=duplicate_review dispatch=refused github=none
```

- `dispatch=started`：已交给评审 Agent；`dispatch=failed`：派发前或执行中失败（智能体/工作区/繁忙/会话启动超时/执行错误）；`dispatch=refused`：规范 URL 校验失败、请求字段缺失、head 无法确认或去重拒绝。
- `dispatch=resolving agentSource=bot_or_session|workspace|default agent=set|auto`：说明本次用的 Agent 从哪来。`bot.agentId` 为空且工作区 `defaultAgentId` 为空时会落到 `default`（即 `getDefaultAvailableId()`），与普通消息路径一致。
- `round=first|revision`：首次评审，还是更新 head 后的复审。
- 失败行新增 `stage=launch|poll|parse`、`code=`、`elapsedMs=`，以及仅日志可见的 `error="…"`：
  - `stage=launch`：会话/启动阶段就失败，Agent 没有产出任何一轮（`elapsedMs` 可区分“会话启动超时”与“瞬间启动失败”）。
  - `stage=poll`：会话跑起来了但报错或超时。
  - `stage=parse`：跑完但没有可用输出。
- `code=` 闭合枚举：`agent_unavailable`、`workspace_unavailable`、`session_busy`、`session_start_timeout`、`launch_failed`、`agent_timeout`、`agent_reported_error`、`no_output`。群回复会带上**同一个** code（例如“（原因：session_start_timeout）”），便于和日志逐条对照。
- `error="…"` 只出现在日志，且已把绝对路径替换为 `<path>`、`om_/oc_/ou_` 标识替换为 `<id>`，并按 120 字符截断；群回复不包含该片段。
- `github=comment`：只写了评论；`github=approve`：评论并批准；`github=none`：未写 GitHub（失败、超时、评论写入失败、结论为空或 head 无法确认）。
- `reason=` 只使用枚举：`approved`、`agent_suggested_comment`、`verification_unavailable`、`pr_not_open`、`pr_draft`、`head_changed`、`ci_pending`、`ci_failed`、`account_changed`、`head_unverified`、`approve_failed`、`comment_failed`、`agent_failed`、`timeout`、`empty_review`、`handler_error`。
- 这些行**不记录**评审正文、PR URL、群 ID、消息 ID、open_id、tenant_key、`gh` 登录名或命令输出。

- `senderTypeToken` 只保留 `[a-z0-9_-]`、最多 16 个字符的小写原始值；缺失为 `none`，超长或含其他字符一律为 `invalid`（不会截断成半截 ID）。它用于核实租户真实的 `sender_type`（例如这次现场日志只显示归一化后的 `other`，新 token 会直接给出 `bot`/`app`/其他值）。
- `msgType` 是事件 `message_type` 的枚举化脱敏值：只保留 `[a-z0-9_-]`、最多 32 个字符的小写原值；缺失为 `none`，超长或含其他字符一律为 `invalid`。用于区分“这次到底是文本还是卡片（`interactive`）”，不含正文、消息 ID、群 ID 或其他标识。
- 可区分：是否到达、发送者类型与原始脱敏 token、事件消息类型、群范围（`scope=chat|any_group|unconfigured`）、群是否匹配、发送者是否在统一名单中、结构化提及是否匹配、是否找到 PR、拒绝原因、派发状态（`started/failed/refused`）与 GitHub 结果（`comment/approve/none`）。
- 不记录正文、消息 ID、群 ID、open_id、tenant_key、PR URL、`gh` 登录名、命令输出、密钥或原始事件。
- 拒绝原因包括：`trusted_disabled`、`not_configured`、`scope_invalid`、`bot_identity_unavailable`、`unsupported_sender_type`、`malformed_event`、`untrusted_chat`、`chat_unset`（`chat` 范围没有任何群）、`chat_mismatch`（配置了别的群）、`sender_identity_missing`、`self_message`、`untrusted_sender_bot`、`tenant_mismatch`、`mention_missing`、`pr_missing`、`pr_ambiguous`、`non_canonical_pr`；去重时额外标记 `gate=duplicate_message` / `gate=duplicate_review`。
- 面板在「允许的发送者（Open ID）」附近固定显示一行“已启用自动评审（可评论与批准，不合并）”说明，并提示提示词不是沙箱；不再有独立的「可信来源机器人通知」卡片或专用勾选框。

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
- 未提供或 `enabled: false` 时完全关闭（默认）。
- 自动评审要求本机安装并登录 `gh`（`gh auth status` 可用），且该账号对目标仓库有评论权限、需要批准时有审批权。缺少 `gh`、未登录或权限不足时不会批准：能写评论则只评论，不能写则如实回复“未写 GitHub”。
- 面板没有独立的启用开关：在统一名单区域选择可选群范围（或编辑「允许的群」/ 使用已核实发送者）并保存，才写入 `enabled: true`；仅打开页面、保存无关设置或删除旧控件都不会改变原有的 `enabled` 值，也不会把旧配置放宽到 `anyGroup`。若「指定群」下群列表为空且没有旧 pin，保存会被拒绝并提示明确选择「不限群」，不会静默放宽。
- 群列表按钮只读取当前机器人已加入的群，按需分页/按名称搜索；无法读取时提示并保留手动输入，不自动申请权限、不读取群消息。

## 7. 可以安全上线的部分与仍需真群验证的点

### 可以安全上线（纯本地、失败即关闭、无副作用）

1. 默认关闭、按统一允许发送者名单中的精确 `open_id` 判定；`chat` 范围再叠加合并后的群列表（或旧 pin），`anyGroup` 必须显式选择，缺任一证明即拒绝。
2. 自身拒绝、消息级与 PR 级去重（防回环）。
3. `.diff` / `.patch` / `/files` 等同一 PR 子资源归一化，避免把一个 PR 误判为两个，同时不让不同编号的 `.diff` 逃过歧义检测。
4. 卡片正文回退范围极窄：仅 `interactive` 且事件自带内容无 PR 时，才按事件自身的 `chat_id` + `message_id` 读取同一条消息的原始卡片；严格校验返回条目的 `message_id`/`chat_id` 一致、未删除、仍为卡片，不一致或读取失败一律维持 `pr_missing`。绝不跨群、不按标题/正文猜 PR、不用 GitHub 搜索兜底。
5. 最小隐私日志（枚举、布尔、脱敏 `senderTypeToken` 与 `msgType`、`dispatch=`、`github=`）与面板“已启用自动评审（可评论与批准，不合并）”说明。
6. 普通用户流程完全不变（白名单、管理员、私聊、@ 规则原样保留）；合并群列表不会把旧通知 pin 复制进用户放行范围。
7. **固定评审与不合并**：合法通知最多派发一次固定评审；GitHub 只可能被评论或批准，代码中不存在 merge / auto-merge / merge queue / push；head 变化、PR 关闭/合并、CI 未完成、草稿或审批权不足时只评论；失败/超时回复简短说明。

### 仍需真群 / 真租户验证（未实测）

1. **租户授权未核实**：仓库当前只申请 `im:message.group_at_msg:readonly`（`qrOnboarding.ts`、README）。要接收“其他机器人 @ 本机器人”的群消息，通常需要 `im:message.group_at_msg.include_bot:readonly`。本环境无法访问该租户的权限管理，也未从官方文档页取到可解析的 scope 列表，因此该 scope 的准确 ID、是否已开通、事件是否真的会推送，**均未实测**。若未授予，事件不会到达，诊断里不会出现 `arrival` 日志。
2. **真实 `sender_type` token 未实测**：公开文档在 receive 事件写 `user`/`bot`，在消息列表写 `user`/`app`/`anonymous`/`unknown`。本实现只按精确白名单接受 `app` 与 `bot`，并新增 `senderTypeToken` 记录真实值；下一次真实事件即可确认当前租户给的是哪一个，不需要再猜。`app`/`bot` 是否一定带 `sender_id.open_id` 仍未知；缺失时 `sender_identity_missing` fail closed，不会误触发。
3. **长连接无逐事件签名**：来源真实性依赖 SDK 用应用凭据建立的已认证长连接与 Feishu 填充的 sender 字段；未做 webhook 那类逐事件签名校验。
4. **未做真实群消息、真实卡片、真实凭据测试**；PR 提取只支持 `https://github.com/<owner>/<repo>/pull/<n>`（含 `.diff`/`.patch` 子资源），不含 GitLab/企业域名。
5. **卡片正文回退的租户权限与返回格式未实测**：需要机器人能以自身身份读取该条群消息（`im:message` / 群历史读取类权限）。`im.v1.message.get` 的 `card_msg_content_type=user_card_content` 是否对“其他机器人发出的卡片”返回带按钮 URL 的原始 JSON、旧租户是否支持该参数（失败会回退普通格式），都只能在真群确认。若返回的 `body.content` 仍只是已渲染内容（不含按钮目标），结果会维持 `pr_missing`，这是预期内的 fail closed，不会猜测。
6. **真实 `gh` 行为未实测**：本机是否有可用 `gh`、当前账号是否有审批权、目标仓库的分支保护/必需检查/作者不能自批等规则，都只能在真实仓库验证。核对逻辑本身已用合成 `gh` 输出覆盖；真实 API 返回格式（尤其 `statusCheckRollup`）仍需实测。
7. **提示词不是沙箱**：评审 Agent 以操作者权限运行，固定提示词与 `read-only` 不能从技术上阻止其越权（例如自行 merge/push）。桥接自身只评论/批准，但这不是对 Agent 进程的隔离；需要宿主隔离执行器才能彻底消除（见 4.6）。

## 8. 已运行的校验

- `npm test`：119 个用例全部通过。新增/更新覆盖：`app` 与 `bot` 两个精确应用发送者类型、`anonymous`/`unknown`/`system` 仍拒绝、历史上下文把 `bot`/`app` 都标为 Bot 而不是用户、脱敏 `senderTypeToken`（超长/非法字符→`invalid`，缺失→`none`，不泄露正文或 ID）、`msgType` 枚举化脱敏（`interactive`/`merge_forward` 保留，注入换行或斜杠→`invalid`，缺失→`none`）、`chat` 范围跟随合并 `allowChats`、`chat_unset` 与 `chat_mismatch` 的区分、`anyGroup` 忽略群列表、旧 `chatId` pin 优先且不复制进 `allowChats`、迁移保留群值且不扩大用户访问、面板群输入仅在「指定群」渲染且恰有一个、不限群无群输入、真实状态切换后群值不串、隐藏列表仍影响普通用户消息的提示、旧 pin 提示、空列表启用前警告、无开关启用规则。
- 自动评审新增覆盖：合法通知只派发一次且使用固定会话键、固定 system prompt、仅含 PR URL 的固定 prompt；同一消息重投不派发、同一 head 冷却内重复通知不派发、同一 PR 的第二个 head 会再次派发并可在核对后批准；head 无法确认时跳过并只回复一次、不派发也不写 GitHub；PR 已合并、head 变化、CI 未完成、gh 账号变化时降级为只评论；评论写入失败或批准被拒时如实回复“未写 GitHub / 已评论但未批准”；dispatch 抛错与评审超时都有简短失败回复；首次评审与复审在回复和评论中区分轮次；所有路径的 `gh` 调用都通过 `assertNoMergeOrPushArgs`，且不存在 merge / push 调用；verdict 缺省按 comment 处理，评论与回复中不泄露机器标记。
- 失败诊断新增覆盖：`stage=launch|poll|parse` 与 `code=` 枚举分类（会话忙碌 `session_busy`、会话启动超时 `session_start_timeout`、Agent 不可用 `agent_unavailable`、启动失败 `launch_failed`、执行超时 `agent_timeout`、运行期报错 `agent_reported_error`）；日志片段把 `/Users/...`、`C:\\Users\\...` 与 `om_/oc_/ou_` 标识替换为 `<path>` / `<id>` 并截断到 120 字符；群回复带上同一 `code`；`resolveDispatchAgentId()` 在 bot 与工作区默认 Agent 都为空时回退到默认可用 Agent；`resolveTrustedReviewCwd()` 在绑定路径不存在时回退到 `bot.cwd` / 默认目录。
- Gate 单元覆盖：消息级去重、按 head 的 PR 冷却、同一 PR 新 head 立即放行并标记 `isRevision`、不同 PR/不同群互不影响、冷却过期后可再次评审、跳过通知每 PR 每窗口一次。
- 卡片正文回退新增覆盖：事件为 `interactive` 但内容无 URL、原始卡片有唯一 PR 时接受（且只取按钮可见 `open_url`，隐藏 `value` 中的另一 PR 不参与）；原始卡片含两个不同 PR 仍 `pr_ambiguous`；原始卡片返回 `chat_id` 不匹配、`message_id` 不匹配、`chat_id` 缺失、已删除、`msg_type` 非 `interactive`、接口报权限错误、读取抛错七种情况均维持 `pr_missing` 且不派发；非 `interactive` 事件与事件已含唯一 PR 时不发起任何额外读取。
- 既有覆盖仍然通过：执行通道门拒绝提示词式与可降级执行器、同 PR 的 `.diff`/`.patch`/`/files` 不误判为两个 PR、不同编号的 `.diff` 仍判 `pr_ambiguous`、非规范 PR URL 在最后一步被拒。
- 合成事件实测（esbuild 打包源码后运行）：`sender_type=bot` 被接受且日志为 `senderType=app senderTypeToken=bot ... reason=accepted`；`app` 同样接受；`anonymous`/`unknown`/`system` 均为 `unsupported_sender_type`；`chat` 范围分别得到 `reason=chat_mismatch`（配置了别的群）与 `reason=chat_unset`（没有任何群）；`anyGroup` 在别的群仍接受；旧 pin 迁移后仍优先，`allowChats` 未被注入。
- `npx tsc --noEmit`：通过。
- `npm run build`：通过（`dist/worker.mjs`、`dist/panel.js`）；已核对 `dist/worker.mjs` 含 `trusted-pr-review::`、`TRUSTED_REVIEW_VERDICT`、`assertNoMergeOrPushArgs`、`admitSkipNotice`、`round=first|revision`、`reason=head_unverified`、`dispatch=started/failed/refused`、`github=none` 等派发与结果字段，`dist/panel.js` 含新的自动评审说明与 `trusted-notify-auto-review`，不再出现“仅诊断”文案。
- `npm run validate`：`orca-plugin.json: ok`。
- 未安装、未修改真实配置、未推送；未实际打开 Orca 面板、未对真实 PR 运行 `gh`。组件渲染断言由测试内的 Preact + 最小 DOM 完成。
