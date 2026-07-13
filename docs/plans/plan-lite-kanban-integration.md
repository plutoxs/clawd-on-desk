# Plan: 桌宠对话 + lite-kanban 联动（日常轻度聊天 / 工作区会话快捷回复 / 进度查看 / 主动发起聊天 / 拖拽文件触发对话）

> Status: Draft v2 — **A 线已被取代**：看板联动最终形态是把 lite-kanban MCP 挂到外部 agent runtime（Hermes）侧，Clawd 作为其桌面躯体，见 `plan-pet-assistant-capabilities.md`（含旧 A 线四功能的处置说明）。B 线（桌宠日常对话）仍有效且已实现（pet-chat MVP），在新计划中降级为无 Hermes 时的轻模式。
> Date: 2026-07-09
> Scope: 两条正交能力线——A) Clawd 作为 lite-kanban 的桌面伴生端（companion client）；B) Clawd 自身的轻量对话大脑（日常聊天，不依赖看板）。二者共用聊天输入 UI，互相注入上下文。lite-kanban 侧需要补的服务端契约见其仓库 `docs/architecture/clawd-companion.md`。

---

## 1. 想法完善后的产品定义

原始想法：clawd 和 lite-kanban 做联动 —— 加载工作区会话的快捷回复、查看进度、主动发起聊天、拖拽文件到宠物上触发对话；且 clawd 本身要支持轻度对话、日常聊天。

完善后的定义：**Clawd 是"有自己大脑的桌面前哨"**。lite-kanban 是单用户本地看板 + agent 工作台（Hono server @ `localhost:4000`，无鉴权，CORS 放行 localhost/无 Origin），Clawd 是常驻桌面的宠物。两条能力线：

**A 线 · 看板联动（companion）**
1. **审批快捷回复（最高价值）**：lite-kanban 里 agent 跑到一半停在权限审批 / plan 确认 / AskUserQuestion 时，用户往往不在浏览器页签上。Clawd 把这些 pending approvals 变成宠物旁的气泡，Allow/Deny/选项/plan 反馈直接点掉，不用切窗口。
2. **进度查看**：宠物 HUD / Dashboard 展示 lite-kanban 的 live 会话与需求进度（阶段、子任务进度桶），宠物动画反映"看板里有 agent 在干活"。
3. **主动发起聊天（对看板）**：从宠物入口直接对某个需求（或 wild session）发起一条 agent 会话，不开浏览器。
4. **拖拽文件触发对话**：把文件拖到宠物上 → 选择目标 → 以该文件为上下文发起或续接对话（agent 是本地 CLI，可直接 Read 本地路径，天然支持）。

**B 线 · 桌宠日常对话（pet chat，独立于看板）**
5. **轻度对话/日常聊天**：随时和宠物本体说话——陪伴式、短回复、有人设（人设跟随主题：Clawd/Calico/Cloudling）。由 Clawd 自己直连的 LLM provider 驱动，**看板没开也能聊**。
6. **工作感知的闲聊**：聊天时可选注入"当前工作上下文"（各 agent 会话状态、看板 live 会话/待审批/最近事件摘要），宠物能回答"现在在忙什么""今天干完了啥"。
7. **宠物主动搭话（可选，默认关）**：低频、事件驱动的主动气泡——任务跑完（"有个活干完了，要看看吗？"）、长时间 pending 审批提醒、整点问候。严格受 DND 压制。

两条线的交汇点：**同一个聊天窗口**，顶部 target 切换「和宠物聊 | 发到看板」；宠物闲聊中提到具体工作时，可一键"升级"为看板会话（把这句话作为 initialPrompt 发过去）。

## 2. 可行性结论（TL;DR）

**两条线可行性都高，无硬阻塞。** A 线的关键原语两边都已存在；B 线的唯一净新件是"LLM 直连 + 聊天窗"，工程量可控：

| 需要的能力 | 现状 | 缺口 |
|---|---|---|
| Clawd 发现/被发现 | `~/.clawd/runtime.json` 端口发现（`hooks/server-config.js:82`）；反向不需要 —— Clawd 主动连 lite-kanban | 无 |
| lite-kanban 可被外部客户端调用 | 无鉴权、CORS 放行 localhost 与无 Origin 请求（server/src/server.ts:169） | 无 |
| pending 审批的发现 | `GET /api/runtime/state` 返回 `pendingApprovals[]`（含 sessionId/entryId/kind/label/reqId）| 缺 push（用 events WS 触发 + 拉取兜底，Phase 2 再加 bus 事件） |
| 快捷回复 UI | Clawd 权限气泡已支持 Allow/Deny、多选（elicitation）、textarea 反馈（`src/bubble.html`），与 lite-kanban 的 permission/question/plan 三类审批一一对应 | 需要把气泡决策的"回包路径"从 HTTP hold 改为回调 POST（Telegram native runner 已有同构先例） |
| 快捷回复回传 | `POST /api/agent/{permission,plan,question}/...` 三个端点齐全 | 无 |
| 进度数据 | `GET /api/requirements` + `GET /api/subtasks/phase-progress` + WS `/api/events/ws` 全局事件总线 | 无 |
| 发起看板聊天 | `POST /api/sessions` + `POST /api/agent/run`（SSE） | 共用净新聊天窗 |
| 拖拽文件 | Clawd 输入窗已有完整 file-drop 管线（`src/hit-renderer.js:254-310` → `pet-drop-paths` IPC → `src/pet-interaction-ipc.js:145`），当前行为是开终端 | 加一条分支；macOS 平台限制见 §9 |
| 旁观正在跑的流 | 不支持：`/api/agent/run` 的 SSE 绑定发起请求，二次 run 返回 409 busy | 用轮询 messages + events WS 兜底；后期在 lite-kanban 加只读 watch SSE |
| **日常聊天大脑** | 无——Clawd 没有任何 LLM 调用；但主进程 HTTP 能力成熟（`telegram-fetch-transport.js`），密钥单独存储有先例（`telegram-token-store.js`） | 净新 `src/pet-chat/provider.js`（手写 fetch + SSE，不引重 SDK） |
| **聊天窗 UI** | 无自由文本聊天 UI；但浮窗模块化模式成熟（`update-bubble.js` / `session-hud.js`），气泡已有 textarea 先例 | 净新聊天 mini 窗（两条线共用） |
| **工作上下文注入** | 会话快照已聚合所有 agent 状态（`state-session-snapshot.js:205`，含 badge/title/assistantLastOutput）；看板摘要来自 A 线 runtime.js 缓存 | 拼 system prompt 的纯逻辑，无外部依赖 |

主要风险：**与既有 Claude hook 的会话重复计数**（§9.1）、**macOS 拖拽限制**（§9.2）、**日常聊天的密钥/成本管理**（§9.5），都有明确对策。

## 3. 架构总览

```
lite-kanban server (localhost:4000)              Clawd (Electron main)
┌─────────────────────────────┐               ┌────────────────────────────────────┐
│ GET  /api/runtime/state      │◄── poll ─────│ A线 src/lite-kanban/runtime.js      │
│ WS   /api/events/ws          │◄── sub ──────│  (连接状态机/重连/缓存)              │
│ GET  /api/requirements 等    │              │   │ 快照/事件                        │
│ POST /api/agent/permission…  │◄── 决策 ──────│   ▼                                 │
│ POST /api/agent/plan…        │              │ permission.js 气泡管线 (isLiteKanban)│
│ POST /api/agent/question…    │              │ Dashboard lite-kanban 区块           │
│ POST /api/sessions           │◄── 发起 ──────│ setState 动画驱动                    │
│ POST /api/agent/run (SSE)    │◄── 发消息 ────│ pet-drop-paths 拖拽分支              │
│ GET  /api/sessions/…/messages│◄── 兜底 ──────│                                     │
└─────────────────────────────┘               │ B线 src/pet-chat/provider.js ────────┼──► 用户配置的 LLM API
                                              │  (fetch+SSE, persona, 滚动历史)      │   (Anthropic / OpenAI-
                                              │ src/pet-chat/context.js ◄── 会话快照 │    compatible baseURL)
                                              │  (+A线看板摘要, 可关)                │
                                              │ 共用聊天 mini 窗 (target 切换)        │
                                              │ 主动搭话调度器 (默认关, 受 DND)       │
                                              └────────────────────────────────────┘
```

**方向性决策 1：Clawd 主动连 lite-kanban（client 角色），lite-kanban 不感知 Clawd。**
备选：lite-kanban 反向推送到 Clawd 的 `POST /state`（像各 agent hook 一样）。不选：`/state` 的语义是"agent 回合生命周期"，把看板事件塞进去会污染会话模型（dedupe/stale-cleanup/badge 全按 agent 假设写的）；且 hook 方向只解决"推"，快捷回复/发起聊天/拉历史都还是要 Clawd 主动调 API，索性统一为单向 client。lite-kanban 侧零改动即可跑通 A 线 MVP，符合其"single-user 本地工具"约束。

**方向性决策 2：日常聊天大脑独立于 lite-kanban，直连 LLM API。** 备选详见 §8.1。

**模块边界（file glob）**：
- A 线新增 `src/lite-kanban/*.js`（runtime / approvals / chat-bridge / drop），B 线新增 `src/pet-chat/*.js`（provider / context / history / proactive）+ 聊天窗 `src/chat-window.js` + `chat.html`。均不改 `hooks/**`（hook 脚本只许 Node 内置依赖的约束因此完全不被触碰）。
- `src/permission.js`、`src/state-session-snapshot.js`、`src/pet-interaction-ipc.js`、`src/menu.js`、`src/settings-*.js` 各加一条注册/分支。
- lite-kanban 侧后期才动：`server/src/routes/agent.ts`、`server/src/services/eventBus.ts`（契约见对侧文档）。

## 4. A 线功能一：会话快捷回复（审批气泡）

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

## 5. A 线功能二：进度查看

两层，由浅入深：

1. **宠物动画反映看板活动（零污染，MVP）**：`runtime/state` 的 `liveSessions` 非空 → 触发 working 类动画。实现走 `POST /state` 的 svg-override 分支等价的内部调用（`ctx.setState`，不创建 session；`src/server-route-state.js:325` 已验证该路径无会话副作用）。由于 runtime.js 就在主进程内，直接调 `ctx.setState` 即可，无需自己 loopback HTTP。
2. **Dashboard 增加 lite-kanban 区块**：在 Sessions Dashboard（`src/dashboard.js`）加一个分组：需求（阶段徽章 + `phase-progress` 的 `{running,done,failed,total}` 进度桶）与 live 会话（`sessionTitle`、`lastMessagePreview`、badge）。点击项 → 打开浏览器深链到 lite-kanban 对应视图（`focusTarget` 换成 URL open）。
   - 备选 A（不选，见 §9.1）：把 lite-kanban 会话注入 `state.js` 会话 Map（synthetic `agentId: 'lite-kanban'`）拿 HUD 免费渲染。风险：与 Claude hook 上报的同一底层 CLI 会话重复计数；且 stale-cleanup/dedupe/focus 假设全要适配。**先用独立区块，做完关联增强后再评估要不要合并进 HUD。**
   - 备选 B（不选）：网页端做浏览器通知。放弃桌宠形态的核心价值（贴身、可交互、不用切窗口）。

## 6. A 线功能三：主动发起看板聊天

- 入口：托盘/右键菜单、Dashboard lite-kanban 区块的"新会话"按钮、以及**共用聊天窗的 target 切到「发到看板」**（见 §8.4）。
- 发送链路：`POST /api/sessions {reqId?, title, agent:'claude-code', initialPrompt?}` → `POST /api/agent/run {sessionId, agent, prompt}`，Clawd 主进程消费 SSE（`AgentStreamEvent`：entry/patch/session/exit/error 五种帧）。需求选择下拉来自 `GET /api/requirements`（含"不挂需求"即 wild session，`sessions.reqId` 可空）。
- 回显策略（分阶段）：先做"发送 → 气泡确认 → 完成时摘要通知 + 浏览器深链"；后期在聊天窗内滚动流式回显、支持连续追问。
  - 备选（不选）：在 Clawd 里做全功能工作台聊天面板。lite-kanban 网页端的 ChatWorkspace 已经是全功能（工具卡/审批/终端），Clawd 重造是错方向；桌宠端只做"发起 + 摘要 + 快捷回复"，重交互跳网页。
- 409 处理：同一会话已有 run 在跑时 `/api/agent/run` 返回 `{busy:true}` → 气泡提示"该会话正忙"，给"在浏览器查看"。

## 7. A 线功能四：拖拽文件触发对话

- 复用现有管线：`hit-renderer.js` 的 dragover/drop（`:254-310`）→ `webUtils.getPathForFile` → `pet-drop-paths` IPC → `pet-interaction-ipc.js:145` 目前 `openTerminalAt(dir)`。
- 新行为：集成启用时，drop 弹动作选择气泡：**「和宠物聊这个文件」/「发给 lite-kanban」/「打开终端」（保留原行为）**；settings 可配默认动作跳过选择。
  - 「和宠物聊」= 打开聊天窗、target 为宠物、文件路径与摘要（文本文件读前 N KB / 图片走 vision）作为消息附注 —— 轻问答（"这文件是干嘛的"）不必惊动看板。
- 「发给 lite-kanban」的文件语义（三选一按类型自动路由）：
  1. **默认：路径即上下文**。lite-kanban 的 agent 是本地 CLI（有 cwd、能 Read 任意本地路径），所以 prompt 直接带绝对路径：`请先读取文件 <path>，然后…` + 用户补一句话。零上传、零格式限制，是三者中最通用的。
  2. 图片（png/jpg/gif/webp）：额外走 `/api/agent/run` 的 `images` base64 字段进 vision（仅 Claude 支持，其他 agent 会丢弃 → 只对 claude-code 会话启用）。
  3. 需求附件：若用户挂了具体需求且该需求处于 dev/uat（附件端点有阶段门），另提供"存为需求附件"勾选 → multipart `POST /api/requirements/:id/attachments`（字段名 `file`）。
  - 备选（不选做默认）：全部走附件上传再让 agent 下载——多一跳且有阶段门/配额限制；本地路径直读是同机部署的天然红利。
- 拖拽目标会话：默认新建 wild/挂需求会话；若有"最近会话"，允许续接（续接时注意 409）。

## 8. B 线：桌宠日常轻度对话（净新能力）

### 8.1 对话大脑选型（关键决策）

**选：直连 LLM API（`src/pet-chat/provider.js`），支持 Anthropic 与 OpenAI-compatible 两种 wire format，用户配 baseURL / model / key。**

- 为什么：日常聊天的体感指标是**首 token 延迟和永远在线**。直连 API 流式回复亚秒起步、成本可用 haiku/flash/deepseek 级小模型压到忽略不计、且不依赖 lite-kanban 进程存活。OpenAI-compatible 一种格式即可覆盖 DeepSeek/Kimi/Qwen/本地 Ollama 等国内外主流选择，Anthropic 格式服务 Claude 直连用户。
- 实现约束：**手写 fetch + SSE 解析，不引入 `@anthropic-ai/sdk` 等重依赖**——Clawd 的依赖面一直很小（Telegram 集成就是 `telegram-fetch-transport.js` 手写 transport 的先例），聊天只需要 messages 一个端点 + 流式解析，SDK 是杀鸡牛刀。
- 备选 B（不选做默认，保留为"深聊升级"路径）：复用 lite-kanban wild session 当大脑（`POST /api/sessions` + `/api/agent/run`）。优点是零新配置、自带历史落库和工具能力；缺点致命——spawn 一个完整 claude CLI 冷启动数秒、带全套工具与审批链路（闲聊触发工具审批很荒诞）、且看板不在跑就哑了。它的正确位置是聊天窗里"这个问题让看板 agent 深入查一下"的一键升级按钮。
- 备选 C（不选）：本地 `claude -p` 一次性调用。免 API key（吃订阅），但冷启动同样慢、流式控制粗、每条消息一个进程。不值得为省一个 key 牺牲聊天体感；未来若有强需求可作为 provider 的第三种 transport 补上，接口设计上预留 `provider.type` 枚举即可。

### 8.2 人设与工作上下文注入

- system prompt = **人设层 + 状态层 + 工作层**：
  - 人设层：跟随当前主题（Clawd/Calico/Cloudling 各写一段简短性格文案，放 i18n 资源，用户可在设置里自定义覆盖）；约束"回复默认 1–3 句、口语化、中文优先跟随 UI 语言"。
  - 状态层：宠物当前 state（working/idle/sleeping…）、时间段——让"你在干嘛"有自然答案。
  - 工作层（可开关，默认开）：`src/pet-chat/context.js` 拼装两路摘要——① Clawd 自己的会话快照（`state-session-snapshot.js` 的 entries：agent、badge、displayTitle、assistantLastOutput 截断），覆盖所有已接入 agent 而不止 lite-kanban；② A 线 runtime.js 缓存的看板摘要（live 会话 / pending 审批数 / 最近 stage_change 事件几条）。合计压在 ~1.5k tokens 内。
  - 备选（不选）：把工作上下文做成 tool/function-call 按需拉取——对"轻度对话"过度设计，每轮多一跳延迟；摘要注入简单可控，先证明价值。
- 隐私：工作层注入可在设置里整体关闭（发给第三方 API 的内容用户要有开关）；密钥之外不落任何内容到磁盘之前先看 §8.3。

### 8.3 记忆与历史

- 内存滚动窗口：最近 N 轮（默认 20）随请求发送；超窗直接截断。
- 持久化：`~/.clawd/chat-history.jsonl` 追加式落盘（重启不失忆），设置里一键清空。上限滚动裁剪（如 2000 条）。
- **不做**向量库/长期记忆/自动总结——"轻度对话"的定位红线，避免滑向重工作台。若未来要"宠物记得我"，优先考虑让模型每 N 轮蒸馏一段 persona 备忘（单文件、可查看可删），而不是引检索栈。

### 8.4 聊天窗 UI（两条线共用）

- 净新浮窗模块 `src/chat-window.js` + `chat.html`，窗口模式照 `update-bubble.js`/`session-hud.js` 的写法（frameless、跟随宠物、避让 HUD 与 permission stack——复用 `floating-window-runtime.js` 的 reposition 体系）。
- 结构：消息滚动区（流式渲染）+ 输入框 + 顶部 target 切换 **「🐾 宠物 | 📋 看板」**（看板 target 下多一个需求/会话选择器）+ 发送。宠物短回复（≤2 句）时可只弹语泡不开窗；长回复自动展开窗。
- 触发入口：双击宠物（现有单击=reaction+HUD，双击当前无占用，需与连击反应做手势区分）、托盘/右键菜单「聊天」、拖拽后的「和宠物聊这个文件」。
- 备选（不选）：把聊天塞进现有 bubble.html——权限气泡是"一次性决策"生命周期（auto-close timer、决策即毁），和常驻对话窗语义冲突，硬融会把 `permission.js` 搅浑。

### 8.5 宠物主动搭话（默认关）

- 事件驱动而非定时闲聊：① 会话完成（复用 `telegram-companion.js` 监听的同一 snapshot fanout——它已经做了"完成事件去重"，直接搭车）；② 看板审批 pending 超 N 分钟；③ 可选的低频问候（每日首次见面）。
- 形态：一条语泡（点击展开聊天窗继续聊），**不自动开窗**。频控：全局最小间隔（默认 ≥30 分钟）+ 每日上限；**严格受 DND 与 sleeping 状态压制**（沿用"DND 压气泡"的既有原则）。
- 主动搭话的文案默认走本地模板（不调 LLM，零成本零延迟）；开了工作层注入且用户点开继续聊时才进入真实对话。
  - 备选（不选）：主动搭话也调 LLM 生成——为一句提醒付 API 调用与延迟不划算，模板 + 变量已足够拟人。

## 9. 风险与限制

### 9.1 与既有 Claude hook 的会话重复计数（A 线最需要 spike 的点）
lite-kanban 的 `ClaudeSession` 是 spawn 本地 `claude` CLI；如果用户装了 Clawd 的 Claude hooks（全局 `~/.claude/settings.json`），这些子进程的 SessionStart/PreToolUse/Stop **可能已经在向 Clawd 上报**，即 lite-kanban 的 agent 会话已以 claude-code 身份出现在 Clawd 里（可能被 headless 过滤，也可能没有）。若再从 API 侧画一遍，就双份。
- 对策：Phase 0 先做 spike 验证 stream-json 模式下 hook 是否触发、是否被 headless 过滤。
- 若已上报：做**关联增强**而不是新增会话——Claude hook 的 `session_id` 就是 lite-kanban 存的 `agentSessionId`，runtime.js 可以按此把"需求标题/阶段"注到既有会话条目的 `displayTitle`，Dashboard 区块只补 hook 看不到的信息（审批、阶段、进度桶）。这反而是最优形态。

### 9.2 macOS 拖拽不可用
现有 drop 管线明确 Windows/Linux only（screen-saver 层级窗口对 macOS 拖拽目标查找不可见，`hit-renderer.js:254` 注释）。功能四在 macOS 降级为：菜单"发送文件…"走系统文件选择器。不要试图改窗口层级来修（会动到 topmost 的高危区）。

### 9.3 无法旁观网页端发起的 run
SSE 绑定发起请求 + 409 锁。MVP 用"轮询 `GET /api/sessions/:id/messages` + events WS"能拿到落库的条目（含 pending 状态），对气泡/摘要场景够用；打字机级实时留给后期的服务端 watch SSE（契约见对侧文档）。

### 9.4 安全面（A 线）
lite-kanban 无鉴权是其明确的单用户本地约束，Clawd 只连 `127.0.0.1`（URL 可配但默认锁 localhost，settings 校验拒绝非回环地址，避免用户误配公网地址后 Clawd 变成无鉴权远端的自动审批器）。**审批气泡默认不提供 approve_all**，一键全放行的爆炸半径留给网页端。

### 9.5 密钥与成本（B 线）
- API key 不进 `prefs.json` 明文主体：单独存储文件 + 基础混淆，照 `telegram-token-store.js` 的既有先例；settings UI 只回显尾 4 位。
- 成本护栏：默认推荐小模型、`max_tokens` 上限（如 1024）、历史窗口截断、主动搭话不调 LLM。设置页显示"本月估算调用次数"轻计数即可，不做精确计费。
- 失败降级：API 不可达/超时 → 宠物回一条本地模板（"我脑子暂时连不上了…检查下设置？"），不弹错误对话框。

### 9.6 双击手势冲突（B 线）
现有单击 = reaction + 显示 HUD，且有连击反应逻辑（`hit-renderer.js` 连击计数）。双击开聊天窗需要与连击反应明确分层（如：双击 300ms 窗口内优先聊天窗，连击 ≥3 保持彩蛋反应），实现时要过一遍 `hit-renderer.js` 的手势状态机，避免破坏现有彩蛋。

## 10. 设置与开关

按 Telegram-approval 模板五件套接入，**两条线各一个独立 tab**（备选"合成一个 tab"不选：一个是外部服务连接、一个是 LLM 配置，用户可只开其一）：
1. `prefs.js`：
   - A 线 `liteKanban: {enabled:false, url:'http://localhost:4000', approvalsEnabled:true, dropAction:'ask', animateOnActivity:true}`
   - B 线 `petChat: {enabled:false, provider:{type:'anthropic'|'openai-compatible', baseUrl, model}, contextInjection:true, personaOverride:'', proactive:{enabled:false, minIntervalMin:30}}`（key 走独立 token store，见 §9.5）
   - 均 defaultFactory + normalize，`prefs.js:326-373` 同构。
2. `settings-renderer.js` TAB 注册 ×2 + 3. 新 `settings-tab-lite-kanban.js` / `settings-tab-pet-chat.js`（含连接状态 / Test Connection / 模型连通性测试，参考 `settings-tab-telegram-approval.js` 的 refreshRuntimeStatus）+ 4. `settings-actions.js` setter + 5. `settings-i18n.js` 四语言文案。

## 11. 分阶段路线

两条线并行推进，聊天窗是共享里程碑：

| Phase | A 线（看板联动） | B 线（桌宠对话） | lite-kanban 侧改动 | 验证 |
|---|---|---|---|---|
| **0 · Spike** | settings 五件套 + runtime.js 连接状态机（WS+轮询）+ 活动→宠物动画；验证 §9.1 hook 重复计数 | provider.js 直连打通（无 UI，dev 命令行验证流式） | 无 | 起 lite-kanban 跑 agent → 宠物进 working；curl 级验证两种 wire format |
| **1 · 快捷回复 + 聊天窗 MVP** | pendingApprovals → 气泡（三类）+ 决策回传 + 404 失效处理 | 聊天窗（宠物 target）+ 人设 + 滚动历史 + 落盘；双击手势 | 无（可选：bus 加 `approval_pending` 事件降延迟） | 真实 Claude 会话从气泡放行；和宠物连聊 10 轮体感 |
| **2 · 进度 + 拖拽 + 看板发起 + 上下文** | Dashboard 区块 + 深链；drop 分支 + 动作气泡；聊天窗 target 切「看板」发起会话 + 结果摘要通知 | 工作上下文注入（快照 + 看板摘要）；「升级到看板 agent」按钮 | 可选：跨需求 recent-sessions 端点 | 拖文件→新会话→agent 读到文件；问宠物"现在在忙什么"答案准确 |
| **3 · 实时与主动性** | 气泡内流式回显、续接追问 | 主动搭话（事件驱动 + 频控 + DND 压制） | watch-only SSE（`GET /api/agent/watch/:sessionId`）+ bus 审批事件 | 网页端发起 run，Clawd 同步看到；任务完成宠物冒泡且 DND 下沉默 |

每个 Phase 独立可发布；Phase 1 结束时两条线的最高价值场景（点掉审批 / 和宠物聊天）都已兑现。

## 12. 测试策略

沿用仓库现有纯逻辑单测风格（`test/*.test.js`，Node test runner）：
- A 线：runtime.js 状态机（重连/退避/reconcile 去重）、approvals 映射（三类 kind → 气泡 payload → 决策 POST 参数）、drop 路由（文件类型 → 三种语义）。
- B 线：provider 的两种 wire format 请求构造与 SSE 帧解析（fixture 回放）、context.js 的摘要拼装与 token 预算截断、历史窗口滚动裁剪、主动搭话频控/DND 压制判定。
- 气泡真实交互、Claude 真实审批、聊天窗手势按仓库惯例至少过一次真机（curl 自编 payload 不算数）。
