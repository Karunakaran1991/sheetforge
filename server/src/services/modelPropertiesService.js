/**
 * Reads the model's property database (model.sdb, SQLite) from a Revit
 * translation.
 *
 * The file covers the whole model and can be hundreds of MB, so this is the
 * fallback for modelIndexService.
 */
const initSqlJs = require('sql.js');
const { apsRequest, rawRequest } = require('./apsClient');

// The whole file is held in memory while it is read. Large models reach
// several hundred MB.
const MAX_DB_BYTES = 1024 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

// data_type codes used by the property database.
const TYPE_BOOLEAN = 1;
const TYPE_DOUBLE = 3;
const TYPE_FLOAT = 4;
const TYPE_DB_KEY = 11; // link to another element, not a value

function findPropertyDbUrn(manifest) {
    const queue = [...(manifest?.derivatives || [])];
    while (queue.length) {
        const node = queue.shift();
        if (node.mime === 'application/autodesk-db' && node.urn) return node.urn;
        queue.push(...(node.children || []));
    }
    return null;
}

async function downloadPropertyDb(token, encodedUrn, manifest, region) {
    const dbUrn = findPropertyDbUrn(manifest);
    if (!dbUrn) throw new Error('translation has no property database');

    const signed = await apsRequest(token).get(
        `/modelderivative/v2/designdata/${encodedUrn}/manifest/${encodeURIComponent(dbUrn)}/signedcookies`,
        { headers: { region } }
    );
    if (signed.data.size > MAX_DB_BYTES) {
        throw new Error(`property database is too large (${Math.round(signed.data.size / 1048576)} MB)`);
    }
    console.log(`[derivative] downloading property database (${Math.round((signed.data.size || 0) / 1048576)} MB)`);
    const cookie = (signed.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
    const file = await rawRequest({
        method: 'get',
        url: signed.data.url,
        headers: { Cookie: cookie },
        responseType: 'arraybuffer',
        timeout: DOWNLOAD_TIMEOUT_MS
    });
    return file.data;
}

function queryRows(db, sql) {
    const stmt = db.prepare(sql);
    const rows = [];
    try {
        while (stmt.step()) rows.push(stmt.getAsObject());
    } finally {
        stmt.free();
    }
    return rows;
}

function formatValue(value, attr) {
    if (value == null) return '';
    if (attr.data_type === TYPE_BOOLEAN) return Number(value) ? 'Yes' : 'No';
    if ((attr.data_type === TYPE_DOUBLE || attr.data_type === TYPE_FLOAT)
        && value !== '' && Number.isFinite(Number(value))) {
        return String(Number(Number(value).toFixed(3)));
    }
    return String(value);
}

/**
 * Turn an element's values [{ name, category, value, measured }] into
 * { parameters, measured }. Two parameters can have the same name in different
 * groups; the plain name then gets the first one with a value, and one from
 * "Other", Revit's catch-all group, only when there is nothing else.
 */
function toParameters(values) {
    const parameters = {};
    const measured = new Set();
    const ordered = [...values].sort((a, b) => (a.category === 'Other') - (b.category === 'Other'));
    for (const { name, value, measured: isMeasured } of ordered) {
        if (!parameters[name]) parameters[name] = value;
        if (isMeasured) measured.add(name);
    }
    return { parameters, measured };
}

/**
 * Where parameters with the same name hold different values, also add each of
 * them as "Name [Group]" on every element, so the user can tell them apart.
 */
function addSameNameParameters(elements) {
    const clashing = new Set();
    for (const el of elements) {
        for (const { name, value } of el.values) {
            if (value !== '' && value !== el.parameters[name]) clashing.add(name);
        }
    }
    for (const el of elements) {
        for (const { name, category, value } of el.values) {
            if (!clashing.has(name)) continue;
            const key = `${name} [${category || 'No group'}]`;
            if (!el.parameters[key]) el.parameters[key] = value;
        }
    }
}

/**
 * Sort elements { label, values } into sheets and Project Information. Each sheet is listed twice: as an element, "Sheet [673265]", and
 * as a published view. Keep one, preferring the element.
 */
function groupElements(elements) {
    const sheets = new Map();
    let project = null;
    for (const { label, values } of elements) {
        const el = { label, values, ...toParameters(values) };
        const isElement = /\[\d+\]$/.test(el.label);
        if ('Appears In Sheet List' in el.parameters) {
            const number = el.parameters['Sheet Number'] || '';
            const name = el.parameters['Sheet Name'] || '';
            if (!number) continue;
            const id = JSON.stringify([el.parameters['Sheet Collection'] || '', number, name]);
            if (isElement || !sheets.has(id)) {
                sheets.set(id, { number, name, ...el });
            }
        } else if (/^Project Information\b/i.test(el.label)) {
            project = el;
        }
    }
    addSameNameParameters([...sheets.values()]);
    if (project) addSameNameParameters([project]);
    return { sheets: [...sheets.values()], projectInfo: project?.parameters || {} };
}

// Title blocks are the elements that repeat their sheet's number along with one of these.
const TITLE_BLOCK_FIELDS = ['Sheet Issue Date', 'Drawn By', 'Checked By', 'Designed By', 'Approved By'];
// How measurements are written: "841.000 mm".
const UNIT_TEXT = { millimeters: 'mm', meters: 'm', degrees: '°' };

function formatMeasured(value, uom) {
    const unit = (/unit:([A-Za-z]+)/.exec(uom) || [])[1] || uom;
    if (value === '' || !Number.isFinite(Number(value))) return String(value);
    return `${Number(value).toFixed(3)} ${UNIT_TEXT[unit] || unit}`;
}

/**
 * Title blocks as [{ number, name, parameters, typeParameters }], in model order.
 * `elements` is as for groupElements, with the element's `id` and for each value
 * also `raw` and `uom`. `findByName(names)` returns the elements with those names.
 */
async function readTitleBlocks(elements, findByName) {
    const parametersOf = (els) => toParameters(els.flatMap((el) => el.values).map((v) => (
        v.uom ? { ...v, value: formatMeasured(v.raw, v.uom) } : v))).parameters;

    const blocks = [...elements]
        .filter((el) => /\[\d+\]$/.test(el.label)
            && !el.values.some((v) => v.name === 'Appears In Sheet List')
            && el.values.some((v) => TITLE_BLOCK_FIELDS.includes(v.name)))
        .sort((a, b) => a.id - b.id)
        // "A1 Metric [123456]" is of the type "A1 Metric".
        .map((el) => ({ type: el.label.replace(/\s*\[\d+\]$/, '').trim(), parameters: parametersOf([el]) }))
        .filter((b) => b.parameters['Sheet Number']);

    const types = [...new Set(blocks.map((b) => b.type))].filter(Boolean);
    const typeElements = await findByName(types);
    const typeParameters = new Map(types.map((t) =>
        [t, parametersOf(typeElements.filter((el) => el.label.trim() === t))]));

    return blocks.map(({ type, parameters }) => ({
        number: parameters['Sheet Number'],
        name: parameters['Sheet Name'] || '',
        parameters,
        typeParameters: typeParameters.get(type) || {}
    }));
}

/**
 * Returns { sheets, projectInfo, titleBlocks }.
 *   sheets:      [{ number, name, parameters, measured }]
 *   projectInfo: parameters of the Project Information element
 *   titleBlocks: see readTitleBlocks
 * `measured` holds the names of parameters stored as a bare number with a unit.
 */
async function parsePropertyDb(buffer) {
    const SQL = await initSqlJs();
    const db = new SQL.Database(buffer);
    try {
        const attrs = new Map(queryRows(db, 'SELECT * FROM _objects_attr').map((a) => [a.id, a]));
        const idsOf = (name) => [...attrs.values()].filter((a) => a.name === name).map((a) => a.id);

        // Only sheets have "Appears In Sheet List"; only the Project
        // Information element has "Project Name".
        const markers = [...idsOf('Appears In Sheet List'), ...idsOf('Project Name')];
        if (!markers.length) return { sheets: [], projectInfo: {}, titleBlocks: [] };

        /** Elements whose id is in the result of `idQuery`, in id order. */
        const readElements = (idQuery) => {
            const elements = new Map();
            for (const row of queryRows(db, `
                SELECT e.entity_id, e.attribute_id, v.value
                FROM _objects_eav e JOIN _objects_val v ON v.id = e.value_id
                WHERE e.entity_id IN (${idQuery})`)) {
                const attr = attrs.get(row.attribute_id);
                if (!attr) continue;
                let el = elements.get(row.entity_id);
                if (!el) elements.set(row.entity_id, el = { id: row.entity_id, label: '', values: [] });
                if (attr.category === '__name__') { el.label = String(row.value); continue; }
                if ((attr.category || '').startsWith('__') || attr.data_type === TYPE_DB_KEY) continue;

                el.values.push({
                    name: attr.display_name || attr.name,
                    category: attr.category || '',
                    value: formatValue(row.value, attr),
                    measured: !!attr.data_type_context,
                    raw: row.value,
                    uom: attr.data_type_context
                });
            }
            return [...elements.values()];
        };

        const elements = readElements(`SELECT entity_id FROM _objects_eav
            WHERE attribute_id IN (${[...markers, ...TITLE_BLOCK_FIELDS.flatMap(idsOf)].join(',')})`);
        const nameIds = [...attrs.values()].filter((a) => a.category === '__name__').map((a) => a.id);
        const findByName = async (names) => (names.length ? readElements(`SELECT e.entity_id
            FROM _objects_eav e JOIN _objects_val v ON v.id = e.value_id
            WHERE e.attribute_id IN (${nameIds.join(',')})
            AND v.value IN (${names.map((n) => `'${n.replace(/'/g, "''")}'`).join(',')})`) : []);
        // Awaited here, because the database is closed afterwards.
        const titleBlocks = await readTitleBlocks(elements, findByName);
        return { ...groupElements(elements), titleBlocks };
    } finally {
        db.close();
    }
}

async function getModelProperties(token, encodedUrn, manifest, region) {
    return parsePropertyDb(await downloadPropertyDb(token, encodedUrn, manifest, region));
}

module.exports = {
    TITLE_BLOCK_FIELDS, getModelProperties, parsePropertyDb, formatValue, groupElements, readTitleBlocks
};
