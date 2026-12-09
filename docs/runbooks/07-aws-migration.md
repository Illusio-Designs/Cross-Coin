# Runbook #7 — Move the backend from shared cPanel to AWS

**Goal:** run `api.crosscoin.in` and `admin-api.crosscoin.in` on AWS as **one
Node application** (one process serves both domains), with the
MySQL database and every uploaded image/video copied over, and with no
change to the code or to the image URLs already saved in the database.

---

## 1. What actually moves

| Piece | Today (cPanel) | On AWS |
|---|---|---|
| Store API (`Backend/`, `api.crosscoin.in`) | Passenger app in `/Backend/` | **One** app on EC2: Node 24 under PM2, behind Nginx |
| Admin API (same code, `APP_ROLE=admin`, `admin-api.crosscoin.in`) | Separate Passenger app in `/AdminBackend/` | **Same single app.** Nginx sends `admin-api.crosscoin.in` to it too; `/AdminBackend/` is not copied |
| MySQL database | cPanel MySQL | **RDS for MySQL 8** (or MySQL on the EC2 to save money) |
| Redis (Bull queues + cache) | cPanel Redis on port 35399 | Redis on the EC2 (or ElastiCache) |
| Uploaded files (`Backend/uploads/…`) | Server disk | EBS disk on the EC2 (`/srv/crosscoin/uploads`) |
| ImageKit images (`ik.imagekit.io`) | ImageKit | **No change.** They stay on ImageKit. |
| 7 storefronts + Dashboard | Vercel | **No change.** They stay on Vercel. |

**Why no code changes are needed:** saved image URLs are full links such as
`https://api.crosscoin.in/api/uploads/products/x.jpg`. If the domain stays the
same and the files sit in the same relative folders, every old link keeps
working after the move.

**Why one app is enough:** the admin API is the same code as the store API.
The only thing `APP_ROLE=admin` does is switch work *off* (scheduled jobs, the
checkout catalog warm-up). So the store app with no `APP_ROLE` already serves
every admin route. Nginx points both domains at it, so the Dashboard on Vercel
keeps calling `admin-api.crosscoin.in` and needs no change. The split existed
only because of cPanel's small per-app memory limit, which no longer applies.

Moving uploads to S3 is a separate, later step: `Backend/middleware/uploadMiddleware.js`
writes to disk with `multer.diskStorage`, so S3 would need a code change.

---

## 2. Suggested AWS setup (region `ap-south-1`, Mumbai)

- **EC2**: `t3.medium` (2 vCPU, 4 GB) is enough to start. Use Ubuntu 24.04 with
  a 30–50 GB gp3 disk. Attach an **Elastic IP** so the address never changes.
  `sharp` and `jsdom` need RAM; avoid `t3.micro`/`small`.
- **RDS MySQL 8.0**: `db.t4g.micro` or `small`, 20 GB gp3, automated backups
  for 7 days, **not publicly accessible**, in the same VPC.
- **Security groups**:
  - EC2: allow 80 and 443 from anywhere, and 22 from your office IP only.
  - RDS: allow 3306 **only from the EC2 security group**.
- **Redis**: `apt install redis-server`, bound to `127.0.0.1` with a password.
  This is the cheapest option; ElastiCache is the managed alternative.
- **Backups**: RDS automated backups, plus a daily EBS snapshot through Data
  Lifecycle Manager so the uploads are covered too.

Cheaper all-in-one option: **Lightsail** (4 GB instance) with MySQL on the
same box. The steps are the same; only the DB host changes.

---

## 3. Prepare the server (one time)

```bash
# On the EC2
sudo apt update && sudo apt install -y nginx redis-server mysql-client git build-essential
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt install -y nodejs
sudo npm i -g pm2
sudo mkdir -p /srv/crosscoin/uploads && sudo chown -R ubuntu:ubuntu /srv/crosscoin
git clone https://github.com/illusio-designs/cross-coin.git /srv/crosscoin/app
cd /srv/crosscoin/app/Backend && npm ci --omit=dev
```

Redis: in `/etc/redis/redis.conf`, set `requirepass <strong-password>` and keep
`bind 127.0.0.1`, then run `sudo systemctl restart redis`.

### Environment file (one only)

Copy the **live** settings of the **store** app from cPanel (`/Backend/.env`,
plus any variables set in cPanel → *Setup Node.js App*), not `.env.example`.
Put them in `/srv/crosscoin/app/Backend/.env`. Ignore `/AdminBackend/`:
its settings are a copy of these. Then change only these values:

```
DB_HOST=<rds-endpoint>.ap-south-1.rds.amazonaws.com
DB_USER=<new rds user>
DB_PASSWORD=<new rds password>
DB_POOL_MAX=20                 # cPanel's low connection cap no longer applies
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
REDIS_PASSWORD=<redis password>
REDIS_URL=redis://:<redis password>@127.0.0.1:6379/0
UPLOAD_PATH=/srv/crosscoin/uploads
PORT=5000
```

Do **not** set `APP_ROLE`. With no role, the app runs the scheduled jobs and
also serves the admin panel.

Keep `JWT_SECRET` and **especially `DATA_ENCRYPTION_KEY`** exactly as they are.
If `DATA_ENCRYPTION_KEY` changes, the encrypted customer data in the database
can no longer be read. Keep `CRON_TOKEN`, all Razorpay, iThink, WhatsApp,
MSG91 and ImageKit keys, and `EMAIL_USER`/`EMAIL_APP_PASSWORD` as well.

### PM2 (`/srv/crosscoin/ecosystem.config.js`)

```js
module.exports = { apps: [
  { name: 'crosscoin-api', cwd: '/srv/crosscoin/app/Backend', script: 'index.js',
    node_args: '--max-old-space-size=1536', instances: 1, exec_mode: 'fork',
    max_memory_restart: '1800M' },
]};
```

The app reads `Backend/.env` by itself. Keep `instances: 1` and do **not** use
cluster mode: the scheduled jobs run inside this process, and two copies would
send every WhatsApp message twice. The memory limit is higher than on cPanel
because this one process now carries both the store and admin traffic.

```bash
pm2 start /srv/crosscoin/ecosystem.config.js && pm2 save && pm2 startup
```

### Nginx + SSL

```nginx
# Both domains → the same single app on port 5000
server {
  server_name api.crosscoin.in admin-api.crosscoin.in;
  client_max_body_size 60m;          # product videos
  location / { proxy_pass http://127.0.0.1:5000; proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme; }
}
```

Use Certbot for SSL **after** DNS points to the EC2 (`sudo certbot --nginx -d
api.crosscoin.in -d admin-api.crosscoin.in`). Before that, test with your
`hosts` file or a temporary subdomain such as `aws-api.crosscoin.in`.

---

## 4. Migrate the data

### 4a. Database

On cPanel, use SSH if you have it (it is better than phpMyAdmin for large dumps):

```bash
mysqldump --single-transaction --quick --routines --triggers --events \
  --default-character-set=utf8mb4 --set-gtid-purged=OFF \
  -u <cpanel_db_user> -p <cpanel_db_name> | gzip > crosscoin.sql.gz
```

Without SSH, use cPanel → phpMyAdmin → Export → **Custom** with utf8mb4,
gzip, and "Add CREATE PROCEDURE/FUNCTION/EVENT" ticked.

On the EC2:

```bash
mysql -h <rds-endpoint> -u admin -p -e "CREATE DATABASE crosscoin CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
gunzip < crosscoin.sql.gz | mysql -h <rds-endpoint> -u admin -p crosscoin
```

Common fixes:
- **`DEFINER` errors** (RDS has no SUPER): strip them with
  `sed -E 's/DEFINER=`[^`]+`@`[^`]+`//g'` before importing.
- **Collation errors** if cPanel ran MariaDB: replace `utf8mb4_uca1400_ai_ci`
  with `utf8mb4_unicode_ci` in the dump.
- In the RDS parameter group, set `time_zone` to match cPanel
  (`SELECT @@time_zone, NOW();` on both), so order and cron times don't shift.

Check the import by comparing row counts on both sides:

```sql
SELECT table_name, table_rows FROM information_schema.tables
WHERE table_schema = DATABASE() ORDER BY table_name;
SELECT COUNT(*) FROM orders; SELECT COUNT(*) FROM users; SELECT COUNT(*) FROM products;
```

(`table_rows` is an estimate; compare the exact `COUNT(*)` for the key tables.)

### 4b. Images and uploads

The files are in `Backend/uploads/` on cPanel (subfolders `products`,
`categories`, `users`, `seo`, `slider`, `reviews`, `blogs`, …). The admin app
on cPanel saves into this same folder, so this one copy holds everything.

With SSH (best: it is resumable and only copies changes on later runs):

```bash
# from the EC2
rsync -avz --partial -e "ssh -p <cpanel-ssh-port>" \
  crosscoin@<cpanel-host>:Backend/uploads/ /srv/crosscoin/uploads/
```

Without SSH: in cPanel File Manager, compress `Backend/uploads` to a `.zip`,
download it, upload it to the EC2 with `scp`, and run
`unzip -d /srv/crosscoin/uploads`. You can also pull it from the EC2 with
`lftp -e "mirror --parallel=4 /Backend/uploads /srv/crosscoin/uploads; quit" -u crosscoin ftp.crosscoin.in`.

Check: `find /srv/crosscoin/uploads -type f | wc -l` should match the count
on cPanel (`find ~/Backend/uploads -type f | wc -l`).

ImageKit images need no action, because they never lived on cPanel.

---

## 5. Cut-over day

1. **Two days before:** lower the TTL of the `api` and `admin-api` DNS records
   to 300 s.
2. Do a full dress rehearsal: import the DB, rsync uploads, start PM2, and test
   via `aws-api.crosscoin.in` (login, product images, cart, a test order).
3. **At cut-over (low-traffic hour):**
   1. Stop writes on cPanel: stop both Node apps in cPanel → *Setup Node.js App*.
      Customers will briefly see errors, so a 10–20 minute window is best.
   2. Take a fresh `mysqldump`, then drop and re-import it on RDS.
   3. Run `rsync` again (it copies only new files).
   4. Run `pm2 restart crosscoin-api` on the EC2.
   5. Change the DNS `A` records for `api` and `admin-api` to the Elastic IP.
   6. Run `certbot --nginx …`.
4. **Smoke test:** `curl https://api.crosscoin.in/api/health`, `/api/health/db` and
   `/api/health/redis`, open each storefront, place a ₹1 or test prepaid order, upload a
   product image from the Dashboard, and confirm it shows on the storefront.
5. **Check third parties.** The URLs don't change, but check these:
   - Razorpay, iThink and Meta/WhatsApp webhooks are on the same domain, so
     they keep working. Watch their delivery logs for the first hour.
   - **IP allow-lists:** if iThink, MSG91, WhatsApp or any bank/payment panel
     whitelisted the cPanel server IP, add the new Elastic IP.
   - Point the uptime monitor and any external cron that hits `/api/cron/run`
     at the new server (the URL is the same, so normally nothing to do).
6. **Keep cPanel for 1–2 weeks** with the apps stopped, as a rollback. To
   roll back, point DNS back to the old IP.

### Do not break email
If your domain's email (MX) or `EMAIL_USER` SMTP is hosted on cPanel, change
**only** the `api` and `admin-api` records. Do not move the nameservers or the
root/`www`/`mail` records until email has its own home (Google Workspace, Zoho
or SES).

---

## 6. After the move

- **Deploys:** `.github/workflows/backend-deploy-ftp.yml` uploads by FTP to
  cPanel. Replace it with an SSH deploy: keep the `test` job, then on the EC2
  run `cd /srv/crosscoin/app && git pull && cd Backend && npm ci --omit=dev && pm2 restart crosscoin-api`.
  Store the SSH key in GitHub secrets. Disable the FTP workflow (including its
  `deploy-admin` job) after the cut-over, or it will keep deploying to the old server.
- **Dashboard → System → Server logs:** with one app, all traffic is recorded
  under "Store server", and the "Admin server" tab stays empty. That is expected.
- **Monitoring:** CloudWatch alarms on EC2 CPU, RDS CPU and free storage, and
  `pm2 install pm2-logrotate`.
- **Later (optional):** move uploads to S3 + CloudFront, and run cron jobs in
  their own worker so the API can scale to more than one instance.

## Rough monthly cost (ap-south-1, on-demand)

| Item | ≈ USD/month |
|---|---|
| EC2 t3.medium + 40 GB gp3 | 35 |
| RDS db.t4g.small + 20 GB | 30 |
| Elastic IP, snapshots, data transfer | 5–15 |
| **Total** | **~70–80** (about half with a 1-year Savings Plan; ~25 on Lightsail all-in-one) |
