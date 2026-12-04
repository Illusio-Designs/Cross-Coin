'use strict';

const { QueryTypes } = require('sequelize');
const { sequelize } = require('../config/db.js');
const { phoneHash } = require('../utils/encryption.js');

let schema;
function ensureSchema() {
  schema ||= sequelize.query(`CREATE TABLE IF NOT EXISTS whatsapp_marketing_consent (
    phone_hash CHAR(64) NOT NULL, brand_id INT NOT NULL,
    source VARCHAR(32) NOT NULL, opt_in_at DATETIME NOT NULL,
    PRIMARY KEY (phone_hash, brand_id), KEY idx_wa_marketing_consent_brand (brand_id)
  ) ENGINE=InnoDB`).catch(error => {
    schema = null;
    throw error;
  });
  return schema;
}

async function recordOptIn(phone, brandId, transaction) {
  const hash = phoneHash(phone);
  if (!hash || !Number(brandId)) return false;
  await sequelize.query(`INSERT INTO whatsapp_marketing_consent (phone_hash, brand_id, source, opt_in_at)
    VALUES (?, ?, 'whatsapp_start', UTC_TIMESTAMP())
    ON DUPLICATE KEY UPDATE source = VALUES(source), opt_in_at = UTC_TIMESTAMP()`,
  { replacements: [hash, brandId], transaction });
  return true;
}

async function revokeOptIn(phone, transaction) {
  const hash = phoneHash(phone);
  if (!hash) return;
  await sequelize.query('DELETE FROM whatsapp_marketing_consent WHERE phone_hash = ?',
    { replacements: [hash], transaction });
}

async function hasOptIn(phone, brandId) {
  const hash = phoneHash(phone);
  if (!hash || !Number(brandId)) return false;
  await ensureSchema();
  const [record] = await sequelize.query('SELECT 1 FROM whatsapp_marketing_consent WHERE phone_hash = ? AND brand_id = ?',
    { replacements: [hash, brandId], type: QueryTypes.SELECT });
  return Boolean(record);
}

async function listOptIns(brandId) {
  await ensureSchema();
  return sequelize.query(`SELECT brand_id, phone_hash FROM whatsapp_marketing_consent${brandId ? ' WHERE brand_id = ?' : ''}`,
    { replacements: brandId ? [brandId] : [], type: QueryTypes.SELECT });
}

module.exports = { ensureSchema, recordOptIn, revokeOptIn, hasOptIn, listOptIns };
