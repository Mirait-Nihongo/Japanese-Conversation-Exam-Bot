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
// 試験の設定と参加者。参加者は学籍番号で台帳とつなぎ、選んだ時の氏名とクラスも記録に残す
var PLAN = '試験の予定', PLAN_HEAD = ['試験ID', '試験名', '始めのレベル', '時間（分）', '状態', '作成日時', '作成者', '更新日時', '更新者'];
var MEMBER = '試験の参加者', MEMBER_HEAD = ['試験ID', '学籍番号', '学籍番号（WSDB）', '氏名', '選んだ時のクラス', '状態'];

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
  var id = String(p && p.plan || ''), pl = id ? plan_(id) : null;
  // 参加者リストからの試験は、試験名と時間を設定のとおりにする。始めのレベルだけ、その学生に合わせて変えられる
  var t = terms_(pl ? { title: pl['試験名'], level: p.level, minutes: pl['時間（分）'] } : p), s = slStudent_(sid);
  if (pl && pl['状態'] !== '実施中') throw new Error('この試験は終了しています。続けるときは「もう一度開く」を押してください。');
  if (pl && !members_(id).some(function (m) { return s && m['学籍番号'] === s.sid; })) throw new Error('この学生は、この試験の参加者に入っていません。「最新にする」を押してください。');
  if (!s || !s.on) throw new Error('在校生を選んでください。');
  return JSON.stringify({ url: ticket_({ kind: 'exam', title: t.title, level: t.level, minutes: t.minutes, expires: Date.now() / 1000 + 2 * 3600, plan: id, sid: s.sid, wsdb: s.id, name: s.name, nick: s.nick, cls: s.cls }) });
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

/* ---------- 試験の設定と参加者 ---------- */
function now_() { return Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss'); }
/** シートの一番下に、文字のまま足す。シートがなければ見出しを付けて作る */
function add_(name, headRow, rows) {
  if (!rows.length) return;
  var ss = SpreadsheetApp.getActive(), sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); sh.appendRow(headRow); }
  var at = sh.getLastRow() + 1, lack = at + rows.length - 1 - sh.getMaxRows();
  if (lack > 0) sh.insertRowsAfter(sh.getMaxRows(), lack);
  sh.getRange(at, 1, rows.length, headRow.length).setNumberFormat('@').setValues(rows);
}
function put_(t, r, h, v) { t.sh.getRange(r.__row, t.head.indexOf(h) + 1).setNumberFormat('@').setValue(v); r[h] = v; }
function rows_(name) { var t = table_(name); return t ? t.rows : []; }
function plan_(id) {
  var r = rows_(PLAN).filter(function (x) { return x['試験ID'] === String(id); })[0];
  if (!r) throw new Error('この試験が見つかりません。「最新にする」を押してください。');
  return r;
}
function members_(id) { return rows_(MEMBER).filter(function (m) { return m['試験ID'] === String(id) && m['状態'] === '参加'; }); }
function plans_() {
  var by = {};
  rows_(MEMBER).forEach(function (m) { if (m['状態'] === '参加') (by[m['試験ID']] = by[m['試験ID']] || []).push({ sid: m['学籍番号'], id: m['学籍番号（WSDB）'], name: m['氏名'], cls: m['選んだ時のクラス'] }); });
  return rows_(PLAN).filter(function (r) { return r['試験ID']; }).reverse().map(function (r) {
    return { id: r['試験ID'], title: r['試験名'], level: r['始めのレベル'], minutes: r['時間（分）'], state: r['状態'], at: r['作成日時'], by: r['作成者'], seen: r['更新日時'], members: by[r['試験ID']] || [] };
  });
}
function planLock_(id, seen, f) {
  var u = guard_(), lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var t = table_(PLAN), r = id ? plan_(id) : null;
    if (r && String(seen || '') !== r['更新日時']) throw new Error('この試験は、画面を開いたあとに、ほかの人が直しています。「最新にする」を押して、内容を確かめてからもう一度直してください。');
    var by = staffName_(u), at = now_(), key = f(t, r, by, at);
    SpreadsheetApp.flush();
    return JSON.stringify({ id: key, plans: plans_() });
  } finally { lock.releaseLock(); }
}
/** 試験を作る・直す。p＝{title, level, minutes, sids, seen}。id が空なら新しく作る */
function webPlanSave(id, p) {
  guard_();
  p = p || {};
  var t0 = terms_(p), sids = (Array.isArray(p.sids) ? p.sids : []).map(String).filter(function (x, i, a) { return a.indexOf(x) === i; });
  if (!sids.length) throw new Error('参加する学生を1人以上選んでください。');
  return planLock_(id, p.seen, function (t, r, by, at) {
    if (rows_(PLAN).some(function (x) { return x['試験名'] === t0.title && x['試験ID'] !== String(id || ''); })) throw new Error('同じ名前の試験があります。違う名前にしてください。');
    var key = id ? String(id) : Utilities.getUuid().slice(0, 8), old = id ? members_(id) : [], what = [], all = slStudents_();
    var add = sids.filter(function (x) { return !old.some(function (m) { return m['学籍番号'] === x; }); }).map(function (x) {
      var s = all.filter(function (y) { return y.sid === x && y.on; })[0];
      if (!s) throw new Error('在校生ではない学生が入っています。「最新にする」を押して、選び直してください。');
      return s;
    });
    var out = old.filter(function (m) { return sids.indexOf(m['学籍番号']) < 0; });
    var done = rows_(SHEET).filter(function (x) { return id && x['試験ID'] === key; }).map(function (x) { return x['学籍番号']; });
    out.forEach(function (m) { if (done.indexOf(m['学籍番号']) >= 0) throw new Error(m['氏名'] + ' さんは、もう試験を受けているので外せません。'); });
    if (!r) {
      add_(PLAN, PLAN_HEAD, [[key, t0.title, t0.level, String(t0.minutes), '実施中', at, by, at, by]]);
      what.push('試験を作成：' + t0.title);
    } else {
      [['試験名', t0.title], ['始めのレベル', t0.level], ['時間（分）', String(t0.minutes)]].forEach(function (x) {
        if (r[x[0]] === x[1]) return;
        what.push(x[0] + '：' + r[x[0]] + ' → ' + x[1]);
        put_(t, r, x[0], x[1]);
      });
    }
    if (out.length) {
      var mt = table_(MEMBER);
      out.forEach(function (m) { put_(mt, m, '状態', '取消'); });
      what.push('参加者から外した：' + out.map(function (m) { return m['学籍番号（WSDB）'] + ' ' + m['氏名']; }).join('、'));
    }
    add_(MEMBER, MEMBER_HEAD, add.map(function (s) { return [key, s.sid, s.id, s.name, s.cls, '参加']; }));
    if (add.length) what.push('参加者に入れた：' + add.map(function (s) { return s.id + ' ' + s.name; }).join('、'));
    if (r && what.length) { put_(t, r, '更新日時', at); put_(t, r, '更新者', by); }
    if (what.length) add_(LOG, LOG_HEAD, [[at, key, by, what.join('\n')]]);
    return key;
  });
}
/** 終了にする・もう一度開く。試験は消さない */
function webPlanState(id, end, seen) {
  return planLock_(String(id || '-'), seen, function (t, r, by, at) {
    var v = end ? '終了' : '実施中';
    if (r['状態'] !== v) {
      add_(LOG, LOG_HEAD, [[at, r['試験ID'], by, '状態：' + r['状態'] + ' → ' + v]]);
      put_(t, r, '状態', v); put_(t, r, '更新日時', at); put_(t, r, '更新者', by);
    }
    return r['試験ID'];
  });
}

/* ---------- 結果 ---------- */
function table_(name) {
  var sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) return null; // 1人目の試験が終わると、サーバーがシートを作る
  var v = sh.getDataRange().getDisplayValues(), head = v.shift().map(function (x) { return x.trim(); });
  LIST.concat(EDIT, ['更新日時', '更新者']).forEach(function (h) { if (name === SHEET && head.indexOf(h) < 0) throw new Error('シート「' + SHEET + '」に見出し「' + h + '」がありません。'); });
  return { sh: sh, head: head, rows: v.map(function (r, i) { var o = { __row: i + 2 }; head.forEach(function (h, k) { o[h] = r[k]; }); return o; }) };
}
function brief_(r) { var o = {}; LIST.forEach(function (h) { o[h] = r[h]; }); o['試験ID'] = r['試験ID'] || ''; return o; } // 試験IDの列は、前の版で作ったシートにはない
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
    plans: plans_(),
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
    var fin = String(p['最終判定'] || ''), at = now_(), by = staffName_(u);
    if (fin && LEVELS.concat('判定しない').indexOf(fin) < 0) throw new Error('最終判定を選び直してください。');
    EDIT.forEach(function (h) {
      var v = String(p[h] || '').trim().slice(0, 2000);
      if (v === r[h]) return;
      what.push(h + '：' + (r[h] || '（空欄）') + ' → ' + (v || '（空欄）'));
      put_(t, r, h, v);
    });
    if (what.length) {
      put_(t, r, '更新日時', at); put_(t, r, '更新者', by);
      add_(LOG, LOG_HEAD, [[at, r['記録ID'], by, what.join('\n')]]);
      SpreadsheetApp.flush();
    }
    return JSON.stringify({ item: detail_(r), row: brief_(r) });
  } finally { lock.releaseLock(); }
}
