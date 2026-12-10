# 10 — Gripzus Storefront Setup

## What This Covers

Gripzus is a Next.js storefront (Pages Router) running on port 3002.

---

## 1. Install Dependencies

```bash
cd /var/www/crosscoin/Gripzus
npm install --production --no-audit
```

---

## 2. Environment File

```bash
nano /var/www/crosscoin/Gripzus/.env.local
```

```ini
NODE_ENV=production
NEXT_PUBLIC_API_URL=https://api.crosscoin.in
NEXT_PUBLIC_BRAND_NAME=gripzus
NEXT_PUBLIC_IMAGEKIT_URL_ENDPOINT=https://ik.imagekit.io/wp2oatzmf
NEXT_PUBLIC_RAZORPAY_KEY_ID=rzp_live_pBysvwx4mlXcuM
NEXT_PUBLIC_MAGIC_CHECKOUT_ENABLED=true
NEXT_PUBLIC_PREPAID_INSTANT_DISCOUNT_INR=0
NEXT_PUBLIC_SITE_URL=https://gripzus.com
NEXT_PUBLIC_FRONTEND_URL=https://gripzus.com
NEXT_PUBLIC_SITE_NAME=Gripzus
```

---

## 3. Build

```bash
cd /var/www/crosscoin/Gripzus
npm run build
```

---

## 4. Start with PM2

The ecosystem config uses `next start -p 3002` for Gripzus. Start it:

```bash
cd /var/www/crosscoin
pm2 start ecosystem.config.js --only gripzus
pm2 save
```

Verify:

```bash
pm2 logs gripzus --lines 20
curl -I http://127.0.0.1:3002
# Expected: HTTP/1.1 200 OK
```

---

## Verification Checklist

- [ ] `pm2 status` shows `gripzus` as `online`
- [ ] `curl -I http://127.0.0.1:3002` returns 200
- [ ] [https://gripzus.com](https://gripzus.com) loads the storefront

---

## Next Steps

→ **Document 11 — Knitwink Storefront Setup**
