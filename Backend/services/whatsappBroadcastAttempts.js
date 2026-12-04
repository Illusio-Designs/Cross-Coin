'use strict';

const { randomUUID } = require('crypto');
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../config/db.js');

let schema;
function ensureSchema() {
  schema ||= sequelize.query(`CREATE TABLE IF NOT EXISTS whatsapp_broadcast_attempts (
    broadcast_id INT NOT NULL, recipient_key VARCHAR(64) NOT NULL,
    token CHAR(36) NOT NULL, state VARCHAR(16) NOT NULL, wa_message_id VARCHAR(100) NULL,
    started_at DATETIME NOT NULL, PRIMARY KEY (broadcast_id, recipient_key)
  ) ENGINE=InnoDB`).catch(error => {
    schema = null;
    throw error;
  });
  return schema;
}

async function claim(broadcastId, recipientKey) {
  const token = randomUUID();
  await sequelize.query(`INSERT INTO whatsapp_broadcast_attempts (broadcast_id, recipient_key, token, state, started_at)
    VALUES (?, ?, ?, 'submitting', UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE token = token`,
  { replacements: [broadcastId, recipientKey, token] });
  const [row] = await sequelize.query('SELECT token FROM whatsapp_broadcast_attempts WHERE broadcast_id = ? AND recipient_key = ?',
    { replacements: [broadcastId, recipientKey], type: QueryTypes.SELECT });
  return row?.token === token ? token : null;
}

function finish(broadcastId, recipientKey, token, state, waMessageId = null) {
  return sequelize.query(`UPDATE whatsapp_broadcast_attempts SET state = ?, wa_message_id = ?
    WHERE broadcast_id = ? AND recipient_key = ? AND token = ?`,
  { replacements: [state, waMessageId, broadcastId, recipientKey, token] });
}

function recipients(broadcastId) {
  return sequelize.query(`SELECT recipient_key, state FROM whatsapp_broadcast_attempts WHERE broadcast_id = ?`,
    { replacements: [broadcastId], type: QueryTypes.SELECT });
}

async function unconfirmedCounts(ids) {
  await ensureSchema();
  return sequelize.query(`SELECT broadcast_id, COUNT(*) AS total FROM whatsapp_broadcast_attempts
    WHERE broadcast_id IN (:ids) AND (state = 'unconfirmed' OR
      (state = 'submitting' AND started_at < UTC_TIMESTAMP() - INTERVAL 10 MINUTE))
    GROUP BY broadcast_id`, { replacements: { ids }, type: QueryTypes.SELECT });
}

module.exports = { ensureSchema, claim, finish, recipients, unconfirmedCounts };
