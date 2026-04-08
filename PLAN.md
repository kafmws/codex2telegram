# PLAN

## 目标

实现一个轻量的 Telegram Bot 桥接程序：

- Telegram 负责接收用户命令和输入
- `tmux` 负责托管长期运行的 Codex CLI 会话
- 程序负责把用户输入稳定转发给正确的 Codex session
- 程序负责从 Codex transcript 中提取最终答复并回传 Telegram

## 当前已实现

### Telegram 与会话管理

- 长轮询接收 Telegram 消息
- `/help`
- `/new [name] [path]`
- `/resume <name> <codex_session_id_or_thread_name> [path]`
- `/list`
- `/screen [lines]`
- `/key <...>`
- `/use <name>`
- `/end [name]`
- `/active`
- `/addbot <token>`
- `/bots`

### tmux / Codex 生命周期

- 通过 `tmux` 创建和托管受管 Codex session
- 为受管 session 生成稳定命名
- 恢复已有 Codex session 时支持：
  - UUID
  - thread name
- 如果目标 tmux session 名已存在，先清理 stale session 再创建

### transcript 解析与输出转发

- 从 `~/.codex/sessions/**/*.jsonl` 查找 transcript
- 从 `~/.codex/session_index.jsonl` 解析 thread name -> UUID
- 仅转发 assistant 最终答案
- 对重复的最终答案做 fingerprint 去重
- 检测 active session 的常见交互确认提示，并回传 Telegram

### 状态与隔离

- 使用 JSON 文件持久化 bot、chat、session、offset
- 作用域使用 `botId::chatId`
- 启动时自动去重旧脏状态：
  - 重复 `codexSessionId`
  - 重复 transcript 绑定

### 运行方式

- 主程序由 `pm2` 常驻
- 业务 Codex session 由 `tmux` 常驻

## 本阶段关注点

### 可靠性

- 保证不同 bot 间不串台
- 保证一个 Codex session 不会被多个受管 session 重复绑定
- 保证普通消息总是发往当前激活 session
- 保证 named resume 与 UUID resume 行为一致

### 可维护性

- 保持 TypeScript + Node 内置能力为主
- 依赖极简
- 文档与当前实现保持同步

## 验证基线

- `npm run check`
- `npm test`
- 人工验证：
  - `/new` 正常创建
  - 普通消息可收到回复
  - `/resume` 可恢复 UUID session
  - `/resume` 可恢复 named session
  - 不同 bot 可绑定不同 session
  - `/end` 结束后不会残留错误绑定

## 后续待办

- 增加 `/rename`、`/restart`、`/logs` 等维护命令
- 降低 transcript 轮询带来的回复延迟
- 增加更明确的管理命令，例如查看 session 绑定的 transcript 路径
- 视需要补充 systemd / Docker 部署说明
