// Minimal Excel (.xlsx) writer: one sheet of text cells with a bold, frozen,
// filterable header row. An .xlsx file is a ZIP of XML files; they are stored
// uncompressed, which keeps this small enough to need no library.

const xlsx = (function () {
    const MAX_CELL = 32767; // Excel's limit on characters in a cell
    const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
    const NS = 'http://schemas.openxmlformats.org';

    function escapeXml(text) {
        return String(text)
            .slice(0, MAX_CELL)
            // Characters XML does not allow, including unpaired surrogates.
            .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
            // Excel reads _x0041_ as an escaped character.
            .replace(/_(?=x[0-9A-Fa-f]{4}_)/g, '_x005F_')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function columnName(index) {
        let name = '';
        for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
            name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
        }
        return name;
    }

    function sheetXml(headers, rows) {
        const all = [headers, ...rows];
        const cols = headers.map((_, c) => {
            const longest = Math.max(...all.map((r) => String(r[c] ?? '').length));
            return `<col min="${c + 1}" max="${c + 1}" width="${Math.min(80, Math.max(10, longest + 3))}" customWidth="1"/>`;
        });
        const data = all.map((row, r) => {
            const cells = row.map((value, c) => (value == null || value === '' ? ''
                : `<c r="${columnName(c)}${r + 1}" t="inlineStr"${r === 0 ? ' s="1"' : ''}>` +
                  `<is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`));
            return `<row r="${r + 1}">${cells.join('')}</row>`;
        });
        return `${XML}<worksheet xmlns="${NS}/spreadsheetml/2006/main">` +
            '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
            `<cols>${cols.join('')}</cols><sheetData>${data.join('')}</sheetData>` +
            `<autoFilter ref="A1:${columnName(headers.length - 1)}${all.length}"/></worksheet>`;
    }

    function crc32(bytes) {
        let crc = ~0;
        for (const b of bytes) {
            crc ^= b;
            for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
        }
        return ~crc >>> 0;
    }

    /** Little-endian bytes from [value, size] pairs. */
    function pack(...fields) {
        const out = [];
        for (const [value, size] of fields) {
            for (let i = 0; i < size; i++) out.push((value >>> (8 * i)) & 0xFF);
        }
        return new Uint8Array(out);
    }

    function zip(files) {
        const body = [];
        const directory = [];
        let offset = 0;
        let directorySize = 0;
        for (const [path, text] of files) {
            const name = new TextEncoder().encode(path);
            const data = new TextEncoder().encode(text);
            // version, flags, method (stored), time, date (1 Jan 1980), CRC, sizes, name, extra
            const common = [[20, 2], [0, 2], [0, 2], [0, 2], [0x21, 2], [crc32(data), 4],
                [data.length, 4], [data.length, 4], [name.length, 2], [0, 2]];
            const local = pack([0x04034B50, 4], ...common);
            const entry = pack([0x02014B50, 4], [20, 2], ...common, [0, 2], [0, 2], [0, 2], [0, 4], [offset, 4]);
            body.push(local, name, data);
            directory.push(entry, name);
            offset += local.length + name.length + data.length;
            directorySize += entry.length + name.length;
        }
        const end = pack([0x06054B50, 4], [0, 2], [0, 2], [files.length, 2], [files.length, 2],
            [directorySize, 4], [offset, 4], [0, 2]);
        return [...body, ...directory, end];
    }

    /** Build a workbook Blob from header texts and rows of cell texts. */
    function build(sheetName, headers, rows) {
        const rel = `${NS}/officeDocument/2006/relationships`;
        const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
        const files = [
            ['[Content_Types].xml', `${XML}<Types xmlns="${NS}/package/2006/content-types">` +
                '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
                `<Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/>` +
                `<Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/>` +
                `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${type}.worksheet+xml"/></Types>`],
            ['_rels/.rels', `${XML}<Relationships xmlns="${NS}/package/2006/relationships">` +
                `<Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
            ['xl/workbook.xml', `${XML}<workbook xmlns="${NS}/spreadsheetml/2006/main" xmlns:r="${rel}">` +
                `<sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
            ['xl/_rels/workbook.xml.rels', `${XML}<Relationships xmlns="${NS}/package/2006/relationships">` +
                `<Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/>` +
                `<Relationship Id="rId2" Type="${rel}/styles" Target="styles.xml"/></Relationships>`],
            ['xl/styles.xml', `${XML}<styleSheet xmlns="${NS}/spreadsheetml/2006/main">` +
                '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
                '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
                '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
                '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
                '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
                '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>'],
            ['xl/worksheets/sheet1.xml', sheetXml(headers, rows)]
        ];
        return new Blob(zip(files), { type: `${type}.sheet` });
    }

    return { build };
})();
