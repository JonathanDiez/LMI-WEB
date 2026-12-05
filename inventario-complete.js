(function () {
  'use strict';

  // ====================================
  // AUDIO — Web Audio API (sin archivos externos)
  // ====================================

  const SOUND_KEY = 'lm-sound';
  let muted = false;
  try { muted = localStorage.getItem(SOUND_KEY) === 'off'; } catch { }

  let ctx = null;
  let master = null;

  function getCtx() {
    if (!ctx) {
      try {
        ctx = new (window.AudioContext || window.webkitAudioContext)();
        master = ctx.createGain();
        master.gain.value = 0.9;
        const comp = ctx.createDynamicsCompressor();
        master.connect(comp);
        comp.connect(ctx.destination);
      } catch { return null; }
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => { });
    return ctx;
  }

  /**
   * Tono sintético breve.
   * @param {number} freq    Hz
   * @param {number} dur     segundos
   * @param {string} type    sine | square | sawtooth | triangle
   * @param {number} gain    0-1
   * @param {number} delay   segundos de retraso
   * @param {number|null} slideTo  frecuencia final (barrido)
   */
  function tone(freq = 440, dur = 0.12, type = 'sine', gain = 0.08, delay = 0, slideTo = null) {
    if (muted) return;
    const c = getCtx();
    // Si el navegador aún no permite audio (sin gesto del usuario) no encolamos nada
    if (!c || c.state !== 'running') return;

    const t = c.currentTime + delay;
    const osc = c.createOscillator();
    const g = c.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t + dur);

    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(gain, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    osc.connect(g);
    g.connect(master);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  }

  const SFX = {
    click()   { tone(880, 0.06, 'sine', 0.07); },
    hover()   { tone(1300, 0.035, 'sine', 0.016); },
    nav()     { tone(660, 0.09, 'sine', 0.08); tone(880, 0.07, 'sine', 0.06, 0.06); },
    select()  { tone(740, 0.07, 'triangle', 0.07); tone(990, 0.06, 'sine', 0.05, 0.05); },
    toggle()  { tone(520, 0.05, 'triangle', 0.07); tone(780, 0.07, 'triangle', 0.07, 0.05); },
    addRow()  { tone(500, 0.08, 'sine', 0.07); tone(750, 0.07, 'sine', 0.05, 0.06); },
    copy()    { tone(1000, 0.05, 'sine', 0.07); tone(1500, 0.08, 'sine', 0.07, 0.05); },
    delete()  { tone(420, 0.14, 'triangle', 0.08, 0, 180); },
    open()    { tone(440, 0.08, 'sine', 0.07); tone(660, 0.09, 'sine', 0.06, 0.06); },
    close()   { tone(660, 0.07, 'sine', 0.06); tone(440, 0.09, 'sine', 0.06, 0.05); },
    confirm() { tone(392, 0.1, 'triangle', 0.08); tone(392, 0.12, 'triangle', 0.08, 0.12); },
    notify()  { tone(990, 0.08, 'sine', 0.05); },
    success() { [523, 659, 784].forEach((f, i) => tone(f, i === 2 ? 0.16 : 0.1, 'sine', 0.09, i * 0.08)); },
    error()   { tone(200, 0.14, 'sawtooth', 0.07); tone(150, 0.16, 'sawtooth', 0.06, 0.1); },
    welcome() { [392, 523, 659, 784].forEach((f, i) => tone(f, 0.18, 'sine', 0.07, i * 0.09)); }
  };

  // El contexto de audio solo puede arrancar tras un gesto del usuario
  document.addEventListener('pointerdown', getCtx, { once: true });

  // ====================================
  // SONIDOS POR INTERACCIÓN (delegación, una sola vez)
  // ====================================

  // Orden importa: gana la primera coincidencia. null = sin sonido propio.
  const CLICK_MAP = [
    ['.sound-toggle', null],
    ['.nav-btn', 'nav'],
    ['#btn-add-item', 'addRow'],
    ['.btn-copy', 'copy'],
    ['.btn-delete,.btn-remove-item,.item-delete', 'delete'],
    ['.btn-toggle-500,.mi-500-btn', 'toggle'],
    ['.sugerencias > div', 'select'],
    ['#confirm-cancelar,#edit-cancel', 'close'],
    ['.custom-select-trigger,.btn-edit-item,.btn-pri,.btn-sec', 'click']
  ];

  const HOVER_SEL = '.nav-btn,.inventario-card,.miembro-card,.catalogo-item,.item-card';

  function bindSounds() {
    // capture = true: no depende de stopPropagation en los handlers de la app
    document.addEventListener('click', (e) => {
      for (const [sel, name] of CLICK_MAP) {
        if (e.target.closest(sel)) { if (name) SFX[name](); return; }
      }
    }, true);

    // Hover suave, con límite de frecuencia
    let lastEl = null;
    let lastT = 0;
    document.addEventListener('pointerover', (e) => {
      if (e.pointerType === 'touch') return;
      const el = e.target.closest(HOVER_SEL);
      if (!el || el === lastEl) return;
      lastEl = el;
      const now = performance.now();
      if (now - lastT < 70) return;
      lastT = now;
      SFX.hover();
    }, { passive: true });

    document.addEventListener('pointerout', (e) => {
      if (lastEl && !lastEl.contains(e.relatedTarget)) lastEl = null;
    }, { passive: true });
  }

  // Sonido según el tipo de aviso (error / éxito / info)
  function watchToasts() {
    const box = document.getElementById('toasts');
    if (!box) return;
    new MutationObserver((list) => {
      for (const m of list) {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.classList.contains('error')) SFX.error();
          else if (n.classList.contains('success')) SFX.success();
          else SFX.notify();
        }
      }
    }).observe(box, { childList: true });
  }

  // Sonido al mostrar/ocultar un elemento (cubre Escape, clic fuera, sesión caducada…)
  function watchHidden(id, onShow, onHide) {
    const el = document.getElementById(id);
    if (!el) return;
    let wasHidden = el.hidden;
    new MutationObserver(() => {
      if (el.hidden === wasHidden) return;
      wasHidden = el.hidden;
      const cb = wasHidden ? onHide : onShow;
      if (cb) cb();
    }).observe(el, { attributes: true, attributeFilter: ['hidden'] });
  }

  // ====================================
  // BOTONES FLOTANTES
  // ====================================

  function initSoundToggle() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sound-toggle';

    const paint = () => {
      btn.textContent = muted ? '🔇' : '🔊';
      btn.title = muted ? 'Activar sonidos' : 'Silenciar sonidos';
      btn.setAttribute('aria-label', btn.title);
    };

    btn.addEventListener('click', () => {
      muted = !muted;
      try { localStorage.setItem(SOUND_KEY, muted ? 'off' : 'on'); } catch { }
      paint();
      if (!muted) SFX.click();
    });

    paint();
    document.body.appendChild(btn);
  }

  function initScrollTop() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'scroll-to-top';
    btn.textContent = '↑';
    btn.title = 'Volver arriba';
    btn.setAttribute('aria-label', 'Volver arriba');
    btn.addEventListener('click', () => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      SFX.click();
    });
    document.body.appendChild(btn);

    let ticking = false;
    window.addEventListener('scroll', () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        btn.classList.toggle('visible', window.scrollY > 400);
        ticking = false;
      });
    }, { passive: true });
  }

  // ====================================
  // CONTADOR ANIMADO DEL TOTAL A PAGAR
  // ====================================

  function initCountUp() {
    const el = document.getElementById('total-pagar');
    if (!el) return;

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const parse = (s) => Number(String(s).replace(/\D/g, '')) || 0;
    const fmt = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ' $';
    const opts = { childList: true, characterData: true, subtree: true };

    let shown = parse(el.textContent);
    let raf = 0;

    // Escribir sin disparar de nuevo el observer
    const write = (txt) => { obs.disconnect(); el.textContent = txt; obs.observe(el, opts); };

    const obs = new MutationObserver(() => {
      const target = parse(el.textContent);
      if (target === shown) return;
      if (reduce) { shown = target; return; }

      cancelAnimationFrame(raf);
      const from = shown;
      const t0 = performance.now();
      const dur = 700;
      write(fmt(from)); // evita el parpadeo del valor final

      const step = (now) => {
        const p = Math.min((now - t0) / dur, 1);
        shown = from + (target - from) * (1 - Math.pow(1 - p, 3)); // easeOutCubic
        write(fmt(shown));
        if (p < 1) raf = requestAnimationFrame(step);
        else shown = target;
      };
      raf = requestAnimationFrame(step);
    });

    obs.observe(el, opts);
  }

  // ====================================
  // INICIALIZACIÓN
  // ====================================

  function init() {
    try { localStorage.removeItem('theme'); } catch { } // resto del antiguo selector de tema

    initSoundToggle();
    initScrollTop();
    initCountUp();
    bindSounds();
    watchToasts();

    watchHidden('modal-inventario', SFX.open, SFX.close);
    watchHidden('modal-confirm', SFX.confirm, null);
    watchHidden('seccion-dashboard', SFX.welcome, SFX.close);

    window.SFX = SFX;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();
