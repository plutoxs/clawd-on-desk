# Hermes 伴生模式配置指南

Clawd 可以作为 [Hermes Agent](https://github.com/NousResearch/hermes-agent) 的一个**聊天平台**接入（像 Telegram 一样）：宠物聊天窗直连 Hermes 的记忆、技能与工具；提醒 / cron 产出 / 主动消息以语泡形式到达桌面。设计与实测记录见 `docs/plans/plan-pet-assistant-capabilities.md`。

## 工作原理

Clawd 在 `127.0.0.1:23343` 启一个仅回环的 WebSocket 服务（relay connector），Hermes gateway 主动拨入。方向是 **gateway → Clawd**，Clawd 不向外发起任何连接；两者都在你本机。

```
Hermes gateway ──ws://127.0.0.1:23343/relay──► Clawd (桌宠)
   记忆/技能/cron/工具                          聊天窗 + 语泡 + 审批卡
```

## 配置步骤（约 2 分钟）

1. **确认 Clawd 侧开启**：Settings → General → 「Hermes 伴生」开关（默认开）。
2. **配置 Hermes gateway**，在 `~/.hermes/.env` 追加：

   ```bash
   GATEWAY_RELAY_URL=http://127.0.0.1:23343
   GATEWAY_RELAY_PLATFORMS=clawd
   ```

3. **重启 gateway**：`hermes gateway restart`。
4. **验证**：`curl http://127.0.0.1:23343/healthz` 应返回 `"gatewayConnected":true`；打开宠物聊天窗，状态栏出现 **🧠 Hermes** 徽章即已接通。

## 使用

- **对话**：聊天窗输入直达 Hermes（服务端持有历史与长期记忆）。Hermes 不在线时自动降级为 Claude 直连轻模式（徽章变回模型名），两种模式的历史互相独立。
- **斜杠命令**：Hermes 在线时输入 `/` 弹出网关命令菜单（`/status`、`/model`、`/compress`、`/new`…，与 Telegram 的命令菜单同源）；↑↓ 选择、Tab 补全、Enter 执行（带参数的命令会先补全等你填参数）。菜单外的 `/xxx` 文本仍原样发给 Hermes，命令表滞后不影响功能。
- **提醒 / 待办**：直接对宠物说"明早九点提醒我 X"——由 Hermes 的 cron/技能落地，到点宠物冒泡。
- **home channel**：首次从宠物发消息时，Hermes 会引导 `/sethome`；在聊天窗回复 `/sethome` 后，cron 结果与跨平台消息默认投递到宠物。手动创建 cron 时也可显式指定投递目标 `relay:pet`：

  ```bash
  hermes cron create "0 9 * * *" "总结今天日程" --deliver relay:pet
  ```

- **危险命令审批**：Hermes 要执行危险命令时，聊天窗出现审批卡（允许一次 / 拒绝常显；会话放行与"永远允许"收在「更多选项」里——永远允许会写入 Hermes 的 `command_allowlist`，请谨慎）。
- **拖文件**：把文件拖进聊天窗，路径会填入输入框——Hermes 与你同机，可直接读该路径。
- **勿扰**：DND 期间主动消息静默积压，解除后合并为一条"你有 N 条新消息"语泡。

## lite-kanban 联动（可选）

看板操作不经 Clawd——把 lite-kanban 的 MCP 挂到 Hermes 即可，之后"把需求 X 发 UAT / 看板上什么在跑"都是普通对话：

```bash
hermes mcp add lite-kanban --transport http --url http://127.0.0.1:4000/mcp
```

（命令以你的 Hermes 版本 `hermes mcp --help` 为准。）

## 鉴权（可选加固）

默认仅靠回环地址隔离（同 lite-kanban 的单用户本地约束）。如需加固，给 gateway 配 HMAC 上行令牌：

```bash
# ~/.hermes/.env
GATEWAY_RELAY_ID=<任意标识>
GATEWAY_RELAY_SECRET=<随机十六进制串>
```

并以 `CLAWD_HERMES_RELAY_SECRET` 环境变量启动 Clawd（同一串）。配了 secret 后，无效令牌的拨入会被 4401 拒绝。

## 故障排查

| 现象 | 处理 |
|---|---|
| healthz `gatewayConnected:false` | gateway 是否在跑（`hermes gateway status`）；`.env` 两行是否配置并已重启 |
| 聊天窗一直是直连模式 | 同上；另查端口冲突（`CLAWD_HERMES_RELAY_PORT` 可换端口，两侧同步改） |
| 提醒没到宠物 | cron 任务的投递目标是否为 `relay:pet`（或已 `/sethome`）；DND 是否开着（解除后会补发汇总） |
| Hermes 升级后异常 | relay 契约仍为实验性；参照 `plan-pet-assistant-capabilities.md` §9.1 的兼容说明回归 |
