// Test de la file hors ligne de api-client.js (sans navigateur : IndexedDB et fetch simulés).
// node scripts/test-offline-queue.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

// --- IndexedDB minimal en mémoire ---
function makeIDB() {
  const stores = {};
  function store(name) {
    const s = stores[name] || (stores[name] = { rows: new Map(), next: 1 });
    return s;
  }
  return {
    open() {
      const req = {};
      setTimeout(() => {
        const db = {
          objectStoreNames: { contains: (n) => !!stores[n] },
          createObjectStore: (n) => store(n),
          transaction(name) {
            const t = {};
            const s = store(name);
            const req2 = (fn) => { const r = {}; setTimeout(() => { r.result = fn(); r.onsuccess && r.onsuccess(); }, 0); return r; };
            t.objectStore = () => ({
              getAll: () => req2(() => Array.from(s.rows.values()).map((x) => JSON.parse(JSON.stringify(x)))),
              add: (v) => { const id = s.next++; s.rows.set(id, Object.assign({}, v, { id })); },
              put: (v) => { s.rows.set(v.id, JSON.parse(JSON.stringify(v))); },
              delete: (id) => { s.rows.delete(id); }
            });
            setTimeout(() => t.oncomplete && t.oncomplete(), 5);
            return t;
          }
        };
        req.result = db;
        if (!stores.queue) req.onupgradeneeded && req.onupgradeneeded();
        req.onsuccess && req.onsuccess();
      }, 0);
      return req;
    }
  };
}

const src = fs.readFileSync(path.join(__dirname, '..', 'api-client.js'), 'utf8');
let online = false;
let serverReplies = [];
const calls = [];
const listeners = {};
const window = {
  location: { origin: 'https://ged.test', protocol: 'https:' },
  currentUser: { username: 'chef' },
  addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); }
};
const ctx = {
  window, console: { log() {}, warn() {}, error() {} }, setTimeout, setInterval: () => 0, URLSearchParams, JSON, Date, Promise, Math,
  navigator: { get onLine() { return online; } },
  indexedDB: makeIDB(),
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  confirm: () => true, location: { reload() {} },
  fetch: async (url, opts) => {
    calls.push({ url, opts });
    if (!online) throw new TypeError('Failed to fetch');
    const r = serverReplies.shift() || { status: 200, body: { id: 42 } };
    return { ok: r.status < 400, status: r.status, url, headers: { get: () => null }, json: async () => r.body };
  }
};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(src + '\n;globalThis.__api = { apiRequest, GEOffline, setEnterpriseId };', ctx);
const { apiRequest, GEOffline, setEnterpriseId } = ctx.__api;

(async () => {
  setEnterpriseId(3);
  // 1. Saisie journalière hors ligne : gardée, réponse synthétique avec id temporaire
  const rec = { date: '2026-12-01', machineId: 'D07', data: { shift: 'Jour', metersDrilled: 80 } };
  const r1 = await apiRequest('/daily-data', 'POST', rec);
  assert.ok(r1._offline && r1.id < 0, 'id temporaire négatif');
  // 2. Nouvelle version du même poste : remplace la précédente (pas deux envois)
  await apiRequest('/daily-data', 'POST', Object.assign({}, rec, { data: { shift: 'Jour', metersDrilled: 95 } }));
  // 3. Autre poste + module HSE (2 versions → 1)
  await apiRequest('/daily-data', 'POST', { date: '2026-12-01', machineId: 'D07', data: { shift: 'Nuit', metersDrilled: 60 } });
  await apiRequest('/module-state/hse', 'PUT', { data: { v: 1 } });
  const r5 = await apiRequest('/module-state/hse', 'PUT', { data: { v: 2 } });
  assert.ok(r5._offline && r5.ok);
  assert.strictEqual(await GEOffline.pending(), 3, '3 saisies en attente');
  // 4. Action non autorisée hors ligne : erreur claire, rien en file
  await assert.rejects(() => apiRequest('/daily-data/5/submit', 'POST', {}), (e) => e.offline === true);
  await assert.rejects(() => apiRequest('/invoices', 'POST', { a: 1 }), (e) => e.offline === true);
  assert.strictEqual(await GEOffline.pending(), 3);
  // 5. Retour du réseau : envoi dans l'ordre ; le 2e est refusé (409), les autres partent
  online = true;
  calls.length = 0;
  // 409 → lecture du serveur : données différentes (ici absentes) → la copie reste en erreur
  serverReplies = [{ status: 200, body: { id: 11 } }, { status: 409, body: { error: 'Poste soumis' } }, { status: 200, body: [] }, { status: 200, body: { ok: true } }];
  await GEOffline.flush(false);
  assert.strictEqual(calls.length, 4, '3 envois + 1 lecture');
  const b0 = JSON.parse(calls[0].opts.body);
  assert.strictEqual(b0.data.metersDrilled, 95, 'la dernière version du poste est envoyée');
  assert.strictEqual(calls[0].opts.headers['X-Enterprise-Id'], '3', 'entreprise conservée');
  assert.strictEqual(JSON.parse(calls[3].opts.body).data.v, 2, 'dernière version du module');
  assert.strictEqual(await GEOffline.pending(), 1, 'la saisie refusée reste visible');
  // 6. Envoi automatique : la saisie en erreur n'est pas renvoyée en boucle
  calls.length = 0;
  await GEOffline.flush(false);
  assert.strictEqual(calls.length, 0);
  // 7. Session expirée : on s'arrête, rien n'est perdu
  online = false;
  await apiRequest('/module-state/ug', 'PUT', { data: { x: 1 } });
  online = true;
  serverReplies = [{ status: 401, body: {} }];
  calls.length = 0;
  await GEOffline.flush(true);
  assert.strictEqual(await GEOffline.pending(), 2);
  // 8. Un autre utilisateur sur le même appareil n'envoie pas les saisies du premier
  window.currentUser = { username: 'autre' };
  calls.length = 0;
  await GEOffline.flush(true);
  assert.strictEqual(calls.length, 0);
  // 8b. 409 sur un poste déjà validé avec EXACTEMENT les mêmes données → copie retirée
  window.currentUser = { username: 'chef' };
  online = false;
  const same = { date: '2026-11-30', machineId: 'D09', data: { shift: 'day', metersDrilled: 137.5 } };
  await apiRequest('/daily-data', 'POST', same);
  const n0 = await GEOffline.pending();
  online = true;
  serverReplies = [{ status: 409, body: { error: 'Poste approuvé' } }, { status: 200, body: [{ machineId: 'D09', date: '2026-11-30', data: { metersDrilled: 137.5, shift: 'day' }, workflowStatus: 'approved' }] }];
  calls.length = 0;
  await GEOffline.flush(false);   // envoi automatique : les éléments déjà en erreur ne sont pas renvoyés
  assert.strictEqual(calls.length, 2, 'envoi + lecture du serveur');
  assert.strictEqual(await GEOffline.pending(), n0 - 1, 'copie identique retirée');
  // 9. Synchronisation automatique : pas de mise en file
  window.currentUser = { username: 'chef' };
  online = false;
  const before = await GEOffline.pending();
  await assert.rejects(() => GEOffline.withoutQueue(() => apiRequest('/daily-data', 'POST', rec)), (e) => e.offline === true);
  assert.strictEqual(await GEOffline.pending(), before, 'rien mis en file pendant la synchro automatique');
  console.log('✅ File hors ligne : OK');
})().catch((e) => { console.error('❌', e); process.exit(1); });
