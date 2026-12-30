import { Voice } from './voice.js';

const $ = (id) => document.getElementById(id);
const show = (id, on = true) => { $(id).hidden = !on; };
// [漢字|かな] をルビにする。入力や AI の文字には使わない(そちらは textContent で出す)
function ruby(el, text) {
  el.replaceChildren(...text.split(/(\[[^\]]+\])/).map((p) => {
    const m = p.match(/^\[(.+)\|(.+)\]$/);
    if (!m) return document.createTextNode(p);
    const r = document.createElement('ruby'), t = document.createElement('rt');
    r.append(m[1]); t.append(m[2]); r.append(t);
    return r;
  }));
}
function add(parent, tag, text, cls) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  parent.append(e);
  return e;
}
// 試験は先生向けの言葉、練習は学生向けのやさしい日本語
const WORDS = {
  exam: {
    check: 'マイクを確かめる', start: '試験を始める', end: '試験を途中で終える', endAsk: '終えて評価する', endNo: '続ける',
    speak: '相手が話しています', listen: 'どうぞ話してください', wait: 'つないでいます…', re: '通信が切れました。つなぎ直しています…',
    left: (m) => `残り ${m}`, over: 'まもなく終わります',
    evaluating: '評価しています。1〜3分かかります。この画面は閉じないでください。', saving: '',
    micNo: 'マイクを使えません。ブラウザの設定でこのページのマイクを許可してから、もう一度押してください。',
    ticket: '受験票の期限が切れているか、正しくありません。職員の画面で試験を準備し直してください。',
    server: '会話のサーバーにつながりませんでした。少し待ってから、職員の画面で試験を準備し直してください。続くときは担当者に連絡してください。',
    nospeech: '学生の声が届く前に終わりました。記録は残していません。もう一度始めるときは、この画面を読み込み直してください。',
    closed: '通信が切れました。そこまでの会話の評価はサーバーで続けています。数分後に、職員の画面の「結果」を確かめてください。',
  },
  practice: {
    check: 'マイクを [確|たし]かめる', start: '[練習|れんしゅう]を [始|はじ]める', end: '[終|お]わる', endAsk: '[本当|ほんとう]に [終|お]わる', endNo: '[続|つづ]ける',
    speak: '[聞|き]いてください', listen: '[話|はな]してください', wait: 'つないでいます…', re: 'もう[一度|いちど] つないでいます…',
    left: (m) => `あと ${m}`, over: 'もうすぐ [終|お]わります',
    evaluating: '[結果|けっか]を [作|つく]っています。1〜2[分|ふん] [待|ま]ってください。',
    micNo: 'マイクが [使|つか]えません。ブラウザの [設定|せってい]で マイクを「[許可|きょか]」に してください。',
    ticket: '[時間|じかん]が [過|す]ぎました。[先生|せんせい]の リンクを もう[一度|いちど] [開|ひら]いてください。',
    server: 'つながりませんでした。[少|すこ]し [待|ま]って、もう[一度|いちど] やってください。',
    nospeech: 'あなたの [声|こえ]が [聞|き]こえませんでした。もう[一度|いちど] やってください。',
    closed: '[通信|つうしん]が [切|き]れました。もう[一度|いちど] やってください。',
  },
};

const ticket = decodeURIComponent(location.hash.slice(1));
let info, W, voice, started = 0, total = 0, state = 'wait', finished = false, busy = false;

function note(text, kind = 'danger') {
  const box = $('note'); box.replaceChildren();
  if (!text) return;
  ruby(add(add(box, 'div', undefined, `mt-notice mt-notice--${kind}`), 'span', undefined, 'mt-notice__text'), text);
}
function message(text, kind) {
  finished = true;
  for (const id of ['loading', 'exam-ready', 'practice-ready', 'ready-acts', 'talk']) show(id, false);
  show('after');
  const n = add(add($('after-body'), 'div', undefined, `mt-notice mt-notice--${kind}`), 'span', undefined, 'mt-notice__text easy-text');
  ruby(n, text);
}

async function init() {
  let res;
  try {
    res = await fetch('/api/ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }) });
  } catch { return message(WORDS.practice.server, 'danger'); }
  if (!res.ok) return message(res.status === 404 ? WORDS.practice.ticket : WORDS.practice.server, 'danger');
  info = await res.json(); W = WORDS[info.kind];
  show('loading', false); show('ready-acts');
  if (info.kind === 'exam') {
    document.title = info.title;
    $('ex-title').textContent = info.title;
    $('ex-name').textContent = info.name;
    $('ex-sub').textContent = [info.nick, info.wsdb || info.sid, info.cls].filter(Boolean).join('　');
    $('ex-min').textContent = info.minutes;
    show('exam-ready');
  } else {
    $('pr-min').textContent = info.minutes;
    show('practice-ready');
  }
  ruby($('check'), W.check); ruby($('start'), W.start); ruby($('end'), W.end); ruby($('end-no'), W.endNo);
}

async function mic() {
  if (voice) return true;
  const v = new Voice(onMessage);
  try { await v.openMic(); } catch (e) { console.error(e); v.closeMic(); note(W.micNo); return false; }
  voice = v; note(''); show('meter'); requestAnimationFrame(draw);
  return true;
}

$('check').onclick = async () => { if (busy) return; busy = true; await mic(); busy = false; };
$('start').onclick = async () => {
  if (busy) return;
  busy = true;
  if (!(await mic())) { busy = false; return; }
  for (const id of ['exam-ready', 'practice-ready', 'ready-acts']) show(id, false);
  show('talk'); setState('wait');
  voice.connect({ ticket, call_name: info.kind === 'practice' ? $('call').value.trim() : '' });
};
$('end').onclick = () => {
  if ($('end-no').hidden) { ruby($('end'), W.endAsk); $('end').classList.add('mt-btn--danger'); show('end-no'); return; }
  voice.stop(); show('end-acts', false);
};
$('end-no').onclick = () => { ruby($('end'), W.end); $('end').classList.remove('mt-btn--danger'); show('end-no', false); };

function setState(s) {
  if (s === state && $('state').hasChildNodes()) return;
  state = s;
  ruby($('state'), W[s]);
  $('orb').className = `orb ${s === 'listen' ? 'listen' : s === 'speak' ? 'speak' : 'wait'}`;
}
function draw(now) {
  if (finished || !voice) return;
  const lv = Math.min(1, voice.level * 7);
  $('meter').firstElementChild.style.width = `${lv * 100}%`;
  if (started) {
    if (state === 'speak' || state === 'listen') setState(voice.speaking ? 'speak' : 'listen');
    $('orb').style.setProperty('--s', state === 'listen' ? 1 + lv * 0.6 : state === 'speak' ? 1.1 + Math.sin(now / 160) * 0.08 : 1);
    const left = Math.max(0, Math.ceil(total - (performance.now() - started) / 1000));
    if (left > 0) $('left').textContent = W.left(`${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`);
    else ruby($('left'), W.over);
  }
  requestAnimationFrame(draw);
}

const caption = { examiner: '', student: '' };
function onMessage(m) {
  if (m.type === 'started') { started = performance.now(); total = m.seconds; setState('listen'); }
  else if (m.type === 'reconnecting') setState('re');
  else if (m.type === 'reconnected') setState('listen');
  else if (m.type === 'caption') {
    caption[m.role] = m.text;
    show('caption'); $('caption').replaceChildren();
    if (caption.examiner) add($('caption'), 'p', `AI：${caption.examiner}`);
    if (caption.student) add($('caption'), 'p', `あなた：${caption.student}`);
  } else if (m.type === 'evaluating') {
    setState('evaluating'); show('end-acts', false); show('caption', false); show('left', false);
  } else if (m.type === 'saved') {
    voice.closeMic();
    if (!m.ok) message('結果をシートに保存できませんでした。内容はサーバーの記録に残っています。担当者に、学生の氏名と今の時刻を伝えてください。', 'danger');
    else message(`${info.name} さんの結果を保存しました。${m.completed ? '' : '（途中で終わった試験として記録しました）'}この画面を閉じ、職員の画面の「結果」で確かめてください。`, 'ok');
  } else if (m.type === 'result') { voice.closeMic(); result(m); }
  else if (m.type === 'error') { voice.closeMic(); message(W[m.reason] || W.server, 'danger'); }
  else if (m.type === 'closed' && !finished) { voice.closeMic(); message(W.closed, 'warning'); }
}

function result(m) {
  if (!m.result) {
    message(m.status === '判定不能' ? 'おつかれさまでした。[話|はな]した [量|りょう]が [少|すく]ないので、[結果|けっか]を [出|だ]せません。[次|つぎ]は もっと たくさん [話|はな]しましょう。'
      : 'おつかれさまでした。[結果|けっか]を [作|つく]れませんでした。', 'info');
    return;
  }
  message('おつかれさまでした。', 'ok');
  const b = $('after-body');
  const list = (title, items) => { ruby(add(b, 'h2'), title); const p = add(add(b, 'div', undefined, 'mt-panel easy-text'), 'ul'); items.forEach((t) => add(p, 'li', t)); };
  list('よかったこと', m.result.good);
  list('[次|つぎ]に [練習|れんしゅう]すること', m.result.next);
  list('できたこと', m.result.can_do);
  ruby(add(b, 'h2'), '[今日|きょう]の [会話|かいわ]の レベル（めやす）');
  const p = add(b, 'div', undefined, 'mt-panel');
  add(p, 'div', m.level, 'lv');
  const t = add(add(p, 'table', undefined, 'mt-table'), 'tbody');
  m.result.aspects.forEach((a) => { const r = add(t, 'tr'); add(r, 'td', a.name); add(r, 'td', a.level); });
}
init();
