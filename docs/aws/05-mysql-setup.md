# 05 — MySQL Setup

## What This Covers

MySQL 8 runs on the same EC2 instance as everything else (single-server layout
from document 01). This document covers:

- Installing and securing MySQL 8
- Creating the `crosscoin` database and its user
- Character set and InnoDB settings
- Migrating the existing database from the current host
- Wiring the backend `.env` to it
- Pool sizing (why it matters)

---

## 1. Install MySQL 8

```bash
sudo apt update
sudo apt install -y mysql-server
```

Secure the installation (sets a root password, removes test DB, disables remote root):

```bash
sudo mysql_secure_installation
```

MySQL binds to `127.0.0.1` by default. Leave it that way — only the backend on
this same machine connects to it. **Never open port 3306 in the security
group.**

Confirm it is running:

```bash
sudo systemctl status mysql
```

---

## 2. Create the Database and User

Log in as root:

```bash
sudo mysql
```

Run (replace `CHANGE_ME` with a strong generated password):

```sql
CREATE DATABASE crosscoin
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

CREATE USER 'crosscoin_user'@'127.0.0.1' IDENTIFIED BY 'CHANGE_ME';

GRANT ALL PRIVILEGES ON crosscoin.* TO 'crosscoin_user'@'127.0.0.1';
FLUSH PRIVILEGES;
```

Generate a strong password:

```bash
openssl rand -base64 24
```

The user is restricted to `127.0.0.1` — no remote logins, even if the port
were somehow reachable.

Test the login:

```bash
mysql -h 127.0.0.1 -u crosscoin_user -p crosscoin
```

---

## 3. MySQL Configuration

Edit `/etc/mysql/mysql.conf.d/mysqld.cnf` (Ubuntu 22.04+) and set these under
`[mysqld]`:

```ini
[mysqld]
# Keep binding local-only
bind-address = 127.0.0.1

# Character set — matches the backend's dialectOptions
character-set-server = utf8mb4
collation-server = utf8mb4_0900_ai_ci

# InnoDB buffer — the single biggest performance knob.
# On a 4 GB instance: 1G. On an 8 GB instance: 2G.
innodb_buffer_pool_size = 1G

# Each table gets its own file, so dropped tables free disk immediately
innodb_file_per_table = 1

# Slow query log — anything over 2s gets logged, useful with the backend's
# own slow-query logger
slow_query_log = 1
slow_query_log_file = /var/log/mysql/slow.log
long_query_time = 2

# Cap connections well above the backend pool (pool max 10) with headroom
# for cron jobs, admin CLI sessions and the backup script
max_connections = 80

# Timezone — the whole stack assumes IST
default_time_zone = '+05:30'
```

Apply the timezone package first (so `default_time_zone` works):

```bash
sudo apt install -y mysql-tzinfo-to-system-timezone-converter 2>/dev/null || true
sudo mysql_tzinfo_to_srl 2>/dev/null || sudo mysql_tzinfo_to_sql /usr/share/zoneinfo | sudo mysql mysql
```

> The `mysql_tzinfo_to_sql` line is the one that matters — it loads named
> timezone tables. If it errors, `default_time_zone = '+05:30'` (a fixed
> offset) works regardless, and that is what is set above.

Restart and verify:

```bash
sudo systemctl restart mysql
mysql -u root -p -e "SELECT @@version, @@character_set_server, @@default_time_zone;"
```

Expected: `8.0.x`, `utf8mb4`, `+05:30`.

---

## 4. Migrate the Existing Database

On the **current host**, dump the full database:

```bash
mysqldump \
  --single-transaction \
  --routines --triggers \
  --set-gtid-purged=OFF \
  -h <CURRENT_DB_HOST> -u <CURRENT_DB_USER> -p crosscoin \
  | gzip > crosscoin-$(date +%F).sql.gz
```

- `--single-transaction` gives a consistent snapshot without locking tables
  (InnoDB).
- The gzip file for a database of this size (orders + funnel events + logs)
  is typically a few hundred MB at most.

Copy it to the EC2 instance:

```bash
scp crosscoin-2026-12-10.sql.gz ubuntu@<EC2_PUBLIC_IP>:/tmp/
```

On the EC2 instance, import:

```bash
gunzip < /tmp/crosscoin-2026-12-10.sql.gz \
  | mysql -h 127.0.0.1 -u crosscoin_user -p crosscoin
```

Verify table count and the key tables:

```bash
mysql -h 127.0.0.1 -u crosscoin_user -p crosscoin -e "
  SELECT COUNT(*) AS tables FROM information_schema.tables
  WHERE table_schema='crosscoin';
  SELECT COUNT(*) AS orders FROM orders;
  SELECT COUNT(*) AS products FROM products;"
```

Import the one remaining data fix (FShip history → `order_shipments`, safe to
re-run):

```bash
cd /var/www/crosscoin/Backend
node scripts/migrateShipmentData.js
```

---

## 5. Backend `.env`

In `/var/www/crosscoin/Backend/.env`:

```ini
DB_HOST=127.0.0.1
DB_USER=crosscoin_user
DB_PASSWORD=<the password from step 2>
DB_DATABASE=crosscoin
DB_DIALECT=mysql
```

**Important:** `DB_HOST` must be `127.0.0.1`, not `localhost`. MySQL's
`localhost` uses the unix socket, and the user was created for `127.0.0.1`
(TCP). Using `localhost` produces an access-denied error that looks like a
wrong password.

---

## 6. Pool Sizing

The backend's connection pool (`Backend/config/db.js`) is env-tunable:

| Var | Default | Notes |
|---|---|---|
| `DB_POOL_MAX` | 10 | Hard cap on concurrent connections |
| `DB_POOL_MIN` | 0 | Idle connections drain fully |
| `DB_POOL_ACQUIRE` | 60000 | ms to wait for a free connection |
| `DB_POOL_IDLE` | 10000 | ms before an idle connection is dropped |

On this single-server layout there is exactly **one** backend process, so
the ceiling is `DB_POOL_MAX` itself. 10 is comfortable; MySQL's
`max_connections = 80` leaves room for cron jobs, admin sessions, backups,
and the migration scripts. Do not raise `DB_POOL_MAX` without raising
`max_connections` to match.

---

## 7. Schema on a Fresh Boot (idempotent migrations)

Production does **not** run `sequelize.sync` as a deploy step. Instead,
`Backend/index.js` runs a set of idempotent, `information_schema`-guarded
migrations on every boot before accepting requests (users.roles,
users.age_confirmed, funnel_events, consent_logs, and others). They are
no-ops once applied.

`Backend/scripts/setupDatabase.js` is the one-time setup script — run it only
on a brand-new empty database, never against the migrated production data:

```bash
cd /var/www/crosscoin/Backend
NODE_ENV=production node scripts/setupDatabase.js
```

After a data migration you skip it entirely; after a fresh install you run it
once, then set `ADMIN_SEED_EMAIL` / `ADMIN_SEED_PASSWORD` to create the first
admin, and blank them again.

---

## 8. Backup (overview)

Nightly dumps go to a lifecycle-managed S3 bucket. The full procedure,
crontab entry, retention and the restore runbook are in
**document 18 — Database Backup & Restore**. Nothing extra to configure at
MySQL level beyond the `mysqldump` user grant, which `crosscoin_user`'s
`ALL PRIVILEGES` already covers.

---

## Verification Checklist

- [ ] `sudo systemctl status mysql` shows active
- [ ] `mysql -h 127.0.0.1 -u crosscoin_user -p crosscoin` logs in
- [ ] `ss -tlnp | grep 3306` shows `127.0.0.1:3306` only — no `0.0.0.0`
- [ ] Security group has **no** inbound rule for 3306
- [ ] Table count and orders count match the source database
- [ ] `pm2 logs backend --lines 20` shows `Connection has been established successfully`
- [ ] Backend health endpoint returns 200 and the dashboard loads orders

---

## Troubleshooting

| Problem | Cause / Fix |
|---|---|
| `Access denied for user` with correct password | `DB_HOST=localhost` — change it to `127.0.0.1` |
| `ER_NOT_SUPPORTED_AUTH_MODE` | `mysql_native_password` needed: `ALTER USER 'crosscoin_user'@'127.0.0.1' IDENTIFIED WITH mysql_native_password BY '...';` |
| Import fails mid-dump | Usually `max_allowed_packet` — set `max_allowed_packet=64M` in my.cnf and re-import |
| Backend pool timeouts during cron | Temporary spike; ensure `DB_POOL_MAX` (10) < `max_connections` (80) and check slow.log |
| Wrong timestamps (±5:30) | `default_time_zone` not applied — restart MySQL after my.cnf change |
| Disk filling up | InnoDB data files grow, never shrink — check `du -sh /var/lib/mysql`, plan space for growth |

---

## Next Steps

→ **Document 06 — Redis Setup**
