'use strict';

// Run the real report helpers with a large previous Saturday to catch the
// regression where the provisional report could exceed the completed week.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'plateforme-forage.html'), 'utf8');
function declaration(name, assigned = false) {
    const start = source.indexOf(assigned ? '        window.' + name + ' = function('
        : '        function ' + name + '(');
    assert.ok(start >= 0, name);
    for (let end = source.indexOf('}', start); end >= 0; end = source.indexOf('}', end + 1)) {
        const candidate = source.slice(start, end + 1);
        try { new vm.Script(candidate); return candidate; } catch (e) {
            if (!(e instanceof SyntaxError)) throw e;
        }
    }
    throw new Error('Incomplete helper: ' + name);
}
const records = Array.from({ length: 8 }, (_, i) => ({
    date: '2026-11-' + (21 + i), machineId: i === 0 ? 'OLD-SATURDAY' : 'A',
    data: { metersDrilled: i === 0 ? 9000 : 100, hours: 10, holesCount: 2 }
}));
const charts = [], decks = [];
function Pptx() {
    this.ShapeType = { rect: 'rect', roundRect: 'roundRect', line: 'line' };
    this.slides = [];
    this.addSlide = () => {
        const slide = { texts: [], tables: [], addShape() {}, addImage() {},
            addText(text) { this.texts.push(text); }, addTable(rows) { this.tables.push(rows); } };
        this.slides.push(slide); return slide;
    };
    this.writeFile = () => { decks.push(this); };
}
const cfg = { thresholds: { weeklyMetersTarget: 700 }, sections: { production: true } };
const ctx = vm.createContext({
    console, dailyDataRecords: records, companyInfo: {}, inventory: [], maintenanceSchedules: [],
    window: { lightVehicles: [] }, Chart: {}, PptxGenJS: Pptx,
    _rpData: r => r.data, _rpMachineName: r => r.machineId,
    isDailyRecordIncompleteDraft: () => false,
    computeOperationalReportMetrics: d => ({ production: d.metersDrilled, usedHours: d.hours,
        scheduled: 12, mechAvail: 90, uoa: 80, bdn: 1, redrillH: 2, redrillM: 3, fuel: 4 }),
    getReportBrandSubscriberName: () => 'WAUD', getReportProjectLabel: () => 'BOMBORE',
    getMonthlyTargetForDate: () => ({ metersDay: 100 }),
    escapeHtmlReportCell: s => String(s), resolveStaticAssetUrl: s => s,
    buildReportStandardEnteteHtml: () => '', buildPatternAdvancementSection: () => '',
    REPORT_PRINT_ENTETE_CSS: '', DAILY_REPORT_PRINT_CSS: '',
    reportChartToImg: spec => { charts.push(spec); return ''; }
});
const names = ['_digestAddDays', 'geWeeklyGoalExcluded', 'geWeeklyGoalDays', 'geWeeklyDataRange',
    'geWeeklyDataNote', 'geWeeklyTypeShort', 'geCollectPeriodReportData',
    'buildWeeklyReportDocumentHtml', 'geBuildPeriodReportPptx',
    'computeOperationalAlerts', 'geBuildDigestSummaryText', 'geFleetUoa', 'geFleetUoaNote', 'geGoalDayFor', 'geWeeklyGoalByMonth', 'geWeeklyGoalLabel'];
vm.runInContext(names.map(name => declaration(name)).join('\n'), ctx);

const provisional = ctx.geCollectPeriodReportData('2026-11-21', '2026-11-27', 'provisoire');
const final = ctx.geCollectPeriodReportData('2026-11-22', '2026-11-28', 'final');
assert.equal(provisional.tot.prod, 600);
assert.equal(final.tot.prod, provisional.tot.prod + 100);
assert.equal(provisional.nbDays, 6);
assert.equal(provisional.holeCount, 12);
assert.equal(provisional.tot.used, 60);
assert.equal(provisional.tot.bdn, 6);
assert.equal(provisional.tot.reforeH, 12);
assert.equal(provisional.tot.fuel, 24);
assert.equal(provisional.byMachine['OLD-SATURDAY'], undefined);
assert.equal(provisional.byDay['2026-11-21'], undefined);
// The monthly path (no weekly type) must retain every day.
assert.equal(ctx.geCollectPeriodReportData('2026-11-21', '2026-11-28').tot.prod, 9700);
for (const [start, end, next] of [['2026-10-31', '2026-11-06', '2026-11-01'],
    ['2022-12-31', '2023-01-06', '2023-01-01']]) {
    assert.equal(ctx.geWeeklyDataRange(start, end, 'provisoire').from, next);
    assert.equal(ctx.geWeeklyGoalDays(start, end, 'provisoire'), 6);
}
const pdf = ctx.buildWeeklyReportDocumentHtml('2026-11-21', '2026-11-27', 'provisoire');
assert.match(pdf, /21\/11\/2026 au 27\/11\/2026/);
assert.match(pdf, /100 m\/jour × 6 j/);
assert.match(pdf, /samedi de début de période exclu/);
assert.doesNotMatch(pdf, /OLD-SATURDAY/);
assert.equal(charts[0].data.datasets[0].data[0], null);
assert.equal(charts[0].data.datasets[1].data[0], null);
ctx.geBuildPeriodReportPptx({ startISO: '2026-11-21', endISO: '2026-11-27',
    weeklyType: 'provisoire', goalPeriod: 600, goalDay: 100, mt: {},
    titleText: 'Rapport', periodLabel: '21/11 au 27/11', periodWord: 'de la semaine', fileName: 'test.pptx' });
const deckText = JSON.stringify(decks[0].slides);
assert.match(deckText, /600 m/);
assert.match(deckText, /6 j produits/);
assert.match(deckText, /100 m\/jour × 6 j/);
assert.match(deckText, /samedi de début de période exclu/);
assert.doesNotMatch(deckText, /OLD-SATURDAY/);
assert.equal(charts[1].data.datasets[0].data[0], null);
assert.equal(ctx.computeOperationalAlerts('2026-11-21', '2026-11-27', cfg, 'provisoire').length, 0);
const underTarget = { ...cfg, thresholds: { weeklyMetersTarget: 1400 } };
assert.match(ctx.computeOperationalAlerts('2026-11-21', '2026-11-27', underTarget, 'provisoire')[0].msg,
    /Production 600 m sous l'objectif de 1200 m/);
assert.match(ctx.geBuildDigestSummaryText('2026-11-21', '2026-11-27', cfg, 'provisoire'), /600\.0 m, 60\.0 h/);
assert.match(ctx.buildWeeklyReportDocumentHtml('2026-11-22', '2026-11-28', 'final'), /100 m\/jour × 7 j/);
assert.equal(charts.at(-1).data.datasets[0].data.at(-1), 100);
// Render the real digest, retaining its displayed Saturday while counting six days.
let digestHtml = '';
Object.assign(ctx, {
    document: { getElementById: () => ({ value: '2026-W48' }) },
    geSaveDigestConfigFromDom() {}, geLoadDigestConfig: () => cfg,
    geGetWeeklyType: () => 'provisoire',
    geWeekRangeFromISOWeek: () => ({ from: '2026-11-21', to: '2026-11-27' }),
    geWeeklyTypeLabel: () => 'Rapport provisoire',
    alert: message => { throw new Error(message); }
});
ctx.window.open = () => ({ document: { open() {}, close() {}, write(html) { digestHtml = html; } } });
vm.runInContext(declaration('geGenerateWeeklyDigest', true), ctx);
ctx.window.geGenerateWeeklyDigest();
assert.match(digestHtml, /21\/11\/2026/);
assert.match(digestHtml, /600\.0 m/);
assert.doesNotMatch(digestHtml, /OLD-SATURDAY/);
assert.equal(ctx.window._lastReportShare.from, '2026-11-21');
// With no production the provisional still has an objective, without invented data.
ctx.dailyDataRecords = [];
assert.equal(ctx.geCollectPeriodReportData('2026-11-21', '2026-11-27', 'provisoire').nbDays, 0);
assert.match(ctx.buildWeeklyReportDocumentHtml('2026-11-21', '2026-11-27', 'provisoire'), /100 m\/jour × 6 j/);

// Verify the server generator's actual collector query bounds and summary.
const { generateWeeklyReport } = require('../services/weekly-report-generator');
async function checkServer(type, start, end) {
    const queries = [];
    const db = {
        all(sql, params, cb) {
            queries.push({ sql, params });
            if (sql.includes('GROUP BY machineId')) {
                const selected = records.filter(r => r.date >= params[1] && r.date <= params[2]);
                cb(null, [{ machineId: 'A', shifts: selected.length,
                    totalMeters: selected.reduce((sum, r) => sum + r.data.metersDrilled, 0),
                    totalHours: selected.length * 10 }]);
            } else cb(null, []);
        },
        get(sql, params, cb) { queries.push({ sql, params }); cb(null, null); }
    };
    const result = await generateWeeklyReport(db, 7, start, end, type);
    const dataStart = '2026-11-22';
    for (const q of queries.filter(q => /FROM (dailyDataRecords|maintenanceSchedules|invoices|payments)/.test(q.sql)
        && q.sql.includes('>= ?') && q.sql.includes('<= ?'))) {
        assert.equal(q.params[1], dataStart);
        assert.equal(q.params[2], end);
    }
    assert.equal(result.summary.weekStart, start);
    assert.equal(result.summary.dataStart, dataStart);
    assert.equal(result.summary.production.totalMeters, type === 'provisoire' ? 600 : 700);
    if (type === 'provisoire') assert.match(result.html, /dimanche → vendredi \(6 j\)/);
}
(async () => {
    await checkServer('provisoire', '2026-11-21', '2026-11-27');
    await checkServer('final', '2026-11-22', '2026-11-28');
    console.log('Weekly reports: provisional 6 days, final 7 days, PDF/PPTX, alerts and server OK');
})().catch(error => { console.error(error); process.exitCode = 1; });

// UoA sur la base des foreuses planifiées : heures de marche ÷ (foreuses planifiées × 24 h × jours − pannes).
ctx.getMonthlyTargetForDate = () => ({ metersDay: 100, rigs: 6 });
ctx.dailyDataRecords = records;
const uoaFinal = ctx.geCollectPeriodReportData('2026-11-22', '2026-11-28', 'final');
assert.equal(uoaFinal.uoaInfo.basis, 'planifiees');
assert.equal(uoaFinal.uoaInfo.days, 7);
assert.ok(Math.abs(uoaFinal.mUoa - 70 / (6 * 24 * 7 - 7) * 100) < 1e-9, 'UoA final sur 6 foreuses planifiées');
const uoaProv = ctx.geCollectPeriodReportData('2026-11-21', '2026-11-27', 'provisoire');
assert.equal(uoaProv.uoaInfo.days, 6, 'UoA provisoire sur dimanche → vendredi');
assert.ok(Math.abs(uoaProv.mUoa - 60 / (6 * 24 * 6 - 6) * 100) < 1e-9);
ctx.getMonthlyTargetForDate = () => ({ metersDay: 100 });
assert.equal(ctx.geCollectPeriodReportData('2026-11-22', '2026-11-28', 'final').mUoa, 80, 'sans foreuses planifiées : ancien calcul');
console.log('UoA basée sur les foreuses planifiées OK');

// Objectif jour par jour avec le target du mois minier de chaque jour (semaine à cheval sur deux mois).
ctx.getMonthlyTargetForDate = d => (d <= '2026-11-28' ? { ym: '2026-11', metersDay: 100 } : { ym: '2026-12', metersDay: 200 });
const g = ctx.geWeeklyGoalByMonth('2026-11-22', '2026-11-28', 'final');
assert.equal(g.total, 700);
const g2 = ctx.geWeeklyGoalByMonth('2026-11-26', '2026-12-02', 'final');
assert.equal(g2.total, 3 * 100 + 4 * 200, 'deux mois : chaque jour avec son target');
assert.equal(ctx.geWeeklyGoalLabel(g2), '100 × 3 j (2026-11) + 200 × 4 j (2026-12)');
const g3 = ctx.geWeeklyGoalByMonth('2026-11-28', '2026-12-04', 'provisoire');
assert.equal(g3.days, 6, 'provisoire : samedi exclu');
assert.equal(g3.total, 6 * 200);
ctx.getMonthlyTargetForDate = d => (d <= '2026-11-28' ? { ym: '2026-11', metersDay: 100 } : null);
assert.equal(ctx.geWeeklyGoalByMonth('2026-11-26', '2026-12-02', 'final').total, null, 'jour sans target : pas d objectif inventé');
console.log('Objectif hebdo par mois minier OK');
