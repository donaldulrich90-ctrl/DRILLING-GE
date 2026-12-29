/* GEDRILLING — anciens totaux mensuels : lecture du tableau Excel et calcul pour le rapport annuel.
 * Sans accès à la page ni au serveur : testé par scripts/test-production-history.js */
(function (root, factory) { if (typeof module === 'object' && module.exports) module.exports = factory(); else root.GeHistory = factory(); })(typeof self !== 'undefined' ? self : this, function () {
    'use strict';
    var MOIS = ['JANVIER', 'FEVRIER', 'MARS', 'AVRIL', 'MAI', 'JUIN', 'JUILLET', 'AOUT', 'SEPTEMBRE', 'OCTOBRE', 'NOVEMBRE', 'DECEMBRE'];
    function up(v) { return String(v == null ? '' : v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase(); }
    function monthOf(v) { return MOIS.indexOf(up(v)); }
    function round(n) { return Math.round(n * 1000) / 1000; }
    // DR01, DR-1 et « dr 01 » désignent la même machine.
    function norm(v) { return up(v).replace(/[^A-Z0-9]/g, '').replace(/(^|\D)0+(?=\d)/g, '$1'); }
    function number(v) {
        if (typeof v === 'number') return isFinite(v) ? v : null;
        var s = String(v == null ? '' : v).replace(/[\s\u00a0\u202f]/g, '').replace(',', '.');
        return /^-?\d+(\.\d+)?$/.test(s) ? parseFloat(s) : null;
    }
    // Durée : nombre Excel (jours) ou texte h:mm[:ss]. Au-delà de 59 minutes, le sens est ambigu : on demande.
    function duration(v) {
        if (v == null || String(v).trim() === '') return null;
        if (typeof v === 'number') return { hours: round(v * 24) };
        var m = /^(\d+):(\d+)(?::(\d+))?$/.exec(String(v).trim());
        if (!m) return { bad: true };
        var h = +m[1], mn = +m[2];
        if (mn < 60) return { hours: round(h + mn / 60) };
        return { ambiguous: true, decimal: round(h + mn / Math.pow(10, m[2].length)), minutes: round(h + mn / 60) };
    }

    // sheets : [{ name, rows: tableau de lignes }]. Un tableau = une case « MOIS », les machines à droite, un titre au-dessus.
    function parse(sheets) {
        var blocks = [];
        (sheets || []).forEach(function (sh) {
            var rows = sh.rows || [];
            rows.forEach(function (row, r) {
                (row || []).forEach(function (cell, c) { if (up(cell) === 'MOIS') { var b = readBlock(rows, r, c); if (b) { b.sheet = sh.name; blocks.push(b); } } });
            });
        });
        return blocks;
    }
    function readBlock(rows, r0, c0) {
        var head = rows[r0], machines = [], totalCol = -1, redrillCol = -1, c;
        for (c = c0 + 1; c < head.length && up(head[c]) && up(head[c]) !== 'MOIS'; c++) {
            var h = up(head[c]);
            if (h === 'TOTAL') totalCol = c; else if (h.indexOf('REFORAGE') === 0) redrillCol = c;
            else if (totalCol < 0) machines.push({ name: String(head[c]).trim(), col: c, sum: 0 });
        }
        if (!machines.length) return null;
        var title = '';
        for (var r = r0 - 1; r >= Math.max(0, r0 - 4) && !title; r--) for (c = Math.max(0, c0 - 1); c < c0 + machines.length + 3; c++) {
            var t = up((rows[r] || [])[c]); if (/METRAGE|METRE|HEURE/.test(t)) { title = String(rows[r][c]).trim(); break; }
        }
        var years = title.match(/20\d{2}/g), lines = [], totalRow = null;
        for (r = r0 + 1; r < rows.length; r++) {
            var label = (rows[r] || [])[c0];
            if (up(label) === 'TOTAL') { totalRow = rows[r]; break; }
            var mi = monthOf(label); if (mi < 0) break;
            lines.push({ month: mi, row: rows[r] });
        }
        if (!lines.length) return null;
        var b = { title: title, metric: /HEURE/.test(up(title)) ? 'hours' : 'meters', year: years ? parseInt(years[years.length - 1], 10) : null, machines: machines, cells: [], redrill: [], issues: [] };
        // Un mois placé avant JANVIER appartient à l'année d'avant.
        var jan = lines.findIndex(function (l) { return l.month === 0; });
        lines.forEach(function (l, i) {
            var off = jan > 0 && i < jan ? -1 : 0, sum = 0;
            if (off) b.issues.push({ type: 'before', month: l.month });
            machines.forEach(function (m) {
                var v = l.row[m.col]; if (v == null || String(v).trim() === '') return;
                var n = number(v);
                if (n == null || n < 0) { b.issues.push({ type: 'value', month: l.month, machine: m.name, raw: String(v) }); return; }
                sum += n; m.sum += n;
                if (n > 0) b.cells.push({ month: l.month, off: off, machine: m.name, value: n });
            });
            var shown = totalCol >= 0 ? number(l.row[totalCol]) : null;
            if (shown != null && Math.abs(shown - sum) > 0.05) b.issues.push({ type: 'rowTotal', month: l.month, shown: round(shown), sum: round(sum) });
            if (redrillCol >= 0) {
                var raw = l.row[redrillCol], d = duration(raw);
                if (d && d.bad) b.issues.push({ type: 'value', month: l.month, machine: 'REFORAGE', raw: String(raw) });
                else if (d && (d.ambiguous || d.hours > 0)) b.redrill.push(Object.assign({ month: l.month, off: off, raw: typeof raw === 'string' ? raw.trim() : '' }, d));
            }
        });
        machines.forEach(function (m) { m.sum = round(m.sum); });
        b.total = round(machines.reduce(function (t, m) { return t + m.sum; }, 0));
        var gt = totalRow && totalCol >= 0 ? number(totalRow[totalCol]) : null;
        if (gt != null && Math.abs(gt - b.total) > 0.05) b.issues.push({ type: 'total', shown: round(gt), sum: b.total });
        b.outside = round(b.cells.reduce(function (t, x) { return t + (x.off ? x.value : 0); }, 0));
        return b;
    }

    function ymOf(year, x) { return (year + (x.off || 0)) + '-' + String(x.month + 1).padStart(2, '0'); }

    /* Production d'une année, mois par mois.
     *   history : lignes du serveur ; daily : { site: { 'AAAA-MM': { machine: mètres } } } (saisies de poste)
     *   nameOf  : nom affiché d'une machine (relie DR1 du fichier à DR01 de la plateforme)
     * Un mois ne compte jamais deux fois : les saisies, sauf s'il n'y en a pas ou si le fichier est prioritaire. */
    function mergeYear(history, year, daily, nameOf) {
        nameOf = nameOf || function (n) { return n; };
        var out = { months: {}, hours: {}, repris: [], sources: [] }, hist = {};
        var month = function (ym) { return out.months[ym] = out.months[ym] || { prod: 0, repris: false, machines: {}, redrill: null }; };
        (history || []).forEach(function (h) {
            if (String(h.yearMonth).slice(0, 4) !== String(year)) return;
            var s = String(h.siteId || 0), k = s + '|' + h.yearMonth, x = hist[k] = hist[k] || { site: s, ym: h.yearMonth, machines: {}, n: 0, priority: 0, redrill: null };
            if (h.metric === 'meters') { var nm = nameOf(h.machine); x.machines[nm] = (x.machines[nm] || 0) + h.value; x.n++; if (h.priority) x.priority = 1; x.source = h.source; }
            else if (h.metric === 'redrill') x.redrill = (x.redrill || 0) + h.value;
            else if (h.metric === 'hours') { var o = out.hours[h.machine] = out.hours[h.machine] || {}; o[h.yearMonth] = (o[h.yearMonth] || 0) + h.value; }
        });
        var add = function (ym, machines) { var m = month(ym); Object.keys(machines).forEach(function (n) { m.machines[n] = (m.machines[n] || 0) + machines[n]; m.prod += machines[n]; }); return m; };
        var dailyTotal = function (s, ym) { var d = ((daily || {})[s] || {})[ym] || {}; return Object.keys(d).reduce(function (t, n) { return t + d[n]; }, 0); };
        var taken = {};
        Object.keys(hist).forEach(function (k) {
            var x = hist[k], use = x.n > 0 && (x.priority || !(dailyTotal(x.site, x.ym) > 0));
            if (use) {
                taken[k] = 1; var m = add(x.ym, x.machines); m.repris = true;
                if (out.repris.indexOf(x.ym) < 0) out.repris.push(x.ym);
                if (x.source && out.sources.indexOf(x.source) < 0) out.sources.push(x.source);
            }
            if (x.redrill != null && (use || !(dailyTotal(x.site, x.ym) > 0))) { var q = month(x.ym); q.redrill = (q.redrill || 0) + x.redrill; }
        });
        Object.keys(daily || {}).forEach(function (s) { Object.keys(daily[s]).forEach(function (ym) {
            if (ym.slice(0, 4) === String(year) && !taken[s + '|' + ym]) add(ym, daily[s][ym]);
        }); });
        out.repris.sort();
        out.total = Object.keys(out.months).reduce(function (t, k) { return t + out.months[k].prod; }, 0);
        out.machines = {};
        Object.keys(out.months).forEach(function (k) { var mm = out.months[k].machines; Object.keys(mm).forEach(function (n) { out.machines[n] = (out.machines[n] || 0) + mm[n]; }); });
        return out;
    }

    return { parse: parse, mergeYear: mergeYear, norm: norm, duration: duration, ymOf: ymOf, MOIS: MOIS };
});
