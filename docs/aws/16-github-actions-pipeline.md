# 16 — GitHub Actions Deploy Pipeline

## What This Covers

On AWS, the deploy pipeline changes from FTP + Vercel to SSH + rsync. This
document covers replacing the existing workflows with an EC2-based pipeline.

---

## Overview

| What | How |
|---|---|
| Backend | SSH → `git pull` → `npm install` → `pm2 reload` |
| Dashboard | SSH → `git pull` → `npm install` → `npm run build` → `pm2 reload` |
| Storefronts | SSH → `git pull` → `npm install` → `npm run build` → `pm2 reload` |
| Trigger | Push to `main` branch |

---

## 1. Create the Deploy Key on EC2

On the EC2 instance, generate a key pair the GitHub Action will use to SSH in:

```bash
ssh-keygen -t ed25519 -C "github-actions-deploy" -f ~/.ssh/deploy_key -N ""
cat ~/.ssh/deploy_key.pub >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
cat ~/.ssh/deploy_key
```

Copy the entire private key output (`-----BEGIN OPENSSH PRIVATE KEY-----` ...
`-----END OPENSSH PRIVATE KEY-----`).

---

## 2. Add the Key to GitHub

In the repo: **Settings → Secrets and variables → Actions → New repository secret**

| Secret name | Value |
|---|---|
| `EC2_HOST` | EC2 public IP or domain (e.g. `ec2-13-233-xx-xx.ap-south-1.compute.amazonaws.com`) |
| `EC2_USER` | `ubuntu` |
| `EC2_SSH_KEY` | The private key from step 1 |

---

## 3. The Deploy Workflow

Create `.github/workflows/deploy-ec2.yml`:

```yaml
name: Deploy to EC2

on:
  push:
    branches: [main]

concurrency:
  group: deploy-ec2
  cancel-in-progress: false

jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
          cache-dependency-path: Backend/package-lock.json
      - run: npm ci --no-audit --no-fund
        working-directory: Backend
      - run: npm test
        working-directory: Backend

  deploy:
    needs: test
    runs-on: ubuntu-latest
    timeout-minutes: 30

    steps:
      - name: Deploy to EC2
        uses: appleboy/ssh-action@v1.0.3
        with:
          host: ${{ secrets.EC2_HOST }}
          username: ${{ secrets.EC2_USER }}
          key: ${{ secrets.EC2_SSH_KEY }}
          script_stop: true
          script: |
            set -e
            cd /var/www/crosscoin
            git pull origin main

            # --- Backend ---
            cd Backend
            npm install --production --no-audit
            pm2 reload backend
            cd ..

            # --- Dashboard ---
            cd Dashboard
            npm install --no-audit
            node scripts/build-dashboard-css.mjs
            node --max-old-space-size=4096 ./node_modules/next/dist/bin/next build
            pm2 reload dashboard
            cd ..

            # --- Storefronts (build only the ones that changed) ---
            CHANGED=$(git diff --name-only HEAD~1 HEAD 2>/dev/null || echo "")

            rebuild() {
              local folder="$1" pm2name="$2" port="$3"
              if echo "$CHANGED" | grep -q "^$folder/"; then
                echo "→ Rebuilding $folder"
                cd /var/www/crosscoin/$folder
                npm install --no-audit
                npm run build
                pm2 reload $pm2name
                cd /var/www/crosscoin
              else
                echo "· $folder unchanged — skip"
              fi
            }

            rebuild Crosscoin crosscoin 3001
            rebuild Gripzus   gripzus   3002
            rebuild Knitwink  knitwink  3003
            rebuild Morbix    morbix    3004
            rebuild Soxbae    soxbae    3005
            rebuild Velmique  velmique  3006
            rebuild Velquira  velquira  3007

            pm2 save
            echo "✅ Deploy complete"
```

---

## 4. Test the Pipeline

Push a change to `main`. GitHub Actions should:

1. Run the backend test suite (gate)
2. SSH into EC2
3. Pull latest code
4. Rebuild and reload changed apps
5. Show `✅ Deploy complete`

Check the Actions tab: [https://github.com/Illusio-Designs/Cross-Coin/actions](https://github.com/Illusio-Designs/Cross-Coin/actions)

---

## 5. Disable the Old FTP Workflow

Once the EC2 pipeline is live, disable the old FTP workflow by renaming or
deleting `.github/workflows/backend-deploy-ftp.yml`. The Vercel storefront
workflow (`vercel-deploy-all.yml`) can also be disabled since the storefronts
now run on EC2.

---

## Verification Checklist

- [ ] `EC2_HOST`, `EC2_USER`, `EC2_SSH_KEY` secrets are set
- [ ] Deploy key is in `~/.ssh/authorized_keys` on EC2
- [ ] A push to `main` triggers the workflow and completes successfully
- [ ] `pm2 status` on EC2 shows all processes online after deploy

---

## Next Steps

→ **Document 17 — Zero-downtime Deployment**
