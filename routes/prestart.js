/**
 * Prestart (fiches pré-démarrage des engins) dans le volet Santé & sécurité.
 *
 * GET /api/hse/prestart[?jours=7] → résumé du Prestart de l'entreprise : fiches du jour,
 *   défauts à traiter, fiches récentes (chacune avec son lien d'impression au format papier),
 *   fiches papier vierges (mode manuel) et lien d'ouverture du Prestart par le portail.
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

module.exports = function registerPrestartRoutes(app, { getEnterpriseId }) {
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
};
