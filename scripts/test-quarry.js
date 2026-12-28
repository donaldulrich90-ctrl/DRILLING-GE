// Test du module Carrière (routes/quarry.js) sur une vraie base SQLite en mémoire.
// node scripts/test-quarry.js   (Node ≥ 22 : node:sqlite, aucune dépendance)
process.removeAllListeners('warning'); process.on('warning', () => {});
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const raw = new DatabaseSync(':memory:');
const db = {
    serialize(f) { f(); },
    all(s, p, cb) { try { cb(null, raw.prepare(s).all(...p)); } catch (e) { cb(e); } },
    get(s, p, cb) { try { cb(null, raw.prepare(s).get(...p)); } catch (e) { cb(e); } },
    run(s, p, cb) { if (typeof p === 'function') { cb = p; p = []; } try { const r = raw.prepare(s).run(...(p || [])); cb && cb.call({ changes: Number(r.changes) }, null); } catch (e) { cb && cb.call({}, e); } }
};
raw.exec(`CREATE TABLE sites (id INTEGER PRIMARY KEY, name TEXT, enterpriseId INTEGER);
  CREATE TABLE module_state (id INTEGER PRIMARY KEY, enterpriseId INTEGER, moduleKey TEXT, data TEXT, updatedBy TEXT, UNIQUE(enterpriseId, moduleKey));
  INSERT INTO sites VALUES (1,'Loumbila',4),(2,'Ziniaré',4),(9,'Autre',5);`);
const old = { fronts: [{ id: 'FRT-001', name: 'Nord', status: 'EN COURS' }], tirs: [{ id: 'TIR-001', frontId: 'FRT-001', date: '2026-11-01', chargeKg: 500, volumeBCM: 1000 }],
    concassages: [{ id: 'CNC-001', date: '2026-11-02', tonneBrut: 100, tonneProduite: 80, grade: '0/4' }], stocks: [{ id: 'STK-001', grade: '0/4', designation: '', qteDisponible: 50 }],
    pesees: [{ id: 'PES-001', type: 'sortie', date: '2026-11-03', poidsBrut: 40, tare: 10, grade: '0/4' }] };
raw.prepare("INSERT INTO module_state (enterpriseId, moduleKey, data) VALUES (4,'quarry',?)").run(JSON.stringify(old));

const routes = []; const app = {};
['get', 'post', 'put', 'delete'].forEach((m) => { app[m] = (p, h) => routes.push({ m, p, h }); });
require('../routes/quarry')(app, { db, getEnterpriseId: (r) => r.eid });
function call(m, url, body, { eid = 4, role = 'superviseur', user = 'chef' } = {}) {
    const [path, qs] = url.split('?');
    for (const r of routes) {
        const keys = []; const mm = r.m === m && path.match(new RegExp('^' + r.p.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$'));
        if (!mm) continue;
        const params = {}; keys.forEach((k, i) => { params[k] = decodeURIComponent(mm[i + 1]); });
        return new Promise((ok) => { let st = 200; const res = { status(s) { st = s; return res; }, json(b) { ok({ status: st, body: b }); } };
            r.h({ method: m.toUpperCase(), eid, body, params, query: Object.fromEntries(new URLSearchParams(qs)), auth: { role, username: user } }, res); });
    }
    throw new Error('route ' + url);
}
let n = 0;
const add = (kind, data, o = {}) => call('post', '/api/quarry/records', { uid: o.uid || kind + '-' + (++n), kind, siteId: o.siteId === undefined ? 1 : o.siteId, data, force: o.force }, o);
const D = '2026-12-28';
(async () => {
    // Reprise : une seule fois, stock inchangé, liens conservés, original intact
    let g = (await call('get', '/api/quarry')).body;
    g = (await call('get', '/api/quarry')).body;
    assert.deepStrictEqual([g.fronts.length, g.tirs.length, g.concassages.length, g.stocks.length, g.pesees.length], [1, 1, 1, 1, 1]);
    assert.strictEqual(g.stocks[0].qteDisponible, 50, 'les anciennes saisies ne sont pas recomptées');
    assert.strictEqual(g.tirs[0].frontId, g.fronts[0].id);
    assert.strictEqual(raw.prepare('SELECT data FROM module_state').get().data, JSON.stringify(old));
    assert.strictEqual((await call('post', '/api/quarry/assign-site', { siteId: 9 })).status, 400, 'site d\'une autre entreprise');
    assert.strictEqual((await call('post', '/api/quarry/assign-site', { siteId: 1 })).body.updated, 5);
    const stk = (await call('get', '/api/quarry')).body.stocks[0].id;
    const qte = async (id = stk) => (await call('get', '/api/quarry')).body.stocks.find((s) => s.id === id).qteDisponible;

    // Concassage + , vente − , retour +
    assert.strictEqual((await add('concassage', { date: D, tonneBrut: 100, tonneProduite: 70.5, grade: '0/4' })).status, 200);
    assert.strictEqual(await qte(), 120.5);
    const v = await add('pesee', { date: D, type: 'sortie', poidsBrut: 45.3, tare: 15, stockId: stk, prixUnitaire: 5000 });
    assert.strictEqual(v.status, 200); assert.strictEqual(await qte(), 90.2);
    await add('pesee', { date: D, type: 'entree', poidsBrut: 12, tare: 10, grade: '0/4' }); assert.strictEqual(await qte(), 92.2);

    // Double envoi (réseau instable) : un seul enregistrement
    await add('pesee', { date: D, type: 'sortie', poidsBrut: 12, tare: 10, grade: '0/4' }, { uid: 'pesee-x' });
    assert.strictEqual((await add('pesee', { date: D, type: 'sortie', poidsBrut: 12, tare: 10, grade: '0/4' }, { uid: 'pesee-x' })).body.already, true);
    assert.strictEqual(await qte(), 90.2);

    // Stock insuffisant : confirmation demandée, puis négatif visible
    let r = await add('pesee', { date: D, type: 'sortie', poidsBrut: 110, tare: 10, grade: '0/4' });
    assert.strictEqual(r.status, 409); assert.strictEqual(r.body.needConfirm, true); assert.strictEqual(r.body.available, 90.2);
    r = await add('pesee', { date: D, type: 'sortie', poidsBrut: 110, tare: 10, grade: '0/4' }, { force: true, uid: 'pesee-neg' });
    assert.strictEqual(r.status, 200); assert.strictEqual(await qte(), -9.8);
    await call('delete', '/api/quarry/records/pesee-neg'); assert.strictEqual(await qte(), 90.2, 'suppression = stock restitué');

    // Deux ventes simultanées qui ensemble dépassent : une seule passe
    const two = await Promise.all([1, 2].map(() => add('pesee', { date: D, type: 'sortie', poidsBrut: 70, tare: 10, grade: '0/4' })));
    assert.deepStrictEqual(two.map((x) => x.status).sort(), [200, 409]); assert.strictEqual(await qte(), 30.2);

    // Saisies simultanées de deux personnes : aucune n'efface l'autre
    const before = (await call('get', '/api/quarry')).body.tirs.length;
    const f = (await call('get', '/api/quarry')).body.fronts[0].id;
    await Promise.all(Array.from({ length: 10 }, (_, i) => add('tir', { date: D, frontId: f, chargeKg: 10 }, { user: 'u' + i })));
    assert.strictEqual((await call('get', '/api/quarry')).body.tirs.length, before + 10);

    // Sites séparés : autre site = autre stock, créé au premier mouvement
    await add('concassage', { date: D, tonneBrut: 20, tonneProduite: 10, grade: '0/4' }, { siteId: 2 });
    g = (await call('get', '/api/quarry')).body;
    assert.strictEqual(g.stocks.find((s) => s.siteId === 2).qteDisponible, 10); assert.strictEqual(await qte(), 30.2);
    assert.strictEqual((await add('pesee', { date: D, poidsBrut: 5, stockId: stk }, { siteId: 2 })).status, 400, 'stock d\'un autre site');

    // Contrôles
    assert.strictEqual((await add('front', { name: 'x' }, { siteId: null })).status, 400, 'site obligatoire');
    assert.strictEqual((await add('front', { name: 'x' }, { siteId: 9 })).status, 400);
    assert.strictEqual((await add('front', { name: 'x' }, { role: 'visiteur' })).status, 403);
    assert.strictEqual((await add('pesee', { date: D, poidsBrut: 10, tare: 10, grade: '0/4' })).status, 400);
    assert.strictEqual((await add('concassage', { date: D, tonneBrut: 10, tonneProduite: 5 })).status, 400, 'grade obligatoire');
    assert.strictEqual((await call('delete', '/api/quarry/records/' + stk)).status, 409, 'stock mouvementé');
    await add('front', { name: 'Sud' }, { uid: 'front-z', user: 'paul', role: 'foreur' });
    assert.strictEqual((await call('delete', '/api/quarry/records/front-z', null, { role: 'foreur', user: 'jean' })).status, 403);
    assert.strictEqual((await call('delete', '/api/quarry/records/front-z', null, { role: 'foreur', user: 'paul' })).status, 200);
    // Autre entreprise : ne voit et ne supprime rien
    assert.strictEqual((await call('get', '/api/quarry', null, { eid: 5 })).body.stocks.length, 0);
    await call('delete', '/api/quarry/records/pesee-x', null, { eid: 5 }); assert.strictEqual(await qte(), 30.2);
    console.log('✅ Carrière : OK');
})().catch((e) => { console.error(e); process.exit(1); });
