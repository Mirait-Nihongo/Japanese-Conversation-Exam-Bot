const assert = require('assert'), make = require('./gas_env.js');
const HEADER = JSON.parse(process.argv[2]), secret = process.argv[3];
const row = (o) => HEADER.map((h) => o[h] || '');
const { ctx, env } = make({ secret, ledger: make.LEDGER, results: [HEADER, row({ '記録ID': 'r1', '日時': '2026/12/30 10:00', '試験名': '期末', '学籍番号': '2504001', '氏名': 'MIHON TARO', 'AI判定': 'A2' })] });
const J = JSON.parse, T = { title: '期末', level: 'B1', minutes: '10' };

const d = J(ctx.webLoad());
assert.deepStrictEqual(d.students.map((s) => s.sid), ['2504001', '2604002', '2604003']); // 在校生だけ
assert(!JSON.stringify(d).includes('080') && !JSON.stringify(d).includes('2000/01/01')); // 使わない項目を返さない
const token = (r) => J(r).url.split('/#')[1];
const exam = token(ctx.webExam('L2504-001', T)), practice = token(ctx.webPractice({ ...T, days: '7' }));
assert.throws(() => ctx.webExam('2404009', T), /在校生/);
assert.throws(() => ctx.webExam('2504001', { ...T, title: '' }), /名前/);
assert.throws(() => ctx.webExam('2504001', { ...T, minutes: 'x' }), /時間/);

// 保存、記録、上書き防止
const s = J(ctx.webResultSave('r1', { seen: '', '最終判定': 'B1', '先生のメモ': '=1+1' }));
assert.strictEqual(s.item['最終判定'], 'B1');
assert.match(s.item.log[0].what, /最終判定：（空欄） → B1/);
assert.throws(() => ctx.webResultSave('r1', { seen: '', '最終判定': 'A1' }), /ほかの人が/);
assert.throws(() => ctx.webResultSave('r1', { seen: s.item['更新日時'], '最終判定': 'S' }), /選び直して/);

// 学生のアカウントでは何もできない
env.user = 'student@example.com';
for (const f of ['webLoad', 'webExam', 'webPractice', 'webResult', 'webResultSave']) assert.throws(() => ctx[f]('r1', {}), /権限/, f);
env.user = 'teacher@example.com'; env.ledgerDown = true;
assert.throws(() => ctx.webLoad(), /学生台帳を開けません/);

console.log(JSON.stringify({ exam, practice }));
