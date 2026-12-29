/**
 * Anciens totaux mensuels (GEDRILLING)
 *
 * Pour les mois d'avant l'utilisation de la plateforme : un total par mois et par
 * machine, repris d'un fichier. Ces totaux restent séparés des saisies de poste :
 * aucun poste n'est inventé, les compteurs et les stocks ne bougent pas.
 *
 *   metric : meters (mètres forés, par machine) · hours (heures, par engin)
 *            redrill (heures de reforage, total du mois, machine vide)
 *   priority = 1 : pour ce mois, le total du fichier remplace les saisies au rapport.
 */
module.exports = function registerProductionHistoryRoutes(app, { db, getEnterpriseId }) {
    const qAll = (sql, p) => new Promise((ok, f) => db.all(sql, p, (e, r) => e ? f(e) : ok(r || [])));
    const qOne = (sql, p) => new Promise((ok, f) => db.get(sql, p, (e, r) => e ? f(e) : ok(r || null)));
    const qRun = (sql, p) => new Promise((ok, f) => db.run(sql, p, function (e) { e ? f(e) : ok({ changes: this.changes }); }));

    db.serialize(() => {
        db.run(`CREATE TABLE IF NOT EXISTS production_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            enterpriseId INTEGER NOT NULL,
            siteId INTEGER NOT NULL DEFAULT 0,
            yearMonth TEXT NOT NULL,
            metric TEXT NOT NULL,
            machine TEXT NOT NULL DEFAULT '',
            value REAL NOT NULL,
            priority INTEGER NOT NULL DEFAULT 0,
            source TEXT DEFAULT '',
            batch TEXT NOT NULL,
            createdBy TEXT DEFAULT '',
            createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(enterpriseId, siteId, yearMonth, metric, machine)
        )`, (e) => { if (e) console.error('Table production_history:', e.message); });
    });

    const WRITE_ROLES = ['admin', 'super_admin', 'gestionnaire', 'gestionnaire_site', 'superviseur', 'ingenieur', 'platform_owner'];
    const METRICS = ['meters', 'hours', 'redrill'];
    const txt = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
    class Refus extends Error { constructor(status, message) { super(message); this.status = status; } }

    let chain = Promise.resolve();
    const locked = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
    const handle = (fn) => async (req, res) => {
        const eid = getEnterpriseId(req);
        if (!eid) return res.status(400).json({ error: 'Contexte entreprise requis' });
        const a = req.auth || {};
        if (req.method !== 'GET' && !(a.isSuperAdmin || a.isPlatformOwner || WRITE_ROLES.includes(a.role || ''))) return res.status(403).json({ error: 'Droits insuffisants' });
        try { res.json(await (req.method === 'GET' ? fn(eid, req) : locked(() => fn(eid, req)))); }
        catch (e) {
            if (!(e instanceof Refus)) console.error('[production-history]', e.message);
            res.status(e.status || 500).json({ error: e.message });
        }
    };

    app.get('/api/production-history', handle((eid) => qAll(
        'SELECT siteId, yearMonth, metric, machine, value, priority, source, createdBy, createdAt FROM production_history WHERE enterpriseId = ? ORDER BY yearMonth, metric, machine', [eid])));

    // Un nouvel envoi remplace les mois qu'il contient (même site, même type) ; les autres mois ne changent pas.
    app.post('/api/production-history/import', handle(async (eid, req) => {
        const b = req.body || {}, siteId = parseInt(b.siteId, 10) || 0;
        if (siteId) { if (!(await qOne('SELECT id FROM sites WHERE id = ? AND enterpriseId = ?', [siteId, eid]))) throw new Refus(400, 'Site inconnu pour cette entreprise'); }
        else if (await qOne('SELECT id FROM sites WHERE enterpriseId = ? LIMIT 1', [eid])) throw new Refus(400, 'Choisissez un site avant d\'enregistrer.');
        if (!Array.isArray(b.rows) || !b.rows.length) throw new Refus(400, 'Aucun total à enregistrer.');
        if (b.rows.length > 2000) throw new Refus(400, 'Trop de lignes (2 000 maximum).');
        const now = new Date().toISOString(), next = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 7);
        const seen = new Set(), months = new Map(), vals = [];
        const batch = Date.now().toString(36) + Math.random().toString(36).slice(2, 8), source = txt(b.source, 200), by = (req.auth && req.auth.username) || '';
        for (const r of b.rows) {
            const ym = txt(r && r.yearMonth, 7), metric = txt(r && r.metric, 20), machine = metric === 'redrill' ? '' : txt(r && r.machine, 80);
            if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(ym) || ym > next) throw new Refus(400, 'Mois invalide : ' + (ym || '—'));
            if (!METRICS.includes(metric)) throw new Refus(400, 'Type de total invalide.');
            if (metric !== 'redrill' && !machine) throw new Refus(400, 'Machine requise (' + ym + ').');
            if (typeof r.value !== 'number' || !Number.isFinite(r.value) || r.value < 0 || r.value > 1e7) throw new Refus(400, 'Valeur invalide : ' + (machine || 'reforage') + ', ' + ym);
            const key = [ym, metric, machine.toLowerCase()].join('|');
            if (seen.has(key)) throw new Refus(400, 'Ligne en double : ' + (machine || 'reforage') + ', ' + ym);
            seen.add(key); months.set(ym + '|' + metric, [ym, metric]);
            vals.push(eid, siteId, ym, metric, machine, r.value, metric === 'meters' && r.priority ? 1 : 0, source, batch, by, now);
        }
        // Une seule instruction : tout est enregistré, ou rien. Les anciennes lignes de ces mois partent ensuite.
        await qRun(`INSERT INTO production_history (enterpriseId, siteId, yearMonth, metric, machine, value, priority, source, batch, createdBy, createdAt)
            VALUES ${b.rows.map(() => '(?,?,?,?,?,?,?,?,?,?,?)').join(',')}
            ON CONFLICT(enterpriseId, siteId, yearMonth, metric, machine) DO UPDATE SET value = excluded.value, priority = excluded.priority,
            source = excluded.source, batch = excluded.batch, createdBy = excluded.createdBy, createdAt = excluded.createdAt`, vals);
        for (const [ym, metric] of months.values()) await qRun('DELETE FROM production_history WHERE enterpriseId = ? AND siteId = ? AND yearMonth = ? AND metric = ? AND batch <> ?', [eid, siteId, ym, metric, batch]);
        return { ok: true, saved: b.rows.length };
    }));

    app.delete('/api/production-history', handle(async (eid, req) => {
        const year = txt(req.query.year, 4), siteId = parseInt(req.query.siteId, 10) || 0;
        if (!/^20\d{2}$/.test(year)) throw new Refus(400, 'Année invalide.');
        return { ok: true, deleted: (await qRun("DELETE FROM production_history WHERE enterpriseId = ? AND siteId = ? AND yearMonth LIKE ? || '-%'", [eid, siteId, year])).changes };
    }));
};
