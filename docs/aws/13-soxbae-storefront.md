# 13 — Soxbae Storefront Setup

## What This Covers

Soxbae is a Next.js storefront (App Router) running on port 3005.

---

## 1. Install Dependencies

```bash
cd /var/www/crosscoin/Soxbae
npm install --production --no-audit
```

---

## 2. Environment File

```bash
nano /var/www/crosscoin/Soxbae/.env.local
```

```ini
NODE_ENV=production
NEXT_PUBLIC_API_URL=https://api.crosscoin.in
NEXT_PUBLIC_BRAND_NAME=soxbae
NEXT_PUBLIC_IMAGEKIT_URL_ENDPOINT=https://ik.imagekit.io/wp2oatzmf
NEXT_PUBLIC_RAZORPAY_KEY_ID=rzp_live_pBysvwx4mlXcuM
NEXT_PUBLIC_MAGIC_CHECKOUT_ENABLED=true
NEXT_PUBLIC_PREPAID_INSTANT_DISCOUNT_INR=0
NEXT_PUBLIC_SITE_URL=https://soxbae.com
NEXT_PUBLIC_FRONTEND_URL=https://soxbae.com
NEXT_PUBLIC_SITE_NAME=Soxbae
```

---

## 3. Build

```bash
cd /var/www/crosscoin/Soxbae
npm run build
```

---

## 4. Start with PM2

The ecosystem config uses `next start -p 3005` for Soxbae.

```bash
cd /var/www/crosscoin
pm2 start ecosystem.config.js --only soxbae
pm2 save
```

Verify:

```bash
pm2 logs soxbae --lines 20
curl -I http://127.0.0.1:3005
```

---

## Verification Checklist

- [ ] `pm2 status` shows `soxbae` as `online`
- [ ] `curl -I http://127.0.0.1:3005` returns 200
- [ ] [https://soxbae.com](https://soxbae.com) loads the storefront

---

## Next Steps

→ **Document 14 — Velmique Storefront Setup**
