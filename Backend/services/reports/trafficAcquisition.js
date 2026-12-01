const { channelOf } = require('../../utils/channel.js');

const isPaidMedium = (value) => /^(paid|cpc|ppc|paid[ _-]?(social|search)|display|retargeting|remarketing|cpm|sem|ppe|cpa|cpv)$/i.test(String(value || '').trim());

function acquisitionOf(source, medium, selfHosts) {
  const channel = channelOf(source, medium, selfHosts);
  const sourceName = String(source || '').trim().toLowerCase();
  if (channel === 'Direct' || sourceName === '(untracked)') return null;
  if (/^(google[ _-]?ads|adwords|googleadservices(?:\.com)?)$/.test(sourceName)) return 'google';
  if (!isPaidMedium(medium)) return 'organic';
  if (channel === 'Google' || /^(g|youtube|youtu\.be|dv360|gdn)$/.test(sourceName)) return 'google';
  if (['Facebook', 'Instagram', 'WhatsApp'].includes(channel)
      || /^(messenger|threads|audience[ _-]?network)$/.test(sourceName)) return 'meta';
  return null;
}

const metricKeys = ['sessions', 'orders', 'revenue'];
const funnelKeys = ['visits', 'views', 'carts', 'checkouts', 'ordered'];
const empty = (keys) => Object.fromEntries(keys.map((key) => [key, 0]));
const add = (to, from, keys) => {
  for (const key of keys) to[key] += Number(from[key]) || 0;
};
const entry = (map, key, initial) => {
  if (!map.has(key)) map.set(key, initial);
  return map.get(key);
};
const dateKey = (day) => (day instanceof Date ? day.toISOString() : String(day)).slice(0, 10);

function acquisitionReports({ campaigns, funnel, visitDays, orderDays, landingPages = [], devices = [], hours = [], selfHosts }) {
  const reports = Object.fromEntries(['meta', 'google', 'organic'].map(channel => [channel, {
    totals: empty(metricKeys), funnel: empty(funnelKeys), sources: new Map(), campaigns: new Map(), daily: new Map(), landingPages: new Map(), devices: new Map(), hourly: new Map(),
  }]));
  for (const row of campaigns) {
    const report = reports[acquisitionOf(row.source, row.medium, selfHosts)];
    if (!report) continue;
    const channel = channelOf(row.source, row.medium, selfHosts);
    const source = channel === 'Referral' ? String(row.source) : channel;
    const campaign = row.campaign && row.campaign !== 'none' ? row.campaign : '';
    add(report.totals, row, metricKeys);
    add(entry(report.sources, source, { name: source, ...empty(metricKeys) }), row, metricKeys);
    if (campaign) {
      add(entry(report.campaigns, `${source}\u0001${campaign}`, { name: campaign, source, ...empty(metricKeys) }), row, metricKeys);
    }
  }
  for (const row of funnel) {
    const report = reports[acquisitionOf(row.source, row.medium, selfHosts)];
    if (report) add(report.funnel, row, funnelKeys);
  }
  for (const row of [...visitDays, ...orderDays]) {
    const report = reports[acquisitionOf(row.source, row.medium, selfHosts)];
    if (!report) continue;
    const day = dateKey(row.day);
    add(entry(report.daily, day, { day, ...empty(metricKeys) }), row, metricKeys);
  }
  for (const [rows, key, dimension] of [[landingPages, 'landingPages', 'path'], [devices, 'devices', 'device'], [hours, 'hourly', 'hour']]) {
    for (const row of rows) {
      const report = reports[acquisitionOf(row.source, row.medium, selfHosts)];
      if (report) add(entry(report[key], row[dimension], { name: row[dimension], sessions: 0 }), row, ['sessions']);
    }
  }
  for (const report of Object.values(reports)) {
    const f = report.funnel;
    f.views = Math.min(f.visits, Math.max(f.views, f.carts, f.checkouts, f.ordered));
    f.carts = Math.min(f.views, Math.max(f.carts, f.checkouts, f.ordered));
    f.checkouts = Math.min(f.carts, Math.max(f.checkouts, f.ordered));
    f.ordered = Math.min(f.checkouts, f.ordered);
    report.sources = [...report.sources.values()].sort((a, b) => b.sessions - a.sessions || b.orders - a.orders);
    report.campaigns = [...report.campaigns.values()].sort((a, b) => b.sessions - a.sessions || b.orders - a.orders);
    report.daily = [...report.daily.values()].sort((a, b) => a.day.localeCompare(b.day));
    report.landingPages = [...report.landingPages.values()].sort((a, b) => b.sessions - a.sessions).slice(0, 15);
    report.devices = [...report.devices.values()].sort((a, b) => b.sessions - a.sessions);
    report.hourly = [...report.hourly.values()].map(row => ({ hour: Number(row.name), sessions: row.sessions }));
  }
  return reports;
}

module.exports = { acquisitionReports, isPaidMedium };
