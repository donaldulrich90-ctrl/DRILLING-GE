// Anciens totaux mensuels : lecture du tableau, calcul annuel, serveur.
// node scripts/test-production-history.js   (Node ≥ 22 : node:sqlite, aucune dépendance)
process.removeAllListeners('warning'); process.on('warning', () => {});
const assert = require('assert');
const G = require('../public/monthly-history.js');

// ── Lecture (chiffres fictifs, même forme que les tableaux du terrain) ──
const N = null;
const rows = [
    ['TABLEAU DES METRAGES ANNUELLE JANVIER DECEMBRE 2026', N, N, N, N, N, 'TABLEAU DES HEURES ANNUELLE JANVIER 2025 A DECEMBRE 2025'],
    [],
    ['MOIS', 'DR01', 'DR2', 'TOTAL', 'REFORAGE', N, 'MOIS', 'ADT 101', 'TOTAL'],
    ['JANVIER', 100.5, N, 100.5, 0.5, N, 'DECEMBRE', 20, 20],
    ['FÉVRIER', '1 200,25', 50, 1250.25, '60:67:00', N, 'JANVIER', 30, 30],
    ['MARS', 'abc', 10, 99, '44:42:00', N, 'FEVRIER', 40, 40],
    ['TOTAL', N, N, 1360.75, N, N, 'TOTAL', 90, 80]
];
const [m, h] = G.parse([{ name: 'F', rows }]);
assert.deepStrictEqual([m.metric, m.year, h.metric, h.year], ['meters', 2026, 'hours', 2025]);
assert.strictEqual(m.total, 1360.75);
assert.deepStrictEqual(m.issues.map((x) => x.type), ['value', 'rowTotal'], 'valeur illisible et total de mars signalés');
assert.deepStrictEqual(m.redrill.map((x) => [x.month, x.hours, x.decimal, x.minutes]), [[0, 12, undefined, undefined], [1, undefined, 60.67, 61.117], [2, 44.7, undefined, undefined]]);
assert.deepStrictEqual(h.issues.map((x) => x.type), ['before', 'total']); assert.strictEqual(h.outside, 20);
assert.strictEqual(G.ymOf(h.year, h.cells[0]), '2024-12', 'décembre avant janvier = année précédente');
assert.strictEqual(G.norm('dr-01'), G.norm('DR1')); assert.notStrictEqual(G.norm('DR10'), G.norm('DR1'));

// ── Année : un mois ne compte jamais deux fois ──
const H = (yearMonth, machine, value, o = {}) => ({ siteId: 1, yearMonth, metric: 'meters', machine, value, priority: 0, source: 'f.xlsx', ...o });
const daily = { 1: { '2026-10': { DR01: 70 }, '2026-11': { DR01: 500 } } };
let y = G.mergeYear([H('2026-01', 'DR1', 100), H('2026-10', 'DR1', 90), H('2025-01', 'DR1', 5), H('2026-01', '', 3, { metric: 'redrill' }), H('2026-01', 'ADT 1', 8, { metric: 'hours' })], 2026, daily, (n) => n === 'DR1' ? 'DR01' : n);
assert.strictEqual(y.total, 670, 'octobre : les saisies priment'); assert.deepStrictEqual(y.repris, ['2026-01']); assert.deepStrictEqual(y.machines, { DR01: 670 });
assert.strictEqual(y.months['2026-01'].redrill, 3); assert.strictEqual(y.hours['ADT 1']['2026-01'], 8);
y = G.mergeYear([H('2026-10', 'DR1', 90, { priority: 1 })], 2026, daily, (n) => n);
assert.strictEqual(y.total, 590, 'octobre : fichier choisi'); assert.deepStrictEqual(y.repris, ['2026-10']);
assert.strictEqual(G.mergeYear([H('2026-10', 'X', 9, { siteId: 2 })], 2026, daily).total, 579, 'autre site : les deux comptent');

// ── Targets ──
const tl = G.parseTargets([{ name: 'T', rows: [
    [N, 'Production', 'Unit', 'FY2026', 46023, 46054, 46082],
    [N, 'Total drilling meters', 'meters', 60, 10.004, 20, 30],
    [N, 'Drill availability', '%', N, 0.8, 0.85, 'x'],
    [N, 'Meters per day', 'm', N, 1, 2, 3]
] }, { name: 'U', rows: [['Budget 2027'], ['', 'janv.', 'févr.', 'mars'], ['Métrage', 40001, 40002, 40003]] }]);
assert.deepStrictEqual(tl.map((l) => [l.field, l.year]), [['metersMonth', 2026], ['availPct', 2026], ['metersDay', 2026], ['metersMonth', 2027]]);
assert.deepStrictEqual(G.targetValues(tl[0]), { '2026-01': 10, '2026-02': 20, '2026-03': 30 }); assert.strictEqual(tl[0].total, 60);
assert.deepStrictEqual(G.targetValues(tl[1]), { '2026-01': 80, '2026-02': 85 }); assert.deepStrictEqual(tl[1].bad, ['x']);
assert.deepStrictEqual(G.targetValues(tl[3]), { '2027-01': 40001, '2027-02': 40002, '2027-03': 40003 });

// ── Serveur ──
const { DatabaseSync } = require('node:sqlite');
const raw = new DatabaseSync(':memory:');
const db = {
    serialize(f) { f(); },
    all(s, p, cb) { try { cb(null, raw.prepare(s).all(...p)); } catch (e) { cb(e); } },
    get(s, p, cb) { try { cb(null, raw.prepare(s).get(...p)); } catch (e) { cb(e); } },
    run(s, p, cb) { if (typeof p === 'function') { cb = p; p = []; } try { const r = raw.prepare(s).run(...p); cb.call({ changes: Number(r.changes) }, null); } catch (e) { cb.call({}, e); } }
};
raw.exec("CREATE TABLE sites (id INTEGER PRIMARY KEY, name TEXT, enterpriseId INTEGER); INSERT INTO sites VALUES (1,'A',4),(9,'Z',5);");
const R = {}; const app = {}; ['get', 'post', 'delete'].forEach((k) => { app[k] = (p, fn) => { R[k] = fn; }; });
require('../routes/production-history')(app, { db, getEnterpriseId: (r) => r.eid });
const call = (k, body, { eid = 4, role = 'admin', query = {} } = {}) => new Promise((ok) => { let st = 200; const res = { status(s) { st = s; return res; }, json(b) { ok({ status: st, body: b }); } }; R[k]({ method: k.toUpperCase(), eid, body, query, auth: { role, username: 'x' } }, res); });
const L = (yearMonth, machine, value, metric = 'meters') => ({ yearMonth, metric, machine, value });
(async () => {
    const imp = (r, o, siteId = 1) => call('post', { siteId, source: 'f.xlsx', rows: r }, o);
    assert.strictEqual((await imp([L('2026-01', 'DR01', 1)], { role: 'foreur' })).status, 403);
    assert.strictEqual((await imp([L('2026-01', 'DR01', 1)], {}, 9)).status, 400, 'site d\'une autre entreprise');
    assert.strictEqual((await imp([L('2026-01', 'DR01', 1)], {}, null)).status, 400, 'site obligatoire');
    for (const bad of [L('2026-13', 'DR01', 1), L('2099-01', 'DR01', 1), L('2026-01', '', 1), L('2026-01', 'DR01', -1), L('2026-01', 'DR01', '5'), L('2026-01', 'DR01', 1, 'x')]) assert.strictEqual((await imp([L('2026-02', 'DR01', 1), bad])).status, 400, JSON.stringify(bad));
    assert.strictEqual((await imp([L('2026-01', 'DR01', 1), L('2026-01', 'dr01', 1)])).status, 400, 'doublon');
    assert.strictEqual((await call('get')).body.length, 0, 'un envoi refusé n\'enregistre rien');
    await imp([L('2026-01', 'DR01', 10), L('2026-01', 'DR02', 20), L('2026-02', 'DR01', 30), L('2025-12', 'DR01', 40), L('2026-01', '', 5, 'redrill')]);
    await imp([L('2026-01', 'DR01', 11)]);
    const v = (await call('get')).body.map((x) => [x.yearMonth, x.metric, x.machine, x.value].join(' '));
    assert.deepStrictEqual(v, ['2025-12 meters DR01 40', '2026-01 meters DR01 11', '2026-01 redrill  5', '2026-02 meters DR01 30'], 'le mois renvoyé est remplacé, les autres restent');
    assert.strictEqual((await call('get', null, { eid: 5 })).body.length, 0);
    assert.strictEqual((await call('delete', null, { eid: 5, query: { year: '2026', siteId: '1' } })).body.deleted, 0);
    assert.strictEqual((await call('delete', null, { query: { year: '2026', siteId: '1' } })).body.deleted, 3);
    assert.strictEqual((await call('get')).body.length, 1);
    console.log('✅ Anciens totaux mensuels : OK');
})().catch((e) => { console.error(e); process.exit(1); });
