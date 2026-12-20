// Two-phase filename builder.
//
// Phase 1 (Step 2 in the UI) — parameter picker:
//   A sortable, filterable table. User ticks which parameters to include.
//   Output: `selected[]`.
//
// Phase 2 (Step 3 in the UI) — arrange + separators:
//   User drags the selected parameters into order and drops '-' or '_'
//   separator tiles from a tray between them. Internally the pattern row
//   is a flat list of tokens:
//       { type: 'field', key: string }
//       { type: 'sep',   ch:  '-' | '_' }
//
// Step 4 in the UI — preview:
//   Every sheet with its filename, plus extra columns the user picks. The
//   columns are only for looking at and for the Excel file. The user ticks the
//   sheets to export, one by one or by set.
//
// The backend (unchanged contract) expects:
//       pattern:    string[]   (field keys, in order)
//       separators: string[]   (separators[i] sits between pattern[i] and [i+1])
// If the user drops no separator between two fields, separators[i] === ''.
// Multiple separator tokens between fields concatenate: '-' + '_'  →  '-_'.

const naming = (function () {
    const state = {
        available: [],        // all parameter keys
        selected: new Set(),  // keys the user has ticked in Step 2
        tokens: [],           // Step 3 token list
        colors: new Map(),    // field key -> colour number, see assignColors
        sheets: [],
        columns: [],          // extra preview columns the user wants (keys)
        rows: [],             // Step 2 table rows, one per available key
        sort: null,           // { col, dir }, set by setData
        picked: new Set(),    // guids of the sheets to export
        modelId: '',          // own sheet sets are stored per model
        set: 'all',           // value of the set list, '' for a custom selection
        onPick: () => {},
        preset: null,         // { value, config } of the loaded filename settings
        onChange: () => {}
    };

    const DEFAULT_SORT = { col: 'source', dir: 1 };
    const STORAGE_KEY = 'sheetforge.step2';
    const COLUMNS_KEY = 'sheetforge.previewColumns';
    const SETS_KEY = 'sheetforge.sets';
    const PRESETS_KEY = 'sheetforge.filenameSettings';
    const GROUP_KEY = 'sheetforge.setGroup';

    // ----- Public API -----
    function init(opts) {
        state.onChange = opts.onChange || (() => {});
        state.onPick = opts.onPick || (() => {});
        document.getElementById('placeholder-input').addEventListener('input', () => {
            renderPreview(); state.onChange();
        });
        document.getElementById('params-clear').addEventListener('click', () => {
            state.selected.clear();
            syncTokensFromSelection();
            renderAll();
            state.onChange();
        });

        document.getElementById('params-save').addEventListener('click', saveSettings);
        document.getElementById('params-forget').addEventListener('click', forgetSettings);

        installParamTableHandlers();
        installSeparatorDragHandlers();
        installPatternDropHandlers();
        installPreviewHandlers();
        installSetHandlers();
        installPresetHandlers();
    }

    function setData(parameterKeys, sheetList, defaultPattern, modelId = '') {
        state.available = parameterKeys.slice();
        state.sheets = sheetList;
        state.columns = readColumns();
        state.modelId = modelId;
        resetSets();
        state.rows = state.available.map(buildRow);
        resetParamFilters();
        state.sort = { ...DEFAULT_SORT };

        const defaults = (defaultPattern && defaultPattern.length)
            ? defaultPattern
            : ['Sheet.Sheet Number', 'Sheet.Sheet Name'];
        state.selected = new Set(defaults.filter((k) => state.available.includes(k)));
        const savedSeps = applySavedSettings();
        buildTokens(savedSeps);
        state.preset = readSettings() ? { value: 'step2', config: configText() } : null;
        document.getElementById('preset-name').value = '';
        document.getElementById('preset-note').textContent = '';

        renderAll();
    }

    /** Rebuild the pattern from the ticked parameters and their separators. */
    function buildTokens(seps) {
        state.tokens = [];
        [...state.selected].forEach((k, i) => {
            if (i > 0) {
                for (const ch of seps.get(k) ?? '-') state.tokens.push({ type: 'sep', ch });
            }
            state.tokens.push({ type: 'field', key: k });
        });
    }

    function getConfig() {
        // Compress tokens into pattern[] + separators[].
        const pattern = [];
        const separators = [];
        let pendingSep = '';
        for (const t of state.tokens) {
            if (t.type === 'field') {
                if (pattern.length > 0) separators.push(pendingSep);
                pattern.push(t.key);
                pendingSep = '';
            } else {
                pendingSep += t.ch;
            }
        }
        return {
            pattern,
            separators,
            placeholder: document.getElementById('placeholder-input').value || ''
        };
    }

    // ----- Rendering -----
    function renderAll() {
        renderParamTable();
        renderSelectedCount();
        renderPattern();
        renderPreview();
    }

    // ----- Saved Step 2 + Step 3 settings (kept in this browser) -----
    function readSettings() {
        try {
            const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
            return saved && Array.isArray(saved.selected) ? saved : null;
        } catch {
            return null;
        }
    }

    function showSavedStatus(text) {
        document.getElementById('params-saved-status').textContent = text;
        document.getElementById('params-forget').hidden = !readSettings();
    }

    function saveSettings() {
        const cfg = getConfig();
        const settings = {
            selected: cfg.pattern, // ticked parameters, in filename order
            separators: cfg.separators,
            placeholder: cfg.placeholder,
            sort: state.sort,
            source: document.getElementById('param-source').value,
            show: document.getElementById('param-show').value
        };
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
        } catch {
            showSavedStatus('Settings could not be saved in this browser.');
            return;
        }
        state.preset = { value: 'step2', config: configText() };
        renderPresets();
        showSavedStatus('Settings saved, including the Step 3 separators and empty-value text. They will be applied each time you load a model in this browser.');
    }

    function forgetSettings() {
        try { localStorage.removeItem(STORAGE_KEY); } catch { /* storage blocked: nothing saved */ }
        renderPresets();
        showSavedStatus('Saved settings removed. The current selection is unchanged.');
    }

    /**
     * Apply saved parameters and placeholder. Returns the saved separator that
     * goes before each parameter (key -> text) and what this model lacks.
     */
    function applyFilename(saved) {
        const seps = new Map();
        // Settings saved by an older version have no separators or placeholder.
        saved.selected.forEach((k, i) => {
            const sep = saved.separators?.[i - 1];
            if (typeof sep === 'string' && /^[-_]*$/.test(sep)) seps.set(k, sep);
        });
        if (typeof saved.placeholder === 'string') {
            document.getElementById('placeholder-input').value = saved.placeholder;
        }

        const found = saved.selected.filter((k) => state.available.includes(k));
        const missing = saved.selected.filter((k) => !state.available.includes(k));
        // Keep the defaults when this model has none of the saved parameters.
        if (found.length || !saved.selected.length) state.selected = new Set(found);
        return { seps, found, missing };
    }

    function applySavedSettings() {
        const saved = readSettings();
        if (!saved) { showSavedStatus(''); return new Map(); }
        const { seps, missing } = applyFilename(saved);

        if (saved.sort && Object.hasOwn(COMPARE, saved.sort.col)) {
            state.sort = { col: saved.sort.col, dir: saved.sort.dir === -1 ? -1 : 1 };
        }
        for (const [id, value] of [['param-source', saved.source], ['param-show', saved.show]]) {
            const select = document.getElementById(id);
            if ([...select.options].some((o) => o.value === value)) select.value = value;
        }
        showSavedStatus(missing.length
            ? `Saved settings applied. Not in this model: ${missing.map(shortLabel).join(', ')}.`
            : 'Saved settings applied.');
        return seps;
    }

    // ----- Named filename settings (Step 3, kept in this browser) -----
    function readPresets() {
        try {
            const saved = JSON.parse(localStorage.getItem(PRESETS_KEY));
            if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return new Map();
            return new Map(Object.entries(saved).filter(([, p]) => Array.isArray(p?.selected)));
        } catch {
            return new Map();
        }
    }

    function writePresets(presets) {
        try {
            localStorage.setItem(PRESETS_KEY, JSON.stringify(Object.fromEntries(presets)));
            return true;
        } catch {
            return false;
        }
    }

    function configText() { return JSON.stringify(getConfig()); }

    /** Show the loaded settings as chosen until the filename is changed. */
    function renderPresets() {
        if (state.preset && state.preset.config !== configText()) state.preset = null;
        const presets = readPresets();
        const items = [];
        if (readSettings()) items.push(new Option('Saved in step 2 (used automatically)', 'step2'));
        [...presets.keys()].sort(compareText).forEach((name) => items.push(new Option(name, `named:${name}`)));

        const select = document.getElementById('preset-select');
        const prompt = new Option(items.length ? 'Choose settings to load' : 'Nothing saved yet', '');
        select.replaceChildren(prompt, ...items);
        select.disabled = !items.length;
        const value = state.preset?.value || '';
        select.value = items.some((o) => o.value === value) ? value : '';
        document.getElementById('preset-delete').hidden = !select.value.startsWith('named:');
    }

    function loadPreset(value) {
        const note = document.getElementById('preset-note');
        const name = value.startsWith('named:') ? value.slice(6) : '';
        const saved = name ? readPresets().get(name) : readSettings();
        if (!value || !saved) { renderPresets(); return; }

        if (!saved.selected.some((k) => state.available.includes(k))) {
            renderPresets();
            note.textContent = 'This model has none of the parameters in those settings, so nothing was changed.';
            return;
        }
        const { seps, missing } = applyFilename(saved);
        buildTokens(seps);
        state.preset = { value, config: configText() };
        document.getElementById('preset-name').value = name;
        note.textContent = missing.length
            ? `Settings loaded. Not in this model: ${missing.map(shortLabel).join(', ')}.`
            : 'Settings loaded.';
        renderAll();
        state.onChange();
    }

    function installPresetHandlers() {
        const note = document.getElementById('preset-note');
        const nameInput = document.getElementById('preset-name');
        document.getElementById('preset-select').addEventListener('change', (e) => loadPreset(e.target.value));

        const save = () => {
            const name = nameInput.value.trim();
            const cfg = getConfig();
            if (!name) { note.textContent = 'Type a name for these settings first.'; nameInput.focus(); return; }
            if (!cfg.pattern.length) { note.textContent = 'Pick at least one parameter in step 2 first.'; return; }
            const presets = readPresets();
            const replaced = presets.has(name);
            presets.set(name, { selected: cfg.pattern, separators: cfg.separators, placeholder: cfg.placeholder });
            if (!writePresets(presets)) { note.textContent = 'The settings could not be saved in this browser.'; return; }
            state.preset = { value: `named:${name}`, config: configText() };
            renderPresets();
            note.textContent = `Filename settings "${name}" ${replaced ? 'replaced' : 'saved'}.`;
        };
        document.getElementById('preset-save').addEventListener('click', save);
        nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });

        document.getElementById('preset-delete').addEventListener('click', () => {
            const name = state.preset.value.slice(6);
            const presets = readPresets();
            presets.delete(name);
            if (!writePresets(presets)) { note.textContent = 'The settings could not be deleted.'; return; }
            state.preset = null;
            nameInput.value = '';
            renderPresets();
            note.textContent = `Filename settings "${name}" deleted. The current filename is unchanged.`;
        });
    }

    // ----- Parameter table (Step 2) -----
    const SOURCE_LABELS = { Sheet: 'Sheet', TitleBlock: 'Title block', ProjectInfo: 'Project information' };
    const SOURCE_ORDER = Object.keys(SOURCE_LABELS);

    function buildRow(key) {
        const source = key.includes('.') ? key.split('.')[0] : 'Other';
        const values = state.sheets
            .map((s) => s.parameters?.[key])
            .filter((v) => v != null && v !== '');
        return {
            key,
            source,
            name: shortLabel(key),
            example: values.length ? String(values[0]) : '',
            filled: values.length
        };
    }

    function sourceRank(source) {
        const i = SOURCE_ORDER.indexOf(source);
        return i < 0 ? SOURCE_ORDER.length : i;
    }

    function compareText(a, b) {
        return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
    }

    const COMPARE = {
        selected: (a, b) => Number(state.selected.has(b.key)) - Number(state.selected.has(a.key)),
        name:     (a, b) => compareText(a.name, b.name),
        source:   (a, b) => sourceRank(a.source) - sourceRank(b.source) || compareText(a.source, b.source),
        example:  (a, b) => compareText(a.example, b.example),
        filled:   (a, b) => a.filled - b.filled
    };

    function visibleRows() {
        const text = document.getElementById('param-search').value.trim().toLowerCase();
        const source = document.getElementById('param-source').value;
        const show = document.getElementById('param-show').value;
        const { col, dir } = state.sort;
        return state.rows
            .filter((r) =>
                (!text || r.name.toLowerCase().includes(text) || r.example.toLowerCase().includes(text)) &&
                (!source || r.source === source) &&
                (show !== 'selected' || state.selected.has(r.key)) &&
                (show !== 'filled' || r.filled > 0))
            .sort((a, b) => {
                // Blank examples stay at the bottom in both directions.
                if (col === 'example' && !a.example !== !b.example) return a.example ? -1 : 1;
                return COMPARE[col](a, b) * dir || compareText(a.name, b.name) || compareText(a.key, b.key);
            });
    }

    function resetParamFilters() {
        document.getElementById('param-search').value = '';
        document.getElementById('param-show').value = '';
        const select = document.getElementById('param-source');
        const sources = [...new Set(state.rows.map((r) => r.source))]
            .sort((a, b) => sourceRank(a) - sourceRank(b) || compareText(a, b));
        select.replaceChildren(
            new Option('All sources', ''),
            ...sources.map((s) => new Option(SOURCE_LABELS[s] || s, s))
        );
    }

    function installParamTableHandlers() {
        document.getElementById('param-search').addEventListener('input', renderParamTable);
        document.getElementById('param-source').addEventListener('change', renderParamTable);
        document.getElementById('param-show').addEventListener('change', renderParamTable);
        document.querySelectorAll('#param-table .sort-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const col = btn.dataset.sort;
                state.sort = { col, dir: state.sort.col === col ? -state.sort.dir : 1 };
                renderParamTable();
            });
        });
    }

    function renderParamTable() {
        const tbody = document.querySelector('#param-table tbody');
        // Rows are rebuilt below, so remember which checkbox had the focus.
        const focusedKey = tbody.contains(document.activeElement)
            ? document.activeElement.closest('tr').dataset.key : null;

        document.querySelectorAll('#param-table .sort-btn').forEach((btn) => {
            const active = btn.dataset.sort === state.sort.col;
            btn.closest('th').setAttribute('aria-sort',
                active ? (state.sort.dir > 0 ? 'ascending' : 'descending') : 'none');
        });

        const rows = visibleRows();
        if (rows.length) {
            tbody.replaceChildren(...rows.map(buildParamRow));
        } else {
            tbody.innerHTML = '<tr class="param-empty"><td colspan="5" class="muted">No parameters match these filters.</td></tr>';
        }
        document.getElementById('param-count').textContent =
            `Showing ${rows.length} of ${state.rows.length}`;

        if (focusedKey != null) {
            [...tbody.rows].find((tr) => tr.dataset.key === focusedKey)
                ?.querySelector('input').focus({ preventScroll: true });
        }
    }

    function buildParamRow(row) {
        const checked = state.selected.has(row.key);
        const tr = document.createElement('tr');
        tr.dataset.key = row.key;
        tr.classList.toggle('selected', checked);
        tr.innerHTML =
            `<td><input type="checkbox" aria-label="Include ${escapeHtml(row.name)}"${checked ? ' checked' : ''} /></td>` +
            `<td class="param-name">${escapeHtml(row.name)}</td>` +
            `<td>${escapeHtml(SOURCE_LABELS[row.source] || row.source)}</td>` +
            `<td class="param-example" title="${escapeHtml(row.example)}">${row.example ? escapeHtml(row.example) : '<span class="muted">empty</span>'}</td>` +
            `<td class="param-filled">${row.filled} / ${state.sheets.length}</td>`;
        // Clicking the checkbox bubbles up to the row, so one handler covers both.
        tr.addEventListener('click', () => toggleParam(row.key));
        return tr;
    }

    function toggleParam(key) {
        if (state.selected.has(key)) state.selected.delete(key);
        else state.selected.add(key);
        syncTokensFromSelection();
        renderAll();
        state.onChange();
    }

    function shortLabel(key) {
        const i = key.indexOf('.');
        return i >= 0 ? key.slice(i + 1) : key;
    }

    function renderSelectedCount() {
        const n = state.selected.size;
        document.getElementById('selected-count').textContent = `${n} selected`;
    }

    // When the Step-2 selection changes, add/remove matching field tokens in
    // the Step-3 pattern while leaving existing order + separators intact.
    function syncTokensFromSelection() {
        // Remove field tokens for deselected keys (and prune orphan separators).
        state.tokens = state.tokens.filter((t) => t.type === 'sep' || state.selected.has(t.key));
        collapseLeadingTrailingSeps();

        // Append any newly-selected keys to the end with a '-' before them.
        const inTokens = new Set(state.tokens.filter((t) => t.type === 'field').map((t) => t.key));
        state.selected.forEach((k) => {
            if (!inTokens.has(k)) {
                if (state.tokens.some((t) => t.type === 'field')) state.tokens.push({ type: 'sep', ch: '-' });
                state.tokens.push({ type: 'field', key: k });
            }
        });
    }

    function collapseLeadingTrailingSeps() {
        while (state.tokens.length && state.tokens[0].type === 'sep') state.tokens.shift();
        while (state.tokens.length && state.tokens[state.tokens.length - 1].type === 'sep') state.tokens.pop();
    }

    // ----- Parameter colours (pattern + preview) -----
    const COLOR_COUNT = 8; // matches .pc-0 … .pc-7 in style.css

    // A parameter keeps its colour while it is in the pattern, so reordering
    // does not change it. With more than eight, colours repeat evenly.
    function assignColors() {
        const keys = state.tokens.filter((t) => t.type === 'field').map((t) => t.key);
        for (const key of state.colors.keys()) {
            if (!keys.includes(key)) state.colors.delete(key);
        }
        const uses = new Array(COLOR_COUNT).fill(0);
        state.colors.forEach((c) => uses[c]++);
        keys.forEach((key) => {
            if (state.colors.has(key)) return;
            const color = uses.indexOf(Math.min(...uses));
            uses[color]++;
            state.colors.set(key, color);
        });
    }

    // ----- Pattern row rendering + DnD -----
    function renderPattern() {
        const row = document.getElementById('pattern-row');
        row.innerHTML = '';
        assignColors();

        // Leading gap
        row.appendChild(buildGap(0));

        state.tokens.forEach((tok, i) => {
            row.appendChild(buildToken(tok, i));
            row.appendChild(buildGap(i + 1));
        });
    }

    function buildToken(tok, idx) {
        const el = document.createElement('span');
        el.className = 'token ' + (tok.type === 'field' ? 'token-field' : 'token-sep');
        el.draggable = true;
        el.dataset.idx = idx;

        if (tok.type === 'field') {
            el.classList.add(`pc-${state.colors.get(tok.key)}`);
            el.innerHTML =
                `<span class="token-handle">${icons.render('drag')}</span>` +
                `<span>${escapeHtml(shortLabel(tok.key))}</span>` +
                `<span class="token-close" title="Remove">${icons.render('x')}</span>`;
            el.querySelector('.token-close').addEventListener('click', (e) => {
                e.stopPropagation();
                state.selected.delete(tok.key);
                syncTokensFromSelection();
                renderAll();
                state.onChange();
            });
        } else {
            el.innerHTML =
                `<span>${tok.ch}</span>` +
                `<span class="token-close" title="Remove">${icons.render('x')}</span>`;
            el.querySelector('.token-close').addEventListener('click', (e) => {
                e.stopPropagation();
                state.tokens.splice(idx, 1);
                collapseLeadingTrailingSeps();
                renderPattern(); renderPreview();
                state.onChange();
            });
        }

        // Drag source (reorder within row).
        el.addEventListener('dragstart', (e) => {
            el.classList.add('dragging');
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('application/x-sf-token', String(idx));
            e.dataTransfer.setData('text/plain', shortLabel(tok.key || tok.ch));
        });
        el.addEventListener('dragend', () => el.classList.remove('dragging'));

        return el;
    }

    function buildGap(insertIndex) {
        const gap = document.createElement('span');
        gap.className = 'drop-gap';
        gap.dataset.insert = insertIndex;
        return gap;
    }

    // Compute which gap index the cursor is closest to. We use the gap
    // element centers so reorder/insert drops are predictable regardless
    // of how narrow each individual gap's hit box actually is.
    function computeInsertIndex(clientX, clientY) {
        const gaps = document.querySelectorAll('#pattern-row .drop-gap');
        if (!gaps.length) return 0;
        let bestIdx = 0, bestDist = Infinity;
        gaps.forEach((g) => {
            const r = g.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            // Weight Y more heavily than X so multi-row patterns pick the
            // correct row before picking within a row.
            const d = Math.abs(clientX - cx) + Math.abs(clientY - cy) * 3;
            if (d < bestDist) { bestDist = d; bestIdx = Number(g.dataset.insert); }
        });
        return bestIdx;
    }

    function highlightGap(idx) {
        document.querySelectorAll('#pattern-row .drop-gap').forEach((g) => {
            g.classList.toggle('active', Number(g.dataset.insert) === idx);
        });
    }

    function clearGapHighlight() {
        document.querySelectorAll('#pattern-row .drop-gap.active')
            .forEach((g) => g.classList.remove('active'));
    }

    function handleDrop(e, insertIndex) {
        // Case 1: reorder existing token
        const fromRaw = e.dataTransfer.getData('application/x-sf-token');
        if (fromRaw !== '') {
            const from = Number(fromRaw);
            if (!Number.isNaN(from)) {
                const [moved] = state.tokens.splice(from, 1);
                // Adjust insertion index if we removed something before it.
                const to = Math.max(0, insertIndex > from ? insertIndex - 1 : insertIndex);
                state.tokens.splice(to, 0, moved);
                collapseLeadingTrailingSeps();
                renderPattern(); renderPreview();
                state.onChange();
                return;
            }
        }
        // Case 2: new separator from the tray
        const sep = e.dataTransfer.getData('application/x-sf-sep');
        if (sep === '-' || sep === '_') {
            state.tokens.splice(insertIndex, 0, { type: 'sep', ch: sep });
            collapseLeadingTrailingSeps();
            renderPattern(); renderPreview();
            state.onChange();
        }
    }

    function installPatternDropHandlers() {
        const row = document.getElementById('pattern-row');
        // Unconditional preventDefault on dragenter+dragover so the browser
        // accepts the drop everywhere on the row. We compute the exact
        // insertion point from cursor XY rather than relying on per-gap
        // hit-testing (which was unreliable — thin gaps, pseudo-elements).
        row.addEventListener('dragenter', (e) => {
            e.preventDefault();
            row.classList.add('drag-active');
        });
        row.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect =
                e.dataTransfer.types && e.dataTransfer.types.length &&
                Array.from(e.dataTransfer.types).includes('application/x-sf-token')
                    ? 'move' : 'copy';
            row.classList.add('drag-active');
            highlightGap(computeInsertIndex(e.clientX, e.clientY));
        });
        row.addEventListener('dragleave', (e) => {
            // Only clear when we actually leave the row (not on child transitions).
            if (!row.contains(e.relatedTarget)) {
                row.classList.remove('drag-active');
                clearGapHighlight();
            }
        });
        row.addEventListener('drop', (e) => {
            e.preventDefault();
            row.classList.remove('drag-active');
            clearGapHighlight();
            handleDrop(e, computeInsertIndex(e.clientX, e.clientY));
        });
    }

    function installSeparatorDragHandlers() {
        document.querySelectorAll('.sep-tile').forEach((tile) => {
            tile.addEventListener('dragstart', (e) => {
                tile.classList.add('dragging');
                e.dataTransfer.effectAllowed = 'copy';
                e.dataTransfer.setData('application/x-sf-sep', tile.dataset.sep);
                e.dataTransfer.setData('text/plain', tile.dataset.sep);
            });
            tile.addEventListener('dragend', () => tile.classList.remove('dragging'));
        });
    }

    // ----- Preview -----
    const SHEET_NUMBER = 'Sheet.Sheet Number';
    const SHEET_NAME = 'Sheet.Sheet Name';

    function readColumns() {
        try {
            const saved = JSON.parse(localStorage.getItem(COLUMNS_KEY));
            return Array.isArray(saved) ? saved.filter((k) => typeof k === 'string') : [];
        } catch {
            return [];
        }
    }

    function setColumns(keys) {
        state.columns = keys;
        try { localStorage.setItem(COLUMNS_KEY, JSON.stringify(keys)); } catch { /* storage blocked */ }
        renderPreview();
    }

    /** Chosen columns this model has. The others stay remembered for models that do. */
    function shownColumns() {
        return state.columns.filter((k) => state.available.includes(k));
    }

    /** Parameter name, with its source when another parameter has the same name. */
    function columnLabel(key) {
        const name = shortLabel(key);
        const shared = state.available.some((k) => k !== key && shortLabel(k) === name);
        return shared ? labelWithSource(key) : name;
    }

    function labelWithSource(key) {
        const source = key.split('.')[0];
        return `${shortLabel(key)} (${SOURCE_LABELS[source] || source})`;
    }

    function installPreviewHandlers() {
        const input = document.getElementById('preview-add');
        // Fires when a suggestion is picked or a full label has been typed.
        input.addEventListener('input', () => {
            const key = addableColumns().find((k) => labelWithSource(k) === input.value);
            if (!key) return;
            input.value = '';
            setColumns([...state.columns, key]);
        });
    }

    function addableColumns() {
        return state.available.filter((k) =>
            k !== SHEET_NUMBER && k !== SHEET_NAME && !state.columns.includes(k));
    }

    function valueOf(sheet, key) {
        const v = sheet.parameters?.[key];
        return v == null ? '' : String(v);
    }

    /** The preview as plain text, for the Excel file. */
    function getPreviewTable() {
        const cfg = getConfig();
        const columns = shownColumns();
        return {
            headers: ['Sheet number', 'Sheet name', 'Filename', ...columns.map(columnLabel)],
            rows: pickedSheets().map((s) => [
                valueOf(s, SHEET_NUMBER), valueOf(s, SHEET_NAME), fileName(cfg, s),
                ...columns.map((k) => valueOf(s, k))
            ])
        };
    }

    function fileName(cfg, sheet) {
        if (!cfg.pattern.length) return '';
        return renderSegments(cfg, sheet).map((seg) => seg.text).join('') + '.pdf';
    }

    // ----- Sheet sets (which sheets to export) -----
    const BLANK = '(empty)';

    function pickedSheets() {
        return state.sheets.filter((s) => state.picked.has(s.guid));
    }

    /** { total, ids }: ids is null when every sheet is ticked. */
    function getPicked() {
        const ids = pickedSheets().map((s) => s.guid);
        return { total: state.sheets.length, count: ids.length, ids: ids.length === state.sheets.length ? null : ids };
    }

    /** Own sets of all models: { modelId: { setName: [sheet numbers] } }. */
    function readAllSets() {
        try {
            const saved = JSON.parse(localStorage.getItem(SETS_KEY));
            return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
        } catch {
            return {};
        }
    }

    function readOwnSets() {
        const all = readAllSets();
        const own = Object.hasOwn(all, state.modelId) ? all[state.modelId] : null;
        return new Map(Object.entries(own || {}).filter(([, numbers]) => Array.isArray(numbers)));
    }

    function writeOwnSets(sets) {
        try {
            localStorage.setItem(SETS_KEY, JSON.stringify({
                ...readAllSets(), [state.modelId]: Object.fromEntries(sets)
            }));
            return true;
        } catch {
            return false;
        }
    }

    function groupValue(sheet, key) {
        return valueOf(sheet, key).trim() || BLANK;
    }

    /** Parameters that split the sheets into groups. */
    function groupKeys() {
        return state.available.filter((k) => {
            const values = new Set(state.sheets.map((s) => groupValue(s, k)));
            return values.size > 1 && values.size < state.sheets.length;
        });
    }

    function resetSets() {
        state.picked = new Set(state.sheets.map((s) => s.guid));
        state.set = 'all';
        document.getElementById('set-only').checked = false;
        document.getElementById('set-name').value = '';
        document.getElementById('set-note').textContent = '';

        const keys = groupKeys();
        let saved = null;
        try { saved = localStorage.getItem(GROUP_KEY); } catch { /* storage blocked */ }
        const select = document.getElementById('set-group');
        select.replaceChildren(new Option('Nothing', ''), ...keys.map((k) => new Option(labelWithSource(k), k)));
        select.value = [saved ?? 'Sheet.Sheet Collection'].find((k) => keys.includes(k)) || '';
        renderSets();
    }

    function renderSets() {
        const select = document.getElementById('set-select');
        const optgroup = (label, options) => {
            const g = document.createElement('optgroup');
            g.label = label;
            g.append(...options);
            return g;
        };
        const items = [new Option(`All sheets (${state.sheets.length})`, 'all')];
        if (!state.set) items.unshift(new Option(`Custom selection (${state.picked.size})`, ''));

        const revit = new Map();
        state.sheets.forEach((s) => (s.viewSets || []).forEach((name) =>
            revit.set(name, (revit.get(name) || 0) + 1)));
        if (revit.size) {
            items.push(optgroup('Revit sets', [...revit.keys()].sort(compareText)
                .map((name) => new Option(`${name} (${revit.get(name)})`, `revit:${name}`))));
        }

        const own = readOwnSets();
        if (own.size) {
            items.push(optgroup('My sets', [...own.keys()].sort(compareText)
                .map((name) => new Option(`${name} (${own.get(name).length})`, `own:${name}`))));
        }
        const key = document.getElementById('set-group').value;
        if (key) {
            const counts = new Map();
            state.sheets.forEach((s) => {
                const v = groupValue(s, key);
                counts.set(v, (counts.get(v) || 0) + 1);
            });
            items.push(optgroup(shortLabel(key), [...counts.keys()].sort(compareText)
                .map((v) => new Option(`${v} (${counts.get(v)})`, `group:${v}`))));
        }
        select.replaceChildren(...items);
        select.value = state.set;
        document.getElementById('set-delete').hidden = !state.set.startsWith('own:');
    }

    function chooseSet(value) {
        const note = document.getElementById('set-note');
        note.textContent = '';
        state.set = value;
        let wanted = () => true;
        if (value.startsWith('revit:')) {
            wanted = (s) => (s.viewSets || []).includes(value.slice(6));
        } else if (value.startsWith('own:')) {
            const numbers = readOwnSets().get(value.slice(4)) || [];
            wanted = (s) => numbers.includes(valueOf(s, SHEET_NUMBER));
            const missing = numbers.filter((n) => !state.sheets.some((s) => valueOf(s, SHEET_NUMBER) === n));
            if (missing.length) note.textContent = `Not in this model version: ${missing.join(', ')}.`;
        } else if (value.startsWith('group:')) {
            const key = document.getElementById('set-group').value;
            wanted = (s) => groupValue(s, key) === value.slice(6);
        }
        state.picked = new Set(state.sheets.filter(wanted).map((s) => s.guid));
        document.getElementById('set-only').checked = value !== 'all';
        pickChanged();
    }

    function pickChanged() {
        renderSets();
        renderPreview();
        state.onPick();
    }

    function tickSheets(sheets, on) {
        sheets.forEach((s) => (on ? state.picked.add(s.guid) : state.picked.delete(s.guid)));
        state.set = state.picked.size === state.sheets.length ? 'all' : '';
        document.getElementById('set-note').textContent = '';
        pickChanged();
    }

    function installSetHandlers() {
        const note = document.getElementById('set-note');
        const nameInput = document.getElementById('set-name');
        document.getElementById('set-select').addEventListener('change', (e) => chooseSet(e.target.value));
        document.getElementById('set-only').addEventListener('change', renderPreview);
        document.getElementById('set-group').addEventListener('change', (e) => {
            try { localStorage.setItem(GROUP_KEY, e.target.value); } catch { /* storage blocked */ }
            // The ticked sheets stay as they are, but their old group is gone.
            if (state.set.startsWith('group:')) state.set = '';
            renderSets();
        });
        const save = () => {
            const name = nameInput.value.trim();
            const numbers = [...new Set(pickedSheets().map((s) => valueOf(s, SHEET_NUMBER)))].filter(Boolean);
            if (!name) { note.textContent = 'Type a name for the set first.'; nameInput.focus(); return; }
            if (!numbers.length) { note.textContent = 'Tick at least one sheet first.'; return; }
            const sets = readOwnSets();
            const replaced = sets.has(name);
            sets.set(name, numbers);
            if (!writeOwnSets(sets)) { note.textContent = 'The set could not be saved in this browser.'; return; }
            nameInput.value = '';
            state.set = `own:${name}`;
            renderSets();
            note.textContent = `Set "${name}" ${replaced ? 'replaced' : 'saved'} with ${numbers.length} sheet(s).`;
        };
        document.getElementById('set-save').addEventListener('click', save);
        nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
        document.getElementById('set-delete').addEventListener('click', () => {
            const name = state.set.slice(4);
            const sets = readOwnSets();
            sets.delete(name);
            if (!writeOwnSets(sets)) { note.textContent = 'The set could not be deleted.'; return; }
            state.set = state.picked.size === state.sheets.length ? 'all' : '';
            renderSets();
            note.textContent = `Set "${name}" deleted. The ticked sheets are unchanged.`;
        });
    }

    function renderPreview() {
        renderPresets(); // every filename change ends up here
        const tbody = document.querySelector('#preview-table tbody');
        // Rows are rebuilt below, so remember which checkbox had the focus.
        const focusedId = tbody.contains(document.activeElement)
            ? document.activeElement.closest('tr').dataset.id : null;
        const onlyTicked = document.getElementById('set-only').checked;
        const shown = onlyTicked ? pickedSheets() : state.sheets;
        const cfg = getConfig();
        const columns = shownColumns();
        document.getElementById('preview-add-options').replaceChildren(
            ...addableColumns().map((k) => new Option('', labelWithSource(k))));

        const head = ['Sheet number', 'Sheet name', 'Filename'].map((text) => {
            const th = document.createElement('th');
            th.textContent = text;
            return th;
        });
        columns.forEach((key) => {
            const th = document.createElement('th');
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'column-remove';
            remove.title = 'Remove column';
            remove.setAttribute('aria-label', `Remove column ${columnLabel(key)}`);
            remove.innerHTML = icons.render('x');
            remove.addEventListener('click', () => setColumns(state.columns.filter((k) => k !== key)));
            th.append(columnLabel(key), remove);
            head.push(th);
        });
        const tickAll = document.createElement('input');
        tickAll.type = 'checkbox';
        tickAll.setAttribute('aria-label', 'Tick all sheets');
        tickAll.checked = state.picked.size > 0 && state.picked.size === state.sheets.length;
        tickAll.indeterminate = state.picked.size > 0 && !tickAll.checked;
        tickAll.addEventListener('change', () => tickSheets(state.sheets, tickAll.checked));
        const tickHead = document.createElement('th');
        tickHead.append(tickAll);
        document.querySelector('#preview-table thead tr').replaceChildren(tickHead, ...head);

        tbody.replaceChildren(...shown.map((s) => {
            const tr = document.createElement('tr');
            const ticked = state.picked.has(s.guid);
            tr.dataset.id = s.guid;
            tr.classList.toggle('unticked', !ticked);
            const tick = document.createElement('input');
            tick.type = 'checkbox';
            tick.checked = ticked;
            tick.setAttribute('aria-label', `Export sheet ${valueOf(s, SHEET_NUMBER)}`);
            tick.addEventListener('change', () => tickSheets([s], tick.checked));
            tr.insertCell().append(tick);
            const cell = (text, className = '') => {
                const td = tr.insertCell();
                td.className = className;
                td.textContent = text;
                td.title = text;
                return td;
            };
            cell(valueOf(s, SHEET_NUMBER));
            cell(valueOf(s, SHEET_NAME), 'preview-extra');
            const name = tr.insertCell();
            name.className = 'preview-name';
            if (cfg.pattern.length) name.append(...renderSegments(cfg, s).map(buildPreviewSegment), '.pdf');
            columns.forEach((k) => cell(valueOf(s, k), 'preview-extra'));
            return tr;
        }));

        if (focusedId != null) {
            [...tbody.rows].find((tr) => tr.dataset.id === focusedId)
                ?.querySelector('input').focus({ preventScroll: true });
        }

        const names = pickedSheets().map((s) => fileName(cfg, s).toLowerCase());
        const repeated = names.length - new Set(names).size;
        document.getElementById('preview-note').textContent = !state.picked.size
            ? 'No sheets are ticked, so there is nothing to export.'
            : !cfg.pattern.length
            ? 'Pick at least one parameter in step 2 to build the filenames.'
            : repeated
                ? `${repeated} filename(s) repeat an earlier one. The export adds -1, -2 and so on to keep them apart.`
                : '';
    }

    function buildPreviewSegment(seg) {
        const el = document.createElement('span');
        el.textContent = seg.text;
        if (seg.key == null) {
            el.className = 'preview-sep';
        } else {
            el.className = `preview-part pc-${state.colors.get(seg.key)}`;
            el.title = shortLabel(seg.key);
        }
        return el;
    }

    // Split one sheet's filename into [{ text, key }], cleaned the same way as
    // the server does it. `key` is null for separators.
    function renderSegments(cfg, sheet) {
        let chars = []; // { ch, key }
        const add = (text, key) => { for (const ch of text) chars.push({ ch, key }); };
        cfg.pattern.forEach((key, i) => {
            const v = sheet.parameters?.[key];
            const str = v == null || v === '' ? cfg.placeholder : String(v);
            if (str === '') return;
            if (chars.length) add(cfg.separators[i - 1] || '', null);
            add(str, key);
        });

        const isSpace = (c) => /\s/.test(c.ch);
        chars.forEach((c) => { c.ch = c.ch.replace(/[<>:"/\\|?*\u0000-\u001F]/, '_'); });
        chars = chars.filter((c, i) => !isSpace(c) || (i > 0 && !isSpace(chars[i - 1])));
        chars.forEach((c) => { if (isSpace(c)) c.ch = ' '; });
        while (chars.length && /[.\s]/.test(chars[chars.length - 1].ch)) chars.pop();
        if (!chars.length) return [{ text: 'sheet', key: null }];
        // Windows device names such as CON, and the server's length limit.
        if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(chars.map((c) => c.ch).join(''))) {
            chars.unshift({ ch: '_', key: null });
        }
        chars = chars.slice(0, 180);

        const segments = [];
        for (const c of chars) {
            const last = segments[segments.length - 1];
            if (last && last.key === c.key) last.text += c.ch;
            else segments.push({ text: c.ch, key: c.key });
        }
        return segments;
    }

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, (c) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));
    }

    return { init, setData, getConfig, getPreviewTable, getPicked };
})();
