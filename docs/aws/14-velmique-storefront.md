# 14 — Velmique Storefront Setup

## What This Covers

Velmique is a Next.js storefront (App Router) running on port 3006.

---

## 1. Install Dependencies

```bash
cd /var/www/crosscoin/Velmique
npm install --production --no-audit
```

---

## 2. Environment File

```bash
cp /var/www/crosscoin/Velmique/.env.example /var/www/crosscoin/Velmique/.env.local
nano /var/www/crosscoin/Velmique/.env.local
```

The `.env.example` is already filled with the correct values. Update these:

```ini
NODE_ENV=production
NEXT_PUBLIC_API_URL=https://api.crosscoin.in
NEXT_PUBLIC_BRAND_NAME=velmique
NEXT_PUBLIC_IMAGEKIT_URL_ENDPOINT=https://ik.imagekit.io/wp2oatzmf
NEXT_PUBLIC_RAZORPAY_KEY_ID=rzp_live_pBysvwx4mlXcuM
NEXT_PUBLIC_MAGIC_CHECKOUT_ENABLED=true
NEXT_PUBLIC_PREPAID_INSTANT_DISCOUNT_INR=0
NEXT_PUBLIC_SITE_URL=https://velmique.com
NEXT_PUBLIC_FRONTEND_URL=https://velmique.com
NEXT_PUBLIC_SITE_NAME=Velmique
```

---

## 3. Build

```bash
cd /var/www/crosscoin/Velmique
npm run build
```

---

## 4. Start with PM2

The ecosystem config uses `next start -p 3006` for Velmique.

```bash
cd /var/www/crosscoin
pm2 start ecosystem.config.js --only velmique
pm2 save
```

Verify:

```bash
pm2 logs velmique --lines 20
curl -I http://127.0.0.1:3006
```

---

## Verification Checklist

- [ ] `pm2 status` shows `velmique` as `online`
- [ ] `curl -I http://127.0.0.1:3006` returns 200
- [ ] [https://velmique.com](https://velmique.com) loads the storefront

---

## Next Steps

→ **Document 15 — Velquira Storefront Setup**
