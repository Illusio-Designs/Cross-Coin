# 21 — Cron Jobs Reference

## What This Covers

All 21 scheduled jobs in the backend. They start automatically with the backend
process — no extra setup required. Every job runs through `runLogged()`, which:

- Takes a Redis-backed per-job lock (no overlap between runs)
- Times the run
- Records the result in the `job_runs` table
- Shows live status on the Dashboard's **System Health** page

The lock is in Redis. If Redis is unavailable, the lock falls back to in-process
(works for a single-process setup on EC2, but provides no protection if you
ever run two backend instances).

---

## Mode Glossary

| Mode | Meaning |
|---|---|
| `inline` | Runs directly in the backend process on the cron tick |
| `queue (once)` | Tick enqueues a Bull job; worker runs it once, no retries. Deduped by minute-slot so a second instance's tick doesn't double-run. |
| `queue (retry)` | Tick enqueues a Bull job; worker retries up to 5 times with exponential backoff (5s → 25s → 2m → 10m → 50m) |

Both queue modes fall back to inline if Redis (and therefore Bull) is unavailable.

---

## Job Registry

| # | Key | Name | Schedule (IST) | Mode | Lock | Notes |
|---|---|---|---|---|---|---|
| 1 | `shipping-status-refresh` | Courier status refresh | 6 AM & 6 PM | queue/retry | 60 min | Fallback for courier webhooks. Checks shipments not updated in the last 2 hours. |
| 2 | `pickup-batch` | Courier booking batch | 11 AM & 3 PM | inline | 30 min | Books orders whose `pickup_hold_until` date has arrived. Re-holds to next allowed pickup day if the schedule blocks it. |
| 3 | `abandoned-checkout` | Abandoned cart & checkout messages | Every 5 min (checkout) · Hourly (saved carts) | queue/once | 30 min | Sends WhatsApp to users who abandoned checkout. Requires `abandoned_cart` automation ON. Gate: cart rules (quiet hours, minimum value, recently messaged, already ordered). |
| 4 | `payment-reconciliation` | Payment reconciliation | Daily 3 AM | inline | 30 min | Checks Razorpay for payments captured but no order yet created. Uses Bull queue in queue mode; falls back to inline. |
| 5 | `shiprocket-refunds` | Payment gateway refund confirmation | Every 5 min | inline | 30 min | Checks Razorpay for pending refunds and marks them complete in the DB. |
| 6 | `prepaid-recovery` | Missing prepaid order recovery | Every minute | inline | 10 min | Recovers orders where Razorpay captured the payment but the order was never created (checkout crash, duplicate tab, etc.). Sends WhatsApp confirmation on recovery. |
| 7 | `prepaid-confirmation` | Prepaid WhatsApp confirmation | Every minute | inline | 30 min | Sends the WhatsApp order confirmation for prepaid orders that haven't been confirmed yet. |
| 8 | `stale-cleanup` | Unpaid online order cleanup | Every 30 min (:10 & :40) | queue/once | 30 min | Cancels online-payment orders that are still pending/failed after 30 minutes. Frees the reserved stock. |
| 9 | `product-alerts` | Back in stock / price drop | Every 30 min, 9 AM–9 PM | queue/once | 30 min | Sends WhatsApp to users who requested back-in-stock or price-drop alerts. Requires automations ON. |
| 10 | `wa-message-work` | Pending WhatsApp messages & replies | Every minute | inline | 30 min | Processes the WhatsApp message queue — sends pending messages, handles incoming replies, routes to agents. |
| 11 | `wa-broadcasts` | WhatsApp broadcasts | Every 5 min, 10 AM–8 PM | queue/once | 30 min | Runs scheduled or paused broadcasts, resumes interrupted ones. Requires a live broadcast in the queue. |
| 12 | `winback` | Win-back offers | Daily 11 AM | queue/once | 30 min | Sends a win-back coupon to customers who haven't ordered in a configured window. `oncePerDay` guard. Requires `win_back` automation ON + a live coupon. |
| 13 | `review-request` | Review requests | Daily 10 AM | queue/once | 30 min | Sends a WhatsApp review request 3 days after delivery. Requires `review_request` automation ON. |
| 14 | `upsell` | After-delivery suggestions | Daily 3 PM | queue/once | 30 min | Sends product suggestions 1 day after delivery. Requires `upsell` automation ON. |
| 15 | `loyalty-expiry` | Loyalty points expiry | Daily 2 AM | queue/retry | 30 min | Expires unused loyalty points past their expiry date. |
| 16 | `badge-refresh` | Product badges refresh | Daily 2:30 AM | inline | 30 min | Refreshes "New", "Trending", "Bestseller" badges on products. |
| 17 | `reservation-cleanup` | Stuck stock-hold cleanup | Every 5 min | inline | 30 min | Releases stock reservations older than 15 minutes that were never converted to an order. |
| 18 | `data-retention` | Old data cleanup (privacy) | Daily 4 AM | inline | 30 min | Deletes data older than retention limits (DPDP compliance). |
| 19 | `meta-ads-sync` | Meta ad spend sync | Every 3 hours (:25) | inline | 30 min | Fetches current ad spend from Meta API and updates brand wallet snapshots. Requires a connected Meta token. |
| 20 | `server-watch` | Server Watch alerts | Every 10 min | inline | 8 min | Checks CPU, memory, disk, and PM2 process health. Sends a Telegram alert if thresholds are breached. |
| 21 | `server-watch-daily` | Server daily summary | Daily 9 AM | inline | 20 min | Sends a daily system summary via Telegram. Requires daily summary enabled in Server Logs. `oncePerDay` guard. |

---

## Viewing Job History

On the Dashboard, go to **System Health** → the jobs table shows each job's
last run time, status, duration, and summary. "Run now" triggers a job
immediately through the same `runLogged()` path.

From the CLI:

```bash
# See the last 20 runs of a specific job in the DB
mysql -h 127.0.0.1 -u crosscoin_user -p crosscoin \
  -e "SELECT job_key, status, started_at, duration_ms, summary FROM job_runs \
      WHERE job_key='shipping-status-refresh' ORDER BY started_at DESC LIMIT 20;"
```

---

## Disabling a Job

To disable a job without changing code, stop the backend and comment out the
job entry in `Backend/config/cronJobs.js`, then reload:

```bash
pm2 reload backend
```

The job can also be disabled from the Dashboard by turning off its related
WhatsApp automation (for the customer-messaging jobs).

---

## Adding a New Job

1. Write the job function in `Backend/config/cronJobs.js` (or import it).
2. Add an entry to the `JOBS` array with key, name, schedule, cron, tz, mode.
3. If `mode: 'queue'`, add a `registerProcessor` call in `initializeCronJobs`.
4. `pm2 reload backend`.
5. It appears on the System Health page immediately.

---

## End of Documentation

All 21 documents complete. For the migration order, follow:

```
01 Architecture → 02 EC2 → 03 Nginx → 04 PM2 →
05 MySQL → 06 Redis → 07 Backend → 08-15 Storefronts →
16 CI/CD → 17 Zero-downtime → 18 Backups → 19 SSL → 20 Monitoring → 21 Crons
```
