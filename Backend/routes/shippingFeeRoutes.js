const express = require('express');
const {
    getAllShippingFees,
    createShippingFee,
    updateShippingFee,
    getShippingFeeByType,
    deleteShippingFee
} = require('../controller/shippingFeeController.js');
const { isAuthenticated, isOrderManager, isAdmin } = require('../middleware/authMiddleware.js');

const router = express.Router();

// ── Dashboard → Shipping & courier (registered before '/:type') ──────────
const shippingAdmin = require('../services/shippingAdminService.js');
// Every brand's fees / free-delivery threshold / COD limit, courier account and webhook summary.
router.get('/admin/overview', isAuthenticated, isOrderManager, async (req, res) => {
    try { res.json({ success: true, ...(await shippingAdmin.overview()) }); }
    catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
router.get('/admin/stale-shipments', isAuthenticated, isOrderManager, async (_req, res) => {
    try { res.json({ success: true, rows: await shippingAdmin.staleShipments() }); }
    catch { res.status(503).json({ success: false, message: 'Could not load delayed shipments.' }); }
});
// Save one brand: { prepaidFee, codFee, offerCod, freeOver, codMax }
router.put('/admin/brand/:brandId', isAuthenticated, isOrderManager, async (req, res) => {
    try {
        const result = await shippingAdmin.saveBrand(parseInt(req.params.brandId, 10), req.body || {}, req.user?.id || null);
        if (result.errors) return res.status(400).json({ success: false, message: 'Some amounts need fixing', errors: result.errors });
        res.json({ success: true, ...(await shippingAdmin.overview()) });
    } catch (err) { res.status(err.status || 500).json({ success: false, message: err.message }); }
});

const multer = require('multer');
const priorityWorkbook = require('../services/iThinkPincodePriority.js');
const receiveWorkbook = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 1 } }).single('workbook');
router.get('/admin/pincode-priority', isAuthenticated, isOrderManager, async (_req, res) => {
    try { res.json({ success: true, ...(await priorityWorkbook.getSummary()) }); }
    catch { res.status(503).json({ success: false, message: 'The courier priority workbook is temporarily unavailable.' }); }
});
function uploadPriority(run) {
    return (req, res) => receiveWorkbook(req, res, async (uploadError) => {
        if (uploadError) return res.status(400).json({ success: false, message: 'Choose a single .xlsx workbook up to 8 MB.' });
        try {
            res.json({ success: true, ...(await run(req.file?.buffer, String(req.body?.month || ''))) });
        } catch (error) {
            // Preserve validation/database detail for the dashboard. The
            // generic message made malformed workbooks and unavailable tables
            // indistinguishable and forced operators to inspect server logs.
            res.status(error.status || 500).json({ success: false, message: error.message || 'Could not process the priority workbook.' });
        }
    });
}
const auditWorkbook = require('../services/adminAuditService.js').auditMutation('shipping', 'Courier priority workbook');
router.post('/admin/pincode-priority/preview', isAuthenticated, isAdmin, uploadPriority(priorityWorkbook.previewWorkbook));
router.post('/admin/pincode-priority', isAuthenticated, isAdmin, auditWorkbook, uploadPriority(priorityWorkbook.importWorkbook));
router.post('/admin/pincode-priority/rollback', isAuthenticated, isAdmin, auditWorkbook, async (_req, res) => {
    try { res.json({ success: true, ...(await priorityWorkbook.rollbackWorkbook()) }); }
    catch (error) { res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Could not restore the priority workbook.' }); }
});

// Public routes
router.get('/', getAllShippingFees);
router.get('/:type', getShippingFeeByType);

// Order Manager routes
router.post('/', isAuthenticated, isOrderManager, createShippingFee);
router.put('/:id', isAuthenticated, isOrderManager, updateShippingFee);
router.delete('/:id', isAuthenticated, isOrderManager, deleteShippingFee);

module.exports = router;
