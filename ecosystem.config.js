/**
 * PM2 Ecosystem Config — Cross-Coin Platform
 *
 * All 9 processes: 1 backend + 1 dashboard + 7 storefronts.
 * Usage:
 *   pm2 start ecosystem.config.js          # start all
 *   pm2 startOrReload ecosystem.config.js  # apply config changes
 *   pm2 save                               # persist across reboots
 *
 * See docs/aws/04-pm2-process-manager.md for full reference.
 */

module.exports = {
  apps: [
    // ── Backend API (Express, port 5000) ──────────────────────────────────
    {
      name: 'backend',
      cwd: '/var/www/crosscoin/Backend',
      script: 'index.js',
      interpreter: 'node',
      interpreter_args: '--max-old-space-size=384',
      instances: 1,
      exec_mode: 'fork',
      env: { NODE_ENV: 'production', PORT: 5000 },
      max_memory_restart: '400M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/backend-out.log',
      error_file: '/var/log/pm2/backend-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Admin Dashboard (Next.js, port 3000) ──────────────────────────────
    {
      name: 'dashboard',
      cwd: '/var/www/crosscoin/Dashboard',
      script: 'server.js',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      env: { NODE_ENV: 'production', PORT: 3000 },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/dashboard-out.log',
      error_file: '/var/log/pm2/dashboard-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Crosscoin Storefront (Next.js, port 3001) ─────────────────────────
    {
      name: 'crosscoin',
      cwd: '/var/www/crosscoin/Crosscoin',
      script: 'server.js',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      env: { NODE_ENV: 'production', PORT: 3001 },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/crosscoin-out.log',
      error_file: '/var/log/pm2/crosscoin-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Gripzus Storefront (Next.js, port 3002) ───────────────────────────
    {
      name: 'gripzus',
      cwd: '/var/www/crosscoin/Gripzus',
      script: './node_modules/.bin/next',
      args: 'start -p 3002',
      instances: 1,
      exec_mode: 'fork',
      env: { NODE_ENV: 'production', PORT: 3002 },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/gripzus-out.log',
      error_file: '/var/log/pm2/gripzus-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Knitwink Storefront (Next.js, port 3003) ──────────────────────────
    {
      name: 'knitwink',
      cwd: '/var/www/crosscoin/Knitwink',
      script: './node_modules/.bin/next',
      args: 'start -p 3003',
      instances: 1,
      exec_mode: 'fork',
      env: { NODE_ENV: 'production', PORT: 3003 },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/knitwink-out.log',
      error_file: '/var/log/pm2/knitwink-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Morbix Storefront (Next.js, port 3004) ────────────────────────────
    {
      name: 'morbix',
      cwd: '/var/www/crosscoin/Morbix',
      script: './node_modules/.bin/next',
      args: 'start -p 3004',
      instances: 1,
      exec_mode: 'fork',
      env: { NODE_ENV: 'production', PORT: 3004 },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/morbix-out.log',
      error_file: '/var/log/pm2/morbix-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Soxbae Storefront (Next.js, port 3005) ────────────────────────────
    {
      name: 'soxbae',
      cwd: '/var/www/crosscoin/Soxbae',
      script: './node_modules/.bin/next',
      args: 'start -p 3005',
      instances: 1,
      exec_mode: 'fork',
      env: { NODE_ENV: 'production', PORT: 3005 },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/soxbae-out.log',
      error_file: '/var/log/pm2/soxbae-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Velmique Storefront (Next.js, port 3006) ──────────────────────────
    {
      name: 'velmique',
      cwd: '/var/www/crosscoin/Velmique',
      script: './node_modules/.bin/next',
      args: 'start -p 3006',
      instances: 1,
      exec_mode: 'fork',
      env: { NODE_ENV: 'production', PORT: 3006 },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/velmique-out.log',
      error_file: '/var/log/pm2/velmique-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Velquira Storefront (Next.js, port 3007) ──────────────────────────
    {
      name: 'velquira',
      cwd: '/var/www/crosscoin/Velquira',
      script: './node_modules/.bin/next',
      args: 'start -p 3007',
      instances: 1,
      exec_mode: 'fork',
      env: { NODE_ENV: 'production', PORT: 3007 },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/velquira-out.log',
      error_file: '/var/log/pm2/velquira-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },
  ],
};
