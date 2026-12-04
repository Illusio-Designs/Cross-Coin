const { sequelize } = require('../config/db.js');
const { QueryTypes } = require('sequelize');
const { logger } = require('../config/logging.js');
const { BOT_SQL_REGEXP, metaNetworkSql } = require('../utils/botDetect');
const { dayStartTZ, dayEndTZ, TZ_OFFSET } = require('../utils/dateRange.js');
// Shopify-style channel roll-up (Direct / Facebook / Instagram / Google / AI
// chatbot / Email / SMS / Referral), shared with the tracker and the anonymous
// pageview counter so the buckets never drift. Self-referrals → Direct.
const { channelOf, hostOf } = require('../utils/channel');
const { isOwnHost } = require('../utils/ownHosts');
const { acquisitionReports, isPaidMedium } = require('../services/reports/trafficAcquisition.js');

// Excludes bot/crawler user agents and Meta's own network (ad review, link
// checks) from a utm_tracking scan (belt-and-suspenders for rows recorded
// before ingestion-time filtering existed).
const notBot = (t = '') => `(${t}user_agent IS NULL OR LOWER(${t}user_agent) NOT REGEXP :bot)`
  + ` AND (${t}ip_address IS NULL OR NOT ${metaNetworkSql(`${t}ip_address`)})`;
const NOT_BOT = notBot();

const CHANNEL_ORDER = ['Direct', 'Facebook', 'Instagram', 'Google', 'WhatsApp', 'AI chatbot', 'Email', 'SMS', 'Referral'];

// Parse a YYYY-MM-DD (or ISO) range, defaulting to the last 30 days. Day
// boundaries are anchored to the business timezone (IST, +05:30) — the SAME
// anchoring the dashboard/Overview uses (utils/dateRange.js) — so the report
// totals line up with the Overview instead of being shifted by 5.5h on a UTC
// host (which used to drop orders placed between 00:00–05:30 IST).
function parseRange(q) {
  // TZ_OFFSET → minutes, to compute "today" as an IST calendar date.
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(TZ_OFFSET);
  const offMin = m ? (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10)) : 330;
  const istTodayYmd = new Date(Date.now() + offMin * 60000).toISOString().slice(0, 10);

  const endYmd = (q.endDate ? String(q.endDate) : istTodayYmd).slice(0, 10);
  let startYmd;
  if (q.startDate) {
    startYmd = String(q.startDate).slice(0, 10);
  } else {
    const endMidUtc = new Date(`${endYmd}T00:00:00.000Z`);
    startYmd = new Date(endMidUtc.getTime() - 29 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
  // Fall back to the old behaviour only if the helpers can't parse the input.
  const start = dayStartTZ(startYmd) || new Date(new Date(startYmd).setHours(0, 0, 0, 0));
  const end = dayEndTZ(endYmd) || new Date(new Date(endYmd).setHours(23, 59, 59, 999));
  return { start, end };
}

exports.parseRange = parseRange;

// The traffic report starts here, India time. Tracking was rebuilt on
// 29 Oct 2026 — every store tracks every visitor, Shiprocket orders link to
// their visit, stores never share data — so the report shows nothing from
// before this moment: older rows stay in the database but are never shown,
// and the report can be checked precisely from a fresh start.
// Visits, funnel steps and orders carry a time and start at this exact
// moment. The store-counted visitors / page loads and cookieless visits are
// kept per India day only, so they start with that whole day (29 Oct counts
// its morning too) — they show from the first day instead of a blank one.
const TRAFFIC_DATA_FROM = '2026-10-29T16:00:00+05:30';
const TRAFFIC_DAY_FROM = '2026-10-29';

// GET /api/reports/brand-traffic?startDate=&endDate=
// Brand-wise funnel: sessions (first-party visit tracking) → orders → revenue,
// with conversion rate and a channel (source/medium) breakdown per brand.
exports.getBrandTraffic = async (req, res) => {
  try {
    const range = parseRange(req.query);
    const dataFrom = new Date(TRAFFIC_DATA_FROM);
    // Nothing before the fresh start is shown: a range that begins earlier is
    // cut to start there (a range that ends earlier shows nothing).
    const start = range.start < dataFrom ? dataFrom : range.start;
    const { end } = range;
    // Optional brand filter (?brandId=) — scopes every figure to one store.
    const brandIdNum = Number.parseInt(req.query.brandId, 10);
    const hasBrand = Number.isFinite(brandIdNum) && brandIdNum > 0;
    const repl = { start, end, bot: BOT_SQL_REGEXP };
    if (hasBrand) repl.brandId = brandIdNum;
    // SQL fragments appended to each WHERE when a brand is selected. The column
    // is `brand_id` on the bare utm_tracking / orders / funnel_events scans, and
    // `u.brand_id` on the source/campaign scans that alias utm_tracking as `u`.
    const bFilt = hasBrand ? ' AND brand_id = :brandId' : '';
    const bFiltU = hasBrand ? ' AND u.brand_id = :brandId' : '';

    // Brands (incl. domain so we can recognise self-referrals from the live
    // store domains, not just the hard-coded fallback list in utils/ownHosts).
    // Always load ALL brands (not just the filtered one) so self-referral
    // detection still knows every family domain.
    const brands = await sequelize.query(
      `SELECT id, name, COALESCE(display_name, name) AS display_name, domain FROM brands ORDER BY id`,
      { type: QueryTypes.SELECT }
    );
    // Set of our own storefront hosts → any session "sourced" from one of these
    // is a self-referral and rolls into Direct (Shopify behaviour).
    const selfHosts = new Set(
      brands
        .map((b) => String(b.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:?#].*$/, '').replace(/^www\./, ''))
        .filter(Boolean)
    );

    // Sessions per brand (one utm_tracking row = one session/visit)
    const sessions = await sequelize.query(
      `SELECT brand_id, COUNT(DISTINCT session_id) AS sessions
       FROM utm_tracking
       WHERE created_at BETWEEN :start AND :end AND ${NOT_BOT}${bFilt}
       GROUP BY brand_id`,
      { replacements: repl, type: QueryTypes.SELECT }
    );

    // Orders + revenue + delivered per brand — the REAL store sales in the
    // window, straight from the orders table by brand_id + order date, so it
    // matches the Overview order count.
    //
    // Count every PLACED order, excluding only genuinely cancelled ones. We do
    // NOT drop 'payment_failed'/'failed' here: a prepaid order that is created
    // but whose payment is still pending/failed is a real placed order the
    // merchant counts (that exclusion is exactly why the report showed 3 when
    // the store had 5). We also do NOT restrict to visit-attributed orders
    // (orders.utm_tracking_id) — many real orders have none, which under-counted
    // badly. Per-source attribution below still uses utm_tracking_id (a channel
    // can only claim an order it can prove it drove).
    const orders = await sequelize.query(
      `SELECT brand_id,
              COUNT(*) AS orders,
              COALESCE(SUM(final_amount), 0) AS revenue,
              COUNT(CASE WHEN status = 'delivered' THEN 1 END) AS delivered
       FROM orders
       WHERE created_at BETWEEN :start AND :end
         AND (status IS NULL OR LOWER(status) NOT IN ('cancelled','order cancelled'))${bFilt}
       GROUP BY brand_id`,
      { replacements: repl, type: QueryTypes.SELECT }
    );

    // Funnel per brand, the storefront's own steps: distinct sessions that
    // REACHED each step — viewed a product, added to cart or tapped Buy now
    // (Buy now opens checkout straight from the product page, skipping the
    // cart), and opened checkout. A later step counts for the earlier ones, and
    // only visits counted under Visits take part, so every step is ≤ the one
    // before it, starting from Visits.
    const funnel = await sequelize.query(
      `SELECT fe.brand_id,
              COUNT(DISTINCT CASE WHEN fe.event IN ('view_item','add_to_cart','begin_checkout') THEN fe.session_id END) AS view_item,
              COUNT(DISTINCT CASE WHEN fe.event IN ('add_to_cart','begin_checkout') THEN fe.session_id END) AS add_to_cart,
              COUNT(DISTINCT CASE WHEN fe.event = 'begin_checkout' THEN fe.session_id END) AS begin_checkout
       FROM funnel_events fe
       JOIN (SELECT DISTINCT brand_id, session_id FROM utm_tracking
              WHERE created_at BETWEEN :start AND :end AND ${NOT_BOT}${bFilt}) v
         ON v.session_id = fe.session_id AND v.brand_id = fe.brand_id
       WHERE fe.created_at BETWEEN :start AND :end${hasBrand ? ' AND fe.brand_id = :brandId' : ''}
       GROUP BY fe.brand_id`,
      { replacements: repl, type: QueryTypes.SELECT }
    );

    // Channel breakdown per brand (source / medium)
    const channels = await sequelize.query(
      `SELECT brand_id,
              COALESCE(utm_source,'direct') AS source,
              COALESCE(utm_medium,'none')   AS medium,
              COUNT(DISTINCT session_id)    AS sessions
       FROM utm_tracking
       WHERE created_at BETWEEN :start AND :end AND ${NOT_BOT}${bFilt}
       GROUP BY brand_id, source, medium
       ORDER BY sessions DESC`,
      { replacements: repl, type: QueryTypes.SELECT }
    );

    // Anonymous, cookieless pageview counts (page_hits) — REAL visit volume for
    // every visitor, not just those who accepted analytics cookies. Aggregate
    // only (brand/day/channel), so it can't tie to orders, but it answers "how
    // many actually landed" next to the consented funnel. Wrapped defensively:
    // the table may not exist yet on a brand-new deploy (no pings recorded).
    const dayOf = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10);
    // Daily counters (visit_hits, page_hits) begin on the first full India day.
    const startDayOf = (d) => (dayOf(d) < TRAFFIC_DAY_FROM ? TRAFFIC_DAY_FROM : dayOf(d));
    let pageHits = [];
    try {
      pageHits = await sequelize.query(
        `SELECT brand_id, channel, SUM(count) AS hits
           FROM page_hits
          WHERE day BETWEEN :startDay AND :endDay${hasBrand ? ' AND brand_id = :brandId' : ''}
          GROUP BY brand_id, channel`,
        { replacements: { startDay: startDayOf(start), endDay: dayOf(end), ...(hasBrand ? { brandId: brandIdNum } : {}) }, type: QueryTypes.SELECT }
      );
    } catch (e) {
      logger.warn && logger.warn('page_hits query skipped: ' + e.message);
    }
    const hitsByBrand = new Map();
    const hitsByChannel = new Map();
    let totalHits = 0;
    for (const r of pageHits) {
      const h = Number(r.hits) || 0;
      totalHits += h;
      hitsByBrand.set(r.brand_id, (hitsByBrand.get(r.brand_id) || 0) + h);
      hitsByChannel.set(r.channel, (hitsByChannel.get(r.channel) || 0) + h);
    }

    // Server-counted visits (visit_hits), recorded by each storefront's edge
    // middleware on every real page navigation BEFORE any page JavaScript
    // runs, so it includes visitors who leave before the page finishes loading.
    // landings = page loads, sessions = new 30-minute sessions. Aggregate only
    // (no visitor id), so it can't be tied to orders. Wrapped: the table may
    // not exist yet before the first ping.
    let visitors = null;
    const vByBrand = new Map();
    const vByChannel = new Map();
    try {
      const vRepl = { startDay: startDayOf(start), endDay: dayOf(end), ...(hasBrand ? { brandId: brandIdNum } : {}) };
      const vb = hasBrand ? ' AND brand_id = :brandId' : '';
      const vWhere = `day BETWEEN :startDay AND :endDay${vb}`;
      const q = (sql) => sequelize.query(sql, { replacements: vRepl, type: QueryTypes.SELECT });
      const SUMS = 'SUM(landings) AS landings, SUM(sessions) AS sessions';
      const [vBrand, vChan, vCamp, vState, vCity, vDev, vFirst] = await Promise.all([
        q(`SELECT brand_id, ${SUMS} FROM visit_hits WHERE ${vWhere} GROUP BY brand_id`),
        q(`SELECT channel, ${SUMS} FROM visit_hits WHERE ${vWhere} GROUP BY channel`),
        q(`SELECT channel, source, campaign, ${SUMS} FROM visit_hits
            WHERE ${vWhere} AND campaign <> ''
            GROUP BY channel, source, campaign ORDER BY sessions DESC, landings DESC LIMIT 100`),
        q(`SELECT region AS state, ${SUMS} FROM visit_hits
            WHERE ${vWhere} AND country = 'IN' AND region <> ''
            GROUP BY region ORDER BY sessions DESC, landings DESC LIMIT 15`),
        q(`SELECT city, region AS state, ${SUMS} FROM visit_hits
            WHERE ${vWhere} AND country = 'IN' AND city <> ''
            GROUP BY city, region ORDER BY sessions DESC, landings DESC LIMIT 20`),
        q(`SELECT device, ${SUMS} FROM visit_hits WHERE ${vWhere} GROUP BY device ORDER BY sessions DESC`),
        sequelize.query(`SELECT MIN(day) AS first_day FROM visit_hits${hasBrand ? ' WHERE brand_id = :brandId' : ''}`,
          { replacements: vRepl, type: QueryTypes.SELECT }),
      ]);
      const n = (v) => Number(v) || 0;
      const pair = (r) => ({ landings: n(r.landings), sessions: n(r.sessions) });
      const vTotals = vBrand.reduce((t, r) => ({ landings: t.landings + n(r.landings), sessions: t.sessions + n(r.sessions) }), { landings: 0, sessions: 0 });
      const shareOf = (s) => (vTotals.sessions > 0 ? Number(((s / vTotals.sessions) * 100).toFixed(2)) : 0);
      for (const r of vBrand) vByBrand.set(r.brand_id, pair(r));
      for (const r of vChan) vByChannel.set(r.channel, pair(r));
      const brandName = new Map(brands.map((b) => [b.id, b.display_name]));
      const storedFrom = vFirst[0] && vFirst[0].first_day
        ? (vFirst[0].first_day instanceof Date ? vFirst[0].first_day.toISOString().slice(0, 10) : String(vFirst[0].first_day).slice(0, 10))
        : null;
      // Counts before the fresh start are kept but never shown.
      const firstDay = storedFrom && storedFrom < TRAFFIC_DAY_FROM ? TRAFFIC_DAY_FROM : storedFrom;
      visitors = {
        firstDay,
        totals: vTotals,
        brands: vBrand.map((r) => ({ brand_id: r.brand_id, brand: brandName.get(r.brand_id) || `Brand ${r.brand_id}`, ...pair(r) }))
          .sort((a, b) => b.sessions - a.sessions),
        channels: CHANNEL_ORDER.filter((c) => vByChannel.has(c)).map((c) => ({ channel: c, ...vByChannel.get(c) })),
        campaigns: vCamp.map((r) => ({ channel: r.channel, source: r.source, campaign: r.campaign, ...pair(r) })),
        states: vState.map((r) => ({ state: r.state, ...pair(r), share: shareOf(n(r.sessions)) })),
        cities: vCity.map((r) => ({ city: r.city, state: r.state, ...pair(r), share: shareOf(n(r.sessions)) })),
        devices: vDev.map((r) => ({ device: r.device || 'unknown', ...pair(r), share: shareOf(n(r.sessions)) })),
      };
    } catch (e) {
      logger.warn && logger.warn('visit_hits query skipped: ' + e.message);
    }

    // Visits and orders per source/campaign. Visits = tracked sessions that
    // STARTED in the window; orders = orders PLACED in the window, credited to
    // the visit that led to them (orders.utm_tracking_id) even when that ad
    // click happened before the window. They used to come from one join keyed
    // on the visit date, which (a) counted orders placed after the window
    // because their visit fell inside it and (b) pushed in-window orders from
    // earlier clicks into "untracked" — so a date range showed old orders and
    // the channels didn't reconcile with the headline Orders.
    const KEY_COLS = `COALESCE(u.utm_source,'direct')   AS source,
              COALESCE(u.utm_medium,'none')     AS medium,
              COALESCE(u.utm_campaign,'none')   AS campaign,
              COALESCE(u.utm_term,'none')       AS adset,
              COALESCE(u.utm_content,'none')    AS ad,
              COALESCE(u.utm_creative,'none')   AS creative`;
    const visitRows = await sequelize.query(
      `SELECT ${KEY_COLS}, COUNT(DISTINCT u.session_id) AS sessions
       FROM utm_tracking u
       WHERE u.created_at BETWEEN :start AND :end AND ${NOT_BOT}${bFiltU}
       GROUP BY source, medium, campaign, adset, ad, creative`,
      { replacements: repl, type: QueryTypes.SELECT }
    );
    const orderRows = await sequelize.query(
      `SELECT ${KEY_COLS}, COUNT(DISTINCT o.id) AS orders, COALESCE(SUM(o.final_amount), 0) AS revenue
       FROM orders o
       JOIN utm_tracking u ON u.id = o.utm_tracking_id
       WHERE o.created_at BETWEEN :start AND :end
         AND (o.status IS NULL OR LOWER(o.status) NOT IN ('cancelled','order cancelled'))${hasBrand ? ' AND o.brand_id = :brandId' : ''}
       GROUP BY source, medium, campaign, adset, ad, creative`,
      { replacements: repl, type: QueryTypes.SELECT }
    );
    const campKey = (r) => [r.source, r.medium, r.campaign, r.adset, r.ad, r.creative].join('\u0001');
    const campMap = new Map();
    for (const r of visitRows) campMap.set(campKey(r), { ...r, sessions: Number(r.sessions) || 0, orders: 0, revenue: 0 });
    for (const r of orderRows) {
      const k = campKey(r);
      const row = campMap.get(k) || { ...r, sessions: 0 };
      row.orders = Number(r.orders) || 0;
      row.revenue = Number(r.revenue) || 0;
      campMap.set(k, row);
    }
    const campaignRows = [...campMap.values()]
      .sort((a, b) => b.revenue - a.revenue || b.orders - a.orders || b.sessions - a.sessions);

    // Same data rolled up to source / medium for the channel tables.
    const srcMap = new Map();
    for (const r of campaignRows) {
      const k = r.source + '\u0001' + r.medium;
      const row = srcMap.get(k) || { source: r.source, medium: r.medium, sessions: 0, orders: 0 };
      row.sessions += r.sessions; row.orders += r.orders;
      srcMap.set(k, row);
    }
    const sourceRows = [...srcMap.values()].sort((a, b) => b.sessions - a.sessions || b.orders - a.orders);

    // Where visitors left, per channel: of the visits that started in the
    // window, how many viewed a product, added to cart, began checkout and
    // ordered (an order linked to that visit). Funnel events are matched to the
    // visit by session id.
    const funnelRows = await sequelize.query(
      `SELECT COALESCE(u.utm_source,'direct') AS source,
              COALESCE(u.utm_medium,'none')   AS medium,
              COUNT(DISTINCT u.session_id) AS visits,
              COUNT(DISTINCT CASE WHEN fe.event = 'view_item'      THEN u.session_id END) AS views,
              COUNT(DISTINCT CASE WHEN fe.event = 'add_to_cart'    THEN u.session_id END) AS carts,
              COUNT(DISTINCT CASE WHEN fe.event = 'begin_checkout' THEN u.session_id END) AS checkouts,
              COUNT(DISTINCT CASE WHEN o.id IS NOT NULL            THEN u.session_id END) AS ordered
       FROM utm_tracking u
       LEFT JOIN funnel_events fe ON fe.session_id = u.session_id
       LEFT JOIN orders o ON o.utm_tracking_id = u.id
             AND (o.status IS NULL OR LOWER(o.status) NOT IN ('cancelled','order cancelled'))
       WHERE u.created_at BETWEEN :start AND :end
         AND ${notBot('u.')}${bFiltU}
       GROUP BY source, medium`,
      { replacements: repl, type: QueryTypes.SELECT }
    );
    const dropAcc = new Map();
    for (const r of funnelRows) {
      const name = channelOf(r.source, r.medium, selfHosts);
      const a = dropAcc.get(name) || { channel: name, visits: 0, views: 0, carts: 0, checkouts: 0, ordered: 0 };
      for (const k of ['visits', 'views', 'carts', 'checkouts', 'ordered']) a[k] += Number(r[k]) || 0;
      dropAcc.set(name, a);
    }
    // A later stage can't exceed an earlier one for the drop-off maths (a
    // shopper can land straight on checkout from a cart link) — clamp so each
    // "left here" slice is never negative.
    const dropOff = CHANNEL_ORDER.filter((n) => dropAcc.has(n)).map((n) => {
      const a = dropAcc.get(n);
      const views = Math.min(a.visits, Math.max(a.views, a.carts, a.checkouts, a.ordered));
      const carts = Math.min(views, Math.max(a.carts, a.checkouts, a.ordered));
      const checkouts = Math.min(carts, Math.max(a.checkouts, a.ordered));
      const ordered = Math.min(checkouts, a.ordered);
      return { channel: n, visits: a.visits, views, carts, checkouts, ordered };
    });
    const dropTotals = dropOff.reduce((t, r) => {
      for (const k of ['visits', 'views', 'carts', 'checkouts', 'ordered']) t[k] += r[k];
      return t;
    }, { channel: 'All channels', visits: 0, views: 0, carts: 0, checkouts: 0, ordered: 0 });

    const sessMap = new Map(sessions.map((r) => [r.brand_id, Number(r.sessions)]));
    const ordMap = new Map(orders.map((r) => [r.brand_id, r]));
    // Per-brand top channels, rolled up into the 5 headline buckets (readable
    // names, not raw utm_source/medium strings).
    const chanByBrand = new Map();
    for (const c of channels) {
      if (!chanByBrand.has(c.brand_id)) chanByBrand.set(c.brand_id, new Map());
      const m = chanByBrand.get(c.brand_id);
      const name = channelOf(c.source, c.medium, selfHosts);
      m.set(name, (m.get(name) || 0) + Number(c.sessions));
    }
    // brand_id -> { view_item, add_to_cart, begin_checkout }
    const funnelByBrand = new Map();
    for (const f of funnel) {
      funnelByBrand.set(f.brand_id, {
        view_item: Number(f.view_item) || 0,
        add_to_cart: Number(f.add_to_cart) || 0,
        begin_checkout: Number(f.begin_checkout) || 0,
      });
    }

    // Percent of a stage relative to the previous non-zero anchor.
    const rate = (n, base) => (base > 0 ? Number(((n / base) * 100).toFixed(2)) : 0);
    // The "Orders" stage counts ALL non-cancelled orders for the brand, not only
    // those from tracked sessions (direct/untracked orders have no session), so a
    // brand with few tracked sessions can legitimately have more orders than
    // sessions. Clamp the FUNNEL BAR rates to 100% so a stage never renders wider
    // than the one above it; the raw counts and conversion_rate stay exact.
    const barRate = (n, base) => Math.min(100, rate(n, base));

    // When a brand is selected, only that brand's row is built (and in turn it
    // drives the totals, funnel and channel roll-ups below).
    const rowBrands = hasBrand ? brands.filter((b) => b.id === brandIdNum) : brands;
    const rows = rowBrands.map((b) => {
      const s = sessMap.get(b.id) || 0;
      const o = ordMap.get(b.id) || { orders: 0, revenue: 0, delivered: 0 };
      const fe = funnelByBrand.get(b.id) || {};
      const views = fe.view_item || 0;
      const carts = fe.add_to_cart || 0;
      const checkouts = fe.begin_checkout || 0;
      const ordersN = Number(o.orders) || 0;
      const delivered = Number(o.delivered) || 0;
      const revenue = Number(o.revenue) || 0;

      // Ordered funnel stages. step_rate = % of the previous stage;
      // overall_rate = % of Visits (top of funnel = 100%, purchase the smallest).
      const stages = [
        { key: 'sessions',   label: 'Visits',          count: s },
        { key: 'view_item',  label: 'Product views',   count: views,      of: s },
        { key: 'add_to_cart',label: 'Add to cart / Buy now', count: carts, of: views || s },
        { key: 'begin_checkout', label: 'Checkout opened', count: checkouts, of: carts || views || s },
        { key: 'purchase',   label: 'Orders',          count: ordersN,    of: checkouts || carts || s },
        { key: 'delivered',  label: 'Delivered',       count: delivered,  of: ordersN },
      ].map((st) => ({
        ...st,
        step_rate: st.of != null ? barRate(st.count, st.of) : null,
        overall_rate: s > 0 ? barRate(st.count, s) : (st.key === 'sessions' ? 100 : 0),
      }));

      return {
        brand_id: b.id,
        brand: b.display_name,
        sessions: s,
        allVisits: hitsByBrand.get(b.id) || 0, // anonymous (cookieless) real visits
        // Server-counted (storefront edge): new sessions + page loads.
        visitors: (vByBrand.get(b.id) || {}).sessions || 0,
        visitorLoads: (vByBrand.get(b.id) || {}).landings || 0,
        views,
        carts,
        checkouts,
        orders: ordersN,
        delivered,
        revenue: Math.round(revenue),
        conversion_rate: s > 0 ? Number(((ordersN / s) * 100).toFixed(2)) : null, // visit → order
        aov: ordersN > 0 ? Math.round(revenue / ordersN) : 0,
        stages,
        channels: [...(chanByBrand.get(b.id) || new Map())]
          .map(([channel, sess]) => ({ channel, sessions: sess }))
          .sort((a, z) => z.sessions - a.sessions)
          .slice(0, 4),
      };
    });

    // Totals across brands
    const totals = rows.reduce(
      (t, r) => {
        t.sessions += r.sessions; t.views += r.views; t.carts += r.carts;
        t.checkouts += r.checkouts; t.orders += r.orders; t.delivered += r.delivered;
        t.revenue += r.revenue; return t;
      },
      { sessions: 0, views: 0, carts: 0, checkouts: 0, orders: 0, delivered: 0, revenue: 0 }
    );
    totals.allVisits = totalHits; // anonymous real visits across the shown brands
    totals.visitors = visitors ? visitors.totals.sessions : 0;       // server-counted sessions
    totals.visitorLoads = visitors ? visitors.totals.landings : 0;   // server-counted page loads
    totals.conversion_rate = totals.sessions > 0 ? Number(((totals.orders / totals.sessions) * 100).toFixed(2)) : null;
    totals.aov = totals.orders > 0 ? Math.round(totals.revenue / totals.orders) : 0;
    totals.stages = [
      { key: 'sessions', label: 'Visits', count: totals.sessions },
      { key: 'view_item', label: 'Product views', count: totals.views, of: totals.sessions },
      { key: 'add_to_cart', label: 'Add to cart', count: totals.carts, of: totals.views || totals.sessions },
      { key: 'begin_checkout', label: 'Checkout', count: totals.checkouts, of: totals.carts || totals.views || totals.sessions },
      { key: 'purchase', label: 'Orders', count: totals.orders, of: totals.checkouts || totals.carts || totals.sessions },
      { key: 'delivered', label: 'Delivered', count: totals.delivered, of: totals.orders },
    ].map((st) => ({
      ...st,
      step_rate: st.of != null ? rate(st.count, st.of) : null,
      overall_rate: totals.sessions > 0 ? rate(st.count, totals.sessions) : (st.key === 'sessions' ? 100 : 0),
    }));

    // Traffic sources rolled up into the 5 headline channels (Facebook,
    // Instagram, Google, AI chatbot, Other) — visitors, share, orders, conv.
    const totalSrcSessions = sourceRows.reduce((n, r) => n + Number(r.sessions), 0) || 1;
    const groups = new Map();
    for (const r of sourceRows) {
      const name = channelOf(r.source, r.medium, selfHosts);
      const g = groups.get(name) || { sessions: 0, orders: 0 };
      g.sessions += Number(r.sessions) || 0;
      g.orders += Number(r.orders) || 0;
      groups.set(name, g);
    }
    const channelGroups = CHANNEL_ORDER.map((name) => {
      const g = groups.get(name) || { sessions: 0, orders: 0 };
      return {
        channel: name,
        sessions: g.sessions,
        allVisits: hitsByChannel.get(name) || 0, // anonymous real visits in this channel
        visitors: (vByChannel.get(name) || {}).sessions || 0,       // server-counted sessions
        visitorLoads: (vByChannel.get(name) || {}).landings || 0,   // server-counted page loads
        share: Number(((g.sessions / totalSrcSessions) * 100).toFixed(2)),
        orders: g.orders,
        conversion_rate: g.sessions > 0 ? Number(((g.orders / g.sessions) * 100).toFixed(2)) : null,
      };
    })
      // Show only channels that actually have data in the window (Shopify hides
      // empty channels) — but always keep Direct as the anchor row.
      .filter((c) => c.channel === 'Direct' || c.sessions > 0 || c.orders > 0 || c.allVisits > 0 || c.visitors > 0);

    // Reconciling row: the per-channel orders above only count orders matched to
    // a tracked visit (orders.utm_tracking_id). Real orders with no tracked
    // session — direct, untracked, or placed outside a tracked visit — are in
    // `totals.orders` but belong to no channel, so the channel orders would
    // otherwise sum to LESS than the headline Orders number and look wrong.
    // Surface the remainder explicitly so the breakdown always reconciles.
    const attributedOrders = channelGroups.reduce((n, c) => n + (Number(c.orders) || 0), 0);
    const untrackedOrders = Math.max(0, (Number(totals.orders) || 0) - attributedOrders);
    if (untrackedOrders > 0) {
      channelGroups.push({
        channel: 'Direct / untracked',
        sessions: 0,
        share: 0,
        orders: untrackedOrders,
        // No tracked visits for these orders, so a visit→order rate is N/A.
        conversion_rate: null,
        untracked: true,
      });
    }

    // A self-referral host stored as the source (e.g. "soxbaesocks.com") is
    // relabelled "direct" for display, so our own domains never show up as a
    // traffic source in the drill-down — same rule the channel roll-up uses.
    // Normalise common provider aliases so the same channel isn't split across
    // rows (e.g. utm_source=fb and =facebook, or ig and instagram).
    const SRC_ALIAS = {
      fb: 'facebook', 'facebook.com': 'facebook', 'm.facebook.com': 'facebook',
      'l.facebook.com': 'facebook', 'lm.facebook.com': 'facebook', meta: 'facebook',
      ig: 'instagram', 'instagram.com': 'instagram', 'l.instagram.com': 'instagram',
      'google.com': 'google', 'g': 'google',
    };
    const cleanSource = (src) => {
      if (isOwnHost(src, selfHosts)) return 'direct';
      const k = String(src || '').trim().toLowerCase();
      return SRC_ALIAS[k] || src;
    };

    // Granular source/medium rows kept for CSV / drill-down.
    const sources = sourceRows.map((r) => {
      const sess = Number(r.sessions) || 0;
      const ord = Number(r.orders) || 0;
      return {
        source: cleanSource(r.source), medium: r.medium, sessions: sess,
        share: Number(((sess / totalSrcSessions) * 100).toFixed(2)),
        orders: ord,
        conversion_rate: sess > 0 ? Number(((ord / sess) * 100).toFixed(2)) : null,
      };
    }).slice(0, 25);

    // Campaign rows (source/medium/campaign) with orders, revenue & conversion —
    // the data that used to live on the UTM Analytics page, now reconciled.
    // "Other websites & apps" broken down by the actual site. Visits without
    // UTM tags store the referring host (or a known name like youtube) as the
    // source, so group those by a readable site name.
    const SITE_NAMES = {
      youtube: 'YouTube', twitter: 'X (Twitter)', linkedin: 'LinkedIn', bing: 'Bing', duckduckgo: 'DuckDuckGo',
      pinterest: 'Pinterest', reddit: 'Reddit', quora: 'Quora', snapchat: 'Snapchat', telegram: 'Telegram',
      threads: 'Threads', yahoo: 'Yahoo', amazon: 'Amazon', flipkart: 'Flipkart', meesho: 'Meesho', myntra: 'Myntra',
    };
    const siteName = (src) => {
      let h = String(src || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#:].*$/, '');
      h = h.replace(/^(www|m|l|lm|in|mobile|web|t)\./, '');
      const base = h.split('.').slice(-2, -1)[0] || h; // pinterest.co.uk → pinterest
      const key = /\.(co|com|org|net|gov|ac)\.[a-z]{2}$/.test(h) ? h.split('.').slice(-3, -2)[0] : base;
      return SITE_NAMES[key] || SITE_NAMES[h] || h || 'Unknown site';
    };
    const siteAcc = new Map();
    for (const r of campaignRows) {
      if (channelOf(r.source, r.medium, selfHosts) !== 'Referral') continue;
      const name = siteName(r.source);
      const a = siteAcc.get(name) || { site: name, sessions: 0, orders: 0, revenue: 0, campaigns: new Set() };
      a.sessions += Number(r.sessions) || 0;
      a.orders += Number(r.orders) || 0;
      a.revenue += Number(r.revenue) || 0;
      if (r.campaign && r.campaign !== 'none') a.campaigns.add(r.campaign);
      siteAcc.set(name, a);
    }
    const otherSites = [...siteAcc.values()].map((a) => ({
      site: a.site,
      sessions: a.sessions,
      orders: a.orders,
      revenue: Math.round(a.revenue),
      share: Number(((a.sessions / totalSrcSessions) * 100).toFixed(2)),
      conversion_rate: a.sessions > 0 ? Number(((a.orders / a.sessions) * 100).toFixed(2)) : null,
      campaigns: [...a.campaigns].slice(0, 5),
    })).sort((x, y) => y.sessions - x.sessions || y.orders - x.orders);

    const campaigns = campaignRows.map((r) => {
      const sess = Number(r.sessions) || 0;
      const ord = Number(r.orders) || 0;
      return {
        channel: channelOf(r.source, r.medium, selfHosts),
        source: cleanSource(r.source), medium: r.medium, campaign: r.campaign,
        // Ad set (utm_term), ad (utm_content) and the operator's creative code
        // (utm_creative) so the report mirrors Meta's campaign → ad set → ad.
        adset: r.adset, ad: r.ad, creative: r.creative,
        sessions: sess,
        share: Number(((sess / totalSrcSessions) * 100).toFixed(2)),
        orders: ord,
        revenue: Math.round(Number(r.revenue) || 0),
        conversion_rate: sess > 0 ? Number(((ord / sess) * 100).toFixed(2)) : null,
      };
    }).slice(0, 1000);

    // Reconciliation row: the campaign rows above only count orders matched to
    // a tracked visit (utm_tracking_id). Surface the remainder — real orders
    // with no tracked session — as one "(untracked)" row so this table sums to
    // the headline Orders instead of silently dropping sales. Computed from the
    // FULL campaignRows (not the sliced display set) so the math is exact.
    const campAttrOrders = campaignRows.reduce((n, r) => n + (Number(r.orders) || 0), 0);
    const campAttrRev = campaignRows.reduce((n, r) => n + (Number(r.revenue) || 0), 0);
    const campUntracked = Math.max(0, (Number(totals.orders) || 0) - campAttrOrders);
    const campUntrackedRev = Math.max(0, Math.round(Number(totals.revenue) || 0) - campAttrRev);
    if (campUntracked > 0) {
      campaigns.push({
        channel: 'Direct / untracked',
        source: '(untracked)', medium: 'none', campaign: 'none', adset: 'none', ad: 'none', creative: 'none',
        sessions: 0, share: 0, orders: campUntracked, revenue: campUntrackedRev, conversion_rate: null,
      });
    }

    // Paid vs Organic vs Direct — the top-level split operators manage against.
    // Paid = any paid medium (paid/cpc/ppc/display/retargeting/sem). Direct =
    // no/own source. Everything else (organic search, social, referral, email,
    // sms) rolls into Organic. Untracked orders fold into Direct so the three
    // buckets reconcile with the headline Orders.
    const splitBucket = (source, medium) => {
      const s = String(source || '').toLowerCase().trim();
      if (!s || s === 'direct' || s === '(direct)' || s === 'none' || s === '(none)' || s === '(untracked)' || isOwnHost(s, selfHosts)) return 'Direct';
      return isPaidMedium(medium) ? 'Paid' : 'Organic';
    };
    const splitAcc = { Paid: { sessions: 0, orders: 0, revenue: 0 }, Organic: { sessions: 0, orders: 0, revenue: 0 }, Direct: { sessions: 0, orders: 0, revenue: 0 } };
    campaignRows.forEach((r) => {
      const b = splitAcc[splitBucket(r.source, r.medium)];
      b.sessions += Number(r.sessions) || 0;
      b.orders += Number(r.orders) || 0;
      b.revenue += Number(r.revenue) || 0;
    });
    // Orders with no tracked session are unattributed → count them as Direct.
    splitAcc.Direct.orders += campUntracked;
    splitAcc.Direct.revenue += campUntrackedRev;
    const trafficSplit = ['Paid', 'Organic', 'Direct'].map((type) => {
      const a = splitAcc[type];
      // Conversion only from orders tied to a tracked visit — untracked orders
      // (folded into Direct) have no visit, so they'd push Direct over 100%.
      const tracked = a.orders - (type === 'Direct' ? campUntracked : 0);
      return {
        type, sessions: a.sessions, orders: a.orders, revenue: Math.round(a.revenue),
        conversion_rate: a.sessions > 0 ? Number(((tracked / a.sessions) * 100).toFixed(2)) : null,
      };
    });

    // Per India day: visits (server-counted visit_hits; tracked sessions as the
    // fallback before it existed) and orders placed (cancelled left out), so
    // the page can draw visits and conversion rate over time. Plus the pages
    // visitors landed on first (utm_tracking.landing_page, path only).
    const istDayCol = `DATE(CONVERT_TZ(created_at, '+00:00', '+05:30'))`;
    const T = { type: QueryTypes.SELECT };
    const dRepl = { startDay: startDayOf(start), endDay: dayOf(end), start, end, bot: BOT_SQL_REGEXP, ...(hasBrand ? { brandId: brandIdNum } : {}) };
    const [vDays, sDays, oDays, lpRows] = await Promise.all([
      sequelize.query(`SELECT day, SUM(landings) AS landings, SUM(sessions) AS sessions FROM visit_hits
                        WHERE day BETWEEN :startDay AND :endDay${bFilt} GROUP BY day`, { ...T, replacements: dRepl }).catch(() => []),
      sequelize.query(`SELECT ${istDayCol} AS day, utm_source AS source, utm_medium AS medium,
                               COUNT(DISTINCT session_id) AS sessions FROM utm_tracking
                        WHERE created_at BETWEEN :start AND :end AND ${NOT_BOT}${bFilt}
                        GROUP BY day, source, medium`, { ...T, replacements: dRepl }),
      sequelize.query(`SELECT DATE(CONVERT_TZ(o.created_at, '+00:00', '+05:30')) AS day,
                               u.utm_source AS source, u.utm_medium AS medium,
                               COUNT(*) AS orders, SUM(o.final_amount) AS revenue
                          FROM orders o LEFT JOIN utm_tracking u ON u.id = o.utm_tracking_id
                         WHERE o.created_at BETWEEN :start AND :end
                           AND (o.status IS NULL OR LOWER(o.status) NOT IN ('cancelled','order cancelled'))
                           ${hasBrand ? 'AND o.brand_id = :brandId' : ''}
                         GROUP BY day, source, medium`, { ...T, replacements: dRepl }),
      sequelize.query(`SELECT SUBSTRING_INDEX(SUBSTRING_INDEX(landing_page, '?', 1), '#', 1) AS url,
                               utm_source AS source, utm_medium AS medium, COUNT(DISTINCT session_id) AS sessions
                         FROM utm_tracking
                        WHERE created_at BETWEEN :start AND :end AND landing_page IS NOT NULL AND landing_page <> ''
                          AND ${NOT_BOT}${bFilt}
                        GROUP BY url, source, medium`, { ...T, replacements: dRepl }),
    ]);
    const dKey = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
    const dayMap = new Map();
    const at = (d) => { const k = dKey(d); if (!dayMap.has(k)) dayMap.set(k, { day: k, visits: 0, landings: 0, trackedSessions: 0, orders: 0, value: 0 }); return dayMap.get(k); };
    for (const r of vDays) { const x = at(r.day); x.visits = Number(r.sessions) || 0; x.landings = Number(r.landings) || 0; }
    for (const r of sDays) at(r.day).trackedSessions += Number(r.sessions) || 0;
    for (const r of oDays) {
      const x = at(r.day);
      x.orders += Number(r.orders) || 0;
      x.value += Number(r.revenue) || 0;
    }
    const daily = [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day)).map((x) => {
      const base = x.visits || x.trackedSessions;
      return { ...x, conversion: base > 0 ? Number(((x.orders / base) * 100).toFixed(2)) : null };
    });
    // Same page on different hosts / trailing slash → one row, by path.
    const lpMap = new Map();
    const scopedLandingPages = lpRows.map((r) => {
      let path = String(r.url || '').trim();
      try { path = new URL(path, 'https://x.invalid').pathname; } catch (_) { /* keep raw */ }
      path = (path.replace(/\/+$/, '') || '/').slice(0, 200);
      lpMap.set(path, (lpMap.get(path) || 0) + (Number(r.sessions) || 0));
      return { ...r, path };
    });
    const lpTotal = [...lpMap.values()].reduce((a, v) => a + v, 0);
    const landingPages = [...lpMap.entries()].map(([path, sessions]) => ({
      path, sessions, share: lpTotal > 0 ? Number(((sessions / lpTotal) * 100).toFixed(2)) : 0,
      type: path === '/' ? 'Home' : /^\/products?\//.test(path) ? 'Product' : /^\/(collections?|categories|category|shop)\b/.test(path) ? 'Collection' : /^\/cart\b/.test(path) ? 'Cart' : /^\/(blogs?|journal)\b/.test(path) ? 'Blog' : 'Page',
    })).sort((a, b) => b.sessions - a.sessions).slice(0, 15);

    // Tracked visits by hour of the day (India time) and by device type, for
    // the Traffic page's charts. Device is read from the browser's user agent
    // (the store-counted figures may not exist for a store).
    let hourly = [];
    let trackedDevices = [];
    let scopedDevices = [];
    let scopedHours = [];
    try {
      const [h, d] = await Promise.all([
        sequelize.query(
          `SELECT HOUR(CONVERT_TZ(created_at, '+00:00', '+05:30')) AS hour, utm_source AS source, utm_medium AS medium,
                   COUNT(DISTINCT session_id) AS sessions
             FROM utm_tracking WHERE created_at BETWEEN :start AND :end AND ${NOT_BOT}${bFilt}
            GROUP BY hour, source, medium`,
          { replacements: repl, type: QueryTypes.SELECT }),
        sequelize.query(
          `SELECT CASE
                    WHEN LOWER(user_agent) LIKE '%ipad%' OR LOWER(user_agent) LIKE '%tablet%'
                      OR (LOWER(user_agent) LIKE '%android%' AND LOWER(user_agent) NOT LIKE '%mobile%') THEN 'tablet'
                    WHEN LOWER(user_agent) LIKE '%mobi%' OR LOWER(user_agent) LIKE '%iphone%' OR LOWER(user_agent) LIKE '%android%' THEN 'mobile'
                    WHEN user_agent IS NULL OR user_agent = '' THEN 'unknown'
                    ELSE 'desktop' END AS device,
                  utm_source AS source, utm_medium AS medium, COUNT(DISTINCT session_id) AS sessions
             FROM utm_tracking WHERE created_at BETWEEN :start AND :end AND ${NOT_BOT}${bFilt}
            GROUP BY device, source, medium`,
          { replacements: repl, type: QueryTypes.SELECT }),
      ]);
      scopedHours = h;
      const byHour = new Map();
      for (const r of h) byHour.set(Number(r.hour), (byHour.get(Number(r.hour)) || 0) + (Number(r.sessions) || 0));
      hourly = Array.from({ length: 24 }, (_, i) => ({ hour: i, visits: byHour.get(i) || 0 }));
      scopedDevices = d;
      const deviceTotals = new Map();
      for (const r of d) deviceTotals.set(r.device, (deviceTotals.get(r.device) || 0) + (Number(r.sessions) || 0));
      trackedDevices = [...deviceTotals].map(([device, visits]) => ({ device, visits })).sort((a, b) => b.visits - a.visits);
    } catch (e) {
      logger.warn && logger.warn('hourly/device breakdown skipped: ' + e.message);
    }

    const acquisition = acquisitionReports({
      campaigns: campaignRows, funnel: funnelRows, visitDays: sDays, orderDays: oDays,
      landingPages: scopedLandingPages, devices: scopedDevices, hours: scopedHours, selfHosts,
    });

    // The latest 10 tracked visits, one by one, plus a check across all of them —
    // to see what the Visits number is made of (an ad tap, someone browsing,
    // the same phone coming back, or a page nobody looked at).
    let visitCheck = null;
    try {
      // Every tap on a Meta ad or post gets its own click id; the same id on
      // many visits means one link was copied and shared (WhatsApp, Telegram…).
      const FBCLID = `SUBSTRING_INDEX(SUBSTRING_INDEX(SUBSTRING_INDEX(u.landing_page, 'fbclid=', -1), '&', 1), '#', 1)`;
      const [summary, latest, clickIds] = await Promise.all([
        sequelize.query(
          `SELECT COUNT(DISTINCT u.session_id) AS visits,
                  COUNT(DISTINCT CONCAT(COALESCE(u.ip_address,''), '|', COALESCE(u.user_agent,''))) AS devices,
                  COUNT(DISTINCT CASE WHEN u.landing_page LIKE '%fbclid=%' THEN u.session_id END) AS fbclid,
                  COUNT(DISTINCT CASE WHEN u.landing_page LIKE '%fbclid=%' THEN ${FBCLID} END) AS fbclid_ids,
                  COUNT(DISTINCT CASE WHEN u.landing_page LIKE '%utm\\_source=%' OR u.landing_page LIKE '%utm\\_campaign=%' THEN u.session_id END) AS paid,
                  COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM funnel_events fe WHERE fe.session_id = u.session_id) THEN u.session_id END) AS active
             FROM utm_tracking u
            WHERE u.created_at BETWEEN :start AND :end AND ${notBot('u.')}${bFiltU}`,
          { replacements: repl, type: QueryTypes.SELECT }),
        sequelize.query(
          `SELECT u.created_at, u.utm_source, u.utm_medium, u.utm_campaign, u.landing_page, u.referrer,
                  u.user_agent, u.ip_address,
                  (SELECT GROUP_CONCAT(DISTINCT fe.event) FROM funnel_events fe WHERE fe.session_id = u.session_id) AS events
             FROM utm_tracking u
            WHERE u.created_at BETWEEN :start AND :end AND ${notBot('u.')}${bFiltU}
            ORDER BY u.created_at DESC LIMIT 10`,
          { replacements: repl, type: QueryTypes.SELECT }),
        sequelize.query(
          `SELECT ${FBCLID} AS id, COUNT(DISTINCT u.session_id) AS uses
             FROM utm_tracking u
            WHERE u.created_at BETWEEN :start AND :end AND u.landing_page LIKE '%fbclid=%' AND ${notBot('u.')}${bFiltU}
            GROUP BY id HAVING uses > 1`,
          { replacements: repl, type: QueryTypes.SELECT }),
      ]);
      // Meta's link clicks for the same India days, when the store's ad
      // account is connected (Ads tab, synced every 3 hours). Null = unknown.
      let metaClicks = null;
      try {
        const [m] = await sequelize.query(
          `SELECT COUNT(*) AS n, COALESCE(SUM(clicks), 0) AS clicks FROM ad_spend_daily
            WHERE day BETWEEN :startDay AND :endDay${hasBrand ? ' AND brand_id = :brandId' : ''}`,
          { replacements: { startDay: startDayOf(start), endDay: dayOf(end), ...(hasBrand ? { brandId: brandIdNum } : {}) }, type: QueryTypes.SELECT });
        if (m && Number(m.n) > 0) metaClicks = Number(m.clicks) || 0;
      } catch (_) { /* no ad spend synced yet */ }
      // Where on Meta the ad visits came from, named as Ads Manager names it
      // (Platform · Placement · Device): Meta's own delivery per placement
      // (synced from the connected ad account, Ads tab) next to our visits
      // whose ad link carried placement={{placement}}.
      let placements = [];
      try {
        const { fromInsights, fromUrlValue } = require('../utils/metaPlacement');
        const PLACEMENT = `SUBSTRING_INDEX(SUBSTRING_INDEX(SUBSTRING_INDEX(u.landing_page, 'placement=', -1), '&', 1), '#', 1)`;
        const [ours, meta] = await Promise.all([
          sequelize.query(
            `SELECT ${PLACEMENT} AS placement,
                    COUNT(DISTINCT u.session_id) AS visits,
                    COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM funnel_events fe WHERE fe.session_id = u.session_id) THEN u.session_id END) AS active,
                    COUNT(DISTINCT o.id) AS orders
               FROM utm_tracking u
               LEFT JOIN orders o ON o.utm_tracking_id = u.id
                    AND (o.status IS NULL OR LOWER(o.status) NOT IN ('cancelled','order cancelled'))
              WHERE u.created_at BETWEEN :start AND :end AND u.landing_page LIKE '%placement=%' AND ${notBot('u.')}${bFiltU}
              GROUP BY placement`,
            { replacements: repl, type: QueryTypes.SELECT }),
          sequelize.query(
            `SELECT platform, position, device, SUM(spend) AS spend, SUM(impressions) AS impressions,
                    SUM(link_clicks) AS link_clicks, SUM(landing_page_views) AS lpv
               FROM ad_placement_daily
              WHERE day BETWEEN :startDay AND :endDay${hasBrand ? ' AND brand_id = :brandId' : ''}
              GROUP BY platform, position, device`,
            { replacements: { startDay: startDayOf(start), endDay: dayOf(end), ...(hasBrand ? { brandId: brandIdNum } : {}) }, type: QueryTypes.SELECT })
            .catch(() => []),
        ]);
        const byKey = new Map();
        const row = (platform, placement) => {
          const k = `${platform}|${placement}`;
          if (!byKey.has(k)) byKey.set(k, { platform, placement, devices: [], spend: 0, impressions: 0, linkClicks: 0, landingPageViews: 0, visits: 0, active: 0, orders: 0, fromMeta: false });
          return byKey.get(k);
        };
        for (const m of meta) {
          const l = fromInsights(m.platform, m.position, m.device);
          const r = row(l.platform, l.placement);
          r.fromMeta = true;
          if (l.device && !r.devices.includes(l.device)) r.devices.push(l.device);
          r.spend += Number(m.spend) || 0;
          r.impressions += Number(m.impressions) || 0;
          r.linkClicks += Number(m.link_clicks) || 0;
          r.landingPageViews += Number(m.lpv) || 0;
        }
        for (const o of ours) {
          const l = fromUrlValue(o.placement);
          const r = row(l.platform, l.placement);
          r.visits += Number(o.visits) || 0;
          r.active += Number(o.active) || 0;
          r.orders += Number(o.orders) || 0;
        }
        placements = [...byKey.values()]
          .filter((r) => r.impressions > 0 || r.visits > 0)
          .map((r) => ({ ...r, spend: Math.round(r.spend * 100) / 100 }))
          .sort((x, y) => (y.landingPageViews - x.landingPageViews) || (y.visits - x.visits) || (y.impressions - x.impressions));
      } catch (e) {
        logger.warn && logger.warn('placement breakdown skipped: ' + e.message);
      }
      const usesOf = new Map(clickIds.map((r) => [r.id, Number(r.uses) || 0]));
      const fbclidOf = (url) => { const m = /[?&]fbclid=([^&#]*)/.exec(String(url || '')); return m ? m[1] : null; };
      const sm = summary[0] || {};
      const maskIp = (ip) => {
        const a = String(ip || '').replace(/^::ffff:/, '');
        if (/^\d+\.\d+\.\d+\.\d+$/.test(a)) return a.replace(/\.\d+$/, '.x');
        return a ? a.split(':').slice(0, 3).join(':') + ':…' : '';
      };
      const deviceOf = (ua) => {
        const u = String(ua || '');
        const app = /Instagram/i.test(u) ? 'Instagram app' : /FBAN|FBAV|FB_IAB|FBIOS|FB4A|\[FB/i.test(u) ? 'Facebook app'
          : /WhatsApp/i.test(u) ? 'WhatsApp' : /\bGSA\//.test(u) ? 'Google app' : '';
        const os = /iPhone|iPad|iOS/i.test(u) ? 'iPhone' : /Android/i.test(u) ? 'Android' : /Windows/i.test(u) ? 'Windows'
          : /Mac OS X|Macintosh/i.test(u) ? 'Mac' : /Linux/i.test(u) ? 'Linux' : 'Unknown';
        const browser = app || (/Edg\//.test(u) ? 'Edge' : /SamsungBrowser/.test(u) ? 'Samsung Internet'
          : /CriOS|Chrome\//.test(u) ? 'Chrome' : /Firefox|FxiOS/.test(u) ? 'Firefox' : /Safari\//.test(u) ? 'Safari' : 'Other');
        return `${browser} · ${os}`;
      };
      const pathOf = (url) => { try { const x = new URL(url, 'https://x.invalid'); return x.pathname; } catch (_) { return ''; } };
      visitCheck = {
        visits: Number(sm.visits) || 0,
        devices: Number(sm.devices) || 0,
        fbclid: Number(sm.fbclid) || 0,
        fbclidIds: Number(sm.fbclid_ids) || 0,
        metaClicks,
        placements,
        paid: Number(sm.paid) || 0,
        active: Number(sm.active) || 0,
        latest: latest.map((r) => ({
          at: r.created_at,
          source: r.utm_source || 'direct',
          medium: r.utm_medium || '',
          campaign: r.utm_campaign || '',
          page: pathOf(r.landing_page),
          adClick: !!fbclidOf(r.landing_page),
          // How many visits in the period opened with this same click id.
          clickUses: usesOf.get(fbclidOf(r.landing_page)) || (fbclidOf(r.landing_page) ? 1 : 0),
          referrer: hostOf(r.referrer),
          device: deviceOf(r.user_agent),
          ip: maskIp(r.ip_address),
          did: r.events ? String(r.events).split(',') : [],
        })),
      };
    } catch (e) {
      logger.warn && logger.warn('visit check skipped: ' + e.message);
    }

    res.json({
      success: true,
      visitCheck,
      hourly,
      trackedDevices,
      range: { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) },
      // First India day the report shows (see TRAFFIC_DATA_FROM).
      dataFrom: TRAFFIC_DATA_FROM,
      dayCountsFrom: TRAFFIC_DAY_FROM,
      brandId: hasBrand ? brandIdNum : null,
      daily,
      landingPages,
      brands: rows.sort((a, b) => b.revenue - a.revenue),
      totals,
      channels: channelGroups,
      sources,
      trafficSplit,
      acquisition,
      campaigns,
      dropOff: { channels: dropOff, totals: dropTotals },
      otherSites,
      visitors, // server-counted visits (null until the visit_hits table exists)
    });
  } catch (error) {
    logger.error('getBrandTraffic report failed: ' + error.message);
    res.status(500).json({ success: false, message: 'Failed to build traffic report', error: error.message });
  }
};

// GET /api/reports/revenue-profit?startDate=&endDate=
// Revenue & gross-profit report. The backend returns the raw, non-opinionated
// figures per brand (revenue, COGS, order count, unit count); the dashboard then
// applies the per-order cost knobs (shipping, service charge, CPP) live so the
// operator can tweak CPP — which varies per campaign — without a round-trip.
//
// COGS = Σ(variation cost_price × qty). Items with no cost_price (NULL, or a
// non-variation line) count as 0, exactly as requested — so profit is an UPPER
// bound until cost prices are filled in. Same order set as the traffic report:
// every placed order in the window except genuinely cancelled ones.
exports.getRevenueProfit = async (req, res) => {
  try {
    const { start, end } = parseRange(req.query);
    const { STAGE_SQL, JOINS, REFUND_SQL } = require('../services/salesReportService.js');
    const { getBrandGst } = require('../services/invoiceService.js');
    const repl = { start, end };

    const brands = await sequelize.query(
      `SELECT id, name, COALESCE(display_name, name) AS display_name FROM brands ORDER BY id`,
      { type: QueryTypes.SELECT }
    );

    // Order-level figures per brand, on the Shopify basis: a sale counts when
    // the order is PLACED (not when it is delivered), so revenue lines up with
    // the period's shipping, fees and ad spend. Cancelled and RTO orders are
    // not sales; customer returns come off through their refunds.
    // ?basis=delivered switches to cash-in-hand: only orders delivered (or
    // delivered then returned) count, COGS on the units delivered.
    const basis = req.query.basis === 'delivered' ? 'delivered' : 'placed';
    const SOLD = basis === 'delivered'
      ? `${STAGE_SQL} IN ('delivered','returned')`
      : `${STAGE_SQL} NOT IN ('cancelled','rto')`;
    const KEPT = basis === 'delivered'
      ? `${STAGE_SQL} = 'delivered'`
      : `${STAGE_SQL} NOT IN ('cancelled','rto','returned')`;
    const ord = await sequelize.query(
      `SELECT o.brand_id,
              SUM(${STAGE_SQL} IN ('delivered','returned')) AS delivered,
              SUM(${STAGE_SQL} IN ('delivered','returned','rto','in_transit','problems')) AS shipped,
              SUM(${STAGE_SQL} = 'rto') AS rto,
              SUM(CASE WHEN ${SOLD} THEN 1 ELSE 0 END) AS sold,
              SUM(CASE WHEN ${SOLD} THEN o.final_amount ELSE 0 END) AS gross,
              SUM(CASE WHEN ${SOLD} THEN ${REFUND_SQL} ELSE 0 END) AS refunds,
              SUM(CASE WHEN ${SOLD} AND LOWER(o.payment_type) <> 'cod' THEN 1 ELSE 0 END) AS prepaid_orders,
              SUM(CASE WHEN ${SOLD} AND LOWER(o.payment_type) = 'cod' THEN 1 ELSE 0 END) AS cod_orders,
              SUM(CASE WHEN ${SOLD} AND LOWER(o.payment_type) <> 'cod' THEN o.final_amount ELSE 0 END) AS prepaid_gross,
              SUM(CASE WHEN ${SOLD} AND LOWER(o.payment_type) = 'cod' THEN o.final_amount ELSE 0 END) AS cod_gross
         FROM orders o ${JOINS}
        WHERE o.created_at BETWEEN :start AND :end
        GROUP BY o.brand_id`,
      { replacements: repl, type: QueryTypes.SELECT }
    );

    // COGS on the units sold (orders placed in the period, less cancelled,
    // RTO'd and returned ones, which go back to stock). cost_price missing → 0
    // (flagged).
    const cogs = await sequelize.query(
      `SELECT o.brand_id,
              COALESCE(SUM(COALESCE(pv.cost_price, 0) * oi.quantity), 0) AS cogs,
              COALESCE(SUM(oi.quantity), 0) AS units,
              COALESCE(SUM(CASE WHEN pv.cost_price IS NULL OR pv.cost_price = 0 THEN oi.quantity ELSE 0 END), 0) AS units_without_cost
         FROM orders o
         JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN product_variations pv ON pv.id = oi.variation_id
         ${JOINS}
        WHERE o.created_at BETWEEN :start AND :end AND ${KEPT}
        GROUP BY o.brand_id`,
      { replacements: repl, type: QueryTypes.SELECT }
    );

    // Every order PLACED in the window (all but cancelled — same set as the
    // traffic report), with its units, split by where it came from: the visit
    // it was credited to (orders.utm_tracking_id), rolled up to the traffic
    // report's channels. Orders with no tracked visit are "Direct / untracked".
    const placed = await sequelize.query(
      `SELECT o.brand_id,
              CASE WHEN o.utm_tracking_id IS NULL OR u.id IS NULL THEN 1 ELSE 0 END AS untracked,
              COALESCE(u.utm_source, 'direct') AS source,
              COALESCE(u.utm_medium, 'none')   AS medium,
              COUNT(*) AS orders,
              COALESCE(SUM(it.units), 0) AS units,
              COALESCE(SUM(o.final_amount), 0) AS value,
              SUM(${STAGE_SQL} IN ('delivered','returned')) AS delivered,
              SUM(CASE WHEN ${SOLD} THEN o.final_amount - ${REFUND_SQL} ELSE 0 END) AS revenue
         FROM orders o
         LEFT JOIN utm_tracking u ON u.id = o.utm_tracking_id
         LEFT JOIN (SELECT order_id, SUM(quantity) AS units FROM order_items GROUP BY order_id) it ON it.order_id = o.id
         ${JOINS}
        WHERE o.created_at BETWEEN :start AND :end
          AND (o.status IS NULL OR LOWER(o.status) NOT IN ('cancelled','order cancelled'))
        GROUP BY o.brand_id, untracked, source, medium`,
      { replacements: repl, type: QueryTypes.SELECT }
    );
    const allBrands = await sequelize.query('SELECT domain FROM brands', { type: QueryTypes.SELECT });
    const selfHosts = new Set(allBrands
      .map((b) => String(b.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:?#].*$/, '').replace(/^www\./, ''))
      .filter(Boolean));

    // Real ad spend synced from Meta (Reports → Ads), per store, by the Meta
    // day in the range. A store with no rows keeps the manual per-unit figure
    // on the page. The table may not exist yet before the first sync.
    const ymdIst = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10);
    const adSpendMap = new Map();
    try {
      const spendRows = await sequelize.query(
        `SELECT brand_id, SUM(spend) AS spend, MAX(updated_at) AS updated_at
           FROM ad_spend_daily
          WHERE day BETWEEN :startDay AND :endDay AND brand_id IS NOT NULL
          GROUP BY brand_id`,
        { replacements: { startDay: ymdIst(start), endDay: ymdIst(end) }, type: QueryTypes.SELECT }
      );
      for (const r of spendRows) adSpendMap.set(Number(r.brand_id), { spend: Number(r.spend) || 0, updatedAt: r.updated_at });
    } catch (e) {
      logger.warn && logger.warn('ad_spend_daily skipped: ' + e.message);
    }

    const ordMap = new Map(ord.map((r) => [r.brand_id, r]));
    const cogsMap = new Map(cogs.map((c) => [c.brand_id, c]));
    const n = (v) => Number(v) || 0;

    // Placed orders per brand, and per brand × channel for the source table.
    const placedByBrand = new Map();
    const srcAcc = new Map();
    for (const r of placed) {
      const channel = Number(r.untracked) ? 'Direct / untracked' : channelOf(r.source, r.medium, selfHosts);
      const pb = placedByBrand.get(r.brand_id) || { orders: 0, units: 0, value: 0 };
      pb.orders += n(r.orders); pb.units += n(r.units); pb.value += n(r.value);
      placedByBrand.set(r.brand_id, pb);
      const key = `${r.brand_id}\u0001${channel}`;
      const a = srcAcc.get(key) || { brandId: r.brand_id, channel, orders: 0, units: 0, value: 0, delivered: 0, revenue: 0 };
      a.orders += n(r.orders); a.units += n(r.units); a.value += n(r.value); a.delivered += n(r.delivered); a.revenue += n(r.revenue);
      srcAcc.set(key, a);
    }
    const sourceRows = [...srcAcc.values()].map((a) => ({ ...a, value: Math.round(a.value), revenue: Math.round(a.revenue) }));

    const rows = [];
    for (const b of brands) {
      const r = ordMap.get(b.id) || {};
      const c = cogsMap.get(b.id) || {};
      const gross = n(r.gross), refunds = n(r.refunds);
      const revenue = gross - refunds;
      // Prices are GST-inclusive: back the brand's GST out of net revenue.
      const gst = await getBrandGst(b.id);
      const rate = gst.rate || 0;
      const revenueExGst = rate ? revenue / (1 + rate / 100) : revenue;
      const pb = placedByBrand.get(b.id) || { orders: 0, units: 0, value: 0 };
      const row = {
        brandId: b.id,
        brand: b.display_name,
        placedOrders: pb.orders,         // every order received in the period (not cancelled)
        placedUnits: pb.units,
        placedValue: Math.round(pb.value),
        orders: n(r.delivered),          // delivered orders
        soldOrders: n(r.sold),           // the revenue base: placed, not cancelled or RTO
        shippedOrders: n(r.shipped),     // forward shipping was paid on these
        rtoOrders: n(r.rto),             // already inside shippedOrders — not charged again
        units: n(c.units),
        unitsWithoutCost: n(c.units_without_cost),
        grossRevenue: Math.round(gross),
        refunds: Math.round(refunds),
        revenue: Math.round(revenue),
        gstRate: gst.rate,
        revenueExGst: Math.round(revenueExGst),
        prepaidOrders: n(r.prepaid_orders),
        codOrders: n(r.cod_orders),
        prepaidRevenue: Math.round(n(r.prepaid_gross)),
        codRevenue: Math.round(n(r.cod_gross)),
        cogs: Math.round(n(c.cogs)),
        // Meta ad spend for the period (null = no synced data → manual figure on the page).
        adSpend: adSpendMap.has(b.id) ? Math.round(adSpendMap.get(b.id).spend) : null,
        adSpendSource: adSpendMap.has(b.id) ? 'meta' : null,
      };
      if (row.placedOrders || row.orders || row.shippedOrders || row.rtoOrders || row.adSpend) rows.push(row);
    }

    const totals = rows.reduce((t, r) => {
      for (const k of ['placedOrders', 'placedUnits', 'placedValue', 'orders', 'soldOrders', 'shippedOrders', 'rtoOrders', 'units', 'unitsWithoutCost', 'grossRevenue', 'refunds', 'revenue', 'revenueExGst', 'prepaidOrders', 'codOrders', 'prepaidRevenue', 'codRevenue', 'cogs']) t[k] += r[k];
      return t;
    }, { placedOrders: 0, placedUnits: 0, placedValue: 0, orders: 0, soldOrders: 0, shippedOrders: 0, rtoOrders: 0, units: 0, unitsWithoutCost: 0, grossRevenue: 0, refunds: 0, revenue: 0, revenueExGst: 0, prepaidOrders: 0, codOrders: 0, prepaidRevenue: 0, codRevenue: 0, cogs: 0 });

    const ymd = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10);
    res.json({
      success: true,
      range: { startDate: ymd(start), endDate: ymd(end) },
      basis,
      // Cost assumptions the UI applies live (editable there):
      // shipping per shipped order, return shipping per RTO order, payment
      // gateway % on prepaid revenue, COD handling % on COD revenue.
      defaults: { shippingPerOrder: 90, gatewayPct: 2, codPct: 2 }, // shipping rate already covers the RTO return leg
      brands: rows.sort((a, b) => b.revenue - a.revenue),
      totals: { ...totals, adSpendFromMeta: rows.reduce((t, r) => t + (r.adSpend || 0), 0) },
      // Orders received per brand × source (channel names as in the traffic report).
      sources: sourceRows,
    });
  } catch (error) {
    logger.error('getRevenueProfit report failed: ' + error.message);
    res.status(500).json({ success: false, message: 'Failed to build revenue/profit report', error: error.message });
  }
};

// GET /api/reports/sales-summary?startDate=&endDate=&brandId=
// The Reports Overview: pipeline, net sales, rates, brands, trend, products,
// RTO by courier/state, returns by reason — services/salesReportService.js.
exports.getSalesSummary = async (req, res) => {
  try {
    const { start, end } = parseRange(req.query);
    const brandId = parseInt(req.query.brandId, 10) || null;
    const data = await require('../services/salesReportService.js').salesSummary({ start, end, brandId });
    res.json({ success: true, ...data });
  } catch (error) {
    logger.error('getSalesSummary failed: ' + error.message);
    res.status(500).json({ success: false, message: 'Failed to build the sales report', error: error.message });
  }
};

// GET /api/reports/missing-cost-prices
// Lists ACTIVE product variations that have no cost price set (NULL or 0) — the
// exact rows that make the Revenue & Profit report an upper bound. Returns enough
// to identify and jump to each product so staff can fill the cost in.
exports.getMissingCostPrices = async (req, res) => {
  try {
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 500, 2000));
    const rows = await sequelize.query(
      `SELECT pv.id            AS variation_id,
              pv.sku           AS sku,
              pv.price         AS price,
              pv.attributes    AS attributes,
              p.id             AS product_id,
              p.name           AS product_name,
              p.slug           AS slug,
              p.brand_id       AS brand_id,
              COALESCE(b.display_name, b.name) AS brand
         FROM product_variations pv
         JOIN products p ON p.id = pv.productId
         LEFT JOIN brands b ON b.id = p.brand_id
        WHERE (pv.cost_price IS NULL OR pv.cost_price = 0)
          AND pv.status = 'active'
          AND p.status = 'active'
        ORDER BY b.name, p.name, pv.id
        LIMIT ${limit}`,
      { type: QueryTypes.SELECT }
    );

    const items = rows.map(r => {
      let attrs = r.attributes;
      if (typeof attrs === 'string') { try { attrs = JSON.parse(attrs); } catch (_) { attrs = null; } }
      const variantLabel = attrs && typeof attrs === 'object'
        ? Object.values(attrs).filter(Boolean).join(' / ')
        : '';
      return {
        variationId: r.variation_id,
        productId: r.product_id,
        productName: r.product_name,
        slug: r.slug,
        brandId: r.brand_id,
        brand: r.brand,
        sku: r.sku,
        price: Number(r.price) || 0,
        variant: variantLabel,
      };
    });

    res.json({ success: true, count: items.length, limited: items.length >= limit, items });
  } catch (error) {
    logger.error('getMissingCostPrices report failed: ' + error.message);
    res.status(500).json({ success: false, message: 'Failed to load missing cost prices', error: error.message });
  }
};
