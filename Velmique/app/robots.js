import { SITE_URL as SITE } from '@/lib/site';

// Private / transactional pages (also noindex in their metadata). The retired
// /test preview is NOT disallowed: crawlers must see its 301s to the root.
const DISALLOW = ['/account', '/cart', '/checkout', '/order-confirmation', '/wishlist', '/login', '/register', '/search', '/api/', '/_next/'];
// AI crawlers we explicitly allow. Each needs its own rule repeating the
// private-path disallows, because a crawler obeys only its most-specific group.
// OpenAI uses three: GPTBot (training), OAI-SearchBot (ChatGPT search) and
// ChatGPT-User (pages a ChatGPT user asks it to open).
const AI_BOTS = ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'PerplexityBot', 'ClaudeBot', 'Google-Extended'];

export default function robots() {
  return {
    rules: [
      { userAgent: '*', allow: '/', disallow: DISALLOW },
      {
        userAgent: ['Googlebot', 'Googlebot-Image', 'Storebot-Google'],
        allow: ['/', '/products', '/google-merchant.xml', '/_next/static/', '/_next/image'],
        disallow: DISALLOW,
      },
      ...AI_BOTS.map((userAgent) => ({ userAgent, allow: '/', disallow: DISALLOW })),
    ],
    sitemap: `${SITE}/sitemap.xml`,
    host: SITE,
  };
}
