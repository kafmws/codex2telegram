module.exports = {
  apps: [
    {
      name: "codex2telegram",
      cwd: "/home/kafm/hope/codex2telegram",
      script: "dist/index.js",
      interpreter: "node",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      max_restarts: 10,
      restart_delay: 3000,
      kill_timeout: 5000,
      time: true,
      out_file: "/home/kafm/hope/codex2telegram/.data/logs/pm2-out.log",
      error_file: "/home/kafm/hope/codex2telegram/.data/logs/pm2-error.log",
      env: {
        NODE_ENV: "production"
      }
    }
  ]
};
