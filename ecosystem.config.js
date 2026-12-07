// PM2 process definitions. Paths are relative to this file, so the repo can live anywhere.
// Start with: pm2 start ecosystem.config.js
module.exports = {
  apps: [
    {
      name: "shipping-worker",
      script: "src/index.js",
      cwd: __dirname,
      args: "run --loop"
    },
    {
      name: "fulfillment-dashboard",
      script: "src/dashboard/server.js",
      cwd: __dirname
    }
  ]
};
