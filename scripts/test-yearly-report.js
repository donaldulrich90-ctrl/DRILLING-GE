'use strict';

// Exécute buildYearlyReportDocumentHtml en isolation pour vérifier
// que les agrégats annuels sont corrects, qu'un objectif annuel se
// déduit des targets mensuels, et que les zones commentaires sont
// bien pré-remplies avec les contenus persistés.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'plateforme-forage.html'), 'utf8');

function declaration(name, assigned = false) {
    const start = source.indexOf(assigned ? '        window.' + name + ' = function('
        : '        function ' + name + '(');
    assert.ok(start >= 0, 'missing: ' + name);
    for (let end = source.indexOf('}', start); end >= 0; end = source.indexOf('}', end + 1)) {
        const candidate = source.slice(start, end + 1);
        try { new vm.Script(candidate); return candidate; }
        catch (e) { if (!(e instanceof SyntaxError)) throw e; }
    }
    throw new Error('Incomplete helper: ' + name);
}

// 12 saisies, une par mois : 100 m chacune → 1 200 m annuels
const records = [];
for (let i = 1; i <= 12; i++) {
    records.push({
        date: '2026-' + String(i).padStart(2, '0') + '-10',
        machineId: i % 2 === 0 ? 'DRILL-A' : 'DRILL-B',
        data: { metersDrilled: 100, hours: 8, holesCount: 1 }
    });
}

// Targets mensuels : 90 m/mois pour les 12 mois → 1 080 m annuels → réalisé > objectif
const targetsByMonth = {};
for (let i = 1; i <= 12; i++) targetsByMonth['2026-' + String(i).padStart(2, '0')] = { metersMonth: 90 };

const ctx = vm.createContext({
    console,
    currentSiteId: 1,
    dailyDataRecords: records,
    invoices: [
        { date: '2026-03-15', total: 1000000, currency: 'XOF', status: 'paid' },
        { date: '2026-07-01', total: 500000, currency: 'XOF', status: 'pending', dueDate: '2026-08-01' }
    ],
    payments: [{ date: '2026-03-20', amount: 1000000, currency: 'XOF' }],
    contracts: [],
    employees: [{ status: 'active' }, { status: 'actif' }, { status: 'active' }],
    window: {},
    Chart: {},
    _rpData: r => r.data,
    _rpMachineName: r => r.machineId,
    _siteIdForDrill: () => 1,
    isDailyRecordIncompleteDraft: () => false,
    computeOperationalReportMetrics: d => ({
        production: d.metersDrilled || 0, usedHours: d.hours || 0,
        scheduled: 12, mechAvail: 85, uoa: 78,
        bdn: 1, stb: 0.5, gsa: 0.25, prd: 0, other: 0,
        productiveHours: d.hours || 0, redrillH: 0, redrillM: 0, flushM: 0, fuel: 0
    }),
    getReportBrandSubscriberName: () => 'WAUD',
    getReportProjectLabel: () => 'BOMBORE',
    getMonthlyTargetForDate: dateStr => {
        const ym = String(dateStr).slice(0, 7);
        return targetsByMonth[ym] || null;
    },
    escapeHtmlReportCell: s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]),
    resolveStaticAssetUrl: s => s,
    buildReportStandardEnteteHtml: title => '<header class="ENTETE">' + title + '</header>',
    buildPatternAdvancementSection: () => '',
    REPORT_PRINT_ENTETE_CSS: '',
    DAILY_REPORT_PRINT_CSS: '',
    reportChartToImg: () => '',
    miningMonthKey: dateStr => String(dateStr).slice(0, 7),
    miningCutoffDayForSite: () => 1,
    formatCurrency: (v, c) => Math.round(v || 0).toLocaleString('fr-FR') + ' ' + (c || 'XOF')
});

vm.runInContext(declaration('buildYearlyReportDocumentHtml'), ctx);

// 1) Appel sans commentaires
const htmlNoComments = ctx.buildYearlyReportDocumentHtml(2026, {});
assert.ok(htmlNoComments.includes('RAPPORT ANNUEL'), 'titre absent');
assert.ok(htmlNoComments.includes('BILAN DE L\'ANNÉE 2026'), 'sous-titre absent');
// 12 × 100 = 1200 m (formaté fr-FR : « 1 200 m » avec NARROW NO-BREAK SPACE)
assert.ok(/1\s200\s?m/.test(htmlNoComments), 'total 1200 m absent');
// Objectif annuel : 12 × 90 = 1080
assert.ok(/1\s080\s?m/.test(htmlNoComments), 'objectif 1080 m absent');
// Écart = +120 m
assert.ok(htmlNoComments.includes('+120'), 'écart positif absent');
// Facturé = 1 500 000 XOF (XOF ne met pas d'espaces insécables selon la locale, on checke juste la base)
assert.ok(/1\s500\s000/.test(htmlNoComments), 'facturé absent');
// Chaque section commentaire est présente
['direction', 'production', 'finance', 'maintenance', 'hse', 'perspectives'].forEach(k => {
    assert.ok(htmlNoComments.includes('data-section="' + k + '"'), 'section manquante : ' + k);
});
// Mois janv. à déc. présents dans la table
['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'].forEach(m => {
    assert.ok(htmlNoComments.includes(m + ' 2026'), 'mois absent : ' + m);
});

// 2) Appel avec commentaires persistés : ils doivent apparaître dans les zones
const html2 = ctx.buildYearlyReportDocumentHtml(2026, {
    direction: 'Message de la direction : année de consolidation.',
    perspectives: 'Objectif 2027 : +15 % de production.'
});
assert.ok(html2.includes('Message de la direction : année de consolidation.'), 'commentaire direction non injecté');
assert.ok(html2.includes('Objectif 2027 : +15 % de production.'), 'commentaire perspectives non injecté');

// 3) Pas d'XSS basique : balise échappée
const html3 = ctx.buildYearlyReportDocumentHtml(2026, { direction: '<script>alert(1)</script>' });
assert.ok(!html3.includes('<script>alert(1)</script>'), 'injection non échappée');

console.log('✓ test-yearly-report OK');
