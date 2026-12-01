const { acquisitionReports } = require('../../services/reports/trafficAcquisition.js');

test('separates paid Meta, paid Google and organic traffic across totals and drill-downs', () => {
  const campaigns = [
    { source: 'fb', medium: 'paid-social', campaign: 'Winter', sessions: 5, orders: 1, revenue: 100 },
    { source: 'google', medium: 'cpc', campaign: 'Search Ads', sessions: 9, orders: 2, revenue: 220 },
    { source: 'google', medium: 'organic', campaign: 'none', sessions: 4, orders: 1, revenue: 90 },
    { source: 'instagram', medium: 'social', campaign: 'Winter', sessions: 3 },
    { source: 'bing', medium: 'cpc', sessions: 50 },
    { source: 'direct', medium: 'none', sessions: 50 },
    { source: 'our-shop.example', medium: 'referral', sessions: 50 },
  ];
  const results = acquisitionReports({
    campaigns,
    visitDays: campaigns.map(row => ({ source: row.source, medium: row.medium, day: '2026-12-01', sessions: row.sessions })),
    orderDays: [{ source: 'google', medium: 'cpc', day: '2026-12-01', orders: 2, revenue: 220 }],
    funnel: [
      { source: 'google', medium: 'cpc', visits: 9, views: 1, carts: 3 },
      { source: 'google', medium: 'organic', visits: 4, views: 2 },
    ],
    selfHosts: new Set(['our-shop.example']),
  });
  expect(results.meta).toMatchObject({ totals: { sessions: 5, orders: 1 }, sources: [{ name: 'Facebook' }] });
  expect(results.google).toMatchObject({
    totals: { sessions: 9, orders: 2, revenue: 220 },
    campaigns: [{ name: 'Search Ads' }],
    funnel: { visits: 9, views: 3, carts: 3 },
    daily: [{ day: '2026-12-01', sessions: 9, orders: 2, revenue: 220 }],
  });
  expect(results.organic).toMatchObject({
    totals: { sessions: 7, orders: 1 },
    sources: [{ name: 'Google' }, { name: 'Instagram' }],
    funnel: { visits: 4, views: 2 },
  });
});
