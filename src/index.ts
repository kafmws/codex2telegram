import { loadConfig } from "./config.js";
import { StateStore } from "./state.js";
import { TmuxManager } from "./tmux.js";
import { CodexTelegramBot } from "./bot.js";

async function main(): Promise<void> {
  const config = await loadConfig();
  const stateStore = new StateStore(config.stateFile);
  await stateStore.load();

  const bot = new CodexTelegramBot(
    config,
    stateStore,
    new TmuxManager()
  );

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[app] received ${signal}, shutting down`);
    await bot.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  console.log("[app] starting codex2telegram");
  await bot.start();
}

main().catch((error) => {
  console.error("[app] fatal error:", error);
  process.exit(1);
});
