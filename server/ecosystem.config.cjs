// PM2 configuration for the ClaudeWatch server.
//
//   pm2 start ecosystem.config.cjs     start (or: pm2 restart tokentally)
//   pm2 save && pm2 startup            start again after a reboot
//
// Settings come from server.env next to this file (KEY=value lines, as in
// .env.example). Keep it out of git (it is ignored) and readable only by you:
// chmod 600 server.env. Dashboard passwords are set on the dashboard itself.

const fs = require('node:fs');
const path = require('node:path');

function readEnvFile(file) {
  const env = {};
  if (!fs.existsSync(file)) {
    throw new Error(`Missing ${file}. Create it with at least PORT=3001 (see .env.example).`);
  }
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    env[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

module.exports = {
  apps: [
    {
      name: 'tokentally',
      cwd: __dirname,
      script: 'src/index.mjs',
      node_args: '--disable-warning=ExperimentalWarning',
      // One process: SQLite has a single writer.
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      restart_delay: 5000,
      max_memory_restart: '500M',
      time: true,
      env: readEnvFile(path.join(__dirname, 'server.env')),
    },
  ],
};
