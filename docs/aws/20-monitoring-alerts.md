# 20 — Monitoring & Alerts

## What This Covers

Basic monitoring for the EC2 instance: CPU, memory, disk, and process health.

---

## 1. CloudWatch Agent (CPU, Memory, Disk)

The default EC2 metrics in CloudWatch cover CPU only. Install the CloudWatch
agent to add memory and disk:

```bash
sudo apt install -y amazon-cloudwatch-agent
```

Create the config at `/opt/aws/amazon-cloudwatch-agent/bin/config.json`:

```json
{
  "metrics": {
    "namespace": "CrossCoin/EC2",
    "append_dimensions": {
      "InstanceId": "${aws:InstanceId}"
    },
    "metrics_collected": {
      "mem": {
        "measurement": ["mem_used_percent"],
        "metrics_collection_interval": 60
      },
      "disk": {
        "measurement": ["disk_used_percent"],
        "resources": ["/"],
        "metrics_collection_interval": 60
      },
      "cpu": {
        "measurement": ["cpu_usage_idle", "cpu_usage_user"],
        "metrics_collection_interval": 60
      }
    }
  }
}
```

Start the agent:

```bash
sudo /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
  -a fetch-config -m ec2 -c file:/opt/aws/amazon-cloudwatch-agent/bin/config.json -s

sudo systemctl enable amazon-cloudwatch-agent
sudo systemctl start amazon-cloudwatch-agent
```

Verify metrics appear in CloudWatch (takes ~2 minutes):

```bash
aws cloudwatch list-metrics --namespace CrossCoin/EC2
```

---

## 2. CloudWatch Alarms

Create alarms for the three most important signals:

### CPU over 80% for 5 minutes

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name "CrossCoin-HighCPU" \
  --metric-name CPUUtilization \
  --namespace AWS/EC2 \
  --statistic Average \
  --period 300 \
  --threshold 80 \
  --comparison-operator GreaterThanThreshold \
  --dimensions Name=InstanceId,Value=<INSTANCE_ID> \
  --evaluation-periods 1 \
  --alarm-actions arn:aws:sns:ap-south-1:<ACCOUNT_ID>:crosscoin-alerts \
  --ok-actions arn:aws:sns:ap-south-1:<ACCOUNT_ID>:crosscoin-alerts
```

### Memory over 85%

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name "CrossCoin-HighMemory" \
  --metric-name mem_used_percent \
  --namespace CrossCoin/EC2 \
  --statistic Average \
  --period 300 \
  --threshold 85 \
  --comparison-operator GreaterThanThreshold \
  --dimensions Name=InstanceId,Value=<INSTANCE_ID> \
  --evaluation-periods 1 \
  --alarm-actions arn:aws:sns:ap-south-1:<ACCOUNT_ID>:crosscoin-alerts
```

### Disk over 80%

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name "CrossCoin-HighDisk" \
  --metric-name disk_used_percent \
  --namespace CrossCoin/EC2 \
  --statistic Average \
  --period 300 \
  --threshold 80 \
  --comparison-operator GreaterThanThreshold \
  --dimensions Name=InstanceId,Value=<INSTANCE_ID> \
  --evaluation-periods 1 \
  --alarm-actions arn:aws:sns:ap-south-1:<ACCOUNT_ID>:crosscoin-alerts
```

---

## 3. SNS Topic for Email Alerts

```bash
# Create the topic
aws sns create-topic --name crosscoin-alerts --region ap-south-1

# Subscribe your email
aws sns subscribe \
  --topic-arn arn:aws:sns:ap-south-1:<ACCOUNT_ID>:crosscoin-alerts \
  --protocol email \
  --notification-endpoint admin@crosscoin.in
```

Confirm the subscription from your email inbox before alarms can deliver.

---

## 4. Application-Level Health Check

The backend has a built-in health endpoint and a **Server Watch** cron job that
runs every 10 minutes and sends a Telegram alert on threshold breaches.

The backend's `/api/health` endpoint returns:
```json
{ "status": "ok", "db": "connected", "redis": "connected" }
```

A simple external health check via CloudWatch Synthetics or an uptime service
(e.g. UptimeRobot free tier) on `https://api.crosscoin.in/api/health` completes
the picture.

---

## 5. PM2 Logs

For daily log review:

```bash
# All process logs, last 100 lines each
pm2 logs --lines 100

# Backend errors only
pm2 logs backend --err --lines 50

# Real-time monitoring dashboard
pm2 monit
```

---

## Verification Checklist

- [ ] CloudWatch agent is running: `sudo systemctl status amazon-cloudwatch-agent`
- [ ] Metrics appear in CloudWatch under `CrossCoin/EC2`
- [ ] SNS subscription confirmed from email
- [ ] All three CloudWatch alarms exist and show `OK` state
- [ ] `curl https://api.crosscoin.in/api/health` returns `{"status":"ok"}`

---

## Next Steps

→ **Document 21 — Cron Jobs Reference**
