#!/usr/bin/env node
/**
 * sync-frontend-shared — single source of truth for frontend code that is
 * otherwise copy-pasted across the 7 storefronts.
 *
 * WHY A CODEGEN SCRIPT (not a shared npm package): each storefront is a
 * SEPARATE Vercel project whose Root Directory is its own folder, so a build
 * for e.g. Morbix/ cannot import files outside Morbix/. A real shared package
 * would need workspace + Vercel dashboard changes on all 7 projects at once,
 * with no staging to catch a mistake. Instead we keep ONE canonical copy in
 * shared/frontend/ and stamp it into every brand folder. Each brand still owns
 * its file on disk, so every build is byte-identical to before — zero deploy
 * risk — while there is only one place to edit.
 *
 * Usage:
 *   node scripts/sync-frontend-shared.mjs          # write brand copies
 *   node scripts/sync-frontend-shared.mjs --check   # exit 1 if any copy drifted
 *
 * After editing anything in shared/frontend/, run this and commit the result.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');

// Per-brand: slug (X-Brand-Name / tag) + folder base ('src/' for pages-router).
const BRANDS = {
  Crosscoin: { slug: 'crosscoin', base: 'src/' },
  Gripzus:   { slug: 'gripzus',   base: 'src/' },
  Morbix:    { slug: 'morbix',    base: '' },
  Soxbae:    { slug: 'soxbae',    base: '' },
  Knitwink:  { slug: 'knitwink',  base: '' },
  Velmique:  { slug: 'velmique',  base: '' },
  Velquira:  { slug: 'velquira',  base: '' },
};

// Edge request-hook file name per brand, by installed Next.js major version:
// Knitwink is on Next 16 (`proxy`), the rest on 14/15 (`middleware`).
const EDGE_FILE = {
  Crosscoin: 'middleware', Gripzus: 'middleware', Morbix: 'middleware', Soxbae: 'middleware',
  Velmique: 'middleware', Velquira: 'middleware', Knitwink: 'proxy',
};

// Retired mixed-case page paths per brand → their lowercase replacements
// (redirected 301 by the edge file; see shared/frontend/visitCounter.js).
const LEGACY_PATHS = {
  Crosscoin: {
    '/Products': '/products', '/Collections': '/collections', '/Wishlist': '/wishlist',
    '/SearchResults': '/search', '/OrderTracking': '/track-order', '/Contact': '/contact', '/About': '/about',
  },
};

// Stores whose product page is cached (ISR) and gets the colour of the card
// that was clicked through an edge rewrite to /products/<slug>/c/<colour>
// (see shared/frontend/visitCounter.js). Each needs that route.
const PDP_COLOR_REWRITE = { Morbix: true, Soxbae: true };

// Shared file → { source, dest(base, brand), brands?, vars?(brand) }
// (brands omitted = all 7; vars = extra placeholder → value replacements)
const PURCHASE_KEYS = { Crosscoin: 'cc-purchase', Morbix: 'mbx-purchase', Soxbae: 'soxbae-purchase', Knitwink: 'kw-purchase', Velmique: 'vlq-purchase', Velquira: 'vq-purchase', Gripzus: 'gz-purchase' };

const REEL_STORES = ['Crosscoin', 'Morbix', 'Soxbae'];

const DESCRIPTION_STORES = ['Crosscoin', 'Morbix', 'Soxbae', 'Velmique'];

const FILES = [
  { source: 'shared/frontend/reviewDates.js', dest: (base) => `${base}lib/reviewDates.js` },
  { source: 'shared/frontend/reviewText.js', dest: (base) => `${base}lib/reviewText.js` },
  { source: 'shared/frontend/ProductDescription.jsx', dest: (base) => `${base}components/ProductDescription.jsx`, brands: DESCRIPTION_STORES },
  { source: 'shared/frontend/descriptionImages.js', dest: (base) => `${base}lib/descriptionImages.js`, brands: DESCRIPTION_STORES },
  { source: 'shared/frontend/ProductVideos.jsx', dest: (base) => `${base}components/product/ProductVideos.jsx`, brands: REEL_STORES },
  { source: 'shared/frontend/ProductVideos.module.css', dest: (base) => `${base}components/product/ProductVideos.module.css`, brands: REEL_STORES },
  { source: 'shared/frontend/productVideos.js', dest: (base) => `${base}lib/productVideos.js`, brands: REEL_STORES },
  { source: 'shared/frontend/buyingFlow.js', dest: (base) => `${base}lib/buyingFlow.js` },
  { source: 'shared/frontend/ecommerceTracking.js', dest: (base) => `${base}utils/ecommerceTracking.js` },
  { source: 'shared/frontend/purchasePixel.js', dest: (base) => `${base}utils/purchasePixel.js` },
  { source: 'shared/frontend/thankYou.js', dest: (base) => `${base}lib/thankYou.js`, vars: (brand) => ({ __PURCHASE_KEY__: PURCHASE_KEYS[brand] }) },
  {
    // Lenis smooth scroll, mounted once in each store's root layout / _app.
    source: 'shared/frontend/SmoothScroll.jsx',
    dest: (base) => `${base}components/SmoothScroll.jsx`,
  },
  {
    source: 'shared/frontend/GoogleTagManager.jsx',
    dest: (base) => `${base}components/GoogleTagManager.jsx`,
    brands: ['Gripzus', 'Morbix', 'Soxbae', 'Knitwink', 'Velmique', 'Velquira'],
  },
  {
    source: 'shared/frontend/googleTagManager.mjs',
    dest: (base) => `${base}utils/googleTagManager.mjs`,
    brands: ['Gripzus', 'Morbix', 'Soxbae', 'Knitwink', 'Velmique', 'Velquira'],
  },
  {
    source: 'shared/frontend/pixel.js',
    dest: (base) => `${base}utils/pixel.js`,
    // Crosscoin has its own tracking layer and does not use pixel.js.
    brands: ['Gripzus', 'Morbix', 'Soxbae', 'Knitwink', 'Velmique', 'Velquira'],
  },
  {
    // Customer-facing order / payment / return status labels (all 7).
    source: 'shared/frontend/orderStatus.js',
    dest: (base) => `${base}utils/orderStatus.js`,
  },
  {
    source: 'shared/frontend/SentryInit.jsx',
    dest: (base) => `${base}components/SentryInit.jsx`,
  },
  {
    // The slice of the Sentry SDK SentryInit loads (next to it).
    source: 'shared/frontend/sentryLite.js',
    dest: (base) => `${base}components/sentryLite.js`,
  },
  {
    // WhatsApp abandoned-cart recovery link: read ?recover/&cart, fetch the
    // server-side cart by token, build the capture items (all 7).
    source: 'shared/frontend/cartRecovery.js',
    dest: (base) => `${base}utils/cartRecovery.js`,
  },
  {
    // Edge visit counter (POST /api/i/v on every real page load), placed next
    // to app/ or pages/. Next 16 renamed the middleware file convention to
    // `proxy` (export `proxy`); Next 14/15 use `middleware`.
    source: 'shared/frontend/visitCounter.js',
    dest: (base, brand) => `${base}${EDGE_FILE[brand]}.js`,
    vars: (brand) => ({ __HANDLER__: EDGE_FILE[brand], __LEGACY_PATHS__: JSON.stringify(LEGACY_PATHS[brand] || {}), __PDP_COLOR_REWRITE__: String(!!PDP_COLOR_REWRITE[brand]) }),
  },
];

const banner = (source) => source.endsWith('.css')
  ? `/* @generated — DO NOT EDIT. Source: ${source}
 * Edit that file then run: node scripts/sync-frontend-shared.mjs */\n`
  : `// @generated — DO NOT EDIT. Source: ${source}\n` +
  `// Edit that file then run: node scripts/sync-frontend-shared.mjs\n`;

let drift = 0;
let wrote = 0;

for (const file of FILES) {
  const template = readFileSync(join(ROOT, file.source), 'utf8');
  const brands = file.brands || Object.keys(BRANDS);
  for (const brand of brands) {
    const { slug, base } = BRANDS[brand];
    let body = template.replaceAll('__BRAND__', slug);
    for (const [k, v] of Object.entries(file.vars ? file.vars(brand) : {})) body = body.replaceAll(k, v);
    const out = banner(file.source) + body;
    const rel = file.dest(base, brand);
    const destPath = join(ROOT, brand, rel);
    let current = null;
    try { current = readFileSync(destPath, 'utf8'); } catch (_) {}
    if (current === out) continue;
    if (check) {
      console.error(`DRIFT: ${brand}/${rel} is out of sync with ${file.source}`);
      drift++;
    } else {
      writeFileSync(destPath, out);
      console.log(`wrote ${brand}/${rel}`);
      wrote++;
    }
  }
}

if (check) {
  if (drift) { console.error(`\n${drift} file(s) out of sync — run: node scripts/sync-frontend-shared.mjs`); process.exit(1); }
  console.log('All brand copies are in sync with shared/frontend/.');
} else {
  console.log(wrote ? `\nSynced ${wrote} file(s).` : 'Already up to date.');
}
