# 08 — Dashboard (Next.js) Setup

## What This Covers

The admin dashboard is a Next.js app with a custom Express server (`server.js`)
running on port 3000. This document covers building, configuring, and starting it.

---

## 1. Install Dependencies

```bash
cd /var/www/crosscoin/Dashboard
npm install --production --no-audit
```

---

## 2. Environment File

```bash
cp /var/www/crosscoin/Dashboard/.env.example /var/www/crosscoin/Dashboard/.env.local 2>/dev/null || \
  touch /var/www/crosscoin/Dashboard/.env.local
nano /var/www/crosscoin/Dashboard/.env.local
```

Minimum required:

```ini
NODE_ENV=production
NEXT_PUBLIC_API_URL=https://api.crosscoin.in
```

---

## 3. Build the CSS

The dashboard has a custom CSS build step that must run before `next build`:

```bash
cd /var/www/crosscoin/Dashboard
node scripts/build-dashboard-css.mjs
```

---

## 4. Build Next.js

```bash
cd /var/www/crosscoin/Dashboard
node --max-old-space-size=4096 ./node_modules/next/dist/bin/next build
```

This takes a few minutes. It produces `.next/`.

---

## 5. Start with PM2

```bash
cd /var/www/crosscoin
pm2 start ecosystem.config.js --only dashboard
pm2 save
```

The ecosystem config runs `node server.js` with `NODE_ENV=production`. Verify:

```bash
pm2 logs dashboard --lines 20
```

Expected: `server listening on port 3000` or similar Next.js ready message.

---

## 6. Test

```bash
curl -I http://127.0.0.1:3000
# Expected: HTTP/1.1 200 OK
```

Nginx proxies `https://obzus.vercel.app` (or your admin domain) to this port.
See document 03 for the Nginx config.

---

## Verification Checklist

- [ ] `pm2 status` shows `dashboard` as `online`
- [ ] `curl -I http://127.0.0.1:3000` returns 200
- [ ] Admin dashboard loads in the browser over HTTPS

---

## Next Steps

→ **Document 09 — Crosscoin Storefront Setup**
