'use strict';

const express = require('express');
const multer  = require('multer');
const { authenticate, isAdmin } = require('../middleware/authMiddleware.js');
const { auditGhostAwbs, rowsToCsv, AuditInputError } = require('../services/ghostAwbAuditService.js');
const { logger } = require('../config/logging.js');

const router = express.Router();

// In-memory upload — CSV only, max 10 MB, never written to disk.
const CSV_MIMES = [
  'text/csv', 'application/csv', 'text/plain', 'application/octet-stream',
  'application/vnd.ms-excel',
];
const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok = CSV_MIMES.includes(file.mimetype) ||
               /\.(csv|txt)$/i.test(file.originalname);
    cb(ok ? null : new Error('Upload an iThink CSV export file.'), ok);
  },
});

/**
 * POST /api/admin/ghost-awb/audit
 * Body: multipart/form-data, field "file" = iThink order report CSV
 * Returns: JSON { summary, rows }
 */
router.post('/audit', authenticate, isAdmin, csvUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, message: 'Upload an iThink CSV export file.' });
  try {
    const result = await auditGhostAwbs(req.file.buffer);
    res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof AuditInputError) return res.status(400).json({ success: false, message: error.message });
    logger.error('[ghost-awb] audit failed:', error.message);
    res.status(500).json({ success: false, message: 'Could not compare the report with the orders database.' });
  }
});

/**
 * POST /api/admin/ghost-awb/export
 * Same upload as /audit but streams the result as a CSV download.
 */
router.post('/export', authenticate, isAdmin, csvUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, message: 'Upload an iThink CSV export file.' });
  try {
    const result = await auditGhostAwbs(req.file.buffer);
    const csv = rowsToCsv(result.rows);
    const filename = `ghost-awb-audit-${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send('\uFEFF' + csv); // BOM so Excel opens in UTF-8 correctly
  } catch (error) {
    if (error instanceof AuditInputError) return res.status(400).json({ success: false, message: error.message });
    logger.error('[ghost-awb] export failed:', error.message);
    res.status(500).json({ success: false, message: 'Could not export the audit results.' });
  }
});

module.exports = router;
