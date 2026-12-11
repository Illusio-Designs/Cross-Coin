const { extractIThinkCouriers } = require('../utils/serviceability.js');
const settings = require('./settingsHelper.js');
const { getCourierPriority } = require('./iThinkPincodePriority.js');

const tokens = (raw) => String(raw || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
const yes = (value) => ['yes', 'y', '1', 'true'].includes(String(value).trim().toLowerCase());
const isCourierRouteRejection = (message) => /(?:not|non)[\s-]*(?:servic[e]?able|deliverable)|unserviceable|no shipping services available for (?:the )?recipient address|(?:route|pincode|courier|service|cod|prepaid)[^.;]{0,65}\b(?:not available|not supported)|does not (?:serve|support)/i.test(String(message || ''));
const ITHINK_RECOVERY_ORDER_STATES = ['confirmed', 'processing'];
const recoveryPattern = /^iThink booking retry (queued|running|failed) at ([^ ]+)\. Skipped service: ([\w /-]+)\. (.*)$/is;
const recoveryState = (message) => String(message || '').match(recoveryPattern);
const isActiveIThinkRecovery = (message, now = Date.now()) => {
  const state = recoveryState(message);
  return !!state && state[1] !== 'failed' && now - Date.parse(state[2]) < 30 * 60_000;
};
const isUnconfirmedIThinkBooking = (message) => /partially saved|saved part of the shipment|^iThink (?:did not confirm an AWB|issued AWB|booking retry )|^iThink returned no other eligible courier service/i.test(String(message || ''));
const canRecoverIThinkBooking = (message) =>
  isUnconfirmedIThinkBooking(message) && !/^iThink issued AWB /i.test(recoveryState(message)?.[4] || String(message));
const reviewedCourierKey = (message) => {
  const state = recoveryState(message);
  if (state) return state[3] === '-' ? null : state[3];
  const match = String(message || '').match(/^iThink did not confirm an AWB\. ([\w-]+) ([\w -]+) reported a pincode serviceability error/i);
  return match ? `${match[1].toLowerCase()}/${match[2].trim().toLowerCase()}` : null;
};
const makeRecoveryStatus = (stage, previous, reason) =>
  `iThink booking retry ${stage} at ${new Date().toISOString()}. Skipped service: ${reviewedCourierKey(reason) || reviewedCourierKey(previous) || '-'}. ${reason || ''}`.slice(0, 1000);
const isIThinkCod = (order) => String(order.payment_type).trim().toLowerCase() === 'cod';

function calculateIThinkShipmentDimensions(items) {
  const quantity = items.reduce((sum, item) => sum + (Number(item.quantity) || 1), 0) || 1;
  return {
    shipment_Weight: Number((quantity * 0.07).toFixed(2)),
    shipment_Length: 14,
    shipment_Width: 3,
    shipment_Height: 10 * quantity,
  };
}

async function getIThinkRoute(order) {
  const brand = order.brand_id || 1;
  const to = String(order.ShippingAddress?.pincode || '').trim();
  const [from, preferred, excluded, pincodeCourier] = await Promise.all([
    settings.getSetting(brand, 'ITHINK_WAREHOUSE_PINCODE', '363641'),
    settings.getSetting(brand, 'COURIER_PRIORITY', 'delhivery, amazon, xpressbees'),
    settings.getSetting(brand, 'COURIER_EXCLUDE', ''),
    getCourierPriority(to),
  ]);
  const dims = calculateIThinkShipmentDimensions(order.OrderItems);
  return {
    from: String(from || '').trim(),
    to,
    pincodeCourier,
    paymentMode: isIThinkCod(order) ? 'COD' : 'Prepaid',
    weight: dims.shipment_Weight,
    length: dims.shipment_Length,
    width: dims.shipment_Width,
    height: dims.shipment_Height,
    productMrp: Number(order.final_amount) || Number(order.total_amount) || 500,
    preferred: tokens(preferred).slice(0, 3),
    excluded: tokens(excluded),
  };
}

const describeIThinkRoute = (route) => `pickup ${route.from} → delivery ${route.to} (${route.paymentMode})`;
const isCourierExcluded = (route, courier) => route.excluded.some((name) => String(courier).toLowerCase().includes(name));
const isPincodeCourier = (route, courier) => !!route.pincodeCourier && courier.logistics.toLowerCase() === route.pincodeCourier;
const courierKey = (courier) => `${courier.logistics}/${courier.s_type}`;

function eligibleCouriers(rows, route, useMatrix) {
  return rows.flatMap((c) => {
    const mode = route.paymentMode === 'COD' ? c.cod : c.prepaid;
    if (isCourierExcluded(route, c.code) ||
        [mode, c.is_serviceable, c.delivery].some((flag) => flag != null && flag !== '' && !yes(flag))) return [];
    // A pickup-only service is never a forward delivery option. Rate rows
    // without payment flags can still be used when they quote this route.
    if (useMatrix && (mode == null || mode === '') && !yes(c.delivery) && !yes(c.is_serviceable)) return [];
    return [{
      ...c.raw,
      logistics: c.code.toLowerCase(),
      s_type: c.s_type.trim().toLowerCase(),
      serviceType: c.serviceType,
      pickup: c.pickup,
      cod: c.cod,
      prepaid: c.prepaid,
    }];
  });
}

const isCustomCourierMode = (mode) => mode === 'air' || mode === 'surface';

function couriersForPincode(reply, pincode) {
  const data = reply?.data ?? reply;
  if (data && !Array.isArray(data) && Object.keys(data).some(key => /^\d{6}$/.test(key))) {
    return extractIThinkCouriers(data[pincode]);
  }
  return extractIThinkCouriers(data);
}

async function discoverIThinkCouriers(provider, route, useMatrix = false, { explicitModes = false } = {}) {
  const { from, to, paymentMode, weight, length, width, height, productMrp } = route;
  if (!useMatrix) {
    const rates = await provider.getAvailableCouriers({ sourcePincode: from, destinationPincode: to, paymentMode, weight, length, width, height, productMrp });
    return eligibleCouriers(extractIThinkCouriers(rates), route, false);
  }

  // The domestic pincode API checks only one pincode per request.
  const [deliveryReply, pickupReply] = await Promise.all([
    provider.checkServiceability(from, to),
    provider.checkServiceability(from, from),
  ]);
  const delivery = couriersForPincode(deliveryReply, to);
  const pickup = couriersForPincode(pickupReply, from);
  if (explicitModes && [deliveryReply, pickupReply].some(reply =>
    reply == null || /^(error|failed|failure|false)$/i.test(String(reply.status ?? '').trim()))) {
    throw new Error('iThink could not confirm serviceability for both pincodes.');
  }
  if (!explicitModes && (!delivery.length || !pickup.length)) throw new Error('iThink did not return courier serviceability data for both pincodes');

  const pickupServices = pickup.filter((courier) => yes(courier.pickup));
  const matching = delivery.flatMap((courier) => {
    const code = courier.code.toLowerCase();
    const origin = pickupServices.filter((option) => option.code.toLowerCase() === code);
    if (explicitModes && !isCustomCourierMode(courier.serviceType.toLowerCase())) return [];
    const services = courier.serviceType ? [courier.serviceType] :
      ['delhivery', 'bluedart'].includes(code) ? ['surface', 'air'] : ['surface'];
    return services
      .filter((service) => origin.some((option) =>
        !option.serviceType || option.serviceType.toLowerCase() === service.toLowerCase()))
      .map((service) => ({ ...courier, s_type: service }));
  });
  return eligibleCouriers(matching, route, true);
}

async function getCustomIThinkCouriers(provider, route) {
  if (![route.from, route.to].every(pin => /^\d{6}$/.test(pin))) {
    throw new Error('Enter valid pickup and delivery pincodes before checking couriers.');
  }
  const options = await discoverIThinkCouriers(provider, route, true, { explicitModes: true });
  return [...new Map(options.map(({ logistics, s_type }) => [
    courierKey({ logistics, s_type }), { logistics, s_type },
  ])).values()];
}

function courierQuote(courier) {
  const raw = courier.raw || courier;
  const amount = raw.total_charges ?? raw.total_amount ?? raw.freight_charges ?? raw.shipping_charge ?? raw.rate;
  const value = Number(amount);
  return amount != null && amount !== '' && Number.isFinite(value) && value >= 0 ? value : null;
}

function isQuotedIThinkService(courier, route) {
  const payment = route.paymentMode === 'COD' ? courier.cod : courier.prepaid;
  return Boolean(courier.serviceType) && yes(payment) &&
    (courier.pickup == null || courier.pickup === '' || yes(courier.pickup)) && courierQuote(courier) > 0;
}

function orderIThinkOptions(options, route) {
  const preferredIndex = (courier) => route.preferred.findIndex((name) =>
    courier.logistics.toLowerCase().includes(name));
  const quote = (courier) => courierQuote(courier) ?? Infinity;
  // Sort order:
  //   1. Pincode-override courier first (monthly pincode priority)
  //   2. Preferred courier list (admin-configured top three)
  //   3. Within the same courier: surface before air
  //   4. Lowest quote wins across couriers
  //   5. Admin preference order breaks price ties
  //   6. Surface before air as final tiebreak across different couriers
  //   7. Alphabetical on logistics name as stable sort
  const isSurface = (c) => /surface|ground|standard|econom/i.test(c.s_type);
  return [...options].sort((a, b) => {
    const pincodeRank = Number(isPincodeCourier(route, b)) - Number(isPincodeCourier(route, a));
    if (pincodeRank) return pincodeRank;
    const ai = preferredIndex(a); const bi = preferredIndex(b);
    if ((ai >= 0) !== (bi >= 0)) return ai >= 0 ? -1 : 1;
    // Same courier: surface before air
    if (a.logistics === b.logistics) {
      const surfaceRank = Number(isSurface(b)) - Number(isSurface(a));
      if (surfaceRank) return surfaceRank;
    }
    return quote(a) - quote(b) || (ai < 0 ? Infinity : ai) - (bi < 0 ? Infinity : bi)
      || String(a.logistics).localeCompare(String(b.logistics))
      || (isSurface(a) ? 0 : 1) - (isSurface(b) ? 0 : 1)
      || String(a.s_type).localeCompare(String(b.s_type));
  });
}

module.exports = { isPincodeCourier, getIThinkRoute, describeIThinkRoute, isCourierExcluded, courierKey, discoverIThinkCouriers, getCustomIThinkCouriers, isCustomCourierMode, orderIThinkOptions, isQuotedIThinkService, isCourierRouteRejection, isUnconfirmedIThinkBooking, ITHINK_RECOVERY_ORDER_STATES, canRecoverIThinkBooking, isActiveIThinkRecovery, reviewedCourierKey, makeRecoveryStatus, isIThinkCod, calculateIThinkShipmentDimensions };
