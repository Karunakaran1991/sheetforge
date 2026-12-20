/**
 * Reads the sheet, title block and Project Information parameters through Autodesk's Model
 * Properties API: an index of the model that is filtered on their side, so only
 * the matching rows are downloaded (about 1 MB where the property database of
 * the same model is 450 MB). Needs a finished translation and the project id.
 */
const zlib = require('zlib');
const { apsRequest, stripProjectPrefix } = require('./apsClient');
const { TITLE_BLOCK_FIELDS, formatValue, groupElements, readTitleBlocks } = require('./modelPropertiesService');

// The first read of a version waits for Autodesk to build its index (30 s for a
// large model). After this the caller falls back to the property database.
const WAIT_LIMIT_MS = 3 * 60 * 1000;
const POLL_MS = 2000;
const MAX_RATE_LIMIT_RETRIES = 5;
// Field types, as the codes formatValue knows from the property database.
const TYPE_CODES = { Boolean: 1, Double: 3 };

/** Rows of a line-delimited JSON file, which may still be gzipped. */
function parseLines(data) {
    let buf = Buffer.from(data);
    if (buf[0] === 0x1F && buf[1] === 0x8B) buf = zlib.gunzipSync(buf);
    return buf.toString('utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

/** Run `fn`, waiting and retrying when Autodesk answers 429 (rate limited). */
async function withRateLimitRetry(fn) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (err.response?.status !== 429 || attempt >= MAX_RATE_LIMIT_RETRIES) throw err;
            // Honour Retry-After (seconds) when sent, else back off 5s, 10s, 20s...
            const header = err.response.headers?.['retry-after'];
            const seconds = header && Number.isFinite(Number(header)) ? Number(header) : 5 * 2 ** attempt;
            const waitMs = Math.min(60, seconds) * 1000 + Math.floor(Math.random() * 500);
            console.warn(`[derivative] rate limited, retrying in ${Math.round(waitMs / 1000)}s (attempt ${attempt + 1})`);
            await new Promise((r) => setTimeout(r, waitMs));
        }
    }
}

async function waitUntilFinished(first, refresh) {
    const start = Date.now();
    for (let job = first; ; job = await refresh()) {
        if (job.state === 'FINISHED') return;
        if (job.state === 'FAILED') {
            throw new Error(`index job failed: ${(job.errors || []).map((e) => e.title || e.type).join(', ') || 'no reason given'}`);
        }
        if (Date.now() - start > WAIT_LIMIT_MS) throw new Error(`index is still ${job.state}`);
        await new Promise((r) => setTimeout(r, POLL_MS));
    }
}

/** Opens the index: { fields: Map(key -> field), query(filter) => rows }. */
async function openIndex(token, projectId, versionUrn, region) {
    const base = `/construction/index/v2/projects/${stripProjectPrefix(projectId)}/indexes`;
    const headers = { 'x-ads-region': region };
    const client = apsRequest(token);
    const aps = {
        get: (...args) => withRateLimitRetry(() => client.get(...args)),
        post: (...args) => withRateLimitRetry(() => client.post(...args))
    };
    const getJson = async (url) => (await aps.get(url, { headers })).data;
    const getLines = async (url) =>
        parseLines((await aps.get(url, { headers, responseType: 'arraybuffer' })).data);

    // Starts building the index when there is none yet.
    const status = (await aps.post(`${base}:batch-status`, { versions: [{ versionUrn }] }, { headers })).data;
    const index = (Array.isArray(status) ? status : status.indexes)[0];
    const indexUrl = `${base}/${index.indexId}`;
    await waitUntilFinished(index, () => getJson(indexUrl));

    const fields = new Map((await getLines(`${indexUrl}/fields`)).map((f) => [f.key, f]));
    async function query(filter) {
        const job = (await aps.post(`${indexUrl}/queries`, { query: filter }, { headers })).data;
        const queryUrl = `${indexUrl}/queries/${job.queryId}`;
        await waitUntilFinished(job, () => getJson(queryUrl));
        return getLines(`${queryUrl}/properties`);
    }
    return { fields, query };
}

/** An index row as { id, label, values }; see groupElements for the values. */
function toElement(row, fields) {
    const el = { id: Number(row.svf2Id), label: '', values: [] };
    // propsIgnored holds the ones Autodesk leaves out when comparing versions.
    for (const [key, value] of Object.entries({ ...row.propsIgnored, ...row.props })) {
        const field = fields.get(key);
        if (!field) continue;
        if (field.category === '__name__') { el.label = String(value); continue; }
        if ((field.category || '').startsWith('__') || field.type === 'DbKey') continue;
        el.values.push({
            name: field.name,
            category: field.category || '',
            value: formatValue(value, { data_type: TYPE_CODES[field.type] }),
            measured: !!field.uom,
            raw: value,
            uom: field.uom
        });
    }
    return el;
}

/**
 * Returns { sheets, projectInfo, titleBlocks }, the same as getModelProperties.
 */
async function getIndexedProperties(token, projectId, versionUrn, region) {
    const { fields, query } = await openIndex(token, projectId, versionUrn, region);
    const named = (names) => [...fields.values()].filter((f) =>
        names.includes(f.name) && !(f.category || '').startsWith('__'));
    // Only sheets have "Appears In Sheet List"; only the Project Information
    // element has "Project Name".
    const markers = named(['Appears In Sheet List', 'Project Name']);
    if (!markers.length) throw new Error('the index has no sheet or project fields');

    const rows = await query({
        $or: [...markers, ...named(TITLE_BLOCK_FIELDS)].map((f) => ({ $notnull: `s.props.${f.key}` }))
    });
    const elements = rows.map((row) => toElement(row, fields));
    const nameField = [...fields.values()].find((f) => f.category === '__name__');
    const findByName = async (names) => (nameField && names.length
        ? (await query({
            $or: names.map((n) => ({ $eq: [`s.props.${nameField.key}`, `'${n.replace(/'/g, "''")}'`] }))
        })).map((row) => toElement(row, fields))
        : []);
    return { ...groupElements(elements), titleBlocks: await readTitleBlocks(elements, findByName) };
}

module.exports = { getIndexedProperties };
