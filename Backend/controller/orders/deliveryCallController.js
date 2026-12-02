const { logger } = require('../../config/logging.js');
const { effectiveRoles } = require('../../middleware/authMiddleware.js');
const { recordDeliveryCall } = require('../../services/deliveryCallService.js');

async function addDeliveryCall(req, res) {
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId < 1) {
    return res.status(400).json({ success: false, message: 'Invalid order ID.' });
  }
  try {
    const result = await recordDeliveryCall({
      orderId,
      actorId: req.user.id,
      role: effectiveRoles(req.user).includes('admin') ? 'admin' : 'order_manager',
      reason: req.body.reason,
      requestId: req.body.request_id,
    });
    if (result.status === 'missing') return res.status(404).json({ success: false, message: 'Order not found.' });
    if (result.status === 'ineligible') {
      return res.status(409).json({ success: false, message: 'This order is no longer out for delivery.' });
    }
    return res.json({ success: true, call: result.call });
  } catch (error) {
    logger.error('addDeliveryCall failed:', error);
    return res.status(500).json({ success: false, message: 'Could not save the delivery call. Try again.' });
  }
}

module.exports = { addDeliveryCall };
