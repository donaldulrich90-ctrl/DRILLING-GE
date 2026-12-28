// API Client pour GOOD ENGINEERS-DRILL
// Remplace localStorage par des appels API REST
//
// URL de l'API :
// - En ligne : même origine que la page (ex. https://votredomaine.com/api)
// - Fichier local (file://) ou personnalisation : localhost ou window.__FORAGE_API_URL__

function getApiBaseUrl() {
    if (typeof window === 'undefined') {
        return process.env.API_PUBLIC_URL
            ? (process.env.API_PUBLIC_URL.endsWith('/api') ? process.env.API_PUBLIC_URL : process.env.API_PUBLIC_URL + '/api')
            : 'http://localhost:3000/api';
    }
    if (window.__FORAGE_API_URL__) {
        var u = String(window.__FORAGE_API_URL__).replace(/\/$/, '');
        return u.endsWith('/api') ? u : u + '/api';
    }
    var loc = window.location;
    if (loc.protocol === 'file:') {
        return 'http://localhost:3000/api';
    }
    return loc.origin + '/api';
}

// ============================================
// HORS LIGNE — file d'attente des saisies (voir public/sw.js pour la lecture)
// ============================================
// Saisies gardées sur l'appareil sans réseau, puis renvoyées dans l'ordre :
//   - POST /daily-data (saisie journalière d'un poste) : le serveur l'enregistre
//     par (foreuse, date, poste) → renvoyer la même saisie ne crée jamais de doublon ;
//   - POST /quarry/records (carrière) : une saisie = un identifiant créé par l'appareil,
//     donc renvoyer la même ne crée jamais de doublon ;
//   - PUT /module-state/<clé> (souterrain, HSE…) : seule la dernière version est envoyée.
// Les autres actions (validation, facturation, comptes…) demandent le réseau.
const GEOffline = (function () {
    const DB = 'ged-offline';
    const QUEUEABLE = [
        { re: /^\/daily-data$/, method: 'POST' },
        { re: /^\/quarry\/records$/, method: 'POST' },
        { re: /^\/module-state\/[^/]+$/, method: 'PUT' }
    ];
    let sending = false;
    let cachedSeen = null;

    function open() {
        return new Promise((resolve, reject) => {
            const r = indexedDB.open(DB, 1);
            r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains('queue')) r.result.createObjectStore('queue', { keyPath: 'id', autoIncrement: true }); };
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
        });
    }
    async function all() {
        try {
            const d = await open();
            return await new Promise((res) => { const q = d.transaction('queue').objectStore('queue').getAll(); q.onsuccess = () => res(q.result || []); q.onerror = () => res([]); });
        } catch (e) { return []; }
    }
    async function tx(fn) {
        const d = await open();
        return new Promise((res, rej) => { const t = d.transaction('queue', 'readwrite'); fn(t.objectStore('queue')); t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
    }
    function user() {
        try { return (window.currentUser && (window.currentUser.username || window.currentUser.name)) || ''; } catch (e) { return ''; }
    }
    function groupKey(endpoint, data, entId) {
        if (endpoint === '/daily-data' && data) {
            const shift = (data.data && data.data.shift) || data.shift || '';
            return 'daily|' + entId + '|' + data.machineId + '|' + data.date + '|' + shift;
        }
        if (endpoint === '/quarry/records' && data) return 'quarry|' + entId + '|' + data.uid;
        return endpoint + '|' + entId;
    }
    let suspended = 0;
    function canQueue(endpoint, method) {
        if (suspended > 0) return false;     // synchronisation automatique : jamais mise en file
        return typeof indexedDB !== 'undefined' && QUEUEABLE.some((q) => q.method === method && q.re.test(endpoint));
    }
    // Exécute fn sans mise en file hors ligne (renvois automatiques de l'application).
    async function withoutQueue(fn) {
        suspended++;
        try { return await fn(); } finally { suspended--; }
    }
    function sameData(a, b) {
        const norm = (o) => JSON.stringify(o == null ? {} : o, Object.keys(o || {}).sort());
        try { return norm(typeof a === 'string' ? JSON.parse(a) : a) === norm(typeof b === 'string' ? JSON.parse(b) : b); } catch (e) { return false; }
    }
    async function enqueue(endpoint, method, data, entId) {
        // Carrière : le camion est déjà parti ou la production déjà faite. La saisie ne doit pas
        // être refusée au retour du réseau ; un stock négatif reste visible en rouge.
        if (endpoint === '/quarry/records') data = Object.assign({}, data, { force: true });
        const key = groupKey(endpoint, data, entId);
        const items = await all();
        const me = user();
        await tx((st) => {
            items.filter((x) => x.key === key && x.user === me).forEach((x) => st.delete(x.id)); // la nouvelle version remplace l'ancienne
            st.add({ key, endpoint, method, data, entId: entId == null ? '' : String(entId), user: me, at: new Date().toISOString(), err: '' });
        });
        render();
        if (endpoint === '/daily-data') {
            return { id: (data && data.id != null) ? data.id : -Date.now(), message: 'Enregistré sur l’appareil (hors ligne)', _offline: true };
        }
        return { ok: true, _offline: true, updatedAt: new Date().toISOString() };
    }
    function noteResponse(resp) {
        try {
            const at = resp.headers.get('X-GE-Cached-At');
            const fresh = !at || (Date.now() - new Date(at).getTime()) < 15000;
            if (!fresh) { cachedSeen = at; render(); }
        } catch (e) {}
    }

    let bar;
    function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
    function stamp(iso) { try { return new Date(iso).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } }
    function label(x) {
        if (x.endpoint === '/daily-data' && x.data) return 'Saisie ' + (x.data.date || '') + ' · ' + ((x.data.data && x.data.data.shift) || '') + ' · foreuse ' + (x.data.machineId || '');
        if (x.endpoint === '/quarry/records' && x.data) {
            const k = { front: 'front', tir: 'tir', concassage: 'concassage', stock: 'stock', pesee: 'pesée', mouvement: 'ajustement de stock' }[x.data.kind] || x.data.kind;
            const d = x.data.data || {};
            return 'Carrière · ' + k + ' ' + (d.date || d.name || d.grade || '');
        }
        return 'Module ' + decodeURIComponent(x.endpoint.replace('/module-state/', ''));
    }
    async function render() {
        if (typeof document === 'undefined' || !document.body) return;
        const items = await all();
        const me = user();
        const mine = items.filter((x) => x.user === me);
        const errs = mine.filter((x) => x.err);
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'ged-net-bar';
            bar.setAttribute('role', 'status');
            bar.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:99998;display:none;max-width:92vw;background:#1A0900;color:#fff;border:1px solid rgba(245,184,0,.7);border-radius:10px;padding:10px 14px;font:600 13px Montserrat,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.45)';
            document.body.appendChild(bar);
        }
        let html = '';
        if (!navigator.onLine) html += '<span style="color:#FF9A4D">● Hors ligne</span> — données affichées : dernières reçues' + (cachedSeen ? ' (' + esc(stamp(cachedSeen)) + ')' : '') + '. ';
        else if (cachedSeen) html += '<span style="color:#FF9A4D">● Réseau lent</span> — certaines données datent du ' + esc(stamp(cachedSeen)) + '. ';
        if (mine.length) {
            html += '<b>' + mine.length + '</b> saisie(s) en attente d’envoi' + (errs.length ? ' dont <b style="color:#ff8a8a">' + errs.length + ' refusée(s)</b>' : '') +
                ' · <a href="#" id="ged-q-show" style="color:#FFCE61">voir</a>' + (navigator.onLine ? ' · <a href="#" id="ged-q-send" style="color:#FFCE61">envoyer</a>' : '');
        }
        bar.innerHTML = html;
        bar.style.display = html ? 'block' : 'none';
        const s = document.getElementById('ged-q-send'); if (s) s.onclick = (e) => { e.preventDefault(); flush(true); };
        const v = document.getElementById('ged-q-show'); if (v) v.onclick = (e) => { e.preventDefault(); showList(mine); };
    }
    function showList(items) {
        const old = document.getElementById('ged-q-list'); if (old) old.remove();
        const box = document.createElement('div');
        box.id = 'ged-q-list';
        box.style.cssText = 'position:fixed;inset:10vh 4vw auto 4vw;max-width:680px;margin:0 auto;z-index:99999;max-height:70vh;overflow:auto;background:#1A0900;color:#fff;border:1px solid rgba(245,184,0,.7);border-radius:12px;padding:16px;font:14px Montserrat,sans-serif;box-shadow:0 20px 50px rgba(0,0,0,.6)';
        const rows = items.map((x) => '<tr><td style="padding:6px 4px">' + esc(stamp(x.at)) + '</td><td style="padding:6px 4px">' + esc(label(x)) + '</td><td style="padding:6px 4px;color:' + (x.err ? '#ff8a8a' : '#ccc') + '">' + esc(x.err || 'en attente') + '</td>' +
            '<td style="padding:6px 4px"><button data-id="' + x.id + '" style="background:none;border:1px solid #DC3545;color:#ff8a8a;border-radius:6px;padding:4px 8px;cursor:pointer">Abandonner</button></td></tr>').join('');
        box.innerHTML = '<div style="display:flex;align-items:center;margin-bottom:8px"><b style="font:700 18px Oswald,sans-serif;color:#F5B800">Saisies en attente d’envoi</b><span style="flex:1"></span><button id="ged-q-close" aria-label="Fermer" style="background:none;border:1px solid rgba(255,255,255,.3);color:#fff;border-radius:6px;padding:4px 10px;cursor:pointer">✕</button></div>' +
            (rows ? '<table style="width:100%;border-collapse:collapse;font-size:13px">' + rows + '</table>' : '<p>Aucune.</p>') +
            (items.some((x) => x.err) ? '<p><button id="ged-q-dropall" style="background:none;border:1px solid #DC3545;color:#ff8a8a;border-radius:6px;padding:6px 10px;cursor:pointer;font-weight:700">Abandonner toutes les saisies refusées</button></p>' : '') +
            '<p style="color:#ccc;font-size:12px">Elles partent automatiquement au retour du réseau, dans l’ordre. « Refusée » : le serveur l’a rejetée (poste déjà soumis ou approuvé, droits…) — corrigez en ligne ou abandonnez.</p>';
        document.body.appendChild(box);
        document.getElementById('ged-q-close').onclick = () => box.remove();
        const da = document.getElementById('ged-q-dropall');
        if (da) da.onclick = async () => {
            const errs = items.filter((x) => x.err);
            if (!confirm('Abandonner les ' + errs.length + ' saisie(s) refusée(s) ? Elles ne seront jamais envoyées.')) return;
            await tx((st) => errs.forEach((x) => st.delete(x.id)));
            box.remove(); render();
        };
        box.querySelectorAll('button[data-id]').forEach((btn) => {
            btn.onclick = async () => {
                if (!confirm('Abandonner définitivement cette saisie ? Elle ne sera jamais envoyée.')) return;
                await tx((st) => st.delete(Number(btn.getAttribute('data-id'))));
                box.remove(); render();
            };
        });
    }
    async function flush(manual) {
        if (sending || !navigator.onLine) return;
        const me = user();
        if (!me) return;
        sending = true;
        let sent = 0, dupes = 0;
        try {
            const items = (await all()).filter((x) => x.user === me && (manual || !x.err));
            for (const x of items) {
                const headers = { 'Content-Type': 'application/json' };
                if (x.entId) headers['X-Enterprise-Id'] = x.entId;
                let r;
                try {
                    r = await fetch(getApiBaseUrl() + x.endpoint, { method: x.method, credentials: 'include', headers, body: JSON.stringify(x.data || {}) });
                } catch (e) { break; }                                         // réseau reperdu
                if (r.status === 401) { x.err = 'Reconnexion nécessaire'; await tx((st) => st.put(x)); break; }
                if (r.ok) { sent++; await tx((st) => st.delete(x.id)); continue; }
                const b = await r.json().catch(() => ({}));
                if (r.status === 409 && x.endpoint === '/daily-data' && x.data) {
                    // Poste déjà soumis/approuvé : si le serveur a exactement les mêmes données,
                    // la copie gardée sur l'appareil est inutile → retirée, rien n'est perdu.
                    try {
                        const q = new URLSearchParams({ date: x.data.date, machineId: x.data.machineId });
                        const g = await fetch(getApiBaseUrl() + '/daily-data?' + q.toString(), { credentials: 'include', headers: x.entId ? { 'X-Enterprise-Id': x.entId } : {} });
                        const arr = g.ok ? await g.json() : [];
                        const list = Array.isArray(arr) ? arr : (arr.data || arr.records || []);
                        const shift = (x.data.data && x.data.data.shift) || x.data.shift || '';
                        const srv = list.find((s) => String(s.machineId) === String(x.data.machineId) && ((s.data && s.data.shift) || s.shift || '') === shift);
                        if (srv && sameData(srv.data, x.data.data)) { dupes++; await tx((st) => st.delete(x.id)); continue; }
                    } catch (e) { /* on garde la copie */ }
                }
                x.err = 'Refusée : ' + (b.error || ('HTTP ' + r.status));
                await tx((st) => st.put(x));
            }
        } finally {
            sending = false;
        }
        if (dupes && !sent) {
            await render();
            if (bar) {
                bar.innerHTML = '✓ ' + dupes + ' copie(s) déjà enregistrée(s) et validée(s) sur le serveur : retirée(s) de l’appareil.';
                bar.style.display = 'block';
            }
            return;
        }
        if (sent) {
            cachedSeen = null;
            try { window.dispatchEvent(new Event('ged-queue-sent')); } catch (e) {}
            await render();
            if (bar) {
                bar.innerHTML = '✓ ' + sent + ' saisie(s) envoyée(s) au serveur. <a href="#" id="ged-q-reload" style="color:#FFCE61">Actualiser les données</a>';
                bar.style.display = 'block';
                const a = document.getElementById('ged-q-reload');
                if (a) a.onclick = (e) => { e.preventDefault(); location.reload(); };
            }
        } else {
            render();
        }
    }
    function clearApiCache() {
        try { if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage({ type: 'clear-api' }); } catch (e) {}
    }
    if (typeof window !== 'undefined') {
        window.addEventListener('online', () => { cachedSeen = null; render(); flush(false); });
        window.addEventListener('offline', render);
        setInterval(() => flush(false), 60000);
        window.addEventListener('load', () => { render(); setTimeout(() => flush(false), 3000); });
        if ('serviceWorker' in navigator && location.protocol !== 'file:') {
            navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
        }
    }
    return { canQueue, withoutQueue, enqueue, noteResponse, flush, render, pending: async () => (await all()).filter((x) => x.user === user()).length,
        pendingItems: async (endpoint, entId) => (await all()).filter((x) => x.user === user() && x.endpoint === endpoint && x.entId === (entId == null ? '' : String(entId))), clearApiCache };
})();

// Contexte entreprise (multi-tenant) - utilisé par l'administrateur général
let currentEnterpriseId = null;

// Le JWT est désormais stocké dans un cookie httpOnly (inaccessible au JS).
// On garde un drapeau de session en localStorage pour savoir si tenter Auth.me au chargement.
let _isAuthenticated = false;
if (typeof window !== 'undefined') {
    try { _isAuthenticated = localStorage.getItem('forage_session') === '1'; } catch (e) {}
}

function setAuthToken(token) {
    const wasAuthenticated = _isAuthenticated;
    _isAuthenticated = !!token;
    if (typeof window !== 'undefined') {
        try {
            if (token) localStorage.setItem('forage_session', '1');
            else localStorage.removeItem('forage_session');
            if (typeof GEOffline !== 'undefined') GEOffline.clearApiCache();
        } catch (e) {}
    }
    // Effacer le cookie httpOnly côté serveur lors de la déconnexion
    if (!token && wasAuthenticated) {
        fetch(`${getApiBaseUrl()}/auth/logout`, { method: 'POST', credentials: 'include' }).catch(() => {});
    }
}

function getAuthToken() {
    // Retourne un sentinel truthy si une session est connue — ne jamais retourner le token réel
    return _isAuthenticated ? '__session__' : null;
}

function setEnterpriseId(id) {
    currentEnterpriseId = id;
}

function getEnterpriseId() {
    return currentEnterpriseId;
}

// Fonction utilitaire pour les requêtes (cookie httpOnly envoyé automatiquement)
async function apiRequest(endpoint, method = 'GET', data = null, enterpriseId = undefined) {
    try {
        const options = {
            method,
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' }
        };
        const entId = enterpriseId !== undefined ? enterpriseId : currentEnterpriseId;
        if (entId !== null && entId !== undefined && entId !== '') {
            options.headers['X-Enterprise-Id'] = String(entId);
        }
        if (data) {
            options.body = JSON.stringify(data);
        }
        let response;
        try {
            response = await fetch(`${getApiBaseUrl()}${endpoint}`, options);
        } catch (netErr) {
            // Pas de réseau : certaines saisies sont gardées sur l'appareil et renvoyées plus tard.
            if (method !== 'GET' && typeof GEOffline !== 'undefined' && GEOffline.canQueue(endpoint, method)) {
                return await GEOffline.enqueue(endpoint, method, data, entId);
            }
            const offErr = new Error(method === 'GET'
                ? 'Pas de connexion au serveur et donnée pas encore enregistrée sur cet appareil.'
                : 'Pas de connexion au serveur : cette action demande le réseau. Réessayez au retour de la connexion.');
            offErr.offline = true;
            throw offErr;
        }
        if (typeof GEOffline !== 'undefined') GEOffline.noteResponse(response);
        if (response.status === 401 && _isAuthenticated && endpoint !== '/auth/me') {
            setAuthToken(null);
        }
        if (!response.ok) {
            const errBody = await response.json().catch(() => ({}));
            const apiError = new Error(errBody.error || `HTTP error! status: ${response.status}`);
            apiError.status = response.status;
            apiError.details = errBody;
            throw apiError;
        }
        return await response.json();
    } catch (error) {
        console.error(`Erreur API ${method} ${endpoint}:`, error);
        throw error;
    }
}

// ============================================
// API - AUTHENTIFICATION
// ============================================
const AuthAPI = {
    login: async (username, password) => {
        const response = await fetch(`${getApiBaseUrl()}/auth/login`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(data.error || 'Identifiants incorrects');
        }
        // Le cookie httpOnly est posé par le serveur — marquer la session active côté JS
        setAuthToken(true);
        return data;
    },
    me: () => apiRequest('/auth/me', 'GET'),
    logout: () => apiRequest('/auth/logout', 'POST'),
    changePassword: (currentPassword, newPassword) =>
        apiRequest('/auth/change-password', 'POST', { currentPassword, newPassword })
};

// ============================================
// API - ENTREPRISES
// ============================================
const EnterprisesAPI = {
    getAll: () => apiRequest('/enterprises'),
    update: (id, data) => apiRequest(`/enterprises/${id}`, 'PUT', data),
    create: (data) => apiRequest('/enterprises', 'POST', data),
    remove: (id) => apiRequest(`/enterprises/${id}`, 'DELETE'),
    uploadLogo: async (id, file) => {
        const fd = new FormData();
        fd.append('logo', file);
        const res = await fetch(`${getApiBaseUrl()}/enterprises/${id}/logo`, {
            method: 'POST',
            credentials: 'include',
            body: fd
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Erreur upload logo');
        return data;
    },
    deleteLogo: (id) => apiRequest(`/enterprises/${id}/logo`, 'DELETE')
};

const EnterpriseRolePolicyAPI = {
    getMy: () => apiRequest('/enterprise-role-policy', 'GET'),
    getForEnterprise: (id) => apiRequest(`/enterprises/${id}/role-policy`, 'GET')
};

const PlanRolesAPI = {
    getDefaults: () => apiRequest('/plan-roles/defaults', 'GET')
};

const SubscriptionPlansAPI = {
    getAll: () => apiRequest('/subscription-plans', 'GET'),
    update: (plan, data) => apiRequest(`/subscription-plans/${encodeURIComponent(plan)}`, 'PUT', data)
};

// ============================================
// API - UTILISATEURS
// ============================================
const UsersAPI = {
    getAll: (opts) => {
        let url = '/users';
        if (opts && opts.enterpriseId != null && opts.enterpriseId !== '') {
            url += '?enterpriseId=' + encodeURIComponent(String(opts.enterpriseId));
        }
        return apiRequest(url, 'GET');
    },
    create: (user) => apiRequest('/users', 'POST', user),
    update: (username, user) => apiRequest(`/users/${encodeURIComponent(username)}`, 'PUT', user),
    delete: (username) => apiRequest(`/users/${encodeURIComponent(username)}`, 'DELETE')
};

// ============================================
// API - MACHINES
// ============================================
const DrillsAPI = {
    getAll: () => apiRequest('/drills'),
    create: (drill) => apiRequest('/drills', 'POST', drill),
    update: (id, drill) => apiRequest(`/drills/${id}`, 'PUT', drill),
    delete: (id) => apiRequest(`/drills/${encodeURIComponent(id)}`, 'DELETE')
};

// ============================================
// API - SITES
// ============================================
const SitesAPI = {
    getAll: (params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        return apiRequest(`/sites${queryString ? '?' + queryString : ''}`);
    },
    create: (site) => apiRequest('/sites', 'POST', site),
    update: (id, site) => apiRequest(`/sites/${id}`, 'PUT', site),
    delete: (id) => apiRequest(`/sites/${id}`, 'DELETE')
};

// ============================================
// API - CLIENTS
// ============================================
const ClientsAPI = {
    getAll: () => apiRequest('/clients'),
    create: (client) => apiRequest('/clients', 'POST', client),
    update: (id, client) => apiRequest(`/clients/${id}`, 'PUT', client),
    delete: (id) => apiRequest(`/clients/${id}`, 'DELETE')
};

// ============================================
// API - CONTRATS
// ============================================
const ContractsAPI = {
    getAll: () => apiRequest('/contracts'),
    create: (contract) => apiRequest('/contracts', 'POST', contract),
    update: (id, contract) => apiRequest(`/contracts/${id}`, 'PUT', contract),
    delete: (id) => apiRequest(`/contracts/${id}`, 'DELETE')
};

// ============================================
// API - EMPLOYEES
// ============================================
const EmployeesAPI = {
    getAll: () => apiRequest('/employees'),
    create: (employee) => apiRequest('/employees', 'POST', employee),
    update: (id, employee) => apiRequest(`/employees/${id}`, 'PUT', employee),
    delete: (id) => apiRequest(`/employees/${id}`, 'DELETE')
};

// ============================================
// API - ASSIGNMENTS
// ============================================
const AssignmentsAPI = {
    getAll: () => apiRequest('/assignments'),
    create: (assignment) => apiRequest('/assignments', 'POST', assignment),
    update: (id, assignment) => apiRequest(`/assignments/${id}`, 'PUT', assignment),
    delete: (id) => apiRequest(`/assignments/${id}`, 'DELETE')
};

// ============================================
// API - INVOICES
// ============================================
const InvoicesAPI = {
    getAll: () => apiRequest('/invoices'),
    create: (invoice) => apiRequest('/invoices', 'POST', invoice),
    update: (id, invoice) => apiRequest(`/invoices/${encodeURIComponent(String(id))}`, 'PUT', invoice),
    delete: (id) => apiRequest(`/invoices/${encodeURIComponent(id)}`, 'DELETE')
};

const PaymentsAPI = {
    getAll: (params) => {
        var q = [];
        if (params) {
            if (params.invoiceId) q.push('invoiceId=' + encodeURIComponent(params.invoiceId));
            if (params.clientId) q.push('clientId=' + encodeURIComponent(params.clientId));
            if (params.from) q.push('from=' + encodeURIComponent(params.from));
            if (params.to) q.push('to=' + encodeURIComponent(params.to));
            if (params.method) q.push('method=' + encodeURIComponent(params.method));
        }
        return apiRequest('/payments' + (q.length ? '?' + q.join('&') : ''));
    },
    getByInvoice: (invoiceId) => apiRequest('/payments/invoice/' + encodeURIComponent(invoiceId)),
    getStats: () => apiRequest('/payments/stats'),
    create: (payment) => apiRequest('/payments', 'POST', payment),
    update: (id, payment) => apiRequest('/payments/' + encodeURIComponent(id), 'PUT', payment),
    delete: (id) => apiRequest('/payments/' + encodeURIComponent(id), 'DELETE')
};

const DrillMonthBillingAPI = {
    getAll: (params) => {
        var q = '';
        if (params && params.yearMonth != null && params.yearMonth !== '') {
            q = '?yearMonth=' + encodeURIComponent(String(params.yearMonth).slice(0, 7));
        }
        return apiRequest('/drill-month-billing' + q, 'GET');
    },
    upsert: (row) => apiRequest('/drill-month-billing', 'POST', row),
    remove: (drillId, yearMonth) =>
        apiRequest(
            '/drill-month-billing/' + encodeURIComponent(String(drillId)) + '/' + encodeURIComponent(String(yearMonth).slice(0, 7)),
            'DELETE'
        )
};

// ============================================
// API - ÉTAT DE MODULE (persistance générique)
// ============================================
const ModuleStateAPI = {
    get: (key) => apiRequest('/module-state/' + encodeURIComponent(key), 'GET'),
    set: (key, data) => apiRequest('/module-state/' + encodeURIComponent(key), 'PUT', { data: data })
};

// ============================================
// API - CLÔTURE MOIS MINIER
// ============================================
const MiningMonthClosureAPI = {
    getAll: (params) => {
        var qp = [];
        if (params && params.siteId != null && params.siteId !== '') qp.push('siteId=' + encodeURIComponent(String(params.siteId)));
        if (params && params.yearMonth != null && params.yearMonth !== '') qp.push('yearMonth=' + encodeURIComponent(String(params.yearMonth).slice(0, 7)));
        return apiRequest('/mining-month-closures' + (qp.length ? '?' + qp.join('&') : ''), 'GET');
    },
    close: (row) => apiRequest('/mining-month-closures', 'POST', row),
    reopen: (siteId, yearMonth) =>
        apiRequest(
            '/mining-month-closures/' + encodeURIComponent(siteId != null && siteId !== '' ? String(siteId) : '_') + '/' + encodeURIComponent(String(yearMonth).slice(0, 7)),
            'DELETE'
        )
};

// ============================================
// API - INVENTORY
// ============================================
const InventoryAPI = {
    getAll: () => apiRequest('/inventory'),
    create: (item) => apiRequest('/inventory', 'POST', item),
    update: (id, item) => apiRequest(`/inventory/${id}`, 'PUT', item),
    delete: (id) => apiRequest(`/inventory/${id}`, 'DELETE')
};

// ============================================
// API - DAILY DATA
// ============================================
const DailyDataAPI = {
    get: (params = {}) => {
        const queryString = new URLSearchParams(params).toString();
        return apiRequest(`/daily-data${queryString ? '?' + queryString : ''}`);
    },
    save: (record) => apiRequest('/daily-data', 'POST', record),
    submit: (id) => apiRequest(`/daily-data/${encodeURIComponent(id)}/submit`, 'POST', {}),
    approve: (id, comment = '') => apiRequest(`/daily-data/${encodeURIComponent(id)}/approve`, 'POST', { comment }),
    reject: (id, comment) => apiRequest(`/daily-data/${encodeURIComponent(id)}/reject`, 'POST', { comment }),
    reopen: (id, comment = '') => apiRequest(`/daily-data/${encodeURIComponent(id)}/reopen`, 'POST', { comment }),
    /** date/dateFrom+dateTo, optionnel machineId, optionnel shift (une ligne précise) */
    removeByFilter: (params = {}) => {
        const q = new URLSearchParams();
        Object.keys(params).forEach((k) => {
            const v = params[k];
            if (v !== undefined && v !== null) q.set(k, String(v));
        });
        const qs = q.toString();
        return apiRequest(`/daily-data${qs ? '?' + qs : ''}`, 'DELETE');
    }
};

// ============================================
// API - DRILLING PLAN
// ============================================
const DrillingPlanAPI = {
    get: () => apiRequest('/drilling-plan'),
    save: (plan) => apiRequest('/drilling-plan', 'PUT', plan)
};

// Plans de forage (patterns) + photos de patterns — passent par apiRequest
// (cookie de session + en-tête entreprise gérés automatiquement).
const DrillPlansAPI = {
    list: () => apiRequest('/drill-plans'),
    full: (id) => apiRequest(`/drill-plans/${encodeURIComponent(id)}/full`)
};

const PatternPhotosAPI = {
    list: (date, siteId) => {
        let q = `/pattern-photos?date=${encodeURIComponent(date)}`;
        if (siteId !== undefined && siteId !== null && siteId !== '') q += `&siteId=${encodeURIComponent(siteId)}`;
        return apiRequest(q, 'GET');
    },
    get: (id) => apiRequest(`/pattern-photos/${encodeURIComponent(id)}`, 'GET'),
    // Dernier plan photo de la fosse avant la date donnée (ou null).
    previous: (zone, before, siteId) => {
        let q = `/pattern-photos/previous?zone=${encodeURIComponent(zone)}&before=${encodeURIComponent(before)}`;
        if (siteId !== undefined && siteId !== null && siteId !== '') q += `&siteId=${encodeURIComponent(siteId)}`;
        return apiRequest(q, 'GET');
    },
    save: (payload) => apiRequest('/pattern-photos', 'POST', payload),
    remove: (id) => apiRequest(`/pattern-photos/${encodeURIComponent(id)}`, 'DELETE')
};

// ============================================
// API - COMPANY
// ============================================
const CompanyAPI = {
    get: () => apiRequest('/company'),
    update: (company) => apiRequest('/company', 'POST', company),
    updateLogo: (logo) => apiRequest('/company/logo', 'POST', { logo })
};

const TranslateAPI = {
    run: (text, source, target, opts) => {
        const register =
            opts && (opts.register === 'standard' || opts.register === 'casual')
                ? 'standard'
                : 'professional';
        return apiRequest('/translate', 'POST', { text, source, target, register });
    }
};

const WorkerChatAPI = {
    getMessages: (sinceId) => {
        const sid = sinceId == null || sinceId === '' ? 0 : sinceId;
        return apiRequest(`/worker-chat/messages?sinceId=${encodeURIComponent(String(sid))}`, 'GET');
    },
    send: (body, toUserId) => apiRequest('/worker-chat/messages', 'POST', { body, toUserId }),
    uploadFormData: async (formData) => {
        const url = `${getApiBaseUrl()}/worker-chat/messages/upload`;
        const headers = {};
        if (currentEnterpriseId !== null && currentEnterpriseId !== undefined && currentEnterpriseId !== '') {
            headers['X-Enterprise-Id'] = String(currentEnterpriseId);
        }
        const response = await fetch(url, { method: 'POST', credentials: 'include', headers, body: formData });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP error! status: ${response.status}`);
        return data;
    }
};

const CompanyInfoAPI = {
    list: () => apiRequest('/company-info/posts', 'GET'),
    create: (payload) => apiRequest('/company-info/posts', 'POST', payload),
    remove: (id) => apiRequest(`/company-info/posts/${id}`, 'DELETE')
};

const ReportDistAPI = {
    create: (payload) => apiRequest('/report-distributions', 'POST', payload),
    mine: () => apiRequest('/report-distributions/mine', 'GET'),
    listAll: () => apiRequest('/report-distributions', 'GET'),
    remove: (id) => apiRequest(`/report-distributions/${encodeURIComponent(id)}`, 'DELETE')
};

// ============================================
// FONCTION DE CHARGEMENT COMPLET
// ============================================
async function loadAllData() {
    try {
        console.log('🔄 Chargement des données depuis l\'API...');
        
        const [
            usersData,
            drillsData,
            clientsData,
            sitesData,
            contractsData,
            employeesData,
            assignmentsData,
            invoicesData,
            inventoryData,
            companyData,
            drillMonthBillingData,
            paymentsData
        ] = await Promise.all([
            UsersAPI.getAll().catch((err) => {
                console.warn('API users:', err && err.message);
                return null;
            }),
            DrillsAPI.getAll().catch((err) => {
                console.warn('API drills:', err && err.message);
                return null;
            }),
            ClientsAPI.getAll().catch((err) => {
                console.warn('API clients:', err && err.message);
                return null;
            }),
            SitesAPI.getAll().catch((err) => {
                console.warn('API sites:', err && err.message);
                return null;
            }),
            ContractsAPI.getAll().catch((err) => {
                console.warn('API contracts:', err && err.message);
                return null;
            }),
            EmployeesAPI.getAll().catch((err) => {
                console.warn('API employees:', err && err.message);
                return null;
            }),
            AssignmentsAPI.getAll().catch((err) => {
                console.warn('API assignments:', err && err.message);
                return null;
            }),
            InvoicesAPI.getAll().catch((err) => {
                console.warn('API invoices:', err && err.message);
                return null;
            }),
            InventoryAPI.getAll().catch((err) => {
                console.warn('API inventory:', err && err.message);
                return null;
            }),
            CompanyAPI.get().catch(() => ({})),
            DrillMonthBillingAPI.getAll().catch((err) => {
                console.warn('API drill-month-billing:', err && err.message);
                return null;
            }),
            PaymentsAPI.getAll().catch((err) => {
                console.warn('API payments:', err && err.message);
                return null;
            })
        ]);
        
        return {
            users: usersData,
            drills: drillsData,
            clients: clientsData,
            sites: sitesData,
            contracts: contractsData,
            employees: employeesData,
            assignments: assignmentsData,
            invoices: invoicesData,
            inventory: inventoryData,
            companyInfo: companyData,
            drillMonthBilling: drillMonthBillingData,
            payments: paymentsData
        };
    } catch (error) {
        console.error('❌ Erreur lors du chargement des données:', error);
        throw error;
    }
}

// ============================================
// FONCTION DE SAUVEGARDE COMPLÈTE
// ============================================
async function saveAllData(data) {
    try {
        console.log('💾 Sauvegarde des données via l\'API...');
        
        // Sauvegarder chaque entité
        const promises = [];
        
        if (data.users) {
            // Pour les utilisateurs, on doit gérer individuellement
            // (création/mise à jour selon l'existence)
        }
        
        if (data.drills) {
            for (const drill of data.drills) {
                promises.push(
                    DrillsAPI.update(drill.id, drill).catch(() => 
                        DrillsAPI.create(drill).catch(console.error)
                    )
                );
            }
        }
        
        if (data.clients) {
            for (const client of data.clients) {
                promises.push(
                    ClientsAPI.update(client.id, client).catch(() => 
                        ClientsAPI.create(client).catch(console.error)
                    )
                );
            }
        }
        
        // Sites : ne jamais enchaîner create si update échoue — cela dupliquait des sites
        // (ex. plusieurs « BOMBORE ») et faisait « réapparaître » un site supprimé.
        if (data.sites) {
            for (const site of data.sites) {
                const sid = site && site.id;
                const hasServerId = sid != null && sid !== '' && !Number.isNaN(Number(sid));
                if (hasServerId) {
                    promises.push(
                        SitesAPI.update(sid, site).catch((err) => {
                            console.warn('Sync site : mise à jour ignorée id=', sid, err && err.message);
                        })
                    );
                } else {
                    promises.push(
                        SitesAPI.create(site).catch((err) => {
                            console.warn('Sync site : création ignorée', err && err.message);
                        })
                    );
                }
            }
        }
        
        if (data.contracts) {
            for (const contract of data.contracts) {
                promises.push(
                    ContractsAPI.update(contract.id, contract).catch(() => 
                        ContractsAPI.create(contract).catch(console.error)
                    )
                );
            }
        }
        
        // Employés : volontairement NON repoussés en masse ici. Chaque création /
        // modification / suppression est déjà persistée directement via
        // EmployeesAPI.create / .update / .delete (saveEmployee, removeEmployee).
        // Un push global laissait un poste à la liste périmée réécraser les
        // matricules/employés déjà à jour sur le serveur (régression constatée).

        // Assignations : ne jamais enchaîner create si update échoue — cela dupliquait des lignes pour la même foreuse.
        if (data.assignments) {
            for (const assignment of data.assignments) {
                const rid = assignment && assignment.id;
                const hasServerId = rid != null && rid !== '' && !Number.isNaN(Number(rid));
                if (hasServerId) {
                    promises.push(
                        AssignmentsAPI.update(rid, assignment).catch((err) => {
                            console.warn('Sync assignation : mise à jour ignorée id=', rid, err && err.message);
                        })
                    );
                } else {
                    promises.push(
                        AssignmentsAPI.create(assignment).catch((err) => {
                            console.warn('Sync assignation : création ignorée', err && err.message);
                        })
                    );
                }
            }
        }
        
        if (data.invoices) {
            for (const invoice of data.invoices) {
                promises.push(
                    InvoicesAPI.update(invoice.id, invoice).catch(() => 
                        InvoicesAPI.create(invoice).catch(console.error)
                    )
                );
            }
        }
        
        if (data.inventory) {
            for (const item of data.inventory) {
                promises.push(
                    InventoryAPI.update(item.id, item).catch(() => 
                        InventoryAPI.create(item).catch(console.error)
                    )
                );
            }
        }
        
        if (data.companyInfo) {
            promises.push(CompanyAPI.update(data.companyInfo).catch(console.error));
        }
        
        await Promise.all(promises);
        console.log('✅ Données sauvegardées avec succès');
    } catch (error) {
        console.error('❌ Erreur lors de la sauvegarde:', error);
        throw error;
    }
}

// ============================================
// API ALERTES
// ============================================
// Prestart (fiches pré-démarrage) — volet Santé & sécurité : résumé lu par le serveur.
const HSEPrestartAPI = {
    get: (jours) => apiRequest('/hse/prestart' + (jours ? '?jours=' + encodeURIComponent(jours) : ''), 'GET')
};

const AlertsAPI = {
    async getAll() {
        const base = getApiBaseUrl();
        const headers = { 'Content-Type': 'application/json' };
        const eid = getEnterpriseId();
        if (eid) headers['X-Enterprise-Id'] = eid;
        const resp = await fetch(`${base}/alerts`, { credentials: 'include', headers });
        if (!resp.ok) throw new Error(`Alertes : ${resp.status}`);
        return resp.json();
    }
};

// ============================================
// API RAPPORT HEBDOMADAIRE
// ============================================
function wrFetch(path, opts) {
    const base = getApiBaseUrl();
    const headers = Object.assign({ 'Content-Type': 'application/json' }, opts && opts.headers);
    const eid = getEnterpriseId();
    if (eid) headers['X-Enterprise-Id'] = eid;
    return fetch(`${base}${path}`, Object.assign({ credentials: 'include', headers }, opts));
}

const WeeklyReportAPI = {
    async getConfig() {
        const r = await wrFetch('/reports/weekly/config');
        if (!r.ok) throw new Error(`Config rapport : ${r.status}`);
        return r.json();
    },
    async saveConfig(payload) {
        const r = await wrFetch('/reports/weekly/config', { method: 'PUT', body: JSON.stringify(payload) });
        if (!r.ok) throw new Error(`Sauvegarde config : ${r.status}`);
        return r.json();
    },
    async run(weekStart, reportType) {
        const payload = {};
        if (weekStart) payload.weekStart = weekStart;
        if (reportType) payload.reportType = reportType;
        const body = JSON.stringify(payload);
        const r = await wrFetch('/reports/weekly/run', { method: 'POST', body });
        if (!r.ok) {
            const e = await r.json().catch(() => ({}));
            throw new Error(e.error || `Génération : ${r.status}`);
        }
        return r.json();
    },
    async getHistory() {
        const r = await wrFetch('/reports/weekly');
        if (!r.ok) throw new Error(`Historique : ${r.status}`);
        return r.json();
    },
    async getReportHtml(id) {
        const r = await wrFetch(`/reports/weekly/${id}`);
        if (!r.ok) throw new Error(`Rapport #${id} : ${r.status}`);
        return r.text();
    }
};

const AnalyticsAPI = {
    async getSummary(from, to) {
        const params = new URLSearchParams();
        if (from) params.set('from', from);
        if (to)   params.set('to',   to);
        const r = await wrFetch(`/analytics/summary?${params}`);
        if (!r.ok) throw new Error(`Analytics : ${r.status}`);
        return r.json();
    }
};

// Stock multi-sites : Bureau central (Ouagadougou) + Magasins de chantier,
// transferts bureau → site, demandes de réapprovisionnement site → bureau.
const StockLocationsAPI = {
    async list()         { const r = await wrFetch('/stock-locations'); if (!r.ok) throw new Error('Locations : ' + r.status); return r.json(); },
    async create(data)   { const r = await wrFetch('/stock-locations', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(data) }); if (!r.ok) throw new Error('Création location : ' + r.status); return r.json(); },
    async update(id, d)  { const r = await wrFetch('/stock-locations/' + id, { method: 'PUT', headers: {'Content-Type':'application/json'}, body: JSON.stringify(d) }); if (!r.ok) throw new Error('MAJ location : ' + r.status); return r.json(); },
    async remove(id)     { const r = await wrFetch('/stock-locations/' + id, { method: 'DELETE' }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Suppression location : ' + r.status); } return r.json(); }
};
const StockTransfersAPI = {
    async list()         { const r = await wrFetch('/stock-transfers'); if (!r.ok) throw new Error('Transferts : ' + r.status); return r.json(); },
    async get(id)        { const r = await wrFetch('/stock-transfers/' + id); if (!r.ok) throw new Error('Transfert : ' + r.status); return r.json(); },
    async create(data)   { const r = await wrFetch('/stock-transfers', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(data) }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Création transfert : ' + r.status); } return r.json(); },
    async send(id)       { const r = await wrFetch('/stock-transfers/' + id + '/send', { method: 'POST' }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Envoi : ' + r.status); } return r.json(); },
    async receive(id)    { const r = await wrFetch('/stock-transfers/' + id + '/receive', { method: 'POST' }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Réception : ' + r.status); } return r.json(); },
    async remove(id)     { const r = await wrFetch('/stock-transfers/' + id, { method: 'DELETE' }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Suppression : ' + r.status); } return r.json(); }
};
const StockConsumptionAPI = {
    async monthlyForClient(clientId, month) {
        const q = new URLSearchParams({ clientId: String(clientId), month: String(month) });
        const r = await wrFetch('/invoices/monthly-stock-consumption?' + q.toString());
        if (!r.ok) throw new Error('Consommation mensuelle : ' + r.status);
        return r.json();
    }
};
// Programme de poste : organisation du shift (date × shift × site)
// avec tâches par opérateur, suivi d'avancement par le superviseur.
const ShiftProgramsAPI = {
    async list(filters) {
        const q = new URLSearchParams();
        if (filters) { for (const [k, v] of Object.entries(filters)) if (v != null && v !== '') q.set(k, String(v)); }
        const r = await wrFetch('/shift-programs' + (q.toString() ? '?' + q.toString() : ''));
        if (!r.ok) throw new Error('Programmes : ' + r.status);
        return r.json();
    },
    async get(id)         { const r = await wrFetch('/shift-programs/' + id); if (!r.ok) throw new Error('Programme : ' + r.status); return r.json(); },
    async create(data)    { const r = await wrFetch('/shift-programs', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(data) }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Création : ' + r.status); } return r.json(); },
    async update(id, d)   { const r = await wrFetch('/shift-programs/' + id, { method: 'PUT', headers: {'Content-Type':'application/json'}, body: JSON.stringify(d) }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'MAJ : ' + r.status); } return r.json(); },
    async remove(id)      { const r = await wrFetch('/shift-programs/' + id, { method: 'DELETE' }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Suppression : ' + r.status); } return r.json(); },
    async publish(id)     { const r = await wrFetch('/shift-programs/' + id + '/publish', { method: 'POST' }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Publication : ' + r.status); } return r.json(); },
    async close(id)       { const r = await wrFetch('/shift-programs/' + id + '/close', { method: 'POST' }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Clôture : ' + r.status); } return r.json(); },
    async addTask(id, t)  { const r = await wrFetch('/shift-programs/' + id + '/tasks', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(t) }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Ajout tâche : ' + r.status); } return r.json(); },
    async updateTask(id, taskId, t) { const r = await wrFetch('/shift-programs/' + id + '/tasks/' + taskId, { method: 'PUT', headers: {'Content-Type':'application/json'}, body: JSON.stringify(t) }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'MAJ tâche : ' + r.status); } return r.json(); },
    async removeTask(id, taskId) { const r = await wrFetch('/shift-programs/' + id + '/tasks/' + taskId, { method: 'DELETE' }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Suppression tâche : ' + r.status); } return r.json(); },
    async copyFrom(sourceId, targetDate, targetShift, targetSiteId) {
        const r = await wrFetch('/shift-programs/copy-from', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ sourceId, targetDate, targetShift, targetSiteId }) });
        if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Copie : ' + r.status); }
        return r.json();
    }
};

const StockReplenishmentAPI = {
    async list()         { const r = await wrFetch('/stock-replenishment-requests'); if (!r.ok) throw new Error('Demandes : ' + r.status); return r.json(); },
    async get(id)        { const r = await wrFetch('/stock-replenishment-requests/' + id); if (!r.ok) throw new Error('Demande : ' + r.status); return r.json(); },
    async create(data)   { const r = await wrFetch('/stock-replenishment-requests', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(data) }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Création demande : ' + r.status); } return r.json(); },
    async decide(id, d)  { const r = await wrFetch('/stock-replenishment-requests/' + id + '/decide', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(d) }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Décision : ' + r.status); } return r.json(); },
    async remove(id)     { const r = await wrFetch('/stock-replenishment-requests/' + id, { method: 'DELETE' }); if (!r.ok) { const b = await r.json().catch(()=>({})); throw new Error(b.error || 'Suppression : ' + r.status); } return r.json(); }
};

// Exporter pour utilisation globale
if (typeof window !== 'undefined') {
    window.API = {
        getBaseUrl: () => getApiBaseUrl(),
        setAuthToken,
        getAuthToken,
        Auth: AuthAPI,
        logout: AuthAPI.logout,
        Enterprises: EnterprisesAPI,
        EnterpriseRolePolicy: EnterpriseRolePolicyAPI,
        PlanRoles: PlanRolesAPI,
        SubscriptionPlans: SubscriptionPlansAPI,
        setEnterpriseId,
        getEnterpriseId,
        Users: UsersAPI,
        Drills: DrillsAPI,
        Clients: ClientsAPI,
        Sites: SitesAPI,
        Contracts: ContractsAPI,
        Employees: EmployeesAPI,
        Assignments: AssignmentsAPI,
        Invoices: InvoicesAPI,
        Payments: PaymentsAPI,
        DrillMonthBilling: DrillMonthBillingAPI,
        MiningMonthClosure: MiningMonthClosureAPI,
        ModuleState: ModuleStateAPI,
        Offline: GEOffline,
        Inventory: InventoryAPI,
        DailyData: DailyDataAPI,
        DrillingPlan: DrillingPlanAPI,
        Company: CompanyAPI,
        DrillPlans: DrillPlansAPI,
        PatternPhotos: PatternPhotosAPI,
        Translate: TranslateAPI,
        WorkerChat: WorkerChatAPI,
        CompanyInfo: CompanyInfoAPI,
        ReportDist: ReportDistAPI,
        Alerts: AlertsAPI,
        HSEPrestart: HSEPrestartAPI,
        WeeklyReport: WeeklyReportAPI,
        Analytics: AnalyticsAPI,
        StockLocations: StockLocationsAPI,
        StockTransfers: StockTransfersAPI,
        StockReplenishment: StockReplenishmentAPI,
        StockConsumption: StockConsumptionAPI,
        ShiftPrograms: ShiftProgramsAPI,
        loadAllData,
        saveAllData
    };
}
