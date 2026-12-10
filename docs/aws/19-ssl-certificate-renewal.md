# 19 — SSL Certificate Renewal

## What This Covers

Let's Encrypt certificates via Certbot. They expire every 90 days. Certbot's
auto-renew cron handles it; this document explains the setup and what to do
when it fails.

---

## 1. Install Certbot

```bash
sudo apt install -y certbot python3-certbot-nginx
```

---

## 2. Issue Certificates

Obtain a certificate for every domain on this server. Run one command with all
domains (they share one certificate):

```bash
sudo certbot --nginx \
  -d api.crosscoin.in \
  -d crosscoin.in -d www.crosscoin.in \
  -d gripzus.com -d www.gripzus.com \
  -d knitwink.com -d www.knitwink.com \
  -d morbix.in -d www.morbix.in \
  -d soxbae.com -d www.soxbae.com \
  -d velmique.com -d www.velmique.com \
  -d velquira.com -d www.velquira.com \
  -d admin.crosscoin.in
```

Certbot edits the Nginx config automatically to add the `ssl_certificate`
lines and the HTTP→HTTPS redirect. Review the changes after:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

---

## 3. Auto-Renewal

Certbot installs a systemd timer at install time. Confirm it is active:

```bash
sudo systemctl status certbot.timer
```

Expected: `active (waiting)`.

The timer runs twice a day and renews any certificate within 30 days of expiry.
After renewing, it reloads Nginx automatically via the `--nginx` plugin.

Test the renewal path (dry run — no actual renewal):

```bash
sudo certbot renew --dry-run
```

Expected: `Congratulations, all simulated renewals succeeded.`

---

## 4. Manual Renewal (if the timer fails)

```bash
sudo certbot renew
sudo systemctl reload nginx
```

---

## 5. What to Do When a Certificate Expires

If a certificate expires (site shows `NET::ERR_CERT_DATE_INVALID`):

```bash
# Check expiry
sudo certbot certificates

# Force renewal
sudo certbot renew --force-renewal
sudo systemctl reload nginx
```

If Certbot can't reach Let's Encrypt (port 80 blocked, DNS not resolving):
1. Check the security group — port 80 must be open inbound (HTTP is used for
   the ACME challenge, even on HTTPS sites)
2. Check DNS: `dig api.crosscoin.in` must resolve to this EC2 IP

---

## 6. Certificate File Locations

Certbot stores certificates at:

```
/etc/letsencrypt/live/<domain>/fullchain.pem
/etc/letsencrypt/live/<domain>/privkey.pem
```

Nginx references these paths. Never delete or move them.

---

## Verification Checklist

- [ ] `sudo certbot certificates` shows all domains with an expiry > 60 days
- [ ] `sudo certbot renew --dry-run` succeeds
- [ ] `sudo systemctl status certbot.timer` shows `active (waiting)`
- [ ] Port 80 is open in the EC2 security group (required for ACME challenge)
- [ ] All domains load with HTTPS and no certificate warning

---

## Next Steps

→ **Document 20 — Monitoring & Alerts**
