// Test de GET /api/service/poste (ge-metrics.js) sur une vraie base SQLite en mémoire.
// node scripts/test-service-poste.js   (Node ≥ 22, sans dépendance)
process.removeAllListeners('warning'); process.on('warning', () => {});
process.env.SERVICE_API_KEY = 'svc-test';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const raw = new DatabaseSync(':memory:');
const norm = (p) => (p || []).map((v) => (v === undefined ? null : v));
const db = {
    all(sql, p, cb) { try { cb(null, raw.prepare(sql).all(...norm(p))); } catch (e) { cb(e); } },
    get(sql, p, cb) { try { cb(null, raw.prepare(sql).get(...norm(p))); } catch (e) { cb(e); } },
    run(sql, p, cb) { try { raw.prepare(sql).run(...norm(p)); cb && cb.call({}, null); } catch (e) { cb && cb.call({}, e); } }
};
const orig = Module._load;
Module._load = function (req, ...rest) {
    if (req === './db') return { getDb: () => db };
    if (req === 'bcryptjs') return {};
    if (req === './plan-roles') return { ALL_TENANT_ROLES: [], PLATFORM_ROLES: [] };
    return orig.call(this, req, ...rest);
};
raw.exec(`
  PRAGMA foreign_keys = OFF;
  CREATE TABLE enterprises (id INTEGER PRIMARY KEY);
  CREATE TABLE employees (id INTEGER PRIMARY KEY);
  CREATE TABLE maintenanceSchedules (id INTEGER PRIMARY KEY);
  CREATE TABLE sites (id INTEGER PRIMARY KEY, name TEXT, enterpriseId INTEGER);
  CREATE TABLE drills (id TEXT PRIMARY KEY, enterpriseId INTEGER, status TEXT);
  CREATE TABLE dailyDataRecords (id INTEGER PRIMARY KEY, date TEXT, machineId TEXT, shift TEXT, data TEXT, workflowStatus TEXT);
  INSERT INTO sites VALUES (1, 'Bomboré', 4);
  INSERT INTO drills VALUES ('W-DR07', 4, 'EN FORAGE'), ('W-DR10', 4, 'EN MAINTENANCE'), ('X-01', 5, 'EN MAINTENANCE');
  INSERT INTO dailyDataRecords (date, machineId, shift, data, workflowStatus) VALUES
   ('2026-12-12','W-DR07','day','{"metersDrilled":312.5,"holesCount":21,"stoppages":[{"reason":"brakes-bdn","hours":2,"timeStart":"08:00","timeEnd":"10:00","detail":"Plaquettes usées"},{"reason":"standby-for-mark-up-stb","hours":1.5}]}','approved'),
   ('2026-12-12','W-DR07','night','{"metersDrilled":100,"holesCount":5}','draft'),
   ('2026-12-12','W-DR10','day','{"metersDrilled":50,"entryStage":"draft"}','draft'),
   ('2026-12-12','X-01','day','{"metersDrilled":999}','approved');
`);
const init = fs.readFileSync(path.join(__dirname, '..', 'init-db.js'), 'utf8');
for (const t of ['shift_programs', 'shift_program_tasks']) {
    const m = init.match(new RegExp('CREATE TABLE IF NOT EXISTS ' + t + ' \\(([\\s\\S]*?)\\n        \\)'));
    raw.exec('CREATE TABLE ' + t + ' (' + m[1] + ')');
}
raw.exec(`INSERT INTO shift_programs (id, enterpriseId, siteId, date, shift, status, supervisorName) VALUES (1, 4, 1, '2026-12-12', 'day', 'published', 'SAWADOGO');
  INSERT INTO shift_program_tasks (programId, drillId, operatorName, plannedMeters, status, taskType, location, patternId, plannedHoles, instructions, hseNotes, orderIndex) VALUES
   (1, 'W-DR07', 'KABORE', 300, 'done', 'drilling', 'Fosse Nord · gradin 285', 'P17-239-233-306', 25, 'Commencer par la rangée A', 'Bord de gradin balisé', 2),
   (1, 'W-DR10', 'OUEDRAOGO', 250, 'in_progress', 'drilling', 'Fosse Sud · gradin 270', 'P12-201', 20, '', '', 1),
   (1, 'W-DR10', 'TECH', 0, 'planned', 'maintenance', 'Atelier', '', 0, 'Révision 250 h', '', 3);
  UPDATE shift_program_tasks SET helperName = 'ZONGO' WHERE drillId = 'W-DR07';
  UPDATE shift_program_tasks SET helperName = 'ILBOUDO, KIENTEGA', issue = 'Fuite flexible de rotation' WHERE taskType = 'maintenance';`);
const routes = {};
const app = { get: (p, ...h) => { routes['GET ' + p] = h; }, post: (p, ...h) => { routes['POST ' + p] = h; } };
(function (m) { (typeof m === 'function' ? m : (m.registerMetrics || m.register))(app); })(require('../ge-metrics.js'));
function call(query, key = 'svc-test') {
    const [guard, handler] = routes['GET /api/service/poste'];
    return new Promise((resolve) => {
        const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ status: this.code, body: b }); } };
        const req = { query, headers: { 'x-service-key': key } };
        guard(req, res, () => handler(req, res));
    });
}
(async () => {
    assert.strictEqual((await call({ enterpriseId: '4', date: '2026-12-12' }, 'mauvaise')).status, 401);
    assert.strictEqual((await call({ enterpriseId: '4', date: '12/12/2026' })).status, 400);
    const r = await call({ enterpriseId: '4', date: '2026-12-12', shift: 'day' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const b = r.body;
    assert.strictEqual(b.totaux.realise_m, 312.5, 'brouillon incomplet et autre entreprise exclus, nuit exclue');
    assert.strictEqual(b.totaux.objectif_m, 550);
    assert.strictEqual(b.totaux.pannes_h, 2); assert.strictEqual(b.totaux.attentes_h, 1.5);
    assert.strictEqual(b.taches.total, 3); assert.strictEqual(b.taches.terminees, 1);
    const d7 = b.foreuses.find((x) => x.foreuse === 'W-DR07');
    assert.strictEqual(d7.operateur, 'KABORE'); assert.strictEqual(d7.trous, 21); assert.strictEqual(d7.saisie, 'approved');
    assert.ok(!b.foreuses.find((x) => x.foreuse === 'X-01'));
    assert.strictEqual(b.positions.length, 3);
    assert.deepStrictEqual(b.positions.map((x) => x.foreuse), ['W-DR10', 'W-DR07', 'W-DR10'], 'ordre du programme');
    const p7 = b.positions[1];
    assert.strictEqual(p7.emplacement, 'Fosse Nord · gradin 285'); assert.strictEqual(p7.pattern, 'P17-239-233-306');
    assert.strictEqual(p7.trous_prevus, 25); assert.strictEqual(p7.hse, 'Bord de gradin balisé'); assert.strictEqual(p7.type, 'forage');
    assert.strictEqual(b.positions[2].type, 'maintenance');
    assert.strictEqual(p7.aide, 'ZONGO');
    assert.strictEqual(b.positions[2].aide, 'ILBOUDO, KIENTEGA'); assert.strictEqual(b.positions[2].panne, 'Fuite flexible de rotation');
    assert.deepStrictEqual(b.pannes, [{ foreuse: 'W-DR07', poste: 'day', motif: 'Brakes', heures: 2, debut: '08:00', fin: '10:00', detail: 'Plaquettes usées' }]);
    assert.deepStrictEqual(b.en_maintenance, ['W-DR10'], 'autre entreprise exclue');
    const j = await call({ enterpriseId: '4', date: '2026-12-12' });
    assert.strictEqual(j.body.totaux.realise_m, 412.5, 'journée = jour + nuit');
    console.log('✅ Service poste (forage) : OK');
})().catch((e) => { console.error('❌', e); process.exit(1); });
