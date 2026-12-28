'use strict';
// Dictionnaires et moteur de traduction : phrases complètes, balises {n}/{*}
// identiques dans les 4 langues, données françaises jamais altérées en français.
const assert = require('node:assert/strict');
global.window = {};
global.localStorage = { getItem: () => null, setItem() {} };
require('../i18n-phrases.js');
require('../i18n.js');
const I = window.ForageI18n, P = window.FORAGE_PHRASES;
const ph = (s) => (s.match(/\{[n*]\}/g) || []).sort().join();
const seen = new Set();
for (const p of P) {
    assert.ok(p.length === 4 || p.length === 5, 'colonnes : ' + p[0]);
    assert.ok(!seen.has(p[0]), 'doublon : ' + p[0]); seen.add(p[0]);
    for (let i = 1; i < 4; i++) { assert.ok(p[i], 'vide : ' + p[0]); assert.equal(ph(p[i]), ph(p[0]), p[0]); }
}
const keys = Object.keys(I._dict.fr);
for (const l of ['en', 'zh', 'hi']) assert.deepEqual(keys.filter((k) => !I._dict[l][k]), [], 'clés manquantes ' + l);
const T = (l, s) => { I.setLocale(l); return I.translateText(s); };
assert.equal(T('fr', 'Accident mortel'), 'Accident mortel');
assert.equal(T('en', 'Accident mortel'), 'Fatal accident');
assert.equal(T('en', '  + Déclarer un incident '), '  + Report an incident ');
assert.equal(T('en', "Type d’incident *"), 'Incident type *');
assert.equal(T('en', '🎯 Plan de Forage'), '🎯 Drilling plan');
assert.equal(T('en', '3/12 tâches'), '3/12 tasks');
assert.equal(T('en', 'Déclarer un incident / accident'), 'Report an incident / accident');
assert.equal(T('en', 'Superviseur : Issa Traoré'), 'Supervisor: Issa Traoré');
assert.equal(T('zh', 'Moyenne'), 'Moyenne', 'mot à double sens : jamais traduit hors contexte');
assert.equal(T('hi', 'FOR-001 texte libre'), 'FOR-001 texte libre');
console.log('✓ test-i18n OK —', P.length, 'phrases +', keys.length, 'clés × 4 langues');
