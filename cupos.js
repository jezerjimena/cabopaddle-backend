'use strict';
/* ══════════════════════════════════════════════════════════════════════════
   cabopaddle — CUPOS (disponibilidad por turno)
   ──────────────────────────────────────────────────────────────────────────
   Qué hace: lleva la cuenta de cuántos lugares, tablas y kayaks quedan en cada
   turno de cada día, para que la página nunca venda de más.

   Reglas (cámbialas aquí y en booking.js del sitio):
     · 2 turnos al día: Turno 1 de 6:00 a 9:00 y Turno 2 de 10:00 a 12:00.
     · Cada turno: máximo 8 personas, 8 tablas y 4 kayaks. El kayak es DOBLE
       y va siempre con 2 personas (nunca 1).
     · Una salida PRIVADA se lleva el turno completo: solo se puede reservar si
       el turno está vacío, y mientras exista nadie más puede entrar.
     · Un lugar se APARTA 15 minutos mientras el cliente paga ("hold") y pasa a
       reservado cuando el pago se confirma. Si no paga, el lugar se libera solo.

   Dónde se guarda: en Upstash Redis (base de datos gratis), por su API REST.
   Cada turno es UNA llave con la lista de reservas dentro. Para que dos clientes
   simultáneos no se lleven el mismo lugar, cada cambio se hace con un
   "cerrojo" (SET ... NX) sobre ese turno.

   Este archivo NO sabe nada de PayPal ni de correos: solo cuenta lugares.
   Se le entrega la función que habla con Redis (así se prueba sin internet).
   ══════════════════════════════════════════════════════════════════════════ */
const crypto = require('crypto');

const CAPACIDAD = { personas: 8, tablas: 8, kayaks: 4 };   // el kayak es doble
const TURNOS = {
  1: { inicio: '06:00', fin: '09:00' },
  2: { inicio: '10:00', fin: '12:00' }
};
const MINUTOS_APARTADO = 15;
const ZONA = 'America/Mazatlan';

/* ── Fechas y horas (la hora de Cabo, no la del servidor ni la del cliente) ── */
function desfaseZona(fecha) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: ZONA, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  const p = {};
  dtf.formatToParts(fecha).forEach(x => { p[x.type] = x.value; });
  const comoUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour === '24' ? 0 : p.hour, p.minute, p.second);
  return (comoUTC - Math.floor(fecha.getTime() / 1000) * 1000) / 60000;
}
function instante(fechaISO, hhmm) {
  const f = String(fechaISO).split('-').map(Number);
  const h = String(hhmm).split(':').map(Number);
  const base = Date.UTC(f[0], f[1] - 1, f[2], h[0], h[1]);
  let ts = base;
  for (let i = 0; i < 2; i++) ts = base - desfaseZona(new Date(ts)) * 60000;
  return ts;
}
function fechaValida(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
function inicioTurnoMs(fecha, turno) { return instante(fecha, TURNOS[turno].inicio); }

/* ── Equipo: tablas y kayaks ────────────────────────────────────────────────
   Cada tabla lleva 1 persona y cada kayak lleva EXACTAMENTE 2. Las personas
   que NO van en tabla van en kayak, así que tablas + 2 × kayaks = personas.  */
function validarEquipo(personas, tablas, kayaks) {
  const p = parseInt(personas, 10) || 0, t = parseInt(tablas, 10) || 0, k = parseInt(kayaks, 10) || 0;
  if (p < 1) return { ok: false, motivo: 'sin_personas' };
  if (t < 0 || k < 0) return { ok: false, motivo: 'negativo' };
  if (t > CAPACIDAD.tablas) return { ok: false, motivo: 'demasiadas_tablas' };
  if (k > CAPACIDAD.kayaks) return { ok: false, motivo: 'demasiados_kayaks' };
  const enKayak = p - t;                                    // personas que van en kayak
  if (enKayak < 0) return { ok: false, motivo: 'mas_tablas_que_personas' };
  if (enKayak > 2 * k) return { ok: false, motivo: 'faltan_asignar', faltan: enKayak - 2 * k };
  if (enKayak < 2 * k) return { ok: false, motivo: 'kayaks_de_mas', sobran: k - Math.floor(enKayak / 2) };
  return { ok: true, enKayak };
}

/* ── Cuentas de un turno ───────────────────────────────────────────────── */
function uso(reservas) {
  const u = { personas: 0, tablas: 0, kayaks: 0, privada: false, cerrado: false, n: reservas.length };
  reservas.forEach(r => {
    u.personas += r.personas || 0; u.tablas += r.tablas || 0; u.kayaks += r.kayaks || 0;
    if (r.privada) u.privada = true;
    if (r.estado === 'cierre') u.cerrado = true;
  });
  return u;
}
function libres(u) {
  return {
    personas: Math.max(0, CAPACIDAD.personas - u.personas),
    tablas: Math.max(0, CAPACIDAD.tablas - u.tablas),
    kayaks: Math.max(0, CAPACIDAD.kayaks - u.kayaks)
  };
}
/* ¿Cabe este pedido en el turno? Devuelve el motivo exacto si no. */
function evaluar(reservas, pedido) {
  const u = uso(reservas), l = libres(u);
  if (u.cerrado) return { ok: false, motivo: 'cerrado', libres: l };
  if (u.privada) return { ok: false, motivo: 'privada_ocupada', libres: l };
  if (pedido.privada) {
    if (u.n > 0) return { ok: false, motivo: 'ya_hay_reservas', libres: l };
  } else {
    if (pedido.personas > l.personas) return { ok: false, motivo: 'sin_lugares', libres: l };
  }
  if (pedido.tablas > l.tablas) return { ok: false, motivo: 'sin_tablas', libres: l };
  if (pedido.kayaks > l.kayaks) return { ok: false, motivo: 'sin_kayaks', libres: l };
  return { ok: true, libres: l };
}

function normalizar(p) {
  return {
    personas: Math.max(0, parseInt(p.personas, 10) || 0),
    tablas: Math.max(0, parseInt(p.tablas, 10) || 0),
    kayaks: Math.max(0, parseInt(p.kayaks, 10) || 0),
    privada: p.privada === true
  };
}
const nuevoId = (pref) => pref + crypto.randomBytes(6).toString('hex');

/* ══════════════ La tienda de cupos ══════════════
   ejecutar(['GET', 'llave']) -> habla con Redis y devuelve el resultado.      */
function crear(ejecutar, opciones) {
  const reloj = (opciones && opciones.reloj) || Date.now;
  const apartadoMs = ((opciones && opciones.minutosApartado) || MINUTOS_APARTADO) * 60000;
  const pausa = (ms) => new Promise(r => setTimeout(r, ms));
  const esperaCerrojo = (opciones && opciones.esperaCerrojo) || [60, 180];
  const llave = (fecha, turno) => `slot:${fecha}:${turno}`;

  const ttlSegundos = (fecha) => {
    const f = Date.parse(fecha + 'T12:00:00Z');
    return Math.max(86400, Math.ceil((f - reloj()) / 1000) + 120 * 86400);   // hasta 120 días después
  };

  /* Reservas vigentes: se descartan los apartados que ya vencieron. */
  async function leer(fecha, turno) {
    const crudo = await ejecutar(['GET', llave(fecha, turno)]);
    const todas = crudo ? (JSON.parse(crudo).reservas || []) : [];
    const t = reloj();
    return todas.filter(r => !(r.expira && r.expira <= t));
  }
  async function escribir(fecha, turno, reservas) {
    await ejecutar(['SET', llave(fecha, turno), JSON.stringify({ v: 1, reservas }), 'EX', String(ttlSegundos(fecha))]);
  }
  async function conCerrojo(fecha, turno, fn) {
    const k = 'lock:' + llave(fecha, turno), token = crypto.randomBytes(8).toString('hex');
    for (let i = 0; i < 40; i++) {
      const ok = await ejecutar(['SET', k, token, 'NX', 'PX', '8000']);
      if (ok === 'OK') {
        try { return await fn(); }
        finally { try { if ((await ejecutar(['GET', k])) === token) await ejecutar(['DEL', k]); } catch (e) { /* vence solo */ } }
      }
      await pausa(esperaCerrojo[0] + Math.floor(Math.random() * (esperaCerrojo[1] - esperaCerrojo[0])));
    }
    const err = new Error('El calendario está ocupado, intenta de nuevo en un momento');
    err.codigo = 'ocupado';
    throw err;
  }

  /* ── Lo que ve el público (solo números, nada de nombres) ── */
  async function disponibilidad(fecha) {
    const salida = {};
    for (const turno of [1, 2]) {
      const rs = await leer(fecha, turno), u = uso(rs), l = libres(u);
      salida[turno] = {
        personasLibres: u.cerrado || u.privada ? 0 : l.personas,
        tablasLibres: u.cerrado || u.privada ? 0 : l.tablas,
        kayaksLibres: u.cerrado || u.privada ? 0 : l.kayaks,
        privadaDisponible: u.n === 0,
        cerrado: u.cerrado
      };
    }
    return salida;
  }

  /* ── Apartar un lugar mientras el cliente paga ── */
  async function apartar(fecha, turno, pedido, datos) {
    const p = normalizar(pedido);
    return conCerrojo(fecha, turno, async () => {
      const rs = await leer(fecha, turno);
      const ev = evaluar(rs, p);
      if (!ev.ok) return ev;
      const id = nuevoId('h');
      rs.push(Object.assign({ id, estado: 'hold', creado: reloj(), expira: reloj() + apartadoMs }, p, datos || {}));
      await escribir(fecha, turno, rs);
      return { ok: true, id };
    });
  }

  /* ── Justo antes de cobrar: el apartado sigue ahí (o se vuelve a apartar) ── */
  async function refrescar(fecha, turno, id, pedido) {
    const p = normalizar(pedido);
    return conCerrojo(fecha, turno, async () => {
      const rs = await leer(fecha, turno);
      const i = rs.findIndex(r => r.id === id);
      if (i >= 0) {
        if (rs[i].estado === 'hold') rs[i].expira = reloj() + apartadoMs;
        await escribir(fecha, turno, rs);
        return { ok: true, id };
      }
      const ev = evaluar(rs, p);          // venció: se intenta apartar de nuevo con el mismo id
      if (!ev.ok) return ev;
      rs.push(Object.assign({ id, estado: 'hold', creado: reloj(), expira: reloj() + apartadoMs }, p));
      await escribir(fecha, turno, rs);
      return { ok: true, id, reapartado: true };
    });
  }

  /* ── Pago confirmado: el apartado pasa a reservado ── */
  async function confirmar(fecha, turno, id, pedido, datos) {
    const p = normalizar(pedido);
    return conCerrojo(fecha, turno, async () => {
      const rs = await leer(fecha, turno);
      const i = rs.findIndex(r => r.id === id);
      const fijo = Object.assign({ id, estado: 'pagada', creado: reloj(), expira: null }, p, datos || {});
      if (i >= 0) {
        rs[i] = Object.assign({}, rs[i], datos || {}, { estado: 'pagada', expira: null });
      } else {
        const ev = evaluar(rs, p);
        if (!ev.ok) return ev;            // ya no hay lugar: hay que reembolsar
        rs.push(fijo);
      }
      await escribir(fecha, turno, rs);
      return { ok: true, id };
    });
  }

  /* ── El pago no se completó: se libera el lugar ── */
  async function liberar(fecha, turno, id) {
    return conCerrojo(fecha, turno, async () => {
      const rs = await leer(fecha, turno);
      const resto = rs.filter(r => !(r.id === id && r.estado === 'hold'));
      if (resto.length !== rs.length) await escribir(fecha, turno, resto);
      return { ok: true };
    });
  }

  /* ── Administrador (con nombres y teléfonos) ── */
  async function dia(fecha) {
    const salida = {};
    for (const turno of [1, 2]) {
      const rs = await leer(fecha, turno), u = uso(rs);
      salida[turno] = { reservas: rs, libres: libres(u), cerrado: u.cerrado, privada: u.privada };
    }
    return salida;
  }
  async function bloquear(fecha, turno, nota) {
    return conCerrojo(fecha, turno, async () => {
      const rs = await leer(fecha, turno);
      if (rs.some(r => r.estado === 'cierre')) return { ok: true, yaEstaba: true };
      const id = nuevoId('c');
      rs.push({ id, estado: 'cierre', privada: true, personas: 0, tablas: 0, kayaks: 0, nota: String(nota || '').slice(0, 120), creado: reloj(), expira: null });
      await escribir(fecha, turno, rs);
      return { ok: true, id };
    });
  }
  async function agregarManual(fecha, turno, pedido, datos, forzar) {
    const p = normalizar(pedido);
    return conCerrojo(fecha, turno, async () => {
      const rs = await leer(fecha, turno);
      if (!forzar) { const ev = evaluar(rs, p); if (!ev.ok) return ev; }
      const id = nuevoId('m');
      rs.push(Object.assign({ id, estado: 'manual', creado: reloj(), expira: null }, p, datos || {}));
      await escribir(fecha, turno, rs);
      return { ok: true, id };
    });
  }
  async function quitar(fecha, turno, id) {
    return conCerrojo(fecha, turno, async () => {
      const rs = await leer(fecha, turno);
      const resto = rs.filter(r => r.id !== id);
      if (resto.length === rs.length) return { ok: false, motivo: 'no_existe' };
      await escribir(fecha, turno, resto);
      return { ok: true };
    });
  }

  return { disponibilidad, apartar, refrescar, confirmar, liberar, dia, bloquear, agregarManual, quitar, leer };
}

/* ── Conexión real: Upstash Redis por su API REST ── */
function ejecutorUpstash(axios, url, token) {
  return async function ejecutar(cmd) {
    const r = await axios({ url, method: 'post', timeout: 8000, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, data: cmd });
    if (r.data && r.data.error) throw new Error('Redis: ' + r.data.error);
    return r.data ? r.data.result : null;
  };
}

/* ── Base de datos de mentiras para las pruebas (misma interfaz que Redis) ── */
function memoria(reloj) {
  const ahora = reloj || Date.now;
  const datos = new Map();
  return async function ejecutar(cmd) {
    await Promise.resolve();                        // cede el turno, como una llamada de red
    const [op, k, ...r] = cmd;
    const e = datos.get(k);
    const vivo = e && !(e.vence && e.vence <= ahora());
    switch (String(op).toUpperCase()) {
      case 'GET': return vivo ? e.valor : null;
      case 'DEL': { const existia = !!vivo; datos.delete(k); return existia ? 1 : 0; }
      case 'SET': {
        const valor = r[0]; let nx = false, vence = null;
        for (let i = 1; i < r.length; i++) {
          const f = String(r[i]).toUpperCase();
          if (f === 'NX') nx = true;
          else if (f === 'EX') vence = ahora() + Number(r[++i]) * 1000;
          else if (f === 'PX') vence = ahora() + Number(r[++i]);
        }
        if (nx && vivo) return null;
        datos.set(k, { valor, vence });
        return 'OK';
      }
      default: throw new Error('comando no soportado en la base de pruebas: ' + op);
    }
  };
}

module.exports = {
  CAPACIDAD, TURNOS, MINUTOS_APARTADO,
  crear, ejecutorUpstash, memoria,
  validarEquipo, evaluar, uso, libres, fechaValida, inicioTurnoMs, instante
};
