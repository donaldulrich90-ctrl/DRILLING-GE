/**
 * Prestart (fiches pré-démarrage des engins) : volet Santé & sécurité et Maintenance.
 *
 * GET /api/hse/prestart[?jours=7] → résumé du Prestart de l'entreprise : fiches du jour,
 *   défauts à traiter, fiches récentes (chacune avec son lien d'impression au format papier),
 *   fiches papier vierges (mode manuel) et lien d'ouverture du Prestart par le portail.
 *
 * Maintenance : les défauts signalés par les opérateurs arrivent comme anomalies à confirmer.
 *   GET  /api/maintenance/prestart                 → défauts à traiter, avec l'intervention liée
 *   POST /api/maintenance/prestart/:ficheId/pec     → prise en charge ; sur une foreuse choisie,
 *        crée une intervention corrective dans la planification de maintenance
 *   POST /api/maintenance/prestart/:ficheId/repare  → réparation : historique de la foreuse,
 *        intervention retirée du planning, défaut clôturé dans le Prestart
 *   Compléter l'intervention depuis la planification clôture aussi le défaut (apresCompletion).
 *   Le centre d'alertes reçoit les engins inaptes et les défauts non pris en charge (alertesPrestart).
 *
 * Le Prestart est une application de GOOD ENGINEERS vendue par abonnement : le portail y relie
 * l'entreprise par son identifiant GEDRILLING. Le serveur l'interroge avec la clé de service
 * (SERVICE_API_KEY, jamais exposée au navigateur). Sans abonnement : { active: false } et les
 * fiches papier vierges restent proposées (mode manuel).
 */
const PRESTART_BASE_URL = (process.env.PRESTART_BASE_URL || 'https://prestart.faeststore.com').replace(/\/+$/, '');
const SERVICE_API_KEY = process.env.SERVICE_API_KEY || '';
const PORTAIL_BASE_URL = (process.env.PORTAIL_BASE_URL || '').replace(/\/+$/, '');
const TYPES = ['lv', 'engin', 'foreuse'];
const FICHE_ID = /^[A-Za-z0-9-]{8,64}$/;
const DATE_ISO = /^\d{4}-\d{2}-\d{2}$/;

function appelPrestart(chemin, { corps, delai = 8000 } = {}) {
    return fetch(`${PRESTART_BASE_URL}${chemin}`, {
        method: corps ? 'POST' : 'GET',
        headers: { 'X-Service-Key': SERVICE_API_KEY, ...(corps ? { 'Content-Type': 'application/json' } : {}) },
        body: corps ? JSON.stringify(corps) : undefined,
        signal: AbortSignal.timeout(delai),
    }).then(async (r) => ({ status: r.status, ok: r.ok, json: await r.json().catch(() => ({})) }));
}

const texte = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const jourFr = (iso) => (DATE_ISO.test(String(iso || '').slice(0, 10)) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : String(iso || ''));
const aujourdhui = () => new Date().toISOString().slice(0, 10);
const critiques = (f) => (f.points_nc || []).filter((p) => p.critique);
const pointsTexte = (f) => (f.points_nc || []).map((p) => p.titre + (p.defaut ? ` : ${p.defaut}` : '')).join(' ; ');
const descriptionDefaut = (f) => `Prestart ${f.equipement} — ${pointsTexte(f) || 'défaut signalé'}`.slice(0, 300);
const origineDefaut = (f) => `Défaut signalé par le Prestart (fiche du ${jourFr(f.date)}${f.shift ? `, poste ${f.shift}` : ''}, ${f.operateur})`;

// Défauts à traiter de l'entreprise, gardés une minute pour le centre d'alertes.
const memo = new Map();
async function defautsOuverts(eid, { frais = false } = {}) {
    if (!SERVICE_API_KEY) return { active: false };
    const m = memo.get(String(eid));
    if (!frais && m && Date.now() - m.t < 60000) return m.v;
    let v;
    try {
        const r = await appelPrestart(`/api/service/defauts?forage=${encodeURIComponent(String(eid))}`, { delai: frais ? 8000 : 3000 });
        v = r.status === 404 ? { active: false }
            : r.ok ? { ...r.json, active: true }
                : { active: false, error: r.json.erreur || `Prestart : erreur ${r.status}` };
    } catch (e) {
        console.error('[prestart]', e.message);
        v = { active: false, error: 'Prestart injoignable' };
    }
    memo.set(String(eid), { t: Date.now(), v });
    return v;
}
const oublier = (eid) => memo.delete(String(eid));

// sqlite3 en promesses
const run = (db, sql, p = []) => new Promise((ok, ko) => db.run(sql, p, function (e) { return e ? ko(e) : ok(this); }));
const get = (db, sql, p = []) => new Promise((ok, ko) => db.get(sql, p, (e, r) => (e ? ko(e) : ok(r))));
const all = (db, sql, p = []) => new Promise((ok, ko) => db.all(sql, p, (e, r) => (e ? ko(e) : ok(r))));

class Refus extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

async function foreuse(db, eid, machineId) {
    const id = texte(machineId, 64);
    if (!id) return null;
    // correspondance exacte de l'identifiant de la foreuse, jamais approximative
    const d = await get(db, 'SELECT id FROM drills WHERE id = ? AND enterpriseId = ?', [id, eid]);
    if (!d) throw new Refus(400, `Foreuse ${id} inconnue dans votre entreprise`);
    return d.id;
}

async function ficheOuverte(eid, ficheId) {
    const d = await defautsOuverts(eid, { frais: true });
    if (!d.active) throw new Refus(503, d.error || 'Le Prestart n’est pas activé pour votre entreprise');
    const f = (d.ouverts || []).find((o) => o.id === ficheId);
    if (!f) throw new Refus(404, 'Défaut introuvable ou déjà réparé');
    return f;
}

async function suiviPrestart(eid, ficheId, action, par, note) {
    const r = await appelPrestart(`/api/service/fiches/${encodeURIComponent(ficheId)}/${action}`, {
        corps: { forage: String(eid), par, note },
    });
    oublier(eid);
    if (!r.ok) throw new Refus(r.status === 404 ? 404 : 502, r.json.erreur || `Prestart : erreur ${r.status}`);
}

// Intervention liée retirée du planning (une réparation ne se répète pas) ; l'historique la garde.
async function retirerIntervention(db, eid, scheduleId) {
    if (!scheduleId) return;
    await run(db, 'UPDATE maintenanceHistory SET scheduleId = NULL WHERE scheduleId = ? AND enterpriseId = ?', [scheduleId, eid]);
    await run(db, 'DELETE FROM maintenanceSchedules WHERE id = ? AND enterpriseId = ?', [scheduleId, eid]);
}

/** Alertes du tableau de bord : engins inaptes (critiques tant que personne ne les prend en charge)
 *  et défauts non critiques en attente. Rien si le Prestart ne répond pas. */
async function alertesPrestart(eid) {
    const d = await defautsOuverts(eid);
    if (!d.active || !Array.isArray(d.ouverts)) return [];
    const items = [];
    const enAttente = [];
    for (const f of d.ouverts) {
        if (f.statut === 'INAPTE' || critiques(f).length) {
            const points = critiques(f).map((p) => p.titre).join(', ') || pointsTexte(f) || 'défaut critique';
            items.push({
                type: 'prestart_inapte', severity: f.pec_le ? 'warning' : 'critical', entityLabel: f.equipement,
                message: `${f.equipement} inapte au démarrage (Prestart du ${jourFr(f.date)}${f.shift ? `, poste ${f.shift}` : ''}) : ${points}`
                    + (f.pec_le ? ` — pris en charge par ${f.pec_par}` : ' — à prendre en charge par la maintenance'),
                details: { ficheId: f.id, equipement: f.equipement, site: f.site_nom || '' },
            });
        } else if (!f.pec_le) {
            enAttente.push(f.equipement);
        }
    }
    if (enAttente.length) {
        const engins = [...new Set(enAttente)];
        items.push({
            type: 'prestart_defauts', severity: 'warning', entityLabel: 'Prestart',
            message: `${enAttente.length} défaut(s) signalé(s) par le Prestart à prendre en charge : ${engins.slice(0, 6).join(', ')}${engins.length > 6 ? '…' : ''}`,
            details: { engins },
        });
    }
    return items;
}

/** Appelé après « Compléter » une intervention de la planification : si elle vient d'un défaut du
 *  Prestart, elle sort du planning (l'historique la garde) et le défaut est clôturé dans le Prestart. */
async function apresCompletion(db, schedule, historyId, { technician, notes } = {}) {
    const eid = schedule.enterpriseId;
    const lien = await get(db, 'SELECT * FROM prestart_maintenance WHERE enterpriseId = ? AND scheduleId = ? AND repareLe IS NULL', [eid, schedule.id]);
    if (!lien) return null;
    await retirerIntervention(db, eid, schedule.id);
    await run(db, 'UPDATE prestart_maintenance SET repareLe = ?, historyId = ?, scheduleId = NULL WHERE id = ?', [new Date().toISOString(), historyId, lien.id]);
    try {
        await suiviPrestart(eid, lien.ficheId, 'traiter', texte(technician, 80) || lien.prisPar || 'Maintenance', texte(notes, 500) || 'Intervention complétée');
        return { defautCloture: true };
    } catch (e) {
        console.error('[prestart] clôture du défaut', lien.ficheId, e.message);
        return { defautCloture: false, error: e.message };
    }
}

function registerPrestartRoutes(app, { db, getEnterpriseId }) {
    db.serialize(() => {
        db.run(`CREATE TABLE IF NOT EXISTS prestart_maintenance (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            enterpriseId INTEGER NOT NULL,
            ficheId TEXT NOT NULL,
            machineId TEXT,
            scheduleId INTEGER,
            historyId INTEGER,
            prisPar TEXT DEFAULT '',
            prisLe TEXT,
            repareLe TEXT,
            createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (enterpriseId, ficheId)
        )`);
    });

    app.get('/api/hse/prestart', async (req, res) => {
        const eid = getEnterpriseId(req);
        if (!eid) return res.status(400).json({ error: 'Contexte entreprise requis' });
        const vierges = Object.fromEntries(TYPES.map((t) => [t, `${PRESTART_BASE_URL}/imprimer?vierge=${t}`]));
        const base = { portail: PORTAIL_BASE_URL ? `${PORTAIL_BASE_URL}/go/prestart/` : null, vierges };
        if (!SERVICE_API_KEY) return res.json({ ...base, active: false });
        const jours = Math.min(Math.max(parseInt(req.query.jours, 10) || 7, 1), 31);
        try {
            const r = await fetch(`${PRESTART_BASE_URL}/api/service/hse?forage=${encodeURIComponent(String(eid))}&jours=${jours}`, {
                headers: { 'X-Service-Key': SERVICE_API_KEY },
                signal: AbortSignal.timeout(8000),
            });
            const j = await r.json().catch(() => ({}));
            if (r.status === 404) return res.json({ ...base, active: false, vierges: j.vierges || vierges });
            if (!r.ok) return res.json({ ...base, active: false, error: j.erreur || `Prestart : erreur ${r.status}` });
            return res.json({ ...base, ...j, active: true });
        } catch (e) {
            console.error('[prestart]', e.message);
            return res.json({ ...base, active: false, error: 'Prestart injoignable' });
        }
    });

    const erreur = (res, e) => {
        if (e instanceof Refus) return res.status(e.status).json({ error: e.message });
        console.error('[prestart maintenance]', e.message);
        return res.status(500).json({ error: e.message });
    };

    app.get('/api/maintenance/prestart', async (req, res) => {
        const eid = getEnterpriseId(req);
        if (!eid) return res.status(400).json({ error: 'Contexte entreprise requis' });
        try {
            const d = await defautsOuverts(eid, { frais: true });
            if (!d.active) return res.json({ active: false, error: d.error || null });
            // l'intervention liée, si elle est toujours au planning
            const liens = await all(db, `SELECT pm.ficheId, pm.machineId, ms.id AS scheduleId, ms.nextMaintenanceDate AS prevue, pm.prisPar, pm.prisLe
                FROM prestart_maintenance pm
                LEFT JOIN maintenanceSchedules ms ON ms.id = pm.scheduleId AND ms.enterpriseId = pm.enterpriseId
                WHERE pm.enterpriseId = ? AND pm.repareLe IS NULL`, [eid]);
            const parFiche = Object.fromEntries(liens.map((l) => [l.ficheId, l]));
            return res.json({
                active: true,
                abonnement: d.abonnement || null,
                portail: PORTAIL_BASE_URL ? `${PORTAIL_BASE_URL}/go/prestart/` : null,
                ouverts: (d.ouverts || []).map((f) => ({ ...f, intervention: parFiche[f.id] || null })),
            });
        } catch (e) { return erreur(res, e); }
    });

    app.post('/api/maintenance/prestart/:ficheId/pec', async (req, res) => {
        const eid = getEnterpriseId(req);
        if (!eid) return res.status(400).json({ error: 'Contexte entreprise requis' });
        const ficheId = String(req.params.ficheId || '');
        const b = req.body || {};
        try {
            if (!FICHE_ID.test(ficheId)) throw new Refus(400, 'Fiche invalide');
            const par = texte(b.par, 80) || texte(req.auth && req.auth.username, 80);
            if (!par) throw new Refus(400, 'Indiquez qui prend le défaut en charge');
            const date = texte(b.date, 10) || aujourdhui();
            if (!DATE_ISO.test(date)) throw new Refus(400, 'Date prévue invalide');
            const note = texte(b.note, 400);
            const machineId = await foreuse(db, eid, b.machineId);
            const f = await ficheOuverte(eid, ficheId);
            const deja = await get(db, `SELECT ms.id FROM prestart_maintenance pm
                JOIN maintenanceSchedules ms ON ms.id = pm.scheduleId AND ms.enterpriseId = pm.enterpriseId
                WHERE pm.enterpriseId = ? AND pm.ficheId = ? AND pm.repareLe IS NULL`, [eid, ficheId]);
            if (deja) throw new Refus(409, 'Une intervention est déjà planifiée pour ce défaut');
            await suiviPrestart(eid, ficheId, 'pec', par,
                [machineId ? `Intervention planifiée sur ${machineId} le ${jourFr(date)}` : '', note].filter(Boolean).join(' — '));
            let scheduleId = null;
            if (machineId) {
                const crit = f.statut === 'INAPTE' || critiques(f).length > 0;
                const r = await run(db, `INSERT INTO maintenanceSchedules
                    (enterpriseId, machineId, type, description, priority, intervalType, intervalValue,
                     lastMaintenanceDate, lastMaintenanceHours, nextMaintenanceDate, nextMaintenanceHours, status, assignedTo, notes)
                    VALUES (?, ?, 'corrective', ?, ?, 'days', 0, NULL, 0, ?, 0, 'scheduled', ?, ?)`,
                [eid, machineId, descriptionDefaut(f), crit ? 'critical' : 'high', date, par,
                    [origineDefaut(f), note].filter(Boolean).join(' — ')]);
                scheduleId = r.lastID;
            }
            await run(db, `INSERT INTO prestart_maintenance (enterpriseId, ficheId, machineId, scheduleId, prisPar, prisLe)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT (enterpriseId, ficheId) DO UPDATE SET machineId = excluded.machineId, scheduleId = excluded.scheduleId,
                    prisPar = excluded.prisPar, prisLe = excluded.prisLe, repareLe = NULL`,
            [eid, ficheId, machineId, scheduleId, par, new Date().toISOString()]);
            return res.json({ ok: true, scheduleId });
        } catch (e) { return erreur(res, e); }
    });

    app.post('/api/maintenance/prestart/:ficheId/repare', async (req, res) => {
        const eid = getEnterpriseId(req);
        if (!eid) return res.status(400).json({ error: 'Contexte entreprise requis' });
        const ficheId = String(req.params.ficheId || '');
        const b = req.body || {};
        try {
            if (!FICHE_ID.test(ficheId)) throw new Refus(400, 'Fiche invalide');
            const par = texte(b.par, 80) || texte(req.auth && req.auth.username, 80);
            if (!par) throw new Refus(400, 'Indiquez qui a réparé');
            const date = texte(b.date, 10) || aujourdhui();
            if (!DATE_ISO.test(date)) throw new Refus(400, 'Date de réparation invalide');
            const note = texte(b.note, 400);
            const cost = Math.max(Number(b.cost) || 0, 0);
            const duration = Math.max(Number(b.duration) || 0, 0);
            const lien = await get(db, 'SELECT * FROM prestart_maintenance WHERE enterpriseId = ? AND ficheId = ? AND repareLe IS NULL', [eid, ficheId]);
            const machineId = (lien && lien.machineId) || await foreuse(db, eid, b.machineId);
            const f = await ficheOuverte(eid, ficheId);
            await suiviPrestart(eid, ficheId, 'traiter', par, note || 'Réparé');
            let historyId = null;
            if (machineId) {
                const r = await run(db, `INSERT INTO maintenanceHistory
                    (enterpriseId, scheduleId, machineId, date, type, description, cost, duration, technician, notes)
                    VALUES (?, NULL, ?, ?, 'corrective', ?, ?, ?, ?, ?)`,
                [eid, machineId, date, descriptionDefaut(f), cost, duration, par, [origineDefaut(f), note].filter(Boolean).join(' — ')]);
                historyId = r.lastID;
            }
            if (lien) await retirerIntervention(db, eid, lien.scheduleId);
            await run(db, `INSERT INTO prestart_maintenance (enterpriseId, ficheId, machineId, scheduleId, historyId, prisPar, prisLe, repareLe)
                VALUES (?, ?, ?, NULL, ?, ?, ?, ?)
                ON CONFLICT (enterpriseId, ficheId) DO UPDATE SET machineId = excluded.machineId, scheduleId = NULL,
                    historyId = excluded.historyId, repareLe = excluded.repareLe`,
            [eid, ficheId, machineId, historyId, par, new Date().toISOString(), new Date().toISOString()]);
            return res.json({ ok: true, historyId });
        } catch (e) { return erreur(res, e); }
    });
}

module.exports = registerPrestartRoutes;
module.exports.alertesPrestart = alertesPrestart;
module.exports.apresCompletion = apresCompletion;
