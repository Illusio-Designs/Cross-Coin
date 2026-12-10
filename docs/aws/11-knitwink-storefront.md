# 11 — Knitwink Storefront Setup

## What This Covers

Knitwink is a Next.js storefront (App Router) running on port 3003.

---

## 1. Install Dependencies

```bash
cd /var/www/crosscoin/Knitwink
npm install --production --no-audit
```

---

## 2. Environment File

```bash
nano /var/www/crosscoin/Knitwink/.env.local
```

```ini
NODE_ENV=production
NEXT_PUBLIC_API_URL=https://api.crosscoin.in
NEXT_PUBLIC_BRAND_NAME=knitwink
NEXT_PUBLIC_IMAGEKIT_URL_ENDPOINT=https://ik.imagekit.io/wp2oatzmf
NEXT_PUBLIC_RAZORPAY_KEY_ID=rzp_live_pBysvwx4mlXcuM
NEXT_PUBLIC_MAGIC_CHECKOUT_ENABLED=true
NEXT_PUBLIC_PREPAID_INSTANT_DISCOUNT_INR=0
NEXT_PUBLIC_SITE_URL=https://knitwink.com
NEXT_PUBLIC_FRONTEND_URL=https://knitwink.com
NEXT_PUBLIC_SITE_NAME=Knitwink
```

---

## 3. Build

```bash
cd /var/www/crosscoin/Knitwink
npm run build
```

---

## 4. Start with PM2

The ecosystem config uses `next start -p 3003` for Knitwink.

```bash
cd /var/www/crosscoin
pm2 start ecosystem.config.js --only knitwink
pm2 save
```

Verify:

```bash
pm2 logs knitwink --lines 20
curl -I http://127.0.0.1:3003
```

---

## Verification Checklist

- [ ] `pm2 status` shows `knitwink` as `online`
- [ ] `curl -I http://127.0.0.1:3003` returns 200
- [ ] [https://knitwink.com](https://knitwink.com) loads the storefront

---

## Next Steps

→ **Document 12 — Morbix Storefront Setup**
