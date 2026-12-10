# 09 — Crosscoin Storefront Setup

## What This Covers

Crosscoin is a Next.js storefront with a custom `server.js`, running on port 3001.

---

## 1. Install Dependencies

```bash
cd /var/www/crosscoin/Crosscoin
npm install --production --no-audit
```

---

## 2. Environment File

```bash
nano /var/www/crosscoin/Crosscoin/.env.local
```

```ini
NODE_ENV=production
NEXT_PUBLIC_API_URL=https://api.crosscoin.in
NEXT_PUBLIC_BRAND_NAME=crosscoin
NEXT_PUBLIC_IMAGEKIT_URL_ENDPOINT=https://ik.imagekit.io/wp2oatzmf
NEXT_PUBLIC_RAZORPAY_KEY_ID=rzp_live_pBysvwx4mlXcuM
NEXT_PUBLIC_MAGIC_CHECKOUT_ENABLED=true
NEXT_PUBLIC_PREPAID_INSTANT_DISCOUNT_INR=0
NEXT_PUBLIC_SITE_URL=https://crosscoin.in
```

---

## 3. Build

```bash
cd /var/www/crosscoin/Crosscoin
node --max-old-space-size=4096 ./node_modules/next/dist/bin/next build
```

---

## 4. Start with PM2

```bash
cd /var/www/crosscoin
pm2 start ecosystem.config.js --only crosscoin
pm2 save
```

Verify:

```bash
pm2 logs crosscoin --lines 20
curl -I http://127.0.0.1:3001
# Expected: HTTP/1.1 200 OK
```

---

## Verification Checklist

- [ ] `pm2 status` shows `crosscoin` as `online`
- [ ] `curl -I http://127.0.0.1:3001` returns 200
- [ ] [https://crosscoin.in](https://crosscoin.in) loads the storefront

---

## Next Steps

→ **Document 10 — Gripzus Storefront Setup**
