# 01 — Architecture Overview

## What This Is

This document describes the full system architecture for the Cross-Coin platform
as it runs on a single AWS EC2 instance. Everything — the API backend, the admin
dashboard, all brand storefronts, the job queue, and the cache — runs on one server.
External managed services (MySQL database, Redis, image storage) are connected over
the network.

---

## System Components

### One EC2 Instance Runs All of This

```
EC2 Instance (Ubuntu)
│
├── Nginx (port 80 / 443)          ← handles all inbound HTTPS, routes by domain
│   ├── api.crosscoin.in           → Backend :5000
│   ├── obzus.vercel.app (or own)  → Dashboard :3000
│   ├── crosscoin.in               → Crosscoin storefront :3001
│   ├── gripzus.com                → Gripzus :3002
│   ├── knitwink.com               → Knitwink :3003
│   ├── morbixsocks.com            → Morbix :3004
│   ├── soxbaesocks.com            → Soxbae :3005
│   ├── velmique.com               → Velmique :3006
│   └── velquira.in                → Velquira :3007
│
├── PM2 (process manager)          ← keeps all Node processes alive, restarts on crash
│   ├── backend       :5000        Express API
│   ├── dashboard     :3000        Next.js admin dashboard
│   ├── crosscoin     :3001        Next.js storefront
│   ├── gripzus       :3002        Next.js storefront
│   ├── knitwink      :3003        Next.js storefront
│   ├── morbix        :3004        Next.js storefront
│   ├── soxbae        :3005        Next.js storefront
│   ├── velmique      :3006        Next.js storefront
│   └── velquira      :3007        Next.js storefront
│
├── Redis (on-instance, port 35399)
│   ├── Stock reservations (10-min TTL keys)
│   ├── Bull job queues (3 queues: once, retry, notifications)
│   ├── Checkout session store (Razorpay order → reservation mapping)
│   └── Distributed cron locks (prevent duplicate job runs)
│
└── MySQL (RDS or on-instance, port 3306)
    └── crosscoin database (all brands, all orders, all data)
```

### External Services (not on EC2)

| Service | Used For |
|---|---|
| **Razorpay** | Prepaid payment processing, webhooks |
| **ImageKit** | Product image CDN and transforms |
| **MSG91** | WhatsApp Business API (order messages, broadcasts) |
| **iThink Logistics** | Courier booking, AWB assignment, tracking |
| **Meta (Facebook) API** | Ad spend sync, Pixel events |
| **Google Analytics 4** | Purchase events, storefront analytics |
| **Sentry** | Error tracking (backend + storefronts) |
| **S3** (optional) | Database backup storage |

---

## Applications

### Backend (Express.js)
- **Port:** 5000
- **Entry point:** `Backend/index.js`
- **Start command:** `node --max-old-space-size=384 index.js`
- **What it does:**
  - REST API for all storefronts and the admin dashboard
  - Razorpay webhook handler (payment capture → order creation)
  - iThink webhook handler (shipment status updates)
  - WhatsApp webhook handler (inbound messages, delivery receipts)
  - Bull job queue workers (shipping sync, WhatsApp messages, cart recovery)
  - 22 scheduled cron jobs (see Cron Jobs section below)

### Admin Dashboard (Next.js)
- **Port:** 3000
- **Start command:** `node server.js` (custom Next.js server)
- **What it does:** Staff-facing order management, shipping, reports, settings

### Storefronts (Next.js — one per brand)

| App | Port | Brand |
|---|---|---|
| Crosscoin | 3001 | crosscoin.in |
| Gripzus | 3002 | gripzus.com |
| Knitwink | 3003 | knitwink.com |
| Morbix | 3004 | morbixsocks.com |
| Soxbae | 3005 | soxbaesocks.com |
| Velmique | 3006 | velmique.com |
| Velquira | 3007 | velquira.in |

Each storefront is a standalone Next.js app with its own `package.json`, `.env.local`,
and `next start` process. They all call the same Backend API.

---

## Data Flow

### Customer places a prepaid order
```
Browser → Storefront (Next.js)
       → POST /api/checkout/initiate (Backend)
           → Reserve stock in Redis
           → Create Razorpay order
       → Customer pays on Razorpay
       → Razorpay webhook → POST /api/payments/webhook (Backend)
           → Verify signature
           → Create order in MySQL
           → Release Redis reservation
           → Enqueue shipping sync (Bull queue)
       → Bull worker → iThink API → AWB assigned
       → WhatsApp confirmation sent via MSG91
```

### Customer places a COD order
```
Browser → Storefront (Next.js)
       → POST /api/orders (Backend)
           → Validate stock
           → Create order in MySQL (status: awaiting_confirmation)
           → Deduct stock
       → Admin confirms order in Dashboard
       → Shipping sync → iThink → AWB assigned
       → WhatsApp confirmation sent
```

### Courier status update
```
iThink → POST /api/webhooks/shipping (Backend)
       → Deduplicate event
       → Update order status in MySQL
       → Send WhatsApp delivery notification (MSG91)
```

---

## Cron Jobs (22 total — all run inside the Backend process)

| Job | Schedule (IST) | What It Does |
|---|---|---|
| `shipping-status-refresh` | 6 am & 6 pm | Polls iThink for tracking updates on all in-transit orders |
| `pickup-batch` | 11 am, retry 3 pm | Books courier for orders held for the daily pickup window |
| `abandoned-checkout` | Every 5 min | Sends WhatsApp recovery to customers who didn't complete checkout |
| `payment-reconciliation` | Daily 3 am | Finds paid Razorpay payments with no matching order and creates them |
| `shiprocket-refunds` | Every 5 min | Confirms pending refunds have settled at Razorpay |
| `prepaid-recovery` | Every minute | Recovers prepaid orders where webhook/callback was missed |
| `prepaid-confirmation` | Every minute | Sends WhatsApp order confirmation for newly confirmed prepaid orders |
| `stale-cleanup` | Every 30 min | Cancels online orders unpaid for more than 30 minutes |
| `product-alerts` | Every 30 min, 9 am–9 pm | Back-in-stock and price-drop WhatsApp alerts |
| `wa-message-work` | Every minute | Processes pending outbound WhatsApp messages and inbound replies |
| `wa-broadcasts` | Every 5 min, 10 am–8 pm | Sends scheduled WhatsApp broadcast batches |
| `winback` | Daily 11 am | Win-back offers to lapsed customers |
| `review-request` | Daily 10 am | Review request to customers delivered 3 days ago |
| `upsell` | Daily 3 pm | After-delivery product suggestions |
| `loyalty-expiry` | Daily 2 am | Expires unused loyalty points past their expiry date |
| `badge-refresh` | Daily 2:30 am | Refreshes "New", "Trending" etc. product badges |
| `reservation-cleanup` | Every 5 min | Frees stuck Redis stock reservations from abandoned checkouts |
| `data-retention` | Daily 4 am | Deletes old guest data per privacy policy |
| `meta-ads-sync` | Every 3 hours | Syncs Meta ad spend and wallet balance |
| `server-watch` | Every 10 min | Checks server health metrics, sends alerts on threshold breach |
| `server-watch-daily` | Daily 9 am | Sends daily server summary report |
| `abandoned-cart` | Hourly | Sends WhatsApp nudge for saved carts not checked out |

**How the queue works:**
- `mode: inline` jobs run directly on the cron tick in the main process.
- `mode: queue` jobs drop a message onto a Bull queue; a worker picks it up
  one-at-a-time (concurrency 1). This prevents overlapping runs for heavy jobs.
- All jobs use a Redis distributed lock (`jobrun:lock:<key>`) so if two
  processes are running (e.g. during a deploy), only one runs the job.

---

## Port Map Summary

| Port | Process |
|---|---|
| 80 / 443 | Nginx (public, all traffic enters here) |
| 5000 | Backend Express API |
| 3000 | Admin Dashboard |
| 3001 | Crosscoin storefront |
| 3002 | Gripzus storefront |
| 3003 | Knitwink storefront |
| 3004 | Morbix storefront |
| 3005 | Soxbae storefront |
| 3006 | Velmique storefront |
| 3007 | Velquira storefront |
| 3306 | MySQL (not public — firewall blocked) |
| 35399 | Redis (not public — firewall blocked) |

---

## Document Index

| # | Document | Status |
|---|---|---|
| 01 | Architecture Overview | ✅ This document |
| 02 | EC2 Instance Setup | — |
| 03 | Nginx Configuration | — |
| 04 | PM2 Process Manager | — |
| 05 | MySQL Setup | — |
| 06 | Redis Setup | — |
| 07 | Backend Deployment | — |
| 08 | Dashboard Deployment | — |
| 09–15 | Storefront Deployments (one per brand) | — |
| 16 | GitHub Actions CI/CD Pipeline | — |
| 17 | Zero-Downtime Deployment | — |
| 18 | Database Backup & Restore | — |
| 19 | SSL Certificate Setup & Renewal | — |
| 20 | Monitoring & Alerts | — |
| 21 | Cron Jobs Reference | — |
