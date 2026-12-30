// Apps Script の代わり。Code.gs と StudentLedger.gs をそのまま Node で動かす
const fs = require('fs'), vm = require('vm'), crypto = require('crypto'), path = require('path');
const G = path.join(__dirname, '../gas');
module.exports = function (opt) {
  class Sheet {
    constructor(rows) { this.rows = rows; this.max = 3; } // 行が足りなくなる場合も試す
    getDataRange() { return { getDisplayValues: () => this.rows.map((r) => r.map((x) => String(x))) }; }
    getMaxRows() { return this.max; }
    insertRowsAfter(r, n) { this.max += n; }
    getLastRow() { return this.rows.length; }
    appendRow(r) { this.rows.push(r); }
    getRange(r, c, n = 1, m = 1) {
      if (r + n - 1 > this.max && r > this.rows.length) throw new Error('範囲がシートの外です');
      const self = this, x = { setNumberFormat: () => x,
        setValue: (v) => { self.rows[r - 1][c - 1] = v; return x; },
        setValues: (vs) => { vs.forEach((row, i) => { self.rows[r - 1 + i] = self.rows[r - 1 + i] || []; row.forEach((v, j) => { self.rows[r - 1 + i][c - 1 + j] = v; }); }); return x; } };
      return x;
    }
  }
  const book = (sheets) => ({ getSheetByName: (n) => sheets[n] || null, insertSheet: (n) => (sheets[n] = new Sheet([])) });
  const mine = {}; if (opt.results) mine['会話試験'] = new Sheet(opt.results);
  const ledger = { '公開用': new Sheet(opt.ledger) };
  const cache = {}, env = { user: 'teacher@example.com', mine };
  const b64 = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
  const ctx = {
    console: { log() {}, error() {} }, JSON, Date, Number, String, Object, Array, Math,
    SpreadsheetApp: { getActive: () => book(mine), openById: () => { if (env.ledgerDown) throw new Error('down'); return book(ledger); }, flush() {} },
    Session: { getActiveUser: () => ({ getEmail: () => env.user }), getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' }) },
    AdminDirectory: { Members: { hasMember: (g, u) => ({ isMember: g === 'teachers@example.com' && u === 'teacher@example.com' }) }, Users: { get: () => ({ name: { familyName: '見本', givenName: '先生' } }) } },
    CacheService: { getScriptCache: () => ({ get: (k) => cache[k] || null, put: (k, v) => { cache[k] = v; } }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => ({ TALK_URL: opt.url || 'https://talk.example', TICKET_SECRET: opt.secret, LEDGER_ID: 'ledger', STAFF_GROUPS: 'office@example.com, teachers@example.com' })[k] }) },
    ScriptApp: { getService: () => ({ getUrl: () => 'https://script.example/exec' }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Utilities: { getUuid: () => crypto.randomUUID(), Charset: { UTF_8: 'utf8' }, base64EncodeWebSafe: b64,
      base64DecodeWebSafe: (s) => Buffer.from(s, 'base64url'), newBlob: (b) => ({ getDataAsString: () => b.toString('utf8') }),
      computeHmacSha256Signature: (v, k) => [...crypto.createHmac('sha256', k).update(v).digest()].map((x) => (x > 127 ? x - 256 : x)),
      formatDate: (d, z, f) => { const p = new Date(d.getTime() + 9 * 3600e3).toISOString(); return f.replace('yyyy', p.slice(0, 4)).replace('MM', p.slice(5, 7)).replace('dd', p.slice(8, 10)).replace('HH', p.slice(11, 13)).replace('mm', p.slice(14, 16)).replace('ss', p.slice(17, 19)); } },
  };
  vm.createContext(ctx);
  for (const f of ['StudentLedger.gs', 'Code.gs']) vm.runInContext(fs.readFileSync(path.join(G, f), 'utf8'), ctx);
  return { ctx, env };
};
const H = ['学籍番号', '学籍番号（WSDB）', '氏名（ローマ字）', 'ニックネーム', '在籍状況', 'クラス', '学年', '入学時期', '携帯電話', '生年月日'];
module.exports.LEDGER = [H,
  ['2504001', 'L2504-001', 'MIHON TARO', 'タロウ', '在学中', 'D1組', '2年', '202504', '08000000000', '2000/01/01'],
  ['2604002', 'L2604-002', 'SAMPLE HANAKO', 'ジン', '在学中', 'A2組', '1年', '202604', '08000000001', '2001/01/01'],
  ['2604003', 'L2604-003', 'EXAMPLE JIRO', 'ジン', '在学中', 'A2組', '1年', '202604', '', '2001/02/01'],
  ['2404009', 'L2404-009', 'OLD STUDENT', 'ミン', '退学', 'B1組', '2年', '202404', '', '2001/03/01']];
