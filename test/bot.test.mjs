import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";

import { CodexTelegramBot, detectInteractivePrompt, extractFinalOutputs, normalizeTmuxKey, resolveSessionCwd } from "../dist/bot.js";
import {
  findSessionJsonlByMeta,
  findSessionJsonlBySessionId,
  resolveCodexSessionReference,
  waitForNewSessionJsonl
} from "../dist/codex-sessions.js";
import { StateStore } from "../dist/state.js";

test("extractFinalOutputs only returns assistant final response_item messages", () => {
  const lines = [
    JSON.stringify({
      timestamp: "2026-04-04T00:00:00Z",
      type: "event_msg",
      payload: { type: "agent_message", message: "hello", phase: "final_answer" }
    }),
    JSON.stringify({
      timestamp: "2026-04-04T00:00:00Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "hello" }]
      }
    }),
    JSON.stringify({
      timestamp: "2026-04-04T00:00:01Z",
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: "hello" }
    })
  ];

  const outputs = extractFinalOutputs(lines);
  assert.deepEqual(outputs, [
    {
      fingerprint: "response_item:2026-04-04T00:00:00Z:hello",
      text: "hello"
    }
  ]);
});

test("detectInteractivePrompt identifies command confirmation prompts", () => {
  const detected = detectInteractivePrompt(`
Would you like to run the following command?

$ rm -f .workflow/_review_tmp.md

› 1. Yes, proceed (y)
  2. No

Press enter to confirm or esc to cancel
`);

  assert.ok(detected);
  assert.match(detected.summary, /command confirmation/i);
  assert.match(detected.excerpt, /rm -f \.workflow\/_review_tmp\.md/);
});

test("detectInteractivePrompt identifies MCP approval prompts", () => {
  const detected = detectInteractivePrompt(`
Allow the playwright MCP server to run tool "playwright_upload_file"?

filePath: /tmp/model.onnx
selector: label:nth-of-type(2) input[type='file']

› 1. Allow
  2. Cancel
enter to submit | esc to cancel
`);

  assert.ok(detected);
  assert.match(detected.summary, /MCP tool approval/i);
  assert.match(detected.excerpt, /playwright_upload_file/);
});

test("normalizeTmuxKey maps supported aliases", () => {
  assert.equal(normalizeTmuxKey("enter"), "Enter");
  assert.equal(normalizeTmuxKey("esc"), "Escape");
  assert.equal(normalizeTmuxKey("ctrl-c"), "C-c");
  assert.equal(normalizeTmuxKey("1"), "1");
  assert.equal(normalizeTmuxKey("nope nope"), undefined);
});

test("flushPendingOutputs does not resend the same fingerprint after an ambiguous send failure", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-test-"));
  const dataDir = path.join(root, ".data");
  await mkdir(path.join(dataDir, "logs"), { recursive: true });

  const stateFile = path.join(dataDir, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 0,
      telegramBots: {
        "1": {
          id: "1",
          token: "primary-token",
          telegramOffset: 0,
          username: "primary_bot",
          firstName: "Primary"
        }
      },
      chats: {
        "1::1": {
          activeSession: "test",
          sessions: {
            test: {
              name: "test",
              tmuxSession: "dummy",
              cwd: root,
              logFile: path.join(dataDir, "logs", "dummy.log"),
              createdAt: "2026-04-04T00:00:00.000Z",
              transcriptOffset: 0
            }
          }
        }
      }
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  const sent = [];
  let callCount = 0;
  const telegram = {
    async getUpdates() { return []; },
    async sendMessage(chatId, text) {
      sent.push({ chatId, text });
      callCount += 1;
      if (callCount === 1) {
        throw new Error("ambiguous network failure after send");
      }
    },
    async setMyCommands() {},
    async getMe() { return { id: 1, is_bot: true, first_name: "Primary", username: "primary_bot" }; }
  };

  const bot = new CodexTelegramBot(
    {
      telegramBotToken: "test",
      codexCommand: "codex",
      dataDir,
      logsDir: path.join(dataDir, "logs"),
      stateFile,
      telegramPollTimeoutSeconds: 1,
      outputPollIntervalMs: 1,
      outputFlushIntervalMs: 1,
      outputChunkSize: 3200
    },
    store,
    {
      async verifyEnvironment() {},
      async createSession() {},
      async killSession() {},
      async sendText() {},
      async capturePane() { return ""; },
      async sessionExists() { return true; }
    },
    () => telegram
  );

  await bot["ensureRuntimeBot"](store.getTelegramBot("1"));

  bot["pendingOutputs"].set("1::1::test", {
    outputs: [{ fingerprint: "fp-1", text: "hello" }],
    lastUpdatedAt: 0
  });

  await bot["flushPendingOutputs"](true);
  assert.equal(sent.length, 1);

  bot["pendingOutputs"].set("1::1::test", {
    outputs: [{ fingerprint: "fp-1", text: "hello" }],
    lastUpdatedAt: 0
  });

  await bot["flushPendingOutputs"](true);
  assert.equal(sent.length, 1);
});

test("pollActiveSessionOutputs emits an interaction prompt only once until it clears", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-interaction-"));
  const dataDir = path.join(root, ".data");
  await mkdir(path.join(dataDir, "logs"), { recursive: true });

  const stateFile = path.join(dataDir, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 0,
      telegramBots: {
        "1": {
          id: "1",
          token: "primary-token",
          telegramOffset: 0,
          username: "primary_bot",
          firstName: "Primary"
        }
      },
      chats: {
        "1::1": {
          activeSession: "test",
          sessions: {
            test: {
              name: "test",
              tmuxSession: "dummy",
              cwd: root,
              logFile: path.join(dataDir, "logs", "dummy.log"),
              createdAt: "2026-04-04T00:00:00.000Z",
              transcriptOffset: 0
            }
          }
        }
      }
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  const sent = [];
  let pane = `
Would you like to run the following command?

$ rm -f .workflow/_review_tmp.md

› 1. Yes, proceed (y)
Press enter to confirm or esc to cancel
`;

  const bot = new CodexTelegramBot(
    {
      telegramBotToken: "test",
      codexCommand: "codex",
      dataDir,
      logsDir: path.join(dataDir, "logs"),
      stateFile,
      telegramPollTimeoutSeconds: 1,
      outputPollIntervalMs: 1,
      outputFlushIntervalMs: 1,
      outputChunkSize: 3200
    },
    store,
    {
      async verifyEnvironment() {},
      async createSession() {},
      async killSession() {},
      async sendText() {},
      async sendKey() {},
      async capturePane() { return pane; },
      async sessionExists() { return true; }
    },
    () => ({
      async getUpdates() { return []; },
      async sendMessage(chatId, text) { sent.push({ chatId, text }); },
      async setMyCommands() {},
      async getMe() { return { id: 1, is_bot: true, first_name: "Primary", username: "primary_bot" }; }
    })
  );

  await bot["ensureRuntimeBot"](store.getTelegramBot("1"));

  await bot["pollActiveSessionOutputs"]();
  await bot["flushPendingOutputs"](true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /waiting for command confirmation/i);

  await bot["pollActiveSessionOutputs"]();
  await bot["flushPendingOutputs"](true);
  assert.equal(sent.length, 1);

  pane = "";
  await bot["pollActiveSessionOutputs"]();
  await bot["flushPendingOutputs"](true);
  assert.equal(sent.length, 1);

  pane = `
Would you like to run the following command?

$ rm -f .workflow/_review_tmp.md

› 1. Yes, proceed (y)
Press enter to confirm or esc to cancel
`;
  await bot["pollActiveSessionOutputs"]();
  await bot["flushPendingOutputs"](true);
  assert.equal(sent.length, 2);
});

test("resolveSessionCwd validates directory paths", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-path-"));
  const nested = path.join(root, "nested");
  const file = path.join(root, "file.txt");
  await mkdir(nested, { recursive: true });
  await writeFile(file, "x", "utf8");

  assert.equal(await resolveSessionCwd(nested, root), nested);
  await assert.rejects(() => resolveSessionCwd(path.join(root, "missing"), root), /Path does not exist/);
  await assert.rejects(() => resolveSessionCwd(file, root), /Path is not a directory/);
});

test("createSession reports invalid path and does not create tmux session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-invalid-path-"));
  const dataDir = path.join(root, ".data");
  await mkdir(path.join(dataDir, "logs"), { recursive: true });

  const stateFile = path.join(dataDir, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 0,
      telegramBots: {
        "1": {
          id: "1",
          token: "primary-token",
          telegramOffset: 0,
          username: "primary_bot",
          firstName: "Primary"
        }
      },
      chats: {}
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  const sent = [];
  let createCalled = false;
  const bot = new CodexTelegramBot(
    {
      telegramBotToken: "test",
      codexCommand: "codex",
      dataDir,
      logsDir: path.join(dataDir, "logs"),
      stateFile,
      telegramPollTimeoutSeconds: 1,
      outputPollIntervalMs: 1,
      outputFlushIntervalMs: 1,
      outputChunkSize: 3200
    },
    store,
    {
      async verifyEnvironment() {},
      async createSession() { createCalled = true; },
      async killSession() {},
      async sendText() {},
      async capturePane() { return ""; },
      async sessionExists() { return true; }
    },
    () => ({
      async sendMessage(chatId, text) {
        sent.push({ chatId, text });
      },
      async setMyCommands() {},
      async getUpdates() { return []; },
      async getMe() { return { id: 1, is_bot: true, first_name: "Primary", username: "primary_bot" }; }
    })
  );

  await bot["ensureRuntimeBot"](store.getTelegramBot("1"));
  await bot["createSession"]("1", 1, "demo ./missing");

  assert.equal(createCalled, false);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Invalid path for new session/);
  assert.equal(Object.keys(store.getChat(1).sessions).length, 0);
});

test("codex session matching uses the session cwd for path-specific sessions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-jsonl-"));
  const sessionsDir = path.join(root, "sessions", "2026", "04", "07");
  await mkdir(sessionsDir, { recursive: true });

  const transcriptFile = path.join(sessionsDir, "rollout-test.jsonl");
  const cwd = path.join(root, "workspace", "nested");
  await mkdir(cwd, { recursive: true });
  await writeFile(
    transcriptFile,
    `${JSON.stringify({
      timestamp: "2026-04-07T09:30:07.200Z",
      type: "session_meta",
      payload: {
        id: "test",
        timestamp: "2026-04-07T09:28:35.980Z",
        cwd
      }
    })}\n`,
    "utf8"
  );

  const matched = await findSessionJsonlByMeta(sessionsDir, cwd, "2026-04-07T09:28:33.734Z");
  assert.equal(matched, transcriptFile);

  const newMatched = await waitForNewSessionJsonl(sessionsDir, new Set(), cwd, "2026-04-07T09:28:33.734Z", 100);
  assert.equal(newMatched, transcriptFile);
});

test("findSessionJsonlBySessionId locates an existing codex transcript", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-resume-jsonl-"));
  const sessionsDir = path.join(root, "sessions", "2026", "04", "07");
  await mkdir(sessionsDir, { recursive: true });

  const transcriptFile = path.join(sessionsDir, "rollout-resume.jsonl");
  await writeFile(
    transcriptFile,
    `${JSON.stringify({
      timestamp: "2026-04-07T09:30:07.200Z",
      type: "session_meta",
      payload: {
        id: "resume-id-123",
        timestamp: "2026-04-07T09:28:35.980Z",
        cwd: root
      }
    })}\n`,
    "utf8"
  );

  const matched = await findSessionJsonlBySessionId(sessionsDir, "resume-id-123");
  assert.equal(matched, transcriptFile);
});

test("resolveCodexSessionReference resolves a thread name via session_index.jsonl", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-resume-index-"));
  const sessionsDir = path.join(root, "sessions", "2026", "04", "07");
  await mkdir(sessionsDir, { recursive: true });

  const transcriptFile = path.join(sessionsDir, "rollout-resume.jsonl");
  await writeFile(
    transcriptFile,
    `${JSON.stringify({
      timestamp: "2026-04-07T09:30:07.200Z",
      type: "session_meta",
      payload: {
        id: "019cfe37-f29d-7c72-b691-1c517fe7190c",
        timestamp: "2026-04-07T09:28:35.980Z",
        cwd: root
      }
    })}\n`,
    "utf8"
  );

  await writeFile(
    path.join(root, "session_index.jsonl"),
    [
      JSON.stringify({
        id: "older-id",
        thread_name: "wxpage",
        updated_at: "2026-04-06T15:34:54.286Z"
      }),
      JSON.stringify({
        id: "019cfe37-f29d-7c72-b691-1c517fe7190c",
        thread_name: "wxpage",
        updated_at: "2026-04-07T15:34:54.286Z"
      })
    ].join("\n"),
    "utf8"
  );

  const resolved = await resolveCodexSessionReference(path.join(root, "sessions"), "wxpage");
  assert.deepEqual(resolved, {
    id: "019cfe37-f29d-7c72-b691-1c517fe7190c",
    matchedBy: "thread_name",
    threadName: "wxpage",
    transcriptFile
  });
});

test("addBot registers another bot token", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-addbot-"));
  const dataDir = path.join(root, ".data");
  await mkdir(path.join(dataDir, "logs"), { recursive: true });

  const stateFile = path.join(dataDir, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 7,
      telegramBots: {
        "100": {
          id: "100",
          token: "primary-token",
          telegramOffset: 7,
          username: "primary_bot",
          firstName: "Primary"
        }
      },
      chats: {}
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  const messages = [];
  const clients = new Map([
    ["primary-token", {
      async getUpdates() { return []; },
      async sendMessage(chatId, text) { messages.push({ chatId, text }); },
      async setMyCommands() {},
      async getMe() { return { id: 100, is_bot: true, first_name: "Primary", username: "primary_bot" }; }
    }],
    ["secondary-token", {
      async getUpdates() { return []; },
      async sendMessage() {},
      async setMyCommands() {},
      async getMe() { return { id: 200, is_bot: true, first_name: "Secondary", username: "secondary_bot" }; }
    }]
  ]);

  const bot = new CodexTelegramBot(
    {
      telegramBotToken: "primary-token",
      codexCommand: "codex",
      dataDir,
      logsDir: path.join(dataDir, "logs"),
      stateFile,
      telegramPollTimeoutSeconds: 1,
      outputPollIntervalMs: 1,
      outputFlushIntervalMs: 1,
      outputChunkSize: 3200
    },
    store,
    {
      async verifyEnvironment() {},
      async createSession() {},
      async killSession() {},
      async sendText() {},
      async capturePane() { return ""; },
      async sessionExists() { return true; }
    },
    (token) => {
      const client = clients.get(token);
      if (!client) {
        throw new Error(`unknown token: ${token}`);
      }
      return client;
    }
  );

  await bot["ensureRuntimeBot"](store.getTelegramBot("100"));
  await bot["addBot"]("100", 1, "secondary-token");

  const registered = store.getTelegramBot("200");
  assert.ok(registered);
  assert.equal(registered.token, "secondary-token");
  assert.equal(registered.telegramOffset, 0);
  assert.match(messages[0].text, /Registered bot: @secondary_bot/);
});

test("addBot registers a new Telegram bot token and stores independent offset", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-addbot-"));
  const dataDir = path.join(root, ".data");
  await mkdir(path.join(dataDir, "logs"), { recursive: true });

  const stateFile = path.join(dataDir, "state.json");
  await writeFile(stateFile, JSON.stringify({ telegramOffset: 7, telegramBots: {}, chats: {} }), "utf8");

  const store = new StateStore(stateFile);
  await store.load();

  const messages = [];
  const clients = new Map([
    ["primary-token", {
      async getUpdates() { return []; },
      async sendMessage(chatId, text) { messages.push({ chatId, text }); },
      async setMyCommands() {},
      async getMe() { return { id: 100, is_bot: true, first_name: "Primary", username: "primary_bot" }; }
    }],
    ["secondary-token", {
      async getUpdates() { return []; },
      async sendMessage() {},
      async setMyCommands() {},
      async getMe() { return { id: 200, is_bot: true, first_name: "Secondary", username: "secondary_bot" }; }
    }]
  ]);

  const bot = new CodexTelegramBot(
    {
      telegramBotToken: "primary-token",
      codexCommand: "codex",
      dataDir,
      logsDir: path.join(dataDir, "logs"),
      stateFile,
      telegramPollTimeoutSeconds: 1,
      outputPollIntervalMs: 1,
      outputFlushIntervalMs: 1,
      outputChunkSize: 3200
    },
    store,
    {
      async verifyEnvironment() {},
      async createSession() {},
      async killSession() {},
      async sendText() {},
      async capturePane() { return ""; },
      async sessionExists() { return true; }
    },
    (token) => {
      const client = clients.get(token);
      if (!client) {
        throw new Error(`unknown token: ${token}`);
      }
      return client;
    }
  );

  await bot["registerBotToken"]("primary-token", 7);
  await bot["addBot"]("100", 1, "secondary-token");

  const registered = store.getTelegramBot("200");
  assert.ok(registered);
  assert.equal(registered.token, "secondary-token");
  assert.equal(registered.telegramOffset, 0);
  assert.match(messages[0].text, /Registered bot: @secondary_bot/);
});

test("sendActiveKey sends a raw tmux key to the active session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-key-"));
  const dataDir = path.join(root, ".data");
  await mkdir(path.join(dataDir, "logs"), { recursive: true });

  const stateFile = path.join(dataDir, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 0,
      telegramBots: {
        "1": {
          id: "1",
          token: "primary-token",
          telegramOffset: 0,
          username: "primary_bot",
          firstName: "Primary"
        }
      },
      chats: {
        "1::1": {
          activeSession: "demo",
          sessions: {
            demo: {
              name: "demo",
              tmuxSession: "tmux-demo",
              cwd: root,
              logFile: path.join(dataDir, "logs", "demo.log"),
              createdAt: "2026-04-08T00:00:00.000Z",
              transcriptOffset: 0
            }
          }
        }
      }
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  const sent = [];
  const pressed = [];
  const bot = new CodexTelegramBot(
    {
      telegramBotToken: "primary-token",
      codexCommand: "codex",
      dataDir,
      logsDir: path.join(dataDir, "logs"),
      stateFile,
      telegramPollTimeoutSeconds: 1,
      outputPollIntervalMs: 1,
      outputFlushIntervalMs: 1,
      outputChunkSize: 3200
    },
    store,
    {
      async verifyEnvironment() {},
      async createSession() {},
      async killSession() {},
      async sendText() {},
      async sendKey(tmuxSession, key) { pressed.push({ tmuxSession, key }); },
      async capturePane() { return ""; },
      async sessionExists() { return true; }
    },
    () => ({
      async sendMessage(chatId, text) { sent.push({ chatId, text }); },
      async setMyCommands() {},
      async getUpdates() { return []; },
      async getMe() { return { id: 1, is_bot: true, first_name: "Primary", username: "primary_bot" }; }
    })
  );

  await bot["ensureRuntimeBot"](store.getTelegramBot("1"));
  await bot["sendActiveKey"]("1", 1, "enter");

  assert.deepEqual(pressed, [{ tmuxSession: "tmux-demo", key: "Enter" }]);
  assert.match(sent[0].text, /sent key: Enter/);
});

test("resumeSession creates tmux session bound to an existing codex session transcript", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-resume-"));
  const dataDir = path.join(root, ".data");
  const sessionsDir = path.join(root, "codex-sessions", "2026", "04", "07");
  const workspace = path.join(root, "workspace");
  await mkdir(path.join(dataDir, "logs"), { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const transcriptFile = path.join(sessionsDir, "rollout-resume.jsonl");
  await writeFile(
    transcriptFile,
    `${JSON.stringify({
      timestamp: "2026-04-07T09:30:07.200Z",
      type: "session_meta",
      payload: {
        id: "resume-id-123",
        timestamp: "2026-04-07T09:28:35.980Z",
        cwd: workspace
      }
    })}\n`,
    "utf8"
  );

  const stateFile = path.join(dataDir, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 0,
      telegramBots: {
        "1": {
          id: "1",
          token: "primary-token",
          telegramOffset: 0,
          username: "primary_bot",
          firstName: "Primary"
        }
      },
      chats: {}
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  const messages = [];
  const createdSessions = [];
  const bot = new CodexTelegramBot(
    {
      telegramBotToken: "primary-token",
      codexCommand: "codex",
      dataDir,
      logsDir: path.join(dataDir, "logs"),
      stateFile,
      telegramPollTimeoutSeconds: 1,
      outputPollIntervalMs: 1,
      outputFlushIntervalMs: 1,
      outputChunkSize: 3200
    },
    store,
    {
      async verifyEnvironment() {},
      async createSession(options) { createdSessions.push(options); },
      async killSession() {},
      async sendText() {},
      async capturePane() { return ""; },
      async sessionExists() { return true; }
    },
    () => ({
      async sendMessage(chatId, text) { messages.push({ chatId, text }); },
      async setMyCommands() {},
      async getUpdates() { return []; },
      async getMe() { return { id: 1, is_bot: true, first_name: "Primary", username: "primary_bot" }; }
    })
  );

  bot["codexSessionsDir"] = path.join(root, "codex-sessions");
  await bot["ensureRuntimeBot"](store.getTelegramBot("1"));
  await bot["resumeSession"]("1", 1, `demo resume-id-123 ${workspace}`);

  assert.equal(createdSessions.length, 1);
  assert.match(createdSessions[0].codexCommand, /codex resume resume-id-123/);
  const session = store.getChat("1", 1).sessions.demo;
  assert.ok(session);
  assert.equal(session.codexSessionId, "resume-id-123");
  assert.equal(session.transcriptFile, transcriptFile);
  assert.match(messages[0].text, /Resumed session: demo/);
});

test("resumeSession resolves a named codex session before creating tmux session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-resume-named-"));
  const dataDir = path.join(root, ".data");
  const sessionsDir = path.join(root, "codex-sessions", "2026", "04", "07");
  const workspace = path.join(root, "workspace");
  await mkdir(path.join(dataDir, "logs"), { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const transcriptFile = path.join(sessionsDir, "rollout-resume.jsonl");
  await writeFile(
    transcriptFile,
    `${JSON.stringify({
      timestamp: "2026-04-07T09:30:07.200Z",
      type: "session_meta",
      payload: {
        id: "019cfe37-f29d-7c72-b691-1c517fe7190c",
        timestamp: "2026-04-07T09:28:35.980Z",
        cwd: workspace
      }
    })}\n`,
    "utf8"
  );

  await writeFile(
    path.join(root, "session_index.jsonl"),
    `${JSON.stringify({
      id: "019cfe37-f29d-7c72-b691-1c517fe7190c",
      thread_name: "wxpage",
      updated_at: "2026-04-07T15:34:54.286Z"
    })}\n`,
    "utf8"
  );

  const stateFile = path.join(dataDir, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 0,
      telegramBots: {
        "1": {
          id: "1",
          token: "primary-token",
          telegramOffset: 0,
          username: "primary_bot",
          firstName: "Primary"
        }
      },
      chats: {}
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  const messages = [];
  const createdSessions = [];
  const bot = new CodexTelegramBot(
    {
      telegramBotToken: "primary-token",
      codexCommand: "codex",
      dataDir,
      logsDir: path.join(dataDir, "logs"),
      stateFile,
      telegramPollTimeoutSeconds: 1,
      outputPollIntervalMs: 1,
      outputFlushIntervalMs: 1,
      outputChunkSize: 3200
    },
    store,
    {
      async verifyEnvironment() {},
      async createSession(options) { createdSessions.push(options); },
      async killSession() {},
      async sendText() {},
      async capturePane() { return ""; },
      async sessionExists() { return true; }
    },
    () => ({
      async sendMessage(chatId, text) { messages.push({ chatId, text }); },
      async setMyCommands() {},
      async getUpdates() { return []; },
      async getMe() { return { id: 1, is_bot: true, first_name: "Primary", username: "primary_bot" }; }
    })
  );

  bot["codexSessionsDir"] = path.join(root, "codex-sessions");
  await bot["ensureRuntimeBot"](store.getTelegramBot("1"));
  await bot["resumeSession"]("1", 1, `demo wxpage ${workspace}`);

  assert.equal(createdSessions.length, 1);
  assert.match(createdSessions[0].codexCommand, /codex resume 019cfe37-f29d-7c72-b691-1c517fe7190c/);
  const session = store.getChat("1", 1).sessions.demo;
  assert.ok(session);
  assert.equal(session.codexSessionId, "019cfe37-f29d-7c72-b691-1c517fe7190c");
  assert.equal(session.transcriptFile, transcriptFile);
  assert.match(messages[0].text, /resolved from wxpage/);
});

test("resumeSession refuses to attach an already managed codex session id", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-resume-dup-"));
  const dataDir = path.join(root, ".data");
  const sessionsDir = path.join(root, "codex-sessions", "2026", "04", "07");
  const workspace = path.join(root, "workspace");
  await mkdir(path.join(dataDir, "logs"), { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const transcriptFile = path.join(sessionsDir, "rollout-resume.jsonl");
  await writeFile(
    transcriptFile,
    `${JSON.stringify({
      timestamp: "2026-04-07T09:30:07.200Z",
      type: "session_meta",
      payload: {
        id: "resume-id-123",
        timestamp: "2026-04-07T09:28:35.980Z",
        cwd: workspace
      }
    })}\n`,
    "utf8"
  );

  const stateFile = path.join(dataDir, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 0,
      telegramBots: {
        "1": {
          id: "1",
          token: "primary-token",
          telegramOffset: 0,
          username: "primary_bot",
          firstName: "Primary"
        },
        "2": {
          id: "2",
          token: "secondary-token",
          telegramOffset: 0,
          username: "secondary_bot",
          firstName: "Secondary"
        }
      },
      chats: {
        "1::1": {
          activeSession: "existing",
          sessions: {
            existing: {
              name: "existing",
              tmuxSession: "tmux-existing",
              cwd: workspace,
              codexSessionId: "resume-id-123",
              logFile: path.join(dataDir, "logs", "existing.log"),
              createdAt: "2026-04-07T00:00:00.000Z",
              transcriptFile,
              transcriptOffset: 0,
              replyBotId: "1"
            }
          }
        }
      }
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  const messages = [];
  let createCalled = false;
  const bot = new CodexTelegramBot(
    {
      telegramBotToken: "primary-token",
      codexCommand: "codex",
      dataDir,
      logsDir: path.join(dataDir, "logs"),
      stateFile,
      telegramPollTimeoutSeconds: 1,
      outputPollIntervalMs: 1,
      outputFlushIntervalMs: 1,
      outputChunkSize: 3200
    },
    store,
    {
      async verifyEnvironment() {},
      async createSession() { createCalled = true; },
      async killSession() {},
      async sendText() {},
      async capturePane() { return ""; },
      async sessionExists() { return true; }
    },
    (token) => ({
      async sendMessage(chatId, text) { messages.push({ token, chatId, text }); },
      async setMyCommands() {},
      async getUpdates() { return []; },
      async getMe() { return { id: token === "primary-token" ? 1 : 2, is_bot: true, first_name: "x" }; }
    })
  );

  bot["codexSessionsDir"] = path.join(root, "codex-sessions");
  await bot["ensureRuntimeBot"](store.getTelegramBot("1"));
  await bot["ensureRuntimeBot"](store.getTelegramBot("2"));
  await bot["resumeSession"]("2", 1, `dup resume-id-123 ${workspace}`);

  assert.equal(createCalled, false);
  assert.match(messages[messages.length - 1].text, /already attached/);
});

test("resumeSession clears stale tmux session name before creating new one", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-resume-stale-"));
  const dataDir = path.join(root, ".data");
  const sessionsDir = path.join(root, "codex-sessions", "2026", "04", "07");
  const workspace = path.join(root, "workspace");
  await mkdir(path.join(dataDir, "logs"), { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const transcriptFile = path.join(sessionsDir, "rollout-resume.jsonl");
  await writeFile(
    transcriptFile,
    `${JSON.stringify({
      timestamp: "2026-04-07T09:30:07.200Z",
      type: "session_meta",
      payload: {
        id: "resume-id-stale",
        timestamp: "2026-04-07T09:28:35.980Z",
        cwd: workspace
      }
    })}\n`,
    "utf8"
  );

  const stateFile = path.join(dataDir, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 0,
      telegramBots: {
        "1": {
          id: "1",
          token: "primary-token",
          telegramOffset: 0,
          username: "primary_bot",
          firstName: "Primary"
        }
      },
      chats: {}
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  let killed = false;
  let created = false;
  const bot = new CodexTelegramBot(
    {
      telegramBotToken: "primary-token",
      codexCommand: "codex",
      dataDir,
      logsDir: path.join(dataDir, "logs"),
      stateFile,
      telegramPollTimeoutSeconds: 1,
      outputPollIntervalMs: 1,
      outputFlushIntervalMs: 1,
      outputChunkSize: 3200
    },
    store,
    {
      async verifyEnvironment() {},
      async createSession() { created = true; },
      async killSession() { killed = true; },
      async sendText() {},
      async capturePane() { return ""; },
      async sessionExists(tmuxSession) { return tmuxSession.includes("stale"); }
    },
    () => ({
      async sendMessage() {},
      async setMyCommands() {},
      async getUpdates() { return []; },
      async getMe() { return { id: 1, is_bot: true, first_name: "Primary", username: "primary_bot" }; }
    })
  );

  bot["codexSessionsDir"] = path.join(root, "codex-sessions");
  await bot["ensureRuntimeBot"](store.getTelegramBot("1"));
  await bot["resumeSession"]("1", 1, `stale resume-id-stale ${workspace}`);

  assert.equal(killed, true);
  assert.equal(created, true);
});

test("same Telegram chat id on different bots keeps isolated active sessions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-isolated-"));
  const dataDir = path.join(root, ".data");
  await mkdir(path.join(dataDir, "logs"), { recursive: true });

  const stateFile = path.join(dataDir, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 0,
      telegramBots: {
        "100": { id: "100", token: "bot-a", telegramOffset: 0 },
        "200": { id: "200", token: "bot-b", telegramOffset: 0 }
      },
      chats: {}
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  const bot = new CodexTelegramBot(
    {
      telegramBotToken: "bot-a",
      codexCommand: "codex",
      dataDir,
      logsDir: path.join(dataDir, "logs"),
      stateFile,
      telegramPollTimeoutSeconds: 1,
      outputPollIntervalMs: 1,
      outputFlushIntervalMs: 1,
      outputChunkSize: 3200
    },
    store,
    {
      async verifyEnvironment() {},
      async createSession() {},
      async killSession() {},
      async sendText() {},
      async capturePane() { return ""; },
      async sessionExists() { return true; }
    },
    () => ({
      async sendMessage() {},
      async setMyCommands() {},
      async getUpdates() { return []; },
      async getMe() { return { id: 1, is_bot: true, first_name: "x" }; }
    })
  );

  store.upsertSession("100", "1611454064", {
    name: "alpha",
    tmuxSession: "tmux-a",
    cwd: root,
    logFile: path.join(dataDir, "logs", "a.log"),
    createdAt: "2026-04-07T00:00:00.000Z",
    transcriptOffset: 0,
    replyBotId: "100"
  });
  store.setActiveSession("100", "1611454064", "alpha");

  store.upsertSession("200", "1611454064", {
    name: "beta",
    tmuxSession: "tmux-b",
    cwd: root,
    logFile: path.join(dataDir, "logs", "b.log"),
    createdAt: "2026-04-07T00:00:00.000Z",
    transcriptOffset: 0,
    replyBotId: "200"
  });
  store.setActiveSession("200", "1611454064", "beta");

  assert.equal(store.getChat("100", "1611454064").activeSession, "alpha");
  assert.equal(store.getChat("200", "1611454064").activeSession, "beta");
  assert.equal(store.getSession("100", "1611454064", "beta"), undefined);
  assert.equal(store.getSession("200", "1611454064", "alpha"), undefined);
  assert.equal(bot["pendingKey"]("100", "1611454064", "alpha"), "100::1611454064::alpha");
  assert.equal(bot["pendingKey"]("200", "1611454064", "beta"), "200::1611454064::beta");
});

test("duplicate managed codex session ids are deduplicated on load", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-dedupe-"));
  const stateFile = path.join(root, "state.json");

  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 0,
      telegramBots: {
        "100": { id: "100", token: "bot-a", telegramOffset: 0 },
        "200": { id: "200", token: "bot-b", telegramOffset: 0 }
      },
      chats: {
        "100::1611454064": {
          activeSession: "older",
          sessions: {
            older: {
              name: "older",
              tmuxSession: "tmux-a",
              cwd: root,
              codexSessionId: "same-codex-id",
              logFile: path.join(root, "a.log"),
              createdAt: "2026-04-07T00:00:00.000Z",
              transcriptOffset: 0,
              replyBotId: "100"
            }
          }
        },
        "200::1611454064": {
          activeSession: "newer",
          sessions: {
            newer: {
              name: "newer",
              tmuxSession: "tmux-b",
              cwd: root,
              codexSessionId: "same-codex-id",
              logFile: path.join(root, "b.log"),
              createdAt: "2026-04-07T01:00:00.000Z",
              transcriptOffset: 0,
              replyBotId: "200"
            }
          }
        }
      }
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  assert.ok(store.getSession("100", "1611454064", "older"));
  assert.equal(store.getSession("200", "1611454064", "newer"), undefined);
  assert.equal(store.getChat("100", "1611454064").activeSession, "older");
  assert.equal(store.getChat("200", "1611454064").activeSession, undefined);
});

test("duplicate managed transcript files are deduplicated on load even without codexSessionId", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-dedupe-transcript-"));
  const stateFile = path.join(root, "state.json");
  const transcriptFile = path.join(root, "shared.jsonl");

  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 0,
      telegramBots: {
        "100": { id: "100", token: "bot-a", telegramOffset: 0 },
        "200": { id: "200", token: "bot-b", telegramOffset: 0 }
      },
      chats: {
        "100::1611454064": {
          activeSession: "older",
          sessions: {
            older: {
              name: "older",
              tmuxSession: "tmux-a",
              cwd: root,
              transcriptFile,
              logFile: path.join(root, "a.log"),
              createdAt: "2026-04-07T00:00:00.000Z",
              transcriptOffset: 0,
              replyBotId: "100"
            }
          }
        },
        "200::1611454064": {
          activeSession: "newer",
          sessions: {
            newer: {
              name: "newer",
              tmuxSession: "tmux-b",
              cwd: root,
              transcriptFile,
              logFile: path.join(root, "b.log"),
              createdAt: "2026-04-07T01:00:00.000Z",
              transcriptOffset: 0,
              replyBotId: "200"
            }
          }
        }
      }
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  assert.ok(store.getSession("100", "1611454064", "older"));
  assert.equal(store.getSession("200", "1611454064", "newer"), undefined);
});

test("legacy unscoped chat state is migrated into bot-scoped chat keys", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2t-migrate-"));
  const stateFile = path.join(root, "state.json");

  await writeFile(
    stateFile,
    JSON.stringify({
      telegramOffset: 0,
      telegramBots: {
        "100": { id: "100", token: "bot-a", telegramOffset: 0 }
      },
      chats: {
        "1611454064": {
          activeSession: "test",
          sessions: {
            test: {
              name: "test",
              tmuxSession: "tmux-a",
              cwd: root,
              logFile: path.join(root, "a.log"),
              createdAt: "2026-04-07T00:00:00.000Z",
              transcriptOffset: 0,
              replyBotId: "100"
            }
          }
        }
      }
    }),
    "utf8"
  );

  const store = new StateStore(stateFile);
  await store.load();

  assert.equal(store.getChat("100", "1611454064").activeSession, "test");
  assert.ok(store.getSession("100", "1611454064", "test"));
});
