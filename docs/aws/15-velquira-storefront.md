# 15 — Velquira Storefront Setup

## What This Covers

Velquira is a Next.js storefront (App Router) running on port 3007.

---

## 1. Install Dependencies

```bash
cd /var/www/crosscoin/Velquira
npm install --production --no-audit
```

---

## 2. Environment File

```bash
nano /var/www/crosscoin/Velquira/.env.local
```

```ini
NODE_ENV=production
NEXT_PUBLIC_API_URL=https://api.crosscoin.in
NEXT_PUBLIC_BRAND_NAME=velquira
NEXT_PUBLIC_IMAGEKIT_URL_ENDPOINT=https://ik.imagekit.io/wp2oatzmf
NEXT_PUBLIC_RAZORPAY_KEY_ID=rzp_live_pBysvwx4mlXcuM
NEXT_PUBLIC_MAGIC_CHECKOUT_ENABLED=true
NEXT_PUBLIC_PREPAID_INSTANT_DISCOUNT_INR=0
NEXT_PUBLIC_SITE_URL=https://velquira.com
NEXT_PUBLIC_FRONTEND_URL=https://velquira.com
NEXT_PUBLIC_SITE_NAME=Velquira
```

---

## 3. Build

```bash
cd /var/www/crosscoin/Velquira
npm run build
```

---

## 4. Start with PM2

The ecosystem config uses `next start -p 3007` for Velquira.

```bash
cd /var/www/crosscoin
pm2 start ecosystem.config.js --only velquira
pm2 save
```

Verify:

```bash
pm2 logs velquira --lines 20
curl -I http://127.0.0.1:3007
```

---

## Verification Checklist

- [ ] `pm2 status` shows `velquira` as `online`
- [ ] `curl -I http://127.0.0.1:3007` returns 200
- [ ] [https://velquira.com](https://velquira.com) loads the storefront

---

## Next Steps

→ **Document 16 — GitHub Actions Deploy Pipeline**
