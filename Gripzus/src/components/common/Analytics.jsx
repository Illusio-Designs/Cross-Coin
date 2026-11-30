import Script from 'next/script';
import { observeCatalog } from '../../utils/ecommerceTracking';
import { trackPageView, metaPageView, googleEvent } from '../../utils/pixel';
import GoogleTagManager from '../GoogleTagManager';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { useConsent } from '../../lib/consent';

/**
 * Analytics — GA4 + Meta Pixel + Microsoft Clarity, driven by the platform
 * tracking-config (Brand Settings), matching the Crosscoin storefront.
 *
 * IDs are fetched from /api/public/tracking-config at runtime, scoped to this
 * brand via the X-Brand-Name header, so changing GA_MEASUREMENT_ID /
 * FB_PIXEL_ID / CLARITY_ID in the dashboard takes effect on the next page
 * load — no redeploy or build-time env var required.
 */
const API_URL = process.env.NEXT_PUBLIC_API_URL || 'https://api.crosscoin.in';
const BRAND = process.env.NEXT_PUBLIC_BRAND_NAME || 'gripzus';

export default function Analytics() {
  const router = useRouter();
  const [cfg, setCfg] = useState(null);
  const gaIdForCatalog = cfg?.gaId;
  useEffect(() => {
    if (gaIdForCatalog) return observeCatalog(googleEvent);
  }, [gaIdForCatalog]);
  const consent = useConsent();

  // Fetch the tracking IDs once (skip on localhost).
  useEffect(() => {
    if (typeof window !== 'undefined' && window.location.hostname === 'localhost') return;
    let aborted = false;
    fetch(`${API_URL}/api/public/tracking-config`, { headers: { 'X-Brand-Name': BRAND } })
      .then((r) => r.json())
      .then((d) => {
        if (aborted || !d?.success) return;
        setCfg({
          gtmId: d.gtm_id || null,
          gaId: d.ga_measurement_id || null,
          fbId: d.fb_pixel_id || null,
          clarityId: d.clarity_id || null,
        });
      })
      .catch(() => {});
    return () => { aborted = true; };
  }, []);

  // Fire GA page_view on client-side route changes.
  useEffect(() => {
    const onRouteChange = (url) => {
      if (typeof window === 'undefined') return;
      if (cfg?.gaId) trackPageView(url);
    };
    router.events.on('routeChangeComplete', onRouteChange);
    return () => router.events.off('routeChangeComplete', onRouteChange);
  }, [router.events, cfg?.gaId, consent.analytics, consent.marketing]);

  useEffect(() => {
    if (cfg?.gaId && router.isReady) trackPageView(router.asPath);
  }, [cfg?.gaId, router.isReady, router.asPath]);

  // Meta PageView for every page, first load included (browser + CAPI copy,
  // one event id); the pixel snippet itself no longer sends one.
  useEffect(() => {
    if (consent.marketing && cfg?.fbId && router.isReady) metaPageView(router.asPath);
  }, [consent.marketing, cfg?.fbId, router.isReady, router.asPath]);

  if (!cfg) return null;
  const { gaId, fbId, clarityId, gtmId } = cfg;

  return (
    <>
      <GoogleTagManager containerId={gtmId} />
      {fbId && consent.marketing && (
        <>
          <Script id="fb-pixel" strategy="afterInteractive"
            dangerouslySetInnerHTML={{ __html: `
              !function(f,b,e,v,n,t,s)
              {if(f.fbq)return;n=f.fbq=function(){n.callMethod?
              n.callMethod.apply(n,arguments):n.queue.push(arguments)};
              if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
              n.queue=[];t=b.createElement(e);t.async=!0;
              t.src=v;s=b.getElementsByTagName(e)[0];
              s.parentNode.insertBefore(t,s)}(window, document,'script',
              'https://connect.facebook.net/en_US/fbevents.js');
              window._fbqId='${fbId}';fbq('init', '${fbId}');
              window.dispatchEvent(new Event('brand-fbq-ready'));
            ` }}
          />
          <noscript>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img height="1" width="1" style={{ display: 'none' }} alt=""
              src={`https://www.facebook.com/tr?id=${fbId}&ev=PageView&noscript=1`} />
          </noscript>
        </>
      )}

      {gaId && (
        <>
          <Script src={`https://www.googletagmanager.com/gtag/js?id=${gaId}`} strategy="lazyOnload" />
          <Script id="ga4-init" strategy="lazyOnload"
            dangerouslySetInnerHTML={{ __html: `
              window.dataLayer = window.dataLayer || [];
              function gtag(){dataLayer.push(arguments);}
              gtag('js', new Date());
              gtag('config', '${gaId}', { send_page_view: false });
              window.__brandGa4Ready = true;
              window.dispatchEvent(new Event('brand-ga4-ready'));
            ` }}
          />
        </>
      )}

      {clarityId && consent.analytics && (
        <Script id="ms-clarity" strategy="lazyOnload"
          dangerouslySetInnerHTML={{ __html: `
            (function(c,l,a,r,i,t,y){
              c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};
              t=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;
              y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y);
            })(window, document, "clarity", "script", "${clarityId}");
          ` }}
        />
      )}
    </>
  );
}
