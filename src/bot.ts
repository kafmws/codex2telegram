import { open, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { AppConfig } from "./config.js";
import {
  findSessionJsonlForPrompt,
  findSessionJsonlByMeta,
  findSessionJsonlBySessionId,
  listSessionJsonlFiles,
  resolveCodexSessionReference,
  snapshotSessionJsonlFiles,
  transcriptMatchesSession,
  waitForNewSessionJsonl,
  waitForPromptOffsetInFile
} from "./codex-sessions.js";
import { StateStore, type SessionState, type TelegramBotState } from "./state.js";
import { TelegramClient, type TelegramBotProfile, type TelegramMessage, type TelegramUpdate } from "./telegram.js";
import { TmuxManager } from "./tmux.js";

interface PendingOutput {
  outputs: ParsedOutput[];
  lastUpdatedAt: number;
}

interface CodexJsonlEvent {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    message?: string;
    phase?: string;
    role?: string;
    content?: Array<{
      type?: string;
      text?: string;
    }>;
  };
}

interface ParsedOutput {
  fingerprint: string;
  text: string;
}

interface DetectedInteraction {
  fingerprint: string;
  summary: string;
  excerpt: string;
}

interface TelegramClientLike {
  getUpdates(offset: number, timeoutSeconds: number): Promise<TelegramUpdate[]>;
  sendMessage(chatId: number, text: string, replyToMessageId?: number): Promise<void>;
  setMyCommands(): Promise<void>;
  getMe(): Promise<TelegramBotProfile>;
}

interface NewSessionRequest {
  name?: string;
  cwd?: string;
}

interface ResumeSessionRequest {
  name?: string;
  codexSessionId?: string;
  cwd?: string;
}

interface ScreenRequest {
  lines: number;
}

function sanitizeSessionName(input: string): string {
  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);

  return normalized || `session-${Date.now()}`;
}

function parseNewSessionArgument(argument: string): NewSessionRequest {
  const trimmed = argument.trim();
  if (!trimmed) {
    return {};
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length === 1) {
    const [single] = parts;
    if (!single) {
      return {};
    }

    if (single.startsWith("/") || single.startsWith("./") || single.startsWith("../") || single === ".") {
      return { cwd: single };
    }

    return { name: single };
  }

  const [name, ...cwdParts] = parts;
  const cwd = cwdParts.join(" ").trim();
  const request: NewSessionRequest = {};
  if (name) {
    request.name = name;
  }
  if (cwd) {
    request.cwd = cwd;
  }
  return request;
}

function parseResumeSessionArgument(argument: string): ResumeSessionRequest {
  const trimmed = argument.trim();
  if (!trimmed) {
    return {};
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length < 2) {
    return {};
  }

  const [name, codexSessionId, ...cwdParts] = parts;
  const cwd = cwdParts.join(" ").trim();
  const request: ResumeSessionRequest = {};
  if (name) {
    request.name = name;
  }
  if (codexSessionId) {
    request.codexSessionId = codexSessionId;
  }
  if (cwd) {
    request.cwd = cwd;
  }
  return request;
}

function parseScreenArgument(argument: string): ScreenRequest {
  const trimmed = argument.trim();
  if (!trimmed) {
    return { lines: 60 };
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { lines: 60 };
  }

  return { lines: Math.max(10, Math.min(parsed, 160)) };
}

export function normalizeTmuxKey(argument: string): string | undefined {
  const trimmed = argument.trim();
  if (!trimmed) {
    return undefined;
  }

  const lower = trimmed.toLowerCase();
  const aliases: Record<string, string> = {
    enter: "Enter",
    return: "Enter",
    esc: "Escape",
    escape: "Escape",
    tab: "Tab",
    space: "Space",
    up: "Up",
    down: "Down",
    left: "Left",
    right: "Right",
    backspace: "BSpace",
    ctrlc: "C-c",
    "ctrl-c": "C-c",
    "^c": "C-c",
    ctrld: "C-d",
    "ctrl-d": "C-d",
    "^d": "C-d",
    ctrll: "C-l",
    "ctrl-l": "C-l",
    "^l": "C-l"
  };

  if (aliases[lower]) {
    return aliases[lower];
  }

  if (trimmed.length === 1) {
    return trimmed;
  }

  if (/^[CMS]-.$/.test(trimmed)) {
    return trimmed;
  }

  return undefined;
}

function escapeTelegramText(text: string): string {
  return text.replace(/\u0000/g, "").trim();
}

function splitMessage(text: string, maxChunkSize: number): string[] {
  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxChunkSize) {
    let splitAt = remaining.lastIndexOf("\n", maxChunkSize);
    if (splitAt <= 0) {
      splitAt = maxChunkSize;
    }

    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks.filter(Boolean);
}

function lastPaneLines(pane: string, lines: number): string {
  return pane
    .replace(/\r/g, "")
    .split("\n")
    .slice(-lines)
    .join("\n")
    .trim();
}

function buildInteractionExcerpt(lines: string[], startIndex: number): string {
  const excerpt: string[] = [];

  for (let index = startIndex; index < lines.length && excerpt.length < 12; index += 1) {
    const current = lines[index]?.trimEnd() ?? "";
    if (!current && excerpt.length === 0) {
      continue;
    }

    excerpt.push(current);

    if (/Press enter to confirm|enter to submit \| esc to cancel/i.test(current)) {
      break;
    }
  }

  return excerpt.join("\n").trim();
}

export function detectInteractivePrompt(pane: string): DetectedInteraction | undefined {
  const lines = pane.replace(/\r/g, "").split("\n");
  const patterns: Array<{
    start: RegExp;
    summary: string;
    guidance: string;
  }> = [
    {
      start: /Would you like to run the following command\?/i,
      summary: "Codex is waiting for command confirmation.",
      guidance: "Send `1`-`4` as plain text to choose an option, or use `/key enter` / `/key esc`."
    },
    {
      start: /Allow the .* to run tool/i,
      summary: "Codex is waiting for MCP tool approval.",
      guidance: "Send `1`-`4` as plain text to choose an option, or use `/key enter` / `/key esc`."
    }
  ];

  for (const pattern of patterns) {
    const startIndex = lines.findIndex((line) => pattern.start.test(line));
    if (startIndex < 0) {
      continue;
    }

    const excerpt = buildInteractionExcerpt(lines, startIndex);
    if (!excerpt) {
      continue;
    }

    return {
      fingerprint: `interaction:${pattern.summary}:${excerpt.replace(/\s+/g, " ").trim()}`,
      summary: pattern.summary,
      excerpt: `${excerpt}\n\n${pattern.guidance}\nUse \`/screen\` to inspect the current pane.`
    };
  }

  return undefined;
}

function formatSessionSummary(name: string, session: SessionState, isActive: boolean): string {
  const marker = isActive ? "*" : "-";
  const transcript = session.transcriptFile ? "bound" : "pending";
  return `${marker} ${name}  (${session.tmuxSession}, ${transcript}, ${session.cwd})`;
}

function extractTextContent(content: Array<{ type?: string; text?: string }> | undefined): string {
  if (!content) {
    return "";
  }

  return content
    .filter((item) => item.type === "output_text" && typeof item.text === "string")
    .map((item) => item.text ?? "")
    .join("")
    .trim();
}

export function extractFinalOutputs(lines: string[]): ParsedOutput[] {
  const responseItems: ParsedOutput[] = [];

  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }

    try {
      const event = JSON.parse(line) as CodexJsonlEvent;
      if (
        event.type === "response_item" &&
        event.payload?.type === "message" &&
        event.payload.role === "assistant" &&
        event.payload.phase === "final_answer"
      ) {
        const text = extractTextContent(event.payload.content);
        if (text) {
          responseItems.push({
            fingerprint: `response_item:${event.timestamp ?? ""}:${text}`,
            text
          });
        }
      }
    } catch {
      continue;
    }
  }

  return responseItems;
}

export async function resolveSessionCwd(requestedPath: string | undefined, baseDir = process.cwd()): Promise<string> {
  const candidate = requestedPath?.trim() ? path.resolve(baseDir, requestedPath.trim()) : baseDir;

  let fileStat;
  try {
    fileStat = await stat(candidate);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      throw new Error(`Path does not exist: ${candidate}`);
    }
    throw new Error(`Cannot access path: ${candidate}`);
  }

  if (!fileStat.isDirectory()) {
    throw new Error(`Path is not a directory: ${candidate}`);
  }

  return realpath(candidate);
}

function buildResumeCodexCommand(baseCommand: string, sessionId: string): string {
  return `${baseCommand} resume ${sessionId}`;
}

export class CodexTelegramBot {
  private readonly pendingOutputs = new Map<string, PendingOutput>();
  private readonly codexSessionsDir = path.join(os.homedir(), ".codex", "sessions");
  private readonly telegramClients = new Map<string, TelegramClientLike>();
  private readonly pollingBotIds = new Set<string>();
  private outputPollTimer?: NodeJS.Timeout;
  private flushTimer?: NodeJS.Timeout;
  private stopping = false;
  private running = false;
  private stopResolver?: () => void;

  public constructor(
    private readonly config: AppConfig,
    private readonly stateStore: StateStore,
    private readonly tmux: TmuxManager,
    private readonly telegramClientFactory: (token: string) => TelegramClientLike = (token) => new TelegramClient(token)
  ) {}

  public async start(): Promise<void> {
    await this.tmux.verifyEnvironment(this.config.codexCommand);
    this.running = true;
    await this.ensureBootstrapBot();

    this.outputPollTimer = setInterval(() => {
      void this.safePollActiveSessionOutputs();
    }, this.config.outputPollIntervalMs);

    this.flushTimer = setInterval(() => {
      void this.safeFlushPendingOutputs();
    }, this.config.outputFlushIntervalMs);

    await new Promise<void>((resolve) => {
      this.stopResolver = resolve;
    });
  }

  public async stop(): Promise<void> {
    this.stopping = true;

    if (this.outputPollTimer) {
      clearInterval(this.outputPollTimer);
    }

    if (this.flushTimer) {
      clearInterval(this.flushTimer);
    }

    await this.flushPendingOutputs(true);
    await this.stateStore.save();
    this.stopResolver?.();
  }

  private async ensureBootstrapBot(): Promise<void> {
    const legacyOffset = this.stateStore.getState().telegramOffset;
    await this.registerBotToken(this.config.telegramBotToken, legacyOffset);

    for (const bot of this.stateStore.listTelegramBots()) {
      await this.ensureRuntimeBot(bot);
    }
  }

  private async registerBotToken(token: string, initialOffset = 0): Promise<TelegramBotState> {
    const existingByToken = this.stateStore.findTelegramBotByToken(token);
    if (existingByToken) {
      await this.ensureRuntimeBot(existingByToken);
      return existingByToken;
    }

    const client = this.telegramClientFactory(token);
    const profile = await client.getMe();
    const botId = String(profile.id);

    const existing = this.stateStore.getTelegramBot(botId);
    const bot: TelegramBotState = {
      id: botId,
      token,
      telegramOffset: existing?.telegramOffset ?? initialOffset
    };

    if (profile.username) {
      bot.username = profile.username;
    }

    if (profile.first_name) {
      bot.firstName = profile.first_name;
    }

    this.stateStore.upsertTelegramBot(bot);
    await this.stateStore.save();
    await this.ensureRuntimeBot(bot);
    return bot;
  }

  private async ensureRuntimeBot(bot: TelegramBotState): Promise<void> {
    let client = this.telegramClients.get(bot.id);
    if (!client) {
      client = this.telegramClientFactory(bot.token);
      this.telegramClients.set(bot.id, client);
      await client.setMyCommands();
    }

    if (this.running && !this.pollingBotIds.has(bot.id) && !this.stopping) {
      this.pollingBotIds.add(bot.id);
      void this.pollTelegramLoop(bot.id);
    }
  }

  private async pollTelegramLoop(botId: string): Promise<void> {
    while (!this.stopping) {
      try {
        const client = this.telegramClients.get(botId);
        const botState = this.stateStore.getTelegramBot(botId);
        if (!client || !botState) {
          return;
        }

        const updates = await client.getUpdates(botState.telegramOffset, this.config.telegramPollTimeoutSeconds);
        for (const update of updates) {
          await this.handleUpdate(botId, update);
          this.stateStore.setTelegramBotOffset(botId, update.update_id + 1);
          await this.stateStore.save();
        }
      } catch (error) {
        console.error(`[telegram:${botId}] polling failed:`, error);
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
    }
  }

  private getReplyBotId(session: SessionState | undefined): string | undefined {
    if (session?.replyBotId && this.telegramClients.has(session.replyBotId)) {
      return session.replyBotId;
    }

    const firstRegistered = this.stateStore.listTelegramBots()[0];
    return firstRegistered?.id;
  }

  private async sendMessageViaBot(botId: string | undefined, chatId: number, text: string, replyToMessageId?: number): Promise<void> {
    const targetBotId = botId || this.getReplyBotId(undefined);
    if (!targetBotId) {
      throw new Error("No Telegram bot registered");
    }

    const client = this.telegramClients.get(targetBotId);
    if (!client) {
      throw new Error(`Telegram bot runtime unavailable: ${targetBotId}`);
    }

    await client.sendMessage(chatId, text, replyToMessageId);
  }

  private async safePollActiveSessionOutputs(): Promise<void> {
    try {
      await this.pollActiveSessionOutputs();
    } catch (error) {
      console.error("[outputs] poll failed:", error);
    }
  }

  private async safeFlushPendingOutputs(): Promise<void> {
    try {
      await this.flushPendingOutputs();
    } catch (error) {
      console.error("[outputs] flush failed:", error);
    }
  }

  private async handleUpdate(botId: string, update: TelegramUpdate): Promise<void> {
    const message = update.message;
    if (!message?.text) {
      return;
    }

    const text = message.text.trim();
    if (!text) {
      return;
    }

    if (text.startsWith("/")) {
      try {
        await this.handleCommand(botId, message, text);
      } catch (error) {
        console.error(`[command:${botId}] failed:`, error);
        await this.sendMessageViaBot(botId, message.chat.id, `Command failed: ${(error as Error).message}`);
      }
      return;
    }

    try {
      await this.forwardPrompt(botId, message, text);
    } catch (error) {
      console.error(`[prompt:${botId}] failed:`, error);
      await this.sendMessageViaBot(botId, message.chat.id, `Message forwarding failed: ${(error as Error).message}`);
    }
  }

  private async handleCommand(botId: string, message: TelegramMessage, text: string): Promise<void> {
    const [command, ...rest] = text.split(/\s+/);
    const argument = rest.join(" ").trim();

    switch (command) {
      case "/start":
      case "/help":
        await this.sendHelp(botId, message.chat.id);
        return;
      case "/new":
        await this.createSession(botId, message.chat.id, argument);
        return;
      case "/resume":
        await this.resumeSession(botId, message.chat.id, argument);
        return;
      case "/addbot":
        await this.addBot(botId, message.chat.id, argument);
        return;
      case "/bots":
        await this.listBots(botId, message.chat.id);
        return;
      case "/screen":
        await this.showActiveScreen(botId, message.chat.id, argument);
        return;
      case "/key":
        await this.sendActiveKey(botId, message.chat.id, argument);
        return;
      case "/list":
        await this.listSessions(botId, message.chat.id);
        return;
      case "/use":
        await this.switchSession(botId, message.chat.id, argument);
        return;
      case "/end":
        await this.endSession(botId, message.chat.id, argument);
        return;
      case "/active":
        await this.showActiveSession(botId, message.chat.id);
        return;
      default:
        await this.sendMessageViaBot(botId, message.chat.id, `Unknown command: ${command}\nUse /help to see available commands.`);
    }
  }

  private async sendHelp(botId: string, chatId: number): Promise<void> {
    await this.sendMessageViaBot(
      botId,
      chatId,
      [
        "Commands:",
        "/new [name] [path] - create and switch to a new Codex session",
        "/resume <name> <codex_session_id_or_thread_name> [path] - create tmux session from codex resume",
        "/addbot <token> - register another Telegram bot token",
        "/bots - list registered Telegram bots",
        "/screen [lines] - show the current tmux pane for the active session",
        "/key <enter|esc|tab|up|down|left|right|ctrl-c|char> - send one raw key to the active session",
        "/list - list chat sessions",
        "/use <name> - switch active session",
        "/end [name] - end one session, default is active",
        "/active - show active session",
        "",
        "Any non-command text is sent to the active Codex session."
      ].join("\n")
    );
  }

  private async addBot(botId: string, chatId: number, token: string): Promise<void> {
    const trimmed = token.trim();
    if (!trimmed) {
      await this.sendMessageViaBot(botId, chatId, "Usage: /addbot <telegram-bot-token>");
      return;
    }

    try {
      const registered = await this.registerBotToken(trimmed);
      const label = registered.username ? `@${registered.username}` : registered.firstName || registered.id;
      await this.sendMessageViaBot(botId, chatId, `Registered bot: ${label}\nBot ID: ${registered.id}`);
    } catch (error) {
      await this.sendMessageViaBot(botId, chatId, `Failed to add bot token: ${(error as Error).message}`);
    }
  }

  private async listBots(botId: string, chatId: number): Promise<void> {
    const bots = this.stateStore.listTelegramBots();
    if (bots.length === 0) {
      await this.sendMessageViaBot(botId, chatId, "No Telegram bots registered.");
      return;
    }

    const lines = bots.map((item) => `- ${item.username ? `@${item.username}` : item.firstName || item.id} (${item.id})`);
    await this.sendMessageViaBot(botId, chatId, ["Registered bots:", ...lines].join("\n"));
  }

  private getActiveSessionOrReply(botId: string, chatId: number): SessionState | undefined {
    const chat = this.stateStore.getChat(botId, chatId);
    const sessionName = chat.activeSession;
    if (!sessionName) {
      return undefined;
    }

    return chat.sessions[sessionName];
  }

  private async resumeSession(botId: string, chatId: number, argument: string): Promise<void> {
    const request = parseResumeSessionArgument(argument);
    if (!request.name || !request.codexSessionId) {
      await this.sendMessageViaBot(botId, chatId, "Usage: /resume <name> <codex_session_id> [path]");
      return;
    }

    const chat = this.stateStore.getChat(botId, chatId);
    const sessionName = sanitizeSessionName(request.name);
    if (chat.sessions[sessionName]) {
      await this.sendMessageViaBot(botId, chatId, `Session already exists: ${sessionName}`);
      return;
    }

    let cwd: string;
    try {
      cwd = await resolveSessionCwd(request.cwd);
    } catch (error) {
      await this.sendMessageViaBot(botId, chatId, `Invalid path for resume session: ${(error as Error).message}`);
      return;
    }

    const resolvedSession = await resolveCodexSessionReference(this.codexSessionsDir, request.codexSessionId);
    if (!resolvedSession?.transcriptFile) {
      await this.sendMessageViaBot(botId, chatId, `Codex session not found: ${request.codexSessionId}`);
      return;
    }

    const transcriptFile = resolvedSession.transcriptFile;
    const existingManaged = this.stateStore.findManagedSessionByCodexSessionId(resolvedSession.id);
    const existingByTranscript = this.stateStore.findManagedSessionByTranscriptFile(transcriptFile);
    const conflict = existingManaged || existingByTranscript;
    if (conflict) {
      await this.sendMessageViaBot(
        botId,
        chatId,
        `Codex session is already attached: ${conflict.session.name}\nBot: ${conflict.botId}\nChat: ${conflict.chatId}`
      );
      return;
    }

    const tmuxSession = `c2t_${String(chatId).replace(/[^0-9-]/g, "_")}_${sessionName}`;
    const logFile = path.join(this.config.logsDir, `${tmuxSession}.log`);
    const createdAt = new Date().toISOString();
    const transcriptStat = await stat(transcriptFile);

    if (await this.tmux.sessionExists(tmuxSession)) {
      await this.tmux.killSession(tmuxSession);
    }

    await this.tmux.createSession({
      tmuxSession,
      codexCommand: buildResumeCodexCommand(this.config.codexCommand, resolvedSession.id),
      cwd,
      logFile
    });

    const session: SessionState = {
      name: sessionName,
      tmuxSession,
      cwd,
      codexSessionId: resolvedSession.id,
      logFile,
      createdAt,
      transcriptFile,
      transcriptOffset: transcriptStat.size,
      replyBotId: botId
    };

    this.stateStore.upsertSession(botId, chatId, session);
    this.stateStore.setActiveSession(botId, chatId, sessionName);
    await this.stateStore.save();

    await this.sendMessageViaBot(
      botId,
      chatId,
      `Resumed session: ${sessionName}\nCodex session: ${resolvedSession.id}${resolvedSession.matchedBy === "thread_name" ? ` (resolved from ${request.codexSessionId})` : ""}\nPath: ${cwd}\nActive session switched to ${sessionName}`
    );
  }

  private async createSession(botId: string, chatId: number, requestedName: string): Promise<void> {
    const chat = this.stateStore.getChat(botId, chatId);
    const request = parseNewSessionArgument(requestedName);
    const sessionName = sanitizeSessionName(request.name || `session-${Object.keys(chat.sessions).length + 1}`);

    if (chat.sessions[sessionName]) {
      await this.sendMessageViaBot(botId, chatId, `Session already exists: ${sessionName}`);
      return;
    }

    let cwd: string;
    try {
      cwd = await resolveSessionCwd(request.cwd);
    } catch (error) {
      await this.sendMessageViaBot(botId, chatId, `Invalid path for new session: ${(error as Error).message}`);
      return;
    }

    const existingFiles = new Set(await listSessionJsonlFiles(this.codexSessionsDir));
    const tmuxSession = `c2t_${String(chatId).replace(/[^0-9-]/g, "_")}_${sessionName}`;
    const logFile = path.join(this.config.logsDir, `${tmuxSession}.log`);
    const createdAt = new Date().toISOString();

    if (await this.tmux.sessionExists(tmuxSession)) {
      await this.tmux.killSession(tmuxSession);
    }

    await this.tmux.createSession({
      tmuxSession,
      codexCommand: this.config.codexCommand,
      cwd,
      logFile
    });

    const transcriptFile = await waitForNewSessionJsonl(
      this.codexSessionsDir,
      existingFiles,
      cwd,
      createdAt,
      15_000
    );
    const session: SessionState = {
      name: sessionName,
      tmuxSession,
      cwd,
      logFile,
      createdAt,
      transcriptOffset: 0,
      replyBotId: botId
    };

    if (transcriptFile !== undefined) {
      session.transcriptFile = transcriptFile;
    }

    this.stateStore.upsertSession(botId, chatId, session);
    this.stateStore.setActiveSession(botId, chatId, sessionName);
    await this.stateStore.save();

    const suffix = transcriptFile ? "" : "\nWarning: transcript file not found yet, output forwarding may be delayed.";
    await this.sendMessageViaBot(
      botId,
      chatId,
      `Created session: ${sessionName}\nPath: ${cwd}\nActive session switched to ${sessionName}${suffix}`
    );
  }

  private async listSessions(botId: string, chatId: number): Promise<void> {
    const chat = this.stateStore.getChat(botId, chatId);
    const names = Object.keys(chat.sessions).sort();

    if (names.length === 0) {
      await this.sendMessageViaBot(botId, chatId, "No sessions yet. Use /new to create one.");
      return;
    }

    const lines = names.map((name) => formatSessionSummary(name, chat.sessions[name]!, chat.activeSession === name));
    await this.sendMessageViaBot(botId, chatId, ["Sessions:", ...lines].join("\n"));
  }

  private async switchSession(botId: string, chatId: number, requestedName: string): Promise<void> {
    const sessionName = sanitizeSessionName(requestedName);
    const session = this.stateStore.getSession(botId, chatId, sessionName);

    if (!session) {
      await this.sendMessageViaBot(botId, chatId, `Session not found: ${sessionName}`);
      return;
    }

    this.stateStore.setActiveSession(botId, chatId, sessionName);
    session.replyBotId = botId;
    await this.stateStore.save();
    await this.sendMessageViaBot(botId, chatId, `Active session switched to ${sessionName}`);
  }

  private async endSession(botId: string, chatId: number, requestedName: string): Promise<void> {
    const chat = this.stateStore.getChat(botId, chatId);
    const target = requestedName ? sanitizeSessionName(requestedName) : chat.activeSession;

    if (!target) {
      await this.sendMessageViaBot(botId, chatId, "No active session to end.");
      return;
    }

    const session = chat.sessions[target];
    if (!session) {
      await this.sendMessageViaBot(botId, chatId, `Session not found: ${target}`);
      return;
    }

    if (await this.tmux.sessionExists(session.tmuxSession)) {
      await this.tmux.killSession(session.tmuxSession);
    }

    this.pendingOutputs.delete(this.pendingKey(botId, chatId, target));
    this.stateStore.deleteSession(botId, chatId, target);
    await this.stateStore.save();

    await this.sendMessageViaBot(botId, chatId, `Ended session: ${target}`);
  }

  private async showActiveSession(botId: string, chatId: number): Promise<void> {
    const chat = this.stateStore.getChat(botId, chatId);
    if (!chat.activeSession) {
      await this.sendMessageViaBot(botId, chatId, "No active session. Use /new to create one.");
      return;
    }

    const session = chat.sessions[chat.activeSession];
    const transcript = session?.transcriptFile ? "bound" : "pending";
    const interaction = session ? await this.readSessionInteraction(session) : [];
    const suffix = interaction[0] ? `\nInteractive: ${interaction[0].text.split("\n", 1)[0]}` : "";
    await this.sendMessageViaBot(botId, chatId, `Active session: ${chat.activeSession} (${transcript})\nPath: ${session?.cwd ?? "-"}${suffix}`);
  }

  private async showActiveScreen(botId: string, chatId: number, argument: string): Promise<void> {
    const chat = this.stateStore.getChat(botId, chatId);
    if (!chat.activeSession) {
      await this.sendMessageViaBot(botId, chatId, "No active session. Use /new to create one.");
      return;
    }

    const session = chat.sessions[chat.activeSession];
    if (!session) {
      await this.sendMessageViaBot(botId, chatId, `Active session is missing from state: ${chat.activeSession}`);
      return;
    }

    if (!(await this.tmux.sessionExists(session.tmuxSession))) {
      await this.sendMessageViaBot(botId, chatId, `tmux session is gone: ${session.name}`);
      return;
    }

    const request = parseScreenArgument(argument);
    const pane = await this.tmux.capturePane(session.tmuxSession, request.lines);
    const content = lastPaneLines(pane, request.lines);
    if (!content) {
      await this.sendMessageViaBot(botId, chatId, `[${session.name}] pane is empty.`);
      return;
    }

    const chunks = splitMessage(`[${session.name}] screen\n${content}`, this.config.outputChunkSize);
    for (const chunk of chunks) {
      await this.sendMessageViaBot(botId, chatId, chunk);
    }
  }

  private async sendActiveKey(botId: string, chatId: number, argument: string): Promise<void> {
    const chat = this.stateStore.getChat(botId, chatId);
    if (!chat.activeSession) {
      await this.sendMessageViaBot(botId, chatId, "No active session. Use /new to create one.");
      return;
    }

    const session = chat.sessions[chat.activeSession];
    if (!session) {
      await this.sendMessageViaBot(botId, chatId, `Active session is missing from state: ${chat.activeSession}`);
      return;
    }

    if (!(await this.tmux.sessionExists(session.tmuxSession))) {
      await this.sendMessageViaBot(botId, chatId, `tmux session is gone: ${session.name}`);
      return;
    }

    const key = normalizeTmuxKey(argument);
    if (!key) {
      await this.sendMessageViaBot(botId, chatId, "Usage: /key <enter|esc|tab|up|down|left|right|ctrl-c|char>");
      return;
    }

    await this.tmux.sendKey(session.tmuxSession, key);
    await this.sendMessageViaBot(botId, chatId, `[${session.name}] sent key: ${key}`);
  }

  private async forwardPrompt(botId: string, message: TelegramMessage, text: string): Promise<void> {
    const chat = this.stateStore.getChat(botId, message.chat.id);
    const sessionName = chat.activeSession;
    if (!sessionName) {
      await this.sendMessageViaBot(botId, message.chat.id, "No active session. Use /new [name] first.");
      return;
    }

    const session = chat.sessions[sessionName];
    if (!session) {
      await this.sendMessageViaBot(botId, message.chat.id, `Active session is missing from state: ${sessionName}`);
      return;
    }

    if (!(await this.tmux.sessionExists(session.tmuxSession))) {
      await this.sendMessageViaBot(
        botId,
        message.chat.id,
        `tmux session is gone: ${sessionName}\nUse /end ${sessionName} to clean state or /new to recreate.`
      );
      return;
    }

    session.replyBotId = botId;

    if (
      session.transcriptFile &&
      !(await transcriptMatchesSession(session.transcriptFile, session.cwd, session.createdAt, session.codexSessionId))
    ) {
      delete session.transcriptFile;
      session.transcriptOffset = 0;
    }

    const snapshotBeforeSend = await snapshotSessionJsonlFiles(this.codexSessionsDir);
    await this.tmux.sendText(session.tmuxSession, text);

    if (session.transcriptFile) {
      const promptOffset = await waitForPromptOffsetInFile(session.transcriptFile, text, 5_000);
      if (promptOffset !== undefined) {
        session.transcriptOffset = promptOffset;
        await this.stateStore.save();
        return;
      }
    }

    {
      const promptMatch = await findSessionJsonlForPrompt(
        this.codexSessionsDir,
        snapshotBeforeSend,
        session.cwd,
        session.createdAt,
        text,
        15_000
      );

      if (promptMatch) {
        session.transcriptFile = promptMatch.path;
        session.transcriptOffset = promptMatch.offset;
        await this.stateStore.save();
      }
    }
  }

  private async pollActiveSessionOutputs(): Promise<void> {
    let changed = false;
    const state = this.stateStore.getState();

    for (const [chatId, chat] of Object.entries(state.chats)) {
      const sessionName = chat.activeSession;
      if (!sessionName) {
        continue;
      }

      const session = chat.sessions[sessionName];
      if (!session) {
        continue;
      }

      const interactionFingerprintBefore = session.lastInteractionFingerprint;
      const interactionForwardedBefore = session.lastInteractionForwardedFingerprint;
      const transcriptOutputs = await this.readSessionDelta(session);
      const interactionOutputs = await this.readSessionInteraction(session);
      const nextOutputs = [...transcriptOutputs, ...interactionOutputs];
      if (
        session.lastInteractionFingerprint !== interactionFingerprintBefore ||
        session.lastInteractionForwardedFingerprint !== interactionForwardedBefore
      ) {
        changed = true;
      }
      if (nextOutputs.length === 0) {
        continue;
      }

      const chatRef = this.stateStore.splitChatKey(chatId);
      if (!chatRef) {
        continue;
      }

      const key = this.pendingKey(chatRef.botId, chatRef.chatId, sessionName);
      const current = this.pendingOutputs.get(key) || { outputs: [], lastUpdatedAt: Date.now() };
      for (const output of nextOutputs) {
        if (current.outputs.some((item) => item.fingerprint === output.fingerprint)) {
          continue;
        }
        current.outputs.push(output);
      }
      current.lastUpdatedAt = Date.now();
      this.pendingOutputs.set(key, current);
      changed = true;
    }

    if (changed) {
      await this.stateStore.save();
    }
  }

  private async readSessionInteraction(session: SessionState): Promise<ParsedOutput[]> {
    try {
      const pane = await this.tmux.capturePane(session.tmuxSession, 120);
      const detected = detectInteractivePrompt(pane);
      if (!detected) {
        if (session.lastInteractionFingerprint) {
          delete session.lastInteractionFingerprint;
        }
        if (session.lastInteractionForwardedFingerprint) {
          delete session.lastInteractionForwardedFingerprint;
        }
        return [];
      }

      if (session.lastInteractionFingerprint === detected.fingerprint) {
        return [];
      }

      session.lastInteractionFingerprint = detected.fingerprint;
      return [{
        fingerprint: detected.fingerprint,
        text: `${detected.summary}\n${detected.excerpt}`
      }];
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        return [];
      }
      throw error;
    }
  }

  private async readSessionDelta(session: SessionState): Promise<ParsedOutput[]> {
    if (!session.transcriptFile) {
      const rebound = session.codexSessionId
        ? await findSessionJsonlBySessionId(this.codexSessionsDir, session.codexSessionId)
        : await findSessionJsonlByMeta(this.codexSessionsDir, session.cwd, session.createdAt);
      if (rebound) {
        session.transcriptFile = rebound;
        const reboundStat = await stat(rebound);
        session.transcriptOffset = reboundStat.size;
      }
    }

    const transcriptFile = session.transcriptFile;
    if (!transcriptFile) {
      return [];
    }

    try {
      const fileStat = await stat(transcriptFile);
      if (fileStat.size < session.transcriptOffset) {
        session.transcriptOffset = 0;
      }

      if (fileStat.size === session.transcriptOffset) {
        return [];
      }

      const length = fileStat.size - session.transcriptOffset;
      const handle = await open(transcriptFile, "r");

      try {
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, session.transcriptOffset);
        const chunk = buffer.toString("utf8");
        const lastNewline = chunk.lastIndexOf("\n");
        if (lastNewline < 0) {
          return [];
        }

        const completeChunk = chunk.slice(0, lastNewline + 1);
        session.transcriptOffset += Buffer.byteLength(completeChunk);

        const outputs = extractFinalOutputs(completeChunk.split("\n"));
        const undelivered = outputs.filter((item) => item.fingerprint !== session.lastDeliveredFingerprint);
        if (undelivered.length === 0) {
          return [];
        }

        session.lastDeliveredFingerprint = undelivered[undelivered.length - 1]!.fingerprint;
        return undelivered;
      } finally {
        await handle.close();
      }
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        return [];
      }
      throw error;
    }
  }

  private async flushPendingOutputs(force = false): Promise<void> {
    const now = Date.now();
    for (const [key, pending] of this.pendingOutputs.entries()) {
      if (!force && now - pending.lastUpdatedAt < this.config.outputFlushIntervalMs) {
        continue;
      }

      if (pending.outputs.length === 0) {
        this.pendingOutputs.delete(key);
        continue;
      }

      const [botId, chatId, sessionName] = key.split("::");
      if (!botId || !chatId || !sessionName) {
        this.pendingOutputs.delete(key);
        continue;
      }

      const session = this.stateStore.getSession(botId, chatId, sessionName);
      const replyBotId = this.getReplyBotId(session);

      for (const output of pending.outputs) {
        const isInteraction = output.fingerprint.startsWith("interaction:");
        if (isInteraction ? session?.lastInteractionForwardedFingerprint === output.fingerprint : session?.lastForwardedFingerprint === output.fingerprint) {
          continue;
        }

        const header = `[${sessionName}]`;
        const chunks = splitMessage(`${header}\n${escapeTelegramText(output.text)}`, this.config.outputChunkSize);

        if (session) {
          // Telegram send can fail after the server already accepted the message.
          // Record the attempt fingerprint to avoid blind duplicate replays.
          if (isInteraction) {
            session.lastInteractionForwardedFingerprint = output.fingerprint;
          } else {
            session.lastForwardedFingerprint = output.fingerprint;
          }
        }

        try {
          for (const chunk of chunks) {
            await this.sendMessageViaBot(replyBotId, Number(chatId), chunk);
          }
        } catch (error) {
          console.error("[outputs] send failed:", error);
          continue;
        }
      }

      this.pendingOutputs.delete(key);
    }
  }

  private pendingKey(botId: string, chatId: number | string, sessionName: string): string {
    return `${botId}::${chatId}::${sessionName}`;
  }
}
