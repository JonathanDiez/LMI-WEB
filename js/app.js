// js/app.js — Inventario LM
'use strict';

import { FIREBASE_CONFIG } from './firebase-config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/9.22.2/firebase-app.js';
import {
  getFirestore, collection, doc, getDoc, getDocs, addDoc, setDoc, updateDoc, deleteDoc,
  query, where, orderBy, limit, onSnapshot, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/9.22.2/firebase-firestore.js';
import {
  getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged, getIdToken
} from 'https://www.gstatic.com/firebasejs/9.22.2/firebase-auth.js';

// =====================================================
// CONFIG E INICIO
// =====================================================
const WORKER_URL = 'https://inventario-lm-worker.ggoldenhhands.workers.dev/';
const TX_LIMIT = 50; // transacciones que se cargan por inventario

const app = initializeApp(FIREBASE_CONFIG);
const db = getFirestore(app);
const auth = getAuth(app);

// =====================================================
// DOM Y ESTADO
// =====================================================
const byId = id => document.getElementById(id);
const seccionLogin = byId('seccion-login');
const seccionDashboard = byId('seccion-dashboard');
const btnEntrar = byId('btn-entrar');
const btnLogout = byId('btn-logout');
const btnLogoutSidebar = byId('btn-logout-sidebar');
const userNombreEl = byId('user-nombre');
const contenedorItems = byId('contenedor-items');
const buscarMiembroInput = byId('buscar-miembro');
const sugerenciasMiembro = byId('sugerencias-miembro');
const listaCatalogoEl = byId('lista-catalogo');

let ranks = {};
let catalogo = [];
let membersLocal = [];
let inventoriesLocal = {};
let adminNameCache = null;

let unsubscribeFns = [];
let isWatching = false;
const addUnsub = fn => typeof fn === 'function' && unsubscribeFns.push(fn);
const unsubscribeAll = () => { unsubscribeFns.forEach(f => { try { f(); } catch { } }); unsubscribeFns = []; isWatching = false; };

// =====================================================
// UTILIDADES
// =====================================================
const escapeHtml = str => str == null ? '' : String(str)
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');

// si el mensaje suena a "hecho", el toast sale en verde
const SUCCESS_RE = /guardad|cread|agregad|actualizad|eliminad|vaciad|iniciada|cerrada|copiad|activad/i;
const toast = (msg, type = 'info', timeout = 2500) => {
  const container = byId('toasts') || document.body;
  if (type === 'info' && SUCCESS_RE.test(msg)) type = 'success';
  while (container.children.length >= 4) container.firstElementChild.remove();
  const t = document.createElement('div');
  t.className = 'toast' + (type === 'error' ? ' error' : type === 'success' ? ' success' : '');
  t.style.setProperty('--t', timeout + 'ms');
  t.textContent = msg;
  container.appendChild(t);
  setTimeout(() => t.classList.add('leaving'), Math.max(0, timeout - 300));
  setTimeout(() => t.remove(), timeout);
};

const confirmDialog = (mensaje, titulo = '¿Estás seguro?') => new Promise(resolve => {
  const overlay = byId('modal-confirm');
  const btnOk = byId('confirm-aceptar');
  const btnCancel = byId('confirm-cancelar');
  if (!overlay || !btnOk || !btnCancel) { resolve(confirm(mensaje)); return; }

  byId('confirm-titulo').textContent = titulo;
  byId('confirm-mensaje').textContent = mensaje;

  const cleanup = (result) => {
    overlay.classList.remove('active');
    overlay.hidden = true;
    btnOk.replaceWith(btnOk.cloneNode(true));
    btnCancel.replaceWith(btnCancel.cloneNode(true));
    document.removeEventListener('keydown', onKey);
    resolve(result);
  };
  const onKey = (e) => { if (e.key === 'Escape') cleanup(false); };

  overlay.hidden = false;
  requestAnimationFrame(() => overlay.classList.add('active'));
  document.addEventListener('keydown', onKey);
  byId('confirm-aceptar').addEventListener('click', () => cleanup(true));
  byId('confirm-cancelar').addEventListener('click', () => cleanup(false));
});

const formatNumber = (n) => {
  const num = Math.round(Number(n) || 0);
  return String(num).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
};

const getRankClass = rankId => {
  const nivel = ranks[rankId]?.nivel ?? 0;
  return nivel ? `rango-${nivel}` : '';
};

const createDebounce = (fn, delay = 300) => {
  let timeout;
  return function (...args) {
    clearTimeout(timeout);
    timeout = setTimeout(() => fn.apply(this, args), delay);
  };
};

// "Nombre Apellido #HASH" -> { nombre: "Nombre_Apellido", hash: "HASH" }
const parseNombreHash = (raw) => {
  const s = String(raw || '').trim();
  const m = s.match(/#\s*([A-Za-z0-9]+)/);
  const base = m ? s.slice(0, m.index) : s;
  return {
    nombre: base.replace(/[\s|\-–·]+$/, '').trim().replace(/\s+/g, '_'),
    hash: m ? m[1] : ''
  };
};

// =====================================================
// CÁLCULO DE VALORES
// =====================================================
// Si el % del rango supera al % fijo del objeto, gana el del rango (valores 0-1)
const calculateEffectivePercentage = (itemFixedPct, rankPct) => {
  if (itemFixedPct === null || typeof itemFixedPct !== 'number') return rankPct;
  return rankPct > itemFixedPct ? rankPct : itemFixedPct;
};

// % del miembro, teniendo en cuenta las 500 aportaciones
const getMemberRankPercentage = (member, rankData) => {
  if (!rankData) return 0;
  if (member.tiene500 && typeof rankData.pct500 === 'number') return rankData.pct500;
  return typeof rankData.pct === 'number' ? rankData.pct : 0;
};

const valorUnitario = (member, item) => {
  const pctItem = typeof item.pct === 'number' ? item.pct : null;
  const pctRank = getMemberRankPercentage(member, ranks[member.rankId]);
  return Math.round((item.valorBase || 0) * calculateEffectivePercentage(pctItem, pctRank));
};

// =====================================================
// TRANSACCIONES
// =====================================================
const getAdminName = async () => {
  const u = auth.currentUser;
  if (adminNameCache?.uid === u.uid) return adminNameCache.name;
  let name = u.email || u.uid;
  try {
    const s = await getDoc(doc(db, 'admins', u.uid));
    if (s.exists() && s.data().displayName) name = s.data().displayName;
  } catch { }
  adminNameCache = { uid: u.uid, name };
  return name;
};

// type: 'add' | 'remove' | 'clear'
const logTransaction = async (memberId, type, items, total, extra = {}) => {
  try {
    await addDoc(collection(db, 'profiles', memberId, 'transactions'), {
      type,
      items: items.map(i => ({ nombre: i.nombre, qty: i.qty })),
      total: Math.round(total) || 0,
      authorId: auth.currentUser.uid,
      authorName: await getAdminName(),
      createdAt: serverTimestamp(),
      ...extra
    });
  } catch (err) {
    console.error('logTransaction:', err);
    toast('Aviso: no se pudo guardar la transacción', 'error');
  }
};

const formatUTC = (ts) => {
  const d = ts?.toDate ? ts.toDate() : null;
  if (!d) return '—';
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
};

const TX_META = {
  add: { text: 'añadió', cls: 'tx-add', sign: '+' },
  remove: { text: 'eliminó', cls: 'tx-remove', sign: '−' },
  clear: { text: 'vació el inventario', cls: 'tx-clear', sign: '−' }
};

const renderTransacciones = (txs) => {
  if (!txs.length) return '<p class="sub">Sin transacciones registradas</p>';
  return txs.map(t => {
    const m = TX_META[t.type] || TX_META.add;
    const act = t.actividad ? ` <span class="small">· ${escapeHtml(t.actividad)}</span>` : '';
    const items = (t.items || []).map(i => `<span class="tx-item">${escapeHtml(i.qty)}× ${escapeHtml(i.nombre)}</span>`).join('');
    return `
      <div class="tx-row ${m.cls}">
        <div class="tx-head">
          <span class="tx-time">${formatUTC(t.createdAt)}</span>
          <span class="tx-text"><strong>${escapeHtml(t.authorName)}</strong> ${m.text}${act}</span>
          <span class="tx-total">${m.sign}${formatNumber(t.total)} $</span>
        </div>
        <div class="tx-items">${items}</div>
      </div>`;
  }).join('');
};

// =====================================================
// NAVEGACIÓN
// =====================================================
function switchToView(viewName) {
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === viewName));
  document.querySelectorAll('.view').forEach(v => {
    const shouldShow = v.id === ('view-' + viewName);
    const wasActive = v.classList.contains('active');
    v.classList.toggle('active', shouldShow);
    v.hidden = !shouldShow;
    if (shouldShow && !wasActive) {
      v.classList.add('fresh'); // dispara la entrada escalonada de las tarjetas
      setTimeout(() => v.classList.remove('fresh'), 900);
    }
  });
}

// delegado en document para que funcione aunque los botones se creen después
document.addEventListener('click', (e) => {
  const btn = e.target.closest('.nav-btn');
  if (!btn) return;
  const view = btn.dataset.view;
  if (!view) { console.warn('nav-btn sin data-view:', btn); return; }
  e.preventDefault();
  switchToView(view);
});

// =====================================================
// AUTH
// =====================================================
btnEntrar?.addEventListener('click', async () => {
  const email = (byId('email')?.value || '').trim();
  const pass = (byId('password')?.value || '').trim();
  if (!email || !pass) return toast('Rellena email y contraseña', 'error');
  try { await signInWithEmailAndPassword(auth, email, pass); toast('Sesión iniciada'); }
  catch (err) { console.error(err); toast('Error login: ' + (err.message || err), 'error'); }
});

const doLogout = async () => {
  try { unsubscribeAll(); await signOut(auth); toast('Sesión cerrada'); }
  catch (err) { console.error(err); toast('Error cerrando sesión: ' + (err.message || err), 'error'); }
};
btnLogout?.addEventListener('click', doLogout);
btnLogoutSidebar?.addEventListener('click', doLogout);

onAuthStateChanged(auth, async user => {
  if (user) {
    try {
      const adm = await getDoc(doc(db, 'admins', user.uid));
      if (!adm.exists()) { toast('No eres admin. Acceso restringido', 'error'); unsubscribeAll(); await signOut(auth); return; }
      seccionLogin.hidden = true; seccionDashboard.hidden = false;
      userNombreEl.textContent = user.email || '';
      await cargarDatosIniciales();
      watchCollectionsRealtime();
    } catch (err) { console.error(err); toast('Error comprobando usuario: ' + (err.message || err), 'error'); }
  } else {
    unsubscribeAll();
    seccionLogin.hidden = false; seccionDashboard.hidden = true;
  }
});

// =====================================================
// CARGA DE DATOS
// =====================================================
async function cargarDatosIniciales() {
  const [rSnap, iSnap, pSnap, invSnap] = await Promise.all([
    getDocs(collection(db, 'ranks')),
    getDocs(collection(db, 'items')),
    getDocs(collection(db, 'profiles')),
    getDocs(collection(db, 'inventories'))
  ]);
  ranks = {}; rSnap.forEach(d => ranks[d.id] = d.data());
  catalogo = []; iSnap.forEach(d => catalogo.push({ id: d.id, ...d.data() }));
  membersLocal = []; pSnap.forEach(d => membersLocal.push({ id: d.id, ...d.data() }));
  inventoriesLocal = {}; invSnap.forEach(d => {
    const data = d.data();
    if (!inventoriesLocal[data.userId]) inventoriesLocal[data.userId] = [];
    inventoriesLocal[data.userId].push({ id: d.id, ...data });
  });

  showMemberSuggestions('');
  renderSelectRangos();
  renderCatalogo();
  renderMiembros();
  if (contenedorItems) { contenedorItems.innerHTML = ''; addItemRow(); }
  renderInventariosGrid('');
}

// los snapshots pueden llegar varios seguidos: agrupo y repinto una sola vez por frame
// respetando lo que haya escrito en los filtros
const getFilter = id => (byId(id)?.value || '').trim();
const dirty = new Set();
let flushQueued = false;

function markDirty(...keys) {
  keys.forEach(k => dirty.add(k));
  if (flushQueued) return;
  flushQueued = true;
  requestAnimationFrame(() => {
    flushQueued = false;
    const d = new Set(dirty); dirty.clear();
    if (d.has('catalogo')) renderCatalogo();
    if (d.has('rangos')) renderSelectRangos();
    if (d.has('miembros')) renderMiembros(getFilter('filtro-miembros'));
    if (d.has('inventarios')) renderInventariosGrid(getFilter('buscador-inventario'));
    else if (d.has('total')) renderTotalPagar();
  });
}

function watchCollectionsRealtime() {
  if (isWatching || !auth.currentUser) return;
  isWatching = true;
  unsubscribeFns.forEach(f => { try { f(); } catch { } });
  unsubscribeFns = [];

  addUnsub(onSnapshot(collection(db, 'items'), snap => {
    catalogo = []; snap.forEach(d => catalogo.push({ id: d.id, ...d.data() }));
    markDirty('catalogo', 'total');
  }));

  addUnsub(onSnapshot(collection(db, 'ranks'), snap => {
    ranks = {}; snap.forEach(d => ranks[d.id] = d.data());
    markDirty('rangos', 'miembros', 'inventarios');
  }));

  addUnsub(onSnapshot(collection(db, 'profiles'), snap => {
    membersLocal = []; snap.forEach(d => membersLocal.push({ id: d.id, ...d.data() }));
    markDirty('miembros', 'inventarios');
  }));

  addUnsub(onSnapshot(collection(db, 'inventories'), snap => {
    inventoriesLocal = {};
    snap.forEach(d => {
      const data = d.data();
      (inventoriesLocal[data.userId] ||= []).push({ id: d.id, ...data });
    });
    markDirty('inventarios');
  }));
}

// =====================================================
// SELECT PERSONALIZADO
// =====================================================
function createCustomSelectFromNative(selectEl) {
  if (!selectEl) return;
  const next = selectEl.nextElementSibling;
  if (next && next.classList.contains('custom-select-wrapper')) next.remove();
  selectEl.style.display = 'none';

  const wrapper = document.createElement('div'); wrapper.className = 'custom-select-wrapper';
  const trigger = document.createElement('button'); trigger.type = 'button'; trigger.className = 'custom-select-trigger btn-sec';
  const placeholderOpt = selectEl.querySelector('option[value=""]');

  const textSpan = document.createElement('span');
  textSpan.className = 'custom-select-text';
  textSpan.textContent = (selectEl.selectedIndex >= 0 && selectEl.options[selectEl.selectedIndex]) ? selectEl.options[selectEl.selectedIndex].text : (placeholderOpt ? placeholderOpt.text : '-- selecciona --');

  const thumb = document.createElement('img');
  thumb.className = 'custom-select-thumb';
  thumb.style.display = 'none';

  if (selectEl.classList.contains('sel-item')) {
    const curOpt = selectEl.options[selectEl.selectedIndex];
    if (curOpt && curOpt.dataset && curOpt.dataset.image) {
      thumb.src = curOpt.dataset.image;
      thumb.style.display = '';
    }
    trigger.appendChild(thumb);
  }
  trigger.appendChild(textSpan);

  const list = document.createElement('div'); list.className = 'sugerencias';

  // solo el select de objetos lleva buscador
  let searchInput = null;
  if (selectEl.classList.contains('sel-item')) {
    searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.placeholder = 'Filtrar objetos...';
    searchInput.className = 'custom-select-search';
    list.appendChild(searchInput);
  }

  Array.from(selectEl.options).forEach(opt => {
    if (opt.value === '') return;
    const item = document.createElement('div');
    item.textContent = opt.text;
    item.dataset.value = opt.value;
    if (opt.dataset && opt.dataset.image) item.dataset.image = opt.dataset.image;
    item.tabIndex = 0;

    item.addEventListener('click', (ev) => {
      ev.stopPropagation();
      selectEl.value = opt.value;
      textSpan.textContent = opt.text;
      if (opt.dataset && opt.dataset.image) {
        thumb.src = opt.dataset.image;
        thumb.style.display = '';
      } else {
        thumb.style.display = 'none';
      }
      list.classList.remove('active');
      wrapper.classList.remove('open');
      selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    });

    item.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') item.click(); });
    list.appendChild(item);
  });

  selectEl.parentNode.insertBefore(wrapper, selectEl.nextSibling);
  wrapper.appendChild(trigger); wrapper.appendChild(list);

  trigger.addEventListener('click', ev => {
    ev.stopPropagation();

    // cierro los demás que estén abiertos
    document.querySelectorAll('.custom-select-wrapper.open').forEach(w => {
      if (w !== wrapper) {
        w.classList.remove('open');
        w.querySelector('.sugerencias')?.classList.remove('active');
      }
    });

    const now = list.classList.toggle('active');
    wrapper.classList.toggle('open', now);

    if (now && searchInput) { searchInput.focus(); searchInput.select(); }
  });

  // si cambia el valor desde código, se refleja en el trigger
  selectEl.addEventListener('change', () => {
    const cur = selectEl.options[selectEl.selectedIndex];
    textSpan.textContent = cur ? cur.text : (placeholderOpt ? placeholderOpt.text : '-- selecciona --');
    if (cur && cur.dataset && cur.dataset.image) {
      thumb.src = cur.dataset.image;
      thumb.style.display = '';
    } else {
      thumb.style.display = 'none';
    }
  });

  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      const q = (e.target.value || '').trim().toLowerCase();
      list.querySelectorAll('div').forEach(node => {
        if (!node.dataset || !node.dataset.value) return;
        const text = (node.textContent || '').toLowerCase();
        node.style.display = q ? (text.includes(q) ? '' : 'none') : '';
      });
    });
  }
}

// cerrar los selects al hacer clic fuera o con Escape
document.addEventListener('click', (e) => {
  document.querySelectorAll('.custom-select-wrapper.open').forEach(w => {
    if (!w.contains(e.target)) {
      w.classList.remove('open');
      w.querySelector('.sugerencias')?.classList.remove('active');
    }
  });
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    document.querySelectorAll('.custom-select-wrapper.open').forEach(w => {
      w.classList.remove('open');
      w.querySelector('.sugerencias')?.classList.remove('active');
    });
  }
});

// =====================================================
// FORMULARIO DE LOOT
// =====================================================
function addItemRow() {
  if (!contenedorItems) return;
  const row = document.createElement('div'); row.className = 'item-row';
  const sel = document.createElement('select'); sel.className = 'sel-item';
  const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = '-- Selecciona un objeto --';
  sel.appendChild(placeholder);

  if (catalogo.length) {
    catalogo.forEach(c => {
      const opt = document.createElement('option'); opt.value = c.id;
      opt.textContent = `${c.nombre} - ${formatNumber(Number(c.valorBase || 0))} $`;
      const fileName = c.imagen ? String(c.imagen) : 'default.png';
      opt.dataset.image = `./images/${encodeURIComponent(fileName)}`;
      sel.appendChild(opt);
    });
  } else {
    const opt = document.createElement('option'); opt.disabled = true; opt.textContent = '— No hay items en catálogo —'; sel.appendChild(opt);
  }

  const qty = document.createElement('input'); qty.className = 'qty-item'; qty.type = 'number'; qty.min = 1; qty.value = 1;
  const btnRemove = document.createElement('button'); btnRemove.className = 'btn-remove-item'; btnRemove.type = 'button'; btnRemove.title = 'Quitar fila'; btnRemove.textContent = '✖';
  btnRemove.addEventListener('click', () => row.remove());

  row.appendChild(sel); row.appendChild(qty); row.appendChild(btnRemove);
  contenedorItems.appendChild(row);
  createCustomSelectFromNative(sel);
}

byId('btn-add-item')?.addEventListener('click', addItemRow);

byId('form-registro')?.addEventListener('submit', async (e) => {
  e.preventDefault();

  // busco el miembro: primero por el id elegido en las sugerencias, si no por lo escrito
  const chosenId = buscarMiembroInput?.dataset?.id;
  let member = null;

  if (chosenId) {
    member = membersLocal.find(m => m.id === chosenId) || null;
  } else {
    const q = (buscarMiembroInput?.value || '').trim().toLowerCase();
    if (q) {
      member = membersLocal.find(m => ((m.displayName || '').toLowerCase() === q) || ((m.username || '').toLowerCase() === q)) || null;
      if (!member) {
        member = membersLocal.find(m => ((m.displayName || '').toLowerCase().includes(q)) || ((m.username || '').toLowerCase().includes(q))) || null;
      }
    }
  }

  if (!member) return toast('Selecciona un miembro válido', 'error');

  const filas = Array.from((contenedorItems || document).querySelectorAll('.item-row'));
  if (!filas.length) return toast('Añade al menos un objeto', 'error');
  const actividad = (byId('actividad')?.value || '').trim();
  if (!actividad) return toast('Selecciona la actividad', 'error');

  const items = filas.map(r => {
    const id = r.querySelector('.sel-item')?.value;
    const qty = Number(r.querySelector('.qty-item')?.value) || 0;
    const item = catalogo.find(c => c.id === id) || {};
    return { itemId: id, nombre: item.nombre || id, qty, valorBase: item.valorBase || 0, pct: (typeof item.pct === 'number') ? item.pct : null };
  });

  if (items.some(it => !it.itemId || it.qty < 1)) return toast('Revisa los objetos: elige uno y una cantidad válida', 'error');

  const submitBtn = e.submitter;
  if (submitBtn) submitBtn.disabled = true;

  try {
    const registryRef = await addDoc(collection(db, 'registries'), {
      authorId: auth.currentUser.uid,
      authorEmail: auth.currentUser.email,
      memberId: member.id,
      memberName: member.displayName || member.username || member.id,
      actividad,
      items,
      createdAt: serverTimestamp(),
      processed: false
    });

    // sumo las cantidades al inventario (o creo la entrada si no existe)
    for (const it of items) {
      const q2 = query(collection(db, 'inventories'), where('userId', '==', member.id), where('itemId', '==', it.itemId));
      const snap = await getDocs(q2);
      if (!snap.empty) {
        const existing = snap.docs[0];
        const newQty = (existing.data().qty || 0) + it.qty;
        await updateDoc(existing.ref, { qty: newQty, updatedAt: serverTimestamp() });
      } else {
        await addDoc(collection(db, 'inventories'), { userId: member.id, itemId: it.itemId, qty: it.qty, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      }
    }

    // valor total de la tanda con el % que le toca a este miembro
    let totalValor = 0; const lootParts = [];
    const pctRank = getMemberRankPercentage(member, ranks[member.rankId] || {});
    for (const it of items) {
      const eff = calculateEffectivePercentage((typeof it.pct === 'number') ? it.pct : null, pctRank);
      totalValor += Math.round((it.valorBase || 0) * eff) * (it.qty || 0);
      lootParts.push(`${it.nombre} x${it.qty}`);
    }

    await logTransaction(member.id, 'add', items, totalValor, { actividad });

    // aviso al worker para que lo publique en Discord
    try {
      const payload = {
        registryId: registryRef.id,
        authorId: auth.currentUser.uid,
        authorEmail: auth.currentUser.email,
        authorName: await getAdminName(),
        memberId: member.id,
        memberName: member.displayName || member.username || member.id,
        activity: actividad,
        items,
        lootSummary: lootParts.join(', '),
        totalValue: totalValor,
        createdAt: new Date().toISOString()
      };

      let idToken = null;
      try {
        idToken = await getIdToken(auth.currentUser, true);
      } catch (errToken) {
        console.error('getIdToken falló:', errToken);
        toast('Aviso: no se pudo obtener idToken (posible bloqueador). Comprueba extensiones o prueba en incógnito.', 'error', 5000);
      }

      const headers = { 'Content-Type': 'application/json' };
      if (idToken) headers['Authorization'] = 'Bearer ' + idToken;

      try {
        const resp = await fetch(WORKER_URL, { method: 'POST', headers, body: JSON.stringify(payload) });
        if (resp.ok) {
          await updateDoc(registryRef, { processed: true, processedAt: serverTimestamp() }).catch(() => { });
        } else {
          const text = await resp.text().catch(() => '');
          console.error('Worker returned error', resp.status, text);
          toast('Worker error: ' + resp.status + ' — ' + (text || resp.statusText), 'error', 6000);
        }
      } catch (errFetch) {
        console.error('Worker fetch error:', errFetch);
        toast('Worker fetch error: ' + (errFetch.message || errFetch), 'error', 6000);
      }
    } catch (errOuter) {
      console.error('Error en la sección de envío al worker:', errOuter);
    }

    // dejo el formulario limpio
    if (contenedorItems) contenedorItems.innerHTML = '';
    addItemRow();

    if (buscarMiembroInput) {
      buscarMiembroInput.value = '';
      buscarMiembroInput.dataset.id = '';
    }
    if (sugerenciasMiembro) {
      sugerenciasMiembro.classList.remove('active');
      sugerenciasMiembro.innerHTML = '';
    }

    const actividadEl = byId('actividad');
    if (actividadEl) {
      actividadEl.value = '';
      actividadEl.dispatchEvent(new Event('change', { bubbles: true }));
    }

    toast('Registro guardado', 'info', 1400);
  } catch (err) {
    console.error(err); toast('Error guardando registro: ' + (err.message || err), 'error');
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

// sugerencias del buscador de miembro
function showMemberSuggestions(q) {
  if (!sugerenciasMiembro) return;
  sugerenciasMiembro.innerHTML = '';
  if (!q) { if (buscarMiembroInput) buscarMiembroInput.dataset.id = ''; sugerenciasMiembro.classList.remove('active'); return; }
  const matches = membersLocal.filter(m => (m.displayName || m.username || '').toLowerCase().includes(q)).slice(0, 8);
  if (!matches.length) { if (buscarMiembroInput) buscarMiembroInput.dataset.id = ''; sugerenciasMiembro.classList.remove('active'); return; }
  matches.forEach(m => {
    const div = document.createElement('div'); div.textContent = m.displayName || m.username; div.tabIndex = 0;
    div.addEventListener('click', () => {
      buscarMiembroInput.value = m.displayName || m.username;
      buscarMiembroInput.dataset.id = m.id;
      sugerenciasMiembro.classList.remove('active');
      sugerenciasMiembro.innerHTML = '';
    });
    div.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') div.click(); });
    sugerenciasMiembro.appendChild(div);
  });
  sugerenciasMiembro.classList.add('active');
}

const debouncedShowMemberSuggestions = createDebounce(showMemberSuggestions, 150);

buscarMiembroInput?.addEventListener('input', (e) => {
  const q = (e.target.value || '').trim().toLowerCase();
  // si editan el nombre ya elegido, suelto el id
  if (buscarMiembroInput.dataset.id) {
    const sel = membersLocal.find(m => m.id === buscarMiembroInput.dataset.id);
    if (!sel || ((sel.displayName || sel.username || '').toLowerCase() !== (e.target.value || '').toLowerCase())) buscarMiembroInput.dataset.id = '';
  }
  debouncedShowMemberSuggestions(q);
});

document.addEventListener('click', (e) => {
  const target = e.target;
  if (target === buscarMiembroInput || (sugerenciasMiembro && sugerenciasMiembro.contains(target))) return;
  if (sugerenciasMiembro) sugerenciasMiembro.classList.remove('active');
});

// =====================================================
// CATÁLOGO
// =====================================================
function renderCatalogo() {
  const lista = listaCatalogoEl || byId('lista-catalogo');
  if (!lista) return;

  lista.innerHTML = '';
  if (!catalogo.length) {
    lista.innerHTML = '<p class="sub">No hay items en el catálogo</p>';
    return;
  }

  catalogo.forEach(c => {
    const el = document.createElement('div');
    el.className = 'catalogo-item';

    const pagable = (c.pagable === false) ? ' • No pagable' : '';
    const valorFmt = formatNumber(Number(c.valorBase || 0));
    const pctBadge = (typeof c.pct === 'number')
      ? `<span class="pct-badge" title="Porcentaje fijo del item">${Math.round(c.pct * 100)}%</span>`
      : '';

    const fileName = c.imagen ? String(c.imagen) : 'default.png';
    const imageUrl = `./images/${encodeURIComponent(fileName)}`;

    el.innerHTML = `
      <div class="catalogo-main">
        <div class="catalogo-image">
          <img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(c.nombre)}" loading="lazy" />
        </div>

        <div class="catalogo-text">
          <div class="catalogo-title">
            <strong>${escapeHtml(c.nombre)}</strong>
            ${pctBadge}
          </div>
          <div class="small">Valor por: ${valorFmt}${pagable}</div>
        </div>
      </div>

      <div class="catalogo-actions">
        <span class="value-badge" title="Valor del item">${valorFmt} $</span>
        <button class="btn-edit-item" data-id="${escapeHtml(c.id)}" title="Editar">✏️</button>
        <button class="btn-delete" data-id="${escapeHtml(c.id)}">🗑️</button>
      </div>
    `;

    el.querySelector('.btn-edit-item')?.addEventListener('click', (e) => {
      e.stopPropagation();
      mostrarEditarItem(c);
    });

    el.querySelector('.btn-delete')?.addEventListener('click', async () => {
      if (!(await confirmDialog('¿Borrar objeto del catálogo?'))) return;
      try {
        await deleteDoc(doc(db, 'items', c.id));
        toast('Objeto eliminado');
      } catch (err) {
        console.error(err);
        toast('Error borrando item: ' + (err.message || err), 'error');
      }
    });

    lista.appendChild(el);
  });
}

function mostrarEditarItem(item) {
  const modalContainer = document.createElement('div');
  modalContainer.className = 'modal-overlay edit-overlay';
  modalContainer.innerHTML = `
    <div class="modal-content edit-content">
      <div class="modal-header"><h3>Editar objeto</h3></div>
      <div class="form-section">
        <label class="form-label">Nombre (no editable)</label>
        <input type="text" value="${escapeHtml(item.nombre)}" disabled />
      </div>
      <div class="form-section">
        <label class="form-label">Valor base ($)</label>
        <input id="edit-valor" type="number" value="${item.valorBase || 0}" min="1" />
      </div>
      <div class="form-section">
        <label class="form-label">Imagen (nombre de archivo en /images)</label>
        <input id="edit-imagen" type="text" value="${escapeHtml(item.imagen || '')}" placeholder="ej: ak-47.png" />
      </div>
      <div class="form-section">
        <label class="form-label">Porcentaje fijo (%) — vacío = sin %</label>
        <input id="edit-pct" type="number" value="${typeof item.pct === 'number' ? Math.round(item.pct * 100) : ''}" min="0" max="100" placeholder="ej: 80" />
      </div>
      <label class="checkbox-label">
        <input id="edit-pagable" type="checkbox" ${item.pagable !== false ? 'checked' : ''} />
        <span>Es pagable</span>
      </label>
      <div class="form-actions edit-actions">
        <button type="button" id="edit-cancel" class="btn-sec">Cancelar</button>
        <button type="button" id="edit-save" class="btn-pri">Guardar</button>
      </div>
    </div>`;
  document.body.appendChild(modalContainer);

  const close = () => { modalContainer.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  modalContainer.addEventListener('click', e => { if (e.target === modalContainer) close(); });
  modalContainer.querySelector('#edit-cancel').addEventListener('click', close);
  modalContainer.querySelector('#edit-valor').focus();

  modalContainer.querySelector('#edit-save').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const nuevoValor = Number(modalContainer.querySelector('#edit-valor').value) || 0;
    if (nuevoValor <= 0) return toast('Valor debe ser mayor a 0', 'error');

    const pctStr = modalContainer.querySelector('#edit-pct').value.trim();
    let nuevoPct = null;
    if (pctStr !== '') {
      const n = Number(pctStr);
      if (isNaN(n) || n < 0 || n > 100) return toast('Porcentaje debe estar entre 0-100', 'error');
      nuevoPct = n / 100;
    }

    const updateData = { valorBase: nuevoValor, pagable: modalContainer.querySelector('#edit-pagable').checked, pct: nuevoPct };
    const imagen = modalContainer.querySelector('#edit-imagen').value.trim();
    if (imagen) updateData.imagen = imagen;

    btn.disabled = true;
    try {
      await updateDoc(doc(db, 'items', item.id), updateData);
      const idx = catalogo.findIndex(c => c.id === item.id);
      if (idx !== -1) catalogo[idx] = { ...catalogo[idx], ...updateData };
      markDirty('catalogo', 'total');
      toast('Item actualizado', 'info', 1400);
      close();
    } catch (err) {
      console.error(err);
      toast('Error actualizando item: ' + (err.message || err), 'error');
      btn.disabled = false;
    }
  });
}

byId('btn-crear-catalogo')?.addEventListener('click', async () => {
  const nombre = (byId('cat-nombre')?.value || '').trim();
  const valor = Number(byId('cat-valor')?.value) || 0;
  const pagable = byId('cat-pagable')?.checked ?? true;
  const pctInput = (byId('cat-pct')?.value || '').trim();
  const imagen = (byId('cat-imagen')?.value || '').trim() || null;

  if (!nombre || valor <= 0) return toast('Nombre y valor válidos requeridos', 'error');

  const itemId = nombre.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-_]/g, '');

  let pct = null;
  if (pctInput !== '') {
    const n = Number(pctInput);
    if (isNaN(n) || n < 0 || n > 100) return toast('Porcentaje inválido (0-100)', 'error');
    pct = n / 100;
  }

  const docData = { nombre, valorBase: valor, pagable, pct };
  if (imagen) docData.imagen = imagen;

  try {
    await setDoc(doc(db, 'items', itemId), docData);
    toast('Objeto agregado al catálogo');
    ['cat-nombre', 'cat-valor', 'cat-pct', 'cat-imagen'].forEach(id => { const el = byId(id); if (el) el.value = ''; });
    if (byId('cat-pagable')) byId('cat-pagable').checked = true;
  } catch (err) {
    console.error(err);
    toast('Error creando item: ' + (err.message || err), 'error');
  }
});

// =====================================================
// MIEMBROS
// =====================================================
function renderSelectRangos() {
  const sel = byId('mi-rango'); if (!sel) return;
  const prev = sel.value;
  const rankEntries = Object.keys(ranks).map(k => ({ id: k, nivel: (ranks[k]?.nivel ?? 0) })).sort((a, b) => b.nivel - a.nivel);
  sel.innerHTML = '<option value="">-- Selecciona un rango --</option>' + rankEntries.map(r => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.id)}</option>`).join('');
  if (prev && ranks[prev]) sel.value = prev;
  createCustomSelectFromNative(sel);
}

function renderMiembros(filter = '') {
  const grid = byId('grid-miembros'); if (!grid) return; grid.innerHTML = '';
  const q = (filter || '').trim().toLowerCase();

  const sorted = [...membersLocal].sort((a, b) => (ranks[b.rankId]?.nivel || 0) - (ranks[a.rankId]?.nivel || 0));
  const filtered = q ? sorted.filter(m => (m.displayName || m.username || '').toLowerCase().includes(q)) : sorted;

  if (!filtered.length) {
    grid.innerHTML = '<p class="sub">No se encontraron miembros</p>';
    return;
  }

  filtered.forEach(m => grid.appendChild(createMemberCard(m)));
}

function createMemberCard(member) {
  const name = (member.displayName || member.username || member.id || '').toString();
  const rankName = member.rankId || '—';

  const card = document.createElement('div');
  card.className = 'miembro-card';
  card.innerHTML = `
    <div class="miembro-info">
      <strong title="${escapeHtml(name)}">${escapeHtml(name)}</strong>
      <span class="rango-badge ${getRankClass(rankName)}" aria-label="Rango ${escapeHtml(rankName)}">${escapeHtml(rankName)}</span>
    </div>
    <div class="miembro-actions">
      <button class="btn-toggle-500${member.tiene500 ? ' active' : ''}" data-id="${escapeHtml(member.id)}" title="Toggle 500">${member.tiene500 ? '🎖️ 500' : '❌ 500'}</button>
      <button class="btn-delete miembro-delete" data-id="${escapeHtml(member.id)}" title="Eliminar miembro">🗑️</button>
    </div>
  `;

  card.querySelector('.miembro-delete')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const id = member.id;
    if (!(await confirmDialog('Se borrarán su perfil, su inventario, sus transacciones y los registros asociados.', `¿Eliminar a "${member.displayName || member.username || id}"?`))) return;
    try {
      // las subcolecciones no se borran con el perfil, hay que quitarlas a mano
      const [invSnap, regSnap, txSnap] = await Promise.all([
        getDocs(query(collection(db, 'inventories'), where('userId', '==', id))),
        getDocs(query(collection(db, 'registries'), where('memberId', '==', id))),
        getDocs(collection(db, 'profiles', id, 'transactions'))
      ]);
      await Promise.all([...invSnap.docs, ...regSnap.docs, ...txSnap.docs].map(d => deleteDoc(d.ref)));
      await deleteDoc(doc(db, 'profiles', id));

      membersLocal = membersLocal.filter(m => m.id !== id);
      delete inventoriesLocal[id];
      markDirty('miembros', 'inventarios');
      toast('Miembro eliminado correctamente', 'info', 2000);
    } catch (err) {
      console.error('Error eliminando miembro:', err);
      toast('Error al eliminar miembro: ' + (err.message || err), 'error');
    }
  });

  // el botón cambia al instante y se revierte si falla el guardado
  const btnToggle = card.querySelector('.btn-toggle-500');
  btnToggle?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const memberLocal = membersLocal.find(m => m.id === member.id) || member;
    const current = !!memberLocal.tiene500;
    const next = !current;

    btnToggle.textContent = next ? '🎖️ 500' : '❌ 500';
    btnToggle.classList.toggle('active', next);

    try {
      await updateDoc(doc(db, 'profiles', member.id), { tiene500: next });
      memberLocal.tiene500 = next;
      toast(`500 aportaciones ${next ? 'activadas' : 'desactivadas'}`, 'info', 1400);
    } catch (err) {
      btnToggle.textContent = current ? '🎖️ 500' : '❌ 500';
      btnToggle.classList.toggle('active', current);
      console.error('Error toggling tiene500:', err);
      toast('Error actualizando (500): ' + (err.message || err), 'error');
    }
  });

  return card;
}

byId('btn-crear-miembro')?.addEventListener('click', async () => {
  const nombre = (byId('mi-nombre')?.value || '').trim();
  if (!nombre) return toast('Nombre obligatorio', 'error');

  const id = nombre.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-_]/g, '');
  const rango = byId('mi-rango')?.value || '';
  const tiene500 = byId('mi-500')?.checked || false;

  try {
    await setDoc(doc(db, 'profiles', id), { displayName: nombre, username: id, rankId: rango, tiene500 });
    toast('Miembro creado: ' + nombre);
    byId('mi-nombre').value = '';
  } catch (err) {
    console.error(err);
    toast('Error creando miembro: ' + (err.message || err), 'error');
  }
});

// =====================================================
// INVENTARIOS
// =====================================================
function renderTotalPagar() {
  const el = byId('total-pagar'); if (!el) return;
  const catMap = new Map(catalogo.map(c => [c.id, c]));
  let total = 0;
  for (const m of membersLocal) {
    for (const it of inventoriesLocal[m.id] || []) {
      const meta = catMap.get(it.itemId);
      if (meta && meta.pagable !== false) total += valorUnitario(m, meta) * (Number(it.qty) || 0);
    }
  }
  el.textContent = formatNumber(total) + ' $';
}

function renderInventariosGrid(filter = '') {
  renderTotalPagar();
  const grid = byId('grid-inventarios'); if (!grid) return; grid.innerHTML = '';
  const q = (filter || '').toLowerCase();
  const membersSorted = [...membersLocal].sort((a, b) => (ranks[b.rankId]?.nivel || 0) - (ranks[a.rankId]?.nivel || 0));
  if (!membersSorted.length) { grid.innerHTML = '<p class="sub">No se encontraron miembros</p>'; return; }

  let shown = 0;
  membersSorted.forEach(m => {
    const name = (m.displayName || m.username || m.id || '').toString();
    if (q && !name.toLowerCase().includes(q)) return;
    const inv = inventoriesLocal[m.id] || [];
    const totalItems = inv.reduce((s, it) => s + (Number(it.qty) || 0), 0);
    if (totalItems <= 0) return;
    shown++;
    const rankName = m.rankId || '—';
    const card = document.createElement('div'); card.className = 'inventario-card';
    card.innerHTML = `
      <div class="miembro-info">
        <strong title="${escapeHtml(name)}">${escapeHtml(name)}</strong>
        <span class="rango-badge ${getRankClass(rankName)}" aria-label="Rango ${escapeHtml(rankName)}">${escapeHtml(rankName)}</span>
      </div>
      <div class="inventario-meta">
        <div class="items-count">${totalItems}</div>
        <div class="items-sub">objetos</div>
      </div>
    `;
    card.addEventListener('click', () => mostrarInventarioMiembro(m));
    grid.appendChild(card);
  });

  if (!shown) grid.innerHTML = '<p class="sub">Ningún miembro tiene items en su inventario</p>';
}

// filtros de búsqueda (cada uno afecta solo a su lista)
const debouncedRenderMiembros = createDebounce((q) => renderMiembros(q), 200);
const debouncedRenderInventarios = createDebounce((q) => renderInventariosGrid(q), 200);

byId('filtro-miembros')?.addEventListener('input', (e) => debouncedRenderMiembros((e.target.value || '').trim()));
byId('buscador-inventario')?.addEventListener('input', (e) => debouncedRenderInventarios((e.target.value || '').trim()));

// =====================================================
// MODAL DE INVENTARIO
// =====================================================
const modal = byId('modal-inventario');
const modalClose = byId('modal-close');

const cerrarModalInventario = () => {
  if (!modal) return;
  modal.classList.remove('active');
  modal.hidden = true;
};

modalClose?.addEventListener('click', cerrarModalInventario);
modal?.addEventListener('click', (e) => { if (e.target === modal) cerrarModalInventario(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && modal && !modal.hidden && byId('modal-confirm')?.hidden !== false) cerrarModalInventario();
});

async function mostrarInventarioMiembro(miembro) {
  try {
    const [snap, txSnap] = await Promise.all([
      getDocs(query(collection(db, 'inventories'), where('userId', '==', miembro.id))),
      getDocs(query(collection(db, 'profiles', miembro.id, 'transactions'), orderBy('createdAt', 'desc'), limit(TX_LIMIT)))
        .catch(e => { console.error('transactions:', e); return { docs: [] }; })
    ]);
    const items = []; snap.forEach(d => items.push({ id: d.id, ...d.data() }));
    const txs = txSnap.docs.map(d => ({ id: d.id, ...d.data() }));

    const catalogoMap = new Map(catalogo.map(c => [c.id, c]));

    const rango = ranks[miembro.rankId] || {};
    const basePct = (typeof rango.pct === 'number') ? rango.pct : 0;
    const pct500 = (typeof rango.pct500 === 'number') ? rango.pct500 : null;
    const pctRank = getMemberRankPercentage(miembro, rango);
    const extraPct = (miembro.tiene500 && pct500 !== null && pct500 > basePct) ? Math.round((pct500 - basePct) * 100) : 0;

    const totalObjetos = items.reduce((s, it) => s + (Number(it.qty) || 0), 0);

    let totalValor = 0;
    for (const it of items) {
      const itemMeta = catalogoMap.get(it.itemId) || {};
      const pctItem = (typeof itemMeta.pct === 'number') ? itemMeta.pct : null;
      const eff = calculateEffectivePercentage(pctItem, pctRank);
      totalValor += Math.round((itemMeta.valorBase || 0) * eff) * (it.qty || 0);
    }
    const totalValorFmt = formatNumber(totalValor);

    const rangoNombre = miembro.rankId || '—';
    const basePctDisplay = Math.round(basePct * 100);
    let badgeInside = `${basePctDisplay}%`;
    if (miembro.tiene500 && extraPct > 0) {
      badgeInside = `${basePctDisplay}% + ${extraPct}% POR 500 APORTACIONES`;
    }

    byId('modal-titulo').innerHTML = `
      <span class="rango-titulo">${escapeHtml(String(rangoNombre))}</span>
      <span class="rango-badge-detail">[${escapeHtml(badgeInside)}]</span>
    `;

    byId('modal-subtitulo').innerHTML = `
      <span class="modal-subname">${escapeHtml(miembro.displayName || miembro.username || miembro.id)}</span>
    `;

    const body = byId('modal-body');
    if (!body) { console.error('modal-body no encontrado en DOM'); toast('Error: modal no configurado en el HTML', 'error'); return; }

    let itemCards = '';
    if (items.length) {
      itemCards = items.map(it => {
        const itemMeta = catalogoMap.get(it.itemId) || {};
        const pctItem = (typeof itemMeta.pct === 'number') ? itemMeta.pct : null;
        const eff = calculateEffectivePercentage(pctItem, pctRank);
        const valorUnit = Math.round((itemMeta.valorBase || 0) * eff);

        const fileName = itemMeta.imagen ? String(itemMeta.imagen) : 'default.png';
        const imageUrl = `./images/${encodeURIComponent(fileName)}`;

        let pctHtml = '';
        if (pctItem !== null || pctRank > 0) {
          pctHtml = ` <strong class="pct-strong">${Math.round(eff * 100)}%</strong>`;
        }

        return `
          <div class="item-card" data-inv-id="${escapeHtml(it.id)}">
            <div class="item-image">
              <button class="item-delete" data-id="${escapeHtml(it.id)}" title="Quitar 1">✕</button>
              <img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(itemMeta.nombre || it.itemId)}" loading="lazy" />
            </div>

            <strong class="item-name">${escapeHtml(itemMeta.nombre || it.itemId)}</strong>

            <div class="small"><strong>Cantidad:</strong> <span class="item-qty" data-id="${escapeHtml(it.id)}">${it.qty}</span></div>

            <div class="small"><strong>Valor por unidad:</strong> ${formatNumber(valorUnit)}${pctHtml}</div>

            <div class="item-total" aria-hidden="true">${formatNumber(valorUnit * it.qty)} $</div>
          </div>
        `;
      }).join('');
    }

    body.innerHTML = `
      <div class="modal-top">
        <div class="modal-top-group">
          <div class="modal-top-label">Objetos en inventario:</div>
          <span class="header-badge items-badge">${totalObjetos}</span>
        </div>

        <div class="modal-top-group">
          <button class="btn-delete btn-delete--big" id="clear-inventory">Vaciar inventario</button>
          <span class="header-badge total-badge">Valor total: <strong>${totalValorFmt} $</strong></span>
        </div>
      </div>

      ${items.length ? `<div class="inventario-items">${itemCards}</div>` : `<p class="sub">Este miembro no tiene objetos en su inventario</p>`}

      <div class="tx-section">
        <h4>📜 Transacciones <span class="small">(últimas ${TX_LIMIT})</span></h4>
        ${renderTransacciones(txs)}
      </div>
    `;

    // botones para copiar: 1 Nombre_Apellido · 2 Cantidad a pagar · 3 Mensaje · 4 Hash (sin "#")
    const copyValues = {
      ...parseNombreHash(miembro.displayName || miembro.username || ''),
      valor: String(Math.round(totalValor)),
      mensaje: 'Pago Quincenal'
    };
    const copyBox = byId('modal-copy');
    if (copyBox) {
      copyBox.innerHTML = `
        <button type="button" class="btn-copy" data-copy="nombre" title="Copiar nombre">👤</button>
        <button type="button" class="btn-copy" data-copy="valor" title="Copiar cantidad a pagar">💰</button>
        <button type="button" class="btn-copy" data-copy="mensaje" title="Copiar mensaje">💬</button>
        <button type="button" class="btn-copy" data-copy="hash" title="Copiar hash">#️⃣</button>
      `;
      copyBox.onclick = async (e) => {
        const copyBtn = e.target.closest('.btn-copy');
        if (!copyBtn) return;
        const key = copyBtn.dataset.copy;
        const val = copyValues[key];
        if (!val) return toast(`No se encontró ${key}`, 'error');
        try {
          await navigator.clipboard.writeText(val);
          toast(`Copiado: ${val}`, 'info', 1400);
        } catch {
          toast('No se pudo copiar', 'error');
        }
      };
    }

    // quitar 1 unidad de un objeto
    body.onclick = async (e) => {
      const btn = e.target.closest('.item-delete');
      if (!btn) return;
      e.stopPropagation();
      try {
        const invRef = doc(db, 'inventories', btn.dataset.id);
        const invSnap = await getDoc(invRef);
        if (!invSnap.exists()) return mostrarInventarioMiembro(miembro);
        const invData = invSnap.data();
        const currentQty = Number(invData.qty || 0);
        const meta = catalogoMap.get(invData.itemId) || {};
        if (currentQty > 1) await updateDoc(invRef, { qty: currentQty - 1, updatedAt: serverTimestamp() });
        else await deleteDoc(invRef);
        await logTransaction(miembro.id, 'remove', [{ nombre: meta.nombre || invData.itemId, qty: 1 }], valorUnitario(miembro, meta));
        mostrarInventarioMiembro(miembro);
      } catch (err) { console.error(err); toast('Error al quitar 1 unidad: ' + (err.message || err), 'error'); }
    };

    // vaciar inventario entero
    byId('clear-inventory')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Esta acción no se puede deshacer.', `¿Vaciar el inventario de ${miembro.displayName || miembro.username}?`))) return;
      try {
        const snapClear = await getDocs(query(collection(db, 'inventories'), where('userId', '==', miembro.id)));
        await Promise.all(snapClear.docs.map(d => deleteDoc(d.ref)));
        if (items.length) {
          await logTransaction(miembro.id, 'clear', items.map(it => ({ nombre: (catalogoMap.get(it.itemId) || {}).nombre || it.itemId, qty: it.qty })), totalValor);
        }
        toast('Inventario vaciado');
        mostrarInventarioMiembro(miembro);
      } catch (err) { console.error(err); toast('Error vaciando inventario: ' + (err.message || err), 'error'); }
    });

    if (modal) {
      modal.hidden = false;
      requestAnimationFrame(() => modal.classList.add('active'));
    } else {
      console.error('modal-inventario no encontrado en DOM');
    }
  } catch (err) {
    console.error('mostrarInventarioMiembro error:', err);
    toast('Error abriendo inventario: ' + (err.message || err), 'error');
  }
}

// =====================================================
// INIT UI
// =====================================================
document.addEventListener('DOMContentLoaded', () => {
  const activeNav = document.querySelector('.nav-btn.active') || document.querySelector('.nav-btn[data-view]');
  if (activeNav?.dataset.view) {
    activeNav.classList.add('active');
    switchToView(activeNav.dataset.view);
  }

  const actividadSel = byId('actividad');
  if (actividadSel) createCustomSelectFromNative(actividadSel);

  // el checkbox de "500 aportaciones" se sustituye por un botón
  (function initMi500Toggle() {
    const chk = byId('mi-500');
    if (!chk) return;

    const labelWrap = chk.closest('.checkbox-label') || chk.parentNode;
    chk.style.display = 'none';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'mi-500-btn';
    btn.className = 'mi-500-btn';

    const icon = document.createElement('span');
    icon.className = 'mi-500-icon';
    const txt = document.createElement('span');
    txt.className = 'mi-500-text';
    btn.appendChild(icon);
    btn.appendChild(txt);

    if (labelWrap) {
      labelWrap.querySelector('span')?.remove();
      labelWrap.appendChild(btn);
    } else {
      chk.parentNode.insertBefore(btn, chk.nextSibling);
    }

    const syncBtn = () => {
      const is = !!chk.checked;
      icon.textContent = is ? '🏆' : '❌';
      txt.textContent = is ? 'Tiene 500 aportaciones' : 'No tiene 500 (activar)';
      btn.classList.toggle('active', is);
      btn.setAttribute('aria-pressed', is ? 'true' : 'false');
    };

    btn.addEventListener('click', () => { chk.checked = !chk.checked; syncBtn(); });
    chk.addEventListener('change', syncBtn);
    syncBtn();
  })();

  if (!membersLocal.length) cargarDatosIniciales().catch(() => { });
});
