const express = require('express');
const authMiddleware = require('../middleware/auth');
const { asyncHandler } = require('../middleware/error');
const { getSheets, getSheetsEarly, clearSheetsCache, getLoadProgress } = require('../services/derivativeService');
const { clearExportCache } = require('../services/exportService');
const { validateBody, VERSION_URN, PROJECT_ID } = require('../middleware/validate');

const router = express.Router();

/**
 * Progress of a /sheets request that is still running, or null.
 * Declared before authMiddleware on purpose: /sheets may have refreshed the
 * token without having answered yet, so a second refresh from here would reuse
 * the old refresh token. This only reads memory and needs no Autodesk token.
 */
router.post('/progress',
    (req, res, next) => (req.session?.access_token
        ? next()
        : res.status(401).json({ error: 'Unauthorized. Please log in.' })),
    validateBody({ versionUrn: { required: true, re: VERSION_URN } }),
    (req, res) => res.json(getLoadProgress(req.body.versionUrn))
);

router.use(authMiddleware);
router.use('/sheets', validateBody({
    versionUrn: { required: true, re: VERSION_URN },
    projectId: { re: PROJECT_ID },
    keepUrn: { re: VERSION_URN }
}));

/**
 * Return the sheet list + per-sheet parameters for a Revit version URN.
 * The version URN comes from the Data Management API `included` sideload
 * (type=versions). No need to URL-encode it here — the frontend passes it
 * in the request body. `early: true` reads them without waiting for Autodesk to
 * finish processing the model.
 * This always reads from Autodesk, and forgets the models loaded before, except
 * `keepUrn`: the one an export that is still running needs.
 */
router.post('/sheets', asyncHandler(async (req, res) => {
    const { versionUrn, projectId, keepUrn } = req.body;
    if (req.body.early !== true) clearSheetsCache(keepUrn);
    const read = req.body.early === true ? getSheetsEarly : getSheets;
    const data = await read(req.session.access_token, versionUrn, projectId);
    res.json(data);
}));

/**
 * Clear the models and exported PDFs kept in memory. This is for the whole
 * server, so it also affects anyone else who is using it.
 */
router.post('/clear-cache', (req, res) => {
    const models = clearSheetsCache();
    const pdfBytes = clearExportCache();
    console.log(`[cache] cleared ${models} model(s) and ${Math.round(pdfBytes / 1048576)} MB of PDFs`);
    res.json({ models, pdfBytes });
});

module.exports = router;
