# 04 — PM2 Process Manager

## What This Covers

PM2 keeps all 9 Node processes running. It restarts a process if it crashes,
starts all processes on server reboot, and centralises logs.

This document covers:
- The PM2 ecosystem config file (single source of truth for all processes)
- Starting, stopping, and reloading processes
- Log management
- Saving the process list so it survives a reboot

---

## 1. The Ecosystem Config File

Create this file on the server. It defines all 9 processes in one place.

```bash
nano /var/www/crosscoin/ecosystem.config.js
```

```js
module.exports = {
  apps: [
    // ── Backend API ───────────────────────────────────────────────────────
    {
      name: 'backend',
      cwd: '/var/www/crosscoin/Backend',
      script: 'index.js',
      interpreter: 'node',
      interpreter_args: '--max-old-space-size=384',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: 5000,
      },
      // Restart policy
      max_memory_restart: '400M',   // restart if RSS exceeds this (cron leak guard)
      restart_delay: 3000,           // wait 3s before restarting after a crash
      max_restarts: 10,              // give up after 10 restarts in a row
      min_uptime: '30s',             // must stay up 30s to count as a successful start
      // Logging
      out_file: '/var/log/pm2/backend-out.log',
      error_file: '/var/log/pm2/backend-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Admin Dashboard ───────────────────────────────────────────────────
    {
      name: 'dashboard',
      cwd: '/var/www/crosscoin/Dashboard',
      script: 'server.js',          // custom Next.js server
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: 3000,
      },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/dashboard-out.log',
      error_file: '/var/log/pm2/dashboard-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Crosscoin Storefront ──────────────────────────────────────────────
    {
      name: 'crosscoin',
      cwd: '/var/www/crosscoin/Crosscoin',
      script: 'server.js',          // custom Next.js server
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: 3001,
      },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/crosscoin-out.log',
      error_file: '/var/log/pm2/crosscoin-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Gripzus Storefront ────────────────────────────────────────────────
    {
      name: 'gripzus',
      cwd: '/var/www/crosscoin/Gripzus',
      script: './node_modules/.bin/next',
      args: 'start -p 3002',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: 3002,
      },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/gripzus-out.log',
      error_file: '/var/log/pm2/gripzus-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Knitwink Storefront ───────────────────────────────────────────────
    {
      name: 'knitwink',
      cwd: '/var/www/crosscoin/Knitwink',
      script: './node_modules/.bin/next',
      args: 'start -p 3003',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: 3003,
      },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/knitwink-out.log',
      error_file: '/var/log/pm2/knitwink-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Morbix Storefront ─────────────────────────────────────────────────
    {
      name: 'morbix',
      cwd: '/var/www/crosscoin/Morbix',
      script: './node_modules/.bin/next',
      args: 'start -p 3004',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: 3004,
      },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/morbix-out.log',
      error_file: '/var/log/pm2/morbix-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Soxbae Storefront ─────────────────────────────────────────────────
    {
      name: 'soxbae',
      cwd: '/var/www/crosscoin/Soxbae',
      script: './node_modules/.bin/next',
      args: 'start -p 3005',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: 3005,
      },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/soxbae-out.log',
      error_file: '/var/log/pm2/soxbae-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Velmique Storefront ───────────────────────────────────────────────
    {
      name: 'velmique',
      cwd: '/var/www/crosscoin/Velmique',
      script: './node_modules/.bin/next',
      args: 'start -p 3006',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: 3006,
      },
      max_memory_restart: '512M',
      restart_delay: 3000,
      max_restarts: 10,
      min_uptime: '30s',
      out_file: '/var/log/pm2/velmique-out.log',
      error_file: '/var/log/pm2/velmique-err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },

    // ── Velquira Storefront ───────────────────────────────────────────────
    {
      name: 'velquira',
      cwd: '/var/www/crosscoin/Velquira',
      script: './node_modules/.bin/next',
      args: 'start -p 3007',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: 3007,
      },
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
```

---

## 2. Create the Log Directory

```bash
sudo mkdir -p /var/log/pm2
sudo chown ubuntu:ubuntu /var/log/pm2
```

---

## 3. First-Time Start

Build all apps before starting them (see document 07–15 for full build steps).
Once builds are done:

```bash
cd /var/www/crosscoin

# Start all 9 processes from the ecosystem file
pm2 start ecosystem.config.js

# Check all are running
pm2 status
```

Expected output — all 9 should show `online`:
```
┌────┬─────────────┬─────────┬───────┬──────────┬────────┬──────┐
│ id │ name        │ mode    │ ↺     │ status   │ cpu    │ mem  │
├────┼─────────────┼─────────┼───────┼──────────┼────────┼──────┤
│ 0  │ backend     │ fork    │ 0     │ online   │ 0%     │ 80mb │
│ 1  │ dashboard   │ fork    │ 0     │ online   │ 0%     │ 95mb │
│ 2  │ crosscoin   │ fork    │ 0     │ online   │ 0%     │ 90mb │
│ 3  │ gripzus     │ fork    │ 0     │ online   │ 0%     │ 85mb │
│ 4  │ knitwink    │ fork    │ 0     │ online   │ 0%     │ 85mb │
│ 5  │ morbix      │ fork    │ 0     │ online   │ 0%     │ 85mb │
│ 6  │ soxbae      │ fork    │ 0     │ online   │ 0%     │ 85mb │
│ 7  │ velmique    │ fork    │ 0     │ online   │ 0%     │ 85mb │
│ 8  │ velquira    │ fork    │ 0     │ online   │ 0%     │ 85mb │
└────┴─────────────┴─────────┴───────┴──────────┴────────┴──────┘
```

---

## 4. Save the Process List (Survive Reboots)

```bash
pm2 save
```

This writes the current process list to `~/.pm2/dump.pm2`. PM2's startup script
(registered in document 02) reads this file on boot and restarts all processes.

**Run `pm2 save` every time you add, remove, or rename a process.**

---

## 5. Common Daily Commands

### Check status of all processes
```bash
pm2 status
```

### View live logs for one process
```bash
pm2 logs backend          # Backend API logs
pm2 logs crosscoin        # A storefront's logs
pm2 logs backend --lines 100   # Last 100 lines
```

### View logs for all processes
```bash
pm2 logs
```

### Restart a single process (hard restart — brief downtime)
```bash
pm2 restart backend
pm2 restart crosscoin
```

### Reload a process (zero-downtime — waits for new process to be ready)
```bash
pm2 reload backend
pm2 reload crosscoin
```

> Use `reload` for routine deploys. Use `restart` only when a process is stuck
> or you need to pick up a new `--max-old-space-size` value.

### Stop a process
```bash
pm2 stop velquira
```

### Start a stopped process
```bash
pm2 start velquira
```

### Reload all processes at once
```bash
pm2 reload all
```

### Pull latest code and reload one app (manual deploy shortcut)
```bash
cd /var/www/crosscoin
git pull origin main
cd Backend && npm install --production
pm2 reload backend
```

---

## 6. Monitoring

### Real-time CPU and memory dashboard
```bash
pm2 monit
```
Press `↑ ↓` to switch between processes, `Ctrl+C` to exit.

### Process details (restarts, uptime, memory)
```bash
pm2 show backend
```

### List all processes with PIDs
```bash
pm2 list
```

---

## 7. Log Rotation

Logs grow forever without rotation. Install the PM2 log-rotate module:

```bash
pm2 install pm2-logrotate

# Configure: rotate daily, keep 14 days, compress old logs
pm2 set pm2-logrotate:max_size 50M
pm2 set pm2-logrotate:retain 14
pm2 set pm2-logrotate:compress true
pm2 set pm2-logrotate:rotateInterval '0 0 * * *'   # midnight daily
```

Verify the module is running:
```bash
pm2 list
# Should show pm2-logrotate in the list with status online
```

---

## 8. After a Server Reboot — Verify Everything Came Back

```bash
# Check all 9 processes are online
pm2 status

# If any are stopped, start them
pm2 start ecosystem.config.js

# Save again if anything changed
pm2 save
```

---

## 9. Removing a Process

If a brand is retired and you need to remove it from PM2:

```bash
pm2 delete velquira
pm2 save   # persist the removal
```

---

## 10. Updating the Ecosystem Config

If you change ports, memory limits, or add a new app:

```bash
# Edit the config
nano /var/www/crosscoin/ecosystem.config.js

# Apply changes — this reloads processes that changed and starts new ones
pm2 startOrReload ecosystem.config.js

# Save
pm2 save
```

---

## Verification Checklist

- [ ] `pm2 status` shows all 9 processes as `online`
- [ ] `pm2 logs backend --lines 20` shows the Express startup message
- [ ] `pm2 logs crosscoin --lines 20` shows Next.js "ready" message
- [ ] `pm2 save` has been run after first start
- [ ] `pm2-logrotate` is installed and listed in `pm2 list`
- [ ] Server reboot test: `sudo reboot`, SSH back in, `pm2 status` — all online

---

## Troubleshooting

| Problem | What to Check |
|---|---|
| Process shows `errored` | `pm2 logs <name> --lines 50` — look for startup error |
| Process keeps restarting | Crash loop — check error log. Common cause: missing `.env` file or wrong port |
| Process shows `stopped` | Was manually stopped or hit `max_restarts`. Run `pm2 start <name>` |
| High memory on backend | `max_memory_restart: 400M` will auto-restart it. Normal if cron jobs are running |
| Processes not starting on reboot | `pm2 startup` was not run, or `pm2 save` was not run after last change |
| `pm2 reload` doesn't pick up new env vars | `reload` keeps the old process env. Use `pm2 restart <name>` after `.env` changes |

---

## Next Steps

→ **Document 05 — MySQL Setup**
