/**
 * Model Derivative service: ensure a Revit version URN is translated, then
 * harvest sheet + title-block parameters.
 *
 * Strategy:
 *   1. Wait for translation (SVF/SVF2).
 *   2. GET /metadata → list model views. Each 2D view IS a sheet.
 *   3. Read all sheet, title-block and project parameters in one go from
 *      Autodesk's model index, or else from the model's property database.
 *   4. Match title blocks with the sheets by number and name, and flatten the
 *      parameters under "Sheet.*" and "TitleBlock.*" prefixes.
 *   5. Add project-wide values to every sheet under "ProjectInfo.*".
 */
const { apsRequest } = require('./apsClient');
const { getModelProperties } = require('./modelPropertiesService');
const { getIndexedProperties } = require('./modelIndexService');

// Models as they were last read. Only for naming the PDFs of the model on the
// page: picking a model always reads it again and forgets the others.
const sheetsCache = new Map();
const CACHE_TTL_MS = 30 * 60 * 1000;

// Results read before the translation finished. Kept apart from sheetsCache so
// that picking the model again reads the full list; only the export steps, which
// must use the sheets the user is looking at, fall back to these.
const earlySheets = new Map();

// Project of each version loaded so far, for the export steps that only have the URN.
const projectOfUrn = new Map();

/** Forget every loaded model except `keepUrn`. Returns how many were forgotten. */
function clearSheetsCache(keepUrn) {
    const urns = new Set([...sheetsCache.keys(), ...earlySheets.keys()]);
    urns.delete(keepUrn);
    for (const urn of urns) {
        sheetsCache.delete(urn);
        earlySheets.delete(urn);
    }
    return urns.size;
}

// What getSheets is doing right now, by URN, so the UI can show it:
// { stage: 'translating', percent: number|null, canReadEarly } or { stage: 'reading' }.
const loadProgress = new Map();

function getLoadProgress(urn) {
    return loadProgress.get(urn) || null;
}

function toBase64Urn(urn) {
    return Buffer.from(urn, 'utf8').toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

// ────────────────────── Region ──────────────────────

// Model Derivative data lives in a regional data center, chosen with the
// `region` header (Autodesk defaults to US when it is omitted).
const REGIONS = ['US', 'EMEA', 'AUS'];

/** Best guess from the storage part of the URN, e.g. "urn:adsk.wipprodanz:...". */
function regionFromUrn(urn) {
    const storage = (/^urn:adsk\.([^:]+):/i.exec(urn) || [])[1] || '';
    if (/aus|anz/i.test(storage)) return 'AUS';
    if (/emea|eu/i.test(storage)) return 'EMEA';
    return 'US';
}

/**
 * Find the region that serves this URN. A region holding a manifest wins;
 * otherwise the first one answering 404 (reachable, not translated yet).
 * If every region refuses, the error from the best-guess region is thrown.
 */
async function resolveRegion(token, urn) {
    const guess = regionFromUrn(urn);
    const storage = (/^urn:adsk\.([^:]+):/i.exec(urn) || [])[1] || 'unknown';
    let untranslated = null;
    let firstError = null;
    for (const region of [guess, ...REGIONS.filter((r) => r !== guess)]) {
        try {
            await getManifest(token, urn, region);
            console.log(`[derivative] storage=${storage} region=${region} manifest found`);
            return region;
        } catch (err) {
            const status = err.response?.status;
            console.warn(`[derivative] storage=${storage} region=${region} manifest -> ${status || err.code || err.message}`);
            if (![400, 401, 403, 404].includes(status)) throw err;
            if (status === 404) untranslated = untranslated || region;
            firstError = firstError || err;
        }
    }
    if (untranslated) return untranslated;
    throw firstError;
}

// ────────────────────── Translation ──────────────────────

async function startTranslation(token, urn, region = 'US') {
    const encoded = toBase64Urn(urn);
    console.log(`[derivative] Starting translation region=${region}`);
    try {
        await apsRequest(token).post('/modelderivative/v2/designdata/job', {
            input: { urn: encoded },
            output: {
                formats: [{ type: 'svf2', views: ['2d', '3d'] }]
            }
        }, {
            headers: { 'Content-Type': 'application/json', 'x-ads-force': 'true', region }
        });
    } catch (err) {
        console.error(`[derivative] startTranslation failed: ${err.response?.status}`);
        throw err;
    }
}

async function getManifest(token, urn, region) {
    const r = await apsRequest(token).get(
        `/modelderivative/v2/designdata/${toBase64Urn(urn)}/manifest`,
        { headers: { region } }
    );
    return r.data;
}

const isDone = (node) => /^(success|complete|partialsuccess)$/i.test(node.status || '');

/**
 * True when the manifest marks the converted model, or at least one of its 2D
 * views, as finished although the job as a whole is still running.
 */
function canReadEarly(manifest) {
    return (manifest.derivatives || [])
        .filter((d) => /^svf2?$/i.test(d.outputType || ''))
        .some((d) => isDone(d) || (d.children || []).some((c) => c.role === '2d' && isDone(c)));
}

/** One line with the status of each part of the job, for the log. */
function describeParts(manifest) {
    return (manifest.derivatives || []).map((d) => {
        const counts = {};
        (d.children || []).forEach((c) => {
            const key = `${c.role || c.type || 'part'}:${c.status || 'no status'}`;
            counts[key] = (counts[key] || 0) + 1;
        });
        const parts = Object.entries(counts).map(([k, n]) => `${k} x${n}`).join(', ');
        return `${d.outputType || 'output'}=${d.status || 'no status'}${parts ? ` (${parts})` : ''}`;
    }).join('; ') || 'none listed';
}

/**
 * Names of the Revit view/sheet sets each published view belongs to. Autodesk
 * lists them as "ViewSets" on the views of a Revit manifest; the field is not in
 * their documentation, so every shape that makes sense is accepted.
 * Returns a lookup function (view) => [set names].
 */
function readViewSets(manifest) {
    const byGuid = new Map();
    const byName = new Map();
    const shapes = new Set();
    const queue = [...(manifest.derivatives || [])];
    while (queue.length) {
        const node = queue.shift();
        queue.push(...(node.children || []));
        if (node.role !== '2d' || node.ViewSets == null) continue;

        const raw = Array.isArray(node.ViewSets) ? node.ViewSets : [node.ViewSets];
        // Text is logged with its words masked: only the punctuation matters here.
        const first = typeof raw[0] === 'string' ? `"${raw[0].replace(/[\p{L}\p{N}]+/gu, 'x')}"` : typeof raw[0];
        shapes.add(`${Array.isArray(node.ViewSets) ? 'list of ' : ''}${raw.length ? first : 'nothing'}`);
        const names = [...new Set(raw
            .map((v) => (v && typeof v === 'object' ? v.name ?? v.Name : v))
            .filter((v) => v != null)
            .map((v) => String(v).trim())
            .filter(Boolean))];
        [node.guid, ...(node.children || []).map((c) => c.guid)]
            .filter(Boolean).forEach((guid) => byGuid.set(guid, names));
        // A name used by two views cannot tell them apart.
        if (node.name) byName.set(node.name, byName.has(node.name) ? [] : names);
    }
    if (shapes.size) console.log(`[derivative] ViewSets stored as: ${[...shapes].slice(0, 20).join(', ')}`);
    return (view) => byGuid.get(view.guid) || byName.get(view.name) || [];
}

async function waitForTranslation(token, urn, region, { timeoutMs = 10 * 60 * 1000, intervalMs = 5000 } = {}) {
    const start = Date.now();
    let translationStarted = false;
    let lastParts = null;
    while (Date.now() - start < timeoutMs) {
        let manifest;
        try {
            manifest = await getManifest(token, urn, region);
            console.log(`[derivative] manifest status=${manifest.status} progress=${manifest.progress || ''}`);
            const percent = /(\d+)\s*%/.exec(manifest.progress || '');
            loadProgress.set(urn, {
                stage: 'translating',
                percent: percent ? Number(percent[1]) : null,
                canReadEarly: canReadEarly(manifest)
            });
            const parts = describeParts(manifest);
            if (parts !== lastParts) console.log(`[derivative] parts: ${parts}`);
            lastParts = parts;
        } catch (err) {
            if (err.response?.status === 404) {
                if (!translationStarted) {
                    await startTranslation(token, urn, region);
                    translationStarted = true;
                    loadProgress.set(urn, { stage: 'translating', percent: null });
                }
                await sleep(intervalMs);
                continue;
            }
            throw err;
        }
        const status = (manifest.status || '').toLowerCase();
        if (status === 'success' || status === 'partialsuccess') return manifest;
        if (status === 'failed') throw new Error(`Translation failed: ${manifest.progress || ''}`);
        await sleep(intervalMs);
    }
    throw new Error('Translation timed out');
}

// ────────────────────── Metadata ──────────────────────

async function getModelViews(token, urn, region) {
    const r = await apsRequest(token).get(
        `/modelderivative/v2/designdata/${toBase64Urn(urn)}/metadata`,
        { headers: { region } }
    );
    return r.data?.data?.metadata || [];
}

/**
 * Identify which metadata views are actual sheets (not working views,
 * 3D coordination views, legends, etc.)
 */
function filterSheetViews(views) {
    return views.filter((v) => {
        if (v.role !== '2d') return false;
        const name = v.name || '';
        // Skip working views (commonly prefixed WV_ or "Working View")
        if (/^WV[_\s]/i.test(name)) return false;
        if (/^Working View/i.test(name)) return false;
        return true;
    });
}

/**
 * Parse sheet number and name from view name like "A101 - First Floor Plan".
 */
function parseViewName(name) {
    const m = (name || '').match(/^(.+?)\s+-\s+(.+)$/);
    if (m) return { sheetNumber: m[1].trim(), sheetName: m[2].trim() };
    return { sheetNumber: name || '', sheetName: '' };
}

// ────────────────────── Properties ──────────────────────

/**
 * Standard Project Information fields (Project Number, Client Name, ...) that
 * Autodesk lists in the manifest as "Document Information" for Revit files.
 */
function extractProjectInfoFromManifest(manifest) {
    const result = {};
    for (const derivative of manifest?.derivatives || []) {
        const info = derivative.properties?.['Document Information'];
        if (!info || typeof info !== 'object') continue;
        for (const [k, v] of Object.entries(info)) {
            if (k === 'RVTVersion') continue; // file format, not project data
            const key = `ProjectInfo.${k}`;
            if (!(key in result)) result[key] = stringify(v);
        }
    }
    return result;
}

/** The property-database entry for a sheet, or null when none or several fit. */
function findSheetElement(sheet, elements) {
    const number = sheet.parameters['Sheet.Sheet Number'] || sheet.sheetNumber;
    const name = sheet.parameters['Sheet.Sheet Name'] || sheet.sheetName;
    const sameNumber = elements.filter((el) => el.number === number);
    if (sameNumber.length < 2) return sameNumber[0] || null;
    // Sheet numbers can repeat across sheet collections.
    const sameName = sameNumber.filter((el) => el.name === name);
    return sameName.length === 1 ? sameName[0] : null;
}

/**
 * Add each sheet element's parameters as "Sheet.*". Returns how many sheets
 * had a matching element.
 */
function mergeSheetElements(sheets, elements) {
    const matches = sheets.map((s) => findSheetElement(s, elements));
    const matched = matches.filter(Boolean).length;
    // Without categories, title-block parameters were read as "Sheet.*". Now
    // that the real sheet parameters are known, label the others correctly.
    // Only when every sheet matched, so a key means the same on all of them.
    const relabel = matched === sheets.length;

    sheets.forEach((sheet, i) => {
        const el = matches[i];
        if (!el) return;
        const params = sheet.parameters;
        if (relabel) {
            for (const key of Object.keys(params)) {
                if (!key.startsWith('Sheet.')) continue;
                const name = key.slice('Sheet.'.length);
                if (name in el.parameters) continue;
                params[`TitleBlock.${name}`] = params[key];
                delete params[key];
            }
        }
        for (const [name, value] of Object.entries(el.parameters)) {
            const key = `Sheet.${name}`;
            // Title-block measurements are written with units; keep those.
            if (el.measured.has(name) && params[key]) continue;
            params[key] = value;
        }
    });
    return matched;
}

function stringify(v) {
    if (v == null) return '';
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
}

// ────────────────────── Main entry point ──────────────────────

/**
 * Read the sheets from Autodesk. `projectId` lets the parameters be read from
 * the model index, which is faster.
 */
async function getSheets(token, urn, projectId = projectOfUrn.get(urn)) {
    if (projectId) projectOfUrn.set(urn, projectId);
    try {
        return await loadSheets(token, urn, projectId);
    } finally {
        loadProgress.delete(urn);
    }
}

/**
 * Try to read the sheets while Autodesk is still processing the model. Throws
 * when that is not possible yet.
 */
async function getSheetsEarly(token, urn) {
    const region = await resolveRegion(token, urn);
    const manifest = await getManifest(token, urn, region);
    if (/^(success|partialsuccess)$/i.test(manifest.status || '')) return getSheets(token, urn);

    console.log('[derivative] trying to read sheets before the translation has finished');
    const data = await readSheets(token, urn, region, manifest, { early: true });
    earlySheets.set(urn, { fetchedAt: Date.now(), data });
    return data;
}

/**
 * Sheets for naming exported files: the ones the page is showing (the full list,
 * else an early one), or read again when they are no longer in memory.
 */
async function getSheetsForExport(token, urn) {
    const loaded = [sheetsCache.get(urn), earlySheets.get(urn)]
        .find((entry) => entry && Date.now() - entry.fetchedAt < CACHE_TTL_MS);
    return loaded ? loaded.data : getSheets(token, urn);
}

async function loadSheets(token, urn, projectId) {
    // 1. Ensure translated.
    const region = await resolveRegion(token, urn);
    const manifest = await waitForTranslation(token, urn, region);
    loadProgress.set(urn, { stage: 'reading' });
    return readSheets(token, urn, region, manifest, { projectId });
}

function logSource(source, start) {
    console.log(`[derivative] parameters read from the ${source} in ${((Date.now() - start) / 1000).toFixed(1)}s`);
}

/** Sheet, title-block and project parameters, from the model index when possible. */
async function readModelProperties(token, urn, region, manifest, projectId) {
    const start = Date.now();
    if (projectId) {
        try {
            const model = await getIndexedProperties(token, projectId, urn, region);
            if (!model.sheets.length) throw new Error('no sheets in the index');
            logSource('model index', start);
            return model;
        } catch (err) {
            console.warn(`[derivative] model index failed, using the property database: ${err.response?.status || err.message}`);
        }
    }
    const model = await getModelProperties(token, toBase64Urn(urn), manifest, region);
    logSource('property database', start);
    return model;
}

/**
 * Match sheet views ("A101 - Ground Floor") with title blocks from the model.
 * Returns Map(view -> parameters), without the views that have no sure match.
 * With several title blocks on a sheet the first one is used.
 */
function findTitleBlocks(views, titleBlocks) {
    const result = new Map();
    const tidy = (text) => (text || '').replace(/\s+/g, ' ').trim();
    const viewCount = new Map();
    for (const v of views) viewCount.set(tidy(v.name), (viewCount.get(tidy(v.name)) || 0) + 1);
    const byName = new Map();
    for (const block of titleBlocks || []) {
        const name = tidy(`${block.number} - ${block.name}`);
        if (!byName.has(name)) byName.set(name, block);
    }
    for (const view of views) {
        const name = tidy(view.name);
        const block = byName.get(name);
        if (!block || viewCount.get(name) > 1) continue;
        const parameters = {};
        for (const [k, v] of Object.entries(block.parameters)) parameters[`Sheet.${k}`] = v;
        for (const [k, v] of Object.entries(block.typeParameters)) parameters[`TitleBlock.${k}`] = v;
        result.set(view, parameters);
    }
    return result;
}

async function readSheets(token, urn, region, manifest, { early = false, projectId } = {}) {
    const viewSetsOf = readViewSets(manifest);

    // 2. Get model views; the 2D views are the sheets.
    const views = await getModelViews(token, urn, region);
    const sheetViews = filterSheetViews(views);
    console.log(`[derivative] ${views.length} total views, ${sheetViews.length} identified as sheets`);

    if (sheetViews.length === 0) {
        throw new Error('No sheet views found in this model');
    }

    // 3. Read the parameters. If this fails the sheets still have their number
    //    and name, so carry on and tell the user. The index needs a finished
    //    translation, so an early read does without.
    let model = { sheets: [], projectInfo: {}, titleBlocks: [] };
    let failed = false;
    const notices = [];
    try {
        model = await readModelProperties(token, urn, region, manifest, early ? null : projectId);
    } catch (err) {
        failed = true;
        console.warn(`[derivative] model parameters failed: ${err.response?.status || err.message}`);
        notices.push('Sheet and title block parameters could not be read. Select the model again to retry.');
    }

    // 4. Combine them by sheet: the title block first, then the sheet itself.
    const titleBlockOf = findTitleBlocks(sheetViews, model.titleBlocks);
    const sheets = sheetViews.map((view) => {
        const { sheetNumber, sheetName } = parseViewName(view.name);
        const parameters = titleBlockOf.get(view) || {};
        // The view name is the fallback for these two.
        if (sheetNumber && !parameters['Sheet.Sheet Number']) parameters['Sheet.Sheet Number'] = sheetNumber;
        if (sheetName && !parameters['Sheet.Sheet Name']) parameters['Sheet.Sheet Name'] = sheetName;
        return {
            objectId: view.guid,
            guid: view.guid,
            sheetNumber,
            sheetName,
            viewSets: viewSetsOf(view),
            parameters
        };
    });
    const matched = mergeSheetElements(sheets, model.sheets);
    console.log(`[derivative] ${sheets.length} sheets: ${matched} matched with a sheet element (of ${model.sheets.length}), ${titleBlockOf.size} with a title block (of ${model.titleBlocks.length})`);
    console.log(`[derivative] Revit sets: ${new Set(sheets.flatMap((s) => s.viewSets)).size}, on ${sheets.filter((s) => s.viewSets.length).length} of ${sheets.length} sheets`);
    if (!failed && matched < sheets.length) {
        notices.push(`Sheet properties were not found for ${sheets.length - matched} sheet(s).`);
    }
    if (!failed && titleBlockOf.size < sheets.length) {
        notices.push(`No title block was found for ${sheets.length - titleBlockOf.size} sheet(s), so title block parameters are empty there.`);
    }
    let notice = notices.join(' ');

    if (early) {
        if (!matched) throw new Error('Sheet parameters are not available yet');
        notice = 'Read while Autodesk was still processing this model, so some sheets or parameters may be missing. '
            + 'Pick the model again later for the full list.';
    }

    // 5. Project Information is the same for the whole model, so every sheet
    //    gets it. Values from the element itself win over the manifest's.
    const projectInfo = {};
    for (const [k, v] of Object.entries(model.projectInfo)) projectInfo[`ProjectInfo.${k}`] = v;
    const elementCount = Object.keys(projectInfo).length;
    const projectParams = { ...extractProjectInfoFromManifest(manifest), ...projectInfo };
    sheets.forEach((s) => Object.assign(s.parameters, projectParams));
    console.log(`[derivative] ${Object.keys(projectParams).length} project information parameter(s), ${elementCount} from the element`);

    // 6. Build union of all parameter keys.
    const keySet = new Set();
    sheets.forEach((s) => Object.keys(s.parameters).forEach((k) => keySet.add(k)));
    const parameterKeys = [...keySet].sort((a, b) => {
        const ga = groupRank(a);
        const gb = groupRank(b);
        if (ga !== gb) return ga - gb;
        return a.localeCompare(b);
    });

    const data = { urn, sheets, parameterKeys, notice };
    if (early) return data; // may be partial, see earlySheets
    if (failed) {
        // Don't cache, so loading the model again retries.
        console.warn('[derivative] parameters missing; result not cached');
    } else {
        sheetsCache.set(urn, { fetchedAt: Date.now(), data });
        earlySheets.delete(urn);
    }
    return data;
}

function groupRank(key) {
    const i = ['Sheet.', 'TitleBlock.', 'ProjectInfo.'].findIndex((p) => key.startsWith(p));
    return i < 0 ? 3 : i;
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

module.exports = { getSheets, getSheetsEarly, getSheetsForExport, clearSheetsCache, getLoadProgress, toBase64Urn };
