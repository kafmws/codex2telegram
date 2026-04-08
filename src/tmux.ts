import { spawn } from "node:child_process";

export interface CreateSessionOptions {
  tmuxSession: string;
  codexCommand: string;
  cwd: string;
  logFile: string;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function run(command: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"]
    });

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
      if (code === 0) {
        resolve(stdout.trim());
        return;
      }

      reject(new Error(stderr.trim() || `${command} exited with code ${code}`));
    });

    if (input) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

async function runTmux(args: string[], input?: string): Promise<string> {
  return run("tmux", args, input);
}

async function runShell(script: string): Promise<void> {
  await run("bash", ["-lc", script]);
}

export class TmuxManager {
  public async verifyEnvironment(codexCommand: string): Promise<void> {
    await run("tmux", ["-V"]);

    const executable = codexCommand.trim().split(/\s+/).find(Boolean);
    if (!executable) {
      throw new Error("CODEX_COMMAND must not be empty");
    }

    await runShell(`command -v ${shellQuote(executable)} >/dev/null 2>&1`);
  }

  public async createSession(options: CreateSessionOptions): Promise<void> {
    const command = this.ensureNoAltScreen(options.codexCommand);
    await runTmux([
      "new-session",
      "-d",
      "-s",
      options.tmuxSession,
      "-c",
      options.cwd,
      `bash -lc ${shellQuote(command)}`
    ]);
    await runTmux(["set-option", "-t", options.tmuxSession, "remain-on-exit", "on"]);
  }

  public async killSession(tmuxSession: string): Promise<void> {
    await runTmux(["kill-session", "-t", tmuxSession]);
  }

  public async sendText(tmuxSession: string, text: string): Promise<void> {
    const normalized = text.replace(/\r/g, "").replace(/\n+/g, " ").trim();
    if (!normalized) {
      return;
    }

    await runTmux(["send-keys", "-t", `${tmuxSession}:0.0`, "-l", normalized]);
    await new Promise((resolve) => setTimeout(resolve, 120));
    await runTmux(["send-keys", "-t", `${tmuxSession}:0.0`, "Enter"]);
  }

  public async sendKey(tmuxSession: string, key: string): Promise<void> {
    await runTmux(["send-keys", "-t", `${tmuxSession}:0.0`, key]);
  }

  public async capturePane(tmuxSession: string, lines = 200): Promise<string> {
    const start = Number.isFinite(lines) ? -Math.max(1, Math.min(Math.trunc(lines), 2_000)) : -200;
    return runTmux(["capture-pane", "-p", "-S", String(start), "-t", `${tmuxSession}:0.0`]);
  }

  public async sessionExists(tmuxSession: string): Promise<boolean> {
    try {
      await runTmux(["has-session", "-t", tmuxSession]);
      return true;
    } catch {
      return false;
    }
  }

  private ensureNoAltScreen(codexCommand: string): string {
    if (codexCommand.includes("--no-alt-screen")) {
      return codexCommand;
    }

    return `${codexCommand} --no-alt-screen`;
  }
}
