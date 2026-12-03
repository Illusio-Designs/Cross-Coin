const { QueryTypes } = require('sequelize');
const { sequelize } = require('../config/db.js');
const { Order } = require('../model/orderModel.js');
const { auditLog } = require('./orderService.js');

const ACTION = 'delivery_call_logged';
const RECENT_CALL_LIMIT = 50;
const summaryFields = `a.id, a.order_id, a.performed_by AS staff_id, a.created_at,
  u.username AS staff_name, JSON_UNQUOTE(JSON_EXTRACT(a.metadata, '$.reason')) AS reason`;
const fromAudit = 'FROM order_audit_logs a LEFT JOIN users u ON u.id = a.performed_by';

function deliveryCallHistory(orderId) {
  return sequelize.query(`SELECT ${summaryFields} ${fromAudit}
    WHERE a.order_id = :orderId AND a.action = :action ORDER BY a.id DESC LIMIT ${RECENT_CALL_LIMIT}`, {
    replacements: { orderId, action: ACTION },
    type: QueryTypes.SELECT,
  });
}

function latestDeliveryCalls(orderIds) {
  if (!orderIds.length) return Promise.resolve([]);
  return sequelize.query(`SELECT ${summaryFields} ${fromAudit}
    INNER JOIN (
      SELECT MAX(id) AS id FROM order_audit_logs
      WHERE order_id IN (:orderIds) AND action = :action GROUP BY order_id
    ) latest ON latest.id = a.id`, {
    replacements: { orderIds, action: ACTION },
    type: QueryTypes.SELECT,
  });
}

async function recordDeliveryCall({ orderId, actorId, role, reason, requestId }) {
  return sequelize.transaction(async (transaction) => {
    const order = await Order.findByPk(orderId, { attributes: ['id', 'status'], transaction, lock: true });
    if (!order) return { status: 'missing' };

    const findCall = () => sequelize.query(`SELECT ${summaryFields} ${fromAudit}
      WHERE a.order_id = :orderId AND a.action = :action AND a.performed_by = :actorId
        AND JSON_UNQUOTE(JSON_EXTRACT(a.metadata, '$.request_id')) = :requestId LIMIT 1`, {
      replacements: { orderId, action: ACTION, actorId, requestId },
      type: QueryTypes.SELECT,
      transaction,
    });

    const [existing] = await findCall();
    if (existing) return { status: 'saved', call: existing };
    if (order.status !== 'out for delivery') return { status: 'ineligible' };

    await auditLog(order.id, ACTION, actorId, role, { reason, request_id: requestId }, transaction);
    const [call] = await findCall();
    if (!call?.reason) throw new Error('Saved delivery call could not be read back.');
    return { status: 'saved', call };
  });
}

module.exports = { deliveryCallHistory, latestDeliveryCalls, recordDeliveryCall };
