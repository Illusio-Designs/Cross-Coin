import { Checkbox } from '../../../components/base/checkbox/checkbox';
import FileChooser from '../../../components/ui/FileChooser';
import { Button as BoardAction } from '../../../components/base/buttons/button';
import { NativeTable } from '../../../components/base/table/table';
import { Fragment, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import { PageHeader, StatusPill, KpiTile, KpiGrid, FilterChips, EmptyState, ErrorState, Skeleton, SkeletonKpis, SkeletonTableRows, Button, Input, ConfirmBar, Table } from "../../../components/ui";
import { useAuth } from "../../../context/AuthContext";
import Dropdown from "../../../components/ui/Dropdown";
import { shippingFeeService, orderService, trafficReportService } from "../../../services";
import { browserCostRates, REPORT_COST_RATES_QUERY } from "../../../lib/reportCostRates";
import { showSuccess, showError } from "../../../utils/toastNotification";
import { HugeiconsIcon } from "@hugeicons/react";
import { Search01Icon, DeliveryTruck01Icon } from "@hugeicons/core-free-icons";

/* ──────────────────────────────────────────────────────────────
   Shipping & courier — what shoppers pay for delivery on each store,
   and what the courier (iThink) is telling us.

   Fees: GET /api/shipping-fees/admin/overview, saved per brand with
   PUT /api/shipping-fees/admin/brand/:id. These are exactly what the
   checkout reads: the brand's shipping_fees rows (prepaid / COD), the
   FREE_SHIPPING_THRESHOLD setting (COD ships free at/above it) and
   COD_MAX_ORDER_VALUE (COD refused above it).
   Log: GET /api/orders/shipping/webhook-events (server-side filter,
   search and paging); "Process again" replays a stored update.
   The old 'webhook-events' view renders this page with focus="log".
   Styles: opsSettings.css (.oss-*).
   ────────────────────────────────────────────────────────────── */

const PAGE_SIZE = 25;
const WEBHOOK_URL = "https://api.crosscoin.in/api/orders/shipping/webhook";
const UNMATCHED = "ignored: no matching order";
const PROBLEM_STATUSES = ["undelivered", "rto", "rto delivered"];

const num = (v) => (Number(v) || 0).toLocaleString("en-IN");
const inr = (v) => `₹${(Number(v) || 0).toLocaleString("en-IN")}`;
const timeAgo = (d) => {
  if (!d) return "";
  const mins = Math.floor((Date.now() - new Date(d).getTime()) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `${h} h ago`;
  const days = Math.floor(h / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
};
const when = (d) => {
  if (!d) return "—";
  const t = new Date(d);
  const today = new Date().toDateString() === t.toDateString();
  return today
    ? t.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })
    : t.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
};
const STATUS_WORDS = {
  delivered: "Delivered", "out for delivery": "Out for delivery", "in transit": "In transit", shipped: "Shipped",
  manifested: "Ready for pickup", "pickup initiated": "Picked up", booked: "Booked", undelivered: "Delivery failed",
  rto: "Returning to us", "rto delivered": "Returned to us", cancelled: "Cancelled", "order cancelled": "Cancelled",
  processing: "Processing", confirmed: "Confirmed", pending: "Pending",
};
const statusWord = (s) => STATUS_WORDS[String(s || "").toLowerCase()] || (s ? String(s) : "—");

// ── Fee rules → the exact words the storefront cart shows ──────────────
const feeWord = (row) => (!row || !row.fee ? "FREE" : inr(row.fee));
function shopperLines(b) {
  // No rows at all → every storefront falls back to "both options FREE".
  if (!b.prepaid && !b.cod) return ["UPI / Card (Prepaid) FREE · Cash on Delivery FREE (no fees set — the cart uses its built-in defaults)"];
  const parts = [];
  if (b.prepaid || !b.cod) parts.push(`UPI / Card (Prepaid) ${feeWord(b.prepaid)}`);
  if (b.cod) {
    let cod = `Cash on Delivery ${feeWord(b.cod)}`;
    if (b.cod.fee > 0 && b.freeOver.value > 0) cod += ` — FREE when the cart is ${inr(b.freeOver.value)} or more`;
    parts.push(cod);
  } else if (b.prepaid) {
    parts.push("no Cash on Delivery option");
  }
  const lines = [parts.join(" · ")];
  if (b.cod && b.codMax.value > 0) lines.push(`Above ${inr(b.codMax.value)}: “COD is not available for orders above ₹${b.codMax.value}. Please pay online.”`);
  return lines;
}
const sourceNote = (src) => (src === "default" ? "built-in default" : src === "server" ? "shared server value" : "");

function FeeCard({ b, onSaved }) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(null);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);

  const start = () => {
    setForm({
      prepaidFee: String(b.prepaid?.fee ?? 0),
      offerCod: !!b.cod || !b.prepaid,
      codFee: String(b.cod?.fee ?? 0),
      freeOver: String(b.freeOver.value || 0),
      codMax: String(b.codMax.value || 0),
    });
    setErrors({});
    setEditing(true);
  };
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value }));

  const save = async (e) => {
    e.preventDefault();
    const errs = {};
    for (const k of ["prepaidFee", "codFee", "freeOver", "codMax"]) {
      if (k === "codFee" && !form.offerCod) continue;
      const n = Number(form[k]);
      if (form[k] === "" || !Number.isFinite(n) || n < 0) errs[k] = "Enter an amount (0 or more).";
    }
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setSaving(true);
    try {
      const body = { prepaidFee: Number(form.prepaidFee), offerCod: form.offerCod, freeOver: Number(form.freeOver), codMax: Number(form.codMax) };
      if (form.offerCod) body.codFee = Number(form.codFee);
      const res = await shippingFeeService.saveBrandRules(b.id, body);
      showSuccess("shippingSaved", `Delivery rules saved for ${b.name}`);
      setEditing(false);
      onSaved(res);
    } catch (err) {
      if (err?.errors) setErrors(err.errors);
      showError("shippingSaveFailed", err?.message || "Couldn’t save — try again.");
    } finally {
      setSaving(false);
    }
  };

  const field = (k, label, hint) => (
    <label className={`oss-field${errors[k] ? " is-bad" : ""}`}>
      <span>{label}</span>
      <span className="oss-money"><span aria-hidden="true">₹</span>
        <input inputMode="decimal" value={form[k]} onChange={set(k)} aria-invalid={!!errors[k]} />
      </span>
      {(errors[k] || hint) && <small>{errors[k] || hint}</small>}
    </label>
  );

  return (
    <article className="oss-card oss-fee">
      <header className="oss-card-head">
        <b>{b.name}</b>
        {b.status !== "active" && <StatusPill tone="neutral" size="sm">Inactive</StatusPill>}
        {!editing && <BoardAction variant="secondary" size="small" wrapLabel={false} type="button" className="oss-btn oss-btn--sm" onClick={start}>Edit</BoardAction>}
      </header>
      {editing ? (
        <form className="oss-fee-form" onSubmit={save}>
          {field("prepaidFee", "Prepaid delivery", "0 = free")}
          <Checkbox size="sm" isSelected={form.offerCod} onChange={(offerCod) => setForm(previous => ({ ...previous, offerCod }))}>
            Offer Cash on Delivery at checkout
          </Checkbox>
          {form.offerCod && field("codFee", "COD delivery", "0 = free")}
          {field("freeOver", "COD free when the cart is over", "0 = no free-delivery offer")}
          {field("codMax", "COD allowed up to", "Bigger orders must pay online")}
          <div className="oss-row-end">
            <BoardAction variant="ghost" wrapLabel={false} type="button" className="oss-btn oss-btn--quiet" onClick={() => setEditing(false)} disabled={saving}>Cancel</BoardAction>
            <BoardAction variant="secondary" wrapLabel={false} type="submit" className="oss-btn oss-btn--main" disabled={saving}>{saving ? "Saving…" : "Save"}</BoardAction>
          </div>
        </form>
      ) : (
        <>
          <dl className="oss-kv">
            <dt>Prepaid delivery</dt><dd>{b.prepaid ? feeWord(b.prepaid) : <span className="mut">FREE (not set)</span>}</dd>
            <dt>COD delivery</dt><dd>{b.cod ? feeWord(b.cod) : b.prepaid ? <span className="mut">Not offered</span> : <span className="mut">FREE (not set)</span>}</dd>
            <dt>COD free over</dt>
            <dd>{b.freeOver.value > 0 ? inr(b.freeOver.value) : <span className="mut">Off</span>}{sourceNote(b.freeOver.source) && <small className="mut"> · {sourceNote(b.freeOver.source)}</small>}</dd>
            <dt>COD allowed up to</dt>
            <dd>{b.cod || !b.prepaid ? inr(b.codMax.value) : "—"}{(b.cod || !b.prepaid) && sourceNote(b.codMax.source) && <small className="mut"> · {sourceNote(b.codMax.source)}</small>}</dd>
          </dl>
          <div className="oss-shopper">
            <span className="oss-label">Shopper sees</span>
            {shopperLines(b).map((l) => <span key={l}>{l}</span>)}
          </div>
        </>
      )}
    </article>
  );
}

// What we did with one courier update, in plain words + a tone.
function outcome(e) {
  if (e.processing_error === UNMATCHED) return { text: "No order has this AWB", tone: "problem", retry: true };
  if (e.processing_error) return { text: `Couldn’t apply it — ${String(e.processing_error).slice(0, 80)}`, tone: "problem", retry: true };
  if (!Number(e.processed)) return { text: "Not processed yet", tone: "needs", retry: true };
  if (e.return_number) return { text: `Return ${e.return_number} updated`, tone: "progress", retry: false };
  const problem = PROBLEM_STATUSES.includes(String(e.mapped_status || "").toLowerCase());
  return {
    text: e.order_status ? `Order is now “${statusWord(e.order_status)}”` : `Saved as “${statusWord(e.mapped_status)}”`,
    tone: problem ? "needs" : "done",
    retry: problem,
  };
}

function openOrder(orderNumber) {
  try { sessionStorage.setItem("obz-orders-search", orderNumber); } catch { /* storage blocked */ }
  window.history.pushState({}, "", "/dashboard/orders");
  window.dispatchEvent(new PopStateEvent("popstate"));
}

function CourierLog({ summary, brands, logRef }) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [brandId, setBrandId] = useState("");
  const [page, setPage] = useState(1);
  const [replaying, setReplaying] = useState(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => { const t = setTimeout(() => setQ(search.trim()), 350); return () => clearTimeout(t); }, [search]);
  useEffect(() => { setPage(1); }, [filter, q, brandId]);

  const params = { page, pageSize: PAGE_SIZE, filter, q: q || undefined, brandId: brandId || undefined };
  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ["courierLog", params],
    queryFn: () => orderService.getShippingWebhookEvents(params),
    placeholderData: keepPreviousData,
    staleTime: 15 * 1000,
  });
  const rows = data?.events || [];
  const total = data?.total || 0;
  const from = total ? (page - 1) * PAGE_SIZE + 1 : 0;
  const to = Math.min(total, page * PAGE_SIZE);
  const s = data?.summary || summary || {};

  const replay = async (id) => {
    setReplaying(id);
    try {
      const r = await orderService.replayWebhookEvent(id);
      showSuccess("webhookReplayed", r?.message || "Processed again");
      queryClient.invalidateQueries({ queryKey: ["courierLog"] });
      queryClient.invalidateQueries({ queryKey: ["shippingOverview"] });
    } catch (err) {
      showError("webhookReplayFailed", err?.message || err?.error || "Couldn’t process it again.");
    } finally {
      setReplaying(null);
    }
  };
  const copyUrl = async () => {
    try { await navigator.clipboard.writeText(WEBHOOK_URL); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* clipboard blocked */ }
  };

  return (
    <section className="rep-panel rep-panel--flush oss-log" ref={logRef} id="courier-updates" aria-label="Courier updates">
      <div className="oss-log-head">
        <b className="oss-h2">Courier updates</b>
        <div className="oss-log-tools">
          <FilterChips
            ariaLabel="Which updates"
            controls="courier-updates-table"
            value={filter}
            onChange={setFilter}
            items={[
              { value: "all", label: "All", count: s.total },
              { value: "problems", label: "Problems only", count: s.problems },
              { value: "unmatched", label: "Couldn’t match", count: s.unmatched },
            ]}
          />
          {brands.length > 1 && (
            <Dropdown
              value={brandId || "all"}
              onChange={(v) => setBrandId(v === "all" ? "" : v)}
              options={[{ value: "all", label: "All brands" }, ...brands.map((b) => ({ value: String(b.id), label: b.name }))]}
              className="oss-dd"
            />
          )}
          <label className="oss-search">
            <HugeiconsIcon icon={Search01Icon} size={16} strokeWidth={2} />
            <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="AWB or order number" aria-label="Search by AWB or order number" />
          </label>
        </div>
      </div>

      {isLoading ? (
        <div className="rep-tbl-wrap oss-tbl" role="status" aria-busy="true">
          <span className="ds-sr-only">Loading courier updates…</span>
          <NativeTable withScroll={false} className="rep-table ds-mobile-rows" aria-hidden="true">
            <thead><tr><th>AWB · order</th><th>When</th><th>Courier said</th><th>We did</th><th /></tr></thead>
            <tbody><SkeletonTableRows rows={8} cols={5} /></tbody>
          </NativeTable>
        </div>
      ) : error && !data ? (
        <ErrorState message={`Couldn’t load courier updates — ${error?.message || "the server didn’t answer"}.`} onRetry={refetch} retrying={isFetching} />
      ) : rows.length === 0 ? (
        <EmptyState
          compact
          icon={<HugeiconsIcon icon={DeliveryTruck01Icon} size={22} strokeWidth={2} />}
          title={q ? "No update matches that AWB or order" : filter === "all" ? "No courier updates yet" : filter === "problems" ? "No problems — every update went through" : "Every update matched an order"}
          description={q ? "Try the full AWB or order number." : filter === "all" ? "Once iThink sends a status, it shows here within seconds." : (brandId ? "For this brand." : "")}
        />
      ) : (
        <div className={`rep-tbl-wrap oss-tbl${isFetching ? " is-busy" : ""}`} id="courier-updates-table" aria-busy={isFetching || undefined}>
          <NativeTable withScroll={false} className="rep-table ds-mobile-rows" role="table">
            <thead><tr><th>AWB · order</th><th>When</th><th>Courier said</th><th>We did</th><th aria-label="Actions" /></tr></thead>
            <tbody>
              {rows.map((e) => {
                const o = outcome(e);
                return (
                  <tr key={e.id}>
                    <td className="ds-mobile-span" data-mobile-label="AWB and order">
                      <b className="oss-mono">{e.waybill || "—"}</b>
                      <div className="oss-sub">
                        {e.order_number
                          ? <BoardAction variant="ghost" wrapLabel={false} type="button" className="oss-link" onClick={() => openOrder(e.order_number)}>{e.order_number}</BoardAction>
                          : e.return_number ? `Return ${e.return_number}` : (e.order_ref || "no order")}
                      </div>
                    </td>
                    <td className="oss-nowrap mut" data-mobile-label="Received" title={new Date(e.createdAt).toLocaleString("en-IN")}>{when(e.createdAt)}</td>
                    <td data-mobile-label="Courier status">{e.courier_status || "—"}</td>
                    <td data-mobile-label="Result"><StatusPill tone={o.tone} size="sm">{o.text}</StatusPill></td>
                    <td className="r ds-mobile-span ds-mobile-actions">
                      {o.retry && (
                        <BoardAction variant="secondary" size="small" wrapLabel={false} type="button" className="oss-btn oss-btn--sm" disabled={replaying === e.id}
                          title="Run this update through again, e.g. after fixing the order’s AWB"
                          onClick={() => replay(e.id)}>{replaying === e.id ? "Processing…" : "Process again"}</BoardAction>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </NativeTable>
        </div>
      )}

      <div className="oss-foot">
        {error && data && <span className="mut" role="status">Couldn’t refresh. Showing the last list.</span>}
        {total > 0 && (
          <span className="oss-pager">
            <span className="num">{num(from)}–{num(to)} of {num(total)}</span>
            <BoardAction variant="secondary" size="small" wrapLabel={false} type="button" className="oss-btn oss-btn--sm" disabled={page <= 1 || isFetching} onClick={() => setPage((p) => p - 1)}>← Prev</BoardAction>
            <BoardAction variant="secondary" size="small" wrapLabel={false} type="button" className="oss-btn oss-btn--sm" disabled={to >= total || isFetching} onClick={() => setPage((p) => p + 1)}>Next →</BoardAction>
          </span>
        )}
      </div>
      <details className="oss-help">
        <summary>Nothing arriving? The address iThink must send updates to</summary>
        <div className="oss-help-body">
          <code>{WEBHOOK_URL}</code>
          <BoardAction variant="secondary" size="small" wrapLabel={false} type="button" className="oss-btn oss-btn--sm" onClick={copyUrl}>{copied ? "Copied" : "Copy"}</BoardAction>
          <span className="mut">Give this to iThink as the order-status callback. Until updates arrive, statuses only refresh in the twice-daily sync (6 AM / 6 PM).</span>
        </div>
      </details>
    </section>
  );
}

const RATE_FIELDS = [
  { key: "shipping", label: "Shipping per shipped order (₹)" },
  { key: "service", label: "Service per order (₹)" },
  { key: "gatewayPct", label: "Prepaid gateway fee (%)", max: 100 },
  { key: "codPct", label: "COD courier fee (%)", max: 100 },
];

function ProfitRates() {
  const client = useQueryClient();
  const target = useRef(null);
  const rates = useQuery({ queryKey: REPORT_COST_RATES_QUERY, queryFn: trafficReportService.getCostRates });
  const [legacyRates] = useState(browserCostRates);
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const current = draft ?? rates.data ?? legacyRates;

  useEffect(() => {
    const reveal = () => {
      if (window.location.hash !== "#profit-rates" || !target.current) return;
      target.current.open = true;
      target.current.scrollIntoView({ block: "start" });
    };
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, []);

  async function save(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const saved = await trafficReportService.saveCostRates(current);
      client.setQueryData(REPORT_COST_RATES_QUERY, saved);
      client.invalidateQueries({ queryKey: ["payments", "summary"] });
      setDraft(null);
      showSuccess("saved", "Profit report rates saved");
    } catch (e) {
      setError(e.response?.data?.message || e.message || "Couldn’t save rates.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <details className="oss-card oss-profit-rates" id="profit-rates" ref={target}>
      <summary className="oss-h2">Profit report rates</summary>
      {rates.isPending ? <p role="status">Loading rates…</p> : rates.error ? (
        <ErrorState message="Couldn’t load shared rates." onRetry={rates.refetch} retrying={rates.isFetching} />
      ) : (
        <form onSubmit={save}>
          <p className="oss-sub">Shared across all brands. The shipping rate includes RTO.</p>
          <div className="oss-grid">
            {RATE_FIELDS.map(({ key, label, max }) => (
              <Input key={key} label={label} name={key} type="number" min={0} max={max ?? 9999999999.99} step={0.01}
                required disabled={saving} value={current[key]}
                onChange={(e) => setDraft({ ...current, [key]: e.target.value })} />
            ))}
          </div>
          {error && <p role="alert" className="oss-bad">{error}</p>}
          <div className="oss-row-end">
            {draft && <Button variant="secondary" disabled={saving} onClick={() => { setDraft(null); setError(""); }}>Cancel</Button>}
            <Button type="submit" disabled={!!rates.data && !draft} loading={saving}>Save rates</Button>
          </div>
        </form>
      )}
    </details>
  );
}

function PincodePriorityCard() {
  const { isAdmin } = useAuth();
  const client = useQueryClient();
  const summary = useQuery({ queryKey: ["pincodePriority"], queryFn: shippingFeeService.getPincodePriority });
  const [month, setMonth] = useState("");
  const [file, setFile] = useState(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);
  const [confirmRollback, setConfirmRollback] = useState(false);

  async function upload(event) {
    event.preventDefault();
    if (!file || !month || saving) return;
    setSaving(true);
    setMessage("");
    setError("");
    try {
      const saved = await shippingFeeService.uploadPincodePriority(file, month, !preview);
      if (!preview) { setPreview(saved); return; }
      setPreview(null);
      client.setQueryData(["pincodePriority"], saved);
      setFile(null);
      setMessage(`Priority updated for ${num(saved.count)} pincodes.`);
    } catch (failure) {
      setError(failure.response?.data?.message || "Couldn’t upload the workbook.");
    } finally {
      setSaving(false);
    }
  }

  async function rollback() {
    setSaving(true);
    setMessage("");
    setError("");
    try {
      const saved = await shippingFeeService.rollbackPincodePriority();
      client.setQueryData(["pincodePriority"], saved);
      setConfirmRollback(false);
      setPreview(null);
      setMessage(`Restored ${saved.month} for ${num(saved.count)} pincodes.`);
    } catch (failure) {
      setError(failure.response?.data?.message || "Couldn’t restore the workbook.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="oss-card" id="pincode-priority" aria-labelledby="pincode-priority-title">
      <h2 className="oss-h2" id="pincode-priority-title">iThink pincode priority</h2>
      <p className="oss-sub">Used across all stores. iThink still checks pickup, delivery, and payment eligibility before booking.</p>
      {summary.isPending ? <p role="status">Loading the active workbook…</p> :
        summary.isError ? <ErrorState message="Couldn’t load the active workbook." onRetry={summary.refetch} /> :
        <p>Active month <b>{summary.data?.month}</b> · {num(summary.data?.count)} pincodes</p>}
      {isAdmin && (
        <form onSubmit={upload}>
          <div className="oss-grid">
            <Input type="month" label="Workbook month" value={month} min={summary.data?.month || "2026-11"} required disabled={saving}
              onChange={(event) => { setMonth(event.target.value); setPreview(null); }} />
            <div className="oss-label">
              <label htmlFor="priority-file">Priority workbook (.xlsx)</label>
              <FileChooser id="priority-file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                disabled={saving} onFiles={([next]) => { setFile(next); setPreview(null); }}>
                {file?.name || "Choose workbook"}
              </FileChooser>
            </div>
          </div>
          {error && <p className="oss-bad" role="alert">{error}</p>}
          {message && <p role="status">{message}</p>}
          <div className="oss-row-end">
            {summary.data?.previousMonth && (
              <Button type="button" variant="secondary" disabled={saving}
                onClick={() => setConfirmRollback(true)}>Restore previous workbook</Button>
            )}
            <Button type="submit" disabled={!file || !month} loading={saving}>
              {preview ? "Activate workbook" : "Preview workbook"}
            </Button>
          </div>
          {preview && <p role="status">{preview.month} · {num(preview.count)} validated pincodes. Activate to replace the current workbook.</p>}
          {confirmRollback && <ConfirmBar message={`Restore the previous workbook (${summary.data?.previousMonth}) across all stores?`}
            confirmLabel="Restore workbook" cancelLabel="Keep current" busy={saving} onConfirm={rollback} onCancel={() => setConfirmRollback(false)} />}
        </form>
      )}
    </section>
  );
}

function StaleShipments() {
  const shipments = useQuery({ queryKey: ["staleShipments"], queryFn: shippingFeeService.getStaleShipments, staleTime: 60_000 });
  const columns = [
    { header: "Order", cell: (row) => <Button variant="secondary" size="sm" onClick={() => openOrder(row.order_number)}>{row.order_number}</Button> },
    { header: "AWB", accessor: "waybill" },
    { header: "Courier status", cell: (row) => statusWord(row.status) },
    { header: "Last status change", cell: (row) => row.status_at ? when(row.status_at) : "—" },
    { header: "Last webhook", cell: (row) => row.webhook_at ? when(row.webhook_at) : "—" },
    { header: "Last manual check", cell: (row) => row.manual_check_at ? when(row.manual_check_at) : "—" },
  ];
  return (
    <section className="oss-card" aria-labelledby="stale-shipments">
      <h2 id="stale-shipments" className="oss-h2">Shipments without a status change</h2>
      <p className="oss-sub">Up to 50 active shipments with no status change for 48 hours. Open an order to check its AWB.</p>
      {shipments.error ? <ErrorState message="Couldn’t load delayed shipments." onRetry={shipments.refetch} /> :
        <Table columns={columns} data={shipments.data?.rows || []} loading={shipments.isPending} cardOnMobile
          emptyMessage="No active shipments have been waiting more than 48 hours." />}
    </section>
  );
}

export default function ShippingFees({ focus }) {
  const queryClient = useQueryClient();
  const logRef = useRef(null);
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ["shippingOverview"],
    queryFn: shippingFeeService.getAdminOverview,
    staleTime: 30 * 1000,
  });

  // Old "Courier Webhooks" view lands on the log.
  useEffect(() => {
    if (focus === "log" && logRef.current) logRef.current.scrollIntoView({ block: "start" });
  }, [focus, isLoading]);

  const brands = data?.brands || [];
  const wh = data?.webhooks || {};
  const activeBrands = brands.filter((b) => b.status === "active");
  const connected = activeBrands.filter((b) => b.courier.connected);
  const missing = activeBrands.filter((b) => !b.courier.connected);

  return (
    <div className="dashboard-sections obz-rep oss">
      <PageHeader title="Shipping & courier" />

      <section className="oss-workspace" aria-labelledby="courier-monitoring">
        <div className="oss-section-heading">
          <h2 id="courier-monitoring">Courier monitoring</h2>
          <div className="oss-inline oss-inline--wrap">
            <a className="oss-btn oss-btn--sm" href="#pincode-priority">Pincode priority</a>
            <a className="oss-btn oss-btn--sm" href="#delivery-fees">Jump to delivery fees</a>
            <a className="oss-btn oss-btn--sm" href="#profit-rates">Profit report rates</a>
          </div>
        </div>
        {isLoading ? (
          <SkeletonKpis count={3} label="Loading courier status…" className="oss-tiles" />
        ) : data && (
          <KpiGrid className="oss-tiles">
            <KpiTile
              label="Courier account"
              value={activeBrands.length ? <span className="oss-dotline"><span className={`oss-dot ${missing.length ? "is-warn" : "is-ok"}`} aria-hidden="true" />iThink · {connected.length} of {activeBrands.length} stores connected</span> : "No active stores"}
              sub={missing.length ? `Set up iThink in Brands → Store for ${missing.map((b) => b.name).join(", ")}.` : undefined}
            />
            <KpiTile
              label="Last update from courier"
              value={wh.lastReceivedAt ? timeAgo(wh.lastReceivedAt) : "Never"}
              tone={wh.lastReceivedAt ? undefined : "needs"}
              sub={wh.lastReceivedAt ? `${num(wh.today)} update${wh.today === 1 ? "" : "s"} today` : "iThink hasn’t sent anything yet — see the address below"}
            />
            <KpiTile
              label="Couldn’t match"
              value={`${num(wh.unmatched7d)} update${wh.unmatched7d === 1 ? "" : "s"}`}
              tone={wh.unmatched7d ? "needs" : undefined}
              sub="last 7 days · AWB not found on any order"
            />
          </KpiGrid>
        )}
        <PincodePriorityCard />
        <StaleShipments />
        <CourierLog summary={wh} brands={brands} logRef={logRef} />
      </section>

      <section className="oss-workspace" id="delivery-fees" aria-labelledby="delivery-fees-heading">
        <h2 id="delivery-fees-heading">Delivery fees by store</h2>
        {isLoading ? (
          <section className="oss-cards" role="status" aria-busy="true">
            <span className="ds-sr-only">Loading delivery fees…</span>
            {[0, 1, 2].map((i) => (
              <article key={i} className="oss-card oss-fee" aria-hidden="true">
                <header className="oss-card-head"><Skeleton w={110 + i * 20} h={15} style={{ marginRight: "auto" }} /><Skeleton w={48} h={26} r={8} /></header>
                <dl className="oss-kv">
                  {["Prepaid delivery", "COD delivery", "COD free over", "COD allowed up to"].map((k) => (
                    <Fragment key={k}><dt>{k}</dt><dd><Skeleton w={70} h={12} style={{ marginLeft: "auto" }} /></dd></Fragment>
                  ))}
                </dl>
                <div className="oss-shopper">
                  <span className="oss-label">Shopper sees</span>
                  <Skeleton w="85%" h={11} /><Skeleton w="65%" h={11} />
                </div>
              </article>
            ))}
          </section>
        ) : error && !data ? (
          <ErrorState message={`Couldn’t load delivery fees — ${error?.message || "the server didn’t answer"}.`} onRetry={refetch} retrying={isFetching} />
        ) : (
          <section className="oss-cards" aria-label="Delivery fees per store">
            {brands.map((b) => (
              <FeeCard key={b.id} b={b} onSaved={(res) => queryClient.setQueryData(["shippingOverview"], res)} />
            ))}
            {brands.length === 0 && <EmptyState title="No stores yet" description="Add a brand on the Brands page first." />}
          </section>
        )}
      </section>
      <ProfitRates />
    </div>
  );
}
