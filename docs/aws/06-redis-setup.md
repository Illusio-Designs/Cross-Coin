# 06 — Redis Setup

## What This Covers

Redis runs on the same EC2 instance. It serves three purposes:

| Purpose | Service |
|---|---|
| Job queue (Bull) | Courier syncs, payment reconciliation, WhatsApp sends |
| Per-job locks | Prevents two runs of the same cron job at once |
| Stock reservations | 15-minute holds during checkout |

The backend falls back to in-process handling if Redis is unreachable, so the
site stays up without Redis — but cron retries and queue deduplication are
lost.

---

## 1. Install Redis

```bash
sudo apt update
sudo apt install -y redis-server
```

Confirm it started:

```bash
sudo systemctl status redis-server
```

---

## 2. Configure Redis

Edit `/etc/redis/redis.conf`:

```conf
# Bind to localhost only — only the backend on this machine connects
bind 127.0.0.1

# Require a password (replace CHANGE_ME with a strong generated value)
requirepass CHANGE_ME

# Non-default port (matches the existing .env.example)
port 35399

# Keep data on disk so the queue survives a restart
appendonly yes
appendfilename "appendonly.aof"
appendfsync everysec

# Cap memory — on a 4 GB instance, 256 MB is plenty for the queue
maxmemory 256mb
# When full, evict the least-recently-used keys (queue jobs are keyed by id)
maxmemory-policy allkeys-lru

# Log file
logfile /var/log/redis/redis-server.log
```

Generate a strong password:

```bash
openssl rand -base64 24
```

Restart Redis:

```bash
sudo systemctl restart redis-server
```

Test the connection:

```bash
redis-cli -h 127.0.0.1 -p 35399 -a 'CHANGE_ME' PING
# Expected: PONG
```

---

## 3. Backend `.env`

In `/var/www/crosscoin/Backend/.env`, use **either** the discrete variables or
the URL form — the backend accepts both:

```ini
# Option A — discrete (preferred)
REDIS_HOST=127.0.0.1
REDIS_PORT=35399
REDIS_PASSWORD=<password from step 2>
REDIS_DB=0

# Option B — URL form (the backend parses this if REDIS_HOST is not set)
REDIS_URL=redis://:CHANGE_ME@127.0.0.1:35399/0
```

---

## 4. Auto-start on Reboot

```bash
sudo systemctl enable redis-server
```

---

## Verification Checklist

- [ ] `redis-cli -h 127.0.0.1 -p 35399 -a '<password>' PING` returns `PONG`
- [ ] `ss -tlnp | grep 35399` shows `127.0.0.1:35399` only — not `0.0.0.0`
- [ ] Security group has **no** inbound rule for port 35399 (or 6379)
- [ ] `pm2 logs backend --lines 30` shows no `Redis connection refused` errors
- [ ] `pm2 logs backend --lines 30` shows `🕐 Initializing cron jobs (Bull-backed)...`

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `NOAUTH Authentication required` | `requirepass` is set but password not in env |
| `Connection refused` | Redis not running — `sudo systemctl start redis-server` |
| Backend logs show `Bull unavailable — falling back to inline` | Redis reachable but queue init failed — check password and port in `.env` |
| AOF file growing large | `redis-cli BGREWRITEAOF` compacts it; runs automatically every 100% growth |
| Wrong port | The `.env.example` uses `35399`, not the Redis default `6379` — confirm the port in `.env` matches `redis.conf` |

---

## Next Steps

→ **Document 07 — Backend (Express) Setup**
