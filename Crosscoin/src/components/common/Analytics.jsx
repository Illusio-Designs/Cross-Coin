import { useRouter } from "next/router";
import { useEffect } from "react";
import { getConsent } from "@/lib/consent";
import { fbqTrack, relayFirstPageView } from "@/utils/fbqTrack";
import { gtagTrack } from "@/utils/gtagTrack";
import { observeCatalog } from "@/utils/ecommerceTracking";

// The tracking scripts (gtag / fbq / Clarity) are now rendered server-side in
// _document.jsx, reading the IDs from Brand Settings via
// /api/public/tracking-config. That makes the tags detectable by Google's
// tester / Tag Assistant and removes the dependency on a slow client fetch.
//
// This component's only job now is to fire page-view events on client-side
// (SPA) route changes — the initial page view is sent by the server-injected
// gtag('config') / fbq('track','PageView'). window.gtag / window.fbq are
// provided by those server-rendered scripts.

const EXCLUDED_PATHS = ['/dashboard', '/auth'];
const isExcluded = (url) => EXCLUDED_PATHS.some(p => url.startsWith(p));

function useRouteTracking() {
  const router = useRouter();

  useEffect(() => {
    const isLocalhost = typeof window !== "undefined" && window.location.hostname === "localhost";
    const handleRouteChange = (url) => {
      if (isLocalhost || isExcluded(url)) return;

      const consent = getConsent();
      // Facebook Pixel — PageView on navigation (marketing consent), browser +
      // Conversions API copy under one event id.
      if (consent.marketing && typeof window !== "undefined") {
        fbqTrack("PageView", {}, { ga4: false });
      }
      // Google Analytics — page_view on navigation (analytics consent)
      if (consent.analytics && typeof window !== "undefined") {
        gtagTrack("page_view", { page_path: url });
      }
    };

    // CAPI copy of the first-load PageView the _document snippet sent.
    if (!isLocalhost) relayFirstPageView();
    router.events.on("routeChangeComplete", handleRouteChange);
    return () => router.events.off("routeChangeComplete", handleRouteChange);
  }, [router.events]);
}

const Analytics = () => {
  useRouteTracking();
  useEffect(() => {
    if (window.location.hostname !== "localhost") {
      return observeCatalog((event, params) => {
        if (getConsent().analytics) gtagTrack(event, params);
      });
    }
  }, []);
  return null;
};

export default Analytics;
