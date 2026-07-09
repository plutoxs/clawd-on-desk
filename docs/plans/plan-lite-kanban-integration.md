# Plan: lite-kanban 联动（工作区会话快捷回复 / 进度查看 / 主动发起聊天 / 拖拽文件触发对话）

> Status: Draft v1（设计与可行性评估，未实现）
> Date: 2026-07-09
> Scope: Clawd 作为 lite-kanban 的桌面伴生端（companion client）。本文档是主设计；lite-kanban 侧需要补的服务端契约见其仓库 `docs/architecture/clawd-companion.md`。

---

## 1. 想法完善后的产品定义

原始想法：clawd 和 lite-kanban 做联动 —— 同时加载工作区会话的快捷回复、查看进度、主动发起聊天、拖拽文件到宠物上触发对话。

完善后的定义：**Clawd 是 lite-kanban 的"桌面前哨"**。lite-kanban 是单用户本地看板 + agent 工作台（Hono server @ `localhost:4000`，无鉴权，CORS 放行 localhost/无 Origin），Clawd 是常驻桌面的宠物。联动后：

1. **审批快捷回复（最高价值）**：lite-kanban 里 agent 跑到一半停在权限审批 / plan 确认 / AskUserQuestion 时，用户往往不在浏览器页签上。Clawd 把这些 pending approvals 变成宠物旁的气泡，Allow/Deny/选项/plan 反馈直接点掉，不用切窗口。
2. **进度查看**：宠物 HUD / Dashboard 展示 lite-kanban 的 live 会话与需求进度（阶段、子任务进度桶），宠物动画反映"看板里有 agent 在干活"。
3. **主动发起聊天**：从宠物入口（点击/菜单/气泡）直接对某个需求（或 wild session）发起一条 agent 会话，不开浏览器。
4. **拖拽文件触发对话**：把文件拖到宠物上 → 选择需求/会话 → 以该文件为上下文发起或续接一条 agent 对话（agent 是本地 CLI，可直接 Read 本地路径，天然支持）。

## 2. 可行性结论（TL;DR）

**可行性高，无硬阻塞。** 两边的关键原语都已存在：

| 需要的能力 | 现状 | 缺口 |
|---|---|---|
| Clawd 发现/被发现 | `~/.clawd/runtime.json` 端口发现（`hooks/server-config.js:82`）；反向不需要 —— Clawd 主动连 lite-kanban | 无 |
| lite-kanban 可被外部客户端调用 | 无鉴权、CORS 放行 localhost 与无 Origin 请求（server/src/server.ts:169） | 无 |
| pending 审批的发现 | `GET /api/runtime/state` 返回 `pendingApprovals[]`（含 sessionId/entryId/kind/label/reqId）| 缺 push（用 events WS 触发 + 拉取兜底，Phase 2 再加 bus 事件） |
| 快捷回复 UI | Clawd 权限气泡已支持 Allow/Deny、多选（elicitation）、textarea 反馈（`src/bubble.html`），与 lite-kanban 的 permission/question/plan 三类审批一一对应 | 需要把气泡决策的"回包路径"从 HTTP hold 改为回调 POST（Telegram native runner 已有同构先例） |
| 快捷回复回传 | `POST /api/agent/{permission,plan,question}/...` 三个端点齐全 | 无 |
| 进度数据 | `GET /api/requirements` + `GET /api/subtasks/phase-progress` + WS `/api/events/ws` 全局事件总线 | 无 |
| 发起聊天 | `POST /api/sessions` + `POST /api/agent/run`（SSE） | Clawd 需要净新的轻量输入 UI |
| 拖拽文件 | Clawd 输入窗已有完整 file-drop 管线（`src/hit-renderer.js:254-310` → `pet-drop-paths` IPC → `src/pet-interaction-ipc.js:145`），当前行为是开终端 | 加一条分支；macOS 平台限制见 §8 |
| 旁观正在跑的流 | 不支持：`/api/agent/run` 的 SSE 绑定发起请求，二次 run 返回 409 busy | 用轮询 messages + events WS 兜底；Phase 3 在 lite-kanban 加只读 watch SSE |

主要风险是**与既有 Claude hook 的会话重复计数**（§8.1）和 **macOS 拖拽限制**（§8.2），都有明确对策。

## 3. 架构总览

```
lite-kanban server (localhost:4000)                Clawd (Electron main)
┌─────────────────────────────┐                 ┌──────────────────────────────┐
│ GET  /api/runtime/state      │◄── poll ───────│ src/lite-kanban/runtime.js   │
│ WS   /api/events/ws          │◄── subscribe ──│  (连接状态机, 重连, 缓存)      │
│ GET  /api/requirements       │                │        │ 快照/事件            │
│ GET  /api/subtasks/          │                │        ▼                      │
│      phase-progress          │                │ permission.js 气泡管线        │
│ POST /api/agent/permission…  │◄── 决策回传 ────│  (isLiteKanban 条目)          │
│ POST /api/agent/plan…        │                │ session HUD / Dashboard 区块  │
│ POST /api/agent/question…    │                │ setState 动画驱动             │
│ POST /api/sessions           │◄── 发起会话 ────│ src/lite-kanban/chat.js       │
│ POST /api/agent/run (SSE)    │◄── 发消息 ──────│  (mini 输入窗 + SSE 消费)     │
│ GET  /api/sessions/…/messages│◄── 历史/兜底 ───│ pet-drop-paths 拖拽分支       │
└─────────────────────────────┘                 └──────────────────────────────┘
```

**方向性决策：Clawd 主动连 lite-kanban（client 角色），lite-kanban 不感知 Clawd。**
备选：lite-kanban 反向推送到 Clawd 的 `POST /state`（像各 agent hook 一样）。不选：`/state` 的语义是"agent 回合生命周期"，把看板事件塞进去会污染会话模型（dedupe/stale-cleanup/badge 全按 agent 假设写的）；且 hook 方向只解决"推"，快捷回复/发起聊天/拉历史都还是要 Clawd 主动调 API，索性统一为单向 client。lite-kanban 侧零改动即可跑通 MVP，符合其"single-user 本地工具"约束。

**模块边界（file glob）**：
- 新增 `src/lite-kanban/*.js`（runtime / approvals / chat / drop），不改 `hooks/**`（hook 脚本只许 Node 内置依赖的约束因此完全不被触碰）。
- `src/permission.js`、`src/state-session-snapshot.js`、`src/pet-interaction-ipc.js`、`src/settings-*.js` 各加一条注册/分支。
- lite-kanban 侧 Phase 2+ 才动：`server/src/routes/agent.ts`、`server/src/services/eventBus.ts`（契约见对侧文档）。

## 4. 功能一：会话快捷回复（审批气泡）

### 数据获取
- `src/lite-kanban/runtime.js` 维护到 lite-kanban 的连接状态机（参考 `src/remote-ssh-runtime.js` 的重试/health-probe 风格）：
  - 常态：WS 连 `/api/events/ws`（`_hello` + 25s `_ping` 心跳）。收到 `agent_run*` 类事件 → 立即拉一次 `GET /api/runtime/state` 做 reconcile。
  - 兜底：WS 断开期间退化为 10–15s 轮询 `runtime/state`（本地回环，成本可忽略）。
  - 备选（不选）：纯轮询——延迟感知差；纯 WS——lite-kanban 目前不在 bus 上发"审批出现/消失"细粒度事件，单靠 WS 会漏。混合是 MVP 下唯一可靠解。
- `pendingApprovals[]` 每项 `{sessionId, entryId, kind: 'permission'|'plan'|'question', label, reqId, sessionTitle, agent}`，直接够渲染。

### 气泡渲染与决策回传
- 复用现有权限气泡窗口（`bubble.html` + `bubble-renderer.js`），新增条目来源标志 `isLiteKanban`（同构于 `isCodexNotify` 的挂法，`src/permission.js:662` 附近）。三类映射：
  - `permission` → Allow / Deny（可带 feedback）→ `POST /api/agent/permission/:sessionId/:entryId/{approve|deny|approve_all}`
  - `question` → 复用 elicitation 多选表单 → `POST /api/agent/question/:sessionId/:entryId/answer`，body `{answers}`
  - `plan` → 复用 plan-feedback textarea → `POST /api/agent/plan/:sessionId/{approve|reject}`，body `{feedback?}`
- 决策路径改造点：现有 `resolvePermissionEntry(perm, decision, reason)`（`src/permission.js:678`）的回包是"应答被 hold 的 HTTP `/permission` 请求"；lite-kanban 条目改为"回调 POST 到 lite-kanban"。**Telegram native runner 已经证明了这个模式**（`src/telegram-native-runner.js:476` 把 Telegram 按钮回调映射到 resolve 路径），这里是同一抽象的又一个 transport。
  - 备选（不选）：新建独立气泡窗口模块（像 `update-bubble.js`）——重复造 Allow/Deny/多选/textarea 三套 UI，且要重新接 `repositionBubbles` 堆叠/避让逻辑，收益为零。
- 失效处理：lite-kanban 重启或 agent 被 idle 驱逐后，决策端点返回 404（服务端会把 pending 行翻成 error）。气泡收到 404 → 显示"会话已失效"并自动收起；下一次 reconcile 自然清掉。DND 语义沿用 Clawd 现有原则：**DND 压住气泡但不替用户做决定**，lite-kanban 审批在网页端仍可正常处理，天然满足。

## 5. 功能二：进度查看

两层，由浅入深：

1. **宠物动画反映看板活动（零污染，MVP）**：`runtime/state` 的 `liveSessions` 非空 → 触发 working 类动画。实现走 `POST /state` 的 svg-override 分支等价的内部调用（`ctx.setState`，不创建 session；`src/server-route-state.js:325` 已验证该路径无会话副作用）。由于 runtime.js 就在主进程内，直接调 `ctx.setState` 即可，无需自己 loopback HTTP。
2. **Dashboard 增加 lite-kanban 区块**：在 Sessions Dashboard（`src/dashboard.js`）加一个分组：需求（阶段徽章 + `phase-progress` 的 `{running,done,failed,total}` 进度桶）与 live 会话（`sessionTitle`、`lastMessagePreview`、badge）。点击项 → 打开浏览器深链到 lite-kanban 对应视图（`focusTarget` 换成 URL open）。
   - 备选 A（不选，见 §8.1）：把 lite-kanban 会话注入 `state.js` 会话 Map（synthetic `agentId: 'lite-kanban'`）拿 HUD 免费渲染。风险：与 Claude hook 上报的同一底层 CLI 会话重复计数；且 stale-cleanup/dedupe/focus 假设全要适配。**Phase 1 用独立区块，Phase 2 做关联增强后再评估要不要合并进 HUD。**
   - 备选 B（不选）：网页端做浏览器通知。放弃桌宠形态的核心价值（贴身、可交互、不用切窗口）。

## 6. 功能三：主动发起聊天

- 入口：托盘/右键菜单 "和看板聊聊" + Dashboard lite-kanban 区块上的"新会话"按钮。
- UI：净新的轻量输入窗（Clawd 目前没有任何自由文本聊天 UI），模式参考 `update-bubble.js` 的窗口模块化写法：一个输入框 + 需求选择下拉（`GET /api/requirements`，含"不挂需求"即 wild session，`sessions.reqId` 可空）+ 发送。
- 发送链路：`POST /api/sessions {reqId?, title, agent:'claude-code', initialPrompt?}` → `POST /api/agent/run {sessionId, agent, prompt}`，Clawd 主进程消费 SSE（`AgentStreamEvent`：entry/patch/session/exit/error 五种帧）。
- 回显策略（分阶段）：
  - **Phase 2 MVP**：不做完整聊天视图。发送后气泡显示"已发给 XX"，agent 出结果（exit 或最后一条 assistant_message）时弹通知气泡摘要 + "在浏览器打开"深链。会话完整交互留在 lite-kanban 网页。
  - **Phase 3**：气泡内滚动显示 assistant 输出（`assistantLastOutput` 已有同类展示位），支持连续追问。
  - 备选（不选，至少现在不选）：在 Clawd 里做全功能聊天面板。lite-kanban 网页端的 ChatWorkspace 已经是全功能（工具卡/审批/终端），Clawd 重造是错方向；桌宠端只做"发起 + 摘要 + 快捷回复"，重交互跳网页。
- 409 处理：同一会话已有 run 在跑时 `/api/agent/run` 返回 `{busy:true}` → 气泡提示"该会话正忙"，给"在浏览器查看"。

## 7. 功能四：拖拽文件触发对话

- 复用现有管线：`hit-renderer.js` 的 dragover/drop（`:254-310`）→ `webUtils.getPathForFile` → `pet-drop-paths` IPC → `pet-interaction-ipc.js:145` 目前 `openTerminalAt(dir)`。
- 新行为：lite-kanban 集成启用时，drop 弹一个动作选择气泡：**「发给 lite-kanban」/「打开终端」（保留原行为）**；也提供 settings 里配置默认动作跳过选择。
- "发给 lite-kanban" 的文件语义（关键设计点，三选一按类型自动路由）：
  1. **默认：路径即上下文**。lite-kanban 的 agent 是本地 CLI（有 cwd、能 Read 任意本地路径），所以 prompt 直接带绝对路径：`请先读取文件 <path>，然后…` + 用户在输入窗补一句话。零上传、零格式限制，是三者中最通用的。
  2. 图片（png/jpg/gif/webp）：额外走 `/api/agent/run` 的 `images` base64 字段进 vision（仅 Claude 支持，其他 agent 会丢弃 → 只对 claude-code 会话启用）。
  3. 需求附件：若用户在选择气泡里挂了具体需求且该需求处于 dev/uat（附件端点有阶段门），另提供"存为需求附件"勾选 → multipart `POST /api/requirements/:id/attachments`（字段名 `file`）。
  - 备选（不选做默认）：全部走附件上传再让 agent 下载——多一跳且有阶段门/配额限制；本地路径直读是同机部署的天然红利。
- 拖拽目标会话：默认新建 wild/挂需求会话；若 Dashboard 里有"最近会话"，允许续接（续接时注意 409）。

## 8. 风险与限制

### 8.1 与既有 Claude hook 的会话重复计数（最需要 spike 的点）
lite-kanban 的 `ClaudeSession` 是 spawn 本地 `claude` CLI；如果用户装了 Clawd 的 Claude hooks（全局 `~/.claude/settings.json`），这些子进程的 SessionStart/PreToolUse/Stop **可能已经在向 Clawd 上报**，即 lite-kanban 的 agent 会话已以 claude-code 身份出现在 Clawd 里（可能被 headless 过滤，也可能没有）。若 Phase 1 再从 API 侧画一遍，就双份。
- 对策：Phase 0 先做 spike 验证 stream-json 模式下 hook 是否触发、是否被 headless 过滤。
- 若已上报：做**关联增强**而不是新增会话——Claude hook 的 `session_id` 就是 lite-kanban 存的 `agentSessionId`，runtime.js 可以按此把"需求标题/阶段"注到既有会话条目的 `displayTitle`，Dashboard 区块只补 hook 看不到的信息（审批、阶段、进度桶）。这反而是最优形态。

### 8.2 macOS 拖拽不可用
现有 drop 管线明确 Windows/Linux only（screen-saver 层级窗口对 macOS 拖拽目标查找不可见，`hit-renderer.js:254` 注释）。功能四在 macOS 降级为：菜单"发送文件…"走系统文件选择器。不要试图改窗口层级来修（会动到 topmost 的高危区）。

### 8.3 无法旁观网页端发起的 run
SSE 绑定发起请求 + 409 锁。MVP 用"轮询 `GET /api/sessions/:id/messages` + events WS"能拿到落库的条目（含 pending 状态），对气泡/摘要场景够用；打字机级实时留给 Phase 3 的服务端 watch SSE（契约见对侧文档）。

### 8.4 安全面
lite-kanban 无鉴权是其明确的单用户本地约束，Clawd 只连 `127.0.0.1`（URL 可配但默认锁 localhost，settings 校验拒绝非回环地址，避免用户误配公网地址后 Clawd 变成无鉴权远端的自动审批器）。**审批气泡默认不提供 approve_all**，一键全放行的爆炸半径留给网页端。

## 9. 设置与开关

按 Telegram-approval 模板五件套接入（独立布尔开关，不走 agent-gate —— 备选"注册成 synthetic agent 拿 Agents 页免费开关"因 §8.1 的模型污染问题不选）：
1. `prefs.js`：`liteKanban: {enabled:false, url:'http://localhost:4000', approvalsEnabled:true, dropAction:'ask', animateOnActivity:true}`（defaultFactory + normalize，`prefs.js:326-373` 同构）。
2. `settings-renderer.js` TAB 注册 + 3. 新 `settings-tab-lite-kanban.js`（含连接状态/Test Connection，参考 `settings-tab-telegram-approval.js` 的 refreshRuntimeStatus）+ 4. `settings-actions.js` setter + 5. `settings-i18n.js` 四语言文案。

## 10. 分阶段路线

| Phase | 内容 | lite-kanban 侧改动 | 验证 |
|---|---|---|---|
| **0 · Spike** | settings 五件套 + runtime.js 连接状态机（WS+轮询）+ 活动→宠物动画；验证 §8.1 hook 重复计数 | 无 | 手动：起 lite-kanban 跑一个 agent，宠物进 working |
| **1 · 快捷回复** | pendingApprovals → 气泡（permission/question/plan 三类）+ 决策回传 + 404 失效处理 | 无（可选：bus 加 `approval_pending` 事件降延迟） | 真实 Claude 会话触发 PreToolUse 审批，从气泡放行 |
| **2 · 进度 + 拖拽 + 发起** | Dashboard 区块 + 深链；drop 分支 + 动作气泡；mini 输入窗发起会话 + 结果摘要通知 | 可选：跨需求 recent-sessions 端点 | 拖文件→新会话→agent 读到文件 |
| **3 · 实时增强** | 气泡内流式回显、续接追问 | watch-only SSE（`GET /api/agent/watch/:sessionId`）+ bus 审批事件 | 网页端发起 run，Clawd 同步看到 |

每个 Phase 独立可发布；Phase 1 结束就已兑现最高价值场景（人不在浏览器时点掉审批）。

## 11. 测试策略

沿用仓库现有纯逻辑单测风格（`test/*.test.js`，Node test runner）：runtime.js 状态机（重连/退避/reconcile 去重）、approvals 映射（三类 kind → 气泡 payload → 决策 POST 参数）、drop 路由（文件类型 → 三种语义）全部可纯逻辑覆盖；气泡真实交互与 Claude 真实审批按仓库惯例至少过一次真机（curl 自编 payload 不算数）。
