/* GEDRILLING — fonctionnement hors ligne (service worker, portée « / »).
 *
 * - L'application (page, scripts, styles, Tailwind CDN) est gardée sur l'appareil :
 *   elle s'ouvre même sans réseau.
 * - Chaque réponse de lecture de l'API (GET /api/...) est gardée, par entreprise.
 *   Sans réseau (ou après 10 s sur réseau lent), la dernière réponse reçue est
 *   servie avec l'en-tête X-GE-Cached-At (la page affiche « hors ligne »).
 * - Les ENVOIS (saisies) ne passent pas ici : api-client.js les garde dans une
 *   file sur l'appareil et les renvoie au retour du réseau.
 * Jamais gardé : connexion/déconnexion, sauvegardes, fichiers téléchargés.
 */
const VERSION = 'ged-v10';
const SHELL_CACHE = VERSION + '-shell';
const API_CACHE = 'ged-api';
const TIMEOUT_MS = 10000;
const SHELL = ['/', '/api-client.js', '/i18n-phrases.js', '/i18n.js', '/monthly-history.js', '/vendor/tailwind.css', '/vendor/chart.umd.min.js',
  '/gedrilling-platform-theme.css', '/ge-logo.png', '/logo-good-engineers.png', '/manifest.webmanifest', '/ged-icon-192.png'];
const CDN = ['https://cdn.tailwindcss.com'];
const API_NO_CACHE = [/^\/api\/auth\/(login|logout|change-password)/, /^\/api\/backups?/, /\/download/, /\/export/];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(SHELL_CACHE);
    for (const u of SHELL) { try { await c.add(new Request(u, { cache: 'reload' })); } catch (err) { /* fichier absent : ignoré */ } }
    for (const u of CDN) { try { await c.put(u, await fetch(u, { mode: 'no-cors' })); } catch (err) { /* hors ligne */ } }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.endsWith('-shell') && k !== SHELL_CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

function timeout(ms) { return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)); }

function apiKey(req) {
  const ent = req.headers.get('X-Enterprise-Id') || '';
  const u = new URL(req.url);
  u.searchParams.set('__ent', ent);
  return u.toString();
}

async function withStamp(resp) {
  const headers = new Headers(resp.headers);
  headers.set('X-GE-Cached-At', new Date().toISOString());
  return new Response(await resp.clone().blob(), { status: resp.status, statusText: resp.statusText, headers });
}

async function handleApi(req) {
  const url = new URL(req.url);
  if (API_NO_CACHE.some((re) => re.test(url.pathname))) return fetch(req);
  const cache = await caches.open(API_CACHE);
  const key = apiKey(req);
  const cached = await cache.match(key);
  const net = fetch(req).then(async (r) => {
    const ct = r.headers.get('content-type') || '';
    if (r.ok && ct.includes('application/json')) await cache.put(key, await withStamp(r.clone()));
    if (r.status === 401) await caches.delete(API_CACHE);       // session terminée : on n'expose plus rien
    return r;
  });
  try {
    return cached ? await Promise.race([net, timeout(TIMEOUT_MS)]) : await net;
  } catch (err) {
    if (cached) return cached;
    return new Response(JSON.stringify({ error: 'Hors ligne : donnée pas encore disponible sur cet appareil.', offline: true }),
      { status: 503, headers: { 'Content-Type': 'application/json', 'X-GE-Offline': '1' } });
  }
}

async function handleShell(req) {
  const c = await caches.open(SHELL_CACHE);
  const url = new URL(req.url);
  const key = (req.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/plateforme-forage.html')) ? '/' : req;
  const cached = await c.match(key, { ignoreSearch: req.mode === 'navigate' });
  const net = fetch(req).then((r) => { if (r.ok && r.type === 'basic') c.put(key, r.clone()); return r; });
  try {
    return cached ? await Promise.race([net, timeout(TIMEOUT_MS)]) : await net;
  } catch (err) {
    if (cached) return cached;
    throw err;
  }
}

async function handleCdn(req) {
  const c = await caches.open(SHELL_CACHE);
  const cached = await c.match(req.url);
  const net = fetch(req).then((r) => { c.put(req.url, r.clone()); return r; }).catch(() => null);
  return cached || (await net) || new Response('', { status: 504 });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) {
    if (CDN.some((c) => req.url.startsWith(c)) || url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') e.respondWith(handleCdn(req));
    return;
  }
  if (url.pathname.startsWith('/api/')) { e.respondWith(handleApi(req)); return; }
  if (url.pathname.startsWith('/uploads/')) return;
  if (req.mode === 'navigate' && !(url.pathname === '/' || url.pathname === '/plateforme-forage.html')) return;
  e.respondWith(handleShell(req));
});

self.addEventListener('message', (e) => {
  const m = e.data || {};
  if (m.type === 'clear-api') e.waitUntil(caches.delete(API_CACHE));
});
