import { readFile, writeFile } from "node:fs/promises";

export interface TelegramBotState {
  id: string;
  token: string;
  telegramOffset: number;
  username?: string;
  firstName?: string;
}

export interface SessionState {
  name: string;
  tmuxSession: string;
  cwd: string;
  codexSessionId?: string;
  logFile: string;
  createdAt: string;
  transcriptFile?: string;
  transcriptOffset: number;
  lastDeliveredFingerprint?: string;
  lastForwardedFingerprint?: string;
  lastInteractionFingerprint?: string;
  lastInteractionForwardedFingerprint?: string;
  replyBotId?: string;
}

export interface ChatState {
  activeSession?: string;
  sessions: Record<string, SessionState>;
}

export interface BotState {
  telegramOffset: number;
  telegramBots: Record<string, TelegramBotState>;
  chats: Record<string, ChatState>;
}

const DEFAULT_STATE: BotState = {
  telegramOffset: 0,
  telegramBots: {},
  chats: {}
};

function normalizeTelegramBotState(value: Partial<TelegramBotState> | undefined, key: string): TelegramBotState | undefined {
  if (!value?.token) {
    return undefined;
  }

  const bot: TelegramBotState = {
    id: value.id || key,
    token: value.token,
    telegramOffset: typeof value.telegramOffset === "number" ? value.telegramOffset : 0
  };

  if (value.username) {
    bot.username = value.username;
  }

  if (value.firstName) {
    bot.firstName = value.firstName;
  }

  return bot;
}

function normalizeSessionState(value: Partial<SessionState> | undefined): SessionState | undefined {
  if (!value?.name || !value.tmuxSession || !value.logFile || !value.createdAt) {
    return undefined;
  }

  const session: SessionState = {
    name: value.name,
    tmuxSession: value.tmuxSession,
    cwd: value.cwd || process.cwd(),
    logFile: value.logFile,
    createdAt: value.createdAt,
    transcriptOffset:
      typeof value.transcriptOffset === "number"
        ? value.transcriptOffset
        : typeof (value as { lastOffset?: unknown }).lastOffset === "number"
          ? ((value as { lastOffset: number }).lastOffset)
          : 0
  };

  if (value.transcriptFile !== undefined) {
    session.transcriptFile = value.transcriptFile;
  }

  if (typeof value.codexSessionId === "string" && value.codexSessionId) {
    session.codexSessionId = value.codexSessionId;
  }

  if (typeof value.lastDeliveredFingerprint === "string" && value.lastDeliveredFingerprint) {
    session.lastDeliveredFingerprint = value.lastDeliveredFingerprint;
  }

  if (typeof value.lastForwardedFingerprint === "string" && value.lastForwardedFingerprint) {
    session.lastForwardedFingerprint = value.lastForwardedFingerprint;
  }

  if (typeof value.lastInteractionFingerprint === "string" && value.lastInteractionFingerprint) {
    session.lastInteractionFingerprint = value.lastInteractionFingerprint;
  }

  if (typeof value.lastInteractionForwardedFingerprint === "string" && value.lastInteractionForwardedFingerprint) {
    session.lastInteractionForwardedFingerprint = value.lastInteractionForwardedFingerprint;
  }

  if (typeof value.replyBotId === "string" && value.replyBotId) {
    session.replyBotId = value.replyBotId;
  }

  return session;
}

function normalizeBotState(parsed: Partial<BotState>): BotState {
  const chats: Record<string, ChatState> = {};
  const telegramBots: Record<string, TelegramBotState> = {};

  for (const [botId, botValue] of Object.entries(parsed.telegramBots ?? {})) {
    const bot = normalizeTelegramBotState(botValue, botId);
    if (!bot) {
      continue;
    }

    telegramBots[bot.id] = bot;
  }

  const defaultBotId = Object.keys(telegramBots).sort()[0];

  for (const [chatKey, chatValue] of Object.entries(parsed.chats ?? {})) {
    const split = chatKey.split("::");
    const hasScopedKey = split.length === 2 && split[0] && split[1];
    const rawSessions = chatValue?.sessions ?? {};

    if (hasScopedKey) {
      const sessions: Record<string, SessionState> = {};
      for (const [name, sessionValue] of Object.entries(rawSessions)) {
        const session = normalizeSessionState(sessionValue);
        if (!session) {
          continue;
        }
        sessions[name] = session;
      }

      const chat: ChatState = { sessions };
      if (chatValue?.activeSession && sessions[chatValue.activeSession]) {
        chat.activeSession = chatValue.activeSession;
      }

      chats[chatKey] = chat;
      continue;
    }

    const legacyChatId = chatKey;
    const sessionsByBot = new Map<string, Record<string, SessionState>>();
    const activeByBot = new Map<string, string>();

    for (const [name, sessionValue] of Object.entries(rawSessions)) {
      const session = normalizeSessionState(sessionValue);
      if (!session) {
        continue;
      }

      const targetBotId = session.replyBotId || defaultBotId;
      if (!targetBotId) {
        continue;
      }

      const scopedKey = `${targetBotId}::${legacyChatId}`;
      const sessions = sessionsByBot.get(scopedKey) ?? {};
      sessions[name] = session;
      sessionsByBot.set(scopedKey, sessions);

      if (chatValue?.activeSession === name) {
        activeByBot.set(scopedKey, name);
      }
    }

    for (const [scopedKey, sessions] of sessionsByBot.entries()) {
      const chat: ChatState = { sessions };
      const activeSession = activeByBot.get(scopedKey);
      if (activeSession && sessions[activeSession]) {
        chat.activeSession = activeSession;
      }
      chats[scopedKey] = chat;
    }
  }

  return {
    telegramOffset: parsed.telegramOffset ?? 0,
    telegramBots,
    chats: dedupeManagedCodexSessions(chats)
  };
}

function dedupeManagedCodexSessions(chats: Record<string, ChatState>): Record<string, ChatState> {
  const claimedIds = new Map<string, { chatKey: string; sessionName: string; createdAtMs: number }>();
  const claimedTranscripts = new Map<string, { chatKey: string; sessionName: string; createdAtMs: number }>();

  for (const [chatKey, chat] of Object.entries(chats)) {
    for (const [sessionName, session] of Object.entries(chat.sessions)) {
      const dedupeKeys = [
        session.codexSessionId ? { type: "id" as const, value: session.codexSessionId } : undefined,
        session.transcriptFile ? { type: "transcript" as const, value: session.transcriptFile } : undefined
      ].filter(Boolean) as Array<{ type: "id" | "transcript"; value: string }>;

      if (dedupeKeys.length === 0) {
        continue;
      }

      const createdAtMs = Date.parse(session.createdAt);
      const currentCreatedAtMs = Number.isFinite(createdAtMs) ? createdAtMs : Number.MAX_SAFE_INTEGER;
      const current = dedupeKeys
        .map((key) => key.type === "id" ? claimedIds.get(key.value) : claimedTranscripts.get(key.value))
        .find(Boolean);

      if (!current) {
        for (const key of dedupeKeys) {
          if (key.type === "id") {
            claimedIds.set(key.value, { chatKey, sessionName, createdAtMs: currentCreatedAtMs });
          } else {
            claimedTranscripts.set(key.value, { chatKey, sessionName, createdAtMs: currentCreatedAtMs });
          }
        }
        continue;
      }

      if (currentCreatedAtMs < current.createdAtMs) {
        const previousChat = chats[current.chatKey];
        if (previousChat) {
          delete previousChat.sessions[current.sessionName];
          if (previousChat.activeSession === current.sessionName) {
            delete previousChat.activeSession;
          }
        }

        for (const key of dedupeKeys) {
          if (key.type === "id") {
            claimedIds.set(key.value, { chatKey, sessionName, createdAtMs: currentCreatedAtMs });
          } else {
            claimedTranscripts.set(key.value, { chatKey, sessionName, createdAtMs: currentCreatedAtMs });
          }
        }
        continue;
      }

      delete chat.sessions[sessionName];
      if (chat.activeSession === sessionName) {
        delete chat.activeSession;
      }
    }
  }

  for (const chat of Object.values(chats)) {
    if (chat.activeSession && !chat.sessions[chat.activeSession]) {
      const fallback = Object.keys(chat.sessions).sort()[0];
      if (fallback) {
        chat.activeSession = fallback;
      } else {
        delete chat.activeSession;
      }
    }
  }

  return chats;
}

export class StateStore {
  private state: BotState = structuredClone(DEFAULT_STATE);

  public constructor(private readonly stateFile: string) {}

  public async load(): Promise<void> {
    try {
      const raw = await readFile(this.stateFile, "utf8");
      const parsed = JSON.parse(raw) as Partial<BotState>;
      this.state = normalizeBotState(parsed);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== "ENOENT") {
        throw error;
      }

      this.state = structuredClone(DEFAULT_STATE);
      await this.save();
    }
  }

  public async save(): Promise<void> {
    await writeFile(this.stateFile, JSON.stringify(this.state, null, 2), "utf8");
  }

  public getState(): BotState {
    return this.state;
  }

  public makeChatKey(botId: string, chatId: number | string): string {
    return `${botId}::${chatId}`;
  }

  public splitChatKey(key: string): { botId: string; chatId: string } | undefined {
    const [botId, chatId] = key.split("::");
    if (!botId || !chatId) {
      return undefined;
    }

    return { botId, chatId };
  }

  public getChat(botId: string, chatId: number | string): ChatState {
    const key = this.makeChatKey(botId, chatId);
    const existing = this.state.chats[key];
    if (existing) {
      return existing;
    }

    const created: ChatState = { sessions: {} };
    this.state.chats[key] = created;
    return created;
  }

  public getSession(botId: string, chatId: number | string, name: string): SessionState | undefined {
    return this.getChat(botId, chatId).sessions[name];
  }

  public upsertSession(botId: string, chatId: number | string, session: SessionState): void {
    const chat = this.getChat(botId, chatId);
    chat.sessions[session.name] = session;
  }

  public setActiveSession(botId: string, chatId: number | string, name: string | undefined): void {
    const chat = this.getChat(botId, chatId);
    if (name === undefined) {
      delete chat.activeSession;
      return;
    }

    chat.activeSession = name;
  }

  public deleteSession(botId: string, chatId: number | string, name: string): void {
    const chat = this.getChat(botId, chatId);
    delete chat.sessions[name];

    if (chat.activeSession === name) {
      const remaining = Object.keys(chat.sessions).sort()[0];
      if (remaining === undefined) {
        delete chat.activeSession;
        return;
      }

      chat.activeSession = remaining;
    }
  }

  public getTelegramBot(botId: string): TelegramBotState | undefined {
    return this.state.telegramBots[botId];
  }

  public listTelegramBots(): TelegramBotState[] {
    return Object.values(this.state.telegramBots).sort((left, right) => left.id.localeCompare(right.id));
  }

  public upsertTelegramBot(bot: TelegramBotState): void {
    this.state.telegramBots[bot.id] = bot;
  }

  public setTelegramBotOffset(botId: string, offset: number): void {
    const bot = this.state.telegramBots[botId];
    if (!bot) {
      return;
    }

    bot.telegramOffset = offset;
  }

  public findTelegramBotByToken(token: string): TelegramBotState | undefined {
    return Object.values(this.state.telegramBots).find((bot) => bot.token === token);
  }

  public findManagedSessionByCodexSessionId(codexSessionId: string): {
    botId: string;
    chatId: string;
    session: SessionState;
  } | undefined {
    for (const [chatKey, chat] of Object.entries(this.state.chats)) {
      const split = this.splitChatKey(chatKey);
      if (!split) {
        continue;
      }

      for (const session of Object.values(chat.sessions)) {
        if (session.codexSessionId === codexSessionId) {
          return {
            botId: split.botId,
            chatId: split.chatId,
            session
          };
        }
      }
    }

    return undefined;
  }

  public findManagedSessionByTranscriptFile(transcriptFile: string): {
    botId: string;
    chatId: string;
    session: SessionState;
  } | undefined {
    for (const [chatKey, chat] of Object.entries(this.state.chats)) {
      const split = this.splitChatKey(chatKey);
      if (!split) {
        continue;
      }

      for (const session of Object.values(chat.sessions)) {
        if (session.transcriptFile === transcriptFile) {
          return {
            botId: split.botId,
            chatId: split.chatId,
            session
          };
        }
      }
    }

    return undefined;
  }
}
