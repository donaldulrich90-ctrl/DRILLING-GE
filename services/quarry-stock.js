/**
 * Stock de granulats de la carrière : calcul partagé par routes/quarry.js et les alertes.
 *   disponible = stock initial + concassage + retours − ventes ± ajustements
 */
const round = (n) => Math.round(n * 1000) / 1000;

// Effet d'une saisie sur son stock (tonnes).
function effect(kind, d) {
    if (!d.stockId) return 0;
    if (kind === 'concassage') return Number(d.tonneProduite) || 0;
    if (kind === 'pesee') return ((Number(d.poidsBrut) || 0) - (Number(d.tare) || 0)) * (d.type === 'entree' ? 1 : -1);
    return kind === 'mouvement' ? Number(d.delta) || 0 : 0;
}

// rows : [{ uid, kind, data }] d'une entreprise.
function available(rows, stockUid) {
    const s = rows.find((r) => r.kind === 'stock' && r.uid === stockUid);
    return round(rows.reduce((t, r) => t + (r.data.stockId === stockUid ? effect(r.kind, r.data) : 0), s ? Number(s.data.qteInitiale) || 0 : 0));
}

module.exports = { effect, available };
