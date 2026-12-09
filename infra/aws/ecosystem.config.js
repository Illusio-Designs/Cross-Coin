// PM2 config for the single CrossCoin API process on AWS.
// It serves BOTH api.crosscoin.in and admin-api.crosscoin.in (Nginx sends both
// domains to port 5000). Keep instances: 1 in fork mode: the scheduled jobs run
// inside this process, and a second copy would send every WhatsApp message twice.
// deploy.sh copies this file to /srv/crosscoin/ecosystem.config.js on every deploy.
const APP_ROOT = process.env.APP_ROOT || '/srv/crosscoin';

module.exports = {
  apps: [
    {
      name: 'crosscoin-api',
      cwd: `${APP_ROOT}/current`,
      script: `${APP_ROOT}/current/index.js`,
      node_args: '--max-old-space-size=1536',
      instances: 1,
      exec_mode: 'fork',
      max_memory_restart: '1800M',
      kill_timeout: 10000,
      restart_delay: 3000,
      time: true,
      out_file: `${APP_ROOT}/shared/logs/pm2-out.log`,
      error_file: `${APP_ROOT}/shared/logs/pm2-error.log`,
    },
  ],
};
