// Load-test copy only: fills an empty database with one big test campaign (50,000 paid test gifts, 200 ambassadors, 5 levels)
// before the server starts. It refuses to run on a database that already holds users, so it can never touch real data.
const crypto = require('crypto'); const { db } = require('../lib/db');
// the server adds some columns when it starts: wait for them, then seed in one transaction
const ready = () => ['qty', 'cert_no', 'mkt'].every(c => db.prepare('PRAGMA table_info(donations)').all().some(r => r.name === c));
(async () => { for (let i = 0; i < 90 && !ready(); i++) await new Promise(r => setTimeout(r, 1000)); if (!ready()) { console.log('seed: server schema not ready'); process.exit(1); }
if (db.prepare('SELECT COUNT(*) n FROM users').get().n > 0) { console.log('seed: database not empty, nothing done'); process.exit(0); }
db.transaction(() => {
const uid = db.prepare("INSERT INTO users(email,pass,name,org,role,org_name,org_number) VALUES('loadtest@example.invalid','x','בדיקת עומס','עמותת בדיקה','user','עמותת בדיקה','580000000')").run().lastInsertRowid;
const cid = db.prepare("INSERT INTO campaigns(user_id,slug,title,subtitle,story,goal,currency,multiplier,status,color,lang,settings) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(uid, 'loadtest', 'קמפיין בדיקת עומס', 'בדיקה', 'סיפור הקמפיין '.repeat(80), 5000000, 'ILS', 2, 'draft', '#2563eb', 'he', '{}').lastInsertRowid;
[18, 36, 100, 180, 500].forEach((a, i) => db.prepare('INSERT INTO levels(campaign_id,name,amount,descr,pos) VALUES(?,?,?,?,?)').run(cid, 'רמה ' + (i + 1), a, 'תיאור', i));
const teams = []; for (let i = 0; i < 200; i++) teams.push(db.prepare('INSERT INTO teams(campaign_id,slug,name,goal,phone,pos) VALUES(?,?,?,?,?,?)').run(cid, 't' + i, 'שגריר ' + i, [5000, 10000, 20000, 50000][i % 4], '05' + (10000000 + i), i).lastInsertRowid);
const names = ['משה', 'דוד', 'שרה', 'רחל', 'יוסף', 'אברהם', 'מרים', 'יעקב', 'לאה', 'חנה'], pick = a => a[Math.floor(Math.random() * a.length)];
const ins = db.prepare('INSERT INTO donations(campaign_id,team_id,amount,currency,name,phone,email,dedication,anonymous,status,test,provider,ref,installments,monthly,token,meta,created,paid_at,verified,qty) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
for (let i = 0; i < 50000; i++) { const t = new Date(Date.now() - Math.random() * 2 * 864e5).toISOString().replace('T', ' ').slice(0, 19); ins.run(cid, Math.random() < .17 ? null : pick(teams), pick([18, 36, 50, 100, 180, 250, 500, 1000, 1800]), 'ILS', pick(names) + ' ' + pick(names), '0500000000', '', Math.random() < .3 ? 'לזכות ' + pick(names) : '', Math.random() < .1 ? 1 : 0, 'paid', 1, 'test', 'TEST', 1, 0, crypto.randomBytes(16).toString('hex'), '{}', t, t, 1, 1); }
})();
console.log('seed: done,', db.prepare('SELECT COUNT(*) n FROM donations').get().n, 'gifts');
})();
