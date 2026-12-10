# 12 — Morbix Storefront Setup

## What This Covers

Morbix is a Next.js storefront (App Router) running on port 3004.

---

## 1. Install Dependencies

```bash
cd /var/www/crosscoin/Morbix
npm install --production --no-audit
```

---

## 2. Environment File

```bash
nano /var/www/crosscoin/Morbix/.env.local
```

```ini
NODE_ENV=production
NEXT_PUBLIC_API_URL=https://api.crosscoin.in
NEXT_PUBLIC_BRAND_NAME=morbix
NEXT_PUBLIC_IMAGEKIT_URL_ENDPOINT=https://ik.imagekit.io/wp2oatzmf
NEXT_PUBLIC_RAZORPAY_KEY_ID=rzp_live_pBysvwx4mlXcuM
NEXT_PUBLIC_MAGIC_CHECKOUT_ENABLED=true
NEXT_PUBLIC_PREPAID_INSTANT_DISCOUNT_INR=0
NEXT_PUBLIC_SITE_URL=https://morbix.in
NEXT_PUBLIC_FRONTEND_URL=https://morbix.in
NEXT_PUBLIC_SITE_NAME=Morbix
```

---

## 3. Build

```bash
cd /var/www/crosscoin/Morbix
npm run build
```

---

## 4. Start with PM2

The ecosystem config uses `next start -p 3004` for Morbix.

```bash
cd /var/www/crosscoin
pm2 start ecosystem.config.js --only morbix
pm2 save
```

Verify:

```bash
pm2 logs morbix --lines 20
curl -I http://127.0.0.1:3004
```

---

## Verification Checklist

- [ ] `pm2 status` shows `morbix` as `online`
- [ ] `curl -I http://127.0.0.1:3004` returns 200
- [ ] [https://morbix.in](https://morbix.in) loads the storefront

---

## Next Steps

→ **Document 13 — Soxbae Storefront Setup**
