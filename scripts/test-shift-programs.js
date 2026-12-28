// Test du programme de poste (routes/shift-programs.js) sur une vraie base SQLite en mémoire.
// node scripts/test-shift-programs.js   (Node ≥ 22 : module intégré node:sqlite, aucune dépendance)
process.removeAllListeners('warning');
process.on('warning', () => {});
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

// --- Adaptateur : API « sqlite3 » (callbacks) au-dessus de node:sqlite ---
const raw = new DatabaseSync(':memory:');
raw.exec('PRAGMA foreign_keys = ON');
const norm = (p) => (p || []).map((v) => (v === undefined ? null : v));
const db = {
    all(sql, p, cb) { try { cb(null, raw.prepare(sql).all(...norm(p))); } catch (e) { cb(e); } },
    get(sql, p, cb) { try { cb(null, raw.prepare(sql).get(...norm(p))); } catch (e) { cb(e); } },
    run(sql, p, cb) {
        try { const r = raw.prepare(sql).run(...norm(p)); cb && cb.call({ lastID: Number(r.lastInsertRowid), changes: Number(r.changes) }, null); }
        catch (e) { cb && cb.call({}, e); }
    }
};

// --- Schéma : tables minimales + tables du programme copiées depuis init-db.js ---
raw.exec(`
  CREATE TABLE enterprises (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE sites (id INTEGER PRIMARY KEY, name TEXT, code TEXT, enterpriseId INTEGER);
  CREATE TABLE employees (id INTEGER PRIMARY KEY, name TEXT, enterpriseId INTEGER);
  CREATE TABLE drills (id TEXT PRIMARY KEY, enterpriseId INTEGER);
  CREATE TABLE maintenanceSchedules (id INTEGER PRIMARY KEY);
  CREATE TABLE maintenanceHistory (id INTEGER PRIMARY KEY AUTOINCREMENT, enterpriseId INTEGER, scheduleId INTEGER, machineId TEXT,
    date TEXT, type TEXT, description TEXT, cost REAL, duration REAL, technician TEXT, notes TEXT);
  INSERT INTO enterprises VALUES (4, 'WAUD'), (5, 'AUTRE');
  INSERT INTO sites VALUES (1, 'Bomboré', 'BOM', 4), (9, 'Site autre', 'X', 5);
  INSERT INTO employees VALUES (11, 'KABORE', 4);
  INSERT INTO drills VALUES ('W-DR07', 4), ('W-DR10', 4), ('X-DR01', 5);
`);
const init = fs.readFileSync(path.join(__dirname, '..', 'init-db.js'), 'utf8');
// Vrai schéma (init-db.js) : une colonne inventée ici masquerait une erreur 500 en production.
for (const t of ['shift_programs', 'shift_program_tasks', 'dailyDataRecords']) {
    const m = init.match(new RegExp('CREATE TABLE IF NOT EXISTS ' + t + ' \\(([\\s\\S]*?)\\n        \\)'));
    raw.exec('CREATE TABLE ' + t + ' (' + m[1] + ')');
}
raw.exec('CREATE UNIQUE INDEX idx_sp ON shift_programs (enterpriseId, COALESCE(siteId, 0), date, shift)');

// --- Faux Express ---
const routes = [];
const app = {};
['get', 'post', 'put', 'delete'].forEach((m) => { app[m] = (p, h) => routes.push({ m: m.toUpperCase(), p, h }); });
require('../routes/shift-programs')(app, { db, getEnterpriseId: (req) => req.eid });
function call(method, url, { role = 'superviseur', eid = 4, body = {} } = {}) {
    const [pathname, qs] = url.split('?');
    for (const r of routes) {
        if (r.m !== method) continue;
        const keys = [];
        const re = new RegExp('^' + r.p.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
        const mm = pathname.match(re);
        if (!mm) continue;
        const params = {}; keys.forEach((k, i) => { params[k] = mm[i + 1]; });
        const query = Object.fromEntries(new URLSearchParams(qs || ''));
        return new Promise((resolve) => {
            const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ status: this.code, body: b }); } };
            r.h({ params, query, body, eid, auth: { role, username: role + '.test' } }, res);
        });
    }
    throw new Error('route absente ' + method + ' ' + url);
}

(async () => {
    // Droits : un visiteur ne crée pas, un foreur non plus
    assert.strictEqual((await call('POST', '/api/shift-programs', { role: 'visiteur', body: { date: '2026-12-12', shift: 'day' } })).status, 403);
    assert.strictEqual((await call('POST', '/api/shift-programs', { role: 'foreur', body: { date: '2026-12-12', shift: 'day' } })).status, 403);
    // Date et site contrôlés
    assert.strictEqual((await call('POST', '/api/shift-programs', { body: { date: '2026-13-45', shift: 'day' } })).status, 400);
    assert.strictEqual((await call('POST', '/api/shift-programs', { body: { date: '2026-12-12', shift: 'day', siteId: 9 } })).status, 400, 'site d\'une autre entreprise refusé');
    // Création par le superviseur
    const c = await call('POST', '/api/shift-programs', { body: { date: '2026-12-12', shift: 'day', siteId: 1, tasks: [
        { drillId: 'W-DR07', operatorEmployeeId: 11, operatorName: 'KABORE', helperEmployeeId: 11, helperName: 'ZONGO', operatorCompany: ' WAUD Drilling ', helperCompany: 'FAEST', plannedMeters: 300, plannedHoles: 20, issue: 'ignoré (forage)' },
        { drillId: 'W-DR10', operatorName: 'OUEDRAOGO', helperCompany: 'Sans aide', plannedMeters: 250 },
        { drillId: 'W-DR10', taskType: 'maintenance', maintenanceType: 'graissage', estimatedHours: 2, operatorName: 'ILBOUDO', helperName: 'KIENTEGA, SOME', issue: 'Fuite flexible' }
    ] } });
    assert.strictEqual(c.status, 201); const pid = c.body.id;
    assert.strictEqual((await call('POST', '/api/shift-programs', { body: { date: '2026-12-12', shift: 'day', siteId: 1 } })).status, 409, 'doublon refusé');
    let g = await call('GET', '/api/shift-programs/' + pid);
    const [tDrill, tDrill2, tMaint] = g.body.tasks;
    assert.strictEqual(tDrill.helperName, 'ZONGO'); assert.strictEqual(tDrill.helperEmployeeId, 11); assert.strictEqual(tDrill.issue, '');
    assert.strictEqual(tDrill.operatorCompany, 'WAUD Drilling'); assert.strictEqual(tDrill.helperCompany, 'FAEST');
    assert.strictEqual(tDrill2.helperCompany, '', 'pas d\'entreprise sans aide');
    assert.strictEqual(tMaint.helperName, 'KIENTEGA, SOME'); assert.strictEqual(tMaint.issue, 'Fuite flexible');
    // Un foreur ne change pas le statut d'un brouillon (non publié)
    assert.strictEqual((await call('PUT', `/api/shift-programs/${pid}/tasks/${tDrill.id}`, { role: 'foreur', body: { status: 'in_progress' } })).status, 409);
    assert.strictEqual((await call('POST', `/api/shift-programs/${pid}/close`)).status, 409, 'clôture d\'un brouillon refusée');
    assert.strictEqual((await call('POST', `/api/shift-programs/${pid}/publish`, { role: 'foreur' })).status, 403);
    assert.strictEqual((await call('POST', `/api/shift-programs/${pid}/publish`)).status, 200);
    // Le foreur démarre sa tâche, mais ne peut pas la modifier
    assert.strictEqual((await call('PUT', `/api/shift-programs/${pid}/tasks/${tDrill.id}`, { role: 'foreur', body: { status: 'in_progress' } })).status, 200);
    assert.strictEqual((await call('PUT', `/api/shift-programs/${pid}/tasks/${tDrill.id}`, { role: 'foreur', body: { drillId: 'W-DR07', plannedMeters: 1 } })).status, 403);
    assert.strictEqual((await call('PUT', `/api/shift-programs/${pid}/tasks/${tDrill.id}`, { role: 'visiteur', body: { status: 'done' } })).status, 403);
    g = await call('GET', '/api/shift-programs/' + pid);
    assert.ok(g.body.tasks[0].startedAt, 'heure de démarrage enregistrée (datetime(\'now\'))');
    // Réalisé : la saisie journalière fait foi (poste de jour seulement ; la nuit n'est pas comptée)
    raw.exec(`INSERT INTO dailyDataRecords (date, machineId, shift, data) VALUES
      ('2026-12-12', 'W-DR07', 'day', '{"metersDrilled":312.5,"holesCount":21}'),
      ('2026-12-12', 'W-DR07', 'night', '{"metersDrilled":100,"holesCount":5}'),
      ('2026-12-12', 'X-DR01', 'day', '{"metersDrilled":999}')`);
    await call('PUT', `/api/shift-programs/${pid}/tasks/${tDrill.id}`, { role: 'foreur', body: { status: 'done', actualMeters: 280 } });
    g = await call('GET', '/api/shift-programs/' + pid);
    const d0 = g.body.tasks.find((t) => t.id === tDrill.id);
    assert.strictEqual(d0.dailyMeters, 312.5); assert.strictEqual(d0.dailyHoles, 21);
    assert.strictEqual(g.body.tasks.find((t) => t.id === tDrill2.id).dailyMeters, null, 'pas de saisie : rien d\'inventé');
    assert.strictEqual(g.body.summary.actualMeters, 312.5, 'résumé : saisie journalière prioritaire sur le déclaré (280)');
    // Avancement : une tâche sautée ne compte pas pour moitié
    await call('PUT', `/api/shift-programs/${pid}/tasks/${tDrill2.id}`, { body: { status: 'skipped' } });
    g = await call('GET', '/api/shift-programs/' + pid);
    assert.strictEqual(g.body.summary.completionPct, 33, '1 terminée sur 3');
    // Maintenance terminée deux fois → une seule ligne d'historique
    await call('PUT', `/api/shift-programs/${pid}/tasks/${tMaint.id}`, { body: { status: 'done', completionNote: 'OK' } });
    await call('PUT', `/api/shift-programs/${pid}/tasks/${tMaint.id}`, { body: { status: 'done', completionNote: 'OK bis' } });
    assert.strictEqual(raw.prepare('SELECT COUNT(*) AS n FROM maintenanceHistory').get().n, 1);
    // Publié : ne peut pas être supprimé ; clôture puis verrou complet
    assert.strictEqual((await call('DELETE', `/api/shift-programs/${pid}`)).status, 409);
    assert.strictEqual((await call('POST', `/api/shift-programs/${pid}/close`)).status, 200);
    assert.strictEqual((await call('POST', `/api/shift-programs/${pid}/tasks`, { body: { drillId: 'W-DR07' } })).status, 409);
    assert.strictEqual((await call('PUT', `/api/shift-programs/${pid}/tasks/${tDrill.id}`, { body: { status: 'planned' } })).status, 409);
    assert.strictEqual((await call('DELETE', `/api/shift-programs/${pid}/tasks/${tDrill.id}`)).status, 409);
    assert.strictEqual((await call('PUT', `/api/shift-programs/${pid}`, { body: { notes: 'x' } })).status, 409);
    assert.strictEqual((await call('DELETE', `/api/shift-programs/${pid}`)).status, 409);
    // Autre entreprise : rien de visible
    assert.strictEqual((await call('GET', '/api/shift-programs/' + pid, { eid: 5 })).status, 404);
    assert.strictEqual((await call('GET', '/api/shift-programs?date=2026-12-12', { eid: 5 })).body.length, 0);
    const list = await call('GET', '/api/shift-programs?date=2026-12-12');
    assert.strictEqual(list.status, 200); assert.strictEqual(list.body[0].siteName, 'Bomboré');
    // Copie vers demain (brouillon, statuts remis à « à faire »), puis suppression du brouillon
    const cp = await call('POST', '/api/shift-programs/copy-from', { body: { sourceId: pid, targetDate: '2026-12-13', targetShift: 'day', targetSiteId: 1 } });
    assert.strictEqual(cp.status, 201); assert.strictEqual(cp.body.taskCount, 3);
    g = await call('GET', '/api/shift-programs/' + cp.body.id);
    assert.ok(g.body.tasks.every((t) => t.status === 'planned'));
    // L'employé lié à une tâche peut être supprimé : le lien est détaché, le nom reste
    raw.prepare('UPDATE shift_program_tasks SET operatorEmployeeId = NULL WHERE operatorEmployeeId = ?').run(11);
    raw.prepare('DELETE FROM employees WHERE id = 11').run();
    assert.ok(raw.prepare("SELECT COUNT(*) AS n FROM shift_program_tasks WHERE operatorName = 'KABORE'").get().n >= 1);
    assert.strictEqual((await call('DELETE', `/api/shift-programs/${cp.body.id}`)).status, 200);
    assert.strictEqual(raw.prepare('SELECT COUNT(*) AS n FROM shift_program_tasks WHERE programId = ?').get(cp.body.id).n, 0, 'tâches supprimées en cascade');
    console.log('✅ Programme de poste : OK');
})().catch((e) => { console.error('❌', e); process.exit(1); });
