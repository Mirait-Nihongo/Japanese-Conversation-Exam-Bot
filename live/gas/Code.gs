/**
 * 会話試験：職員の画面。StudentLedger.gs と一緒に使う
 *  ・学生は学生台帳の「公開用」をその場で読むだけ（形A）。ここに名簿を作らない
 *  ・結果のシート「会話試験」は、会話のサーバーが1行ずつ足す。ここで直せるのは EDIT の項目だけ
 *  ・画面から呼べるのは web で始まる関数だけ。最初に必ず guard_ を通す
 * スクリプトのプロパティ：TALK_URL（会話のサーバーのURL）、TICKET_SECRET（サーバーと同じ合言葉）、
 *   LEDGER_ID（学生台帳のID）、STAFF_GROUPS（使える人のグループのアドレス。「,」で区切る）
 *   学校の中の情報なので、コードには書かない
 */
var LEVELS = ['A1未満', 'A1', 'A2', 'B1', 'B2', 'C1'];
var START_LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1'];
var EDIT = ['最終判定', '先生のメモ'];
var LIST = ['記録ID', '日時', '試験名', '学籍番号', '学籍番号（WSDB）', '氏名', '試験時のクラス', 'AI判定', '要確認', '面接の状態', '最終判定'];
var SHEET = '会話試験', LOG = '会話試験の変更記録', LOG_HEAD = ['日時', '記録ID', '変更した人', '内容'];

function doGet(e) {
  var p = e && e.parameter && e.parameter.p;
  if (p) return practicePage_(p);
  var t = HtmlService.createTemplateFromFile('App');
  return t.evaluate().setTitle('会話試験').addMetaTag('viewport', 'width=device-width, initial-scale=1');
}
function include_(name) { return HtmlService.createHtmlOutputFromFile(name).getContent(); }

/* ---------- 使える人 ---------- */
function me_() { return String(Session.getActiveUser().getEmail() || '').trim().toLowerCase(); }
function groups_() { return prop_('STAFF_GROUPS').split(',').map(function (g) { return g.trim().toLowerCase(); }).filter(Boolean); }
function guard_() {
  var u = me_(), gs = groups_(), c = CacheService.getScriptCache(), k = 'acc:' + gs.join(',') + ':' + u;
  if (u && c.get(k) === '1') return u;
  var ok = u && gs.some(function (g) {
    try { return !!AdminDirectory.Members.hasMember(g, u).isMember; } catch (e) { console.error('グループを確かめられません：' + g + ' ' + e); return false; }
  });
  if (!ok) throw new Error('このアプリを使う権限がありません。学校の事務に連絡してください。');
  c.put(k, '1', 600);
  return u;
}
function staffName_(email) {
  try { var n = AdminDirectory.Users.get(email, { viewType: 'domain_public' }).name; return [n.familyName, n.givenName].filter(Boolean).join(' ') || email; } catch (e) { return email; }
}

/** エディタから1回実行：許可と、設定・台帳・グループの確認。設置した本人だけ */
function checkSetup() {
  var me = me_();
  if (!me || me !== String(Session.getEffectiveUser().getEmail() || '').toLowerCase()) throw new Error('権限がありません。');
  console.log('氏名：' + staffName_(me));
  groups_().forEach(function (g) {
    try { AdminDirectory.Members.hasMember(g, me); console.log('○ ' + g + ' を確かめられます'); } catch (e) { console.log('× ' + g + ' を確かめられません：' + e); }
  });
  console.log('会話のサーバー：' + prop_('TALK_URL') + '／合言葉：' + (prop_('TICKET_SECRET').length >= 32 ? '○' : '× 32文字以上にしてください'));
  checkStudentLedger();
}

/* ---------- 受験票 ---------- */
function prop_(k) {
  var v = String(PropertiesService.getScriptProperties().getProperty(k) || '').trim();
  if (!v) throw new Error('設定「' + k + '」がありません。担当者に連絡してください。');
  return v;
}
/** サーバーの app/tickets.py と同じ形：base64url(JSON) + "." + base64url(HMAC-SHA256) */
function sign_(o) {
  var b = Utilities.base64EncodeWebSafe(JSON.stringify(o), Utilities.Charset.UTF_8).replace(/=+$/, '');
  var s = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(b, prop_('TICKET_SECRET'), Utilities.Charset.UTF_8)).replace(/=+$/, '');
  return b + '.' + s;
}
function ticket_(o) { return prop_('TALK_URL').replace(/\/+$/, '') + '/#' + sign_(o); }
/** sign_ で作った文字を確かめて中身を返す。書き換えられていれば null */
function unsign_(v) {
  try {
    var b = String(v).split('.')[0], o = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(b)).getDataAsString('UTF-8'));
    return sign_(o) === String(v) ? o : null;
  } catch (e) { return null; }
}
function terms_(p) {
  p = p || {};
  var title = String(p.title || '').trim().slice(0, 60), min = Number(p.minutes);
  if (!title) throw new Error('名前を入れてください。例：2026年度 期末');
  if (START_LEVELS.indexOf(p.level) < 0) throw new Error('始めのレベルを選んでください。');
  if (!(min >= 3 && min <= 30) || min % 1) throw new Error('時間は3〜30分で入れてください。');
  return { title: title, level: p.level, minutes: min };
}
/** 1人分の試験。画面から来るのは学籍番号だけにし、氏名などは台帳から引く */
function webExam(sid, p) {
  guard_();
  var t = terms_(p), s = slStudent_(sid);
  if (!s || !s.on) throw new Error('在校生を選んでください。');
  return JSON.stringify({ url: ticket_({ kind: 'exam', title: t.title, level: t.level, minutes: t.minutes, expires: Date.now() / 1000 + 2 * 3600, sid: s.sid, wsdb: s.id, name: s.name, nick: s.nick, cls: s.cls }) });
}
/** 練習のリンク。このアプリの画面を開くリンクなので、学校のアカウントで入った人だけが使える */
function webPractice(p) {
  guard_();
  var t = terms_(p), days = Number(p.days);
  if (!(days >= 1 && days <= 90) || days % 1) throw new Error('使える日数は1〜90日で入れてください。');
  var end = Date.now() + days * 86400000;
  var url = ScriptApp.getService().getUrl();
  if (!url) throw new Error('ウェブアプリとして公開してから、リンクを作ってください。');
  return JSON.stringify({ url: url + '?p=' + sign_({ kind: 'link', title: t.title, level: t.level, minutes: t.minutes, expires: end / 1000 }), until: Utilities.formatDate(new Date(end), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm') });
}
/** 学校のアカウントか。公開の設定（ドメイン内）を間違えても、外の人に開かせない */
function inSchool_() {
  var d = function (x) { return String(x || '').trim().toLowerCase().split('@')[1] || ''; }, u = d(me_());
  return !!u && u === d(Session.getEffectiveUser().getEmail());
}
/** 学生が練習のリンクを開いた画面。確かめてから、1時間だけ使える受験票を渡す */
function practiceUrl_(p) {
  if (!inSchool_()) return { error: 'account' };
  var o = unsign_(p);
  if (!o || o.kind !== 'link' || !(o.expires > Date.now() / 1000)) return { error: 'link' };
  return { title: o.title, minutes: o.minutes, url: ticket_({ kind: 'practice', title: o.title, level: o.level, minutes: o.minutes, expires: Date.now() / 1000 + 3600 }) };
}
function practicePage_(p) {
  var t = HtmlService.createTemplateFromFile('Practice');
  t.r = practiceUrl_(p);
  return t.evaluate().setTitle('会話の練習').addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/* ---------- 結果 ---------- */
function table_(name) {
  var sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) return null; // 1人目の試験が終わると、サーバーがシートを作る
  var v = sh.getDataRange().getDisplayValues(), head = v.shift().map(function (x) { return x.trim(); });
  LIST.concat(EDIT, ['更新日時', '更新者']).forEach(function (h) { if (name === SHEET && head.indexOf(h) < 0) throw new Error('シート「' + SHEET + '」に見出し「' + h + '」がありません。'); });
  return { sh: sh, head: head, rows: v.map(function (r, i) { var o = { __row: i + 2 }; head.forEach(function (h, k) { o[h] = r[k]; }); return o; }) };
}
function brief_(r) { var o = {}; LIST.forEach(function (h) { o[h] = r[h]; }); return o; }
function find_(t, id) {
  var r = t && t.rows.filter(function (x) { return x['記録ID'] === String(id); })[0];
  if (!r) throw new Error('この結果が見つかりません。「最新にする」を押してください。');
  return r;
}
function logs_(id) {
  var t = table_(LOG);
  return t ? t.rows.filter(function (r) { return r['記録ID'] === String(id); }).reverse().slice(0, 10).map(function (r) { return { at: r['日時'], by: r['変更した人'], what: r['内容'] }; }) : [];
}
function detail_(r) { var o = {}; Object.keys(r).forEach(function (h) { if (h !== '__row') o[h] = r[h]; }); o.log = logs_(r['記録ID']); return o; }

function webLoad() {
  var u = guard_(), t = table_(SHEET);
  return JSON.stringify({
    user: staffName_(u),
    students: slStudents_(true).filter(function (s) { return s.on; }).map(function (s) { return { sid: s.sid, id: s.id, name: s.name, nick: s.nick, cls: s.cls, term: s.term, grade: s.grade }; }),
    results: t ? t.rows.filter(function (r) { return r['記録ID']; }).reverse().map(brief_) : []
  });
}
function webResult(id) { guard_(); return JSON.stringify(detail_(find_(table_(SHEET), id))); }

/** 最終判定とメモを直す。seen＝開いたときの更新日時。変わっていたら上書きしない */
function webResultSave(id, p) {
  var u = guard_(), lock = LockService.getScriptLock();
  p = p || {};
  lock.waitLock(20000);
  try {
    var t = table_(SHEET), r = find_(t, id), what = [];
    if (String(p.seen || '') !== r['更新日時']) throw new Error('この結果は、画面を開いたあとに、ほかの人が直しています。「最新にする」を押して、内容を確かめてからもう一度直してください。');
    var fin = String(p['最終判定'] || ''), at = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss'), by = staffName_(u);
    if (fin && LEVELS.concat('判定しない').indexOf(fin) < 0) throw new Error('最終判定を選び直してください。');
    var put = function (h, v) { t.sh.getRange(r.__row, t.head.indexOf(h) + 1).setNumberFormat('@').setValue(v); r[h] = v; };
    EDIT.forEach(function (h) {
      var v = String(p[h] || '').trim().slice(0, 2000);
      if (v === r[h]) return;
      what.push(h + '：' + (r[h] || '（空欄）') + ' → ' + (v || '（空欄）'));
      put(h, v);
    });
    if (what.length) {
      put('更新日時', at); put('更新者', by);
      var ss = SpreadsheetApp.getActive(), lg = ss.getSheetByName(LOG);
      if (!lg) { lg = ss.insertSheet(LOG); lg.appendRow(LOG_HEAD); }
      lg.getRange(lg.getLastRow() + 1, 1, 1, 4).setNumberFormat('@').setValues([[at, r['記録ID'], by, what.join('\n')]]);
      SpreadsheetApp.flush();
    }
    return JSON.stringify({ item: detail_(r), row: brief_(r) });
  } finally { lock.releaseLock(); }
}
