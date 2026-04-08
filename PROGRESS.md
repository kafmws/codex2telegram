# PROGRESS

## 2026-04-03

- 初始化项目骨架。
- 输出初版 `PLAN.md`。
- 完成 TypeScript 最小可运行版本。
- 完成 Telegram 长轮询、tmux session 管理、JSON 状态持久化。
- 增加零依赖 `.env` 读取。

## 2026-04-04

- 调整输出转发逻辑，开始从 Codex transcript 读取回复。
- 增加去重逻辑，避免同一条 assistant 最终回复被重复发送。
- 补充基础测试，覆盖 session 解析与输出提取。

## 2026-04-08

- 修复多 bot / 同 chat id 场景的状态隔离问题，状态作用域改为 `botId::chatId`。
- 增加启动时的脏状态清理，自动移除重复 `codexSessionId` 或重复 transcript 绑定。
- 增加 `/addbot` 与 `/bots`，支持多个 Telegram bot token。
- 增加 `/resume`，支持连接已有 Codex session。
- `/resume` 支持两种引用方式：
  - 直接传 Codex UUID
  - 传已命名的 thread name，并通过 `~/.codex/session_index.jsonl` 解析
- 修复 named resume 失败问题，使 `/resume wxpage wxpage /path` 可正确恢复到真实 Codex session。
- 补充回归测试，覆盖：
  - thread name -> UUID 解析
  - named resume
  - 重复绑定拒绝
  - stale tmux session 清理
  - 多 bot 隔离
- 增加交互提示检测：
  - 自动识别 active session 中常见的 Codex 命令确认
  - 自动识别 MCP 工具审批提示
- 增加 `/screen` 与 `/key`，允许从 Telegram 查看当前 tmux pane 并发送原始按键。
- 完成 PM2 常驻配置，新增 `ecosystem.config.cjs`。
- 主程序已切换为 `pm2` 托管，业务 Codex session 仍由 `tmux` 托管。
- 当前验证结果：
  - `npm run check` 通过
  - `npm test` 通过，22 个测试通过
