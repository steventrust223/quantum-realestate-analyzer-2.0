/**
 * Minimal in-memory stand-in for the Google Apps Script services the analyzer uses.
 * Copies the Sheets behaviours that matter here: fixed grid size, and text such as
 * "true" or "0.06" being stored as a boolean or number.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Swallows any chain of calls (formatting, UI builders, triggers...)
const YES = {};
const anything = () => new Proxy(function () {}, {
  get: (t, p) => {
    if (p === Symbol.toPrimitive) return () => '';
    if (p === 'YES') return YES;
    if (p === 'alert') return () => YES;
    return anything();
  },
  apply: () => anything()
});

const coerce = v => {
  if (v === null || v === undefined) return '';
  if (typeof v !== 'string') return v;
  if (/^(true|false)$/i.test(v)) return v.toLowerCase() === 'true';
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
};

// Real methods win; everything else (setBackground, setFrozenRows...) is a no-op
const lenient = target => {
  const p = new Proxy(target, {
    get: (t, k) => (k in t ? (typeof t[k] === 'function' ? t[k].bind(t) : t[k]) : () => p)
  });
  return p;
};

class Sheet {
  constructor(name) { this.name = name; this.rows = []; this.maxRows = 1000; this.maxCols = 26; }
  getName() { return this.name; }
  getMaxRows() { return this.maxRows; }
  getMaxColumns() { return this.maxCols; }
  insertRowsAfter(_, n) { this.maxRows += n; }
  insertColumnsAfter(_, n) { this.maxCols += n; }
  insertRowAfter(r) { this.rows.splice(r, 0, []); this.maxRows++; }
  deleteRow(r) { this.rows.splice(r - 1, 1); this.maxRows--; }
  clear() { this.rows = []; }
  getColumnWidth() { return 100; }
  getFilter() { return null; }
  getLastRow() {
    for (let i = this.rows.length; i > 0; i--) if (this.rows[i - 1].some(v => v !== '')) return i;
    return 0;
  }
  getLastColumn() {
    return Math.max(0, ...this.rows.map(r => r.reduce((last, v, i) => (v !== '' ? i + 1 : last), 0)));
  }
  put(r, c, v) {
    while (this.rows.length < r) this.rows.push([]);
    const row = this.rows[r - 1];
    while (row.length < c) row.push('');
    row[c - 1] = coerce(v);
  }
  appendRow(values) { const r = this.getLastRow() + 1; values.forEach((v, i) => this.put(r, i + 1, v)); }
  getDataRange() { return this.getRange(1, 1, Math.max(1, this.getLastRow()), Math.max(1, this.getLastColumn())); }
  getRange(r, c = 1, h = 1, w = 1) {
    if (typeof r === 'string') { const m = /^([A-Z])(\d+)$/.exec(r); c = m[1].charCodeAt(0) - 64; r = Number(m[2]); }
    if (![r, c, h, w].every(n => Number.isInteger(n) && n >= 1) ||
      r + h - 1 > this.maxRows || c + w - 1 > this.maxCols) {
      throw new Error(`Range outside ${this.name}: ${[r, c, h, w]}`);
    }
    const each = fn => { for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) fn(i, j); };
    const range = lenient({
      getValue: () => this.rows[r - 1]?.[c - 1] ?? '',
      getValues: () => Array.from({ length: h }, (_, i) =>
        Array.from({ length: w }, (_, j) => this.rows[r - 1 + i]?.[c - 1 + j] ?? '')),
      setValue: v => { this.put(r, c, v); return range; },
      setValues: v => {
        if (v.length !== h || v.some(row => row.length !== w)) throw new Error(`Size mismatch on ${this.name}`);
        each((i, j) => this.put(r + i, c + j, v[i][j]));
        return range;
      },
      clearContent: () => { each((i, j) => this.put(r + i, c + j, '')); return range; }
    });
    return range;
  }
}

/** Loads every .gs file into a fresh workbook. */
function createApp() {
  const sheets = {};
  const requests = [];
  const ss = lenient({
    getSheetByName: name => sheets[name] || null,
    insertSheet: name => (sheets[name] = lenient(new Sheet(name))),
    toast() {}
  });
  const stub = own => new Proxy(own, { get: (t, k) => (k in t ? t[k] : anything()) });

  const gs = vm.createContext({
    console,
    SpreadsheetApp: stub({ getActiveSpreadsheet: () => ss }),
    ScriptApp: stub({ getProjectTriggers: () => [] }),
    CacheService: { getScriptCache: () => ({ get: () => null, put() {}, remove() {}, removeAll() {} }) },
    LockService: anything(), PropertiesService: anything(), Session: anything(), MailApp: anything(),
    HtmlService: anything(), ContentService: anything(),
    Logger: { log() {} },
    Utilities: { sleep() {} },
    UrlFetchApp: {
      fetch: (url, options) => {
        requests.push({ url, body: options.payload && JSON.parse(options.payload) });
        return { getResponseCode: () => 200, getContentText: () => '{"id":"REC1"}' };
      }
    }
  });
  const src = path.join(__dirname, '..', 'src');
  const code = fs.readdirSync(src).filter(f => f.endsWith('.gs'))
    .map(f => fs.readFileSync(path.join(src, f), 'utf8')).join('\n');
  vm.runInContext(code + '\n;this.CONFIG = CONFIG;', gs);

  const headers = name => sheets[name].rows[0];
  return {
    gs, sheets, requests,
    read: name => sheets[name].getDataRange().getValues().slice(1)
      .map(row => Object.fromEntries(headers(name).map((h, i) => [h, row[i]]))),
    add: (name, values) => sheets[name].appendRow(headers(name).map(h => values[h] ?? '')),
    /** Sets one cell on the row whose `key` column equals `id`. */
    set: (name, key, id, column, value) => {
      const r = sheets[name].rows.findIndex(row => row[headers(name).indexOf(key)] === id);
      if (r < 0) throw new Error(`${id} not found in ${name}`);
      sheets[name].put(r + 1, headers(name).indexOf(column) + 1, value);
    }
  };
}

module.exports = { createApp };
