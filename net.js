/* Conexión de la app con la planilla + modo sin señal.
   - Reemplaza google.script.run: cada llamada va por internet al Apps Script con la clave de la persona.
   - Las ventas se guardan primero en el celular (cola) y se envían cuando hay señal. Cada una lleva un id,
     así un reintento nunca la carga dos veces.
   - Lo que no se puede hacer sin señal (pagar, editar, deshacer) avisa; no se guarda nada a medias. */
(function () {
  'use strict';
  var CFG = window.TINI_CFG || {};
  var FNS = ['getInit', 'getHoy', 'addVenta', 'getVentas', 'editVenta', 'borrarVenta', 'getSaldo', 'saldar', 'saldarLuqui', 'getHistorial', 'deshacer'];

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function jget(k, d) { try { var v = JSON.parse(lsGet(k)); return v == null ? d : v; } catch (e) { return d; } }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function hoyLocal() { var d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
  function num(x) { var v = parseFloat(String(x == null ? '' : x).replace(',', '.')); return isNaN(v) ? 0 : v; }
  function money(n) { return '$' + Math.round(Math.abs(n)).toLocaleString('es-AR'); }

  var KEY = lsGet('dya_key') || '';
  var cola = jget('dya_cola', []);       // ventas sin enviar: { cid, args:[venta], ts, err? }
  var offline = false;
  var flushP = null;

  function netErr(m) { var e = new Error(m || 'Sin señal'); e.net = true; return e; }

  /* ---------- pedido al Apps Script ---------- */
  function post(fn, args, cid, ms) {
    return new Promise(function (res, rej) {
      if (!CFG.API_URL || /PEGAR_ACA/.test(CFG.API_URL)) { rej(new Error('Falta configurar la dirección del servidor (config.js).')); return; }
      var ctl = window.AbortController ? new AbortController() : null;
      var t = setTimeout(function () { if (ctl) ctl.abort(); }, ms || 20000);
      fetch(CFG.API_URL, { method: 'POST', body: JSON.stringify({ k: KEY, fn: fn, args: args, cid: cid }), signal: ctl ? ctl.signal : undefined, redirect: 'follow' })
        .then(function (r) { return r.text(); })
        .then(function (txt) {
          clearTimeout(t);
          var j; try { j = JSON.parse(txt); } catch (e) { offline = true; pintar(); rej(netErr()); return; }   // p. ej. wifi con portal: se toma como "sin señal"
          offline = false;
          if (j.ok) { pintar(); res(j.r); return; }
          pintar();
          if (j.e === 'CLAVE_INVALIDA') { pedirClave('Esa clave no es válida. Revisala o pedí una nueva.'); rej(new Error('Clave inválida.')); return; }
          rej(new Error(j.e));
        })
        .catch(function () { clearTimeout(t); offline = true; pintar(); rej(netErr()); });
    });
  }

  /* ---------- cola de ventas ---------- */
  function guardarCola() { lsSet('dya_cola', JSON.stringify(cola)); pintar(); }
  function pendientes() { return cola.filter(function (x) { return !x.err; }); }

  function correr() {
    var pend = pendientes(), enviadas = 0, seq = Promise.resolve(true);
    pend.forEach(function (it) {
      seq = seq.then(function (sigue) {
        if (!sigue) return false;
        return post('addVenta', it.args, it.cid, 25000).then(function (r) {
          it.done = true; it.res = r; enviadas++;
          var i = cola.indexOf(it); if (i >= 0) cola.splice(i, 1);
          guardarCola(); return true;
        }, function (e) {
          if (e.net) return false;                 // sin señal: se corta y se reintenta después
          it.err = e.message; guardarCola(); return true;   // la planilla la rechazó: queda marcada para que la vean
        });
      });
    });
    return seq.then(function () { if (enviadas) { try { window.dispatchEvent(new Event('dya-sync')); } catch (e) {} } return enviadas; });
  }
  function flush() { flushP = (flushP || Promise.resolve()).then(correr).catch(function () { return 0; }); return flushP; }

  function fakeRes(d) {
    return { filas: 1 + (d.bombilla ? 1 : 0), importe: Math.round(num(d.precio) * 1000), bombilla: !!d.bombilla, luqui: 0, offline: true };
  }
  function addVentaQ(d) {
    var it = { cid: uid(), args: [d], ts: Date.now() };
    cola.push(it); guardarCola();
    return flush().then(function () {
      if (it.done) return it.res;
      if (it.err) { var i = cola.indexOf(it); if (i >= 0) cola.splice(i, 1); guardarCola(); throw new Error(it.err); }  // error de carga: se corrige ahora
      return fakeRes(d);
    });
  }

  /* ---------- cache de lo último que se vio ---------- */
  function sumaPendHoy() {
    var hoy = hoyLocal(), tot = 0, n = 0;
    pendientes().forEach(function (it) {
      var d = it.args[0]; if (String(d.fecha) !== hoy) return;
      var p = num(d.precio); tot += p; if (p > 0) n++;
    });
    return { total: Math.round(tot * 1000), ventas: n };
  }
  function conPend(r, hoyAlDia) {
    var s = sumaPendHoy();
    return { total: r.total + s.total, ventas: r.ventas + s.ventas };
  }

  function exec(fn, args) {
    if (!KEY) { pedirClave(); return Promise.reject(new Error('Ingresá tu clave para empezar.')); }
    if (fn === 'addVenta') return addVentaQ(args[0]);
    return post(fn, args).then(function (r) {
      if (fn === 'getInit') lsSet('dya_c_init', JSON.stringify(r));
      if (fn === 'getHoy') { lsSet('dya_c_hoy', JSON.stringify({ fecha: hoyLocal(), r: r })); r = conPend(r); }
      if (fn === 'getSaldo') lsSet('dya_c_saldo', JSON.stringify({ ts: Date.now(), r: r }));
      return r;
    }, function (e) {
      if (!e.net) throw e;
      if (fn === 'getInit') { var c = jget('dya_c_init', null); if (c) return c; throw new Error('La primera vez necesito internet para bajar la lista de productos.'); }
      if (fn === 'getHoy') { var h = jget('dya_c_hoy', null); return conPend(h && h.fecha === hoyLocal() ? h.r : { total: 0, ventas: 0 }); }
      if (fn === 'getVentas') { var v = jget('dya_ventas', null); if (v) return v; throw new Error('Sin señal: no tengo ventas guardadas para mostrar.'); }
      if (fn === 'getSaldo') {
        var s = jget('dya_c_saldo', null);
        if (s) { s.r._cache = s.ts; return s.r; }
        throw new Error('Sin señal: todavía no hay un saldo guardado.');
      }
      throw new Error('Sin señal: esto necesita internet.');
    });
  }

  /* ---------- reemplazo de google.script.run ---------- */
  function mk(ok, fail) {
    var o = { withSuccessHandler: function (f) { return mk(f, fail); }, withFailureHandler: function (f) { return mk(ok, f); } };
    FNS.forEach(function (n) {
      o[n] = function () {
        var a = Array.prototype.slice.call(arguments);
        exec(n, a).then(function (r) { if (ok) ok(r); }, function (e) { if (fail) fail(e); });
      };
    });
    return o;
  }
  window.google = { script: { run: mk(null, null) } };

  /* ---------- pantalla de clave ---------- */
  function pedirClave(msg) {
    var b = document.getElementById('dya-clave');
    if (!b) {
      b = document.createElement('div'); b.id = 'dya-clave';
      b.style.cssText = 'position:fixed;inset:0;z-index:100;background:#fff7fa;display:flex;align-items:center;justify-content:center;padding:24px;font-family:Arial,Helvetica,sans-serif';
      b.innerHTML = '<div style="max-width:380px;width:100%;text-align:center">' +
        '<img src="apple-touch-icon.png" alt="" style="width:120px;border-radius:24px;margin-bottom:14px">' +
        '<h2 style="margin:0 0 8px;color:#3F8E7C">Bienvenida</h2>' +
        '<p style="color:#6b5a62;margin:0 0 14px">Pegá la clave que te pasó Luqui. Se pide una sola vez en este celular.</p>' +
        '<input id="dya-k" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="Tu clave" style="width:100%;box-sizing:border-box;padding:14px;font-size:17px;border:1px solid #F29CC2;border-radius:12px;text-align:center">' +
        '<div id="dya-km" style="color:#c0392b;min-height:22px;margin:8px 0;font-size:14px"></div>' +
        '<button id="dya-kb" style="width:100%;padding:15px;font-size:17px;border:0;border-radius:12px;background:#82C1B3;color:#14342d;font-weight:bold">Entrar</button></div>';
      document.body.appendChild(b);
      document.getElementById('dya-kb').onclick = function () {
        var v = (document.getElementById('dya-k').value || '').trim(), m = document.getElementById('dya-km');
        if (v.length < 12) { m.textContent = 'La clave es más larga. Pegala completa.'; return; }
        KEY = v; m.style.color = '#6b5a62'; m.textContent = 'Comprobando…';
        post('getInit', []).then(function (r) { lsSet('dya_key', v); lsSet('dya_c_init', JSON.stringify(r)); location.reload(); },
          function (e) { KEY = lsGet('dya_key') || ''; m.style.color = '#c0392b'; m.textContent = e.net ? 'No pude conectar. Revisá la señal e intentá de nuevo.' : (e.message || 'No funcionó.'); });
      };
    }
    if (msg) { var m = document.getElementById('dya-km'); if (m) { m.style.color = '#c0392b'; m.textContent = msg; } }
  }

  /* ---------- barra de estado y lista de ventas sin enviar ---------- */
  function pintar() {
    var bar = document.getElementById('dya-bar');
    if (!bar) {
      if (!document.body) return;
      bar = document.createElement('div'); bar.id = 'dya-bar';
      bar.style.cssText = 'position:fixed;left:0;right:0;bottom:calc(47px + env(safe-area-inset-bottom,0px));z-index:7;display:none;align-items:center;justify-content:space-between;gap:8px;padding:8px 14px;font:14px Arial,Helvetica,sans-serif;color:#fff';
      document.body.appendChild(bar);
    }
    var n = pendientes().length, e = cola.length - n, h = '', col = '#3F8E7C';
    if (e) { col = '#c0392b'; h = '<span>⚠ ' + e + (e === 1 ? ' venta no se pudo cargar' : ' ventas no se pudieron cargar') + ' · mirá “Ventas”</span>'; }
    else if (n && offline) { col = '#8a6d00'; h = '<span>📵 Sin señal · ' + n + (n === 1 ? ' venta sin enviar' : ' ventas sin enviar') + '</span><button id="dya-env" style="border:0;border-radius:8px;padding:6px 12px;background:#fff;color:#8a6d00;font-weight:bold">Reintentar</button>'; }
    else if (n) { col = '#8a6d00'; h = '<span>⏳ ' + n + (n === 1 ? ' venta sin enviar' : ' ventas sin enviar') + '</span><button id="dya-env" style="border:0;border-radius:8px;padding:6px 12px;background:#fff;color:#8a6d00;font-weight:bold">Enviar ahora</button>'; }
    else if (offline) { col = '#6b5a62'; h = '<span>📵 Sin señal · podés seguir cargando ventas</span>'; }
    bar.style.display = h ? 'flex' : 'none'; bar.style.background = col; bar.innerHTML = h;
    var b = document.getElementById('dya-env'); if (b) b.onclick = enviar;
    pintarCola();
  }
  function pintarCola() {
    var box = document.getElementById('cola-box'); if (!box) return;
    if (!cola.length) { box.innerHTML = ''; return; }
    box.innerHTML = '<div class="card"><b>Sin enviar (' + cola.length + ')</b><div class="vacio" style="padding:2px 0 6px;font-size:13px">Están guardadas en este celular. Se mandan solas cuando haya señal.</div>' +
      cola.map(function (it) {
        var d = it.args[0];
        return '<div class="fila"><span>' + esc(d.producto) + (Number(d.cantidad) > 1 ? ' ×' + esc(d.cantidad) : '') + (d.detalle ? ' · ' + esc(d.detalle) : '') +
          '<br><small>' + esc(d.quien) + ' · ' + esc(d.feria) + ' · ' + esc(String(d.fecha).slice(8, 10) + '/' + String(d.fecha).slice(5, 7)) + '</small>' +
          (it.err ? '<br><small style="color:#c0392b">No se pudo cargar: ' + esc(it.err) + '</small>' : '') + '</span>' +
          '<span style="text-align:right"><b>' + money(num(d.precio) * 1000) + '</b><br><button class="mini" style="margin-top:4px;padding:6px 10px;border-radius:8px;border:1px solid #F29CC2;background:#fff" onclick="DYA.quitar(\'' + it.cid + '\')">Borrar</button></span></div>';
      }).join('') + '</div>';
  }
  function quitar(cid) {
    if (!confirm('¿Borrar esta venta sin enviar? No se va a cargar en la planilla.')) return;
    cola = cola.filter(function (x) { return x.cid !== cid; });
    guardarCola(); try { window.dispatchEvent(new Event('dya-sync')); } catch (e) {}
  }
  function enviar() {
    flush().then(function () {
      var n = pendientes().length;
      if (typeof window.toast === 'function') {
        if (!n && !cola.length) window.toast('Todo enviado ✓');
        else if (n) window.toast('Todavía no hay señal. Quedan ' + n + ' sin enviar.', true);
      }
    });
  }

  window.DYA = { flush: flush, enviar: enviar, quitar: quitar, pintar: pintar, cola: function () { return cola.slice(); } };

  /* ---------- arranque ---------- */
  function iniciar() {
    pintar();
    if (!KEY) pedirClave();
    setTimeout(flush, 1500);
    setInterval(function () { if (pendientes().length && !document.hidden) flush(); }, 25000);
  }
  window.addEventListener('online', function () { offline = false; flush(); });
  window.addEventListener('offline', function () { offline = true; pintar(); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden && pendientes().length) flush(); });
  if ('serviceWorker' in navigator) window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function () {}); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar); else iniciar();
})();
