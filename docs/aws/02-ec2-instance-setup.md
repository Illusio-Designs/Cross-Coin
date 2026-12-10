# 02 — EC2 Instance Setup

## What This Covers

Launching and configuring the EC2 instance that runs the entire platform —
OS, security groups, Node.js, swap memory, and directory structure.
Do this once before deploying any application.

---

## 1. Launch the EC2 Instance

### In the AWS Console → EC2 → Launch Instance

| Field | Value |
|---|---|
| **Name** | `crosscoin-prod` |
| **AMI** | Ubuntu Server 24.04 LTS (64-bit x86) |
| **Instance type** | `t3.medium` (2 vCPU, 4 GB RAM) |
| **Key pair** | Create a new key pair → `crosscoin-prod.pem` → download and store safely |
| **Storage** | 30 GB gp3 SSD (increase to 50 GB if storing media locally) |

### Network settings (same panel)

- **VPC:** default (or your own)
- **Subnet:** any public subnet
- **Auto-assign public IP:** Enable
- **Security group:** Create new — name it `crosscoin-prod-sg`

### Security group inbound rules

| Type | Port | Source | Purpose |
|---|---|---|---|
| SSH | 22 | Your IP only (e.g. `203.0.113.5/32`) | Admin access |
| HTTP | 80 | 0.0.0.0/0 | Let's Encrypt + HTTP redirect |
| HTTPS | 443 | 0.0.0.0/0 | All web traffic |

> **Important:** Do not open ports 3000–3007, 5000, 3306, or 35399 to the
> internet. All traffic enters through Nginx on 443.

Click **Launch Instance**.

---

## 2. Connect to the Instance

```bash
# On your local machine — set key permissions
chmod 400 ~/Downloads/crosscoin-prod.pem

# Connect (replace with your actual public IP from the EC2 console)
ssh -i ~/Downloads/crosscoin-prod.pem ubuntu@<EC2_PUBLIC_IP>
```

---

## 3. System Update

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl wget unzip build-essential
```

---

## 4. Add Swap Memory

The instance has 4 GB RAM. Adding 2 GB swap prevents the Node processes from
being killed under peak load (order bursts, cron jobs running simultaneously).

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile

# Make it persist across reboots
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab

# Tune swappiness (use swap only when RAM is very low)
echo 'vm.swappiness=10' | sudo tee -a /etc/sysctl.conf
sudo sysctl -p
```

Verify:
```bash
free -h
# Should show Swap: 2.0G
```

---

## 5. Install Node.js (via nvm)

Using nvm allows upgrading Node without breaking running apps.

```bash
# Install nvm
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash

# Load nvm in current shell
export NVM_DIR="$HOME/.nvm"
source "$NVM_DIR/nvm.sh"

# Install Node.js LTS (20.x)
nvm install 20
nvm use 20
nvm alias default 20

# Verify
node -v   # v20.x.x
npm -v    # 10.x.x
```

Add nvm to `.bashrc` so it loads on every login:
```bash
echo 'export NVM_DIR="$HOME/.nvm"' >> ~/.bashrc
echo '[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"' >> ~/.bashrc
source ~/.bashrc
```

---

## 6. Install PM2

PM2 manages all Node processes, restarts them on crash, and starts them
automatically after a server reboot.

```bash
npm install -g pm2

# Configure PM2 to start on reboot
pm2 startup
# This prints a command — copy and run it, e.g.:
# sudo env PATH=$PATH:/home/ubuntu/.nvm/versions/node/v20.x.x/bin pm2 startup systemd -u ubuntu --hp /home/ubuntu
```

Run the exact command it prints (it includes your Node path), then:
```bash
# Verify startup is registered
pm2 status   # empty list is fine at this stage
```

---

## 7. Install Nginx

```bash
sudo apt install -y nginx
sudo systemctl enable nginx
sudo systemctl start nginx

# Verify it is running
sudo systemctl status nginx
# Check you see a default page at http://<EC2_PUBLIC_IP>
```

---

## 8. Install Certbot (SSL)

```bash
sudo apt install -y certbot python3-certbot-nginx
```

(Certificates are issued in document 19 — SSL Setup, after DNS is pointed to this server.)

---

## 9. Set Up the Application Directory

```bash
# Create a directory for the app code
sudo mkdir -p /var/www/crosscoin
sudo chown ubuntu:ubuntu /var/www/crosscoin

# This is where all app code will live:
# /var/www/crosscoin/Backend
# /var/www/crosscoin/Dashboard
# /var/www/crosscoin/Crosscoin
# /var/www/crosscoin/Gripzus
# ... etc
```

---

## 10. Install MySQL Client (if using RDS)

If your MySQL is on RDS, install only the client tools (no local server):

```bash
sudo apt install -y mysql-client
```

Test the connection once RDS is ready:
```bash
mysql -h <RDS_ENDPOINT> -u crosscoin_user -p crosscoin
```

If running MySQL locally on the instance instead, see document 05 — MySQL Setup.

---

## 11. Install Redis

```bash
sudo apt install -y redis-server

# Edit Redis config
sudo nano /etc/redis/redis.conf
```

Change these lines in the config:
```
# Bind to localhost only (never expose to internet)
bind 127.0.0.1

# Set a password (use a strong random string)
requirepass YOUR_REDIS_PASSWORD_HERE

# Change port to match the app's config
port 35399

# Enable persistence (AOF) so queue jobs survive a restart
appendonly yes
appendfsync everysec
```

Save and restart:
```bash
sudo systemctl enable redis-server
sudo systemctl restart redis-server

# Verify
redis-cli -p 35399 -a YOUR_REDIS_PASSWORD_HERE ping
# Should respond: PONG
```

---

## 12. Clone the Repository

```bash
cd /var/www/crosscoin

# Clone via HTTPS (or SSH if you set up a deploy key)
git clone https://github.com/Illusio-Designs/Cross-Coin.git .
```

If using SSH deploy key:
```bash
# Generate a deploy key on the server
ssh-keygen -t ed25519 -C "ec2-crosscoin-deploy" -f ~/.ssh/deploy_key -N ""

# Print the public key — add it in GitHub → repo → Settings → Deploy Keys
cat ~/.ssh/deploy_key.pub

# Configure SSH to use it for GitHub
cat >> ~/.ssh/config << EOF
Host github.com
  IdentityFile ~/.ssh/deploy_key
  StrictHostKeyChecking no
EOF

# Clone
git clone git@github.com:Illusio-Designs/Cross-Coin.git .
```

---

## 13. Environment Variables

Each application needs its own `.env` file. These are **not** in git.
Copy them from your existing server or local machine:

```bash
# Backend
cp /path/to/your/backend.env /var/www/crosscoin/Backend/.env

# Each storefront
cp /path/to/crosscoin.env   /var/www/crosscoin/Crosscoin/.env.local
cp /path/to/dashboard.env   /var/www/crosscoin/Dashboard/.env.local
cp /path/to/gripzus.env     /var/www/crosscoin/Gripzus/.env.local
# ... etc for all brands
```

> See document 07 (Backend Deployment) for the full list of required
> Backend environment variables.

---

## 14. Install Dependencies for All Apps

```bash
cd /var/www/crosscoin/Backend && npm install --production
cd /var/www/crosscoin/Dashboard && npm install
cd /var/www/crosscoin/Crosscoin && npm install
cd /var/www/crosscoin/Gripzus && npm install
cd /var/www/crosscoin/Knitwink && npm install
cd /var/www/crosscoin/Morbix && npm install
cd /var/www/crosscoin/Soxbae && npm install
cd /var/www/crosscoin/Velmique && npm install
cd /var/www/crosscoin/Velquira && npm install
```

---

## 15. Run the Database Migration

```bash
cd /var/www/crosscoin/Backend
node scripts/setupDatabase.js
```

This creates all tables and runs any pending migrations. Safe to run multiple
times — it uses `CREATE TABLE IF NOT EXISTS` and `ALTER TABLE` guards.

---

## Verification Checklist

Before moving to the next document, confirm:

- [ ] EC2 instance is running and you can SSH in
- [ ] `node -v` shows v20.x.x
- [ ] `pm2 --version` works
- [ ] `nginx -v` works and nginx is running
- [ ] Redis responds to `ping` on port 35399
- [ ] Repository is cloned to `/var/www/crosscoin`
- [ ] All `.env` files are in place
- [ ] `node scripts/setupDatabase.js` completed without errors
- [ ] Swap is active (`free -h` shows 2G swap)

---

## Next Steps

→ **Document 03 — Nginx Configuration** (domain routing, SSL, reverse proxy)
