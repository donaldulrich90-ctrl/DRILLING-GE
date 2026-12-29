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
const { effect, available } = require('../services/quarry-stock');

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

    const KINDS = { front: 'fronts', tir: 'tirs', concassage: 'concassages', stock: 'stocks', pesee: 'pesees', mouvement: 'mouvements', cout: 'couts' };
    const MANAGE_ROLES = ['admin', 'super_admin', 'gestionnaire', 'gestionnaire_site', 'superviseur', 'ingenieur', 'platform_owner'];
    const INVOICE_ROLES = ['admin', 'super_admin', 'gestionnaire', 'gestionnaire_site', 'administratif', 'platform_owner'];
    const canCost = (req) => { const a = req.auth || {}; return !!(a.isSuperAdmin || a.isPlatformOwner || INVOICE_ROLES.includes(a.role || '')); };
    const POSTES = ['explosif', 'gasoil', 'main_oeuvre', 'maintenance', 'autre'];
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

    // Partie commerciale d'une pesée.
    const sale = (d) => ({
        clientId: parseInt(d.clientId, 10) || null, client: txt(d.client, 160), numBL: txt(d.numBL, 60),
        camion: txt(d.camion, 40), chauffeur: txt(d.chauffeur, 120),
        unite: d.unite === 'm3' ? 'm3' : 't', prixUnitaire: num(d.prixUnitaire)
    });
    const net = (d) => round((Number(d.poidsBrut) || 0) - (Number(d.tare) || 0));
    // Quantité vendue, dans l'unité de vente. La densité est figée au moment de la pesée.
    const quantity = (d) => d.unite === 'm3' ? Number(d.volumeM3) || 0 : net(d);

    async function completeSale(eid, data, stock, uid) {
        if (data.clientId) {
            const c = await qOne('SELECT name FROM clients WHERE id = ? AND enterpriseId = ?', [data.clientId, eid]);
            if (!c) throw new Refus(400, 'Client introuvable');
            data.client = c.name;
        }
        delete data.densite; delete data.volumeM3;
        if (data.unite === 'm3') {
            const dens = stock ? Number(stock.densite) || 0 : 0;
            if (dens <= 0) throw new Refus(400, 'Vente au m³ : renseignez d\'abord la densité de ce stock (onglet Stocks).');
            data.densite = dens; data.volumeM3 = round(net(data) / dens);
        }
        // Bons de livraison : un numéro n'est jamais réutilisé, même après suppression.
        const all = (await qAll("SELECT uid, data, deletedAt FROM quarry_records WHERE enterpriseId = ? AND kind = 'pesee'", [eid])).map((r) => ({ uid: r.uid, deleted: !!r.deletedAt, bl: String(parse(r.data).numBL || '') }));
        if (data.numBL) {
            if (all.some((x) => x.uid !== uid && !x.deleted && x.bl.toLowerCase() === data.numBL.toLowerCase())) throw new Refus(409, 'Ce numéro de bon de livraison existe déjà : ' + data.numBL);
        } else if (data.type === 'sortie') {
            const pre = 'BL-' + data.date.slice(0, 4) + '-';
            const max = all.reduce((m, x) => { const k = x.bl.startsWith(pre) ? parseInt(x.bl.slice(pre.length), 10) : 0; return k > m ? k : m; }, 0);
            data.numBL = pre + String(max + 1).padStart(4, '0');
        }
    }

    // Facture d'une pesée. Si la facture a été supprimée, la pesée redevient facturable.
    async function invoiceNumbers(eid) {
        return new Map((await qAll('SELECT id, invoiceNumber FROM invoices WHERE enterpriseId = ?', [eid])).map((r) => [String(r.id), r.invoiceNumber]));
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
            return { grade, designation: txt(d.designation, 160), densite: num(d.densite), seuil: num(d.seuil), qteInitiale: num(d.qteInitiale), notes: txt(d.notes, 1000) };
        }
        if (kind === 'pesee') {
            const date = needDate(), brut = num(d.poidsBrut), tare = num(d.tare);
            if (brut <= 0) throw new Refus(400, 'Poids brut requis (> 0).');
            if (parseFloat(d.tare) < 0 || tare >= brut) throw new Refus(400, 'La tare doit être ≥ 0 et inférieure au poids brut.');
            const grade = txt(d.grade, 40); if (!grade && !txt(d.stockId, 80)) throw new Refus(400, 'Choisissez le grade : la pesée modifie le stock.');
            return { date, heure: txt(d.heure, 5), type: d.type === 'entree' ? 'entree' : 'sortie', grade, stockId: txt(d.stockId, 80), poidsBrut: brut, tare, ...sale(d), notes: txt(d.notes, 1000) };
        }
        if (kind === 'cout') {
            const mois = txt(d.mois, 7), poste = txt(d.poste, 20), notes = txt(d.notes, 1000);
            if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mois)) throw new Refus(400, 'Mois requis.');
            if (!POSTES.includes(poste)) throw new Refus(400, 'Choisissez le type de dépense.');
            if (num(d.montant) <= 0) throw new Refus(400, 'Montant requis (> 0).');
            if (poste === 'autre' && !notes) throw new Refus(400, 'Précisez la dépense dans les notes.');
            return { mois, poste, montant: num(d.montant), litres: poste === 'gasoil' ? num(d.litres) : 0, notes };
        }
        const delta = parseFloat(d.delta);
        if (!Number.isFinite(delta) || delta === 0) throw new Refus(400, 'Quantité > 0 requise.');
        return { date: needDate(), stockId: txt(d.stockId, 80), delta, notes: txt(d.notes, 1000) };
    }

    async function load(eid) {
        const rows = await qAll('SELECT uid, kind, siteId, data, createdBy, createdAt FROM quarry_records WHERE enterpriseId = ? AND deletedAt IS NULL ORDER BY id', [eid]);
        return rows.map((r) => ({ ...r, data: parse(r.data) }));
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

    app.get('/api/quarry', handle(async (eid, req) => {
        await locked(() => importLegacy(eid));
        const rows = await load(eid), inv = await invoiceNumbers(eid);
        const out = { fronts: [], tirs: [], concassages: [], stocks: [], pesees: [], mouvements: [], couts: [], objectifs: [] };
        const costs = canCost(req);
        for (const r of rows) {
            // Les coûts (dont la main-d'œuvre) ne sont envoyés qu'aux rôles qui facturent.
            if ((r.kind === 'cout' || r.kind === 'objectif') && !costs) continue;
            if (r.kind === 'objectif') { out.objectifs.push({ siteId: r.siteId, coutMaxT: r.data.coutMaxT, gasoilMaxT: r.data.gasoilMaxT }); continue; }
            const item = { ...r.data, id: r.uid, siteId: r.siteId, createdBy: r.createdBy, createdAt: r.createdAt };
            if (r.kind === 'stock') item.qteDisponible = available(rows, r.uid);
            if (r.kind === 'pesee') { item.facture = inv.get(String(item.invoiceId || '')) || ''; delete item.invoiceId; }
            const list = out[KINDS[r.kind]];
            if (r.kind === 'front' || r.kind === 'stock') list.push(item); else list.unshift(item);
        }
        out.voitCouts = costs;
        return out;
    }));

    app.post('/api/quarry/records', handle(async (eid, req) => {
        const b = req.body || {}, kind = String(b.kind || ''), uid = String(b.uid || '');
        if (!KINDS[kind]) throw new Refus(400, 'Données invalides');
        if (!UID_RE.test(uid) || /^(L-|auto:|objectif:)/.test(uid)) throw new Refus(400, 'Identifiant invalide');
        if (kind === 'cout' && !canCost(req)) throw new Refus(403, 'Droits insuffisants');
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
                throw new Refus(409, 'Stock insuffisant : ' + avail + ' t disponibles, ' + round(-delta) + ' t demandées.', { needConfirm: true, available: avail, question: 'Enregistrer quand même ? Le stock passera en négatif.' });
            }
        } else delete data.stockId;

        if (kind === 'pesee') {
            const s = newStock || rows.find((x) => x.uid === data.stockId);
            // Saisie hors ligne avec un numéro déjà pris : on garde la pesée, un nouveau numéro est attribué.
            try { await completeSale(eid, data, s && s.data, uid); }
            catch (e) {
                if (!(b.force && e.status === 409)) throw e;
                data.notes = txt((data.notes ? data.notes + ' — ' : '') + 'BL saisi : ' + data.numBL, 1000); data.numBL = '';
                await completeSale(eid, data, s && s.data, uid);
            }
        }
        if (newStock) await insert(eid, siteId, newStock.uid, 'stock', newStock.data, by);
        await insert(eid, siteId, uid, kind, data, by);
        return { ok: true, uid, numBL: data.numBL || undefined };
    }));

    app.put('/api/quarry/records/:uid/status', handle(async (eid, req) => {
        const r = await qOne("SELECT data FROM quarry_records WHERE enterpriseId = ? AND uid = ? AND kind = 'front' AND deletedAt IS NULL", [eid, req.params.uid]);
        if (!r) throw new Refus(404, 'Front introuvable');
        const d = parse(r.data); d.status = (req.body || {}).status === 'TERMINÉ' ? 'TERMINÉ' : 'EN COURS';
        await qRun('UPDATE quarry_records SET data = ?, updatedBy = ?, updatedAt = CURRENT_TIMESTAMP WHERE enterpriseId = ? AND uid = ?', [JSON.stringify(d), who(req), eid, req.params.uid]);
        return { ok: true };
    }));

    const update = (eid, uid, data, by) => qRun('UPDATE quarry_records SET data = ?, updatedBy = ?, updatedAt = CURRENT_TIMESTAMP WHERE enterpriseId = ? AND uid = ?', [JSON.stringify(data), by, eid, uid]);

    // Densité (t/m³) : saisie par l'utilisateur, appliquée aux prochaines pesées seulement.
    app.put('/api/quarry/records/:uid/densite', handle(async (eid, req) => {
        const s = (await load(eid)).find((x) => x.uid === req.params.uid && x.kind === 'stock');
        if (!s) throw new Refus(404, 'Stock introuvable sur ce site.');
        const d = num((req.body || {}).densite);
        if (d <= 0 || d > 10) throw new Refus(400, 'Densité invalide (t/m³).');
        await update(eid, s.uid, { ...s.data, densite: d }, who(req));
        return { ok: true };
    }));

    // Seuil d'alerte d'un stock (tonnes). 0 = pas d'alerte.
    app.put('/api/quarry/records/:uid/seuil', handle(async (eid, req) => {
        const s = (await load(eid)).find((x) => x.uid === req.params.uid && x.kind === 'stock');
        if (!s) throw new Refus(404, 'Stock introuvable sur ce site.');
        if (!isManager(req)) throw new Refus(403, 'Droits insuffisants');
        await update(eid, s.uid, { ...s.data, seuil: num((req.body || {}).seuil) }, who(req));
        return { ok: true };
    }));

    // Plafonds du site : coût par tonne (FCFA) et gasoil (L/t). 0 = pas d'alerte.
    app.put('/api/quarry/objectifs', handle(async (eid, req) => {
        if (!canCost(req)) throw new Refus(403, 'Droits insuffisants');
        const b = req.body || {}, siteId = parseInt(b.siteId, 10) || null;
        if (siteId ? !(await qOne('SELECT id FROM sites WHERE id = ? AND enterpriseId = ?', [siteId, eid])) : await qOne('SELECT id FROM sites WHERE enterpriseId = ? LIMIT 1', [eid])) throw new Refus(400, 'Site inconnu pour cette entreprise');
        const uid = 'objectif:' + (siteId || 0), data = { coutMaxT: num(b.coutMaxT), gasoilMaxT: num(b.gasoilMaxT) };
        await insert(eid, siteId, uid, 'objectif', data, who(req));
        await update(eid, uid, data, who(req));
        return { ok: true };
    }));

    // Client, prix, unité, bon de livraison d'une pesée non facturée. Les poids ne changent pas.
    app.put('/api/quarry/records/:uid/vente', handle(async (eid, req) => {
        const rows = await load(eid), r = rows.find((x) => x.uid === req.params.uid && x.kind === 'pesee');
        if (!r) throw new Refus(404, 'Pesée introuvable');
        if (!isManager(req) && !INVOICE_ROLES.includes((req.auth || {}).role) && r.createdBy !== who(req)) throw new Refus(403, 'Droits insuffisants');
        if ((await invoiceNumbers(eid)).has(String(r.data.invoiceId || ''))) throw new Refus(409, 'Cette pesée est facturée : supprimez d\'abord la facture.');
        const data = { ...r.data, ...sale(req.body || {}) }; delete data.invoiceId;
        const s = rows.find((x) => x.uid === data.stockId);
        await completeSale(eid, data, s && s.data, r.uid);
        await update(eid, r.uid, data, who(req));
        return { ok: true, numBL: data.numBL };
    }));

    // Facture d'un client à partir de ses pesées. apercu=true : calcule sans rien enregistrer.
    app.post('/api/quarry/invoice', handle(async (eid, req) => {
        const b = req.body || {};
        if (!canCost(req)) throw new Refus(403, 'Droits insuffisants');
        const day = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
        const from = day(b.from), to = day(b.to);
        if (!from || !to || from > to) throw new Refus(400, 'Période invalide.');
        const rate = (v) => { const n = parseFloat(v); if (!(n >= 0 && n <= 100)) throw new Refus(400, 'Pourcentage invalide.'); return n; };
        const taxRate = rate(b.taxRate), retRate = rate(b.retenueSourceRate);
        const client = await qOne('SELECT id, name, paymentTerms FROM clients WHERE id = ? AND enterpriseId = ?', [parseInt(b.clientId, 10) || 0, eid]);
        if (!client) throw new Refus(400, 'Client introuvable');
        const siteId = parseInt(b.siteId, 10) || null;
        const site = siteId ? await qOne('SELECT name FROM sites WHERE id = ? AND enterpriseId = ?', [siteId, eid]) : null;
        if (siteId && !site) throw new Refus(400, 'Site inconnu pour cette entreprise');

        const known = await invoiceNumbers(eid);
        const mine = (await load(eid)).filter((r) => r.kind === 'pesee' && r.data.clientId === client.id && (!siteId || r.siteId === siteId) &&
            r.data.date >= from && r.data.date <= to && !known.has(String(r.data.invoiceId || '')));
        if (!mine.length) throw new Refus(400, 'Aucune pesée à facturer pour ce client sur cette période.');
        const noPrice = mine.filter((r) => !(r.data.prixUnitaire > 0));
        if (noPrice.length) throw new Refus(400, noPrice.length + ' pesée(s) sans prix : complétez-les avant de facturer.', { sansPrix: noPrice.map((r) => r.data.numBL || r.data.date) });

        // Une ligne par granulat, unité et prix ; les retours en déduction.
        const groups = new Map();
        for (const { data: d } of mine) {
            const key = [d.type, d.grade, d.unite === 'm3' ? 'm3' : 't', d.prixUnitaire].join('|');
            const g = groups.get(key) || { retour: d.type === 'entree', grade: d.grade, unit: d.unite === 'm3' ? 'm³' : 't', unitPrice: d.prixUnitaire, quantity: 0, n: 0 };
            g.quantity += quantity(d) * (g.retour ? -1 : 1); g.n++; groups.set(key, g);
        }
        const money = (n) => Math.round(n * 100) / 100;
        const items = [...groups.values()].sort((x, y) => (x.retour - y.retour) || String(x.grade).localeCompare(String(y.grade))).map((g) => {
            const q = round(g.quantity);
            return { description: g.retour ? 'Retour granulats ' + g.grade + ' — ' + g.n + ' pesée(s)' : 'Granulats ' + g.grade + ' — ' + g.n + ' livraison(s)', quantity: q, unit: g.unit, unitPrice: g.unitPrice, total: money(q * g.unitPrice) };
        });
        const subtotal = money(items.reduce((t, i) => t + i.total, 0));
        if (subtotal <= 0) throw new Refus(400, 'Le montant à facturer est nul ou négatif (retours supérieurs aux ventes).');
        const taxAmount = money(subtotal * taxRate / 100), ret = money((subtotal + taxAmount) * retRate / 100), total = money(subtotal + taxAmount - ret);
        const uids = mine.map((r) => r.uid);
        const out = { clientId: client.id, items, subtotal, taxRate, taxAmount, retenueSourceRate: retRate, retenueSourceAmount: ret, total, currency: 'XOF', status: 'pending', site: site ? site.name : '', billingMonth: to.slice(0, 7), paymentTerms: client.paymentTerms || 'Net 30 jours' };
        if (b.apercu) return { ok: true, apercu: true, uids, ...out };

        // L'aperçu validé doit correspondre exactement : une pesée ajoutée entre-temps ne passe pas inaperçue.
        if (!Array.isArray(b.uids) || b.uids.slice().sort().join() !== uids.slice().sort().join() || Math.abs((Number(b.total) || 0) - total) > 0.005) throw new Refus(409, 'Les pesées ont changé depuis l\'aperçu. Refaites l\'aperçu.');
        const date = day(b.date); if (!date) throw new Refus(400, 'Date requise.');
        const pre = 'INV-' + date.slice(0, 4) + '-';
        const max = [...known.values()].reduce((m, x) => { const k = String(x).startsWith(pre) ? parseInt(String(x).slice(pre.length), 10) : 0; return k > m ? k : m; }, 0);
        const invoiceNumber = pre + String(max + 1).padStart(4, '0'), id = invoiceNumber + '-E' + eid + '-' + Date.now().toString(36);
        const due = new Date(date + 'T00:00:00Z'); due.setUTCDate(due.getUTCDate() + 30);
        const invoice = { id, invoiceNumber, date, dueDate: day(b.dueDate) || due.toISOString().slice(0, 10), ...out,
            notes: 'Pesées du ' + from + ' au ' + to + ' : ' + mine.map((r) => r.data.numBL).filter(Boolean).sort().join(', ') };
        // Pas de transaction : la connexion est partagée, un ROLLBACK annulerait les écritures des autres.
        // Les pesées sont marquées d'abord ; tant que la facture n'existe pas, elles restent facturables.
        for (const r of mine) await update(eid, r.uid, { ...r.data, invoiceId: id }, who(req));
        await qRun(`INSERT INTO invoices (id, enterpriseId, invoiceNumber, date, dueDate, clientId, items, subtotal, taxRate, taxAmount, total, currency, status, notes, billingMonth, site, retenueSourceRate, retenueSourceAmount, paymentTerms)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [id, eid, invoiceNumber, date, invoice.dueDate, client.id, JSON.stringify(items), subtotal, taxRate, taxAmount, total, 'XOF', 'pending', invoice.notes, invoice.billingMonth, invoice.site, retRate, ret, invoice.paymentTerms]);
        return { ok: true, invoice };
    }));

    // Suppression réversible en base (deletedAt) : la trace reste.
    app.delete('/api/quarry/records/:uid', handle(async (eid, req) => {
        const rows = await load(eid), r = rows.find((x) => x.uid === req.params.uid);
        if (!r) return { ok: true, already: true };
        if (r.kind === 'objectif' || (r.kind === 'cout' && !canCost(req))) throw new Refus(403, 'Droits insuffisants');
        if (r.kind !== 'cout' && !isManager(req) && r.createdBy !== who(req)) throw new Refus(403, 'Seul l\'auteur de la saisie ou un responsable peut la supprimer.');
        if (r.kind === 'pesee' && (await invoiceNumbers(eid)).has(String(r.data.invoiceId || ''))) throw new Refus(409, 'Cette pesée est facturée : supprimez d\'abord la facture.');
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
