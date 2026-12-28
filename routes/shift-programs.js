/**
 * Programme de poste GEDRILLING
 *
 * Un programme = (date, shift, site). Il contient des tâches assignées à des
 * opérateurs sur des foreuses : lieu, pattern, objectif mètres/trous, consignes,
 * HSE. Le superviseur voit l'avancement temps réel ; l'opérateur voit SA
 * mission du jour. Lien naturel avec la saisie journalière (clé commune :
 * date + shift + machineId).
 *
 * Routes :
 *   GET    /api/shift-programs                                — liste filtrable
 *   GET    /api/shift-programs/:id                            — programme + tâches
 *   POST   /api/shift-programs                                — crée (draft)
 *   PUT    /api/shift-programs/:id                            — meta (notes, superviseur, statut)
 *   DELETE /api/shift-programs/:id                            — supprime (draft/closed)
 *   POST   /api/shift-programs/:id/publish                    — draft → published
 *   POST   /api/shift-programs/:id/close                      — published → closed
 *   POST   /api/shift-programs/:id/tasks                      — ajoute une tâche
 *   PUT    /api/shift-programs/:id/tasks/:taskId              — modifie / change statut
 *   DELETE /api/shift-programs/:id/tasks/:taskId              — retire une tâche
 *   POST   /api/shift-programs/copy-from                      — duplique depuis (date, shift, site)
 *
 * Scoping systématique par enterpriseId.
 */
module.exports = function registerShiftProgramRoutes(app, { db, getEnterpriseId }) {

    // ───────────────────────── Helpers ─────────────────────────────────────────
    const qAll = (sql, p) => new Promise((ok, fail) => db.all(sql, p, (e, r) => e ? fail(e) : ok(r || [])));
    const qOne = (sql, p) => new Promise((ok, fail) => db.get(sql, p, (e, r) => e ? fail(e) : ok(r || null)));
    const qRun = (sql, p) => new Promise((ok, fail) => db.run(sql, p, function (e) { e ? fail(e) : ok({ lastID: this.lastID, changes: this.changes }); }));
    function reqEid(req, res) {
        const eid = getEnterpriseId(req);
        if (!eid) { res.status(400).json({ error: 'Contexte entreprise requis' }); return null; }
        return eid;
    }
    function username(req) { return (req.auth && req.auth.username) || ''; }

    // ── Droits ──
    // Préparer / modifier / publier / clôturer / supprimer : encadrement (superviseur, ingénieur, direction).
    // Démarrer / terminer / sauter une tâche : encadrement + foreurs et aides-foreurs.
    // Les autres comptes (visiteur, administratif, HSE…) consultent seulement.
    const MANAGE_ROLES = ['admin', 'super_admin', 'gestionnaire', 'gestionnaire_site', 'superviseur', 'ingenieur', 'platform_owner'];
    const STATUS_ROLES = MANAGE_ROLES.concat(['foreur', 'aideforeur']);
    function hasRole(req, roles) {
        const a = req.auth || {};
        if (a.isSuperAdmin || a.isPlatformOwner) return true;
        return roles.includes(a.role || '');
    }
    function requireManage(req, res) {
        if (hasRole(req, MANAGE_ROLES)) return true;
        res.status(403).json({ error: 'Réservé à l\'encadrement (superviseur, ingénieur, direction).' });
        return false;
    }
    // Programme de l'entreprise, non clôturé (verrou après clôture).
    async function openProgram(eid, id, res) {
        const p = await qOne('SELECT id, status, date, shift FROM shift_programs WHERE id = ? AND enterpriseId = ?', [id, eid]);
        if (!p) { res.status(404).json({ error: 'Programme introuvable' }); return null; }
        if (p.status === 'closed') { res.status(409).json({ error: 'Programme clôturé : il n\'est plus modifiable.' }); return null; }
        return p;
    }
    async function siteOk(eid, sid) {
        if (!sid) return true;
        const r = await qOne('SELECT id FROM sites WHERE id = ? AND enterpriseId = ?', [sid, eid]);
        return !!r;
    }
    // Réalisé d'après la SAISIE JOURNALIÈRE (source de vérité) : même foreuse (id exact), même date,
    // même poste (programme « journée » = tous les postes du jour).
    async function attachDailyActuals(eid, program, tasks) {
        const rows = await qAll(
            // dailyDataRecords n'a pas d'enterpriseId : le cloisonnement passe par la foreuse.
            'SELECT d.machineId, d.shift, d.data FROM dailyDataRecords d JOIN drills dr ON dr.id = d.machineId WHERE dr.enterpriseId = ? AND d.date = ?',
            [eid, program.date]);
        const byDrill = {};
        for (const r of rows) {
            if (program.shift && String(r.shift || '') !== String(program.shift)) continue;
            let d = r.data;
            try { d = typeof d === 'string' ? JSON.parse(d) : (d || {}); } catch (e) { d = {}; }
            const k = String(r.machineId);
            const b = byDrill[k] || (byDrill[k] = { meters: 0, holes: 0, posts: 0 });
            b.meters += parseFloat(d.metersDrilled) || 0;
            const hc = parseFloat(d.holesCount);
            if (isFinite(hc) && hc >= 0) b.holes += Math.round(hc);
            else b.holes += (Array.isArray(d.holesWorked) ? d.holesWorked.filter((h) => h && h.holeId != null && String(h.holeId).trim() !== '').length : 0);
            b.posts++;
        }
        for (const t of tasks) {
            const b = t.taskType === 'maintenance' ? null : byDrill[String(t.drillId)];
            t.dailyMeters = b ? Math.round(b.meters * 10) / 10 : null;
            t.dailyHoles = b ? b.holes : null;
            t.dailyPosts = b ? b.posts : 0;
        }
    }
    function nowIso() { return new Date().toISOString(); }

    // SQL/params d'insertion d'une tâche (utilisé par création programme, ajout tâche, copie).
    function insertTaskSql(programId, t) {
        return {
            sql: `INSERT INTO shift_program_tasks
                  (programId, drillId, operatorEmployeeId, operatorName, operatorRole, location, patternId,
                   plannedMeters, plannedHoles, priority, instructions, hseNotes, status, orderIndex,
                   taskType, maintenanceType, estimatedHours, maintenanceScheduleId, helperEmployeeId, helperName, issue,
                   operatorCompany, helperCompany)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            params: [programId, t.drillId, t.operatorEmployeeId, t.operatorName, t.operatorRole, t.location, t.patternId,
                     t.plannedMeters, t.plannedHoles, t.priority, t.instructions, t.hseNotes, t.orderIndex,
                     t.taskType, t.maintenanceType, t.estimatedHours, t.maintenanceScheduleId,
                     t.helperEmployeeId, t.helperName, t.issue,
                     t.operatorCompany, t.helperCompany]
        };
    }

    function validDate(d) {
        if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
        const x = new Date(d + 'T00:00:00Z');
        return Number.isFinite(x.getTime()) && x.toISOString().slice(0, 10) === d;
    }

    function sanitizeShift(s) {
        if (s == null) return '';
        const v = String(s).trim();
        return ['', 'day', 'night', '1', '2', '3'].includes(v) ? v : '';
    }

    function sanitizeTask(t) {
        const taskType = (t.taskType === 'maintenance') ? 'maintenance' : 'drilling';
        return {
            drillId: String(t.drillId || '').trim(),
            operatorEmployeeId: t.operatorEmployeeId ? parseInt(t.operatorEmployeeId, 10) : null,
            operatorName: String(t.operatorName || '').trim(),
            operatorRole: String(t.operatorRole || (taskType === 'maintenance' ? 'technicien' : 'foreur')).trim(),
            location: String(t.location || '').trim(),
            patternId: String(t.patternId || '').trim(),
            plannedMeters: Math.max(0, parseFloat(t.plannedMeters) || 0),
            plannedHoles: Math.max(0, parseInt(t.plannedHoles, 10) || 0),
            priority: [1, 2, 3].includes(parseInt(t.priority, 10)) ? parseInt(t.priority, 10) : 2,
            instructions: String(t.instructions || ''),
            hseNotes: String(t.hseNotes || ''),
            orderIndex: parseInt(t.orderIndex, 10) || 0,
            taskType: taskType,
            maintenanceType: String(t.maintenanceType || '').trim(),
            estimatedHours: Math.max(0, parseFloat(t.estimatedHours) || 0),
            maintenanceScheduleId: t.maintenanceScheduleId ? parseInt(t.maintenanceScheduleId, 10) : null,
            // Aide-foreur (forage) ou mécaniciens qui assistent (maintenance) ; panne à réparer.
            helperEmployeeId: t.helperEmployeeId ? parseInt(t.helperEmployeeId, 10) : null,
            helperName: String(t.helperName || '').trim().slice(0, 200),
            // Entreprise d'appartenance (la nôtre, un sous-traitant ou un client).
            operatorCompany: String(t.operatorCompany || '').trim().slice(0, 160),
            helperCompany: String(t.helperName || '').trim() ? String(t.helperCompany || '').trim().slice(0, 160) : '',
            issue: taskType === 'maintenance' ? String(t.issue || '').trim().slice(0, 500) : ''
        };
    }

    // Calcule un résumé de progression (avancement global + split drilling / maintenance).
    function summarizeTasks(tasks) {
        const s = { total: tasks.length, planned: 0, inProgress: 0, done: 0, skipped: 0,
                    plannedMeters: 0, actualMeters: 0, plannedHoles: 0, actualHoles: 0,
                    drilling: { total: 0, done: 0 }, maintenance: { total: 0, done: 0, estimatedHours: 0 } };
        for (const t of tasks) {
            if (t.status === 'in_progress') s.inProgress++;
            else if (t.status === 'done') s.done++;
            else if (t.status === 'skipped') s.skipped++;
            else s.planned++;
            s.plannedMeters += Number(t.plannedMeters) || 0;
            s.plannedHoles += Number(t.plannedHoles) || 0;
            // Réalisé : saisie journalière en priorité ; déclaré sur la tâche seulement à défaut.
            const m = t.dailyMeters != null ? t.dailyMeters : t.actualMeters;
            const h = t.dailyHoles != null ? t.dailyHoles : t.actualHoles;
            if (m != null) s.actualMeters += Number(m) || 0;
            if (h != null) s.actualHoles += Number(h) || 0;
            if (t.taskType === 'maintenance') {
                s.maintenance.total++;
                if (t.status === 'done') s.maintenance.done++;
                s.maintenance.estimatedHours += Number(t.estimatedHours) || 0;
            } else {
                s.drilling.total++;
                if (t.status === 'done') s.drilling.done++;
            }
        }
        // Avancement = tâches terminées ÷ tâches prévues. Une tâche sautée n'est pas « à moitié faite ».
        s.completionPct = s.total ? Math.round((s.done / s.total) * 100) : 0;
        s.actualMeters = Math.round(s.actualMeters * 10) / 10;
        return s;
    }

    // ───────────────────────── Liste / détail ──────────────────────────────────
    app.get('/api/shift-programs', async (req, res) => {
        const eid = reqEid(req, res); if (!eid) return;
        const date = req.query.date ? String(req.query.date).slice(0, 10) : null;
        const shift = req.query.shift != null ? sanitizeShift(req.query.shift) : null;
        const siteId = req.query.siteId ? parseInt(req.query.siteId, 10) : null;
        const status = req.query.status ? String(req.query.status) : null;
        const clauses = ['p.enterpriseId = ?']; const params = [eid];
        if (date) { clauses.push('p.date = ?'); params.push(date); }
        if (shift != null) { clauses.push('p.shift = ?'); params.push(shift); }
        if (siteId) { clauses.push('p.siteId = ?'); params.push(siteId); }
        if (status) { clauses.push('p.status = ?'); params.push(status); }
        try {
            const rows = await qAll(
                `SELECT p.*, s.name AS siteName,
                        (SELECT COUNT(*) FROM shift_program_tasks t WHERE t.programId = p.id) AS taskCount,
                        (SELECT COUNT(*) FROM shift_program_tasks t WHERE t.programId = p.id AND t.status = 'done') AS doneCount
                 FROM shift_programs p
                 LEFT JOIN sites s ON s.id = p.siteId AND s.enterpriseId = p.enterpriseId
                 WHERE ${clauses.join(' AND ')}
                 ORDER BY p.date DESC, p.shift, p.id DESC
                 LIMIT 100`,
                params
            );
            res.json(rows);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/shift-programs/:id', async (req, res) => {
        const eid = reqEid(req, res); if (!eid) return;
        try {
            const p = await qOne('SELECT * FROM shift_programs WHERE id = ? AND enterpriseId = ?', [req.params.id, eid]);
            if (!p) return res.status(404).json({ error: 'Programme introuvable' });
            const tasks = await qAll('SELECT * FROM shift_program_tasks WHERE programId = ? ORDER BY orderIndex, id', [p.id]);
            await attachDailyActuals(eid, p, tasks);
            const site = p.siteId ? await qOne('SELECT name FROM sites WHERE id = ? AND enterpriseId = ?', [p.siteId, eid]) : null;
            res.json({ ...p, siteName: site ? site.name : null, tasks: tasks, summary: summarizeTasks(tasks) });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ───────────────────────── Création / modification ─────────────────────────
    app.post('/api/shift-programs', async (req, res) => {
        const eid = reqEid(req, res); if (!eid) return;
        if (!requireManage(req, res)) return;
        const { date, shift, siteId, supervisorName, supervisorUsername, notes, tasks } = req.body || {};
        if (!validDate(date)) return res.status(400).json({ error: 'Date YYYY-MM-DD requise' });
        const sh = sanitizeShift(shift);
        const sid = siteId ? parseInt(siteId, 10) : null;
        try {
            if (!(await siteOk(eid, sid))) return res.status(400).json({ error: 'Site inconnu pour cette entreprise' });
            // Dédoublonnage : un seul programme par (date, shift, site)
            const existing = await qOne(
                `SELECT id FROM shift_programs WHERE enterpriseId = ? AND date = ? AND shift = ? AND ((siteId IS NULL AND ? IS NULL) OR siteId = ?)`,
                [eid, date, sh, sid, sid]
            );
            if (existing) return res.status(409).json({ error: 'Un programme existe déjà pour ce (date × shift × site)', existingId: existing.id });

            const ins = await qRun(
                `INSERT INTO shift_programs (enterpriseId, siteId, date, shift, status, supervisorName, supervisorUsername, notes, createdByUsername, updatedAt)
                 VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, datetime('now'))`,
                [eid, sid, date, sh, String(supervisorName || ''), String(supervisorUsername || ''),
                 String(notes || ''), username(req)]
            );
            const pid = ins.lastID;
            if (Array.isArray(tasks)) {
                for (const raw of tasks) {
                    const t = sanitizeTask(raw);
                    if (!t.drillId) continue;
                    const q = insertTaskSql(pid, t);
                    await qRun(q.sql, q.params);
                }
            }
            res.status(201).json({ id: pid });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.put('/api/shift-programs/:id', async (req, res) => {
        const eid = reqEid(req, res); if (!eid) return;
        if (!requireManage(req, res)) return;
        const id = parseInt(req.params.id, 10);
        if (!(await openProgram(eid, id, res))) return;
        const { supervisorName, supervisorUsername, notes } = req.body || {};
        try {
            await qRun(
                `UPDATE shift_programs
                 SET supervisorName = COALESCE(?, supervisorName),
                     supervisorUsername = COALESCE(?, supervisorUsername),
                     notes = COALESCE(?, notes),
                     updatedAt = datetime('now')
                 WHERE id = ? AND enterpriseId = ?`,
                [supervisorName != null ? String(supervisorName) : null,
                 supervisorUsername != null ? String(supervisorUsername) : null,
                 notes != null ? String(notes) : null, id, eid]
            );
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/shift-programs/:id', async (req, res) => {
        const eid = reqEid(req, res); if (!eid) return;
        if (!requireManage(req, res)) return;
        const id = parseInt(req.params.id, 10);
        const p = await qOne('SELECT status FROM shift_programs WHERE id = ? AND enterpriseId = ?', [id, eid]);
        if (!p) return res.status(404).json({ error: 'Programme introuvable' });
        if (p.status !== 'draft') return res.status(409).json({ error: 'Seul un brouillon peut être supprimé (un programme publié ou clôturé est un document émargé).' });
        try {
            await qRun('DELETE FROM shift_programs WHERE id = ? AND enterpriseId = ?', [id, eid]);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ───────────────────────── Statut : publish / close ────────────────────────
    app.post('/api/shift-programs/:id/publish', async (req, res) => {
        const eid = reqEid(req, res); if (!eid) return;
        if (!requireManage(req, res)) return;
        const id = parseInt(req.params.id, 10);
        const p = await qOne('SELECT status FROM shift_programs WHERE id = ? AND enterpriseId = ?', [id, eid]);
        if (!p) return res.status(404).json({ error: 'Programme introuvable' });
        if (p.status !== 'draft') return res.status(409).json({ error: 'Programme déjà ' + p.status });
        try {
            await qRun(
                `UPDATE shift_programs SET status = 'published', publishedAt = datetime('now'), updatedAt = datetime('now') WHERE id = ?`,
                [id]
            );
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/shift-programs/:id/close', async (req, res) => {
        const eid = reqEid(req, res); if (!eid) return;
        if (!requireManage(req, res)) return;
        const id = parseInt(req.params.id, 10);
        const p = await qOne('SELECT status FROM shift_programs WHERE id = ? AND enterpriseId = ?', [id, eid]);
        if (!p) return res.status(404).json({ error: 'Programme introuvable' });
        if (p.status === 'closed') return res.status(409).json({ error: 'Programme déjà clôturé' });
        if (p.status !== 'published') return res.status(409).json({ error: 'Publiez le programme avant de le clôturer.' });
        try {
            await qRun(
                `UPDATE shift_programs SET status = 'closed', closedAt = datetime('now'), updatedAt = datetime('now') WHERE id = ?`,
                [id]
            );
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ───────────────────────── Tâches ──────────────────────────────────────────
    app.post('/api/shift-programs/:id/tasks', async (req, res) => {
        const eid = reqEid(req, res); if (!eid) return;
        if (!requireManage(req, res)) return;
        const id = parseInt(req.params.id, 10);
        if (!(await openProgram(eid, id, res))) return;
        const t = sanitizeTask(req.body || {});
        if (!t.drillId) return res.status(400).json({ error: 'Foreuse requise (drillId)' });
        try {
            const q = insertTaskSql(id, t);
            const r = await qRun(q.sql, q.params);
            await qRun(`UPDATE shift_programs SET updatedAt = datetime('now') WHERE id = ?`, [id]);
            res.status(201).json({ id: r.lastID });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.put('/api/shift-programs/:id/tasks/:taskId', async (req, res) => {
        const eid = reqEid(req, res); if (!eid) return;
        const id = parseInt(req.params.id, 10);
        const taskId = parseInt(req.params.taskId, 10);
        const prog = await openProgram(eid, id, res); if (!prog) return;
        const body = req.body || {};
        const statusOnly = body.status && ['planned', 'in_progress', 'done', 'skipped'].includes(body.status);
        if (statusOnly ? !hasRole(req, STATUS_ROLES) : !hasRole(req, MANAGE_ROLES)) {
            return res.status(403).json({ error: statusOnly ? 'Vous ne pouvez pas changer le statut des tâches.' : 'Réservé à l\'encadrement (superviseur, ingénieur, direction).' });
        }
        if (statusOnly && prog.status !== 'published' && !hasRole(req, MANAGE_ROLES)) {
            return res.status(409).json({ error: 'Le programme n\'est pas encore publié.' });
        }
        const before = await qOne('SELECT status FROM shift_program_tasks WHERE id = ? AND programId = ?', [taskId, id]);
        if (!before) return res.status(404).json({ error: 'Tâche introuvable' });
        // Deux modes : édition des données (tasks complète), ou changement de statut seul.
        if (body.status && ['planned', 'in_progress', 'done', 'skipped'].includes(body.status)) {
            // Mise à jour du statut (par l'opérateur ou superviseur)
            const patch = [];
            const params = [];
            patch.push('status = ?'); params.push(body.status);
            if (body.status === 'in_progress' && !body.startedAt) { patch.push("startedAt = COALESCE(startedAt, datetime('now'))"); }
            if (body.status === 'done') { patch.push("completedAt = COALESCE(completedAt, datetime('now'))"); }
            if (body.actualMeters != null) { patch.push('actualMeters = ?'); params.push(Math.max(0, parseFloat(body.actualMeters) || 0)); }
            if (body.actualHoles != null) { patch.push('actualHoles = ?'); params.push(Math.max(0, parseInt(body.actualHoles, 10) || 0)); }
            if (body.completionNote != null) { patch.push('completionNote = ?'); params.push(String(body.completionNote)); }
            params.push(taskId, id);
            try {
                await qRun(`UPDATE shift_program_tasks SET ${patch.join(', ')} WHERE id = ? AND programId = ?`, params);
                await qRun(`UPDATE shift_programs SET updatedAt = datetime('now') WHERE id = ?`, [id]);
                // Tâche de maintenance clôturée : journaliser dans maintenanceHistory
                // pour garder la trace côté module Maintenance (MTBF/MTTR, coût, technicien).
                if (body.status === 'done' && before.status !== 'done') {   // une seule fois dans l'historique
                    try {
                        const t = await qOne('SELECT * FROM shift_program_tasks WHERE id = ?', [taskId]);
                        const p = await qOne('SELECT date FROM shift_programs WHERE id = ?', [id]);
                        if (t && t.taskType === 'maintenance' && t.drillId) {
                            await qRun(
                                `INSERT INTO maintenanceHistory
                                 (enterpriseId, scheduleId, machineId, date, type, description, cost, duration, technician, notes)
                                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                                [eid, t.maintenanceScheduleId || null, t.drillId, (p && p.date) || new Date().toISOString().slice(0, 10),
                                 t.maintenanceType || 'intervention', t.instructions || '', 0,
                                 Number(t.estimatedHours) || 0, t.operatorName || '',   // durée = estimée (pas de chrono réel)
                                 'Depuis programme de poste #' + id + ' — ' + (t.completionNote || body.completionNote || '')]
                            );
                        }
                    } catch (he) { console.warn('[shift-programs] maintenanceHistory :', he.message); }
                }
                return res.json({ ok: true });
            } catch (e) { return res.status(500).json({ error: e.message }); }
        }
        // Édition complète (superviseur)
        const t = sanitizeTask(body);
        try {
            await qRun(
                `UPDATE shift_program_tasks
                 SET drillId = ?, operatorEmployeeId = ?, operatorName = ?, operatorRole = ?,
                     location = ?, patternId = ?, plannedMeters = ?, plannedHoles = ?,
                     priority = ?, instructions = ?, hseNotes = ?, orderIndex = ?,
                     taskType = ?, maintenanceType = ?, estimatedHours = ?, maintenanceScheduleId = ?,
                     helperEmployeeId = ?, helperName = ?, issue = ?,
                     operatorCompany = ?, helperCompany = ?
                 WHERE id = ? AND programId = ?`,
                [t.drillId, t.operatorEmployeeId, t.operatorName, t.operatorRole, t.location, t.patternId,
                 t.plannedMeters, t.plannedHoles, t.priority, t.instructions, t.hseNotes, t.orderIndex,
                 t.taskType, t.maintenanceType, t.estimatedHours, t.maintenanceScheduleId,
                 t.helperEmployeeId, t.helperName, t.issue, t.operatorCompany, t.helperCompany,
                 taskId, id]
            );
            await qRun(`UPDATE shift_programs SET updatedAt = datetime('now') WHERE id = ?`, [id]);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/shift-programs/:id/tasks/:taskId', async (req, res) => {
        const eid = reqEid(req, res); if (!eid) return;
        const id = parseInt(req.params.id, 10);
        const taskId = parseInt(req.params.taskId, 10);
        if (!requireManage(req, res)) return;
        if (!(await openProgram(eid, id, res))) return;
        try {
            await qRun('DELETE FROM shift_program_tasks WHERE id = ? AND programId = ?', [taskId, id]);
            await qRun(`UPDATE shift_programs SET updatedAt = datetime('now') WHERE id = ?`, [id]);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ───────────────────────── Copie depuis un programme antérieur ─────────────
    app.post('/api/shift-programs/copy-from', async (req, res) => {
        const eid = reqEid(req, res); if (!eid) return;
        if (!requireManage(req, res)) return;
        const { sourceId, targetDate, targetShift, targetSiteId } = req.body || {};
        if (!sourceId || !validDate(targetDate)) {
            return res.status(400).json({ error: 'sourceId et targetDate (YYYY-MM-DD) requis' });
        }
        const sh = sanitizeShift(targetShift);
        const sid = targetSiteId ? parseInt(targetSiteId, 10) : null;
        try {
            if (!(await siteOk(eid, sid))) return res.status(400).json({ error: 'Site inconnu pour cette entreprise' });
            const source = await qOne('SELECT * FROM shift_programs WHERE id = ? AND enterpriseId = ?', [parseInt(sourceId, 10), eid]);
            if (!source) return res.status(404).json({ error: 'Programme source introuvable' });
            const exists = await qOne(
                `SELECT id FROM shift_programs WHERE enterpriseId = ? AND date = ? AND shift = ? AND ((siteId IS NULL AND ? IS NULL) OR siteId = ?)`,
                [eid, targetDate, sh, sid, sid]
            );
            if (exists) return res.status(409).json({ error: 'Un programme existe déjà pour cette cible', existingId: exists.id });
            const ins = await qRun(
                `INSERT INTO shift_programs (enterpriseId, siteId, date, shift, status, supervisorName, supervisorUsername, notes, createdByUsername, updatedAt)
                 VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, datetime('now'))`,
                [eid, sid, targetDate, sh, source.supervisorName || '', source.supervisorUsername || '',
                 'Copié depuis #' + source.id + ' (' + source.date + ' ' + (source.shift || 'journée') + ')',
                 username(req)]
            );
            const newId = ins.lastID;
            const tasks = await qAll('SELECT * FROM shift_program_tasks WHERE programId = ? ORDER BY orderIndex, id', [source.id]);
            for (const t of tasks) {
                const q = insertTaskSql(newId, sanitizeTask(t));
                await qRun(q.sql, q.params);
            }
            res.status(201).json({ id: newId, taskCount: tasks.length });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });
};
