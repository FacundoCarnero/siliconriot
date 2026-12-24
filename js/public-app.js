// ============================================================
// Public App — Silicon Riot
// Módulo ligero para el cliente público.
// Escucha en tiempo real site_config/general y expone
// funciones para guardar VIP Passes en Firestore.
// ============================================================

import { db } from './firebase-config.js';
import {
  doc,
  onSnapshot,
  collection,
  addDoc,
  serverTimestamp,
  query,
  orderBy,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

// ─── Referencias Firestore ─────────────────────────────────
const SITE_CONFIG_REF = doc(db, 'site_config', 'public');
const VIP_COLLECTION = collection(db, 'vip_passes');
const DEDICATIONS_COLLECTION = collection(db, 'dedications');
const FAN_WALL_COLLECTION = collection(db, 'fan_wall');
const ALBUMS_COLLECTION = collection(db, 'albums');

// ─── Mapeo campo Firestore → elemento DOM ──────────────────
const FIELD_TO_EL = [
  { key: 'announcement',   el: () => document.getElementById('siteAnnouncement'),              apply: (el, v) => { el.textContent = v; el.style.display = v ? '' : 'none'; } },
  { key: 'heroTagline',    el: () => document.querySelector('[data-fb="heroTagline"]'),        apply: (el, v) => { el.textContent = v; } },
  { key: 'heroDescription',el: () => document.querySelector('[data-fb="heroDescription"]'),    apply: (el, v) => { el.textContent = v; } },
  { key: 'ctaText',        el: () => document.querySelector('[data-fb="ctaText"]'),            apply: (el, v) => { el.innerHTML = v ? `<i class="fa-solid fa-play"></i> ${v}` : el.innerHTML; } },
  { key: 'footerText',     el: () => document.querySelector('[data-fb="footerText"]'),         apply: (el, v) => { el.textContent = v; } },
  { key: 'spotifyUrl',     el: () => document.querySelectorAll('[data-firebase-spotify]'),     apply: (els, v) => { if (v) els.forEach((link) => { link.href = v; }); } },
  { key: 'instagramUrl',   el: () => document.querySelectorAll('[data-fb="instagramUrl"]'),    apply: (els, v) => { if (v) els.forEach((link) => { link.href = v; }); } },
  { key: 'youtubeUrl',     el: () => document.querySelectorAll('[data-fb="youtubeUrl"]'),      apply: (els, v) => { if (v) els.forEach((link) => { link.href = v; }); } },
  { key: 'beaconsUrl',     el: () => document.querySelectorAll('[data-fb="beaconsUrl"]'),      apply: (els, v) => { if (v) els.forEach((link) => { link.href = v; }); } },
  { key: 'appleMusicUrl',  el: () => document.querySelectorAll('[data-fb="appleMusicUrl"]'),   apply: (els, v) => { if (v) els.forEach((link) => { link.href = v; }); } },
  { key: 'amazonMusicUrl', el: () => document.querySelectorAll('[data-fb="amazonMusicUrl"]'),  apply: (els, v) => { if (v) els.forEach((link) => { link.href = v; }); } },
  { key: 'youtubeMusicUrl',el: () => document.querySelectorAll('[data-fb="youtubeMusicUrl"]'), apply: (els, v) => { if (v) els.forEach((link) => { link.href = v; }); } },
];

// ─── 1. Listener de site_config/general ────────────────────
// Escucha cambios en vivo y actualiza la UI.
onSnapshot(
  SITE_CONFIG_REF,
  (snapshot) => {
    if (!snapshot.exists()) return;
    const data = snapshot.data();

    FIELD_TO_EL.forEach(({ key, el, apply }) => {
      const target = el();
      if (!target) return;
      const value = data[key];
      if (value !== undefined && value !== null) {
        apply(target, String(value).trim());
      }
    });

    // updatedAt — opcional, para debug
    const tsEl = document.getElementById('configUpdatedAt');
    if (tsEl && data.updatedAt?.toDate) {
      tsEl.textContent = data.updatedAt.toDate().toLocaleString();
    }
  },
  (error) => {
    console.warn('Firestore snapshot error (site_config):', error);
  }
);

// ─── 2. Guardar VIP Pass en Firestore ──────────────────────
// Expuesta al scope global para que el código inline
// de index.html pueda llamarla sin ser module.

/**
 * Guarda un VIP Pass generado en Firestore.
 * @param {string} name  - Nombre o alias del titular
 * @param {string} passId - ID único del pase (SR-YYYYMMDD-XXXX)
 * @returns {Promise<string|null>} ID del documento o null si falla
 */
async function saveVIPPassToFirestore(name, passId) {
  try {
    const docRef = await addDoc(VIP_COLLECTION, {
      name: name.trim().toUpperCase(),
      passId,
      createdAt: serverTimestamp(),
      source: 'web-public',
    });
    return docRef.id;
  } catch (err) {
    console.warn('Firebase saveVIPPass error:', err);
    return null;
  }
}

// ─── 3. Dedications — submit con verificación por mail ────
// Expuesta al scope global para que el código inline
// de index.html pueda llamarla sin ser module.

// Worker (Cloudflare) que envía el mail de verificación via Resend.
const WORKER_URL = 'https://siliconriot-verify.ramusito.workers.dev/';

/**
 * Saves a dedication (status 'sin_verificar') and asks the Worker to
 * send the verification email. The Worker creates the token, so this
 * browser never sees it: only the inbox owner can confirm.
 * @param {string} displayName - Nombre para el ticker/admin: "ADRIAN T."
 * @param {string} firstName   - Primer nombre, para el saludo del mail
 * @param {string} message     - Frase o idea para la canción (opcional)
 * @param {string} email       - Mail del fan (solo para confirmar)
 * @returns {Promise<{ok:boolean, docId?:string, error?:string}>}
 */
async function submitDedication(displayName, firstName, message, email) {
  const emailClean = email.trim().toLowerCase();
  const nameClean = displayName.trim().toUpperCase();
  const messageClean = message.trim();

  try {
    // Fields and limits must match firestore.rules.
    const docRef = await addDoc(DEDICATIONS_COLLECTION, {
      name: nameClean,
      message: messageClean,
      email: emailClean,
      status: 'sin_verificar',
      createdAt: serverTimestamp(),
      source: 'web-public',
    });

    const res = await fetch(WORKER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: emailClean,
        docId: docRef.id,
        firstName: firstName.trim(),
        displayName: nameClean,
        message: messageClean,
      }),
    });

    if (res.status === 429) {
      return { ok: false, docId: docRef.id, error: 'Too many attempts. Try again later.' };
    }
    if (!res.ok) {
      console.warn('[PublicApp] Worker mail error:', res.status, await res.text().catch(() => ''));
      return { ok: false, docId: docRef.id, error: 'Could not send the confirmation email.' };
    }

    return { ok: true, docId: docRef.id };
  } catch (err) {
    console.warn('Firebase submitDedication error:', err);
    return { ok: false, error: 'Error sending. Try again.' };
  }
}

// ─── 3a. Visitor counter (once per browser session) ─────────
// Tracks a visit through the same Cloudflare Worker used for the
// verification email. The sessionStorage guard ensures exactly one
// `/visit` call per browser session; failures are silent and never
// block the page.

const VISIT_COUNTED_KEY = 'sr_visit_counted';

function trackVisitorVisit() {
  try {
    if (sessionStorage.getItem(VISIT_COUNTED_KEY)) return;
    sessionStorage.setItem(VISIT_COUNTED_KEY, '1');
  } catch {
    return;
  }

  fetch(WORKER_URL + 'visit').catch(() => {
    // Silent: the counter is best-effort, never blocking.
  });
}

trackVisitorVisit();

// ─── 3b. Fan Wall Ticker ────────────────────────────────────
// Muestra las ideas/frases que mandaron los fans (solo las
// verificadas por email) en un banner deslizante.
// Lee la colección pública fan_wall (sin email, sin auth).

function escTicker(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

const STATUS_META = {
  'pendiente':      { label: 'PENDING',        cls: 'pending' },
  'en produccion':  { label: 'IN PRODUCTION',  cls: 'in-production' },
  'publicado':      { label: 'PUBLISHED',      cls: 'published' },
};

// Dedications de ejemplo — solo decorativas (no viven en Firestore).
// Se mezclan con las reales para que el Fan Wall se vea vivo.
const SAMPLE_DEDICATIONS = [
  { label: 'ADRIAN T.: A laser sunset over the city',    status: 'pendiente' },
  { label: 'CAROLINA M.: Synthesizers at 3am',           status: 'pendiente' },
  { label: 'DANIEL R.: The ghost in the machine',        status: 'publicado' },
  { label: 'SOFIA L.: Chrome hearts and neon rain',      status: 'en produccion' },
  { label: 'MARCUS K.: Fade to the final frontier',      status: 'publicado' },
  { label: 'ISABEL C.: Drive through a storm of pixels', status: 'en produccion' },
  { label: 'TOMAS G.: The radio speaks my name',         status: 'publicado' },
];

function statusBadge(status) {
  const meta = STATUS_META[status];
  if (!meta) return '';
  return `<span class="dedication-status ${meta.cls}">${meta.label}</span>`;
}

function renderTicker(items) {
  const ticker = document.getElementById('dedicationTicker');
  const track  = document.getElementById('dedicationTrack');
  if (!ticker || !track) return;

  // Mezcla: ejemplos decorativos + dedications reales.
  // Los ejemplos van primeros; si hay reales, se intercalan detrás.
  const mixed = [...SAMPLE_DEDICATIONS, ...items];

  const html = mixed
    .map((item) => {
      const { label, status } = item;
      const idx = label.indexOf(': ');
      if (idx === -1) return `<span class="dedication-item"><strong>${escTicker(label)}</strong>${statusBadge(status)}</span>`;
      const name = label.slice(0, idx);
      const msg  = label.slice(idx + 2);
      return `<span class="dedication-item"><strong>${escTicker(name)}</strong>: ${escTicker(msg)}${statusBadge(status)}</span>`;
    })
    .join('');

  // Duplicado para que el loop translateX(-50%) sea continuo.
  // La etiqueta fija "// YOUR IDEAS" vive en el HTML, no acá.
  track.innerHTML = html + '<span style="display:inline-block;width:3rem;"></span>' + html;
  ticker.classList.add('active');
}

// Render inicial: muestra los ejemplos decorativos de inmediato,
// sin esperar a Firestore. Cuando llegan las reales, se mezclan.
renderTicker([]);

onSnapshot(
  FAN_WALL_COLLECTION,
  (snapshot) => {
    const items = [];
    snapshot.forEach((docSnap) => {
      const d = docSnap.data();
      if (d.status === 'sin_verificar') return; // ocultar no verificadas
      if (!d.name) return;
      const label = d.message && String(d.message).trim()
        ? d.name + ': ' + String(d.message).trim()
        : d.name;
      items.push({ label, status: d.status || 'pendiente' });
    });
    renderTicker(items);
  },
  (err) => { console.warn('[PublicApp] Fan wall ticker error:', err); }
);

// ─── 3c. Albums — carga para el player público ──────────────
// Lee la colección pública `albums` ordenada por `order`, la
// normaliza al shape del player (`name`, `cover`, `tracks[]`
// con `title`, `duration`, `yt`, `inspiredBy`) y la entrega al
// script inline del player vía callback/global. Si la lectura
// falla o devuelve cero álbumes, el player conserva su fallback
// hardcodeado (los callbacks simplemente no se invocan).

let albumsReady = false;
let lastAlbums = null;
const albumsReadyCallbacks = [];

/**
 * Registra un callback que recibe los álbumes normalizados.
 * Si los álbumes ya cargaron, el callback se invoca de inmediato.
 * @param {(albums: Array<object>) => void} cb
 */
function onPublicAlbumsReady(cb) {
  if (albumsReady) {
    try { cb(lastAlbums); } catch (err) { console.warn('[PublicApp] albums callback error:', err); }
    return;
  }
  albumsReadyCallbacks.push(cb);
}

function deliverPublicAlbums(albums) {
  albumsReady = true;
  lastAlbums = albums;
  albumsReadyCallbacks.splice(0).forEach((cb) => {
    try { cb(albums); } catch (err) { console.warn('[PublicApp] albums callback error:', err); }
  });
  // Puente directo al player inline (definido en index.html):
  // reemplaza el fallback hardcodeado solo con datos no vacíos.
  if (typeof window.__setPublicAlbums === 'function') {
    try { window.__setPublicAlbums(albums); } catch (err) {
      console.warn('[PublicApp] __setPublicAlbums error:', err);
    }
  }
}

/**
 * Normaliza los créditos de un track a un array único de nombres.
 * La fuente primaria es `inspiredBy` (array de fan names). Si el campo
 * no existe, se acepta el legacy `collab` (string) por compatibilidad.
 * @param {object} t - Track de Firestore
 * @returns {string[]} Nombres únicos, sin vacíos
 */
function normalizeInspiredBy(t) {
  if (!t) return [];
  if (Array.isArray(t.inspiredBy)) {
    return [...new Set(t.inspiredBy.map((n) => String(n).trim()).filter(Boolean))];
  }
  if (typeof t.collab === 'string' && String(t.collab).trim()) {
    return [String(t.collab).trim()];
  }
  return [];
}

/**
 * Normaliza un documento de la colección `albums` al shape del player.
 * @param {{ id: string, data: () => object }} docSnap
 * @returns {{ name: string, cover: string, tracks: Array<{title:string,duration:string,yt:string,inspiredBy:Array<string>}> }}
 */
function normalizeAlbum(docSnap) {
  const d = docSnap.data() || {};
  const tracks = Array.isArray(d.tracks)
    ? d.tracks
        .filter((t) => t && typeof t === 'object') // saltar entradas null/undefined
        .map((t) => ({
          title: (t && t.title) || '',
          duration: (t && t.duration) || '—',
          yt: (t && t.ytId) || '',
          inspiredBy: normalizeInspiredBy(t),
        }))
    : [];
  return {
    name: d.title || docSnap.id,
    cover: d.cover || '',
    order: Number.isFinite(d.order) ? d.order : Number.MAX_SAFE_INTEGER,
    tracks,
  };
}

onSnapshot(
  ALBUMS_COLLECTION,
  (snapshot) => {
    const albums = [];
    snapshot.forEach((docSnap) => albums.push(normalizeAlbum(docSnap)));
    albums.sort((a, b) => a.order - b.order);
    if (albums.length) deliverPublicAlbums(albums);
  },
  (err) => {
    // No bloquea: el player sigue con su fallback hardcodeado.
    console.warn('[PublicApp] Albums snapshot error:', err);
  }
);

// ─── 4. Exponer al scope global ────────────────────────────
window.__firebaseReady = true;
window.__saveVIPPass = saveVIPPassToFirestore;
window.__submitDedication = submitDedication;
window.__onPublicAlbumsReady = onPublicAlbumsReady;

console.log('[PublicApp] Firebase listeners active.');
