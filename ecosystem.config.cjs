// PM2 ecosystem — always start via `npm run pm2:start` so cwd/script are pinned.
module.exports = {
  apps: [
    {
      name: "marodian",
      script: "index.js",
      cwd: __dirname,
      autorestart: true,
      max_restarts: 10,
      watch: false,
      env: { NODE_ENV: "production", FORCE_BOOT: "1" },
    },
    {
      name: "marodian-dashboard",
      script: "dashboard.js",
      cwd: __dirname,
      autorestart: true,
      max_restarts: 10,
      watch: false,
      env: { NODE_ENV: "production" },
    },
  ],
};
