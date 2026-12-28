/**
 * Carrière à ciel ouvert (GEDRILLING)
 *
 * Une ligne par saisie (front, tir, concassage, stock, pesée, mouvement) : deux
 * personnes peuvent saisir en même temps sans s'effacer. L'identifiant (uid) est
 * créé par l'appareil : renvoyer la même saisie ne crée jamais de doublon.
 *
 * Le stock n'est jamais écrit directement :
 *   disponible = stock initial + concassage + retours − ventes ± ajustements
 *
 * Reprise de l'ancien format (module_state « quarry », un seul bloc) : importée
 * au premier accès, l'original reste intact. Les concassages et pesées repris ne
 * modifient pas le stock : l'ancien chiffre était déjà ajusté à la main.
 */
module.exports = function registerQuarryRoutes(app, { db, getEnterpriseId }) {
    const qAll = (sql, p) => new Promise((ok, f) => db.all(sql, p, (e, r) => e ? f(e) : ok(r || [])));
    const qOne = (sql, p) => new Promise((ok, f) => db.get(sql, p, (e, r) => e ? f(e) : ok(r || null)));
    const qRun = (sql, p) => new Promise((ok, f) => db.run(sql, p, function (e) { e ? f(e) : ok({ changes: this.changes }); }));

    db.serialize(() => {
        db.run(`CREATE TABLE IF NOT EXISTS quarry_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            enterpriseId INTEGER NOT NULL,
            siteId INTEGER DEFAULT NULL,
            uid TEXT NOT NULL,
            kind TEXT NOT NULL,
            data TEXT NOT NULL DEFAULT '{}',
            createdBy TEXT DEFAULT '',
            createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
            updatedBy TEXT DEFAULT '',
            updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
            deletedAt TEXT DEFAULT NULL,
            deletedBy TEXT DEFAULT '',
            UNIQUE(enterpriseId, uid)
        )`, (e) => { if (e) console.error('Table quarry_records:', e.message); });
    });

    const KINDS = { front: 'fronts', tir: 'tirs', concassage: 'concassages', stock: 'stocks', pesee: 'pesees', mouvement: 'mouvements' };
    const MANAGE_ROLES = ['admin', 'super_admin', 'gestionnaire', 'gestionnaire_site', 'superviseur', 'ingenieur', 'platform_owner'];
    const UID_RE = /^[A-Za-z0-9:._-]{1,80}$/;

    class Refus extends Error { constructor(status, message, extra) { super(message); this.status = status; this.extra = extra || {}; } }
    const who = (req) => (req.auth && (req.auth.username || req.auth.name)) || '';
    const isManager = (req) => { const a = req.auth || {}; return !!(a.isSuperAdmin || a.isPlatformOwner || MANAGE_ROLES.includes(a.role || '')); };
    const txt = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
    const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) && n > 0 ? n : 0; };
    const round = (n) => Math.round(n * 1000) / 1000;
    const parse = (s) => { try { return JSON.parse(s) || {}; } catch (e) { return {}; } };

    // Écritures une par une : le contrôle du stock et l'enregistrement ne se croisent pas.
    let chain = Promise.resolve();
    const locked = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

    function handle(fn) {
        return async (req, res) => {
            const eid = getEnterpriseId(req);
            if (!eid) return res.status(400).json({ error: 'Contexte entreprise requis' });
            if (req.method !== 'GET' && (req.auth || {}).role === 'visiteur') return res.status(403).json({ error: 'Droits insuffisants' });
            try { res.json(await (req.method === 'GET' ? fn(eid, req) : locked(() => fn(eid, req)))); }
            catch (e) {
                if (e instanceof Refus) return res.status(e.status).json({ error: e.message, ...e.extra });
                console.error('[quarry]', e.message);
                res.status(500).json({ error: e.message });
            }
        };
    }

    // ── Contrôle et nettoyage d'une saisie ──
    function clean(kind, d) {
        const needDate = () => { const s = txt(d.date, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Refus(400, 'Date requise.'); return s; };
        if (kind === 'front') {
            const name = txt(d.name, 160); if (!name) throw new Refus(400, 'Nom du front requis.');
            return { name, niveau: txt(d.niveau, 40), longueurM: num(d.longueurM), hauteurM: num(d.hauteurM), angle: num(d.angle), status: d.status === 'TERMINÉ' ? 'TERMINÉ' : 'EN COURS' };
        }
        if (kind === 'tir') {
            const date = needDate();
            if (!txt(d.frontId, 80)) throw new Refus(400, 'Choisissez un front.');
            if (num(d.chargeKg) <= 0) throw new Refus(400, 'Charge totale requise.');
            return { frontId: txt(d.frontId, 80), date, nbTrous: Math.round(num(d.nbTrous)), espacementM: num(d.espacementM), chargeKg: num(d.chargeKg), explosifType: txt(d.explosifType, 60), volumeBCM: num(d.volumeBCM), notes: txt(d.notes, 1000) };
        }
        if (kind === 'concassage') {
            const date = needDate();
            if (num(d.tonneBrut) <= 0) throw new Refus(400, 'Tonnage brut traité requis.');
            if (num(d.tonneProduite) > 0 && !txt(d.grade, 40) && !txt(d.stockId, 80)) throw new Refus(400, 'Choisissez le grade produit : il alimente le stock.');
            return { date, engin: txt(d.engin, 160), tonneBrut: num(d.tonneBrut), tonneProduite: num(d.tonneProduite), grade: txt(d.grade, 40), stockId: txt(d.stockId, 80), notes: txt(d.notes, 1000) };
        }
        if (kind === 'stock') {
            const grade = txt(d.grade, 40); if (!grade) throw new Refus(400, 'Grade requis.');
            return { grade, designation: txt(d.designation, 160), qteInitiale: num(d.qteInitiale), notes: txt(d.notes, 1000) };
        }
        if (kind === 'pesee') {
            const date = needDate(), brut = num(d.poidsBrut), tare = num(d.tare);
            if (brut <= 0) throw new Refus(400, 'Poids brut requis (> 0).');
            if (parseFloat(d.tare) < 0 || tare >= brut) throw new Refus(400, 'La tare doit être ≥ 0 et inférieure au poids brut.');
            const grade = txt(d.grade, 40); if (!grade && !txt(d.stockId, 80)) throw new Refus(400, 'Choisissez le grade : la pesée modifie le stock.');
            return { date, heure: txt(d.heure, 5), type: d.type === 'entree' ? 'entree' : 'sortie', grade, stockId: txt(d.stockId, 80), client: txt(d.client, 160), numBL: txt(d.numBL, 60), poidsBrut: brut, tare, prixUnitaire: num(d.prixUnitaire), notes: txt(d.notes, 1000) };
        }
        const delta = parseFloat(d.delta);
        if (!Number.isFinite(delta) || delta === 0) throw new Refus(400, 'Quantité > 0 requise.');
        return { date: needDate(), stockId: txt(d.stockId, 80), delta, notes: txt(d.notes, 1000) };
    }

    // Effet d'une saisie sur son stock (tonnes).
    function effect(kind, d) {
        if (!d.stockId) return 0;
        if (kind === 'concassage') return Number(d.tonneProduite) || 0;
        if (kind === 'pesee') return ((Number(d.poidsBrut) || 0) - (Number(d.tare) || 0)) * (d.type === 'entree' ? 1 : -1);
        return kind === 'mouvement' ? Number(d.delta) || 0 : 0;
    }

    async function load(eid) {
        const rows = await qAll('SELECT uid, kind, siteId, data, createdBy, createdAt FROM quarry_records WHERE enterpriseId = ? AND deletedAt IS NULL ORDER BY id', [eid]);
        return rows.map((r) => ({ ...r, data: parse(r.data) }));
    }
    function available(rows, stockUid) {
        const s = rows.find((r) => r.kind === 'stock' && r.uid === stockUid);
        return round(rows.reduce((t, r) => t + (r.data.stockId === stockUid ? effect(r.kind, r.data) : 0), s ? Number(s.data.qteInitiale) || 0 : 0));
    }
    const insert = (eid, siteId, uid, kind, data, by) => qRun(
        'INSERT OR IGNORE INTO quarry_records (enterpriseId, siteId, uid, kind, data, createdBy, updatedBy) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [eid, siteId, uid, kind, JSON.stringify(data), by, by]);

    // ── Reprise de l'ancien bloc ──
    async function importLegacy(eid) {
        const row = await qOne("SELECT data FROM module_state WHERE enterpriseId = ? AND moduleKey = 'quarry'", [eid]);
        const old = row && row.data ? parse(row.data) : null;
        if (!old || typeof old !== 'object') return;
        const known = new Set((await qAll("SELECT uid FROM quarry_records WHERE enterpriseId = ? AND uid LIKE 'L-%'", [eid])).map((r) => r.uid));
        for (const [kind, list] of Object.entries(KINDS)) {
            // Les listes d'origine vont du plus récent au plus ancien, sauf fronts et stocks.
            const items = Array.isArray(old[list]) ? old[list].slice() : [];
            if (kind !== 'front' && kind !== 'stock') items.reverse();
            for (const it of items) {
                if (!it || !it.id) continue;
                const uid = 'L-' + String(it.id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 70);
                if (known.has(uid)) continue;
                const d = { ...it, repris: true }; delete d.id; delete d.stockId;
                if (d.frontId) d.frontId = 'L-' + String(d.frontId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 70);
                if (kind === 'stock') { d.qteInitiale = Number(d.qteDisponible) || 0; delete d.qteDisponible; }
                await insert(eid, null, uid, kind, d, 'reprise');
            }
        }
    }

    app.get('/api/quarry', handle(async (eid) => {
        await locked(() => importLegacy(eid));
        const rows = await load(eid);
        const out = { fronts: [], tirs: [], concassages: [], stocks: [], pesees: [], mouvements: [] };
        for (const r of rows) {
            const item = { ...r.data, id: r.uid, siteId: r.siteId, createdBy: r.createdBy, createdAt: r.createdAt };
            if (r.kind === 'stock') item.qteDisponible = available(rows, r.uid);
            const list = out[KINDS[r.kind]];
            if (r.kind === 'front' || r.kind === 'stock') list.push(item); else list.unshift(item);
        }
        return out;
    }));

    app.post('/api/quarry/records', handle(async (eid, req) => {
        const b = req.body || {}, kind = String(b.kind || ''), uid = String(b.uid || '');
        if (!KINDS[kind]) throw new Refus(400, 'Données invalides');
        if (!UID_RE.test(uid) || /^(L-|auto:)/.test(uid)) throw new Refus(400, 'Identifiant invalide');
        if (await qOne('SELECT id FROM quarry_records WHERE enterpriseId = ? AND uid = ?', [eid, uid])) return { ok: true, uid, already: true };

        let siteId = b.siteId ? parseInt(b.siteId, 10) : null;
        if (siteId) { if (!(await qOne('SELECT id FROM sites WHERE id = ? AND enterpriseId = ?', [siteId, eid]))) throw new Refus(400, 'Site inconnu pour cette entreprise'); }
        else if (await qOne('SELECT id FROM sites WHERE enterpriseId = ? LIMIT 1', [eid])) throw new Refus(400, 'Choisissez un site avant d\'enregistrer.');

        const data = clean(kind, b.data || {}), by = who(req), rows = await load(eid);
        const here = (k) => rows.filter((r) => r.kind === k && (r.siteId || null) === siteId);
        if (kind === 'tir' && !here('front').some((f) => f.uid === data.frontId)) throw new Refus(400, 'Front introuvable sur ce site.');
        if (kind === 'stock' && here('stock').some((s) => s.data.grade === data.grade && (s.data.designation || '') === data.designation)) throw new Refus(409, 'Ce grade existe déjà dans les stocks.');

        let newStock = null;
        const moves = kind === 'mouvement' || kind === 'pesee' || (kind === 'concassage' && data.tonneProduite > 0);
        if (moves) {
            if (data.stockId) {
                const s = here('stock').find((x) => x.uid === data.stockId);
                if (!s) throw new Refus(400, 'Stock introuvable sur ce site.');
                if (kind !== 'mouvement') data.grade = s.data.grade;
            } else if (kind === 'mouvement') throw new Refus(400, 'Stock introuvable sur ce site.');
            else {
                const same = here('stock').filter((x) => x.data.grade === data.grade);
                if (same.length > 1) throw new Refus(400, 'Plusieurs stocks ont ce grade : choisissez lequel.');
                if (same.length) data.stockId = same[0].uid;
                else {
                    // Premier mouvement de ce grade sur ce site : le stock démarre à 0.
                    newStock = { uid: 'auto:' + (siteId || 0) + ':' + data.grade.replace(/[^A-Za-z0-9._-]/g, '_') + ':' + uid.slice(-12), data: { grade: data.grade, designation: '', qteInitiale: 0, notes: '' } };
                    data.stockId = newStock.uid;
                }
            }
            const delta = effect(kind, data), avail = newStock ? 0 : available(rows, data.stockId);
            if (delta < 0 && avail + delta < -0.0005 && !b.force) {
                throw new Refus(409, 'Stock insuffisant : ' + avail + ' t disponibles, ' + round(-delta) + ' t demandées.', { needConfirm: true, available: avail });
            }
        } else delete data.stockId;

        if (newStock) await insert(eid, siteId, newStock.uid, 'stock', newStock.data, by);
        await insert(eid, siteId, uid, kind, data, by);
        return { ok: true, uid };
    }));

    app.put('/api/quarry/records/:uid/status', handle(async (eid, req) => {
        const r = await qOne("SELECT data FROM quarry_records WHERE enterpriseId = ? AND uid = ? AND kind = 'front' AND deletedAt IS NULL", [eid, req.params.uid]);
        if (!r) throw new Refus(404, 'Front introuvable');
        const d = parse(r.data); d.status = (req.body || {}).status === 'TERMINÉ' ? 'TERMINÉ' : 'EN COURS';
        await qRun('UPDATE quarry_records SET data = ?, updatedBy = ?, updatedAt = CURRENT_TIMESTAMP WHERE enterpriseId = ? AND uid = ?', [JSON.stringify(d), who(req), eid, req.params.uid]);
        return { ok: true };
    }));

    // Suppression réversible en base (deletedAt) : la trace reste.
    app.delete('/api/quarry/records/:uid', handle(async (eid, req) => {
        const rows = await load(eid), r = rows.find((x) => x.uid === req.params.uid);
        if (!r) return { ok: true, already: true };
        if (!isManager(req) && r.createdBy !== who(req)) throw new Refus(403, 'Seul l\'auteur de la saisie ou un responsable peut la supprimer.');
        const uids = [r.uid];
        if (r.kind === 'stock' && rows.some((x) => x.data.stockId === r.uid)) throw new Refus(409, 'Ce stock a des mouvements : il ne peut pas être supprimé.');
        if (r.kind === 'front') rows.forEach((x) => { if (x.kind === 'tir' && x.data.frontId === r.uid) uids.push(x.uid); });
        const back = -effect(r.kind, r.data);
        if (back < 0 && String(req.query.force || '') !== '1') {
            const after = round(available(rows, r.data.stockId) + back);
            if (after < 0) throw new Refus(409, 'Après suppression, le stock serait négatif : ' + after + ' t.', { needConfirm: true });
        }
        for (const u of uids) await qRun('UPDATE quarry_records SET deletedAt = CURRENT_TIMESTAMP, deletedBy = ? WHERE enterpriseId = ? AND uid = ?', [who(req), eid, u]);
        return { ok: true, deleted: uids.length };
    }));

    // Anciennes saisies sans site → les rattacher à un site.
    app.post('/api/quarry/assign-site', handle(async (eid, req) => {
        if (!isManager(req)) throw new Refus(403, 'Droits insuffisants');
        const siteId = parseInt((req.body || {}).siteId, 10);
        if (!siteId || !(await qOne('SELECT id FROM sites WHERE id = ? AND enterpriseId = ?', [siteId, eid]))) throw new Refus(400, 'Site inconnu pour cette entreprise');
        const r = await qRun('UPDATE quarry_records SET siteId = ?, updatedBy = ?, updatedAt = CURRENT_TIMESTAMP WHERE enterpriseId = ? AND siteId IS NULL', [siteId, who(req), eid]);
        return { ok: true, updated: r.changes };
    }));

    // Ancien bloc resté sur un appareil et jamais parvenu au serveur.
    app.post('/api/quarry/import-local', handle(async (eid, req) => {
        const d = (req.body || {}).data;
        if (!d || typeof d !== 'object') throw new Refus(400, 'Données invalides');
        if (await qOne("SELECT id FROM module_state WHERE enterpriseId = ? AND moduleKey = 'quarry'", [eid])) return { ok: true, already: true };
        if (await qOne('SELECT id FROM quarry_records WHERE enterpriseId = ? LIMIT 1', [eid])) return { ok: true, already: true };
        await qRun("INSERT INTO module_state (enterpriseId, moduleKey, data, updatedBy) VALUES (?, 'quarry', ?, ?)", [eid, JSON.stringify(d), who(req)]);
        await importLegacy(eid);
        return { ok: true };
    }));
};
