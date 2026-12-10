# 17 — Zero-downtime Deployment

## What This Covers

How to deploy code to EC2 without dropping live requests.

---

## The Pattern

```
git pull → npm install → next build → pm2 reload
```

`pm2 reload` does a rolling restart: PM2 starts the new process, waits for it
to become ready (listen on its port), then stops the old one. Requests in
flight on the old process finish; new requests go to the new one. There is no
gap.

`pm2 restart` kills the old process first — a brief downtime while the new one
starts. Only use `restart` for:
- Picking up a new `.env` value (reload keeps the old environment)
- A process stuck in an error loop

---

## Backend Deploy (zero-downtime)

```bash
cd /var/www/crosscoin/Backend
git pull origin main
npm install --production --no-audit
pm2 reload backend
```

The backend is a fork-mode single process, so `pm2 reload` gracefully replaces
it. Express drains in-flight requests before exiting (Node's `server.close()`
is called on `SIGINT` in `index.js`).

---

## Storefront Deploy (zero-downtime)

Next.js storefronts require a build step before reload. Build into `.next/`
while the old process still serves:

```bash
cd /var/www/crosscoin/Crosscoin
git pull origin main
npm install --no-audit
npm run build          # builds into .next/ — old process still running
pm2 reload crosscoin   # new process starts, reads the new .next/
```

The old process serves requests until the new one is ready. The `.next/` swap
is atomic: Next.js writes to a temp directory and renames it.

Repeat the same pattern for each storefront that changed.

---

## Dashboard Deploy

```bash
cd /var/www/crosscoin/Dashboard
git pull origin main
npm install --no-audit
node scripts/build-dashboard-css.mjs
node --max-old-space-size=4096 ./node_modules/next/dist/bin/next build
pm2 reload dashboard
```

---

## After a `.env` Change

Environment variables are loaded at process start and not re-read during
reload. After changing `.env`:

```bash
pm2 restart backend   # hard restart — brief downtime acceptable for a config change
```

Do this during low-traffic hours (3–6 AM IST).

---

## Rollback

If a deploy breaks something:

```bash
cd /var/www/crosscoin
git log --oneline -5           # find the last good commit hash
git checkout <commit-hash> -- Backend/   # or the specific folder
cd Backend
npm install --production --no-audit
pm2 reload backend
```

For a full rollback:

```bash
git reset --hard <commit-hash>   # only if nobody else is working on the repo
pm2 reload all
```

---

## Verification Checklist

- [ ] `pm2 reload` completes without `pm2 status` showing `errored`
- [ ] `/api/health` returns 200 after backend reload
- [ ] Storefronts load in browser after Next.js reload
- [ ] `pm2 logs <name> --lines 20` shows the new build timestamp / git sha
- [ ] `curl http://127.0.0.1:5000/api/health | grep sha` matches the latest commit

---

## Next Steps

→ **Document 18 — Database Backup & Restore**
