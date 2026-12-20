// Top-level orchestration. State lives here; the other modules are pure UI.

const state = {
    source: null,
    target: null,
    deliveryMode: 'acc',
    sheetsData: null,
    sheetsName: null, // model the sheets belong to
    exportId: null,
    extractedFiles: null,
    running: false // an export is in progress
};

document.addEventListener('DOMContentLoaded', async () => {
    // Auth status
    let status = null;
    try { status = await api.get('/api/auth/status'); } catch { /* network error — treat as logged out */ }

    // Reveal the token-login block only if the server permits it.
    if (status?.token_login_enabled) document.getElementById('token-login-block').classList.remove('hidden');

    if (status?.authenticated) showApp(status.login_method);
    else showLogin();

    // URL error hint
    const params = new URLSearchParams(location.search);
    if (params.get('error')) {
        const map = {
            state_mismatch: 'Login aborted — security check failed. Please try again.',
            auth_failed:    'Authentication failed. Please try again.',
            no_code:        'Autodesk did not return an authorization code.'
        };
        const e = document.getElementById('login-error');
        e.textContent = map[params.get('error')] || 'Authentication failed.';
        e.classList.remove('hidden');
        history.replaceState({}, '', '/');
    }

    document.getElementById('token-login-btn')?.addEventListener('click', handleTokenLogin);
    document.getElementById('token-input')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') handleTokenLogin();
    });
    document.getElementById('logout-btn').addEventListener('click', () => (location.href = '/auth/logout'));

    // Theme toggle
    document.getElementById('theme-toggle').addEventListener('click', () => {
        const isDark = document.documentElement.classList.toggle('dark');
        try { localStorage.setItem('theme', isDark ? 'dark' : 'light'); } catch {}
    });

    document.querySelectorAll('input[name="delivery"]').forEach((r) => {
        r.addEventListener('change', (e) => {
            state.deliveryMode = e.target.value;
            document.getElementById('target-section').style.display =
                state.deliveryMode === 'zip' ? 'none' : '';
            updateRunButton();
            updateDeliverySummary();
        });
    });
    document.getElementById('run-btn').addEventListener('click', handleRun);
    document.getElementById('early-read-btn').addEventListener('click', handleEarlyRead);
    document.getElementById('clear-cache').addEventListener('click', handleClearCache);
    document.getElementById('preview-excel').addEventListener('click', exportPreviewToExcel);

    naming.init({ onChange: updateArrangeSummary, onPick: updatePickedSheets });

    installStepCollapse();
});

// ----- Step accordion -----
const STEP_CARDS = ['source-card', 'params-card', 'arrange-card', 'preview-card', 'delivery-card'];

function installStepCollapse() {
    STEP_CARDS.forEach((id) => {
        const card = document.getElementById(id);
        const heading = card.querySelector('.step-heading');
        heading.addEventListener('click', () => toggleStep(id));
    });
}

function toggleStep(id, force) {
    const card = document.getElementById(id);
    const collapsed = force == null
        ? !card.classList.contains('collapsed')
        : !!force;
    card.classList.toggle('collapsed', collapsed);
    card.querySelector('.step-heading').setAttribute('aria-expanded', String(!collapsed));
}

function collapseStep(id)  { toggleStep(id, true);  }
function expandStep(id)    {
    const card = document.getElementById(id);
    if (card.hidden) card.hidden = false;
    toggleStep(id, false);
}

// Update the inline summary shown in a collapsed heading.
function setStepSummary(spanId, text) {
    const el = document.getElementById(spanId);
    if (el) el.textContent = text;
}

function updateSourceSummary() {
    const s = state.source;
    setStepSummary('source-summary', s ? `· ${s.name}` : '');
}
function updateParamsSummary() {
    const cfg = naming.getConfig();
    const n = cfg.pattern.length;
    setStepSummary('params-summary', n ? `· ${n} parameter${n === 1 ? '' : 's'} selected` : '');
}
function updateArrangeSummary() {
    const cfg = naming.getConfig();
    if (!cfg.pattern.length) { setStepSummary('arrange-summary', ''); return; }
    // Mirror the preview format: join field short-labels with the chosen separators.
    const shorten = (k) => k.includes('.') ? k.split('.').slice(1).join('.') : k;
    let s = '';
    for (let i = 0; i < cfg.pattern.length; i++) {
        if (i > 0) s += cfg.separators[i - 1] || '';
        s += `{${shorten(cfg.pattern[i])}}`;
    }
    setStepSummary('arrange-summary', `· ${s}`);
    // Refresh the params summary too — it depends on the same pattern.
    updateParamsSummary();
}
function updateDeliverySummary() {
    const labels = { acc: 'Upload to ACC', zip: 'Download ZIP', both: 'Upload + ZIP' };
    let s = labels[state.deliveryMode] || '';
    if (state.deliveryMode !== 'zip' && state.target) s += ` → ${state.target.name}`;
    setStepSummary('delivery-summary', s ? `· ${s}` : '');
}

function showLogin() {
    document.getElementById('login-screen').classList.add('active');
    document.getElementById('app-screen').classList.remove('active');
}
function showApp(method) {
    document.getElementById('login-screen').classList.remove('active');
    document.getElementById('app-screen').classList.add('active');
    document.getElementById('auth-badge').textContent = method === 'oauth' ? 'Autodesk' : 'Token';
    mountTree('source-tree', 'source', handleSourceSelect);
}

async function handleTokenLogin() {
    const token = document.getElementById('token-input').value.trim();
    if (!token) return;
    try {
        await api.post('/auth/token-login', { access_token: token });
        showApp('token');
    } catch (err) {
        const e = document.getElementById('login-error');
        e.textContent = err.message;
        e.classList.remove('hidden');
    }
}

// The model load in progress. Picking another model aborts it, so a slow model
// that finishes late cannot replace the newer choice.
let modelLoad = null;

async function handleSourceSelect(sel) {
    modelLoad?.abort();
    const load = modelLoad = new AbortController();
    load.startedAt = Date.now();
    state.source = sel;
    state.sheetsData = null; // belongs to the previous model
    updateRunButton();
    document.getElementById('params-ui').classList.add('hidden');
    const status = document.getElementById('sheets-status');
    status.textContent = '';
    resetEarlyRead();
    const el = document.getElementById('selected-source');
    el.textContent = sel.name;
    el.classList.remove('hidden');
    updateSourceSummary();

    if (!sel.versionUrn) {
        el.textContent = `${sel.name} — no version URN found, cannot export`;
        return;
    }

    expandStep('params-card');
    collapseStep('source-card');
    status.textContent = 'Checking the model…';
    try {
        sel.versionUrn = await getLatestVersion(sel, load.signal);
        if (load.signal.aborted) return;
        showLoadProgress(sel.versionUrn, load);
        const data = await api.post('/api/metadata/sheets', {
            versionUrn: sel.versionUrn,
            projectId: sel.projectId,
            ...(state.runningUrn && { keepUrn: state.runningUrn })
        }, load.signal);
        if (load.signal.aborted) return;
        showSheets(data, load.startedAt);
    } catch (err) {
        await load.earlyRead; // an early read may still succeed
        if (load.signal.aborted) return;
        status.textContent = `Failed to load sheets after ${formatDuration(Date.now() - load.startedAt)}: ${err.message}`;
    } finally {
        // Stops showLoadProgress and any early read.
        if (!load.signal.aborted) {
            load.abort();
            resetEarlyRead();
        }
    }
}

/**
 * The model's newest version right now. The folder list may be older than the
 * last time the model was published.
 */
async function getLatestVersion(sel, signal) {
    if (!sel.projectId || !sel.itemId) return sel.versionUrn;
    const r = await api.get(`/api/projects/${encodeURIComponent(sel.projectId)}/items/${encodeURIComponent(sel.itemId)}/versions`, signal);
    const versions = (r.data || []).map((v) => ({ id: v.id, number: v.attributes?.versionNumber || 0 }));
    versions.sort((a, b) => b.number - a.number);
    return versions[0]?.id || sel.versionUrn;
}

/** "4.2 s" or "3 min 37 s". */
function formatDuration(ms) {
    if (ms < 59950) return `${(ms / 1000).toFixed(1)} s`;
    const seconds = Math.round(ms / 1000);
    return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/** `startedAt` is when the model was picked, to show how long loading it took. */
function showSheets(data, startedAt) {
    state.sheetsData = data;
    state.sheetsName = state.source.name;
    document.getElementById('sheets-status').textContent =
        `Loaded ${data.sheets.length} sheet(s) in ${formatDuration(Date.now() - startedAt)}; ${data.parameterKeys.length} parameter(s) available.${data.notice ? ` ${data.notice}` : ''}`;
    naming.setData(data.parameterKeys, data.sheets, null, state.source.itemId);
    document.getElementById('params-ui').classList.remove('hidden');
    document.getElementById('arrange-card').hidden = false;
    document.getElementById('preview-card').hidden = false;
    document.getElementById('delivery-card').hidden = false;
    updateParamsSummary();
    updateArrangeSummary();
    updateDeliverySummary();

    if (!document.getElementById('target-tree').dataset.mounted) {
        mountTree('target-tree', 'target', handleTargetSelect);
        document.getElementById('target-tree').dataset.mounted = '1';
    }
    updatePickedSheets();
}

function updatePickedSheets() {
    const { count, total } = naming.getPicked();
    setStepSummary('preview-summary', count === total ? `· all ${total} sheets` : `· ${count} of ${total} sheets`);
    document.getElementById('preview-excel').disabled = !count;
    updateRunButton();
}

async function handleClearCache() {
    const btn = document.getElementById('clear-cache');
    const note = document.getElementById('cache-note');
    if (state.running) { // the export still needs its PDFs
        note.textContent = 'An export is running. Clear the memory when it has finished.';
        return;
    }
    btn.disabled = true;
    try {
        const { models, pdfBytes } = await api.post('/api/metadata/clear-cache');
        const freed = [
            models && `${models} loaded model${models === 1 ? '' : 's'}`,
            pdfBytes && `${Math.max(1, Math.round(pdfBytes / 1048576))} MB of exported PDFs`
        ].filter(Boolean).join(' and ');
        note.textContent = freed
            ? `Memory cleared: ${freed}. Pick a model again to read it fresh from Autodesk.`
            : 'There was nothing in memory to clear.';
    } catch (err) {
        note.textContent = `The memory could not be cleared: ${err.message}`;
    } finally {
        btn.disabled = false;
    }
}

function exportPreviewToExcel() {
    const { headers, rows } = naming.getPreviewTable();
    const url = URL.createObjectURL(xlsx.build('Sheets', headers, rows));
    const a = document.createElement('a');
    a.href = url;
    const model = (state.sheetsName || 'Model').replace(/\.rvt$/i, '').replace(/[<>:"/\\|?*]/g, '_');
    a.download = `${model} - sheet list.xlsx`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function resetEarlyRead() {
    document.getElementById('early-read').hidden = true;
    document.getElementById('early-read-btn').disabled = false;
    document.getElementById('early-read-note').textContent = '';
}

/** Read the sheets without waiting for Autodesk; the normal wait carries on meanwhile. */
function handleEarlyRead() {
    modelLoad.earlyRead = readEarly(modelLoad);
}

async function readEarly(load) {
    const btn = document.getElementById('early-read-btn');
    const note = document.getElementById('early-read-note');
    btn.disabled = true;
    note.textContent = 'Trying to read the sheets. This can take a few minutes for a large model…';
    try {
        const data = await api.post('/api/metadata/sheets',
            { versionUrn: state.source.versionUrn, early: true }, load.signal);
        if (load.signal.aborted) return;
        load.abort(); // no need to wait any longer
        resetEarlyRead();
        showSheets(data, load.startedAt);
    } catch {
        if (load.signal.aborted) return;
        btn.disabled = false;
        note.textContent = 'The sheets can’t be read yet. Still waiting for Autodesk; you can try again in a few minutes.';
    }
}

/** Keep the Step 2 status line up to date until `signal` is aborted. */
async function showLoadProgress(versionUrn, { signal, startedAt }) {
    for (let delay = 1000; ; delay = 3000) {
        await sleep(delay);
        if (signal.aborted) return;
        let progress = null;
        try {
            progress = await api.post('/api/metadata/progress', { versionUrn }, signal);
        } catch { /* only informational: try again next time */ }
        if (signal.aborted) return;
        if (!progress) continue;
        if (progress.canReadEarly) document.getElementById('early-read').hidden = false;

        const seconds = Math.round((Date.now() - startedAt) / 1000);
        const waited = seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
        const what = progress.stage === 'reading'
            ? 'Reading sheet parameters'
            : `Autodesk is processing this model${progress.percent == null ? '' : `: ${progress.percent}%`}`;
        document.getElementById('sheets-status').textContent = `${what} (waited ${waited})…`;
    }
}

function handleTargetSelect(sel) {
    state.target = sel;
    const el = document.getElementById('selected-target');
    el.textContent = sel.name;
    el.classList.remove('hidden');
    updateRunButton();
    updateDeliverySummary();
}

function updateRunButton() {
    const btn = document.getElementById('run-btn');
    const label = document.getElementById('run-btn-label');
    const needsTarget = state.deliveryMode !== 'zip';
    const ready = state.source?.versionUrn && state.sheetsData && naming.getPicked().count && (!needsTarget || state.target);
    btn.disabled = !ready || state.running;
    label.textContent = state.deliveryMode === 'zip'
        ? 'Download ZIP'
        : state.deliveryMode === 'both'
            ? 'Upload to ACC + Download ZIP'
            : 'Upload to ACC';
}

async function handleRun() {
    const btn = document.getElementById('run-btn');
    const progress = document.getElementById('progress');
    const fill = document.getElementById('progress-fill');
    const text = document.getElementById('progress-text');
    const result = document.getElementById('result');
    // Fixed for the whole run, so later changes on the page cannot mix models.
    const source = state.source;
    const cfg = naming.getConfig();
    const picked = naming.getPicked();
    state.running = true;
    state.runningUrn = source.versionUrn;
    let exportId = null;
    btn.disabled = true;
    progress.classList.remove('hidden');
    result.classList.add('hidden');
    fill.style.width = '5%';
    text.textContent = 'Triggering export…';

    try {
        const trig = await api.post('/api/export/trigger', {
            projectId: source.projectId,
            versionUrns: [source.versionUrn]
        });
        exportId = trig.id || trig.exportId;
        state.exportId = exportId;
        fill.style.width = '15%';
        text.textContent = 'Export running on ACC…';

        let doneData;
        for (let i = 0; i < 120; i++) {
            await sleep(5000);
            const s = await api.get(`/api/export/${source.projectId}/${exportId}/status`);
            const st = (s.status || '').toLowerCase();
            if (['successful', 'completed', 'success', 'partialsuccess'].includes(st)) {
                doneData = s; break;
            }
            if (st === 'failed') throw new Error(s.result?.error?.message || 'Export failed');
            fill.style.width = (15 + Math.min(i, 40)) + '%';
            text.textContent = `Export running (${st || 'pending'})…`;
        }
        if (!doneData) throw new Error('Export timed out');
        const signedUrl = doneData.result?.output?.signedUrl || doneData.signedUrl || doneData.downloadUrl;

        fill.style.width = '60%';
        text.textContent = 'Downloading + extracting PDFs…';
        const ext = await api.post('/api/export/extract', { signedUrl, exportId });
        state.extractedFiles = ext.files;

        fill.style.width = '75%';
        text.textContent = 'Computing renames…';
        const prev = await api.post('/api/export/preview', {
            exportId, versionUrn: source.versionUrn,
            pattern: cfg.pattern, separators: cfg.separators, placeholder: cfg.placeholder,
            ...(picked.ids && { sheetIds: picked.ids })
        });
        // Without this, an empty file list would mean "every file" to the server.
        if (!prev.rows.length) throw new Error('Autodesk returned no PDFs for the ticked sheets.');
        renderFileTable(prev.rows);
        const missing = prev.missing?.length ? ` No PDF was returned for: ${prev.missing.join(', ')}.` : '';

        const mode = state.deliveryMode;
        const fileIds = getCheckedFileIds();

        if (mode === 'acc' || mode === 'both') {
            fill.style.width = '85%';
            text.textContent = 'Uploading renamed PDFs to ACC…';
            const up = await api.post('/api/upload/acc', {
                exportId,
                versionUrn: source.versionUrn,
                fileIds,
                pattern: cfg.pattern, separators: cfg.separators, placeholder: cfg.placeholder,
                targetProjectId: state.target.projectId,
                targetFolderId: state.target.folderId
            });
            applyUploadStatuses(up.results);
            result.className = 'alert ' + (up.successCount === up.totalCount ? 'alert-success' : 'alert-error');
            result.textContent = `Uploaded ${up.successCount}/${up.totalCount} to ${state.target.name}.${missing}`;
            result.classList.remove('hidden');
        }

        if (mode === 'zip' || mode === 'both') {
            fill.style.width = '95%';
            text.textContent = 'Building ZIP…';
            await downloadZip(exportId, source.versionUrn, cfg, fileIds);
            if (mode === 'zip') {
                result.className = 'alert alert-success';
                result.textContent = `Downloaded ${fileIds.length} renamed file(s) as ZIP.${missing}`;
                result.classList.remove('hidden');
            }
        }

        fill.style.width = '100%';
        text.textContent = 'Done';
    } catch (err) {
        console.error(err);
        result.className = 'alert alert-error';
        result.textContent = err.message;
        result.classList.remove('hidden');
    } finally {
        state.running = false;
        state.runningUrn = null;
        // The server need not keep the PDFs. If this fails they expire by themselves.
        if (exportId) api.post('/api/export/release', { exportId }).catch(() => {});
        updateRunButton(); // stays disabled if another model is still loading
    }
}

function renderFileTable(rows) {
    const wrap = document.getElementById('file-table-wrap');
    wrap.classList.remove('hidden');
    const tbody = wrap.querySelector('tbody');
    tbody.innerHTML = '';
    rows.forEach((row) => {
        const tr = document.createElement('tr');
        tr.dataset.fileId = row.id;
        tr.innerHTML = `
            <td><input type="checkbox" class="row-cb" checked /></td>
            <td>${escapeHtml(row.oldName)}</td>
            <td>${escapeHtml(row.newName)}</td>
            <td>${row.matchedSheet ? escapeHtml(row.matchedSheet.sheetNumber + ' — ' + row.matchedSheet.sheetName) : '<span class="muted">no match</span>'}</td>
            <td class="status-col status-pending">—</td>
        `;
        tbody.appendChild(tr);
    });
    document.getElementById('select-all').onchange = (e) => {
        tbody.querySelectorAll('.row-cb').forEach((cb) => (cb.checked = e.target.checked));
    };
}

function getCheckedFileIds() {
    return [...document.querySelectorAll('#file-table tbody tr')]
        .filter((tr) => tr.querySelector('.row-cb').checked)
        .map((tr) => tr.dataset.fileId);
}

function applyUploadStatuses(results) {
    const rows = [...document.querySelectorAll('#file-table tbody tr')]
        .filter((tr) => tr.querySelector('.row-cb').checked);
    results.forEach((r, i) => {
        const cell = rows[i]?.querySelector('.status-col');
        if (!cell) return;
        cell.textContent = r.status === 'success' ? '✓ uploaded' : `✗ ${r.error || 'error'}`;
        cell.className = 'status-col ' + (r.status === 'success' ? 'status-success' : 'status-error');
    });
}

async function downloadZip(exportId, versionUrn, cfg, fileIds) {
    const r = await fetch('/api/export/zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            exportId, versionUrn,
            pattern: cfg.pattern, separators: cfg.separators, placeholder: cfg.placeholder,
            fileIds
        })
    });
    if (!r.ok) throw new Error('ZIP download failed');
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'sheets.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}
