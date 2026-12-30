/**
 * 学生台帳を「読むだけ」の部品。台帳には書き込まない。
 * 使う項目は SL.USE に書いたものだけ。ほかの項目（電話番号・住所など）は読んでも返さない
 */
var SL = {
  // 台帳のIDは、スクリプトのプロパティ LEDGER_ID に入れる（このコードは公開の場所にも置くため）
  // このアプリで使う項目だけを書く（左＝コードで使う名前、右＝「公開用」の見出し）
  USE: { name: '氏名（ローマ字）', nick: 'ニックネーム', cls: 'クラス', term: '入学時期', grade: '学年' },
  CACHE_SEC: 300
};
// 台帳アプリと同じ決まり。これに当たる在籍状況は「在校生ではない」
var SL_OUT = /卒業|修了|退学|除籍|辞退|終了|転籍|キャンセル/;

/** 学籍番号をそろえる。L2504-001・2504001・全角のどれでも 2504001 にする。違う形なら空 */
function slSid_(v) {
  var s = String(v === null || v === undefined ? '' : v).normalize('NFKC').replace(/[ー−‐―]/g, '-').replace(/\s/g, '');
  var m = s.match(/^[A-Za-z]?(\d{4})-?(\d{3})$/);
  return m ? m[1] + m[2] : '';
}
/** 見出しの名前で読む（列の順番に頼らない）。必要な見出しがなければ止める */
function slRead_(sheetName, cols) {
  var ss;
  try { ss = SpreadsheetApp.openById(prop_('LEDGER_ID')); } catch (e) { throw new Error('学生台帳を開けません。（' + e.message + '）'); }
  var sh = ss.getSheetByName(sheetName);
  if (!sh) throw new Error('学生台帳にシート「' + sheetName + '」がありません。');
  var v = sh.getDataRange().getDisplayValues(), head = v.shift().map(function (x) { return String(x).trim(); });
  var at = cols.map(function (c) {
    var i = head.indexOf(c);
    if (i < 0) throw new Error('学生台帳の「' + sheetName + '」に見出し「' + c + '」がありません。');
    return i;
  });
  return v.map(function (r) { var o = {}; cols.forEach(function (c, k) { o[c] = String(r[at[k]]).trim(); }); return o; });
}
/**
 * 学生の一覧。1人＝{sid:'2504001', id:'L2504-001', st:'在学中', on:true, ＋SL.USE の項目}
 * on＝在校生か。退学・卒業した学生も、在校中に載っていれば on:false で入っている
 * fresh=true：控えを使わず読み直す（「最新にする」を押したとき）
 */
function slStudents_(fresh) {
  var c = CacheService.getScriptCache(), keys = Object.keys(SL.USE), key = 'sl_v1_' + keys.map(function (k) { return SL.USE[k]; }).join(','), hit = fresh ? null : c.get(key);
  if (hit) return JSON.parse(hit);
  var cols = ['学籍番号', '学籍番号（WSDB）', '在籍状況'];
  keys.forEach(function (k) { if (cols.indexOf(SL.USE[k]) < 0) cols.push(SL.USE[k]); });
  var seen = {}, out = slRead_('公開用', cols).filter(function (r) { return r['学籍番号'] !== ''; }).map(function (r) {
    var o = { sid: r['学籍番号'], id: r['学籍番号（WSDB）'], st: r['在籍状況'], on: !SL_OUT.test(r['在籍状況']) };
    if (seen[o.sid]) throw new Error('学生台帳で、学籍番号 ' + o.sid + ' が重なっています。');
    seen[o.sid] = 1;
    keys.forEach(function (k) { o[k] = r[SL.USE[k]]; });
    return o;
  });
  if (!out.some(function (s) { return s.on; })) throw new Error('学生台帳に在校生がいません。台帳の画面を確かめてください。');
  try { c.put(key, JSON.stringify(out), SL.CACHE_SEC); } catch (e) { /* 大きすぎるときは覚えないだけ */ }
  return out;
}
/** 学籍番号で1人を探す（書き方はどれでもよい）。いなければ null */
function slStudent_(anyId) {
  var sid = slSid_(anyId);
  return sid ? slStudents_().filter(function (s) { return s.sid === sid; })[0] || null : null;
}
/** 卒業・退学した学生の名簿（証明書など、卒業後にも使うアプリだけ） */
function slGraduates_() {
  return slRead_('公開用_卒業生', ['学籍番号', '氏名', 'ニックネーム', '生年月日', '卒業年月', '在籍状態', '入学時期'])
    .filter(function (r) { return r['学籍番号'] !== ''; })
    .map(function (r) { return { sid: slSid_(r['学籍番号']), id: r['学籍番号'], name: r['氏名'], nick: r['ニックネーム'], birth: r['生年月日'], ym: r['卒業年月'], st: r['在籍状態'], term: r['入学時期'] }; });
}
/** 学生が自分で開くアプリ用：ログイン中のメールから本人を探す。画面から送られた学籍番号は信じない */
function slMe_() {
  var mail = String(Session.getActiveUser().getEmail() || '').trim().toLowerCase();
  if (!mail) return null;
  var r = slRead_('公開用', ['学籍番号', '在籍状況', '学校のメール']).filter(function (x) { return x['学校のメール'].toLowerCase() === mail; });
  return r.length === 1 && !SL_OUT.test(r[0]['在籍状況']) ? slStudent_(r[0]['学籍番号']) : null;
}

/** 設置後にエディタから1回実行する（件数を記録に出すだけ） */
function checkStudentLedger() {
  var a = slStudents_(true), on = a.filter(function (s) { return s.on; }), by = {};
  on.forEach(function (s) { by[s.nick] = (by[s.nick] || 0) + 1; });
  console.log('学生台帳 ' + a.length + '人（在校生 ' + on.length + '人）');
  console.log('使う項目：' + Object.keys(SL.USE).map(function (k) { var n = on.filter(function (s) { return !s[k]; }).length; return SL.USE[k] + (n ? '（空欄 ' + n + '人）' : ''); }).join('、'));
  console.log('同じニックネームの学生がいる名前：' + Object.keys(by).filter(function (k) { return by[k] > 1; }).length + '個');
}
