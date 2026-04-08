import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

export interface AppConfig {
  telegramBotToken: string;
  codexCommand: string;
  dataDir: string;
  logsDir: string;
  stateFile: string;
  telegramPollTimeoutSeconds: number;
  outputPollIntervalMs: number;
  outputFlushIntervalMs: number;
  outputChunkSize: number;
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parseIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid positive integer for ${name}: ${raw}`);
  }
  return parsed;
}

async function loadDotEnv(): Promise<void> {
  const envFile = path.resolve(process.cwd(), ".env");

  try {
    const content = await readFile(envFile, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }

      const separator = trimmed.indexOf("=");
      if (separator <= 0) {
        continue;
      }

      const key = trimmed.slice(0, separator).trim();
      if (!key || process.env[key] !== undefined) {
        continue;
      }

      const rawValue = trimmed.slice(separator + 1).trim();
      const unquoted = rawValue.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
      process.env[key] = unquoted;
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") {
      throw error;
    }
  }
}

export async function loadConfig(): Promise<AppConfig> {
  await loadDotEnv();

  const dataDir = path.resolve(process.cwd(), process.env.DATA_DIR?.trim() || ".data");
  const logsDir = path.join(dataDir, "logs");
  const stateFile = path.join(dataDir, "state.json");

  await mkdir(logsDir, { recursive: true });

  return {
    telegramBotToken: requireEnv("TELEGRAM_BOT_TOKEN"),
    codexCommand: process.env.CODEX_COMMAND?.trim() || "codex",
    dataDir,
    logsDir,
    stateFile,
    telegramPollTimeoutSeconds: parseIntEnv("TELEGRAM_POLL_TIMEOUT_SECONDS", 30),
    outputPollIntervalMs: parseIntEnv("OUTPUT_POLL_INTERVAL_MS", 1500),
    outputFlushIntervalMs: parseIntEnv("OUTPUT_FLUSH_INTERVAL_MS", 2000),
    outputChunkSize: parseIntEnv("OUTPUT_CHUNK_SIZE", 3200)
  };
}
