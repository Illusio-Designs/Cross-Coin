/**
 * Unit tests for orderIThinkOptions — surface must beat air regardless of price.
 */
jest.mock('../../services/settingsHelper.js', () => ({
  getSetting: jest.fn().mockResolvedValue(''),
}));
jest.mock('../../services/iThinkPincodePriority.js', () => ({
  getCourierPriority: jest.fn().mockResolvedValue(null),
}));

const { orderIThinkOptions } = require('../../services/iThinkCourierRouting.js');

const route = {
  preferred: ['delhivery'],
  excluded: [],
  paymentMode: 'Prepaid',
  pincodeCourier: null,
};

function courier(logistics, s_type, charge = 100) {
  return { logistics, s_type, raw: { total_charges: charge }, cod: 'Yes', prepaid: 'Yes', pickup: 'Yes' };
}

test('surface from same courier beats air from same courier even when air is cheaper', () => {
  const options = [
    courier('delhivery', 'air', 50),    // cheaper but air
    courier('delhivery', 'surface', 80), // more expensive but surface, same courier
  ];
  const sorted = orderIThinkOptions(options, route);
  expect(sorted[0].s_type).toBe('surface');
});

test('preferred courier air beats non-preferred courier surface', () => {
  const options = [
    courier('delhivery', 'air', 50),      // preferred, air
    courier('xpressbees', 'surface', 80), // not preferred, surface
  ];
  const sorted = orderIThinkOptions(options, route);
  // delhivery is preferred so it comes first even though it's air
  expect(sorted[0].logistics).toBe('delhivery');
});

test('two surface couriers are sorted by preference then price', () => {
  const options = [
    courier('xpressbees', 'surface', 60),
    courier('delhivery', 'surface', 80),
  ];
  const sorted = orderIThinkOptions(options, route);
  // delhivery is preferred even though it costs more
  expect(sorted[0].logistics).toBe('delhivery');
});

test('two air couriers fall back to price order', () => {
  const options = [
    courier('xpressbees', 'air', 60),
    courier('delhivery', 'air', 80),
  ];
  const sorted = orderIThinkOptions(options, route);
  // delhivery preferred, still wins
  expect(sorted[0].logistics).toBe('delhivery');
});

test('pincode courier is always first regardless of service type', () => {
  const pinRoute = { ...route, pincodeCourier: 'amazon' };
  const options = [
    courier('delhivery', 'surface', 50),
    courier('amazon', 'air', 200),
  ];
  const sorted = orderIThinkOptions(options, pinRoute);
  expect(sorted[0].logistics).toBe('amazon');
});
