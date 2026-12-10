# 03 — Nginx Configuration

## What This Covers

Nginx sits in front of all 9 Node processes. It handles:
- TLS termination (HTTPS)
- Routing each domain to the right port
- WebSocket proxying (WhatsApp live updates use SSE/WebSocket)
- Static asset caching headers
- Gzip compression
- Rate limiting on the API

Do this after EC2 is up (document 02) and before issuing SSL certificates
(document 19). DNS for all domains must point to the EC2 public IP first.

---

## 1. Remove the Default Site

```bash
sudo rm /etc/nginx/sites-enabled/default
```

---

## 2. Create the Main Config File

This single file covers all domains.

```bash
sudo nano /etc/nginx/sites-available/crosscoin
```

Paste the full config below:

```nginx
# ── Rate limiting zone ────────────────────────────────────────────────────
# Applied to the backend API to protect against bursts.
# 10 requests/second per IP; burst of 20 queued without error.
limit_req_zone $binary_remote_addr zone=api_limit:10m rate=10r/s;

# ── Upstream definitions ──────────────────────────────────────────────────
upstream backend    { server 127.0.0.1:5000; keepalive 32; }
upstream dashboard  { server 127.0.0.1:3000; keepalive 16; }
upstream crosscoin  { server 127.0.0.1:3001; keepalive 16; }
upstream gripzus    { server 127.0.0.1:3002; keepalive 16; }
upstream knitwink   { server 127.0.0.1:3003; keepalive 16; }
upstream morbix     { server 127.0.0.1:3004; keepalive 16; }
upstream soxbae     { server 127.0.0.1:3005; keepalive 16; }
upstream velmique   { server 127.0.0.1:3006; keepalive 16; }
upstream velquira   { server 127.0.0.1:3007; keepalive 16; }


# ── Backend API — api.crosscoin.in ────────────────────────────────────────
server {
    listen 80;
    server_name api.crosscoin.in;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name api.crosscoin.in;

    ssl_certificate     /etc/letsencrypt/live/api.crosscoin.in/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.crosscoin.in/privkey.pem;
    include             /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam         /etc/letsencrypt/ssl-dhparams.pem;

    client_max_body_size 50M;   # for image/file uploads

    # Webhook endpoints — no rate limit (Razorpay, iThink, WhatsApp retry)
    location ~ ^/api/(payments/webhook|webhooks/) {
        proxy_pass         http://backend;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }

    # SSE / streaming endpoints (WhatsApp live updates) — no timeout
    location ~ ^/api/(orders/events|notifications/stream) {
        proxy_pass         http://backend;
        proxy_http_version 1.1;
        proxy_set_header   Connection        '';
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
        proxy_buffering    off;
        proxy_cache        off;
        chunked_transfer_encoding on;
    }

    # All other API routes — rate limited
    location / {
        limit_req zone=api_limit burst=20 nodelay;

        proxy_pass         http://backend;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade           $http_upgrade;
        proxy_set_header   Connection        'upgrade';
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }
}


# ── Admin Dashboard — obzus.vercel.app (or your own domain) ──────────────
# If the dashboard stays on Vercel, skip this block.
# Uncomment and use a domain like dashboard.crosscoin.in if hosting on EC2.

# server {
#     listen 80;
#     server_name dashboard.crosscoin.in;
#     return 301 https://$host$request_uri;
# }
# server {
#     listen 443 ssl;
#     server_name dashboard.crosscoin.in;
#     ssl_certificate     /etc/letsencrypt/live/dashboard.crosscoin.in/fullchain.pem;
#     ssl_certificate_key /etc/letsencrypt/live/dashboard.crosscoin.in/privkey.pem;
#     include             /etc/letsencrypt/options-ssl-nginx.conf;
#     ssl_dhparam         /etc/letsencrypt/ssl-dhparams.pem;
#     client_max_body_size 20M;
#     location / {
#         proxy_pass         http://dashboard;
#         proxy_http_version 1.1;
#         proxy_set_header   Upgrade           $http_upgrade;
#         proxy_set_header   Connection        'upgrade';
#         proxy_set_header   Host              $host;
#         proxy_set_header   X-Real-IP         $remote_addr;
#         proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
#         proxy_set_header   X-Forwarded-Proto $scheme;
#         proxy_read_timeout 60s;
#     }
# }


# ── Crosscoin storefront — crosscoin.in ──────────────────────────────────
server {
    listen 80;
    server_name crosscoin.in www.crosscoin.in;
    return 301 https://crosscoin.in$request_uri;
}

server {
    listen 443 ssl;
    server_name crosscoin.in www.crosscoin.in;

    ssl_certificate     /etc/letsencrypt/live/crosscoin.in/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/crosscoin.in/privkey.pem;
    include             /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam         /etc/letsencrypt/ssl-dhparams.pem;

    # Redirect www → non-www
    if ($host = www.crosscoin.in) { return 301 https://crosscoin.in$request_uri; }

    location /_next/static/ {
        proxy_pass http://crosscoin;
        proxy_cache_valid 200 365d;
        add_header Cache-Control "public, max-age=31536000, immutable";
    }

    location / {
        proxy_pass         http://crosscoin;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade           $http_upgrade;
        proxy_set_header   Connection        'upgrade';
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }
}


# ── Gripzus — gripzus.com ─────────────────────────────────────────────────
server {
    listen 80;
    server_name gripzus.com www.gripzus.com;
    return 301 https://gripzus.com$request_uri;
}

server {
    listen 443 ssl;
    server_name gripzus.com www.gripzus.com;

    ssl_certificate     /etc/letsencrypt/live/gripzus.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/gripzus.com/privkey.pem;
    include             /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam         /etc/letsencrypt/ssl-dhparams.pem;

    if ($host = www.gripzus.com) { return 301 https://gripzus.com$request_uri; }

    location / {
        proxy_pass         http://gripzus;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade           $http_upgrade;
        proxy_set_header   Connection        'upgrade';
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }
}


# ── Knitwink — knitwink.com ───────────────────────────────────────────────
server {
    listen 80;
    server_name knitwink.com www.knitwink.com;
    return 301 https://knitwink.com$request_uri;
}

server {
    listen 443 ssl;
    server_name knitwink.com www.knitwink.com;

    ssl_certificate     /etc/letsencrypt/live/knitwink.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/knitwink.com/privkey.pem;
    include             /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam         /etc/letsencrypt/ssl-dhparams.pem;

    if ($host = www.knitwink.com) { return 301 https://knitwink.com$request_uri; }

    location / {
        proxy_pass         http://knitwink;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade           $http_upgrade;
        proxy_set_header   Connection        'upgrade';
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }
}


# ── Morbix — morbixsocks.com ──────────────────────────────────────────────
server {
    listen 80;
    server_name morbixsocks.com www.morbixsocks.com;
    return 301 https://morbixsocks.com$request_uri;
}

server {
    listen 443 ssl;
    server_name morbixsocks.com www.morbixsocks.com;

    ssl_certificate     /etc/letsencrypt/live/morbixsocks.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/morbixsocks.com/privkey.pem;
    include             /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam         /etc/letsencrypt/ssl-dhparams.pem;

    if ($host = www.morbixsocks.com) { return 301 https://morbixsocks.com$request_uri; }

    location / {
        proxy_pass         http://morbix;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade           $http_upgrade;
        proxy_set_header   Connection        'upgrade';
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }
}


# ── Soxbae — soxbaesocks.com ──────────────────────────────────────────────
server {
    listen 80;
    server_name soxbaesocks.com www.soxbaesocks.com;
    return 301 https://soxbaesocks.com$request_uri;
}

server {
    listen 443 ssl;
    server_name soxbaesocks.com www.soxbaesocks.com;

    ssl_certificate     /etc/letsencrypt/live/soxbaesocks.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/soxbaesocks.com/privkey.pem;
    include             /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam         /etc/letsencrypt/ssl-dhparams.pem;

    if ($host = www.soxbaesocks.com) { return 301 https://soxbaesocks.com$request_uri; }

    location / {
        proxy_pass         http://soxbae;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade           $http_upgrade;
        proxy_set_header   Connection        'upgrade';
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }
}


# ── Velmique — velmique.com ───────────────────────────────────────────────
server {
    listen 80;
    server_name velmique.com www.velmique.com;
    return 301 https://velmique.com$request_uri;
}

server {
    listen 443 ssl;
    server_name velmique.com www.velmique.com;

    ssl_certificate     /etc/letsencrypt/live/velmique.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/velmique.com/privkey.pem;
    include             /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam         /etc/letsencrypt/ssl-dhparams.pem;

    if ($host = www.velmique.com) { return 301 https://velmique.com$request_uri; }

    location / {
        proxy_pass         http://velmique;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade           $http_upgrade;
        proxy_set_header   Connection        'upgrade';
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }
}


# ── Velquira — velquira.in ────────────────────────────────────────────────
server {
    listen 80;
    server_name velquira.in www.velquira.in;
    return 301 https://velquira.in$request_uri;
}

server {
    listen 443 ssl;
    server_name velquira.in www.velquira.in;

    ssl_certificate     /etc/letsencrypt/live/velquira.in/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/velquira.in/privkey.pem;
    include             /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam         /etc/letsencrypt/ssl-dhparams.pem;

    if ($host = www.velquira.in) { return 301 https://velquira.in$request_uri; }

    location / {
        proxy_pass         http://velquira;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade           $http_upgrade;
        proxy_set_header   Connection        'upgrade';
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }
}
```

---

## 3. Enable the Site and Set Global Settings

```bash
# Enable the site
sudo ln -s /etc/nginx/sites-available/crosscoin /etc/nginx/sites-enabled/crosscoin

# Edit global nginx settings for performance
sudo nano /etc/nginx/nginx.conf
```

Inside the `http { }` block, set or confirm these values:
```nginx
worker_processes      auto;        # one worker per CPU core

http {
    gzip              on;
    gzip_types        text/plain text/css application/json application/javascript
                      text/xml application/xml application/xml+rss text/javascript;
    gzip_min_length   1000;
    gzip_comp_level   4;

    keepalive_timeout 65;
    client_max_body_size 50M;

    # Hide Nginx version from error pages
    server_tokens     off;
}
```

---

## 4. Test and Reload

```bash
# Test config — must say "syntax is ok" and "test is successful"
sudo nginx -t

# Reload (no downtime)
sudo systemctl reload nginx
```

---

## 5. Issue SSL Certificates

DNS for all domains must already point to this EC2 IP. Then:

```bash
# Issue cert for the API domain
sudo certbot --nginx -d api.crosscoin.in

# Issue certs for all storefronts
sudo certbot --nginx -d crosscoin.in -d www.crosscoin.in
sudo certbot --nginx -d gripzus.com -d www.gripzus.com
sudo certbot --nginx -d knitwink.com -d www.knitwink.com
sudo certbot --nginx -d morbixsocks.com -d www.morbixsocks.com
sudo certbot --nginx -d soxbaesocks.com -d www.soxbaesocks.com
sudo certbot --nginx -d velmique.com -d www.velmique.com
sudo certbot --nginx -d velquira.in -d www.velquira.in
```

Certbot automatically edits the Nginx config to add the certificate paths and
sets up auto-renewal via a systemd timer. Verify:

```bash
sudo systemctl status certbot.timer
# Should show: active (waiting)

# Test renewal without actually renewing
sudo certbot renew --dry-run
```

---

## 6. Reload Nginx After Certificates

```bash
sudo nginx -t && sudo systemctl reload nginx
```

---

## Verification Checklist

- [ ] `sudo nginx -t` passes with no errors
- [ ] `https://api.crosscoin.in/api/health` returns 200 (once backend is running)
- [ ] All storefront domains load over HTTPS with a valid certificate
- [ ] HTTP URLs redirect to HTTPS
- [ ] `www.` redirects to non-www
- [ ] `sudo certbot renew --dry-run` succeeds
- [ ] Port 5000 and 3000–3007 are NOT accessible directly from the internet
  (test: `curl http://<EC2_IP>:5000` should time out)

---

## Troubleshooting

| Problem | Check |
|---|---|
| `nginx -t` fails | `sudo journalctl -u nginx` or `sudo cat /var/log/nginx/error.log` |
| 502 Bad Gateway | The upstream Node process isn't running — check `pm2 status` |
| Certificate not found | Run `sudo certbot --nginx -d <domain>` for that domain |
| SSE connection drops | Confirm `proxy_buffering off` and `proxy_read_timeout 3600s` on the SSE location |

---

## Next Steps

→ **Document 04 — PM2 Process Manager** (starting and managing all Node processes)
