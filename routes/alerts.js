/**
 * Centre d'alertes opérationnelles GEDRILLING
 * GET /api/alerts → { total, critical, warning, info, items[] }
 */
const { evaluateAlerts } = require('../services/alert-evaluator');
const { alertesPrestart } = require('./prestart');

module.exports = function registerAlertRoutes(app, { db, getEnterpriseId }) {

    app.get('/api/alerts', (req, res) => {
        const eid = getEnterpriseId(req);
        if (!eid) return res.status(400).json({ error: 'Contexte entreprise requis' });

        evaluateAlerts(db, eid)
            .then(async (result) => {
                // engins déclarés inaptes et défauts en attente dans le Prestart (rien s'il ne répond pas)
                const prestart = await alertesPrestart(eid).catch(() => []);
                if (!prestart.length) return res.json(result);
                const order = { critical: 0, warning: 1, info: 2 };
                const items = result.items.concat(prestart).sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9));
                const n = (sev) => items.filter(i => i.severity === sev).length;
                res.json({ total: items.length, critical: n('critical'), warning: n('warning'), info: n('info'), items });
            })
            .catch(err => {
                console.error('[alerts]', err.message);
                res.status(500).json({ error: 'Erreur lors de l\'évaluation des alertes' });
            });
    });
};
