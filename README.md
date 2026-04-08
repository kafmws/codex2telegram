# codex2telegram

通过 Telegram Bot 管理长期运行的 Codex CLI 会话。主程序常驻由 `pm2` 托管，具体的 Codex 会话仍由 `tmux` 托管。

## 当前能力

- 一个 bot 的一个 chat 可以管理多个受管 session。
- 支持多个 Telegram bot token，同一程序可同时服务多个 bot。
- session 状态按 `botId::chatId` 隔离，避免不同 bot 串台。
- 支持 `/new` 创建新 Codex session。
- 支持 `/resume` 连接已有 Codex session。
- `/resume` 既支持 Codex UUID，也支持已命名的 thread name。
- 启动时自动清理旧脏状态：
  - 多个受管 session 绑定同一 `codexSessionId`
  - 多个受管 session 绑定同一 transcript 文件
- 普通文本会稳定转发到当前激活 session。
- 程序从 `~/.codex/sessions/**/*.jsonl` 读取最终回复，并避免重复转发。
- 会自动检测当前 active session 是否卡在确认/审批交互上。
- 支持查看当前 tmux pane，并向 active session 发送原始按键。

## 命令

- `/help` 查看帮助
- `/new [name] [path]` 创建并切换到新 session
- `/resume <name> <codex_session_id_or_thread_name> [path]` 连接已有 Codex session
- `/list` 查看当前 chat 下的受管 session
- `/screen [lines]` 查看当前激活 session 的 tmux pane
- `/key <enter|esc|tab|up|down|left|right|ctrl-c|char>` 向当前激活 session 发送一个原始按键
- `/use <name>` 切换当前激活 session
- `/end [name]` 结束一个受管 session，默认结束当前激活 session
- `/active` 查看当前激活 session
- `/addbot <telegram-bot-token>` 注册新的 bot token
- `/bots` 查看当前已注册的 bot

非命令文本会发送到当前激活的 Codex session。

## 工作方式

### 主程序

- `pm2` 常驻 `node dist/index.js`
- 通过 Telegram Bot API 长轮询收消息
- 通过 `.data/state.json` 持久化 bot、chat、session、offset 等状态

### Codex session

- `/new` 会创建 `tmux` session，并在其中启动 `codex --no-alt-screen`
- `/resume` 会创建新的受管 `tmux` session，并在其中执行 `codex resume <resolved-id> --no-alt-screen`
- 受管 session 名类似 `c2t_<chatId>_<name>`

### 输出转发

- 不再依赖对话框日志推送回复
- 从 `~/.codex/sessions/**/*.jsonl` 读取 transcript
- 只转发 `response_item` 中：
  - `payload.type === "message"`
  - `payload.role === "assistant"`
  - `payload.phase === "final_answer"`
- 通过 fingerprint 去重，避免同一条 assistant 最终回复重复发到 Telegram
- 同时轮询 active session 的 tmux pane
- 如果检测到交互确认，例如：
  - `Would you like to run the following command?`
  - `Allow the ... to run tool ...`
  会主动发送提示到 Telegram，避免 session 无响应但实际卡在确认框

### 解析已有 Codex session

- 如果 `/resume` 传入 UUID，直接按 transcript 中的 `session_meta.payload.id` 查找
- 如果 `/resume` 传入 thread name，则先读取 `~/.codex/session_index.jsonl`，解析为真实 UUID 后再恢复

## 依赖

- Node.js 20+
- `tmux`
- `codex`
- `pm2`

## 安装与配置

```bash
npm install
cp .env.example .env
```

`.env` 示例：

```dotenv
TELEGRAM_BOT_TOKEN=123456:replace-me
CODEX_COMMAND=codex
DATA_DIR=.data
TELEGRAM_POLL_TIMEOUT_SECONDS=30
OUTPUT_POLL_INTERVAL_MS=1500
OUTPUT_FLUSH_INTERVAL_MS=2000
OUTPUT_CHUNK_SIZE=3200
```

## 构建

```bash
npm run check
npm run build
```

## 用 PM2 常驻

首次启动：

```bash
pm2 start ecosystem.config.cjs --only codex2telegram
pm2 save
```

常用命令：

```bash
pm2 ls
pm2 logs codex2telegram
pm2 restart codex2telegram
pm2 stop codex2telegram
```

当前仓库已提供 PM2 配置文件：

- [ecosystem.config.cjs](/home/kafm/hope/codex2telegram/ecosystem.config.cjs)

## 常见用法

创建新 session：

```text
/new demo /home/kafm/project
```

连接已有命名 Codex session：

```text
/resume wxpage wxpage /home/kafm/hope/.worktrees/wxpage
```

连接已有 UUID Codex session：

```text
/resume demo 019cfe37-f29d-7c72-b691-1c517fe7190c /home/kafm/hope/.worktrees/wxpage
```

注册第二个 bot：

```text
/addbot 123456:another-token
```

## 文件

- [src/bot.ts](/home/kafm/hope/codex2telegram/src/bot.ts) 指令解析、消息路由、输出转发
- [src/codex-sessions.ts](/home/kafm/hope/codex2telegram/src/codex-sessions.ts) transcript 与 session index 解析
- [src/state.ts](/home/kafm/hope/codex2telegram/src/state.ts) JSON 状态存储与脏状态去重
- [src/tmux.ts](/home/kafm/hope/codex2telegram/src/tmux.ts) tmux 生命周期管理
- [src/telegram.ts](/home/kafm/hope/codex2telegram/src/telegram.ts) Telegram Bot API 封装
- [src/index.ts](/home/kafm/hope/codex2telegram/src/index.ts) 启动入口
- [.data/state.json](/home/kafm/hope/codex2telegram/.data/state.json) 运行状态

## 已知限制

- 当前只转发 assistant 的最终答复，不转发中间思考或流式片段。
- Telegram 侧回复仍然是轮询式，通常有秒级延迟。
- `/resume` 需要目标 Codex session 已经存在并且本机可从 `~/.codex/session_index.jsonl` 或 transcript 中解析到。
- 受管 session 的创建和连接由本程序负责，但不尝试管理所有历史非受管 tmux session。
- 目前只对常见确认/审批提示做模式检测；更复杂的 TUI 交互仍可能需要手动查看 `/screen`。
