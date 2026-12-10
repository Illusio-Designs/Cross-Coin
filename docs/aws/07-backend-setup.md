# 07 — Backend (Express) Setup

## What This Covers

The backend is a Node.js (Express) API server on port 5000. This document covers:
- Installing dependencies
- Building and copying to the server
- Required environment variables
- First-run database setup
- Verifying the backend is healthy

---

## 1. Copy the Code

The backend lives at `/var/www/crosscoin/Backend`. On the EC2 instance, clone
the repo once:

```bash
git clone https://github.com/<org>/Cross-Coin.git /var/www/crosscoin
```

After that, pulls are how you update (see document 17 — Zero-downtime Deployment).

---

## 2. Install Dependencies

```bash
cd /var/www/crosscoin/Backend
npm install --production --no-audit
```

> Never run `npm install` as root. The deploy user (`ubuntu`) owns
> `/var/www/crosscoin`.

---

## 3. Environment File

```bash
cp /var/www/crosscoin/Backend/.env.example /var/www/crosscoin/Backend/.env
nano /var/www/crosscoin/Backend/.env
```

Fill in every `CHANGE_ME` value. The required ones for the server to start:

| Variable | Value |
|---|---|
| `DB_HOST` | `127.0.0.1` |
| `DB_USER` | `crosscoin_user` |
| `DB_PASSWORD` | (from doc 05) |
| `DB_DATABASE` | `crosscoin` |
| `REDIS_HOST` | `127.0.0.1` |
| `REDIS_PORT` | `35399` |
| `REDIS_PASSWORD` | (from doc 06) |
| `JWT_SECRET` | 64-char random hex |
| `SESSION_SECRET` | 64-char random hex |
| `DATA_ENCRYPTION_KEY` | 64-char random hex |
| `NODE_ENV` | `production` |
| `PORT` | `5000` |
| `API_URL` | `https://api.crosscoin.in` |
| `BACKEND_URL` | `https://api.crosscoin.in` |
| `FRONTEND_URL` | `https://crosscoin.in` |

Generate secure secret values:

```bash
# 64-char hex (suitable for JWT_SECRET, SESSION_SECRET, DATA_ENCRYPTION_KEY)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Protect the file — it contains all secrets:

```bash
chmod 600 /var/www/crosscoin/Backend/.env
```

---

## 4. First-Run Database Schema

**On a fresh empty database only** (not after a data migration — skip this if
you followed document 05's migration steps):

```bash
cd /var/www/crosscoin/Backend
NODE_ENV=production node scripts/setupDatabase.js
```

This creates all tables and runs `migrateShipmentData.js` automatically.

To create the first admin account, set these in `.env` temporarily:

```ini
ADMIN_SEED_EMAIL=admin@crosscoin.in
ADMIN_SEED_PASSWORD=CHANGE_ME
```

Then run `setupDatabase.js` again (it's idempotent). Remove the values from
`.env` after the account is created.

---

## 5. Start with PM2

```bash
cd /var/www/crosscoin
pm2 start ecosystem.config.js --only backend
pm2 save
```

Check it started:

```bash
pm2 logs backend --lines 30
```

Expected lines in the log:

```
Connection has been established successfully.
🕐 Initializing cron jobs (Bull-backed)...
Backend server is running on port 5000
```

---

## 6. Health Check

```bash
curl http://127.0.0.1:5000/api/health
```

Expected response:

```json
{ "status": "ok", "db": "connected", "redis": "connected" }
```

---

## Cron Jobs

All 21 scheduled jobs start automatically with the backend. They are defined in
`config/cronJobs.js` and documented in full in **document 21 — Cron Jobs
Reference**. No extra setup is needed.

---

## Verification Checklist

- [ ] `pm2 status` shows `backend` as `online`
- [ ] `curl http://127.0.0.1:5000/api/health` returns `{"status":"ok"}`
- [ ] `pm2 logs backend --lines 30` shows DB and Redis connected, cron jobs initialized
- [ ] `.env` has `chmod 600` — `ls -la .env` shows `-rw-------`

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `Error: connect ECONNREFUSED 127.0.0.1:3306` | MySQL not running — `sudo systemctl start mysql` |
| `Error: connect ECONNREFUSED 127.0.0.1:35399` | Redis not running — `sudo systemctl start redis-server` |
| `SequelizeConnectionError: Access denied` | Wrong `DB_PASSWORD` or `DB_HOST=localhost` instead of `127.0.0.1` |
| Backend exits immediately | Missing required env var — check for `CHANGE_ME` values in `.env` |
| `pm2 restart` doesn't pick up new `.env` | Use `pm2 restart backend` (not reload) after `.env` changes |
| Port 5000 already in use | `ss -tlnp | grep 5000` — another process is on that port |

---

## Next Steps

→ **Document 08 — Dashboard (Next.js) Setup**
