import { spawn } from "node:child_process";

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export interface TelegramMessage {
  message_id: number;
  chat: {
    id: number;
    type: string;
  };
  text?: string;
}

export interface TelegramBotProfile {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
}

interface TelegramResponse<T> {
  ok: boolean;
  result: T;
  description?: string;
}

export class TelegramClient {
  private readonly apiBaseUrl: string;

  public constructor(token: string) {
    this.apiBaseUrl = `https://api.telegram.org/bot${token}`;
  }

  public async getUpdates(offset: number, timeoutSeconds: number): Promise<TelegramUpdate[]> {
    return this.request<TelegramUpdate[]>("getUpdates", {
      offset,
      timeout: timeoutSeconds,
      allowed_updates: ["message"]
    });
  }

  public async sendMessage(chatId: number, text: string, replyToMessageId?: number): Promise<void> {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text
    };

    if (replyToMessageId) {
      payload.reply_parameters = { message_id: replyToMessageId };
    }

    await this.request("sendMessage", payload);
  }

  public async getMe(): Promise<TelegramBotProfile> {
    return this.request<TelegramBotProfile>("getMe", {});
  }

  public async setMyCommands(): Promise<void> {
    await this.request("setMyCommands", {
      commands: [
        { command: "help", description: "show usage" },
        { command: "new", description: "create a new Codex session" },
        { command: "resume", description: "create tmux session from codex resume" },
        { command: "addbot", description: "register another Telegram bot token" },
        { command: "bots", description: "list registered Telegram bots" },
        { command: "screen", description: "show active session tmux pane" },
        { command: "key", description: "send one raw key to active session" },
        { command: "list", description: "list sessions" },
        { command: "use", description: "switch active session" },
        { command: "end", description: "end one session" },
        { command: "active", description: "show active session" }
      ]
    });
  }

  private async request<T>(method: string, payload: Record<string, unknown>): Promise<T> {
    const body = JSON.stringify(payload);
    const data = await this.requestWithFetch<T>(method, body).catch(async (error) => {
      if (!this.shouldFallbackToCurl(error)) {
        throw error;
      }

      return this.requestWithCurl<T>(method, body);
    });

    if (!data.ok) {
      throw new Error(data.description || `Telegram API call failed: ${method}`);
    }

    return data.result;
  }

  private async requestWithFetch<T>(method: string, body: string): Promise<TelegramResponse<T>> {
    const response = await fetch(`${this.apiBaseUrl}/${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body
    });

    if (!response.ok) {
      throw new Error(`Telegram API HTTP ${response.status} for ${method}`);
    }

    return (await response.json()) as TelegramResponse<T>;
  }

  private async requestWithCurl<T>(method: string, body: string): Promise<TelegramResponse<T>> {
    return new Promise((resolve, reject) => {
      const child = spawn("curl", [
        "--silent",
        "--show-error",
        "--fail",
        "--location",
        "--max-time",
        "45",
        "--header",
        "content-type: application/json",
        "--data-binary",
        "@-",
        `${this.apiBaseUrl}/${method}`
      ]);

      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });

      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });

      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(stderr.trim() || `curl exited with code ${code}`));
          return;
        }

        try {
          resolve(JSON.parse(stdout) as TelegramResponse<T>);
        } catch (error) {
          reject(new Error(`Failed to parse Telegram response from curl: ${String(error)}`));
        }
      });

      child.stdin.write(body);
      child.stdin.end();
    });
  }

  private shouldFallbackToCurl(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }

    const cause = "cause" in error ? String((error as Error & { cause?: unknown }).cause) : "";
    return error.message.includes("fetch failed") || cause.includes("Connect Timeout");
  }
}
