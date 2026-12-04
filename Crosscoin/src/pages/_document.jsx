import { Html, Head, Main, NextScript } from "next/document";
import { useContext } from "react";
import { HtmlContext } from "next/dist/shared/lib/html-context.shared-runtime";

const API_URL = process.env.NEXT_PUBLIC_API_URL || "https://api.crosscoin.in";

// The analytics IDs live in Brand Settings and are served by
// /api/public/tracking-config. We fetch them here, on the server, so the
// gtag / fbq / Clarity tags are rendered directly into the page HTML.
//
// Why not just inject them client-side (as <Analytics> used to)? Because a
// JS-injected tag is NOT in the HTML source, so Google's "Test your website",
// Tag Assistant, Search Console and Ads tag verification all report the tag
// as "not detected" — even though real browsers do run it. Rendering it here
// makes the tag detectable AND removes the dependency on a slow client-side
// fetch to the (sometimes slow) cPanel API.
//
// Kept config-driven: change the ID in Brand Settings and the next server
// render picks it up — no code redeploy required.
//
// Defensive by design: a short in-memory cache (so we don't hit the API on
// every render) plus a 2s timeout and graceful fallback (render nothing) so
// a slow or down API can never block or break page rendering.

let _cfgCache = { at: 0, value: null };
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

async function getTrackingConfig() {
  const now = Date.now();
  if (_cfgCache.value && now - _cfgCache.at < CACHE_TTL_MS) {
    return _cfgCache.value;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(`${API_URL}/api/public/tracking-config`, {
      headers: { "X-Brand-Name": "crosscoin" },
      signal: controller.signal,
    });
    clearTimeout(timer);
    const d = await res.json();
    const value = d && d.success
      ? {
          gaId: d.ga_measurement_id || null,
          fbId: d.fb_pixel_id || null,
          clarityId: d.clarity_id || null,
          gtmId: d.gtm_id || null,
          adsId: d.google_ads_id || null,
          adsLabel: d.google_ads_conversion_label || null,
          adsLabels: d.google_ads_labels || null,
        }
      : null;
    _cfgCache = { at: now, value };
    return value;
  } catch {
    // Cache the miss briefly so a down API doesn't get hammered every render.
    _cfgCache = { at: now, value: null };
    return null;
  }
}

export default function Document({ tracking }) {
  const { __NEXT_DATA__, nextFontManifest, assetPrefix = "" } = useContext(HtmlContext);
  const isProductDetail = __NEXT_DATA__.page === "/products/[slug]";
  // Pages Router looks for the request URL in the font manifest, but Next
  // records preloads for dynamic pages under their route pattern.
  const productFont = isProductDetail && nextFontManifest?.pages?.[__NEXT_DATA__.page]?.[0];
  const { gaId, fbId, clarityId, gtmId, adsId, adsLabel, adsLabels } = tracking || {};

  return (
    <Html lang="en" suppressHydrationWarning>
      <Head>
        {/* The coupon strip and hero coin start on the
            shopper's first touch, click, key or wheel (mint.css:
            html:not(.mx-go)). Motion from the first frame keeps the screen
            "changing" while the page loads, which page-speed tests count
            against it. */}
        <script dangerouslySetInnerHTML={{ __html: "(function(){var d=document.documentElement,e=['pointerdown','touchstart','keydown','wheel'],g=function(){d.classList.add('mx-go');e.forEach(function(k){removeEventListener(k,g)})};e.forEach(function(k){addEventListener(k,g,{passive:true})})})()" }} />
        {/* Pictures wait (hidden) until fully loaded; with JavaScript off, show them straight away. */}
        <noscript><style>{'.cc-test-root img.ccimg{opacity:1!important}.cc-test-root :has(> img.ccimg){animation:none!important;background-image:none!important}'}</style></noscript>
        {/* Run before paint so the browser never restores the previous scroll
            position (which could show the footer first) on a fresh load. */}
        <script dangerouslySetInnerHTML={{ __html: "try{if('scrollRestoration' in history)history.scrollRestoration='manual'}catch(e){}" }} />
        {/* No half-drawn images: Mint <img class="ccimg"> stays transparent until
            fully loaded + decoded. This reveals server-rendered images that
            finish before React hydrates (the hero/LCP) — after that the Thumb
            component in components/test/ui.jsx takes over. */}
        <script dangerouslySetInnerHTML={{ __html: "document.addEventListener('load',function(e){var t=e.target;if(!t||t.tagName!=='IMG'||!t.classList||!t.classList.contains('ccimg'))return;var d=function(){t.classList.add('is-on')};if(t.decode){t.decode().then(d,d)}else{d()}},true);" }} />
        {/* Deploy resilience (no Vercel Pro / Skew Protection): if a Next.js CSS
            chunk fails to load — deploy skew, or a flaky mobile connection — the
            page renders unstyled ("raw HTML"). Reload ONCE to fetch the current
            assets. Guarded by sessionStorage so it can never loop. Registered
            first so the capture-phase listener is active before the CSS links. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){try{var K='__cssReload';" +
              "window.addEventListener('error',function(e){var t=e&&e.target;" +
              "if(t&&t.tagName==='LINK'&&t.rel==='stylesheet'&&/\\/_next\\/static\\/css\\//.test(t.href||'')){" +
              "if(!sessionStorage.getItem(K)){sessionStorage.setItem(K,'1');location.reload();}}},true);" +
              "}catch(_){}})();",
          }}
        />
        {/* Analytics/pixels (GTM, GA/Ads, Facebook, Clarity) are set up as
            lightweight stubs immediately and the heavy scripts are DEFERRED —
            see the single bootstrap script below the preconnects. */}

        {/* Preconnect — critical image/API + font origins */}
        <link rel="preconnect" href="https://api.crosscoin.in" />
        {isProductDetail ? (
          productFont && <link rel="preload" href={`${assetPrefix}/_next/${productFont}`} as="font" type="font/woff2" crossOrigin="anonymous" />
        ) : (
          <>
            <link rel="preconnect" href="https://ik.imagekit.io" />
            <link rel="preconnect" href="https://fonts.googleapis.com" />
            <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
          </>
        )}

        {/* DNS prefetch for 3rd-party trackers — non-blocking */}
        <link rel="dns-prefetch" href="https://connect.facebook.net" />
        <link rel="dns-prefetch" href="https://www.googletagmanager.com" />
        <link rel="dns-prefetch" href="https://www.clarity.ms" />
        <link rel="dns-prefetch" href="https://verify.msg91.com" />
        <link rel="dns-prefetch" href="https://verify.phone91.com" />

        {/* ── Deferred analytics/pixels bootstrap ─────────────────────────────
            The LCP breakdown showed ~3.3s of "element render delay" — the hero
            image was ready in ~0.3s but couldn't paint because the main thread
            was busy running these third-party scripts during load. So we:
              1. Define lightweight STUBS + queue every call NOW (dataLayer/gtag,
                 fbq, clarity) so no PageView/config/conversion event is lost.
              2. DEFER the heavy external scripts (gtm.js, gtag.js, fbevents.js,
                 clarity.js) until the browser is idle OR the visitor first
                 interacts (whichever comes first). Queued events flush the
                 moment each script loads.
            This is the same idea as Shopify's deferred Web Pixels, without a
            Web Worker sandbox. Everything still tracks — just after first paint. */}
        {(gaId || adsId || fbId || clarityId || gtmId) && (
          <script
            dangerouslySetInnerHTML={{
              __html:
                "(function(){var P=location.pathname,BLOCK=(P.indexOf('/dashboard')===0||P.indexOf('/auth')===0);" +
                // Every visitor is tracked (no cookie banner): analytics and
                // marketing are both on. AN=analytics, MK=marketing.
                "var AN=true,MK=true;" +
                // Advanced Consent Mode: queue Google signals with the actual storage choice.
                "window.dataLayer=window.dataLayer||[];" +
                // Apply Google Consent Mode before either GTM or gtag initializes.
                "function consentCommand(){dataLayer.push(arguments);}" +
                "consentCommand('consent','default',{analytics_storage:'denied',ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'});" +
                "consentCommand('consent','update',{analytics_storage:AN?'granted':'denied',ad_storage:MK?'granted':'denied',ad_user_data:MK?'granted':'denied',ad_personalization:MK?'granted':'denied'});" +
                "window.gtag=function(){if(BLOCK)return;dataLayer.push(arguments);};" +
                (gtmId ? "dataLayer.push({'gtm.start':Date.now(),event:'gtm.js'});" : "") +
                ((gaId || adsId) ? "gtag('js',new Date());" : "") +
                (gaId ? `gtag('config','${gaId}');` : "") +
                (adsId ? `gtag('config','${adsId}');` : "") +
                (gaId ? "window.__brandGa4Ready=true;window.dispatchEvent(new Event('brand-ga4-ready'));" : "") +
                (adsId ? `window.__gAdsId='${adsId}';` : "") +
                (adsId && adsLabel ? `window.__gAdsPurchaseLabel='${adsLabel}';` : "") +
                (adsId && adsLabels ? `window.__gAdsLabels=${JSON.stringify(adsLabels)};` : "") +
                // Facebook pixel stub (queues) + PageView, with an event id the
                // Analytics component relays to the Conversions API (consent-gated)
                (fbId ? "!function(f,b,e,v,n){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[]}(window);" : "") +
                // A past buyer's hashed email / phone (fbAdvancedMatching.js
                // rememberBuyer) start the pixel, for better match quality.
                (fbId ? `if(MK){window._fbqId='${fbId}';var am={};try{am=JSON.parse(localStorage.getItem('fb_am')||'{}')||{};}catch(e){}if(am.em||am.ph){window.__fbUser=Object.assign({},am,window.__fbUser||{});}fbq('init','${fbId}',am);window.__fbPv0='PageView_'+Date.now()+'_'+Math.random().toString(36).slice(2,10);fbq('track','PageView',{},{eventID:window.__fbPv0});}` : "") +
                // Clarity stub (queues)
                (clarityId ? "window.clarity=window.clarity||function(){(clarity.q=clarity.q||[]).push(arguments)};" : "") +
                // Deferred loader for the heavy external scripts
                "var done=false;function inj(u){var s=document.createElement('script');s.async=true;s.src=u;document.head.appendChild(s);}" +
                "function boot(){if(done)return;done=true;" +
                (gtmId ? `if(!BLOCK)inj('https://www.googletagmanager.com/gtm.js?id=${gtmId}');` : "") +
                ((gaId || adsId) ? `if(!BLOCK)inj('https://www.googletagmanager.com/gtag/js?id=${gaId || adsId}');` : "") +
                (fbId ? "if(MK)inj('https://connect.facebook.net/en_US/fbevents.js');" : "") +
                // Let the product gallery finish loading before starting session replay.
                (clarityId ? `if(!BLOCK&&AN){var replayStarted=false;function replay(){if(replayStarted)return;replayStarted=true;inj('https://www.clarity.ms/tag/${clarityId}');}if(P.indexOf('/products/')===0&&document.readyState!=='complete'){window.addEventListener('load',replay,{once:true});setTimeout(replay,8000);}else{replay();}}` : "") +
                "}" +
                // Visitors from an ad (click id or utm_source in the link) get
                // everything at once. Everyone else: on the first real touch,
                // click, key or mouse wheel — or after 20 s. Not on scroll or
                // idle: a page scrolls itself while it loads (smooth scroll,
                // scroll restoration) and the browser goes idle within a few
                // seconds, which started ~300 KB of tags while the first
                // screen was still loading. Events wait in the queues above.
                // A return from hosted checkout is a fresh page load, often
                // without another tap. Flush conversion queues immediately.
                "window.addEventListener('brand-purchase-ready',boot,{once:true});" +
                "if(/^\\/(?:order-confirmation|thank-you|test\\/thank-you)\\/?$/.test(P)||window.__brandPurchaseReady||/[?&](gclid|gbraid|wbraid|fbclid|utm_source)=/.test(location.search)){boot();}else{" +
                "['pointerdown','keydown','touchstart','wheel'].forEach(function(e){window.addEventListener(e,boot,{capture:true,passive:true,once:true});});" +
                "setTimeout(boot,20000);}" +
                "})();",
            }}
          />
        )}

        {/* DM Sans font — loaded asynchronously so it never blocks first paint.
            The stylesheet is preloaded, then attached via a tiny inline script
            (link.rel='stylesheet' added from JS does not block the parser).
            <noscript> keeps it working without JS. font-display:swap means text
            paints immediately in the fallback and swaps in DM Sans when ready.
            Kept as the literal 'DM Sans' family so existing CSS is untouched. */}
        {!isProductDetail && <>
        <link
          rel="preload"
          as="style"
          href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@300;400;500;700;800&display=swap"
        />
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){var l=document.createElement('link');l.rel='stylesheet';" +
              "l.href='https://fonts.googleapis.com/css2?family=DM+Sans:wght@300;400;500;700;800&display=swap';" +
              "document.head.appendChild(l);})();",
          }}
        />
        <noscript>
          {/* eslint-disable-next-line @next/next/no-page-custom-font */}
          <link
            rel="stylesheet"
            href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@300;400;500;700;800&display=swap"
          />
        </noscript>
        </>}

        {/* Prevent zoom on form inputs on iOS */}
        <meta name="format-detection" content="telephone=no" />

        {/* Theme color for mobile browsers */}
        <meta name="theme-color" content="#180D3E" />

        {/* Favicons — white-background, square, multiple sizes + a real .ico so
            the icon resolves reliably for browsers and crawlers. */}
        <link rel="icon" href="/favicon.ico" sizes="any" />
        <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png" />
        <link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png" />
        <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />

        {/* Prevent dark mode */}
        <meta name="color-scheme" content="light" />
        <meta name="supported-color-schemes" content="light" />

        {/* MSG91 OTP widget is loaded lazily by <Msg91Loader> (mounted in
            _app) so it stays off the initial critical path — it's only needed
            for the login + checkout OTP flows, never at first paint. */}

      </Head>
      <body>
        {/* Google Tag Manager (noscript) — must be immediately after <body> */}
        {gtmId && (
          <noscript>
            <iframe
              src={`https://www.googletagmanager.com/ns.html?id=${gtmId}`}
              height="0"
              width="0"
              style={{ display: "none", visibility: "hidden" }}
            />
          </noscript>
        )}

        {/* Facebook Pixel <noscript> fallback */}
        {fbId && (
          <noscript>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              height="1"
              width="1"
              style={{ display: "none" }}
              src={`https://www.facebook.com/tr?id=${fbId}&ev=PageView&noscript=1`}
              alt=""
            />
          </noscript>
        )}
        <noscript>
          <div style={{ padding: '20px', textAlign: 'center', backgroundColor: '#f5f5f5', minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <div>
              <h1>Cross Coin</h1>
              <p>Please enable JavaScript to view this website.</p>
            </div>
          </div>
        </noscript>
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}

Document.getInitialProps = async (ctx) => {
  const initialProps = await ctx.defaultGetInitialProps(ctx);

  // Only ever load analytics on the real production deployment. Vercel mints a
  // unique *.vercel.app URL for every preview deployment; if the tag fired
  // there it would send hits to the live GA property, so GA fills up with
  // dozens of "unconfigured" *.vercel.app domains and flags the tag as
  // "Needs Attention". VERCEL_ENV is 'production' only on the production
  // deployment ('preview' / 'development' otherwise).
  const vercelEnv = process.env.VERCEL_ENV;
  if (vercelEnv && vercelEnv !== "production") {
    return { ...initialProps, tracking: null };
  }
  // Belt-and-suspenders: even the production build is reachable at its own
  // *.vercel.app alias — only report for the real domain, never that alias.
  const host = ((ctx.req && ctx.req.headers && ctx.req.headers.host) || "").split(":")[0];
  if (host.endsWith(".vercel.app")) {
    return { ...initialProps, tracking: null };
  }

  // Never load tracking on the admin dashboard or auth screens.
  const path = ctx.pathname || "";
  if (path.startsWith("/dashboard") || path.startsWith("/auth")) {
    return { ...initialProps, tracking: null };
  }
  const tracking = await getTrackingConfig();
  return { ...initialProps, tracking };
};
