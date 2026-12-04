'use strict';

const { randomUUID } = require('crypto');
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../config/db.js');
const { logger } = require('../config/logging.js');

const sql = (statement, replacements = [], options = {}) => sequelize.query(statement, { replacements, ...options });
const rows = (statement, values) => sql(statement, values, { type: QueryTypes.SELECT });
let schema;

function ensureSchema() {
  schema ||= sql(`CREATE TABLE IF NOT EXISTS whatsapp_message_work (
    message_id INT PRIMARY KEY, conversation_id INT NOT NULL, kind VARCHAR(12) NOT NULL, state VARCHAR(12) NOT NULL,
    details TEXT NOT NULL, lease CHAR(36) NULL, updated_at DATETIME NOT NULL,
    KEY idx_whatsapp_message_work_due (state, updated_at, message_id),
    KEY idx_whatsapp_message_work_conversation (conversation_id, kind, message_id)
  ) ENGINE=InnoDB`).catch(error => {
    schema = null;
    throw error;
  });
  return schema;
}

function queue(messageId, conversationId, kind, details, transaction) {
  return sql(`INSERT INTO whatsapp_message_work (message_id, conversation_id, kind, state, details, updated_at)
    VALUES (?, ?, ?, 'queued', ?, UTC_TIMESTAMP())
    ON DUPLICATE KEY UPDATE state = 'queued', details = VALUES(details), lease = NULL, updated_at = UTC_TIMESTAMP()`,
  [messageId, conversationId, kind, JSON.stringify(details)], { transaction });
}

async function runMessage(messageId) {
  const lease = randomUUID();
  await sql(`UPDATE whatsapp_message_work job
    LEFT JOIN whatsapp_message_work earlier ON earlier.conversation_id = job.conversation_id
      AND earlier.kind = job.kind AND earlier.message_id < job.message_id AND earlier.state IN ('queued', 'running')
    SET job.state = 'running', job.lease = ?, job.updated_at = UTC_TIMESTAMP()
    WHERE job.message_id = ? AND job.state = 'queued' AND earlier.message_id IS NULL`, [lease, messageId]);
  const [job] = await rows('SELECT conversation_id, kind, details FROM whatsapp_message_work WHERE message_id = ? AND lease = ?', [messageId, lease]);
  if (!job) return false;

  let state = 'done';
  try {
    const controller = require('../controller/whatsappController.js');
    await controller.processSavedMessage(messageId, job.kind, JSON.parse(job.details));
  } catch (error) {
    // A send or courier action may already have been accepted by the provider.
    // Leave an explicit review state instead of automatically duplicating it.
    state = 'unconfirmed';
    await markUnconfirmed(messageId, job.kind);
    logger.warn(`[WhatsApp] ${job.kind} message ${messageId} needs review: ${error.message}`);
  }
  await sql("UPDATE whatsapp_message_work SET state = ?, lease = NULL, details = '{}', updated_at = UTC_TIMESTAMP() WHERE message_id = ? AND lease = ?",
    [state, messageId, lease]);
  const [next] = await rows(`SELECT message_id FROM whatsapp_message_work
    WHERE conversation_id = ? AND kind = ? AND state = 'queued' ORDER BY message_id LIMIT 1`, [job.conversation_id, job.kind]);
  if (next) startSoon(next.message_id);
  return true;
}

async function markUnconfirmed(id, kind) {
  const { WhatsappMessage } = require('../model/whatsappConversationModel.js');
  const reason = kind === 'outbound'
    ? 'Send could not be verified. Check the conversation before sending again.'
    : 'Automated action could not be verified. Review this customer reply.';
  await WhatsappMessage.update({ error_reason: reason }, { where: { id, ...(kind === 'outbound' ? { status: 'sending' } : {}) } });
  require('./notificationService.js').notifyWhatsAppChanged('status');
}

function startSoon(id) {
  setImmediate(() => runMessage(id).catch(error => logger.warn(`[WhatsApp] could not process queued message ${id}: ${error.message}`)));
}

async function run() {
  await ensureSchema();
  const stale = await rows(`SELECT message_id, kind, lease FROM whatsapp_message_work
    WHERE state = 'running' AND updated_at < UTC_TIMESTAMP() - INTERVAL 10 MINUTE ORDER BY updated_at LIMIT 50`);
  for (const job of stale) {
    await markUnconfirmed(job.message_id, job.kind);
    await sql(`UPDATE whatsapp_message_work SET state = 'unconfirmed', lease = NULL, details = '{}', updated_at = UTC_TIMESTAMP()
      WHERE message_id = ? AND state = 'running' AND lease = ?`, [job.message_id, job.lease]);
  }

  const pending = await rows("SELECT message_id FROM whatsapp_message_work WHERE state = 'queued' ORDER BY message_id LIMIT 50");
  for (const job of pending) await runMessage(job.message_id);
  return `Processed ${pending.length} queued WhatsApp messages · ${stale.length} for review`;
}

module.exports = { ensureSchema, queue, startSoon, run };
