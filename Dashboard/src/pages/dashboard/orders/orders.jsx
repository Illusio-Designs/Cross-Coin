import React, { useState, useEffect, useCallback, useRef, useId, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { Button as BoardButton } from '../../../components/base/buttons/button';
import { useQueryClient } from '@tanstack/react-query';
import { orderService, brandService, trafficReportService, exceptionsService } from '../../../services';
import { Table, Pagination, Modal, Button, Input, Select, DateRangePicker } from "../../../components/ui";
import FilterChips from "../../../components/ui/FilterChips";
import DeliverySummary from "../../../components/orders/DeliverySummary";
import PickupScheduleModal from "../../../components/orders/PickupScheduleModal";
import ManualOrderModal from "../../../components/orders/ManualOrderModal";
import Tooltip from "../../../components/ui/Tooltip";
import OrderStatusBadge from "../../../components/ui/OrderStatusBadge";
import ShipmentStatusBadge from "../../../components/ui/ShipmentStatusBadge";
import LabelStatusBadge from "../../../components/ui/LabelStatusBadge";
import SafeImage from "../../../components/common/SafeImage";
import { Skeleton } from "../../../components/ui/Skeleton";
import BrandTags from "../../../components/Dashboard/BrandTags";
import { showSuccess, showError } from '../../../utils/toastNotification';
import { PromptModal, ConfirmModal } from '../../../components/common/AlertModal';
import { getProductImageSrc } from '../../../utils/imageUtils';
import { getAttributeComponents } from '../../../utils/productAttributeFormatter';
import RefundAmountInput, { validRefundAmount } from "../../../components/orders/RefundAmountInput";
import OrderStory from '../../../components/orders/OrderStory';
import ExceptionsDesk from '../exceptions/ExceptionsDesk';
import { PageHeader, StatGrid, StatTile, ResponsiveTable } from '../../../components/Dashboard/primitives';
import { HugeiconsIcon } from '@hugeicons/react';
import {
    ViewIcon, Tick02Icon, RefreshIcon, Location01Icon, File01Icon,
    Cancel01Icon, Delete02Icon, Search01Icon, FilterIcon, Download04Icon, Calendar03Icon,
    Package01Icon, UserIcon, PencilEdit02Icon, Calendar01Icon,
    DeliveryTruck01Icon, Alert02Icon, LinkSquare02Icon, WhatsappIcon, Add01Icon
} from '@hugeicons/core-free-icons';

// Compact row overflow menu ("⋯ more"). Rendered through a portal so it isn't
// clipped by the table's horizontal-scroll container. Keeps the actions column
// narrow: only View + the one relevant action stay inline; the rest live here.
// Order Desk tabs = the backend pipeline's work queues (GET /api/orders?stage=).
// 'problems' renders the Problems desk (failed deliveries, returns, refunds
// due) instead of the orders table.
const DESK_TABS = [
    { v: 'to_confirm',    l: 'To confirm',        count: 'to_confirm' },
    { v: 'to_ship',       l: 'To ship',           count: 'to_ship' },
    { v: 'booked',        l: 'Booked',            count: 'booked' },
    { v: 'picked_up',     l: 'Picked up',         count: 'picked_up' },
    { v: 'in_transit',    l: 'In transit',        count: 'in_transit' },
    { v: 'out_for_delivery', l: 'Out for delivery', count: 'out_for_delivery' },
    { v: 'undelivered',   l: 'Undelivered',       count: 'undelivered' },
    { v: 'problems',      l: 'Problems',          count: 'problems_total' },
    { v: 'delivered',     l: 'Delivered',        count: 'delivered' },
    { v: 'cancelled',     l: 'Cancelled',        count: 'cancelled' },
    { v: 'rto',           l: 'RTO',              count: 'rto' },
    { v: 'all',           l: 'All',              count: 'all' },
];
const DESK_STAGE_VALUES = new Set(DESK_TABS.map(({ v }) => v).filter((v) => v !== 'problems' && v !== 'all'));
const RTO_FILTERS = [
    { value: 'rto', label: 'All RTO', count: 'rto' },
    { value: 'rto_to_verify', label: 'Needs verification', count: 'rto_to_verify' },
    { value: 'rto_verified', label: 'Verified', count: 'rto_verified' },
];
const RTO_STAGES = new Set(RTO_FILTERS.map(({ value }) => value));
for (const stage of RTO_STAGES) DESK_STAGE_VALUES.add(stage);
DESK_STAGE_VALUES.add('cancelled_rto');
// Old home-inbox deep links used status buckets — map them onto the tabs.
const LEGACY_TAB = { pending: 'to_confirm', processing: 'to_ship', shipped: 'in_transit' };
// Links into the Problems desk: 'problems:<all|ndr|return|refund>', plus the
// old tab names (Delivery problems / Returns / Refunds due) they replaced.
const PROBLEM_LINKS = { problems: 'ndr', returns: 'return', refund_due: 'refund' };
function parseTab(v) {
    if (!v) return { tab: null, desk: null };
    const m = /^problems:(all|ndr|return|refund)$/.exec(v);
    if (m) return { tab: 'problems', desk: m[1] };
    if (PROBLEM_LINKS[v]) return { tab: 'problems', desk: PROBLEM_LINKS[v] };
    return { tab: LEGACY_TAB[v] || v, desk: null };
}

const orderWaybill = (row) => String(row.Shipment?.waybill || '').trim() || String(row.shipping_waybill || row.Shipment?.tracking_number || row.tracking_number || '').trim();

const needsIThinkBookingReview = (error) => /partially saved|^iThink (?:did not confirm an AWB|issued AWB|booking retry )|^iThink returned no other eligible courier service/i.test(error || '');
const isPincodeServiceabilityIssue = (error) => /pincode serviceability error|(?:not|non)[\s-]*serviceable|unserviceable|no eligible ithink courier|no eligible courier|no other eligible courier service/i.test(error || '');
const hasPincodeServiceabilityIssue = (order) => isPincodeServiceabilityIssue(order.shipping_sync_error || order.Shipment?.sync_error);

function pincodeServiceabilityNotice(order) {
    const error = order.shipping_sync_error || order.Shipment?.sync_error || '';
    const pin = String(order.ShippingAddress?.pincode || '').trim();
    const pinText = /^\d{6}$/.test(pin) ? `Delivery pincode ${pin}` : 'Delivery pincode';
    const review = needsIThinkBookingReview(error);
    return `iThink reported ${pinText.toLowerCase()} as not serviceable. Open iThink to check serviceability for this route.${review ? ' Check for an existing AWB before custom booking.' : ' Use Custom booking to choose an available courier.'}`;
}

function describePincodeServiceability(error) {
    const match = String(error || '').match(/^iThink did not confirm an AWB\. (.+?) reported a pincode serviceability error while booking delivery to (\d{6}) and may have saved part of the shipment\./i);
    if (match) {
        return `${match[1]} reported that delivery pincode ${match[2]} is not serviceable. No AWB was confirmed. Check the order in iThink before retrying because the shipment may have been partially saved.`;
    }
    return error;
}

function bookingRecoveryStatus(error) {
    const match = String(error || '').match(/^iThink booking retry (queued|running|failed) at ([^ ]+)\. Skipped service: ([\w /-]+)\. (.*)$/is);
    if (!match) return null;
    const [, stage, time, skipped, reason] = match;
    const active = stage !== 'failed' && Date.now() - Date.parse(time) < 30 * 60_000;
    return { stage, active, skipped: skipped === '-' ? null : skipped, reason };
}

function orderBookingError(order) {
    const error = order.shipping_sync_error || order.Shipment?.sync_error;
    const recovery = bookingRecoveryStatus(error);
    if (recovery) {
        if (recovery.stage !== 'failed' && !recovery.active) {
            return 'The booking retry did not finish. Check iThink for an AWB before retrying.';
        }
        const reason = describePincodeServiceability(recovery.reason);
        return recovery.skipped ? `${reason} Previously flagged courier service: ${recovery.skipped}.` : reason;
    }
    if (/partially saved/i.test(error || '')) {
        return 'The courier may have saved part of this shipment. Check the order in iThink for an AWB before booking again.';
    }
    const previousPin = typeof error === 'string' && error.match(/^Delivery pincode (\d{6}) is not serviceable by any courier/i)?.[1];
    const deliveryPin = String(order.ShippingAddress?.pincode || '').trim();
    if (previousPin && /^\d{6}$/.test(deliveryPin) && previousPin !== deliveryPin) {
        return `The previous booking error references pincode ${previousPin}. The delivery address uses ${deliveryPin}. Retry booking to check courier availability again.`;
    }
    return describePincodeServiceability(error);
}

function displayedStage(row) {
    const status = String(row.status || '').toLowerCase();
    if (status === 'pickup initiated') return 'picked up';
    if (status === 'manifested' || (['confirmed', 'processing'].includes(status) && orderWaybill(row))) return 'booked';
    return row.status;
}

/** Portal escapes table clipping; measured placement keeps every action reachable. */
function OverflowMenu({ items = [] }) {
    const [open, setOpen] = useState(false);
    const [position, setPosition] = useState(null);
    const trigger = useRef(null);
    const menu = useRef(null);
    const focusLast = useRef(false);
    const menuId = useId();

    const close = (restoreFocus = false) => {
        setOpen(false);
        setPosition(null);
        if (restoreFocus) trigger.current?.focus();
    };

    useLayoutEffect(() => {
        if (!open || !menu.current) return;
        const place = () => {
            if (!trigger.current || !menu.current) return;
            const anchor = trigger.current.getBoundingClientRect();
            const viewport = window.visualViewport;
            const topEdge = (viewport?.offsetTop || 0) + 8;
            const bottomEdge = (viewport?.offsetTop || 0) + (viewport?.height || window.innerHeight) - 8;
            const leftEdge = (viewport?.offsetLeft || 0) + 8;
            const rightEdge = (viewport?.offsetLeft || 0) + (viewport?.width || document.documentElement.clientWidth) - 8;
            if (anchor.bottom < topEdge || anchor.top > bottomEdge || anchor.right < leftEdge || anchor.left > rightEdge) {
                close();
                return;
            }
            const width = Math.min(220, rightEdge - leftEdge);
            const below = Math.max(0, bottomEdge - anchor.bottom - 6);
            const above = Math.max(0, anchor.top - topEdge - 6);
            // Measure at the final width so wrapped labels are included.
            menu.current.style.width = `${width}px`;
            const height = menu.current.scrollHeight + 2;
            const upward = height > below && above > below;
            const maxHeight = Math.max(1, upward ? above : below);
            setPosition({
                width,
                maxHeight,
                left: Math.max(leftEdge, Math.min(anchor.right - width, rightEdge - width)),
                top: upward ? Math.max(topEdge, anchor.top - Math.min(height, maxHeight) - 6) : Math.min(anchor.bottom + 6, bottomEdge - Math.min(height, maxHeight)),
            });
        };
        place();
        const outside = event => {
            if (!trigger.current?.contains(event.target) && !menu.current?.contains(event.target)) close();
        };
        const scroll = event => {
            if (!menu.current?.contains(event.target)) place();
        };
        document.addEventListener('pointerdown', outside);
        window.addEventListener('scroll', scroll, true);
        window.addEventListener('resize', place);
        viewportListener('addEventListener', place);
        return () => {
            document.removeEventListener('pointerdown', outside);
            window.removeEventListener('scroll', scroll, true);
            window.removeEventListener('resize', place);
            viewportListener('removeEventListener', place);
        };
    }, [open, items.length]);

    const positioned = Boolean(position);
    useLayoutEffect(() => {
        if (!open || !positioned || !menu.current) return;
        const buttons = menu.current.querySelectorAll('button:not(:disabled)');
        buttons[focusLast.current ? buttons.length - 1 : 0]?.focus({ preventScroll: true });
    }, [open, positioned]);

    const viewportListener = (method, listener) => {
        window.visualViewport?.[method]('resize', listener);
    };
    const onMenuKey = event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return; }
        if (event.key === 'Tab') { close(true); return; }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const buttons = [...menu.current.querySelectorAll('button:not(:disabled)')];
        const current = buttons.indexOf(document.activeElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
    };

    if (!items.length) return null;
    return <>
        <BoardButton variant="secondary" size="small" wrapLabel={false} ref={trigger} type="button" className="order-action-btn" title="More actions" aria-label="More actions"
            aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
            onClick={event => { event.stopPropagation(); focusLast.current = false; if (open) close(); else setOpen(true); }}
            onKeyDown={event => {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault(); focusLast.current = event.key === 'ArrowUp'; setOpen(true);
                }
            }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>
        </BoardButton>
        {open && createPortal(<div data-boardui-component="" id={menuId} className="ord-menu boardui-order-actions" role="menu" aria-label="Order actions" ref={menu}
            style={{ ...position, visibility: position ? 'visible' : 'hidden' }} onKeyDown={onMenuKey} onClick={event => event.stopPropagation()}>
            {items.map((item, index) => <BoardButton key={index} variant="secondary" wrapLabel={false} type="button" role="menuitem" tabIndex={-1} disabled={item.disabled}
                className={`ord-menu-item${item.tone === 'danger' ? ' danger' : ''}`}
                onClick={() => { close(true); item.onClick(); }}>
                <span className="ord-menu-ic">{item.icon}</span>{item.label}
            </BoardButton>)}
        </div>, document.body)}
    </>;
}

function OrderDelivery({ order, preparingLabel, onDownloadLabel }) {
    const shipment = order.Shipment || {};
    const providerOrderId = shipment.provider_order_id || order.shipping_order_id;
    const waybill = shipment.waybill || order.shipping_waybill;
    const route = shipment.route_code || order.shipping_route_code;
    const tracking = shipment.tracking_number || order.tracking_number;
    const courier = shipment.courier_name || order.courier_name;
    const provider = shipment.provider || (order.shipping_order_id || order.shipping_waybill ? 'ithink' : null);
    const labelUrl = shipment.label_url || order.shipping_label_url;
    const syncError = orderBookingError(order);
    const fields = [
        ['Courier', courier],
        ['AWB', waybill],
        ['Tracking number', tracking !== waybill && tracking],
        ['Provider', provider?.toLowerCase() === 'ithink' ? 'iThink Logistics' : provider],
        ['Provider order ID', providerOrderId],
        ['Route', route],
    ].filter(([, value]) => !!value);
    if (!fields.length && !labelUrl && !syncError) return null;

    return (
        <section className="odm-card odm-delivery" aria-label="Delivery details">
            <h3 className="odm-card-title">
                <HugeiconsIcon icon={DeliveryTruck01Icon} size={16} strokeWidth={2} aria-hidden="true" />
                Delivery details
            </h3>
            {fields.length > 0 && <dl className="odm-info-grid">
                {fields.map(([label, value]) => (
                    <div key={label} className="odm-field">
                        <dt className="odm-label">{label}</dt><dd className="odm-value">{value}</dd>
                    </div>
                ))}
            </dl>}
            {(waybill || labelUrl) && <div className="odm-delivery-actions">
                {waybill && <Button size="sm" variant="secondary" disabled={preparingLabel} onClick={onDownloadLabel}>
                    {preparingLabel ? 'Preparing…' : 'Download shipping label'}
                </Button>}
                {labelUrl && <a href={labelUrl} target="_blank" rel="noopener noreferrer" className="odm-label-link">
                    <HugeiconsIcon icon={LinkSquare02Icon} size={14} strokeWidth={2} aria-hidden="true" /> Open label PDF
                </a>}
            </div>}
            {typeof syncError === 'string' && syncError && <div className="odm-sync-error" role="status">
                <div className="odm-sync-error-title">
                    <HugeiconsIcon icon={Alert02Icon} size={14} strokeWidth={2} /> {hasPincodeServiceabilityIssue(order) ? 'Pincode not serviceable' : 'Courier sync issue'}
                </div>
                {hasPincodeServiceabilityIssue(order)
                    ? <p>{pincodeServiceabilityNotice(order)}</p>
                    : <ul className="odm-sync-error-list">
                        {syncError.split('; ').map((issue, index) => <li key={index}>{issue}</li>)}
                    </ul>}
            </div>}
        </section>
    );
}

function linkedBrand() {
    if (typeof window === 'undefined') return 'all';
    const brandId = new URLSearchParams(window.location.search).get('brandId') || '';
    return /^[1-9]\d*$/.test(brandId) ? brandId : 'all';
}

const Orders = ({ initialTab } = {}) => {
    const queryClient = useQueryClient();
    const [orders, setOrders] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [filterValue, setFilterValue] = useState("");
    const [currentPage, setCurrentPage] = useState(1);
    const [itemsPerPage, setItemsPerPage] = useState(10);
    const [totalPages, setTotalPages] = useState(0);
    const [totalOrders, setTotalOrders] = useState(0);
    const [isViewModalOpen, setIsViewModalOpen] = useState(false);
    const [selectedOrder, setSelectedOrder] = useState(null);
    const [orderDetailLoading, setOrderDetailLoading] = useState(false);
    const [orderDetailError, setOrderDetailError] = useState(false);
    const [orderDetailRetry, setOrderDetailRetry] = useState(0);
    const [trackingBusy, setTrackingBusy] = useState(false);
    const [customBooking, setCustomBooking] = useState(null);
    const selectedOrderId = selectedOrder?.id;

    useEffect(() => {
        if (!isViewModalOpen || !selectedOrderId) return;
        let active = true;
        setOrderDetailLoading(true);
        setOrderDetailError(false);
        orderService.getOrderById(selectedOrderId).then((detail) => {
            if (!active) return;
            if (String(detail?.id) !== String(selectedOrderId)) throw new Error('Order details unavailable');
            setSelectedOrder((row) => ({
                ...row, ...detail,
                // The detail endpoint omits some fields that only the desk list provides.
                ShippingAddress: detail.ShippingAddress
                    ? { ...detail.ShippingAddress, ...row.ShippingAddress }
                    : row.ShippingAddress,
            }));
        }).catch(() => {
            if (active) setOrderDetailError(true);
        }).finally(() => {
            if (active) setOrderDetailLoading(false);
        });
        return () => { active = false; };
    }, [isViewModalOpen, selectedOrderId, orderDetailRetry]);
    const [paymentTypeFilter, setPaymentTypeFilter] = useState("all");
    const [statusFilter, setStatusFilter] = useState(() => parseTab(initialTab).tab || "to_confirm");
    // Problems desk opening filter ({ type, q }); `n` remounts it on each new link.
    const [deskPreset, setDeskPreset] = useState(() => ({ type: parseTab(initialTab).desk || 'all', q: '', n: 0 }));
    const openDesk = (type, q = '') => {
        setDeskPreset((p) => ({ type, q, n: p.n + 1 }));
        setStatusFilter('problems');
        setCurrentPage(1);
    };
    const [deskSnapshot, setDeskSnapshot] = useState(null);
    const [paymentStatusFilter, setPaymentStatusFilter] = useState("all");
    const [refundDueFilter, setRefundDueFilter] = useState(false);
    const [sortBy, setSortBy] = useState("createdAt");
    const [sortOrder, setSortOrder] = useState("desc");
    const [cancelPrompt, setCancelPrompt] = useState(null);
    const [confirmPrompt, setConfirmPrompt] = useState(null);
    const [bookingRetryPrompt, setBookingRetryPrompt] = useState(null);
    const [deletePrompt, setDeletePrompt] = useState(null);
    const [refundPrompt, setRefundPrompt] = useState(null);
    const [refunding, setRefunding] = useState(false);
    const [refundError, setRefundError] = useState("");
    const [rtoReceiptPrompt, setRtoReceiptPrompt] = useState(null);
    const [deliveryCall, setDeliveryCall] = useState(null);
    const [savingDeliveryCall, setSavingDeliveryCall] = useState(false);
    // Summary tiles — same numbers as Reports › Overview for the picked range
    // (last 30 days when no range is picked).
    // Undefined is the initial load. Null indicates unavailable figures.
    const [allOrdersStats, setAllOrdersStats] = useState(undefined);
    const [syncingOrders, setSyncingOrders] = useState(new Set());
    const [pickupOpen, setPickupOpen] = useState(false);
    const [manualOrderOpen, setManualOrderOpen] = useState(false);
    const [isAwbModalOpen, setIsAwbModalOpen] = useState(false);
    const [awbOrderId, setAwbOrderId] = useState(null);
    const [awbNumber, setAwbNumber] = useState('');
    const [courierName, setCourierName] = useState('');
    const [selectedOrders, setSelectedOrders] = useState(new Set());
    const [isDownloadingBulk, setIsDownloadingBulk] = useState(false);
    const [labelStats, setLabelStats] = useState({ totalLabels: 0, downloadedLabels: 0, pendingLabels: 0, downloadRate: 0 });
    const [statsStartDate, setStatsStartDate] = useState('');
    const [statsEndDate, setStatsEndDate] = useState('');
    const [brandFilter, setBrandFilter] = useState(linkedBrand);
    const [brands, setBrands] = useState([]);
    const deskCounts = deskSnapshot?.brand === brandFilter ? deskSnapshot.counts : {};
    const isRtoStage = RTO_STAGES.has(statusFilter);
    const [generatingLabel, setGeneratingLabel] = useState(new Set());
    const [highlightedRows, setHighlightedRows] = useState(new Set());
    // UI: analytics charts are collapsed by default so the orders table sits
    // near the top; live updates can be paused so the table never refreshes
    // under the admin while they work.
    const [liveUpdates, setLiveUpdates] = useState(() => {
        // Remember the admin's choice so pausing stays paused across visits.
        try { return localStorage.getItem('obz-orders-live') !== 'off'; } catch { return true; }
    });
    useEffect(() => {
        try { localStorage.setItem('obz-orders-live', liveUpdates ? 'on' : 'off'); } catch {}
    }, [liveUpdates]);
    const [filterOpen, setFilterOpen] = useState(false);
    // Shipping-address editor (fix wrong pincode/phone that blocks courier booking)
    const [editingAddress, setEditingAddress] = useState(false);
    const [savingAddress, setSavingAddress] = useState(false);
    const [addressForm, setAddressForm] = useState({});
    // Manual courier picker — opened directly or auto-opened when an
    // auto-sync comes back failed (no serviceable courier).

    // Deep-link from the home "Needs attention" inbox: it stashes a status in
    // sessionStorage before navigating here so the table lands pre-filtered.
    useEffect(() => {
        let hint;
        try { hint = sessionStorage.getItem('obz-orders-status'); } catch {}
        if (hint) {
            try { sessionStorage.removeItem('obz-orders-status'); } catch {}
            const t = parseTab(hint);
            if (t.desk) openDesk(t.desk); else setStatusFilter(t.tab);
        }
        // Search typed on the home page: open All with it filled in.
        let q = null;
        try { q = sessionStorage.getItem('obz-orders-search'); sessionStorage.removeItem('obz-orders-search'); } catch {}
        if (q) { setStatusFilter('all'); setFilterValue(q); }
    }, []);

    // Debounced search value — auto-cancels previous timer on every keystroke
    const [debouncedSearch, setDebouncedSearch] = useState("");
    const onManualOrderCreated = (order) => {
        setManualOrderOpen(false);
        setStatusFilter(order.payment_type?.toLowerCase() === 'cod' ? 'to_confirm' : 'to_ship');
        setBrandFilter(String(order.brand_id));
        setPaymentTypeFilter('all');
        setPaymentStatusFilter('all');
        setRefundDueFilter(false);
        setStatsStartDate('');
        setStatsEndDate('');
        setCurrentPage(1);
        setFilterValue(order.order_number);
        setDebouncedSearch(order.order_number);
        showSuccess('orderCreated', `Order #${order.order_number} created`);
    };
    useEffect(() => {
        const t = setTimeout(() => setDebouncedSearch(filterValue.trim()), 400);
        return () => clearTimeout(t);
    }, [filterValue]);

    // Drop stale responses when user types fast / changes filters quickly
    const requestIdRef = useRef(0);

    const fetchOrders = useCallback(async (page = currentPage, { silent = false, _attempt = 0 } = {}) => {
        const reqId = ++requestIdRef.current;
        if (statusFilter === 'problems') { setLoading(false); return; } // the Problems desk loads its own queue
        let willRetry = false;
        // Foreground fetches (page change, filter change, manual refresh) set
        // `loading`: the table shows skeleton rows only when it has no rows yet,
        // otherwise the current rows stay on screen (dimmed). We DON'T clear the visible rows — a transient network
        // blip on a cold backend would otherwise blank the whole table. The rows
        // are swapped only on a successful response; on failure the last-good rows
        // stay put behind the (dismissible) error. A *silent* fetch (the 30s
        // background poll) never touches the skeleton.
        if (!silent) { setError(null); setLoading(true); }
        try {
            const params = {
                page, limit: itemsPerPage,
                stage: DESK_STAGE_VALUES.has(statusFilter) ? statusFilter : undefined,
                status: !DESK_STAGE_VALUES.has(statusFilter) && statusFilter !== 'all' ? statusFilter : undefined,
                payment_type: paymentTypeFilter !== 'all' ? paymentTypeFilter : undefined,
                payment_status: paymentStatusFilter !== 'all' ? paymentStatusFilter : undefined,
                refund_due: refundDueFilter ? 1 : undefined,
                brand_id: brandFilter !== 'all' ? brandFilter : undefined,
                search: debouncedSearch || undefined,
                start_date: statsStartDate || undefined,
                end_date: statsEndDate || undefined,
                sort: sortBy, order: sortOrder
            };
            Object.keys(params).forEach(key => { if (params[key] === undefined) delete params[key]; });
            // forceRefresh=true bypasses the 3-min /api/orders cache so this
            // dashboard always shows live data after pagination, sync,
            // status refresh, cancel, etc.
            const data = await orderService.getAllOrders(params, null, true);
            // Ignore if a newer request has been issued
            if (reqId !== requestIdRef.current) return;
            const ordersList = data.orders || data.data || [];
            setOrders(ordersList);
            const totalOrdersCount = data.total || 0;
            setTotalPages(Math.ceil(totalOrdersCount / itemsPerPage));
            setTotalOrders(totalOrdersCount);
            setError(null);
        } catch (err) {
            if (reqId !== requestIdRef.current) return;
            // Transient network blips (cold backend boot, worker saturation) show
            // up as "Network Error" / timeout with no response. Silently auto-retry
            // once before surfacing anything, so a one-off hiccup self-heals.
            const isTransient = err?.message === 'Network Error' || err?.code === 'ECONNABORTED' || !err?.response;
            if (isTransient && _attempt < 1) {
                willRetry = true;
                setTimeout(() => {
                    if (reqId === requestIdRef.current) fetchOrders(page, { silent, _attempt: _attempt + 1 });
                }, 1500);
                return;
            }
            // A failed background poll must not wipe the table the admin is using.
            if (!silent) {
                const friendly = err?.message === 'Network Error'
                    ? "Couldn't reach the server — check your connection and try again. Your orders are safe."
                    : err?.code === 'ECONNABORTED'
                        ? 'The server took too long to respond. Please try again.'
                        : (err?.message || 'Failed to fetch orders');
                setError(friendly);
            }
        } finally {
            if (reqId === requestIdRef.current && !silent && !willRetry) setLoading(false);
        }
    }, [currentPage, itemsPerPage, statusFilter, paymentTypeFilter, paymentStatusFilter, refundDueFilter, brandFilter, debouncedSearch, statsStartDate, statsEndDate, sortBy, sortOrder]);

    // Live tab counts (refreshed with every list load).
    const deskRequest = useRef(0);
    const fetchDeskCounts = useCallback(async () => {
        const request = ++deskRequest.current;
        try {
            const [r, p] = await Promise.all([
                orderService.getDeskCounts(brandFilter),
                exceptionsService.list({ limit: 1, brandId: brandFilter !== 'all' ? brandFilter : undefined }).catch(() => null),
            ]);
            if (request === deskRequest.current) setDeskSnapshot({ brand: brandFilter, counts: { ...r?.counts, problems_total: p?.counts?.all } });
        } catch { /* counts are optional */ }
    }, [brandFilter]);
    useEffect(() => { fetchDeskCounts(); }, [fetchDeskCounts, orders]);

    const fetchAllOrdersForStats = useCallback(async () => {
        try {
            const r = await trafficReportService.getSalesSummary(
                statsStartDate || undefined, statsEndDate || undefined, brandFilter !== 'all' ? brandFilter : undefined);
            setAllOrdersStats(r?.summary || null);
        } catch { setAllOrdersStats(null); }
    }, [statsStartDate, statsEndDate, brandFilter]);

    const downloadInvoice = async (orderId, orderNumber) => {
        try {
            await orderService.downloadInvoice(orderId, orderNumber);
        } catch (error) {
            showError('invoiceFailed', error.message || error.error || 'Failed to download invoice');
        }
    };

    const handleVerifyRtoReceipt = async () => {
        try {
            const { verifiedAt } = await orderService.verifyRtoReceipt(rtoReceiptPrompt.id);
            const updateReceipt = (row) => row?.id === rtoReceiptPrompt.id
                ? { ...row, rto_receipt_verified_at: verifiedAt } : row;
            setOrders((rows) => rows.map(updateReceipt));
            setSelectedOrder(updateReceipt);
            setRtoReceiptPrompt(null);
            queryClient.invalidateQueries({ queryKey: ['dashboard', 'today'] });
            showSuccess('updated', 'Warehouse receipt verified.');
            if (statusFilter === 'rto_to_verify' && currentPage > 1) setCurrentPage(1);
            else fetchOrders(currentPage, { silent: true });
        } catch (error) {
            showError('updateFailed', error.message);
        }
    };

    const openDeliveryCall = (row) => setDeliveryCall({
        order: row, reason: '', requestId: null, error: '',
    });

    const saveDeliveryCall = async (event) => {
        event.preventDefault();
        const reason = deliveryCall?.reason.trim();
        if (!reason || savingDeliveryCall) return;
        const requestId = deliveryCall.requestId || crypto.randomUUID();
        setDeliveryCall((current) => ({ ...current, requestId, error: '' }));
        setSavingDeliveryCall(true);
        try {
            const call = await orderService.recordDeliveryCall(deliveryCall.order.id, reason, requestId);
            const updateCall = (row) => row?.id === deliveryCall.order.id
                ? { ...row, latest_delivery_call: call } : row;
            setOrders((rows) => rows.map(updateCall));
            setSelectedOrder(updateCall);
            setDeliveryCall(null);
            showSuccess('updated', 'Delivery call logged.');
            fetchOrders(currentPage, { silent: true });
        } catch (error) {
            setDeliveryCall((current) => ({ ...current, error: error.message || 'Could not save the delivery call.' }));
        } finally {
            setSavingDeliveryCall(false);
        }
    };

    const generateLabelForOrder = async (orderId) => {
        if (!orderId) return;
        if (generatingLabel.has(orderId)) return;
        try {
            setGeneratingLabel(prev => new Set(prev).add(orderId));
            const result = await orderService.generateManifest([orderId]);
            if (result.success) {
                showSuccess('labelGenerated', `Label generated successfully! Download will start automatically.`);
                highlightRow(orderId);
                if (result.data.labelUrl) {
                    window.open(result.data.labelUrl, '_blank');
                } else if (result.data.pdfUrl) {
                    window.open(result.data.pdfUrl, '_blank');
                }
                fetchOrders(currentPage, { silent: true });
            } else {
                showError('labelFailed', result.message || 'Failed to generate label');
            }
        } catch (error) {
            showError('labelFailed', error.message || 'Failed to generate label');
        } finally {
            setGeneratingLabel(prev => {
                const newSet = new Set(prev);
                newSet.delete(orderId);
                return newSet;
            });
        }
    };

    const syncSingleOrder = async (orderId, orderNumber, reviewedError) => {
        if (syncingOrders.has(orderId)) { showError('syncInProgress'); return; }
        try {
            setSyncingOrders(prev => new Set(prev).add(orderId));
            const result = reviewedError
                ? await orderService.recoverIThinkBooking(orderId, reviewedError)
                : await orderService.syncSingleOrderWithShipping(orderId);
            if (result.success) {
                if (reviewedError && result.bookingStatus) {
                    setOrders(prev => prev.map(row => row.id === orderId && !orderWaybill(row) &&
                        row.shipping_sync_error === reviewedError
                        ? { ...row, shipping_sync_error: result.bookingStatus }
                        : row));
                }
                showSuccess('orderSynced', result.message || `Booking requested for ${orderNumber}.`);
                fetchOrders(currentPage, { silent: true }); fetchAllOrdersForStats();
            } else { showError('syncFailed', result.message || 'Failed to sync order'); }
        } catch (error) { showError('syncFailed', error.message || error.error || 'Failed to sync order');
        } finally {
            setSyncingOrders(prev => { const s = new Set(prev); s.delete(orderId); return s; });
        }
    };

    const checkBooking = async (orderId) => {
        if (syncingOrders.has(orderId)) return;
        setSyncingOrders(prev => new Set(prev).add(orderId));
        try {
            const result = await orderService.checkIThinkBooking(orderId);
            if (!result.success) {
                showError('syncFailed', result.message || 'iThink could not verify an AWB.');
                return;
            }
            showSuccess('orderSynced', result.message);
            setSelectedOrder(prev => prev?.id === orderId ? {
                ...prev, status: result.status, shipping_waybill: result.waybill,
                shipping_sync_status: 'synced', shipping_sync_error: null,
            } : prev);
            fetchOrders(currentPage, { silent: true });
            fetchAllOrdersForStats();
        } catch (error) {
            showError('syncFailed', error.message || 'Could not check iThink for an AWB.');
        } finally {
            setSyncingOrders(prev => {
                const updated = new Set(prev);
                updated.delete(orderId);
                return updated;
            });
        }
    };

    const refreshAwb = async (order) => {
        if (trackingBusy) return;
        setTrackingBusy(true);
        try {
            const result = await orderService.refreshOrderTracking(order.id);
            setSelectedOrder((previous) => previous?.id === order.id
                ? { ...previous, status: result.status, shipping_last_synced_at: result.checkedAt }
                : previous);
            showSuccess('orderSynced', result.statusChanged ? 'Courier status updated.' : 'Courier checked. Status unchanged.');
            fetchOrders(currentPage, { silent: true });
        } catch (error) {
            showError('syncFailed', error.response?.data?.message || 'Could not refresh this AWB.');
        } finally {
            setTrackingBusy(false);
        }
    };

    const loadCustomBooking = async (order) => {
        setCustomBooking({ orderId: order.id, loading: true, couriers: [] });
        try {
            const response = await orderService.getAvailableCouriers(order.id);
            const couriers = response.couriers || [];
            setCustomBooking({ orderId: order.id, couriers, selected: '', confirmed: false });
        } catch (error) {
            setCustomBooking({ orderId: order.id, couriers: [], error: error.message || 'Could not load couriers.' });
        }
    };

    const submitCustomBooking = async (order, booking) => {
        const choice = booking.couriers[Number(booking.selected)];
        if (booking.selected === '' || !choice?.logistics || booking.busy) return;
        const courier = { logistics: choice.logistics, s_type: choice.s_type || 'surface' };
        const reviewRequired = rowState(order).bookingNeedsReview;
        if (reviewRequired && !booking.confirmed) return;
        setCustomBooking({ ...booking, busy: true });
        try {
            const result = reviewRequired
                ? await orderService.recoverIThinkBooking(order.id, order.shipping_sync_error, courier)
                : await orderService.syncOrderWithCourier(order.id, courier);
            if (!result.success) throw new Error(result.message || 'Could not queue the booking.');
            showSuccess('orderSynced', result.message);
            setCustomBooking(null);
            setOrderDetailRetry((count) => count + 1);
            fetchOrders(currentPage, { silent: true });
        } catch (error) {
            setCustomBooking({ ...booking, busy: false, error: error.message || 'Could not queue the booking.' });
        }
    };

    const cancelOrder = (orderId, orderNumber) => {
        setCancelPrompt({ orderId, orderNumber });
    };

    const confirmOrder = (orderId, orderNumber) => {
        setConfirmPrompt({ orderId, orderNumber });
    };

    const handleConfirmOrder = async () => {
        const { orderId, orderNumber } = confirmPrompt;
        setConfirmPrompt(null);
        try {
            const result = await orderService.confirmOrder(orderId);
            if (result.success) {
                showSuccess('orderConfirmed', `Order ${orderNumber} confirmed — booking courier…`);
                highlightRow(orderId);
                // Refresh orders + stats to reflect the new status — silent so the
                // table doesn't blank to a skeleton while confirming.
                await fetchOrders(currentPage, { silent: true });
                await fetchAllOrdersForStats();
                // Confirm now also BOOKS the courier (best available) in one step —
                // the old standalone "Sync" button is gone. syncSingleOrder runs its
                // own refresh + toasts and is non-fatal: if booking fails (e.g. no
                // serviceable courier) the order stays confirmed and a "Pending Sync"
                // retry button appears on the row.
                await syncSingleOrder(orderId, orderNumber);
            }
            else { showError('saveFailed', result.message || 'Failed to confirm order'); }
        } catch (error) { showError('saveFailed', error.message || 'Failed to confirm order'); }
    };

    const handleCancelConfirm = async (reason) => {
        // The backend rejects reasons shorter than 5 characters — catch it here
        // and keep the prompt open so the admin can fix it.
        if (String(reason || '').trim().length < 5) {
            showError('cancelReasonShort', 'Please enter a cancellation reason of at least 5 characters.');
            return;
        }
        const { orderId, orderNumber } = cancelPrompt;
        setCancelPrompt(null);
        try {
            const result = await orderService.adminCancelOrder(orderId, reason);
            if (result.success) {
                showSuccess('orderCancelled', `Order ${orderNumber} cancelled successfully`);
                highlightRow(orderId);
                fetchOrders(currentPage, { silent: true });
                fetchAllOrdersForStats();
            }
            else { showError('saveFailed', result.message || 'Failed to cancel order'); }
        } catch (error) { showError('saveFailed', error.message || error.error || 'Failed to cancel order'); }
    };

    const refundOrder = (order) => {
        const maximum = Math.max(0, Math.round((Number(order.final_amount ?? getOrderTotal(order)) - Number(order.refunded_amount || 0)) * 100) / 100);
        setRefundError("");
        setRefundPrompt({ orderId: order.id, orderNumber: order.order_number, maximum, amount: maximum > 0 ? maximum.toFixed(2) : "" });
    };

    const handleRefundConfirm = async () => {
        if (!refundPrompt || refunding || !validRefundAmount(refundPrompt.amount, refundPrompt.maximum)) return;
        const { orderId, amount, maximum } = refundPrompt;
        setRefunding(true);
        setRefundError("");
        try {
            const result = await orderService.refundOrder(orderId, undefined, amount.trim(), maximum);
            if (!result.success) throw new Error(result.message || 'Failed to process refund');
            setRefundPrompt(null);
            showSuccess('orderRefunded', result.message);
            highlightRow(orderId);
            fetchOrders(currentPage, { silent: true });
            fetchAllOrdersForStats();
        } catch (error) {
            setRefundError(error.message || error.error || 'Failed to process refund');
        } finally { setRefunding(false); }
    };

    const deleteOrder = (orderId, orderNumber) => {
        setDeletePrompt({ orderId, orderNumber });
    };

    const handleDeleteConfirm = async () => {
        const { orderId, orderNumber } = deletePrompt;
        setDeletePrompt(null);
        try {
            const result = await orderService.adminDeleteOrder(orderId);
            if (result?.success !== false) {
                showSuccess('orderDeleted', `Order ${orderNumber} deleted`);
                fetchOrders(currentPage, { silent: true });
                fetchAllOrdersForStats();
            } else {
                showError('saveFailed', result.message || 'Failed to delete order');
            }
        } catch (error) {
            showError('saveFailed', error.message || error.error || 'Failed to delete order');
        }
    };

    const handleAwbUpdate = (orderId, currentAwb, currentCourier) => {
        setAwbOrderId(orderId); setAwbNumber(currentAwb || ''); setCourierName(currentCourier || ''); setIsAwbModalOpen(true);
    };

    const submitAwbUpdate = async () => {
        if (!awbNumber.trim()) { showError('fieldRequired', 'Please enter AWB number'); return; }
        try {
            await orderService.updateAwbNumber(awbOrderId, { awb_number: awbNumber.trim(), courier_name: courierName.trim() || 'Manual Entry' });
            showSuccess('awbUpdated', 'AWB number updated successfully!');
            highlightRow(awbOrderId);
            setIsAwbModalOpen(false); setAwbNumber(''); setCourierName(''); setAwbOrderId(null);
            fetchOrders(currentPage);
        } catch (error) { showError('updateFailed', error.message || 'Failed to update AWB number'); }
    };

    // ── Shipping-address edit (fix pincode/phone/etc. that blocks shipping) ──
    const buildAddressForm = (order) => {
        const a = order?.ShippingAddress || {};
        return {
            full_name: a.full_name || '', phone: a.phone || '', address: a.address || '',
            landmark: a.landmark || '', city: a.city || '', state: a.state || '',
            pincode: a.pincode || '', country: a.country || 'India',
        };
    };
    const startEditAddress = () => {
        setAddressForm(buildAddressForm(selectedOrder));
        setEditingAddress(true);
    };
    const openOrderDetails = (row) => {
        setSelectedOrder(row);
        setEditingAddress(false);
        setOrderDetailError(false);
        setIsViewModalOpen(true);
    };
    // Open the order panel straight into the address editor (row action).
    const openAddressEditor = (row) => {
        if (!row.ShippingAddress) { showError('updateFailed', 'This order has no shipping address to edit'); return; }
        setSelectedOrder(row);
        setAddressForm(buildAddressForm(row));
        setEditingAddress(true);
        setIsViewModalOpen(true);
    };

    const saveAddress = async () => {
        if (!/^\d{6}$/.test(String(addressForm.pincode || '').trim())) {
            showError('fieldRequired', 'Pincode must be 6 digits'); return;
        }
        setSavingAddress(true);
        try {
            const res = await orderService.updateOrderAddress(selectedOrder.id, addressForm);
            const updated = res?.address || { ...selectedOrder.ShippingAddress, ...addressForm };
            // Reflect the change in the open detail panel immediately.
            setSelectedOrder(prev => prev ? { ...prev, ShippingAddress: { ...prev.ShippingAddress, ...updated } } : prev);
            setEditingAddress(false);
            showSuccess('addressUpdated', res?.message || 'Shipping address updated. Re-sync to re-check serviceability.');
            highlightRow(selectedOrder.id);
            fetchOrders(currentPage);
        } catch (error) {
            showError('updateFailed', error.message || 'Failed to update address');
        } finally {
            setSavingAddress(false);
        }
    };

    const fetchLabelStats = useCallback(async () => {
        try {
            const stats = await orderService.getLabelDownloadStats();
            setLabelStats(stats.stats || { totalLabels: 0, downloadedLabels: 0, pendingLabels: 0, downloadRate: 0 });
        } catch (error) {}
    }, []);

    const handleLabelDownload = async (orderId, labelUrl) => {
        try {
            window.open(labelUrl, '_blank');
            await orderService.markLabelDownloaded(orderId);
            fetchOrders(currentPage); fetchLabelStats();
            showSuccess('exported', 'Label opened successfully!');
        } catch (error) {}
    };

    const selectedRows = orders.filter((o) => selectedOrders.has(o.id));
    const selectedWithLabel = selectedRows.filter((o) => o.shipping_label_url);
    const selectedToConfirm = selectedRows.filter((o) => ['awaiting_confirmation', 'pending'].includes((o.status || '').toLowerCase()));
    const [bulkConfirming, setBulkConfirming] = useState(false);
    const handleBulkConfirm = async () => {
        if (!selectedToConfirm.length) return;
        setBulkConfirming(true);
        let ok = 0; const failed = [];
        for (const o of selectedToConfirm) {
            try {
                const r = await orderService.confirmOrder(o.id);
                if (r?.success === false) failed.push(o.order_number); else ok++;
            } catch { failed.push(o.order_number); }
        }
        setBulkConfirming(false);
        if (ok) showSuccess('orderConfirmed', `Confirmed ${ok} order${ok === 1 ? '' : 's'} — courier booking started.`);
        if (failed.length) showError('confirmFailed', `Couldn't confirm ${failed.join(', ')}`);
        setSelectedOrders(new Set()); fetchOrders(currentPage, { silent: true }); fetchDeskCounts(); fetchAllOrdersForStats();
    };

    const handleBulkDownload = async () => {
        if (selectedWithLabel.length === 0) { showError('fieldRequired', 'None of the selected orders has a label yet'); return; }
        setIsDownloadingBulk(true);
        try {
            await orderService.bulkDownloadLabels(selectedWithLabel.map((o) => o.id));
            showSuccess('exported', `Downloaded ${selectedWithLabel.length} labels.`);
            setSelectedOrders(new Set()); fetchOrders(currentPage); fetchLabelStats();
        } catch (error) { showError('exportFailed', error.message || 'Failed to download labels');
        } finally { setIsDownloadingBulk(false); }
    };

    // ── One-shot init: stats panel + label stats (orders fetched by effects below) ──
    useEffect(() => {
        fetchAllOrdersForStats();
        fetchLabelStats();
        brandService.getAllBrands(true).then(r => { if (r.success) setBrands(r.data || []); }).catch(() => {});
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    // Real-time polling for label status (every 60 seconds) — only while
    // "Live" is on. The refresh is silent (keeps the current rows visible
    // instead of blanking the table to a skeleton), and the admin can pause
    // it entirely with the Live toggle so nothing moves under them.
    useEffect(() => {
        if (!liveUpdates) return;
        const timer = setInterval(() => {
            fetchLabelStats();
            if (!loading) fetchOrders(currentPage, { silent: true });
        }, 60000);
        return () => clearInterval(timer);
    }, [currentPage, loading, liveUpdates, fetchLabelStats, fetchOrders]);

    const hasActiveBookingRetry = orders.some(row => !orderWaybill(row) && bookingRecoveryStatus(row.shipping_sync_error)?.active);
    useEffect(() => {
        if (!liveUpdates || loading || !hasActiveBookingRetry) return;
        const timer = setInterval(() => {
            if (!document.hidden) fetchOrders(currentPage, { silent: true });
        }, 4000);
        return () => clearInterval(timer);
    }, [currentPage, loading, liveUpdates, hasActiveBookingRetry, fetchOrders]);

    const orderRefreshPending = useRef(false);
    useEffect(() => {
        if (!liveUpdates || statusFilter === 'problems') return;
        let timer;
        const refresh = () => {
            orderRefreshPending.current = true;
            if (loading) return;
            clearTimeout(timer);
            timer = setTimeout(() => {
                orderRefreshPending.current = false;
                fetchOrders(currentPage, { silent: true });
                fetchDeskCounts();
            }, 150);
        };
        const onOrder = (event) => {
            if (brandFilter === 'all' || !event.detail?.brandId || String(event.detail.brandId) === String(brandFilter)) refresh();
        };
        window.addEventListener('dashboard-order-created', onOrder);
        if (orderRefreshPending.current && !loading) refresh();
        return () => { clearTimeout(timer); window.removeEventListener('dashboard-order-created', onOrder); };
    }, [brandFilter, currentPage, fetchDeskCounts, fetchOrders, liveUpdates, loading, statusFilter]);

    // Stats panel re-fetches when its date range changes
    useEffect(() => { fetchAllOrdersForStats(); }, [fetchAllOrdersForStats]);

    // Reset to page 1 whenever any filter (other than the page itself) changes,
    // so users don't get stuck on an out-of-range page after narrowing results.
    useEffect(() => {
        setCurrentPage(1);
    }, [statusFilter, paymentTypeFilter, paymentStatusFilter, refundDueFilter, brandFilter, sortBy, sortOrder, itemsPerPage, debouncedSearch, statsStartDate, statsEndDate]);

    // A selection only makes sense on the page/tab it was made on.
    useEffect(() => { setSelectedOrders(new Set()); }, [statusFilter, currentPage, debouncedSearch]);

    // Single source of truth for fetching the orders list.
    // fetchOrders depends on every filter, so this effect re-runs whenever any of them change.
    // The Problems tab shows its own queue — only its tab count needs a refresh.
    useEffect(() => {
        if (statusFilter === 'problems') { ++requestIdRef.current; setLoading(false); fetchDeskCounts(); return; }
        fetchOrders(currentPage);
    }, [fetchOrders, currentPage]); // eslint-disable-line react-hooks/exhaustive-deps

    const handleSearchChange = (e) => setFilterValue(e.target.value);

    const highlightRow = (orderId) => {
        setHighlightedRows(prev => new Set(prev).add(orderId));
        setTimeout(() => {
            setHighlightedRows(prev => {
                const newSet = new Set(prev);
                newSet.delete(orderId);
                return newSet;
            });
        }, 2500);
    };

    const formatDate = (dateString) => {
        const d = new Date(dateString);
        const date = d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
        const time = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
        return <span className="date-time-cell"><span className="date-part">{date}</span><span className="time-part">{time}</span></span>;
    };
    const formatCurrency = (amount) => `₹${parseFloat(amount || 0).toFixed(2)}`;
    // Default to empty array when an order has no OrderItems shipped from
    // the API — otherwise the .reduce throws and the view modal silently
    // unmounts (looks like the View button "isn't working").
    const calculateOrderSubtotal = (orderItems = []) =>
      (orderItems || []).reduce((sum, item) => sum + parseFloat(item.subtotal || 0), 0);
    const calculateOrderTotal = (subtotal, shippingFee, discountAmount) => Math.max(0, subtotal - parseFloat(discountAmount || 0) + parseFloat(shippingFee || 0));
    const getOrderTotal = (order) => {
        if (!order || !order.OrderItems || order.OrderItems.length === 0) return parseFloat(order.final_amount || 0);
        return calculateOrderTotal(calculateOrderSubtotal(order.OrderItems), order.shipping_fee || 0, order.discount_amount || 0);
    };
    const getPaymentStatusDisplay = (order) => {
        if (order.refund_awaiting_provider) return 'Refund processing';
        const status = String(order.payment_status || '').toLowerCase();
        if (String(order.payment_type || '').toLowerCase() === 'cod') {
            if (status === 'paid') return 'Collected';
            if (status === 'pending') return 'To collect';
            if (['failed', 'cancelled'].includes(status)) return 'Not collected';
        }
        return ({ pending: 'Pending', paid: 'Paid', failed: 'Failed', refunded: 'Refunded', partial_refund: 'Part refunded', cancelled: 'Cancelled', refund_pending: 'Refund due' })[status] || 'Unknown';
    };
    const getPaymentStatusClass = (order) => ({ pending: 'pending', paid: 'paid', failed: 'failed', refunded: 'refunded', partial_refund: 'refunded', cancelled: 'cancelled', refund_pending: 'refund-pending' }[order.payment_status?.toLowerCase()] || 'unknown');
    const formatPaymentType = (paymentType) => {
        const type = String(paymentType || '').toLowerCase();
        if (type === 'cod') return 'COD';
        // Empty happens on older prepaid orders whose type was saved as an invalid
        // enum ('prepaid') and stored as '' — a COD order is always saved as 'cod',
        // so anything non-COD (incl. empty) is a prepaid order.
        if (!type || ['credit_card','debit_card','upi','wallet','razorpay','prepaid'].includes(type)) return 'Pre-paid';
        return type.toUpperCase();
    };

    const indexOfFirstItem = (currentPage - 1) * itemsPerPage;
    const currentItemsWithSN = orders.map((item, idx) => ({ ...item, serial_number: indexOfFirstItem + idx + 1 }));

    // ── Order Desk table ────────────────────────────────────────────────────
    // One row = the whole order: who, money, pipeline stage, shipment + label,
    // the last WhatsApp message with this customer, the one thing that needs
    // doing, and a single contextual primary action (the rest sit in ⋯).
    const TONE = {
        ok: ['var(--ds-color-success-bg)', 'var(--ds-color-success)'],
        info: ['var(--ds-color-info-bg)', 'var(--ds-color-info)'],
        warn: ['var(--ds-color-warn-bg)', 'var(--ds-color-warn)'],
        bad: ['var(--ds-color-danger-bg)', 'var(--ds-color-danger)'],
        violet: ['var(--ds-color-accent2-bg)', 'var(--ds-color-accent2)'],
    };
    const Pill = ({ tone = 'info', children, title }) => (
        <span title={title} style={{ display: 'inline-block', background: TONE[tone][0], color: TONE[tone][1], padding: '2px 8px', borderRadius: 999, fontSize: '.7rem', fontWeight: 700, whiteSpace: 'nowrap' }}>{children}</span>
    );
    const muted = { color: 'var(--ds-color-text-muted)', fontSize: '.76rem', lineHeight: 1.35 };
    const ageHours = (d) => Math.floor((Date.now() - new Date(d).getTime()) / 3600000);
    const shortWhen = (d) => {
        if (!d) return '';
        const t = new Date(d);
        const sameDay = t.toDateString() === new Date().toDateString();
        return sameDay
            ? t.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
            : t.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) + ' ' + t.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    };
    const openChat = (conversationId) => {
        try { sessionStorage.setItem('obz-wa-open', String(conversationId)); } catch { /* storage blocked */ }
        window.history.pushState({}, '', '/dashboard/whatsapp-chat');
        window.dispatchEvent(new PopStateEvent('popstate'));
    };
    const customerName = (row) => String(row.ShippingAddress?.full_name || row.User?.username
        || [row.GuestUser?.firstName, row.GuestUser?.lastName].filter(Boolean).join(' ') || 'Guest')
        .replace(/\s*\(\+?[\d\s-]{6,}\)\s*$/, '').trim();

    // Everything the row needs to decide its pill, issue and primary action.
    const rowState = (row) => {
        const st = (row.status || '').toLowerCase();
        const pmt = (row.payment_status || '').toLowerCase();
        const isPrepaid = (row.payment_type || '').toLowerCase() !== 'cod';
        const waybill = orderWaybill(row);
        const syncError = orderBookingError(row);
        const stockShortage = st === 'exception' && String(row.notes || '').includes('Inventory shortage — review before shipping');
        const canConfirm = stockShortage || ['awaiting_confirmation', 'pending'].includes(st);
        const isFinal = ['delivered', 'cancelled', 'order cancelled'].includes(st);
        const pendingSync = !waybill && !isFinal && !canConfirm && !['rto', 'rto delivered', 'returned_rto', 'return_initiated'].includes(st);
        const canCancel = stockShortage || ['awaiting_confirmation', 'pending', 'confirmed', 'processing', 'booked'].includes(st);
        const refundableStatus = ['cancelled', 'order cancelled', 'returned_rto', 'rto delivered'].includes(st);
        const canRefund = isPrepaid && refundableStatus && !row.refund_awaiting_provider && ['paid', 'refund_pending', 'partial_refund'].includes(pmt);
        const rtoReceived = Number(row.rto_receipt_eligible) === 1;
        const needsRtoVerification = rtoReceived && !row.rto_receipt_verified_at;
        const recovery = bookingRecoveryStatus(row.shipping_sync_error);
        const bookingNeedsReview = pendingSync && needsIThinkBookingReview(row.shipping_sync_error || row.Shipment?.sync_error);
        const canRetryReviewedBooking = bookingNeedsReview && ['confirmed', 'processing'].includes(st) &&
            row.shipping_sync_status === 'failed' && needsIThinkBookingReview(row.shipping_sync_error) &&
            !row.tracking_number && !row.Shipment?.tracking_number && !recovery?.active &&
            !/^iThink issued AWB /i.test(recovery?.reason || row.shipping_sync_error);
        const ndr = row.ndr_case;
        const ret = row.open_return;
        const wa = row.last_whatsapp;

        let issue = null;
        if (stockShortage) issue = { tone: 'warn', tag: 'Inventory', text: 'Replenish stock and confirm the order before shipping.' };
        else if (needsRtoVerification) issue = { tone: 'warn', tag: 'Verify receipt', text: 'Courier marked delivered back. Check the parcel and AWB.' };
        else if (bookingNeedsReview) issue = {
            tone: recovery?.active ? 'info' : 'warn',
            tag: recovery?.active ? 'Booking retry' : isPincodeServiceabilityIssue(syncError) ? 'Not serviceable' : 'Booking review',
            text: isPincodeServiceabilityIssue(syncError) ? pincodeServiceabilityNotice(row) : syncError,
        };
        else if (syncError && pendingSync) issue = isPincodeServiceabilityIssue(syncError)
            ? { tone: 'warn', tag: 'Not serviceable', text: pincodeServiceabilityNotice(row) }
            : { tone: 'bad', tag: 'Booking', text: `Booking failed: ${syncError}` };
        else if (ndr) {
            const a = ndr.customer_action;
            issue = a === 'reattempt' ? { tone: 'info', tag: 'NDR', text: `Customer chose deliver again${ndr.reattempt_date ? ` (${ndr.reattempt_date})` : ''}` }
                : a === 'new_address' ? { tone: 'bad', tag: 'NDR', text: `New address sent: ${ndr.new_address || '—'}` }
                : a === 'cancel' ? { tone: 'bad', tag: 'NDR', text: 'Customer wants to cancel — RTO it' }
                : { tone: 'bad', tag: 'NDR', text: `Delivery failed${ndr.reason ? `: ${ndr.reason}` : ''} — waiting for the customer` };
        } else if (row.refund_awaiting_provider) {
            issue = { tone: 'info', tag: 'Refund processing', text: 'Awaiting payment provider confirmation.' };
        } else if (ret) {
            issue = { tone: 'violet', tag: 'Return', text: ret.status === 'received'
                ? `${ret.return_number} received — enter the refund amount`
                : `${ret.return_number}: ${String(ret.status).replace(/_/g, ' ')}${ret.is_cod ? ' · COD (UPI refund)' : ''}` };
        } else if (canRefund) {
            issue = { tone: 'bad', tag: 'Refund', text: pmt === 'refund_pending' ? 'Refund pending — retry it' : 'Refund owed to the customer' };
        } else if (canConfirm && ageHours(row.createdAt) >= 24) {
            issue = { tone: 'warn', tag: 'Call', text: `Waiting ${ageHours(row.createdAt)} h — call the customer, then confirm or cancel` };
        } else if (st === 'rto') {
            issue = { tone: 'warn', tag: 'RTO', text: 'Returning to warehouse' };
        } else if (wa && wa.direction === 'inbound' && wa.unread > 0) {
            issue = { tone: 'info', tag: 'Reply', text: 'Unread WhatsApp reply' };
        }

        // The one button that moves this order forward.
        let primary = { label: 'View', onClick: () => openOrderDetails(row) };
        if (needsRtoVerification) primary = { label: 'Verify receipt', onClick: () => setRtoReceiptPrompt(row) };
        else if (canConfirm) primary = { label: 'Confirm', onClick: () => confirmOrder(row.id, row.order_number) };
        else if (st === 'out for delivery' && statusFilter === 'out_for_delivery') {
            primary = { label: 'Log call', onClick: () => openDeliveryCall(row) };
        }
        else if (pendingSync && (recovery?.active || syncingOrders.has(row.id))) primary = {
            label: recovery?.active ? (recovery.stage === 'queued' ? 'Retry queued…' : 'Retry in progress…') : 'Booking…',
            disabled: true,
        };
        else if (bookingNeedsReview || (pendingSync && isPincodeServiceabilityIssue(syncError))) primary = {
            label: bookingNeedsReview ? 'Review booking' : 'Custom booking',
            onClick: () => openOrderDetails(row),
        };
        else if (pendingSync) primary = {
            label: row.shipping_sync_status === 'failed' && syncError ? 'Retry booking' : 'Book now',
            onClick: () => syncSingleOrder(row.id, row.order_number),
        };
        else if (ndr) primary = { label: 'Resolve NDR', onClick: () => openDesk('ndr', row.order_number) };
        else if (ret) primary = { label: ret.status === 'received' && !row.refund_awaiting_provider ? 'Refund' : 'Open return', onClick: () => openDesk(ret.status === 'received' ? 'refund' : 'return', row.order_number) };
        else if (canRefund) primary = { label: pmt === 'refund_pending' ? 'Retry refund' : 'Refund', onClick: () => refundOrder(row) };
        else if (waybill && !row.shipping_label_url && !isFinal && !rtoReceived && st !== 'rto') primary = { label: generatingLabel.has(row.id) ? 'Getting…' : 'Get label', disabled: generatingLabel.has(row.id), onClick: () => generateLabelForOrder(row.id) };
        else if (st === 'delivered') primary = { label: 'Invoice', onClick: () => downloadInvoice(row.id, row.order_number) };

        return { bookingNeedsReview, canRetryReviewedBooking, st, pmt, isPrepaid, waybill, syncError, canConfirm, pendingSync, canCancel, canRefund, issue, primary, wa };
    };

    const columns = [
        {
            header: 'Order',
            cell: (row) => {
                const s = rowState(row);
                const h = ageHours(row.createdAt);
                return (
                    <div style={{ display: 'grid', gap: 2 }}>
                        <button type="button" className="ord-order-link" onClick={() => openOrderDetails(row)}
                            aria-label={`View order ${row.order_number}`}>{row.order_number}</button>
                        <span style={muted}>
                            {row.Brand?.display_name || row.Brand?.name || '—'} · {shortWhen(row.createdAt)}
                            {s.canConfirm && h >= 1 && <b style={{ color: h >= 24 ? 'var(--ds-color-danger)' : 'var(--ds-color-warn)' }}> · {h} h</b>}
                        </span>
                    </div>
                );
            },
            width: '150px',
        },
        {
            header: 'Customer',
            cell: (row) => (
                <div style={{ display: 'grid', gap: 2, alignItems: 'start' }}>
                    <button type="button" title="Open customer profile"
                        onClick={(e) => {
                            e.stopPropagation();
                            const phone = row.ShippingAddress?.phone || row.GuestUser?.phone;
                            const sel = row.user_id ? { kind: 'user', id: row.user_id }
                                : row.guest_user_id ? { kind: 'guest', id: row.guest_user_id }
                                : phone ? { kind: 'phone', phone } : null;
                            if (!sel) return;
                            try { sessionStorage.setItem('obz-customer', JSON.stringify(sel)); } catch { /* storage blocked */ }
                            window.history.pushState({}, '', '/dashboard/customer');
                            window.dispatchEvent(new PopStateEvent('popstate'));
                        }}
                        style={{ lineHeight: 1.25, wordBreak: 'break-word', background: 'none', border: 0, padding: 0, font: 'inherit', color: 'inherit', textAlign: 'left', cursor: 'pointer', textDecoration: 'underline', textDecorationColor: 'var(--ds-color-border)', textUnderlineOffset: 3 }}>
                        {customerName(row)}
                    </button>
                    <span style={muted}>{[row.ShippingAddress?.phone || row.GuestUser?.phone, row.ShippingAddress?.city].filter(Boolean).join(' · ') || '—'}</span>
                    {row.rto_risk_level && (
                        <span className={`rto-badge rto-${row.rto_risk_level.toLowerCase()}`} style={{ justifySelf: 'start' }}>
                            <span className="rto-dot" />
                            <span className="rto-level">{row.rto_risk_level}</span>
                            {row.rto_risk_score != null && <span className="rto-score">{row.rto_risk_score}</span>}
                        </span>
                    )}
                </div>
            ),
            width: '160px',
        },
        {
            header: 'Payment',
            cell: (row) => {
                const label = formatPaymentType(row.payment_type);
                return (
                    <div style={{ display: 'grid', gap: 3, justifyItems: 'start' }}>
                        <b style={{ whiteSpace: 'nowrap' }}>{formatCurrency(getOrderTotal(row))}</b>
                        <span style={muted}>{label} · {getPaymentStatusDisplay(row)}</span>
                        {label === 'COD' && row.cod_address_confirmed && (
                            <span title="Customer confirmed their address on WhatsApp"
                                style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 10, fontWeight: 700, color: 'var(--ds-color-success)', background: 'var(--ds-color-success-bg)', padding: '2px 7px', borderRadius: 20, whiteSpace: 'nowrap' }}>
                                <HugeiconsIcon icon={WhatsappIcon} size={11} strokeWidth={2} /> address ok
                            </span>
                        )}
                    </div>
                );
            },
            width: '110px',
        },
        {
            header: 'Stage',
            cell: (row) => (
                <div className="ord-stage">
                    <OrderStatusBadge status={displayedStage(row)} />
                    {row.rto_receipt_verified_at && <Pill tone="ok" title={shortWhen(row.rto_receipt_verified_at)}>Receipt verified</Pill>}
                </div>
            ),
            width: '130px',
        },
        {
            header: 'Shipment & label',
            cell: (row) => {
                const s = rowState(row);
                const courier = row.Shipment?.courier_name || row.courier_name;
                if (!s.waybill && !s.pendingSync && !s.canConfirm) return <span style={muted}>—</span>;
                if (s.canConfirm) return <span style={muted}>Books when confirmed</span>;
                if (!s.waybill) {
                    return s.syncError
                        ? <div style={{ display: 'grid', gap: 3, justifyItems: 'start' }}>
                            <Pill tone={isPincodeServiceabilityIssue(s.syncError) ? 'warn' : 'bad'}>
                                {isPincodeServiceabilityIssue(s.syncError) ? 'Not serviceable' : 'Booking failed'}
                            </Pill>
                            {!isPincodeServiceabilityIssue(s.syncError) && <span style={{ ...muted, maxWidth: 180 }}>{s.syncError}</span>}
                        </div>
                        : <div style={{ display: 'grid', gap: 3, justifyItems: 'start' }}><ShipmentStatusBadge status={row.Shipment?.sync_status || row.shipping_sync_status || 'pending'} syncError={s.syncError} /><span style={muted}>Not booked yet</span></div>;
                }
                return (
                    <div style={{ display: 'grid', gap: 2, justifyItems: 'start' }}>
                        <span style={{ fontFamily: 'var(--ds-font-mono)', fontSize: '.76rem', whiteSpace: 'nowrap' }}>{s.waybill}</span>
                        {courier && <span style={muted}>{courier}</span>}
                        {row.shipping_label_url ? (
                            <BoardButton variant="secondary" wrapLabel={false} type="button" className="order-sync-main-btn order-sync-main-btn--ghost" style={{ padding: '3px 8px', fontSize: '.74rem', marginTop: 3 }}
                                onClick={(e) => { e.stopPropagation(); handleLabelDownload(row.id, row.shipping_label_url); }}
                                title={row.label_downloaded ? 'Label already downloaded — download again' : 'Download the shipping label'}>
                                <HugeiconsIcon icon={Download04Icon} size={13} strokeWidth={2} /> Label{row.label_downloaded ? ' ✓' : ''}
                            </BoardButton>
                        ) : !['delivered', 'cancelled', 'order cancelled'].includes(s.st) && (
                            <BoardButton variant="secondary" wrapLabel={false} type="button" className="order-sync-main-btn order-sync-main-btn--ghost" style={{ padding: '3px 8px', fontSize: '.74rem', marginTop: 3 }}
                                disabled={generatingLabel.has(row.id)}
                                onClick={(e) => { e.stopPropagation(); generateLabelForOrder(row.id); }}>
                                {generatingLabel.has(row.id) ? 'Getting…' : 'Get label'}
                            </BoardButton>
                        )}
                    </div>
                );
            },
            width: '150px',
        },
        {
            header: 'Last WhatsApp',
            cell: (row) => {
                const wa = row.last_whatsapp;
                if (!wa) return <span style={muted}>No chat yet</span>;
                const inbound = wa.direction === 'inbound';
                return (
                    <button type="button" onClick={(e) => { e.stopPropagation(); openChat(wa.conversation_id); }}
                        title="Open this chat" style={{ all: 'unset', cursor: 'pointer', display: 'grid', gap: 2, maxWidth: 220 }}>
                        <span style={{
                            fontSize: '.76rem', padding: '4px 8px', borderRadius: 9, lineHeight: 1.35,
                            background: inbound ? 'var(--ds-color-success-bg)' : 'var(--ds-color-surface-soft)',
                            border: `1px solid ${inbound ? 'transparent' : 'var(--ds-color-border)'}`, color: 'var(--ds-color-text)',
                            overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
                        }}>
                            {inbound ? '↩ ' : ''}{wa.text || `[${wa.type || 'message'}]`}
                        </span>
                        <span style={{ ...muted, fontSize: '.7rem', display: 'flex', gap: 5, alignItems: 'center' }}>
                            {wa.unread > 0 && <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--ds-color-success)' }} />}
                            {inbound ? 'Customer' : 'Sent'} · {shortWhen(wa.at)}
                        </span>
                    </button>
                );
            },
            width: '200px',
        },
        {
            header: 'Needs attention',
            cell: (row) => {
                const { issue } = rowState(row);
                const call = row.latest_delivery_call;
                if (!issue && !call) return <span style={muted}>—</span>;
                return (
                    <div style={{ display: 'grid', gap: 3, justifyItems: 'start', maxWidth: 210 }}>
                        {issue && <Pill tone={issue.tone}>{issue.tag}</Pill>}
                        {issue && issue.tag !== 'Not serviceable' && <span style={{ fontSize: '.78rem', lineHeight: 1.35 }}>{issue.text}</span>}
                        {call && (
                            <div style={{ display: 'grid', gap: 3 }}>
                                <span style={muted}>Last call · {shortWhen(call.created_at)}</span>
                                <span style={{ fontSize: '.78rem', lineHeight: 1.35, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                                    {call.reason || 'No reason recorded'}
                                </span>
                            </div>
                        )}
                    </div>
                );
            },
            width: '190px',
        },
        {
            header: 'Actions',
            cell: (row) => {
                const s = rowState(row);
                const menu = [
                    { icon: <HugeiconsIcon icon={ViewIcon} size={16} strokeWidth={2} />, label: 'View full order', onClick: () => openOrderDetails(row) },
                    ...(s.st === 'out for delivery' && statusFilter !== 'out_for_delivery'
                        ? [{ icon: <HugeiconsIcon icon={DeliveryTruck01Icon} size={16} strokeWidth={2} />, label: 'Log delivery call', onClick: () => openDeliveryCall(row) }] : []),
                    { icon: <HugeiconsIcon icon={Location01Icon} size={16} strokeWidth={2} />, label: 'Edit address', onClick: () => openAddressEditor(row) },
                    ...(s.canRetryReviewedBooking ? [{
                        icon: <HugeiconsIcon icon={RefreshIcon} size={16} strokeWidth={2} />,
                        label: 'Retry after iThink check',
                        onClick: () => setBookingRetryPrompt(row),
                    }] : []),
                    ...(s.pendingSync ? [{ icon: <HugeiconsIcon icon={LinkSquare02Icon} size={16} strokeWidth={2} />, label: 'Enter AWB manually', onClick: () => handleAwbUpdate(row.id, s.waybill, row.Shipment?.courier_name || row.courier_name) }] : []),
                    ...(s.waybill ? [{ icon: <HugeiconsIcon icon={File01Icon} size={16} strokeWidth={2} />, label: 'Regenerate label', onClick: () => generateLabelForOrder(row.id) }] : []),
                    ...(s.wa ? [{ icon: <HugeiconsIcon icon={WhatsappIcon} size={16} strokeWidth={2} />, label: 'Open WhatsApp chat', onClick: () => openChat(s.wa.conversation_id) }] : []),
                    ...(s.canRefund && s.primary.label !== 'Refund' && s.primary.label !== 'Retry refund' ? [{ icon: <HugeiconsIcon icon={RefreshIcon} size={16} strokeWidth={2} />, label: s.pmt === 'refund_pending' ? 'Retry refund' : 'Refund customer', onClick: () => refundOrder(row) }] : []),
                    { icon: <HugeiconsIcon icon={File01Icon} size={16} strokeWidth={2} />, label: 'Download invoice', onClick: () => downloadInvoice(row.id, row.order_number) },
                    ...(s.canCancel ? [{ icon: <HugeiconsIcon icon={Cancel01Icon} size={16} strokeWidth={2} />, label: 'Cancel order', tone: 'danger', onClick: () => cancelOrder(row.id, row.order_number) }] : []),
                    { icon: <HugeiconsIcon icon={Delete02Icon} size={16} strokeWidth={2} />, label: 'Delete order', tone: 'danger', onClick: () => deleteOrder(row.id, row.order_number) },
                ];
                return (
                    <div className="sl-actions" style={{ flexWrap: 'nowrap' }}>
                        <Button size="sm" variant={s.primary.label === 'View' ? 'secondary' : 'primary'}
                            disabled={s.primary.disabled} onClick={(e) => { e.stopPropagation(); s.primary.onClick(); }}>
                            {s.primary.label}
                        </Button>
                        <OverflowMenu items={menu} />
                    </div>
                );
            },
            width: '140px',
        },
    ];

    // KPI tiles shimmer until the first summary arrives; later refreshes keep
    // the old numbers on screen.
    const statsPending = allOrdersStats === undefined;
    const statVal = (v) => (statsPending ? <Skeleton w="60%" h={20} /> : v);

    return (
        <>
            <Modal isOpen={!!deliveryCall} title="Log delivery call" size="sm"
                onClose={savingDeliveryCall ? undefined : () => setDeliveryCall(null)}
                closeOnEscape={!savingDeliveryCall} closeOnOverlayClick={!savingDeliveryCall}
                showCloseButton={!savingDeliveryCall}
                footer={(
                    <>
                        <Button variant="secondary" disabled={savingDeliveryCall} onClick={() => setDeliveryCall(null)}>Cancel</Button>
                        <Button type="submit" form="delivery-call-form" loading={savingDeliveryCall}
                            disabled={!deliveryCall?.reason.trim()}>Save reason</Button>
                    </>
                )}>
                {deliveryCall && (
                    <form id="delivery-call-form" onSubmit={saveDeliveryCall}>
                        <p className="odm-detail-status">{deliveryCall.order.order_number}</p>
                        {deliveryCall.order.latest_delivery_call && (
                            <div className="odm-detail-status" style={{ overflowWrap: 'anywhere' }}>
                                <strong>Last call · {shortWhen(deliveryCall.order.latest_delivery_call.created_at)}</strong>
                                <div style={{ whiteSpace: 'pre-wrap' }}>{deliveryCall.order.latest_delivery_call.reason}</div>
                            </div>
                        )}
                        <Input name="delivery-call-reason" label="Call reason" multiline rows={3} maxLength={500} required
                            value={deliveryCall.reason} disabled={savingDeliveryCall} error={deliveryCall.error}
                            placeholder="For example, customer asked for delivery after 5 pm"
                            onChange={(event) => setDeliveryCall((current) => ({
                                ...current, reason: event.target.value, requestId: null, error: '',
                            }))} />
                    </form>
                )}
            </Modal>
            <PromptModal
                message={cancelPrompt ? `Enter a cancellation reason for order ${cancelPrompt.orderNumber} (at least 5 characters):` : null}
                placeholder="Cancellation reason (min. 5 characters)..."
                onConfirm={handleCancelConfirm}
                onCancel={() => setCancelPrompt(null)}
            />
            <ConfirmModal
                message={confirmPrompt ? `Are you sure you want to confirm order ${confirmPrompt.orderNumber}? This will trigger shipping provider sync.` : null}
                title="Confirm order"
                confirmLabel="Confirm order"
                tone="primary"
                onConfirm={handleConfirmOrder}
                onCancel={() => setConfirmPrompt(null)}
            />
            <ConfirmModal
                message={bookingRetryPrompt ? `Retry booking for ${bookingRetryPrompt.order_number} only if iThink confirmed there is no shipment or AWB for this order. If an AWB exists, use Enter AWB manually instead.` : null}
                title="Retry iThink booking?"
                confirmLabel="No shipment found. Retry booking"
                tone="primary"
                onConfirm={() => {
                    const order = bookingRetryPrompt;
                    setBookingRetryPrompt(null);
                    if (order) syncSingleOrder(order.id, order.order_number, order.shipping_sync_error);
                }}
                onCancel={() => setBookingRetryPrompt(null)}
            />
            <ConfirmModal
                message={deletePrompt ? `Permanently DELETE order ${deletePrompt.orderNumber}? This removes the order and all its data and cannot be undone.` : null}
                title="Delete order?"
                confirmLabel="Delete order"
                onConfirm={handleDeleteConfirm}
                onCancel={() => setDeletePrompt(null)}
            />
            <Modal isOpen={!!refundPrompt} onClose={refunding ? undefined : () => setRefundPrompt(null)}
                title="Refund prepaid order" size="sm" closeOnOverlayClick={false} closeOnEscape={!refunding}
                showCloseButton={!refunding}
                footer={refundPrompt && <>
                    <Button variant="ghost" disabled={refunding} onClick={() => setRefundPrompt(null)}>Cancel</Button>
                    <Button disabled={!validRefundAmount(refundPrompt.amount, refundPrompt.maximum)} loading={refunding}
                        onClick={handleRefundConfirm}>Confirm refund</Button>
                </>}>
                {refundPrompt && <div style={{ display: 'grid', gap: 12 }}>
                    <p>Send money back to the original payment for {refundPrompt.orderNumber}.</p>
                    <RefundAmountInput value={refundPrompt.amount} maximum={refundPrompt.maximum} disabled={refunding}
                        onChange={(amount) => { setRefundError(""); setRefundPrompt((current) => ({ ...current, amount })); }} />
                    {refundError && <p role="alert" style={{ color: 'var(--ds-color-danger-text)' }}>{refundError}</p>}
                </div>}
            </Modal>
            <ConfirmModal
                message={rtoReceiptPrompt ? `Confirm that the warehouse physically received the parcel for ${rtoReceiptPrompt.order_number}${orderWaybill(rtoReceiptPrompt) ? ` (AWB ${orderWaybill(rtoReceiptPrompt)})` : ''}.` : null}
                title="Verify warehouse receipt"
                confirmLabel="Confirm receipt"
                tone="primary"
                onConfirm={handleVerifyRtoReceipt}
                onCancel={() => setRtoReceiptPrompt(null)}
            />
            <div className="dashboard-page">
                {error && (
                    <div role="alert" style={{
                        background: 'var(--ds-color-danger-bg)', border: '1px solid var(--ds-color-danger)',
                        borderRadius: 'var(--ds-radius-md, 10px)', padding: '11px 14px', marginBottom: 12,
                        color: 'var(--ds-color-danger)', display: 'flex', justifyContent: 'space-between',
                        alignItems: 'center', gap: 12, fontSize: 13.5
                    }}>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                            <HugeiconsIcon icon={Alert02Icon} size={17} strokeWidth={2} style={{ flexShrink: 0 }} />
                            <span>{error}</span>
                        </span>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                            <button onClick={() => fetchOrders(currentPage)} style={{ background: 'none', border: '1px solid currentColor', borderRadius: 8, cursor: 'pointer', color: 'inherit', fontSize: 12, fontWeight: 600, padding: '4px 10px' }}>Retry</button>
                            <button onClick={() => setError(null)} aria-label="Dismiss" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit', fontSize: 18, lineHeight: 1, padding: '0 4px' }}>×</button>
                        </span>
                    </div>
                )}
                <div className="orders-header-container">
                    <PageHeader
                        title="Orders"
                        actions={
                            <>
                                <Button icon={<HugeiconsIcon icon={Add01Icon} size={16} strokeWidth={2} />}
                                    onClick={() => setManualOrderOpen(true)}>New order</Button>
                                <details className="ord-tools">
                                    <summary className="btn btn-secondary btn-md">Order tools</summary>
                                    <div className="ord-tools-menu">
                                        <Button variant="secondary" onClick={() => setPickupOpen(true)}>
                                            <HugeiconsIcon icon={Calendar03Icon} size={16} strokeWidth={2} />
                                            Pickup schedule
                                        </Button>
                                        <Button variant="secondary" onClick={() => {
                                            window.history.pushState({}, '', '/dashboard/payments#razorpay-check');
                                            window.dispatchEvent(new PopStateEvent('popstate'));
                                        }}>Find missing Razorpay orders</Button>
                                    </div>
                                </details>
                            </>
                        }
                    />

                    <PickupScheduleModal open={pickupOpen} onClose={() => setPickupOpen(false)} />
                    <ManualOrderModal open={manualOrderOpen} brands={brands} initialBrandId={brandFilter}
                        onClose={() => setManualOrderOpen(false)} onCreated={onManualOrderCreated} />

                    <section className="ord-overview" aria-labelledby="ord-overview-heading">
                        <div className="ord-overview-head">
                            <h2 id="ord-overview-heading">Order overview</h2>
                            <span>{statsStartDate || statsEndDate ? 'Selected dates' : 'Last 30 days'}</span>
                        </div>
                        {allOrdersStats === null ? (
                            <p className="ord-overview-error">Order figures are unavailable. <button type="button" onClick={fetchAllOrdersForStats}>Try again</button></p>
                        ) : (
                            <StatGrid className="orders-kpi-grid"
                                {...(statsPending ? { role: 'status', 'aria-busy': true, 'aria-label': 'Loading order figures' } : {})}>
                                <StatTile label="Placed" value={statVal((allOrdersStats?.placed ?? 0).toLocaleString('en-IN'))} />
                                <StatTile label="Booked value" value={statVal(Math.round((allOrdersStats?.placedValue || 0) - (allOrdersStats?.cancelledValue || 0)).toLocaleString('en-IN'))} prefix={statsPending ? null : '₹'} />
                                <StatTile label="Prepaid"   value={statVal(allOrdersStats?.prepaid?.orders ?? 0)} />
                                <StatTile label="COD"       value={statVal(allOrdersStats?.cod?.orders ?? 0)} />
                                <StatTile label="Delivered" value={statVal(allOrdersStats?.delivered ?? 0)} />
                                <StatTile label="Cancelled" value={statVal(allOrdersStats?.cancelled ?? 0)} />
                                <StatTile label="Net sales" value={statVal(Math.round(allOrdersStats?.netSales || 0).toLocaleString('en-IN'))} prefix={statsPending ? null : '₹'} />
                                <StatTile label="Avg order" value={statVal(Math.round(allOrdersStats?.aov || 0).toLocaleString('en-IN'))} prefix={statsPending ? null : '₹'} />
                            </StatGrid>
                        )}
                    </section>

                    <FilterChips ariaLabel="Order pipeline stages"
                        items={DESK_TABS.map(({ v, l, count }) => ({ value: v, label: l, count: deskCounts[count] }))}
                        value={isRtoStage ? 'rto' : statusFilter} onChange={(v) => { setStatusFilter(v); setCurrentPage(1); }} />

                    {isRtoStage && <FilterChips ariaLabel="RTO warehouse receipt"
                        items={RTO_FILTERS.map(({ value, label, count }) => ({ value, label, count: deskCounts[count] }))}
                        value={statusFilter} onChange={(v) => { setStatusFilter(v); setCurrentPage(1); }} />}

                    {['all', 'to_ship', 'booked', 'picked_up', 'in_transit', 'out_for_delivery', 'undelivered', 'delivered'].includes(statusFilter) && (
                        <DeliverySummary title="Delivery status" metrics={[
                            { label: 'To ship', value: deskCounts.to_ship },
                            { label: 'Booked', value: deskCounts.booked },
                            { label: 'Picked up', value: deskCounts.picked_up },
                            { label: 'In transit', value: deskCounts.in_transit },
                            { label: 'Out for delivery', value: deskCounts.out_for_delivery },
                            { label: 'Undelivered', value: deskCounts.undelivered, attention: true },
                        ]} action={<Button size="sm" variant="secondary" onClick={() => openDesk('ndr')}>Review failed deliveries</Button>} />
                    )}

                    {statusFilter !== 'problems' && <div className="ord-toolbar" data-boardui-component="" role="group" aria-label="Order list filters">
                        <div className="sl-search-wrap">
                            <span className="sl-search-icon" aria-hidden="true"><HugeiconsIcon icon={Search01Icon} size={16} strokeWidth={2} /></span>
                            <input type="search" className="sl-search-input" placeholder="Order, customer, AWB, payment ID" aria-label="Search orders"
                                value={filterValue} onChange={handleSearchChange} />
                        </div>
                        <div className="ord-toolbar-right">
                            <DateRangePicker label="" startDate={statsStartDate} endDate={statsEndDate}
                                onStartChange={setStatsStartDate} onEndChange={setStatsEndDate}
                                onClear={() => { setStatsStartDate(''); setStatsEndDate(''); }} inline />
                            <Button variant="secondary"
                                onClick={() => setLiveUpdates((v) => !v)}
                                aria-pressed={liveUpdates} aria-label="Live updates"
                                title={liveUpdates ? 'Live updates on — the table auto-refreshes' : 'Live updates paused — the table won’t move under you'}>
                                <span style={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, background: liveUpdates ? 'var(--ds-color-success)' : 'var(--ds-color-text-faint)' }} />
                                {liveUpdates ? 'Live' : 'Paused'}
                            </Button>
                            <Button variant="secondary" onClick={() => setFilterOpen(true)}
                                icon={<HugeiconsIcon icon={FilterIcon} size={16} strokeWidth={2} />}>Filter</Button>
                        </div>
                        {selectedOrders.size > 0 && (
                            <div className="ord-selection" role="group" aria-label="Selected order actions">
                                <span style={{ fontSize: '.8rem', fontWeight: 600, color: 'var(--ds-color-text-muted)' }}>{selectedOrders.size} selected</span>
                                <Button variant="secondary" onClick={handleBulkDownload}
                                    loading={isDownloadingBulk} loadingText="Downloading…" disabled={!selectedWithLabel.length}
                                    icon={<HugeiconsIcon icon={Download04Icon} size={16} strokeWidth={2} />}
                                    title={selectedWithLabel.length ? 'One PDF with every selected label' : 'None of the selected orders has a label yet'}>
                                    {`Labels (${selectedWithLabel.length})`}
                                </Button>
                                {selectedToConfirm.length > 0 && (
                                    <Button onClick={handleBulkConfirm} loading={bulkConfirming} loadingText="Confirming…">
                                        { `Confirm ${selectedToConfirm.length}` }
                                    </Button>
                                )}
                                <Button variant="quiet" onClick={() => setSelectedOrders(new Set())}>Clear</Button>
                            </div>
                        )}
                    </div>}

                </div>{/* end orders-header-container */}

                {/* ── Filters drawer (right aside panel) ── */}
                <Modal isOpen={filterOpen} onClose={() => setFilterOpen(false)} title="Filters" size="sm"
                    footer={
                        <>
                            <Button variant="secondary" onClick={() => {
                                setPaymentTypeFilter('all'); setPaymentStatusFilter('all'); setBrandFilter('all');
                                setRefundDueFilter(false);
                                setSortBy('createdAt'); setSortOrder('desc');
                            }}>Reset</Button>
                            <Button variant="primary" onClick={() => setFilterOpen(false)}>Done</Button>
                        </>
                    }>
                    <div className="ord-filter-drawer">
                        <label className="ord-filter-label">Payment type</label>
                        <Select value={paymentTypeFilter} onChange={(v) => setPaymentTypeFilter(v || 'all')}
                            options={[{ value: 'all', label: 'All Payment Types' }, { value: 'prepaid', label: 'Prepaid' }, { value: 'cod', label: 'Cash on Delivery' }]}
                            placeholder="All Payment Types" />

                        <label className="ord-filter-label">Payment status</label>
                        <Select value={paymentStatusFilter} onChange={(v) => setPaymentStatusFilter(v || 'all')}
                            options={[{ value: 'all', label: 'All Payment Status' }, { value: 'pending', label: 'Pending' }, { value: 'paid', label: 'Paid' }, { value: 'failed', label: 'Failed' }, { value: 'refunded', label: 'Refunded' }, { value: 'refund_pending', label: 'Refund Pending' }, { value: 'cancelled', label: 'Cancelled' }]}
                            placeholder="All Payment Status" />

                        <label className="ord-filter-checkbox" style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', margin: '4px 0 2px', fontSize: 13 }}>
                            <input type="checkbox" checked={refundDueFilter} onChange={(e) => { setRefundDueFilter(e.target.checked); setCurrentPage(1); }} style={{ width: 16, height: 16 }} />
                            Refund due — cancelled/returned prepaid, not yet refunded
                        </label>

                        <label className="ord-filter-label">Brand</label>
                        <Select value={brandFilter} onChange={(v) => setBrandFilter(v || 'all')}
                            options={[{ value: 'all', label: 'All Brands' }, ...brands.map(b => ({ value: String(b.id), label: b.display_name || b.name }))]}
                            placeholder="All Brands" />

                        <label className="ord-filter-label">Sort by</label>
                        <Select value={sortBy} onChange={(v) => setSortBy(v || 'createdAt')}
                            options={[{ value: 'createdAt', label: 'Sort: Date' }, { value: 'final_amount', label: 'Sort: Total' }, { value: 'status', label: 'Sort: Status' }, { value: 'payment_status', label: 'Sort: Payment' }]} />

                        <label className="ord-filter-label">Order</label>
                        <Select value={sortOrder} onChange={(v) => setSortOrder(v || 'desc')}
                            options={sortBy === 'createdAt'
                                ? [{ value: 'desc', label: 'Newest First' }, { value: 'asc', label: 'Oldest First' }]
                                : [{ value: 'desc', label: 'Descending' }, { value: 'asc', label: 'Ascending' }]} />

                        <label className="ord-filter-label">Rows per page</label>
                        <Select value={String(itemsPerPage)} onChange={(v) => { setItemsPerPage(Number(v || 10)); setCurrentPage(1); }}
                            options={[{ value: '10', label: 'Show: 10' }, { value: '25', label: 'Show: 25' }, { value: '50', label: 'Show: 50' }, { value: '100', label: 'Show: 100' }]} />
                    </div>
                </Modal>

                {statusFilter === 'to_confirm' && deskCounts.to_confirm_overdue > 0 && (
                    <div style={{ margin: '0 0 12px', padding: '10px 14px', borderRadius: 10, background: 'var(--ds-color-warn-bg)', color: 'var(--ds-color-warn)', fontSize: '.86rem', fontWeight: 600 }}>
                        {deskCounts.to_confirm_overdue} COD order{deskCounts.to_confirm_overdue === 1 ? '' : 's'} waiting more than 24 hours — call the customer, then Confirm or Cancel.
                    </div>
                )}
                {statusFilter === 'problems' ? (
                    <ExceptionsDesk key={`desk-${deskPreset.n}`} initialType={deskPreset.type} initialSearch={deskPreset.q}
                        brandId={brandFilter !== 'all' ? brandFilter : ''}
                        brandFilter={<Select label="Brand" value={brandFilter} onChange={(v) => setBrandFilter(v || 'all')}
                            options={[{ value: 'all', label: 'All brands' }, ...brands.map((b) => ({ value: String(b.id), label: b.display_name || b.name }))]} />}
                        onOpenOrder={(no) => { setStatusFilter('all'); setFilterValue(no); setCurrentPage(1); }} />
                ) : (
                /* Table Section */
                <section className="sl-table-wrap" aria-label="Orders table">
                    {!loading && totalOrders > 0 && (
                        <p className="ord-results-count">{totalOrders.toLocaleString('en-IN')} matching {totalOrders === 1 ? 'order' : 'orders'}</p>
                    )}
                    {/* First load (no rows yet): the shared Table draws the real
                        column headers + shimmer rows. Page / tab / filter changes
                        keep the current rows on screen, dimmed, until the new
                        page arrives — no skeleton flash. */}
                    {!loading && orders.length === 0 ? (
                        <div className="sl-empty" role="status" aria-label="No orders">
                            <div className="sl-empty-icon" aria-hidden="true">
                                <HugeiconsIcon icon={Package01Icon} size={40} strokeWidth={1.5} />
                            </div>
                            <p>No orders found.</p>
                        </div>
                    ) : (
                        <>
                            <div
                                role="region"
                                aria-label="Orders data table"
                                aria-live="polite"
                                aria-busy={loading}
                                className={loading && orders.length > 0 ? 'ord-table-busy' : undefined}
                            >
                                <Table
                                    columns={columns}
                                    data={currentItemsWithSN}
                                    loading={loading && orders.length === 0}
                                    striped={false}
                                    hoverable={true}
                                    cardOnMobile
                                    selectable
                                    keepSelectionOnMobile
                                    selectedRows={[...selectedOrders]}
                                    onSelectionChange={(keys) => setSelectedOrders(new Set(keys))}
                                    selectionLabel="Select every order on this page"
                                    getSelectionLabel={(row) => `Select ${row.order_number}`}
                                    getRowStyle={(row) => {
                                        // Clean rows like the prototype — no per-row colour stripe
                                        // (status is already shown by the pill). Keep only the
                                        // transient "just updated" highlight.
                                        const isHighlighted = highlightedRows.has(row.id);
                                        return {
                                            backgroundColor: isHighlighted ? 'var(--ds-color-info-bg)' : 'transparent',
                                            transition: 'background-color 0.3s ease'
                                        };
                                    }}
                                />
                            </div>
                            {totalOrders > itemsPerPage && (
                                <nav className="sl-pagination" aria-label="Orders table pagination">
                                    <Pagination currentPage={currentPage} totalPages={totalPages}
                                        onPageChange={(page) => setCurrentPage(page)} />
                                </nav>
                            )}
                        </>
                    )}
                </section>
                )}
            </div>

            {/* Order Details Modal */}
            <Modal
              isOpen={isViewModalOpen}
              onClose={() => { setIsViewModalOpen(false); setEditingAddress(false); }}
              title={selectedOrder ? `Order details · ${selectedOrder.order_number}` : "Order details"}
              size="lg"
              role="dialog"
              aria-modal="true"
              aria-label={`Order details for order ${selectedOrder?.order_number}`}
              footer={<Button variant="secondary" onClick={() => { setIsViewModalOpen(false); setEditingAddress(false); }}>Close</Button>}
            >
                {selectedOrder && (
                    <div className="odm-body">
                        {orderDetailLoading && <p className="odm-detail-status" role="status">Loading full order details…</p>}
                        {orderDetailError && <div className="odm-detail-status" role="status">
                            Full order details couldn’t load. The order summary is below.
                            <Button variant="secondary" size="sm" onClick={() => setOrderDetailRetry((n) => n + 1)}>Retry details</Button>
                        </div>}

                        <OrderDelivery order={selectedOrder}
                            preparingLabel={generatingLabel.has(selectedOrder.id)}
                            onDownloadLabel={() => generateLabelForOrder(selectedOrder.id)} />

                        {/* ── Row 1: Customer + Shipping ── */}
                        <div className={`odm-row-2${editingAddress ? ' odm-row-2--stack' : ''}`}>
                            {/* Customer Information */}
                            <div className="odm-card">
                                <div className="odm-card-title">
                                    <HugeiconsIcon icon={UserIcon} size={14} strokeWidth={2} />
                                    Customer Information
                                </div>
                                <div className="odm-fields">
                                    <div className="odm-field">
                                        <span className="odm-label">Name</span>
                                        <span className="odm-value">
                                            {String(selectedOrder.User?.username || (selectedOrder.GuestUser ? `${selectedOrder.GuestUser.firstName} ${selectedOrder.GuestUser.lastName}` : selectedOrder.ShippingAddress?.full_name || 'N/A')).replace(/\s*\(\+?[\d\s-]{6,}\)\s*$/, '').trim() || 'N/A'}
                                            {selectedOrder.GuestUser && <span className="odm-guest-tag">Guest</span>}
                                        </span>
                                    </div>
                                    <div className="odm-field">
                                        <span className="odm-label">Email</span>
                                        <span className="odm-value">{selectedOrder.User?.email || selectedOrder.GuestUser?.email || 'N/A'}</span>
                                    </div>
                                    <div className="odm-field">
                                        <span className="odm-label">Phone</span>
                                        <span className="odm-value">{selectedOrder.ShippingAddress?.phone || selectedOrder.GuestUser?.phone || 'N/A'}</span>
                                    </div>
                                </div>
                            </div>

                            {/* Shipping Address */}
                            {selectedOrder.ShippingAddress && (
                                <div className={`odm-card${editingAddress ? ' odm-card--editing' : ''}`}>
                                    <div className="odm-card-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                            <HugeiconsIcon icon={Location01Icon} size={14} strokeWidth={2} />
                                            Shipping Address
                                        </span>
                                        {!editingAddress && (
                                            <button type="button" className="oa-edit-btn" onClick={startEditAddress} title="Edit address (fix wrong pincode, phone, etc.)">
                                                <HugeiconsIcon icon={PencilEdit02Icon} size={13} strokeWidth={2} />
                                                Edit
                                            </button>
                                        )}
                                    </div>

                                    {!editingAddress ? (
                                        <div className="odm-fields">
                                            <div className="odm-field">
                                                <span className="odm-label">Name</span>
                                                <span className="odm-value odm-bold">{selectedOrder.ShippingAddress.full_name}</span>
                                            </div>
                                            <div className="odm-field">
                                                <span className="odm-label">Address</span>
                                                <span className="odm-value">{selectedOrder.ShippingAddress.address}{selectedOrder.ShippingAddress.landmark ? `, ${selectedOrder.ShippingAddress.landmark}` : ''}</span>
                                            </div>
                                            <div className="odm-field">
                                                <span className="odm-label">City / State</span>
                                                <span className="odm-value">{selectedOrder.ShippingAddress.city}, {selectedOrder.ShippingAddress.state} — {selectedOrder.ShippingAddress.pincode}</span>
                                            </div>
                                            <div className="odm-field">
                                                <span className="odm-label">Country</span>
                                                <span className="odm-value">{selectedOrder.ShippingAddress.country || 'India'}</span>
                                            </div>
                                            <div className="odm-field">
                                                <span className="odm-label">Phone</span>
                                                <span className="odm-value">{selectedOrder.ShippingAddress.phone}</span>
                                            </div>
                                        </div>
                                    ) : (
                                        <div className="oa-form">
                                            <div className="oa-row">
                                                <label>Name<input value={addressForm.full_name} onChange={e => setAddressForm(f => ({ ...f, full_name: e.target.value }))} /></label>
                                                <label>Phone<input value={addressForm.phone} onChange={e => setAddressForm(f => ({ ...f, phone: e.target.value }))} /></label>
                                            </div>
                                            <label>Address<textarea rows={2} value={addressForm.address} onChange={e => setAddressForm(f => ({ ...f, address: e.target.value }))} /></label>
                                            <label>Landmark<input value={addressForm.landmark} onChange={e => setAddressForm(f => ({ ...f, landmark: e.target.value }))} /></label>
                                            <div className="oa-row">
                                                <label>City<input value={addressForm.city} onChange={e => setAddressForm(f => ({ ...f, city: e.target.value }))} /></label>
                                                <label>State<input value={addressForm.state} onChange={e => setAddressForm(f => ({ ...f, state: e.target.value }))} /></label>
                                            </div>
                                            <div className="oa-row">
                                                <label>Pincode<input inputMode="numeric" maxLength={6} value={addressForm.pincode} onChange={e => setAddressForm(f => ({ ...f, pincode: e.target.value.replace(/\D/g, '').slice(0, 6) }))} /></label>
                                                <label>Country<input value={addressForm.country} onChange={e => setAddressForm(f => ({ ...f, country: e.target.value }))} /></label>
                                            </div>
                                            <div className="oa-actions">
                                                <Button size="sm" variant="secondary" onClick={() => setEditingAddress(false)} disabled={savingAddress}>Cancel</Button>
                                                <button type="button" className="btn btn-primary btn-sm" onClick={saveAddress} disabled={savingAddress}>{savingAddress ? 'Saving…' : 'Save address'}</button>
                                            </div>
                                            <p className="oa-hint">After saving, click <b>Sync</b> on the order row to re-check courier serviceability for the new pincode.</p>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        {/* ── Row 2: Order Info ── */}
                        <div className="odm-card">
                            <div className="odm-card-title">
                                <HugeiconsIcon icon={Calendar01Icon} size={14} strokeWidth={2} />
                                Order Information
                            </div>
                            <div className="odm-info-grid">
                                <div className="odm-field">
                                    <span className="odm-label">Order Date</span>
                                    <span className="odm-value">{formatDate(selectedOrder.createdAt)}</span>
                                </div>
                                <div className="odm-field">
                                    <span className="odm-label">Payment Type</span>
                                    <span className={`odm-pay-badge${selectedOrder.payment_type?.toLowerCase() === 'cod' ? ' cod' : ' prepaid'}`}>
                                        {formatPaymentType(selectedOrder.payment_type)}
                                    </span>
                                </div>
                                <div className="odm-field">
                                    <span className="odm-label">Payment Status</span>
                                    <span className={`status-badge status-${getPaymentStatusClass(selectedOrder)}`}>{getPaymentStatusDisplay(selectedOrder)}</span>
                                </div>
                                <div className="odm-field">
                                    <span className="odm-label">Order Status</span>
                                    <OrderStatusBadge status={displayedStage(selectedOrder)} />
                                </div>
                                {selectedOrder.payment_type?.toLowerCase() === 'cod' && (
                                    <div className="odm-field">
                                        <span className="odm-label">Address (WhatsApp)</span>
                                        {selectedOrder.cod_address_confirmed ? (
                                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 700, color: 'var(--ds-color-success)' }}>
                                                <HugeiconsIcon icon={WhatsappIcon} size={13} strokeWidth={2} /> Confirmed by customer
                                                {selectedOrder.cod_address_confirmed_at && (
                                                    <span style={{ fontWeight: 500, color: 'var(--ds-color-text-muted)' }}>
                                                        · {new Date(selectedOrder.cod_address_confirmed_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
                                                    </span>
                                                )}
                                            </span>
                                        ) : (
                                            <span style={{ fontSize: 12, color: 'var(--ds-color-text-muted)' }}>Awaiting customer confirmation</span>
                                        )}
                                    </div>
                                )}
                                {selectedOrder.coupon_code && (
                                    <div className="odm-field">
                                        <span className="odm-label">Coupon</span>
                                        <span className="odm-value odm-mono">{selectedOrder.coupon_code}</span>
                                    </div>
                                )}
                                {selectedOrder.notes && (
                                    <div className="odm-field odm-field-full">
                                        <span className="odm-label">Order Notes</span>
                                        <span className="odm-value">{selectedOrder.notes}</span>
                                    </div>
                                )}
                            </div>

                        </div>

                        {orderWaybill(selectedOrder) && (
                            <div className="odm-card">
                                <div className="odm-card-title">AWB tracking</div>
                                <p>{orderWaybill(selectedOrder)} · Last synced {selectedOrder.shipping_last_synced_at ? shortWhen(selectedOrder.shipping_last_synced_at) : '—'}</p>
                                <Button variant="secondary" loading={trackingBusy} onClick={() => refreshAwb(selectedOrder)}>Refresh AWB status</Button>
                            </div>
                        )}

                        {rowState(selectedOrder).bookingNeedsReview && (
                            <div className="odm-card">
                                <div className="odm-card-title">{hasPincodeServiceabilityIssue(selectedOrder) ? 'Pincode not serviceable · Review booking' : 'Booking review'}</div>
                                <p>{hasPincodeServiceabilityIssue(selectedOrder)
                                    ? pincodeServiceabilityNotice(selectedOrder) : orderBookingError(selectedOrder)}</p>
                                <Button variant="secondary" disabled={syncingOrders.has(selectedOrder.id)}
                                    onClick={() => checkBooking(selectedOrder.id)}>
                                    {syncingOrders.has(selectedOrder.id) ? 'Checking iThink…' : 'Check iThink for AWB'}
                                </Button>
                                {rowState(selectedOrder).canRetryReviewedBooking && (
                                    <Button variant="secondary" disabled={syncingOrders.has(selectedOrder.id)} onClick={() => {
                                        setIsViewModalOpen(false);
                                        setBookingRetryPrompt(selectedOrder);
                                    }}>Retry after iThink check</Button>
                                )}
                            </div>
                        )}

                        {!orderWaybill(selectedOrder) && rowState(selectedOrder).pendingSync && hasPincodeServiceabilityIssue(selectedOrder) && (
                            <div className="odm-card">
                                <div className="odm-card-title">Custom booking</div>
                                <p>{pincodeServiceabilityNotice(selectedOrder)}</p>
                                <a href="https://my.ithinklogistics.com/" target="_blank" rel="noopener noreferrer">Open iThink</a>
                                <p>If already booked in iThink, use Enter AWB manually in the order actions.</p>
                                {(!rowState(selectedOrder).bookingNeedsReview || rowState(selectedOrder).canRetryReviewedBooking) && (
                                    <Button variant="secondary" loading={customBooking?.orderId === selectedOrder.id && customBooking.loading}
                                        onClick={() => loadCustomBooking(selectedOrder)}>Check available couriers</Button>
                                )}
                                {customBooking?.orderId === selectedOrder.id && !customBooking.loading && (
                                    <>
                                        {customBooking.error && <p role="alert">{customBooking.error}</p>}
                                        {customBooking.couriers.length ? (
                                            <>
                                                <fieldset disabled={customBooking.busy}>
                                                    <legend>Courier service</legend>
                                                    {customBooking.couriers.map((courier, index) => (
                                                        <label key={`${courier.logistics}-${courier.s_type}-${index}`} style={{ display: 'block' }}>
                                                            <input type="radio" name="custom-courier" checked={customBooking.selected === String(index)}
                                                                onChange={() => setCustomBooking((booking) => ({ ...booking, selected: String(index) }))} />
                                                            {' '}{courier.logistics} · {courier.s_type || 'surface'}
                                                        </label>
                                                    ))}
                                                </fieldset>
                                                {rowState(selectedOrder).bookingNeedsReview && (
                                                    <label>
                                                        <input type="checkbox" checked={customBooking.confirmed} disabled={customBooking.busy}
                                                            onChange={(event) => setCustomBooking((booking) => ({ ...booking, confirmed: event.target.checked }))} />
                                                        I checked iThink and this order has no shipment or AWB.
                                                    </label>
                                                )}
                                                <Button loading={customBooking.busy} disabled={!customBooking.selected || (rowState(selectedOrder).bookingNeedsReview && !customBooking.confirmed)}
                                                    onClick={() => submitCustomBooking(selectedOrder, customBooking)}>Queue custom booking</Button>
                                            </>
                                        ) : !customBooking.error && <p>iThink returned no eligible services. Check the route and payment mode in iThink.</p>}
                                    </>
                                )}
                            </div>
                        )}

                        {/* ── Products Ordered — card rows, no scroll ── */}
                        <div className="odm-card">
                            <div className="odm-card-title">
                                <HugeiconsIcon icon={Package01Icon} size={14} strokeWidth={2} />
                                Products Ordered
                                <span className="odm-count">{selectedOrder.OrderItems?.length}</span>
                            </div>
                            <div className="odm-items">
                                {!orderDetailLoading && !orderDetailError && (selectedOrder.OrderItems || []).length === 0 && (
                                    <div style={{ padding: 16, color: 'var(--ds-color-text-muted)', fontSize: 13, textAlign: 'center' }}>
                                        No items recorded for this order.
                                    </div>
                                )}
                                {(selectedOrder.OrderItems || []).map(item => {
                                    let imageToDisplay = null;
                                    if (item.ProductVariation?.VariationImages?.length > 0) {
                                        imageToDisplay = item.ProductVariation.VariationImages.find(img => img.is_primary) || item.ProductVariation.VariationImages[0];
                                    } else if (item.ProductVariation?.image) {
                                        imageToDisplay = { image_url: item.ProductVariation.image };
                                    } else if (item.ProductVariation?.image_url) {
                                        imageToDisplay = { image_url: item.ProductVariation.image_url };
                                    } else {
                                        imageToDisplay = item.Product?.ProductImages?.find(img => img.is_primary) || item.Product?.ProductImages?.[0];
                                    }
                                    const imageUrl = getProductImageSrc(imageToDisplay);
                                    const sku = item.ProductVariation?.sku || 'N/A';
                                    const attrs = item.ProductVariation?.attributes ? getAttributeComponents(item.ProductVariation.attributes) : [];
                                    return (
                                        <div key={item.id} className="odm-item">
                                            <div className="odm-item-img">
                                                <SafeImage imageData={{ image_url: imageUrl }} alt={item.Product?.name || 'Product'} />
                                            </div>
                                            <div className="odm-item-info">
                                                <div className="odm-item-name">{item.Product?.name || 'N/A'}</div>
                                                {attrs.length > 0 && (
                                                    <div className="odm-item-attrs">
                                                        {attrs.map(({ key, value }) => (
                                                            <span key={key} className="odm-attr-chip">{key}: {value}</span>
                                                        ))}
                                                    </div>
                                                )}
                                                <div className="odm-item-sku">SKU: {sku}</div>
                                            </div>
                                            <div className="odm-item-meta">
                                                <div className="odm-item-qty">×{item.quantity}</div>
                                                <div className="odm-item-price">{formatCurrency(item.price)}</div>
                                                <div className="odm-item-subtotal">{formatCurrency(item.subtotal)}</div>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>

                        {/* ── Order Summary ── */}
                        <div className="odm-summary">
                            <div className="odm-summary-row">
                                <span>Subtotal</span>
                                <span>{formatCurrency(calculateOrderSubtotal(selectedOrder.OrderItems))}</span>
                            </div>
                            <div className="odm-summary-row">
                                <span>Shipping Fee</span>
                                <span>{formatCurrency(selectedOrder.shipping_fee || 0)}</span>
                            </div>
                            {selectedOrder.discount_amount > 0 && (
                                <div className="odm-summary-row odm-discount">
                                    <span>Discount</span>
                                    <span>− {formatCurrency(selectedOrder.discount_amount)}</span>
                                </div>
                            )}
                            <div className="odm-summary-row odm-total">
                                <span>Total Amount</span>
                                <span>{formatCurrency(getOrderTotal(selectedOrder))}</span>
                            </div>
                        </div>

                        {/* Timeline, payments & refunds, return, failed delivery */}
                        <OrderStory orderId={selectedOrder.id} latestDeliveryCallId={selectedOrder.latest_delivery_call?.id} />

                    </div>
                )}
            </Modal>

            {/* AWB Update Modal */}
            <Modal isOpen={isAwbModalOpen}
                onClose={() => { setIsAwbModalOpen(false); setAwbNumber(''); setCourierName(''); setAwbOrderId(null); }}
                title="Update AWB Number">
                <div className="awb-modal-body">
                    <div className="awb-field">
                        <label className="awb-label">AWB Number <span className="sl-required">*</span></label>
                        <input type="text" value={awbNumber} onChange={(e) => setAwbNumber(e.target.value)}
                            placeholder="Enter AWB/Tracking Number" className="awb-input" />
                    </div>
                    <div className="awb-field">
                        <label className="awb-label">Courier Name</label>
                        <input type="text" value={courierName} onChange={(e) => setCourierName(e.target.value)}
                            placeholder="Enter Courier Name (Optional)" className="awb-input" />
                    </div>
                    <div className="modal-footer">
                        <Button variant="secondary" onClick={() => { setIsAwbModalOpen(false); setAwbNumber(''); setCourierName(''); setAwbOrderId(null); }}>Cancel</Button>
                        <Button variant="primary" onClick={submitAwbUpdate}>Update AWB</Button>
                    </div>
                </div>
            </Modal>

        </>
    );
};

export default Orders;
