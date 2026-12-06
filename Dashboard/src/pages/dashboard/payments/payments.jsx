import InfoPopover from '../../../components/ui/InfoPopover';
import { NativeInput } from '../../../components/base/input/input';
import { Button as BoardAction } from '../../../components/base/buttons/button';
import { NativeTable } from '../../../components/base/table/table';
import { browserCostRates } from "../../../lib/reportCostRates";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import {
  Button, PageHeader, StatusPill, KpiTile, KpiGrid, FilterChips, ConfirmBar, EmptyState, ErrorState,
  Skeleton, SkeletonKpis, DateRangePicker, Input, Modal, Table,
} from "../../../components/ui";
import FileChooser from '../../../components/ui/FileChooser';
import Dropdown from "../../../components/ui/Dropdown";
import { paymentService, brandService } from "../../../services";
import { useAuth } from "../../../context/AuthContext";
import { showSuccess, showError } from "../../../utils/toastNotification";
import { HugeiconsIcon } from "@hugeicons/react";
import { Search01Icon, CreditCardIcon } from "@hugeicons/core-free-icons";

/* ──────────────────────────────────────────────────────────────
   Payments — money in and out, checked against Razorpay.
   Data (all server-side, Backend services/paymentsAdminService.js):
     GET  /api/payments/admin/summary     tiles + last nightly Razorpay check
     GET  /api/payments/admin/list        tabs, search (order / payment id / phone), paging
     GET  /api/payments/admin/mismatches  pending/failed here but captured at Razorpay
     POST /api/payments/admin/mismatches/fix   "Mark paid & confirm" (admin)
   Gateway fees use the "Payment gateway %" from Revenue & Profit
   (shared profit rates, with the legacy browser rate as a fallback).
   Styles: payLoyalty.css (.pl-*).
   ────────────────────────────────────────────────────────────── */

const PAGE_SIZE = 25;
const PERIODS = [{ value: 1, label: "Today" }, { value: 7, label: "7 days" }, { value: 30, label: "30 days" }];
const TABS = [
  { value: "all", label: "All" }, { value: "paid", label: "Paid" }, { value: "failed", label: "Failed" },
  { value: "pending", label: "Pending" }, { value: "refund", label: "Refunds" }, { value: "cod", label: "COD" },
  { value: "cancelled", label: "Cancelled" },
];
const EMPTY = {
  all: "No payments in this period.",
  paid: "No paid orders in this period.",
  failed: "No failed payments in this period — nice.",
  pending: "Nobody is half-way through paying right now.",
  refund: "No refunds in this period.",
  cod: "No cash-on-delivery orders in this period.",
  cancelled: "No cancelled payments in this period.",
};
// Row kind (from the server) → pill.
const KIND = {
  paid: ["Paid", "done"], cod_paid: ["COD collected", "done"],
  paid_refunded: ["Paid · refunded", "marketing"], paid_part_refunded: ["Paid · part refunded", "marketing"],
  refund: ["Refunded", "marketing"], partial: ["Part refunded", "marketing"],
  refund_failed: ["Refund failed", "problem"], refund_due: ["Refund due", "needs"],
  pending: ["Pending", "needs"], failed: ["Failed", "problem"],
  cod: ["COD — to collect", "progress"], cancelled: ["Cancelled", "neutral"],
};

const num = (n) => Number(n || 0).toLocaleString("en-IN");
const rupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });
const inr = (n) => rupees.format(Math.abs(Number(n) || 0));
const paymentAmount = (payment) => payment.currency === "INR"
  ? inr(payment.amount) : `${payment.amount ?? "—"} ${payment.currency || ""}`;
const plural = (n, w) => `${num(n)} ${w}${Number(n) === 1 ? "" : "s"}`;
const clock = (d) => new Date(d).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
const fullDate = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "");
const istDay = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
function when(d) {
  if (!d) return "—";
  const mins = Math.floor((Date.now() - new Date(d).getTime()) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 6 * 60) return `${Math.floor(mins / 60)} h ago`;
  const today = istDay(Date.now());
  if (istDay(d) === today) return `Today ${clock(d)}`;
  if (istDay(d) === istDay(Date.now() - 86400000)) return `Yesterday ${clock(d)}`;
  return new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
}
function goToView(view) {
  window.history.pushState({}, "", `/dashboard/${view}`);
  window.dispatchEvent(new PopStateEvent("popstate"));
}
function openOrder(orderNumber) {
  if (!orderNumber) return;
  try { sessionStorage.setItem("obz-orders-search", orderNumber); } catch { /* storage blocked */ }
  goToView("orders");
}
const ic = (icon, size = 16) => <HugeiconsIcon icon={icon} size={size} strokeWidth={2} aria-hidden="true" />;

// ── Tiles ────────────────────────────────────────────────────────
const PAYMENT_METHOD_LABEL = {
  upi: "UPI", card: "Card", netbanking: "Netbanking", wallet: "Wallet", emi: "EMI",
  cardless_emi: "Cardless EMI", paylater: "Pay later", bank_transfer: "Bank transfer", other: "Other",
};
const DIM = { opacity: 0.6, transition: "opacity .15s" };

function MissingPaymentCard({ item, brand, busy, onReview }) {
  const { recovery } = item;
  const pending = recovery?.state === "pending";
  const [label, tone] = item.kind === "conflict" ? ["Payment conflict", "needs"]
    : pending ? ["Checking automatically", "progress"] : ["Needs review", "needs"];
  return (
    <li className="pl-rzp__scan-card">
      <div className="pl-rzp__scan-head">
        <code>{item.paymentId}</code>
        <strong>{paymentAmount(item)}</strong>
      </div>
      <p className="pl-small pl-faint">
        {brand}{item.method && ` · ${PAYMENT_METHOD_LABEL[item.method] || "Other"}`} · {fullDate(item.at) || "Unknown time"}
      </p>
      <StatusPill tone={tone} size="sm">{label}</StatusPill>
      {item.reason && <p className="pl-small">{item.reason}</p>}
      {item.checkoutRef && <p className="pl-small pl-faint">Checkout <code>{item.checkoutRef}</code></p>}
      {recovery?.updatedAt && (
        <p className="pl-small pl-faint">
          Last checked {fullDate(recovery.updatedAt)}
          {pending && recovery.nextAttemptAt && ` · Next check ${fullDate(recovery.nextAttemptAt)}`}
        </p>
      )}
      {recovery?.reason && recovery.reason !== item.reason && <p className="pl-small pl-faint">{recovery.reason}</p>}
      <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => onReview(item.paymentId)}>View payment</Button>
    </li>
  );
}

function MissingRazorpayOrders({ brands }) {
  const [result, setResult] = useState(null);
  const resultRef = useRef(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(null);
  const [scan, setScan] = useState(null);
  const [date, setDate] = useState(() => istDay(Date.now()));
  const scanRequest = useRef(null);
  const brandName = (id) => {
    const brand = brands.find((item) => String(item.id) === String(id));
    return brand?.display_name || brand?.name || "Unknown";
  };

  useEffect(() => { if (result) resultRef.current?.focus(); }, [result]);
  useEffect(() => () => scanRequest.current?.abort(), []);
  const currentScan = scan?.date === date ? scan : null;
  const resetResult = () => { setResult(null); setError(""); };
  const check = async (paymentId) => {
    if (!/^pay_[a-zA-Z0-9]{6,64}$/.test(paymentId) || busy) return;
    resetResult();
    setBusy("check");
    try {
      setResult(await paymentService.checkRazorpayPayment(paymentId, date));
    } catch (error) { setError(error.message); }
    finally { setBusy(null); }
  };
  const scanForMissingOrders = async () => {
    if (busy || !date) return;
    scanRequest.current?.abort();
    const request = new AbortController();
    scanRequest.current = request;
    setBusy("scan");
    resetResult();
    setScan(null);
    try {
      const fresh = await paymentService.findMissingRazorpayOrders(date, request.signal);
      if (request.signal.aborted) return;
      if (fresh.date !== date) throw new Error("The API did not confirm the selected date. Try the date check again.");
      setScan(fresh);
    } catch (error) {
      if (!request.signal.aborted) setError(error.message);
    } finally {
      if (!request.signal.aborted) setBusy(null);
    }
  };

  return (
    <section className="pl-card pl-rzp" id="razorpay-check" aria-labelledby="pl-rzp-title">
      <header className="boardui-heading-with-info">
        <h2 id="pl-rzp-title">Missing Razorpay orders</h2>
        <InfoPopover label="About missing razorpay orders">Check captured payments across all brands. Verified checkouts are confirmed automatically.</InfoPopover>
      </header>
      <form className="pl-rzp__form" onSubmit={(event) => { event.preventDefault(); scanForMissingOrders(); }}>
        <DateRangePicker label="Missing orders date (IST)" inline single showIcon={false} startDate={date}
          maxDate={istDay(Date.now())} disabled={!!busy} className="pl-rzp__date"
          onStartChange={(selectedDate) => {
            if (selectedDate === date) return;
            scanRequest.current?.abort();
            setDate(selectedDate);
            setScan(null);
            resetResult();
          }} />
        <Button type="submit" disabled={!!busy || !date}
          loading={busy === "scan"} loadingText="Checking Razorpay…">Find missing orders</Button>
      </form>
      {error && <p role="alert" className="pl-rzp__error">{error}</p>}
      {currentScan && (
        <div className="pl-rzp__result">
          <div className="pl-rzp__scan-counts" role="status">
            <span><b>{num(currentScan.totals.captured)}</b> Captured</span>
            <span><b>{num(currentScan.totals.matched)}</b> Matched</span>
            <span className={currentScan.totals.missing > 0 ? "needs-review" : undefined}><b>{num(currentScan.totals.missing)}</b> Missing</span>
            <span className={currentScan.totals.conflicts > 0 ? "has-conflicts" : undefined}><b>{num(currentScan.totals.conflicts)}</b> Conflicts</span>
          </div>
          {!currentScan.items.length && <p className="pl-small pl-faint">No missing orders or payment conflicts for this day.</p>}
          {currentScan.items.length > 0 && (
            <ul className="pl-rzp__scan-list" aria-label="Razorpay payments that need review">
              {currentScan.items.map((item) => (
                <MissingPaymentCard key={item.paymentId} item={item}
                  brand={brandName(item.brandId ?? item.checkoutBrandId)}
                  busy={busy} onReview={check} />
              ))}
            </ul>
          )}
        </div>
      )}
      {result && (
        <div className="pl-rzp__result" ref={resultRef} tabIndex={-1}>
          <strong>{result.order ? `Order #${result.order.order_number}` : "No order found"}</strong>
          <div>Razorpay: {result.remote.status} · {paymentAmount(result.remote)}
            {result.remote.method && ` · ${PAYMENT_METHOD_LABEL[result.remote.method] || "Other"}`}
          </div>
          <span>Brand {brandName(result.brandId)}</span>
          <span>Payment ID <code>{result.remote.id}</code></span>
          {result.remote.orderId && <span>Razorpay order <code>{result.remote.orderId}</code></span>}
          {result.order?.payment_id && result.order.payment_id !== result.remote.id && (
            <span>Payment ID on order <code>{result.order.payment_id}</code></span>
          )}
          {result.order?.razorpay_order_id && result.order.razorpay_order_id !== result.remote.orderId && (
            <span>Saved Razorpay order <code>{result.order.razorpay_order_id}</code></span>
          )}
          {result.order?.amount_paid != null && result.remote.currency === "INR" && result.order.amount_paid !== result.remote.amount && (
            <span>Saved payment amount {inr(result.order.amount_paid)}</span>
          )}
          {result.order?.payment_status && <span>Order payment: {result.order.payment_status}</span>}
          {result.reason && <p>{result.reason}</p>}
          {result.order && <Button size="sm" variant="secondary" onClick={() => openOrder(result.order.order_number)}>Open order</Button>}

        </div>
      )}
    </section>
  );
}

function DesktopMismatches({ isAdmin }) {
  const [desktop, setDesktop] = useState(false);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 740px)");
    const update = () => setDesktop(!media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return desktop && <Mismatches isAdmin={isAdmin} />;
}

const COD_REMITTANCE_LABEL = {
  matched: "Remitted", manual_adjustment: "Manual adjustment", missing: "Order missing", conflict: "Conflicting records",
  not_cod: "Order is prepaid", amount_mismatch: "Amount mismatch",
  courier_amount_unavailable: "Courier amount unavailable", order_amount_unavailable: "Order amount unavailable",
  delivery_not_confirmed: "Delivery not confirmed",
};

function codRemittanceIssue(report) {
  if (report?.issues?.includes("access_denied")) return "iThink denied access to the remittance. Check the account credentials and remittance access.";
  if (report?.issues?.includes("timeout")) return "iThink took too long to respond. Try checking the remittance again.";
  if (report?.issues?.includes("account_setup_failed")) return "One or more iThink accounts could not be loaded.";
  if (report?.issues?.includes("payout_unavailable")) return "iThink returned shipment details without a complete payout total.";
  return null;
}

function CodRemittance() {
  const [date, setDate] = useState(() => istDay(Date.now()));
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState(null);
  const [error, setError] = useState("");
  const [review, setReview] = useState(null);
  const [note, setNote] = useState("");
  const [reviewError, setReviewError] = useState("");
  const [savingReview, setSavingReview] = useState(false);

  const closeReview = () => {
    setReview(null);
    setNote("");
    setReviewError("");
  };

  const saveReview = async () => {
    if (!review || !note.trim() || savingReview) return;
    setSavingReview(true);
    setReviewError("");
    try {
      const { adjustment } = await paymentService.recordCodAdjustment({
        date, awb: review.awb, orderNumber: review.orderNumber, reason: note.trim(),
      });
      setReport((current) => ({
        ...current,
        rows: current.rows.map((row) => row.awb === review.awb
          ? { ...row, adjustment, status: "manual_adjustment", reviewable: false }
          : row),
      }));
      closeReview();
    } catch (e) {
      setReviewError(e.message);
    } finally {
      setSavingReview(false);
    }
  };

  const check = async (file) => {
    if (!date || busy) return;
    setBusy(true);
    setError("");
    if (!file) setReport(null);
    try {
      let result;
      if (file) {
        if (file.size > 3 * 1024 * 1024) throw new Error("Choose an iThink remittance CSV smaller than 3 MB.");
        const { remittanceShipments } = await import("../../../utils/codRemittanceCsv.mjs");
        const shipments = remittanceShipments(await file.text(), date);
        result = await paymentService.checkCodRemittanceCsv(date, shipments);
      } else {
        result = await paymentService.getCodRemittance(date);
      }
      if (result.date !== date) throw new Error("The API did not confirm the remittance date.");
      setReport(result);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };

  return (
    <section className="pl-card pl-rzp" aria-labelledby="cod-remittance-title">
      <header className="boardui-heading-with-info">
        <h2 id="cod-remittance-title">COD reconciliation</h2>
        <InfoPopover label="About cod reconciliation">Check courier payouts by AWB. Upload the iThink CSV for the selected payout date to fill missing amounts.</InfoPopover>
      </header>
      <form className="pl-rzp__form pl-rzp__form--upload" onSubmit={(event) => { event.preventDefault(); check(); }}>
        <DateRangePicker label="Remittance date (IST)" className="pl-rzp__date" inline single showIcon={false}
          startDate={date} maxDate={istDay(Date.now())} disabled={busy}
          onStartChange={(value) => { if (value !== date) { setDate(value); setReport(null); setError(""); } }} />
        <div className="pl-remittance-actions">
          <Button type="submit" size="sm" variant="secondary" loading={busy} loadingText="Checking iThink…" disabled={!date}>Check remittance</Button>
          <FileChooser accept=".csv,text/csv" busy={busy} disabled={!date} onFiles={([file]) => check(file)}>
            Upload iThink CSV
          </FileChooser>
        </div>
      </form>
      {error && <p role="alert" className="pl-rzp__error">{error}</p>}
      {report?.status === "not_configured" && <p role="status">Connect iThink credentials in Brand settings to check remittances.</p>}
      {report?.status === "unavailable" && <p role="alert">{codRemittanceIssue(report) || "iThink could not load this remittance. Try again."}</p>}
      {(report?.status === "ok" || report?.status === "partial") && (
        <div className="pl-rzp__result">
          {report.status === "partial" && <p role="alert">
            Showing partial remittance data. {codRemittanceIssue(report) || "Some iThink reports could not be loaded."}
          </p>}
          <p className="pl-small" role="status">
            {report.shipmentsAvailable === false ? "Shipment details unavailable"
              : <>{plural(report.rows.length, "shipment")} · {num(report.matched)} remitted
                {" · "}{num(report.rows.filter((row) => row.status === "manual_adjustment").length)} manually adjusted
                {" · "}{num(report.rows.filter((row) => !["matched", "manual_adjustment"].includes(row.status)).length)} need review</>}
            {report.netRemittedPaise != null && ` · Net remitted ${rupees.format(report.netRemittedPaise / 100)}`}
          </p>
          {report.csvApplied != null && <p className="pl-small" role="status">
            {report.csvApplied > 0 ? `iThink CSV supplied the amount for ${plural(report.csvApplied, "shipment")}.` : "No missing shipment amounts could be filled from this CSV."}
          </p>}
          {!report.rows.length && report.status === "ok" && <p className="pl-small">No shipments reported for this remittance date. Select the courier’s payout date.</p>}
          {report.rows.length > 0 && (
            <div className="pl-scroll pl-rzp__scan-table">
              <NativeTable withScroll={false} className="pl-table ds-mobile-rows" role="table" aria-label="iThink COD remittance">
                <thead><tr><th>AWB</th><th>Website order</th><th>Remittance amount</th><th>Expected COD amount</th><th>Status</th></tr></thead>
                <tbody>{report.rows.map((row) => (
                  <tr key={row.awb}>
                    <td data-mobile-label="AWB"><code>{row.awb}</code></td>
                    <td data-mobile-label="Website order">{row.orderNumber ? <Button size="sm" variant="quiet" onClick={() => openOrder(row.orderNumber)}>{row.orderNumber}</Button> : "—"}</td>
                    <td data-mobile-label="Remittance amount">
                      {row.amountPaise == null ? "—" : rupees.format(row.amountPaise / 100)}
                      {row.amountSource === "csv" && <div className="pl-faint pl-small">iThink CSV</div>}
                    </td>
                    <td data-mobile-label="Expected COD">{row.expectedPaise == null ? "—" : inr(row.expectedPaise / 100)}</td>
                    <td data-mobile-label="Status">
                      <div className="boardui-heading-with-info">
                        <StatusPill size="sm" tone={row.status === "matched" ? "done" : row.adjustment ? "neutral" : "needs"}>
                          {row.status === "amount_mismatch" && row.amountPaise == null
                            ? COD_REMITTANCE_LABEL.courier_amount_unavailable
                            : COD_REMITTANCE_LABEL[row.status]}
                        </StatusPill>
                        {row.adjustment && <InfoPopover label={`Adjustment for ${row.awb}`}>{row.adjustment.reason}</InfoPopover>}
                        {row.reviewable && <Button size="sm" variant="secondary" disabled={busy} onClick={() => setReview(row)}>Review</Button>}
                      </div>
                    </td>
                  </tr>
                ))}</tbody>
              </NativeTable>
            </div>
          )}
        </div>
      )}
      <Modal isOpen={!!review} onClose={savingReview ? undefined : closeReview} size="sm" title="Review COD remittance"
        footer={<>
          <Button variant="secondary" onClick={closeReview} disabled={savingReview}>Cancel</Button>
          <Button onClick={saveReview} loading={savingReview} disabled={!note.trim()}>Mark as manual adjustment</Button>
        </>}>
        {review && <div className="pl-adjustment-review">
          <p><strong>{review.orderNumber}</strong> · AWB {review.awb}</p>
          <p>{COD_REMITTANCE_LABEL[review.status]} · {date}</p>
          <Input label="Review note" multiline rows={3} value={note} maxLength={500} required
            disabled={savingReview} onChange={(event) => setNote(event.target.value)} />
          {reviewError && <p className="pl-rzp__error" role="alert">{reviewError}</p>}
        </div>}
      </Modal>
    </section>
  );
}

function Tiles({ s, error, onRetry, retrying, stale }) {
  if (error && !s) return <ErrorState message={`Couldn’t load the payment totals — ${error.message}`} onRetry={onRetry} retrying={retrying} />;
  if (!s) return <SkeletonKpis count={5} label="Loading payment totals…" className="pl-kpis" />;
  const pct = s.gatewayPct ?? browserCostRates().gatewayPct;
  const co = s?.collectedOnline;
  const cod = s?.codToCollect;
  const refunded = s?.refunded;
  let split = "";
  if (co) {
    if (!co.amount) split = "no online payments";
    else if (!co.split?.length) split = "UPI / card split not known yet";
    else {
      const top = co.split.slice(0, 2).map((m) => `${m.label} ${m.pct}%`);
      const rest = co.split.slice(2).reduce((t, m) => t + m.pct, 0);
      split = [...top, rest ? `other ${rest}%` : null].filter(Boolean).join(" · ") + (co.knownShare < 90 ? ` (of ${co.knownShare}% known)` : "");
    }
  }
  const f = s?.failed;
  const failedPct = Number.isFinite(f?.pct) ? f.pct : null;
  const retried = f && f.orders ? Math.round((f.retriedPaid / f.orders) * 100) : 0;
  return (
    <div style={stale ? DIM : undefined} aria-busy={stale || undefined}>
    <KpiGrid className="pl-kpis">
      <KpiTile label="Collected online" value={co ? inr(co.amount) : "–"} sub={split} />
      <KpiTile label="COD to collect" value={cod ? inr(cod.amount) : "–"}
        sub={cod ? `${plural(cod.orders, "order")} with couriers right now` : ""} />
      <KpiTile label="Refunded" value={refunded ? inr(refunded.amount) : "–"} tone="marketing"
        sub={refunded ? `${plural(refunded.count, "refund")}${refunded.owed ? ` · ${num(refunded.owed)} still owed` : ""}` : ""} />
      <KpiTile label="Failed payments" value={failedPct == null ? "–" : `${failedPct}%`}
        tone={failedPct >= 10 ? "problem" : failedPct > 0 ? "needs" : undefined}
        sub={f ? (f.attempts ? `${num(f.attempts)} ${f.attempts === 1 ? "try" : "tries"} · ${retried}% retried and paid` : "none in this period") : ""} />
      <KpiTile label="Gateway fees" value={co ? inr((co.amount * pct) / 100) : "–"}
        sub={`Estimated at ${pct}% of online payments`} />
    </KpiGrid>
    </div>
  );
}

// ── "Doesn't match Razorpay" ─────────────────────────────────────
function Mismatches({ isAdmin }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const q = useQuery({
    queryKey: ["payments", "mismatches"],
    queryFn: () => paymentService.mismatches({}),
    staleTime: 5 * 60 * 1000,
    retry: 0,
  });
  const recheck = async () => {
    try {
      const fresh = await paymentService.mismatches({ refresh: true });
      qc.setQueryData(["payments", "mismatches"], fresh);
    } catch (e) { showError(null, `Couldn’t check with Razorpay — ${e.message}`); }
  };
  const afterFix = () => {
    qc.invalidateQueries({ queryKey: ["payments", "mismatches"] });
    qc.invalidateQueries({ queryKey: ["payments", "list"] });
    qc.invalidateQueries({ queryKey: ["payments", "summary"] });
  };
  const refundPayment = async (item) => {
    setBusy(item.key);
    try {
      const result = await paymentService.fixMismatch({ paymentId: item.paymentId, action: "refund" });
      showSuccess(null, result.message);
      afterFix();
    } catch (error) { showError(null, error.message); }
    finally { setBusy(null); setConfirm(null); }
  };

  if (q.isLoading) {
    return (
      <section className="pl-mm pl-mm--quiet" role="status" aria-busy="true">
        <span className="ds-sr-only">Checking recent unpaid payments with Razorpay…</span>
        <Skeleton w="min(360px, 70%)" h={12} />
        <Skeleton w="min(220px, 45%)" h={10} />
      </section>
    );
  }
  if (q.error && !q.data) {
    return <ErrorState message={`Couldn’t check payments with Razorpay — ${q.error.message}`} onRetry={() => q.refetch()} retrying={q.isFetching} />;
  }
  const d = q.data || {};
  const items = d.items || [];
  const checked = d.checkedAt ? when(d.checkedAt) : "";
  const foot = (
    <span className="pl-faint pl-small">
      {d.couldNotCheck ? <>Couldn’t check {plural(d.couldNotCheck, "payment")} with Razorpay{d.errorHint ? ` (${d.errorHint})` : ""}. </> : null}
      Checked {checked} · <BoardAction variant="ghost" wrapLabel={false} type="button" className="pl-link" onClick={recheck}>Check again</BoardAction>
    </span>
  );
  if (!items.length) {
    return (
      <section className="pl-mm pl-mm--quiet">
        <span className="pl-small">{d.checked ? `All ${plural(d.checked, "recent unpaid payment")} match Razorpay.` : "No unpaid online payments in the last 3 days to check."}</span>
        {foot}
      </section>
    );
  }
  return (
    <section className="pl-mm" aria-labelledby="pl-mm-title">
      <div className="pl-mm-head">
        <div className="pl-mm-text">
          <b id="pl-mm-title" className="pl-mm-title">{plural(items.length, "payment")} {items.length === 1 ? "doesn’t" : "don’t"} match Razorpay</b>
          <span className="pl-faint pl-small">Paid at Razorpay but not “paid” here — the customer paid and is waiting.</span>
        </div>
      </div>
      <div className="pl-scroll">
        <NativeTable withScroll={false} className="pl-table pl-table--mm">
          <tbody>
            {items.map((it) => (
              <tr key={it.key}>
                <td>
                  <b>{it.orderNumber || "No order"}</b>{it.customer ? ` · ${it.customer}` : ""}
                  {it.brand && <div className="pl-faint pl-small">{it.brand}</div>}
                  {it.razorpayPaymentId && <code className="pl-small">{it.razorpayPaymentId}</code>}
                </td>
                <td className="pl-nowrap">{inr(it.amount)} · {it.methodLabel}</td>
                <td className="pl-why">
                  <span className="pl-faint">
                    {it.capturedAt ? `Razorpay: captured ${when(it.capturedAt)}` : "Razorpay: captured"} · here: {it.here === "no_order" ? "no order" : it.here}
                  </span>
                  {it.note && <div className="pl-small">{it.note}</div>}
                  {confirm?.kind === "refund" && confirm.item.key === it.key && (
                    <ConfirmBar busy={busy === it.key} confirmLabel={`Refund ${inr(it.amount)}`} cancelLabel="Keep"
                      message={<>Send {inr(it.amount)} back to the customer’s original payment method?</>}
                      onConfirm={() => refundPayment(it)} onCancel={() => setConfirm(null)} />
                  )}
                </td>
                <td className="r">
                  {isAdmin ? (
                    <span className="pl-actions">
                      {!it.orderId && (
                        <Button size="sm" variant="quiet" disabled={!!busy} onClick={() => setConfirm({ kind: "refund", item: it })}>Refund</Button>
                      )}
                      {it.orderNumber && <Button size="sm" variant="quiet" onClick={() => openOrder(it.orderNumber)}>Open order</Button>}
                    </span>
                  ) : (
                    it.orderNumber ? <Button size="sm" variant="secondary" onClick={() => openOrder(it.orderNumber)}>Open order</Button> : null
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </NativeTable>
      </div>
      <div className="pl-mm-foot">
        {foot}
      </div>
    </section>
  );
}

// ── Page ─────────────────────────────────────────────────────────
const PAYMENT_VIEWS = [
  { value: "activity", label: "Payment activity", hash: "#payment-activity" },
  { value: "prepaid", label: "Missing orders", hash: "#razorpay-check" },
  { value: "cod", label: "COD reconciliation", hash: "#cod-reconciliation" },
];
const viewFromLocation = () => typeof window === "undefined" ? "activity"
  : PAYMENT_VIEWS.find(({ hash }) => hash === window.location.hash)?.value || "activity";

export default function Payments() {
  const { isAdmin } = useAuth() || {};
  const [view, setView] = useState(viewFromLocation);
  const [period, setPeriod] = useState(7);
  const [tab, setTab] = useState("all");
  const [brandId, setBrandId] = useState("");
  const [brands, setBrands] = useState([]);
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);

  useEffect(() => {
    let off = false;
    brandService.getAllBrands(true).then((r) => { if (!off && r?.success) setBrands(r.data || []); }).catch(() => {});
    return () => { off = true; };
  }, []);
  useEffect(() => { const t = setTimeout(() => setQ(search.trim()), 350); return () => clearTimeout(t); }, [search]);
  useEffect(() => { setPage(1); }, [period, tab, brandId, q]);

  useEffect(() => {
    const syncView = () => setView(viewFromLocation());
    window.addEventListener("hashchange", syncView);
    window.addEventListener("popstate", syncView);
    return () => {
      window.removeEventListener("hashchange", syncView);
      window.removeEventListener("popstate", syncView);
    };
  }, []);
  const changeView = (value) => {
    setView(value);
    const hash = PAYMENT_VIEWS.find((item) => item.value === value).hash;
    window.history.replaceState(window.history.state, "", hash);
  };

  // Period / brand change keeps the old totals on screen (dimmed) until the new ones land.
  const summary = useQuery({
    queryKey: ["payments", "summary", period, brandId],
    queryFn: () => paymentService.summary({ period, brandId: brandId || undefined }),
    placeholderData: keepPreviousData,
    staleTime: 60 * 1000,
  });
  const params = { period, tab, page, limit: PAGE_SIZE, ...(q ? { q } : {}), ...(brandId ? { brandId } : {}) };
  const list = useQuery({
    queryKey: ["payments", "list", params],
    queryFn: () => paymentService.list(params),
    placeholderData: keepPreviousData,
    staleTime: 20 * 1000,
  });
  const rows = list.data?.rows || [];
  const total = list.data?.total || 0;
  const pages = list.data?.pages || 1;
  useEffect(() => { if (list.data && !list.isPlaceholderData && page > pages) setPage(pages); }, [list.data, list.isPlaceholderData, page, pages]);
  const from = total ? (page - 1) * PAGE_SIZE + 1 : 0;
  const to = Math.min(total, page * PAGE_SIZE);

  const s = summary.data;
  const nightly = s?.nightlyCheck;
  const brandOpts = [{ value: "", label: "All brands" }, ...brands.map((b) => ({ value: String(b.id), label: b.display_name || b.name }))];

  const transactionColumns = [
    { header: "Order", cell: (row) => <>
      <b>{row.orderNumber || <span className="pl-faint">No order yet</span>}</b>
      {row.ref && <div className="pl-mono pl-faint">{row.ref}</div>}
    </> },
    { header: "Customer", cell: (row) => <>
      {row.customer || <span className="pl-faint">—</span>}
      {row.brand && !brandId && <div className="pl-faint pl-small">{row.brand}</div>}
    </> },
    { header: "Payment", align: "right", cell: (row) => (
      <div className={`pl-amt${row.amount < 0 ? " is-out" : ""}`}>
        <b>{row.amount < 0 ? `−${inr(row.amount)}` : inr(row.amount)}</b>
        <div className="pl-faint pl-small">{row.methodLabel}</div>
      </div>
    ) },
    { header: "Status", cell: (row) => {
      const [label, tone] = KIND[row.kind] || [row.kind, "neutral"];
      return (
        <div className="boardui-heading-with-info">
          <StatusPill tone={tone} size="sm">{label}</StatusPill>
          {row.why && <InfoPopover label={`About payment for ${row.orderNumber || row.ref || "this transaction"}`}>{row.why}</InfoPopover>}
        </div>
      );
    } },
    { header: "When", cell: (row) => <span className="pl-faint" title={fullDate(row.at)}>{when(row.at)}</span> },
    { header: "Actions", cell: (row) => row.orderNumber
      ? <Button size="sm" variant="secondary" onClick={() => openOrder(row.orderNumber)}>Open order</Button>
      : null },
  ];

  return (
    <div className="dashboard-sections pl-page">
      <PageHeader
        title="Payments"
      />
      <FilterChips ariaLabel="Payments view" items={PAYMENT_VIEWS}
        value={view} onChange={changeView} controls="pl-workspace" />

      <div id="pl-workspace" role="tabpanel" aria-label={PAYMENT_VIEWS.find((item) => item.value === view)?.label}>
        <div className="pl-view" hidden={view !== "prepaid"}>
          <div className="pl-split">
            <main className="pl-main"><MissingRazorpayOrders brands={brands} /></main>
            <aside className="pl-aside pl-aside--sticky"><DesktopMismatches isAdmin={!!isAdmin} /></aside>
          </div>
          <p className="pl-faint pl-small pl-nightly">
            {nightly
              ? <>Last Razorpay check ({fullDate(nightly.at)}): {nightly.summary || (nightly.status === "failed" ? "didn’t finish" : "done")}{nightly.status === "failed" && nightly.error ? ` — ${nightly.error.split("\n")[0]}` : ""}.{s.fixedThisWeek ? ` ${plural(s.fixedThisWeek, "order")} fixed from Razorpay this week.` : ""}</>
              : s ? "The nightly Razorpay check hasn’t run yet." : null}
          </p>
        </div>
        <div className="pl-view" hidden={view !== "cod"}>
          <CodRemittance />
        </div>
        <div className="pl-view" hidden={view !== "activity"}>
          <div className="pl-head-tools" role="group" aria-label="Payment activity filters">
            <Dropdown ariaLabel="Brand" value={brandId} onChange={(v) => setBrandId(String(v))} options={brandOpts} className="pl-dd" />
            <FilterChips ariaLabel="Period" items={PERIODS} value={period} onChange={setPeriod} />
          </div>
          <Tiles s={s} error={summary.error} onRetry={() => summary.refetch()} retrying={summary.isFetching} stale={summary.isPlaceholderData} />

          <h2 className="pl-section-title" id="pl-pay-title">Transactions</h2>
          <div className="pl-toolbar">
            <FilterChips ariaLabel="Payment status" items={TABS} value={tab} onChange={setTab} controls="pl-pay-list" />
            <label className="pl-search">
              {ic(Search01Icon)}
              <NativeInput type="search" value={search} onChange={(e) => setSearch(e.target.value)}
                placeholder="Order, payment ID or phone" aria-label="Search payments" />
            </label>
          </div>

          <section id="pl-pay-list" aria-labelledby="pl-pay-title" aria-busy={list.isFetching || undefined}>
            {list.error && !list.data ? (
              <ErrorState message={`Couldn’t load payments — ${list.error.message}`} onRetry={() => list.refetch()} retrying={list.isFetching} />
            ) : !list.isLoading && rows.length === 0 ? (
              <EmptyState compact icon={ic(CreditCardIcon, 22)}
                title={q ? "No payments match your search" : "Nothing here"}
                description={q ? "Try the full order number, a Razorpay payment ID (pay_…) or a 10-digit phone number." : EMPTY[tab]} />
            ) : (
              <Table aria-label="Payment transactions" columns={transactionColumns} data={rows} rowKey="key"
                size="sm" loading={list.isFetching} loadingLabel="Loading payments…" skeletonRows={8} />
            )}
            <div className="pl-foot">
              <span className="pl-faint">
                {list.error && list.data ? "Couldn’t refresh — showing the last list. " : ""}
                {list.data?.searchedAllDates ? "Searching all dates." : `${period === 1 ? "Today" : `Last ${period} days`}${brandId ? "" : ", all brands"}.`}
              </span>
              {total > 0 && (
                <span className="pl-pager">
                  <span className="pl-num">{num(from)}–{num(to)} of {num(total)}</span>
                  <Button size="sm" variant="secondary" disabled={page <= 1 || list.isFetching} onClick={() => setPage((p) => p - 1)}>← Prev</Button>
                  <Button size="sm" variant="secondary" disabled={to >= total || list.isFetching} onClick={() => setPage((p) => p + 1)}>Next →</Button>
                </span>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
