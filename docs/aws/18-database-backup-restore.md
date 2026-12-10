# 18 — Database Backup & Restore

## What This Covers

Automated nightly backups of the MySQL database to S3, retention policy, and
the full restore procedure.

---

## 1. Create the S3 Bucket

```bash
aws s3 mb s3://crosscoin-db-backups --region ap-south-1
```

Block all public access:

```bash
aws s3api put-public-access-block \
  --bucket crosscoin-db-backups \
  --public-access-block-configuration \
    "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"
```

Set a lifecycle rule to delete backups older than 30 days:

```bash
aws s3api put-bucket-lifecycle-configuration \
  --bucket crosscoin-db-backups \
  --lifecycle-configuration '{
    "Rules": [{
      "ID": "expire-old-backups",
      "Status": "Enabled",
      "Filter": {"Prefix": ""},
      "Expiration": {"Days": 30}
    }]
  }'
```

---

## 2. IAM Role for the EC2 Instance

The EC2 instance needs an IAM role with `s3:PutObject` on the backup bucket.

Create a policy (save to `backup-policy.json`):

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["s3:PutObject", "s3:GetObject", "s3:ListBucket"],
    "Resource": [
      "arn:aws:s3:::crosscoin-db-backups",
      "arn:aws:s3:::crosscoin-db-backups/*"
    ]
  }]
}
```

Attach it to the EC2 instance's IAM role (see document 02 for the role setup).
The backup script uses the instance metadata credentials — no access keys
needed in the cron command.

---

## 3. The Backup Script

Create `/usr/local/bin/backup-db.sh`:

```bash
#!/bin/bash
set -euo pipefail

BUCKET="crosscoin-db-backups"
DB_NAME="crosscoin"
DB_USER="crosscoin_user"
DB_HOST="127.0.0.1"
TIMESTAMP=$(date -u +%Y-%m-%dT%H%M%SZ)
FILE="/tmp/crosscoin-${TIMESTAMP}.sql.gz"

# Load password from the backend .env
DB_PASS=$(grep '^DB_PASSWORD=' /var/www/crosscoin/Backend/.env | cut -d= -f2-)

mysqldump \
  --single-transaction \
  --routines --triggers \
  --set-gtid-purged=OFF \
  -h "$DB_HOST" -u "$DB_USER" -p"$DB_PASS" "$DB_NAME" \
  | gzip > "$FILE"

aws s3 cp "$FILE" "s3://${BUCKET}/daily/${TIMESTAMP}.sql.gz" \
  --storage-class STANDARD_IA

rm -f "$FILE"
echo "Backup complete: s3://${BUCKET}/daily/${TIMESTAMP}.sql.gz"
```

Make it executable:

```bash
chmod +x /usr/local/bin/backup-db.sh
```

Test it:

```bash
/usr/local/bin/backup-db.sh
aws s3 ls s3://crosscoin-db-backups/daily/
```

---

## 4. Schedule the Backup (cron)

```bash
crontab -e
```

Add:

```
# MySQL backup — 2:00 AM IST (20:30 UTC)
30 20 * * * /usr/local/bin/backup-db.sh >> /var/log/db-backup.log 2>&1
```

---

## 5. Restore Procedure

### Restore from S3 to a running server

List available backups:

```bash
aws s3 ls s3://crosscoin-db-backups/daily/ --recursive | sort | tail -10
```

Download the backup you want:

```bash
aws s3 cp s3://crosscoin-db-backups/daily/<TIMESTAMP>.sql.gz /tmp/restore.sql.gz
```

> **Warning:** The import below overwrites the current database. Stop the
> backend first to avoid writes during restore.

```bash
pm2 stop backend
```

Import:

```bash
gunzip < /tmp/restore.sql.gz \
  | mysql -h 127.0.0.1 -u crosscoin_user -p crosscoin
```

Re-run the idempotent migration (adds any columns added after the backup):

```bash
cd /var/www/crosscoin/Backend
NODE_ENV=production node scripts/setupDatabase.js
```

Restart the backend:

```bash
pm2 start backend
pm2 logs backend --lines 20
```

Verify:

```bash
curl http://127.0.0.1:5000/api/health
```

---

## Verification Checklist

- [ ] `backup-db.sh` runs without error and uploads to S3
- [ ] `aws s3 ls s3://crosscoin-db-backups/daily/` shows the file
- [ ] Bucket has public access blocked
- [ ] Lifecycle rule is set (30-day expiry)
- [ ] Cron entry exists (`crontab -l | grep backup-db`)
- [ ] Restore test: download a backup, verify row counts match after import

---

## Next Steps

→ **Document 19 — SSL Certificate Renewal**
