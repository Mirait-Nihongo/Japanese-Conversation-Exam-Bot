const assert = require('assert'), make = require('./gas_env.js');
const HEADER = JSON.parse(process.argv[2]), secret = process.argv[3];
const row = (o) => HEADER.map((h) => o[h] || '');
const { ctx, env } = make({ secret, ledger: make.LEDGER, results: [HEADER, row({ '記録ID': 'r1', '日時': '2026/12/30 10:00', '試験名': '期末', '学籍番号': '2504001', '氏名': 'MIHON TARO', 'AI判定': 'A2' })] });
const J = JSON.parse, T = { title: '期末', level: 'B1', minutes: '10' };

const d = J(ctx.webLoad());
assert.deepStrictEqual(d.students.map((s) => s.sid), ['2504001', '2604002', '2604003']); // 在校生だけ
assert(!JSON.stringify(d).includes('080') && !JSON.stringify(d).includes('2000/01/01')); // 使わない項目を返さない
const token = (r) => J(r).url.split('/#')[1];
const exam = token(ctx.webExam('L2504-001', T)), link = J(ctx.webPractice({ ...T, days: '7' })).url.split('?p=')[1];
assert.throws(() => ctx.webExam('2404009', T), /在校生/);
assert.throws(() => ctx.webExam('2504001', { ...T, title: '' }), /名前/);
assert.throws(() => ctx.webExam('2504001', { ...T, minutes: 'x' }), /時間/);

// 保存、記録、上書き防止
const s = J(ctx.webResultSave('r1', { seen: '', '最終判定': 'B1', '先生のメモ': '=1+1' }));
assert.strictEqual(s.item['最終判定'], 'B1');
assert.match(s.item.log[0].what, /最終判定：（空欄） → B1/);
assert.throws(() => ctx.webResultSave('r1', { seen: '', '最終判定': 'A1' }), /ほかの人が/);
assert.throws(() => ctx.webResultSave('r1', { seen: s.item['更新日時'], '最終判定': 'S' }), /選び直して/);

// 試験の設定と参加者リスト
const plan = J(ctx.webPlanSave('', { title: '期末A', level: 'A2', minutes: '10', sids: ['2504001', '2604002', '2604002'] }));
const P = () => J(ctx.webLoad()).plans[0], seen = () => P().seen;
assert.deepStrictEqual(P().members.map((m) => m.name), ['MIHON TARO', 'SAMPLE HANAKO']);
const inPlan = token(ctx.webExam('2604002', { plan: plan.id, level: 'A1', title: '別の名前', minutes: '30' }));
assert.throws(() => ctx.webExam('2604003', { plan: plan.id, level: 'A1' }), /参加者に入っていません/);
assert.throws(() => ctx.webExam('2604002', { plan: 'none', level: 'A1' }), /見つかりません/);
assert.throws(() => ctx.webPlanSave('', { ...T, title: '期末A', sids: ['2504001'] }), /同じ名前/);
assert.throws(() => ctx.webPlanSave('', { ...T, title: '期末B', sids: [] }), /1人以上/);
assert.throws(() => ctx.webPlanSave('', { ...T, title: '期末B', sids: ['2404009'] }), /在校生ではない/);
assert.strictEqual(P().title, '期末A'); // 失敗したときは作らない
assert.throws(() => ctx.webPlanSave(plan.id, { ...T, title: '期末A', sids: ['2504001'], seen: 'old' }), /ほかの人が/);
env.mine['会話試験'].rows.push(row({ '記録ID': 'r2', '学籍番号': '2504001', '試験ID': plan.id }));
assert.throws(() => ctx.webPlanSave(plan.id, { ...T, title: '期末A', sids: ['2604002'], seen: seen() }), /外せません/);
ctx.webPlanSave(plan.id, { ...T, title: '期末A', sids: ['2504001', '2604003'], seen: seen() });
assert.deepStrictEqual(P().members.map((m) => m.sid), ['2504001', '2604003']);
assert.strictEqual(P().level, 'B1');
assert.throws(() => ctx.webExam('2604002', { plan: plan.id, level: 'A1' }), /参加者に入っていません/); // 外した学生
assert.match(env.mine['会話試験の変更記録'].rows.at(-1)[3], /始めのレベル：A2 → B1[^]*外した：L2604-002[^]*入れた：L2604-003/);
ctx.webPlanState(plan.id, true, seen());
assert.throws(() => ctx.webExam('2504001', { plan: plan.id, level: 'A1' }), /終了しています/);
ctx.webPlanState(plan.id, false, seen());
ctx.webExam('2504001', { plan: plan.id, level: 'A1' });

// 学生のアカウントでは何もできない
env.user = 'student@example.com';
// 練習のリンクだけは、学校のアカウントなら学生も開ける。学外・書き換え・期限切れ・別の種類は開けない
const practice = ctx.practiceUrl_(link).url.split('/#')[1];
assert.strictEqual(ctx.practiceUrl_(link.replace(/^..../, 'AAAA')).error, 'link');
assert.strictEqual(ctx.practiceUrl_(exam).error, 'link');
assert.strictEqual(ctx.practiceUrl_(practice).error, 'link');
assert.strictEqual(ctx.practiceUrl_(ctx.sign_({ kind: 'link', title: 'x', level: 'A2', minutes: 5, expires: 1 })).error, 'link');
for (const u of ['', 'who@gmail.com', 'who@example.com.evil.test', 'example.com@gmail.com']) { env.user = u; assert.strictEqual(ctx.practiceUrl_(link).error, 'account', u); }
env.user = 'student@example.com';
for (const f of ['webLoad', 'webExam', 'webPractice', 'webResult', 'webResultSave', 'webPlanSave', 'webPlanState']) assert.throws(() => ctx[f]('r1', {}), /権限/, f);
env.user = 'teacher@example.com'; env.ledgerDown = true;
assert.throws(() => ctx.webLoad(), /学生台帳を開けません/);

console.log(JSON.stringify({ exam, practice, link, inPlan, plan: plan.id }));
