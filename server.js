require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const nodemailer = require('nodemailer');
const cupos = require('./cupos');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json());

const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID;
const PAYPAL_SECRET = process.env.PAYPAL_SECRET;
const PAYPAL_API = 'https://api-m.paypal.com';

// ── Correo (Gmail con contraseña de aplicación) ──────────────────
const EMAIL_USER = process.env.EMAIL_USER;
// Se eliminan espacios por si la contraseña de aplicación se pegó como "xxxx xxxx xxxx xxxx"
const EMAIL_APP_PASSWORD = (process.env.EMAIL_APP_PASSWORD || '').replace(/\s+/g, '') || undefined;
const EMAIL_DESTINO = process.env.EMAIL_DESTINO || EMAIL_USER || 'cabopaddle@gmail.com';

/* Render GRATIS bloquea las conexiones SMTP (puertos 25, 465 y 587), así que el
   correo por Gmail desde aquí nunca sale. Por eso el correo se manda con la API
   de Resend, que funciona por internet normal (HTTPS). Para activarlo basta la
   variable RESEND_API_KEY en Render. Si no existe, se intenta Gmail (SMTP), que
   solo funciona en un plan de pago de Render o en tu computadora. */
const RESEND_API_KEY = (process.env.RESEND_API_KEY || '').trim() || undefined;
const EMAIL_REMITENTE = process.env.EMAIL_REMITENTE || 'Cabo Paddle <reservas@cabopaddle.com.mx>';

/* ── Calendario de cupos (base de datos gratis en Upstash Redis) ────────────
   Variables en Render: UPSTASH_REDIS_REST_URL y UPSTASH_REDIS_REST_TOKEN.
   Sin ellas el calendario NO funciona y el servidor se porta como antes (sin
   revisar lugares), por eso hay que ponerlas ANTES de publicar la página nueva.
   ADMIN_CLAVE es la contraseña de tu pantalla privada (admin.html). */
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim();
const UPSTASH_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const ejecutarRedis = (UPSTASH_URL && UPSTASH_TOKEN) ? cupos.ejecutorUpstash(axios, UPSTASH_URL, UPSTASH_TOKEN) : null;
const almacen = ejecutarRedis ? cupos.crear(ejecutarRedis) : null;
const ADMIN_CLAVE = (process.env.ADMIN_CLAVE || '').trim();

const transporter = (EMAIL_USER && EMAIL_APP_PASSWORD)
  ? nodemailer.createTransport({
      service: 'gmail',
      auth: { user: EMAIL_USER, pass: EMAIL_APP_PASSWORD },
      // Si Gmail no contesta, se corta en segundos en vez de quedarse colgado.
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000
    })
  : null;

// ── Ayudas para el correo ────────────────────────────────────────
/* TODO lo que escribe el cliente (nombre, correo, teléfono, etiquetas...) se
   "escapa" antes de meterlo al HTML del correo: así un nombre con símbolos
   raros se ve como texto y nunca como un enlace o un formato metido a la
   fuerza en tu bandeja. */
function esc(v) {
  return String(v === undefined || v === null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Para el asunto: una sola línea, sin caracteres de control y no demasiado larga.
function lineaSegura(v, max) {
  return String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max || 80);
}

// Solo se usa como "responder a" si de verdad parece un correo.
function correoValido(v) {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s.length <= 120 && /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(s) ? s : undefined;
}

// "2026-10-20" -> "martes, 20 de octubre de 2026". Si no es una fecha real, se deja tal cual.
function fechaLarga(iso, corta, idioma) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return lineaSegura(iso, 40);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (isNaN(d.getTime()) || d.getUTCMonth() !== +m[2] - 1) return lineaSegura(iso, 40);
  return d.toLocaleDateString(idioma === 'en' ? 'en-US' : 'es-MX', corta
    ? { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }
    : { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

// "2026-10-20" -> "20 oct 2026" (compacta, para la descripción del pago).
function fechaCorta(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return lineaSegura(iso, 20);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (isNaN(d.getTime()) || d.getUTCMonth() !== +m[2] - 1) return lineaSegura(iso, 20);
  return d.toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).replace(/\./g, '');
}

/* Un solo lugar para mandar correos: por Resend si hay clave; si no, por Gmail.
   "clave" evita que un reintento mande el mismo correo dos veces (Resend la
   recuerda 24 horas). Si algo falla, lanza un error con el motivo. */
async function enviarMail({ to, subject, html, replyTo, clave }) {
  if (RESEND_API_KEY) {
    try {
      const r = await axios({
        url: 'https://api.resend.com/emails',
        method: 'post',
        timeout: 15000,
        headers: Object.assign({
          'Authorization': `Bearer ${RESEND_API_KEY}`,
          'Content-Type': 'application/json'
        }, clave ? { 'Idempotency-Key': clave } : {}),
        data: Object.assign({ from: EMAIL_REMITENTE, to: [to], subject, html }, replyTo ? { reply_to: replyTo } : {})
      });
      return { via: 'resend', id: r.data && r.data.id };
    } catch (e) {
      const d = e.response && e.response.data;
      const motivo = d && d.message ? `${d.name ? d.name + ': ' : ''}${d.message}` : e.message;
      throw new Error(`Resend (${(e.response && e.response.status) || 'sin respuesta'}): ${motivo}`);
    }
  }
  if (transporter) {
    await transporter.sendMail({ from: `"Cabo Paddle Web" <${EMAIL_USER}>`, to, replyTo, subject, html });
    return { via: 'smtp' };
  }
  throw new Error('No hay ningún servicio de correo configurado (falta RESEND_API_KEY)');
}

const ETIQUETA_TURNO = {
  es: { 1: 'Turno 1 · 6:00 – 9:00 am', 2: 'Turno 2 · 10:00 am – 12:00 pm' },
  en: { 1: 'Shift 1 · 6:00 – 9:00 am', 2: 'Shift 2 · 10:00 am – 12:00 pm' }
};
function etiquetaTurno(turno, idioma) {
  return ETIQUETA_TURNO[idioma === 'en' ? 'en' : 'es'][parseInt(turno, 10)] || '';
}
// "2 tablas · 1 kayak doble" (o "2 tablas+1 kayak" en corto, para la descripción de PayPal).
function equipoTexto(tablas, kayaks, idioma, corto) {
  const t = parseInt(tablas, 10) || 0, k = parseInt(kayaks, 10) || 0, en = idioma === 'en';
  const partes = [];
  if (t) partes.push(t + (en ? (t === 1 ? ' paddle board' : ' paddle boards') : (t === 1 ? ' tabla' : ' tablas')));
  if (k) partes.push(k + (en ? (k === 1 ? ' double kayak' : ' double kayaks') : (k === 1 ? (corto ? ' kayak' : ' kayak doble') : (corto ? ' kayaks' : ' kayaks dobles'))));
  return partes.join(corto ? '+' : ' · ');
}

function fila(etiqueta, valor) {
  if (valor === undefined || valor === null || valor === '') return '';
  return `<tr>
    <td style="padding:9px 16px;border-bottom:1px solid #f0ece4;color:#4C6470;font-size:14px;">${esc(etiqueta)}</td>
    <td style="padding:9px 16px;border-bottom:1px solid #f0ece4;color:#16323D;font-weight:bold;font-size:14px;text-align:right;">${esc(valor)}</td>
  </tr>`;
}

async function enviarCorreoReserva(reserva, captureData) {
  const captura = (((captureData || {}).purchase_units || [])[0] || {});
  const pago = (((captura.payments || {}).captures || [])[0] || {});
  const monto = pago.amount ? `$${pago.amount.value} ${pago.amount.currency_code}` : 'N/D';
  const pagador = (captureData || {}).payer || {};
  const nombrePagador = [((pagador.name || {}).given_name), ((pagador.name || {}).surname)].filter(Boolean).join(' ');

  /* El correo muestra las cuentas que hace el SERVIDOR, no las que mando el
     navegador, y avisa si lo que se cobró no coincide con ellas. */
  const c = cotizar(reserva.paquete, reserva.adultos, reserva.ninos, reserva.conFotos === true);
  const cuenta = c.error ? null : c;
  const cobrado = pago.amount ? Math.round(Number(pago.amount.value)) : null;
  const esperado = cuenta ? cuenta.total : null;
  const avisoMonto = (cuenta && cobrado !== null && cobrado !== esperado)
    ? `<p style="margin:14px 26px 0;padding:10px 14px;background:#FBEDEC;color:#B4453C;border-radius:8px;font-size:13px;">⚠️ <strong>Revisa este cobro:</strong> se cobraron $${cobrado} y por las reglas de precio debían ser $${esperado}.</p>`
    : '';

  const avisoSinCupo = reserva.sinCupo
    ? `<p style="margin:14px 26px 0;padding:10px 14px;background:#FBEDEC;color:#B4453C;border-radius:8px;font-size:13px;">⚠️ <strong>Esta reserva no quedó apartada en el calendario</strong> (se creó antes de activarlo). Confirma con el cliente por WhatsApp que haya lugar y apúntala en tu pantalla privada.</p>`
    : '';

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;background:#FBF7F0;padding:24px;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #eee;">
      <div style="background:#16323D;padding:22px 26px;">
        <h1 style="margin:0;color:#ffffff;font-size:20px;">🌊 Nueva reserva pagada</h1>
        <p style="margin:6px 0 0;color:#8FBAC9;font-size:13px;">Cabo Paddle — notificación automática</p>
      </div>

      ${avisoSinCupo}
      <p style="margin:18px 26px 6px;color:#16323D;font-size:15px;font-weight:bold;">📋 Datos de la reserva</p>
      <table style="width:100%;border-collapse:collapse;">
        ${fila('Experiencia', reserva.tour)}
        ${fila('Fecha', fechaLarga(reserva.fecha))}
        ${reserva.turno ? fila('Turno', etiquetaTurno(reserva.turno, 'es')) : fila('Hora', reserva.horaTexto || reserva.hora)}
        ${reserva.turno ? fila('Tipo de salida', reserva.privada ? 'PRIVADA: se lleva todo el turno' : 'Compartida') : ''}
        ${fila('Equipo', equipoTexto(reserva.tablas, reserva.kayaks, 'es'))}
        ${fila(reserva.etiquetaAdultos || 'Adultos', reserva.adultos)}
        ${fila(reserva.etiquetaNinos || 'Niños', reserva.ninos)}
        ${fila('Cliente', reserva.nombre)}
        ${fila('Correo del cliente', reserva.email)}
        ${fila('Teléfono / WhatsApp', reserva.telefono)}
        ${cuenta ? fila('Precio del tour (sin descuentos)', `$${cuenta.bruto} MXN`) : ''}
        ${cuenta && cuenta.descPaquete ? fila(`Descuento ${cuenta.tipoDesc}`, `-$${cuenta.descPaquete} MXN`) : ''}
        ${cuenta ? fila('Fotos del recorrido', cuenta.fotos ? `Sí · $${cuenta.fotos} MXN` : 'No las pidió') : fila('Fotos del recorrido', reserva.fotos || 'No las pidió')}
        ${fila('Total de la reserva', cuenta ? `$${cuenta.total} MXN` : reserva.total)}
      </table>

      <p style="margin:18px 26px 6px;color:#16323D;font-size:15px;font-weight:bold;">💳 Datos del pago</p>
      <table style="width:100%;border-collapse:collapse;">
        ${fila('Total pagado en línea', monto)}
        ${fila('Saldo por cobrar el día del tour', 'Nada — ya está pagado completo')}
        ${fila('Estado', pago.status || captureData.status)}
        ${fila('ID de transacción', pago.id)}
        ${fila('Pagador (PayPal)', nombrePagador)}
        ${fila('Correo PayPal', pagador.email_address)}
      </table>
      ${avisoMonto}

      <div style="margin:18px 26px;padding:14px 16px;background:#F4EBDC;border-radius:10px;">
        <p style="margin:0 0 8px;color:#16323D;font-size:13px;line-height:1.6;">
          📌 <strong>Política:</strong> si cancela con 48 horas o más de anticipación, devuélvele todo desde PayPal;
          con menos tiempo no hay reembolso, pero puedes reagendar su salida para otro día.
        </p>
        <p style="margin:0;color:#16323D;font-size:13px;line-height:1.6;">
          💡 <strong>Recuerda enviarle al cliente:</strong> ${reserva.conFotos === true
            ? 'las fotos del recorrido por WhatsApp (ya las pagó),'
            : 'ofrécele las fotos por $' + EXTRA_FOTOS + ' al terminar (no las pidió),'}
          el enlace para dejar reseña en Google,
          y este mensaje de recompra: <em>"¿Vuelves a Cabo? Tu próximo tour con 10% off — guarda este correo."</em>
        </p>
      </div>
      <p style="margin:18px 26px 24px;color:#8CA0A6;font-size:12px;line-height:1.6;">
        Este correo se generó automáticamente cuando el cliente completó su pago con PayPal.
        Puedes responder directamente a este correo para contactar al cliente.
      </p>
    </div>
  </div>`;

  return enviarMail({
    to: EMAIL_DESTINO,
    replyTo: correoValido(reserva.email),
    subject: `🌊 Nueva reserva pagada — ${lineaSegura(reserva.nombre || nombrePagador || 'Cliente', 60)}${reserva.fecha ? ' · ' + fechaLarga(reserva.fecha, true) : ''}${reserva.turno ? ' · T' + parseInt(reserva.turno, 10) : ''}`,
    html,
    clave: pago.id ? `reserva-${pago.id}` : undefined
  });
}

/* ═══ Correo de confirmación para el CLIENTE ═══
   Le llega a quien reservó, en su idioma, con el resumen, el punto de encuentro
   y la política. NO promete descuentos (el sitio no tiene forma de aplicarlos).
   Las respuestas a este correo le llegan al negocio (reply_to). */
function esIngles(reserva) {
  if (reserva.idioma === 'en') return true;
  if (reserva.idioma === 'es') return false;
  return /\bper person\b|\bchildren\b|\badults\b|^(Private|As a family|With friends|Paddle Board|Guided|Beachside)/i
    .test(`${reserva.tour || ''} ${reserva.etiquetaAdultos || ''}`);
}

const URL_MAPA = 'https://www.google.com/maps?q=Playa+El+Corsario,+Cabo+San+Lucas';
const URL_WHATSAPP = 'https://wa.me/526244070845';
const URL_SITIO = 'https://cabopaddle.com.mx';

const TEXTOS_CLIENTE = {
  es: {
    asunto: 'Pago recibido — cabopaddle', titulo: '¡Pago recibido!', sub: 'cabopaddle · Cabo San Lucas',
    hola: (n) => `Hola ${n},`, intro: 'Gracias por reservar con nosotros. Ya tenemos tu pago y tu lugar quedó apartado en el turno que elegiste.',
    resumen: 'Tu reserva', exp: 'Experiencia', fecha: 'Fecha', hora: 'Horario', turno: 'Turno', equipo: 'Equipo', tipo: 'Tipo de salida', compartida: 'Compartida (hasta 8 personas)', privada: 'Privada: solo tu grupo', personas: 'Personas', fotos: 'Fotos del recorrido',
    fotosSi: 'Incluidas', fotosNo: 'No incluidas', total: 'Total pagado', ref: 'Referencia de pago',
    sigTitulo: 'Qué sigue',
    pasos: ['Tu lugar <strong>ya está apartado</strong>: no tienes que esperar confirmación.', 'Te escribimos por WhatsApp con la <strong>hora exacta de llegada</strong> y el punto de encuentro con ubicación.', 'Llegas <strong>15 minutos antes</strong>, con traje de baño puesto.'],
    puntoTitulo: 'Punto de encuentro', mapa: 'Ver en Google Maps',
    politicaTitulo: 'Cancelaciones y cambios',
    politica: ['Si cancelas con <strong>48 horas o más</strong> de anticipación, te devolvemos tu dinero.', 'Con menos tiempo no hay reembolso, pero <strong>reagendamos tu salida para otro día</strong>, según disponibilidad.'],
    dudas: '¿Dudas o cambios? Responde a este correo o escríbenos por WhatsApp:', auto: 'Este correo es una confirmación automática de tu pago.',
    adulto: ['adulto', 'adultos'], menor: ['menor de 7 años', 'menores de 7 años'], nino: ['niño', 'niños']
  },
  en: {
    asunto: 'Payment received — cabopaddle', titulo: 'Payment received!', sub: 'cabopaddle · Cabo San Lucas',
    hola: (n) => `Hi ${n},`, intro: "Thank you for booking with us. We have your payment and your spot is held in the shift you chose.",
    resumen: 'Your booking', exp: 'Experience', fecha: 'Date', hora: 'Time', turno: 'Shift', equipo: 'Equipment', tipo: 'Type of tour', compartida: 'Shared (up to 8 people)', privada: 'Private: just your group', personas: 'Group', fotos: 'Tour photos',
    fotosSi: 'Included', fotosNo: 'Not included', total: 'Total paid', ref: 'Payment reference',
    sigTitulo: 'What happens next',
    pasos: ['Your spot is <strong>already held</strong>: no need to wait for a confirmation.', 'We message you on WhatsApp with your <strong>exact arrival time</strong> and the meeting point with a map pin.', 'You arrive <strong>15 minutes early</strong>, swimsuit already on.'],
    puntoTitulo: 'Meeting point', mapa: 'Open in Google Maps',
    politicaTitulo: 'Cancellations & changes',
    politica: ['If you cancel <strong>48 hours or more</strong> ahead, we refund your money.', 'With less notice there is no refund, but <strong>we reschedule your departure for another day</strong>, subject to availability.'],
    dudas: 'Questions or changes? Reply to this email or message us on WhatsApp:', auto: 'This is an automatic confirmation of your payment.',
    adulto: ['adult', 'adults'], menor: ['child under 7', 'children under 7'], nino: ['child', 'children']
  }
};

async function enviarCorreoCliente(reserva, captureData) {
  const para = correoValido(reserva.email);
  if (!para) return { via: 'omitido', motivo: 'sin correo válido del cliente' };
  const idioma = esIngles(reserva) ? 'en' : 'es';
  const T = TEXTOS_CLIENTE[idioma];
  const captura = (((captureData || {}).purchase_units || [])[0] || {});
  const pago = (((captura.payments || {}).captures || [])[0] || {});
  const c = cotizar(reserva.paquete, reserva.adultos, reserva.ninos, reserva.conFotos === true);
  const cuenta = c.error ? null : c;
  const monto = pago.amount ? `$${Number(pago.amount.value).toLocaleString('en-US', { maximumFractionDigits: 2 })} MXN`
    : (cuenta ? `$${cuenta.total.toLocaleString('en-US')} MXN` : '');
  const plural = (n, par) => `${n} ${Number(n) === 1 ? par[0] : par[1]}`;
  const gente = cuenta
    ? plural(cuenta.adultos, T.adulto) + (cuenta.ninos ? ` + ${plural(cuenta.ninos, cuenta.esTour ? T.menor : T.nino)}` : '')
    : '';
  const nombre = lineaSegura(reserva.nombre, 40) || (idioma === 'en' ? 'there' : '');
  const fila2 = (a, b) => b ? `<tr><td style="padding:9px 16px;border-bottom:1px solid #f0ece4;color:#4C6470;font-size:14px;">${esc(a)}</td><td style="padding:9px 16px;border-bottom:1px solid #f0ece4;color:#16323D;font-weight:bold;font-size:14px;text-align:right;">${esc(b)}</td></tr>` : '';
  const lista = (arr) => arr.map(x => `<li style="margin:0 0 6px;">${x}</li>`).join('');
  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;background:#FBF7F0;padding:24px;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #eee;">
      <div style="background:#16323D;padding:22px 26px;">
        <h1 style="margin:0;color:#ffffff;font-size:22px;">🌊 ${esc(T.titulo)}</h1>
        <p style="margin:6px 0 0;color:#8FBAC9;font-size:13px;">${esc(T.sub)}</p>
      </div>
      <p style="margin:20px 26px 4px;color:#16323D;font-size:15px;line-height:1.6;"><strong>${esc(T.hola(nombre))}</strong></p>
      <p style="margin:0 26px 14px;color:#16323D;font-size:15px;line-height:1.6;">${esc(T.intro)}</p>
      <p style="margin:14px 26px 6px;color:#16323D;font-size:15px;font-weight:bold;">${esc(T.resumen)}</p>
      <table style="width:100%;border-collapse:collapse;">
        ${fila2(T.exp, reserva.nombrePaquete || (cuenta && cuenta.nombre) || '')}
        ${fila2(T.fecha, fechaLarga(reserva.fecha, false, idioma))}
        ${reserva.turno ? fila2(T.turno, etiquetaTurno(reserva.turno, idioma)) : fila2(T.hora, reserva.horaTexto || reserva.hora)}
        ${reserva.turno ? fila2(T.tipo, reserva.privada ? T.privada : T.compartida) : ''}
        ${fila2(T.personas, gente)}
        ${fila2(T.equipo, equipoTexto(reserva.tablas, reserva.kayaks, idioma))}
        ${cuenta && cuenta.esTour ? fila2(T.fotos, cuenta.fotos ? T.fotosSi : T.fotosNo) : ''}
        ${fila2(T.total, monto)}
        ${fila2(T.ref, pago.id)}
      </table>
      <div style="margin:18px 26px 0;padding:14px 16px;background:#F4EBDC;border-radius:10px;">
        <p style="margin:0 0 8px;color:#16323D;font-size:14px;font-weight:bold;">${esc(T.sigTitulo)}</p>
        <ol style="margin:0;padding-left:20px;color:#16323D;font-size:14px;line-height:1.6;">${lista(T.pasos)}</ol>
      </div>
      <div style="margin:14px 26px 0;">
        <p style="margin:0 0 4px;color:#16323D;font-size:14px;font-weight:bold;">📍 ${esc(T.puntoTitulo)}</p>
        <p style="margin:0;color:#16323D;font-size:14px;line-height:1.6;">Playa El Corsario, Cabo San Lucas, B.C.S. · <a href="${URL_MAPA}" style="color:#1F6F8B;">${esc(T.mapa)}</a></p>
      </div>
      <div style="margin:14px 26px 0;">
        <p style="margin:0 0 4px;color:#16323D;font-size:14px;font-weight:bold;">${esc(T.politicaTitulo)}</p>
        <ul style="margin:0;padding-left:20px;color:#16323D;font-size:13px;line-height:1.6;">${lista(T.politica)}</ul>
      </div>
      <p style="margin:18px 26px 6px;color:#16323D;font-size:14px;line-height:1.6;">${esc(T.dudas)} <a href="${URL_WHATSAPP}" style="color:#1F6F8B;font-weight:bold;">+52 624 407 0845</a></p>
      <p style="margin:6px 26px 24px;color:#8CA0A6;font-size:12px;line-height:1.6;">${esc(T.auto)} · <a href="${URL_SITIO}" style="color:#8CA0A6;">cabopaddle.com.mx</a></p>
    </div>
  </div>`;
  return enviarMail({
    to: para,
    replyTo: EMAIL_DESTINO,
    subject: `${T.asunto}${reserva.fecha ? ' · ' + fechaLarga(reserva.fecha, true, idioma) : ''}`,
    html,
    clave: pago.id ? `cliente-${pago.id}` : undefined
  });
}

/* Manda el correo DESPUÉS de haberle contestado al cliente (así su pantalla de
   "pago recibido" no espera) y lo reintenta si falla un momento. Primero el
   aviso al negocio (lo importante) y después la confirmación al cliente; si uno
   falla, el otro se manda igual. Si el aviso al negocio no se logra, deja en los
   registros de Render una línea con los datos de la reserva para que no se pierda. */
async function notificarReserva(reserva, captureData) {
  if (!RESEND_API_KEY && !transporter) return avisarAlNegocio(reserva, captureData);
  await avisarAlNegocio(reserva, captureData);
  await avisarAlCliente(reserva, captureData);
}

async function avisarAlCliente(reserva, captureData) {
  for (let i = 0; i < 2; i++) {
    if (i) await new Promise(r => setTimeout(r, 3000));
    try {
      const r = await enviarCorreoCliente(reserva, captureData);
      if (r && r.via === 'omitido') console.warn('No se mandó confirmación al cliente:', r.motivo);
      else console.log('Confirmación enviada al cliente (', (r && r.via) || '?', ')');
      return;
    } catch (e) {
      console.error(`Falló la confirmación al cliente (intento ${i + 1} de 2):`, e.message);
    }
  }
}

async function avisarAlNegocio(reserva, captureData) {
  if (!RESEND_API_KEY && !transporter) {
    console.error('RESERVA SIN CORREO — no hay servicio de correo configurado (falta RESEND_API_KEY) y el pago SÍ se cobró:', JSON.stringify({
      cliente: reserva.nombre, telefono: reserva.telefono, correo: reserva.email, fecha: reserva.fecha,
      hora: reserva.horaTexto || reserva.hora, experiencia: reserva.tour, total: reserva.total
    }));
    return;
  }
  const esperas = [0, 2000, 6000];
  for (let i = 0; i < esperas.length; i++) {
    if (esperas[i]) await new Promise(r => setTimeout(r, esperas[i]));
    try {
      const r = await enviarCorreoReserva(reserva, captureData);
      console.log('Correo de reserva enviado a', EMAIL_DESTINO, `(intento ${i + 1}, vía ${(r && r.via) || '?'})`);
      return;
    } catch (e) {
      console.error(`Falló el envío del correo (intento ${i + 1} de ${esperas.length}):`, e.message);
    }
  }
  const cap = ((((captureData || {}).purchase_units || [])[0] || {}).payments || {}).captures || [];
  console.error('RESERVA SIN CORREO — el pago SÍ se cobró; revisa PayPal y confirma por WhatsApp:', JSON.stringify({
    transaccion: (cap[0] || {}).id, cliente: reserva.nombre, telefono: reserva.telefono, correo: reserva.email,
    fecha: reserva.fecha, hora: reserva.horaTexto || reserva.hora, experiencia: reserva.tour,
    adultos: reserva.adultos, ninos: reserva.ninos, total: reserva.total
  }));
}

/* ═══════════════════════════════════════════════════════════════════════════
   PRECIOS — esta tabla TIENE que decir lo mismo que booking.js del sitio
   ───────────────────────────────────────────────────────────────────────────
   Antes el navegador le decía al servidor cuánto cobrar y el servidor le
   creía. Eso significaba que cualquiera con un poco de conocimiento podía
   abrir las herramientas del navegador y apartar una salida de $11,000
   pagando $1 peso.

   Ahora el precio lo calcula el servidor. El navegador solo dice QUÉ se
   reserva y CUÁNTOS van; el monto lo pone esta tabla.

   SI CAMBIAS UN PRECIO: cámbialo aquí Y en booking.js del sitio. Son dos
   archivos en dos servidores distintos y tienen que coincidir. Si se
   desincronizan, el servidor lo avisa en los registros de Render.
   ═══════════════════════════════════════════════════════════════════════════ */
/* En la página el cliente paga SIEMPRE el total de la reserva. No hay
   anticipo ni descuento por pago completo (se quitaron el 10 de octubre de
   2026). Política: con 48 horas o más de anticipación se devuelve todo; con
   menos, se puede reagendar para otro día. */

/* Extra opcional: todas las fotos del recorrido. Se cobra POR SALIDA, una
   sola vez, lleven dos personas o lleven diez. Mismo número que
   EXTRAS.fotos.mxn en booking.js. No le aplican los descuentos de familia
   ni de grupo. */
const EXTRA_FOTOS = 200;

/* Tarifas del tour. Mismas que PRECIO_ADULTO, PRECIO_MENOR y DESCUENTOS en
   booking.js:
     · PRECIO_ADULTO lo paga cada adulto y cada niño de 7 años en adelante.
     · PRECIO_MENOR lo pagan los menores de 7 años: el 50%.
     · Familia: exactamente 2 adultos + 2 menores de 7 años, 10% menos.
     · Grupo: 6 personas o más, 15% menos sobre el total.
   Los descuentos no se suman: aplica uno solo. */
const PRECIO_ADULTO = 1200;
const PRECIO_MENOR = 600;
const DESCUENTOS = {
  familia: { pct: 0.10, adultos: 2, ninos: 2 },
  grupo:   { pct: 0.15, desde: 6 }
};

/* Las tres opciones de tour (tour, familia, grupo6) son la misma salida con
   la misma tarifa: cambia solo el descuento que les toca por tamaño. */
const TOUR = { adulto: PRECIO_ADULTO, nino: PRECIO_MENOR, min: 2, max: cupos.CAPACIDAD.personas, descuentos: true, fotosExtra: true };

/* SALIDA PRIVADA: se lleva todo el turno y cuesta más. Está APAGADA hasta que el
   dueño dé el precio (PRIVADA_ACTIVA = false: el servidor no la cobra). Cuando se
   active, cámbiala también en booking.js del sitio y pon los precios aquí. */
const PRIVADA_ACTIVA = false;
const PRECIO_PRIVADO_ADULTO = 0;
const PRECIO_PRIVADO_MENOR = 0;
const PRIVADA = { adulto: PRECIO_PRIVADO_ADULTO, nino: PRECIO_PRIVADO_MENOR, min: 2, max: cupos.CAPACIDAD.personas, descuentos: false, fotosExtra: true, privada: true };
// Yoga, meditación y tarot ya incluyen las fotos del momento: no llevan el extra.
const BIENESTAR = { adulto: 990, nino: 500, min: 1, max: 8, descuentos: false, fotosExtra: false, bienestar: true };

/* BIENESTAR APAGADO (yoga, meditación y tarot), desde el 2 de noviembre de 2026.
   false = el servidor NO los cobra aunque alguien mande la petición a mano.
   true  = encendido. Tiene que valer lo mismo que BIENESTAR_ACTIVO en booking.js. */
const BIENESTAR_ACTIVO = false;

const PAQUETES = {
  tour:       { ...TOUR, nombre: 'Tour al Arco (salida compartida)' },
  familia:    { ...TOUR, nombre: 'Tour al Arco (en familia, compartida)' },
  grupo6:     { ...TOUR, nombre: 'Tour al Arco (entre amigos, compartida)' },
  privado:    { ...PRIVADA, nombre: 'Tour al Arco (salida privada)' },
  yoga:       { ...BIENESTAR, nombre: 'Yoga en Paddle' },
  meditacion: { ...BIENESTAR, nombre: 'Meditación Guiada' },
  tarot:      { ...BIENESTAR, nombre: 'Tarot a la Orilla' }
};

// Nombres de planes que ya no existen, por si alguien reserva desde un
// enlace viejo que todavía ande circulando por WhatsApp.
const ALIAS = {
  esencial: 'tour', pareja: 'tour', amigos: 'tour',
  completa: 'tour', familiar: 'familia'
};

function cotizar(paqueteId, adultos, ninos, conFotos) {
  const p = PAQUETES[ALIAS[paqueteId] || paqueteId];
  if (!p) return { error: 'Ese paquete no existe' };
  if (p.bienestar && !BIENESTAR_ACTIVO) return { error: 'Esa experiencia no está disponible por ahora' };
  if (p.privada && !PRIVADA_ACTIVA) return { error: 'La salida privada no está disponible por ahora' };

  adultos = parseInt(adultos, 10) || 0;
  ninos = parseInt(ninos, 10) || 0;
  const personas = adultos + ninos;

  // Los niños nunca van solos.
  if (adultos < 1) return { error: 'Cada salida necesita al menos 1 adulto' };
  if (personas < p.min) {
    return { error: `${p.nombre} sale desde ${p.min} ${p.min === 1 ? 'persona' : 'personas'}` };
  }
  if (personas > p.max) return { error: `${p.nombre} admite hasta ${p.max} personas` };

  const bruto = adultos * p.adulto + ninos * p.nino;

  // Un solo descuento a la vez; el de familia solo para la combinación exacta.
  let tipoDesc = '', pct = 0;
  if (p.descuentos) {
    if (adultos === DESCUENTOS.familia.adultos && ninos === DESCUENTOS.familia.ninos) {
      tipoDesc = 'familia'; pct = DESCUENTOS.familia.pct;
    } else if (personas >= DESCUENTOS.grupo.desde) {
      tipoDesc = 'grupo'; pct = DESCUENTOS.grupo.pct;
    }
  }
  const descPaquete = Math.round(bruto * pct);
  const tour = bruto - descPaquete;

  const fotos = (conFotos === true && p.fotosExtra) ? EXTRA_FOTOS : 0;
  const total = tour + fotos;

  return {
    nombre: p.nombre, esTour: p.fotosExtra === true, privada: p.privada === true,
    adultos, ninos, bruto, tipoDesc, descPaquete, tour, fotos, total
  };
}

/* Todos los totales que pueden salir legítimamente de las reglas de arriba,
   con y sin fotos, para cada combinación posible de personas. Se arma
   llamando a cotizar(), así que si cambias una regla se actualiza sola.
   Sirve para revisar, antes de capturar un pago, que la orden de PayPal vale
   algo que de verdad puede salir de las reglas. */
const MONTOS_VALIDOS = (() => {
  const set = new Set();
  for (const id of Object.keys(PAQUETES)) {
    const p = PAQUETES[id];
    for (let a = 1; a <= p.max; a++) {
      for (let n = 0; a + n <= p.max; n++) {
        if (a + n < p.min) continue;
        for (const conFotos of [false, true]) {
          const c = cotizar(id, a, n, conFotos);
          if (!c.error) set.add(c.total);
        }
      }
    }
  }
  return set;
})();

// 1. Obtener token de acceso de PayPal
async function getAccessToken() {
  const auth = Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_SECRET}`).toString('base64');
  const response = await axios({
    url: `${PAYPAL_API}/v1/oauth2/token`,
    method: 'post',
    data: 'grant_type=client_credentials',
    headers: {
      'Authorization': `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    }
  });
  return response.data.access_token;
}

// Mensajes (en español, de respaldo) cuando no hay lugar. La página los traduce con "motivo" y "libres".
function mensajeSinCupo(r) {
  const l = r.libres || {};
  switch (r.motivo) {
    case 'sin_lugares': return l.personas > 0
      ? `Ese turno solo tiene ${l.personas} lugar${l.personas === 1 ? '' : 'es'} disponible${l.personas === 1 ? '' : 's'}.`
      : 'Ese turno ya está lleno. Elige otro turno u otro día.';
    case 'sin_tablas': return `En ese turno solo quedan ${l.tablas} tabla${l.tablas === 1 ? '' : 's'}. Cambia a kayaks o elige otro turno.`;
    case 'sin_kayaks': return `En ese turno solo quedan ${l.kayaks} kayak${l.kayaks === 1 ? '' : 's'}. Cambia a tablas o elige otro turno.`;
    case 'cerrado': return 'Ese turno no está disponible. Elige otro turno u otro día.';
    case 'privada_ocupada': return 'Ese turno ya está reservado como salida privada. Elige otro turno u otro día.';
    case 'ya_hay_reservas': return 'Una salida privada necesita el turno vacío y ese ya tiene reservas. Elige otro turno u otro día.';
    default: return 'Ese turno ya no tiene lugar. Elige otro turno u otro día.';
  }
}

// 2. Ruta para crear una orden (cuando el cliente hace clic en "Pagar")
app.post('/api/crear-orden', async (req, res) => {
  const { paquete, adultos, ninos, conFotos, total, fecha, horaTexto, nombre, telefono, email } = req.body;
  const tablas = parseInt(req.body.tablas, 10) || 0, kayaks = parseInt(req.body.kayaks, 10) || 0;
  let turno = parseInt(req.body.turno, 10) || 0;
  if (!turno && req.body.hora) turno = { '06:00': 1, '10:00': 2 }[String(req.body.hora)] || 0;

  if (!paquete) {
    console.warn('Intento de orden sin paquete:', req.body);
    return res.status(400).json({ error: 'Datos de la reserva no válidos' });
  }

  // El servidor calcula el precio. El navegador no decide.
  const c = cotizar(paquete, adultos, ninos, conFotos);
  if (c.error) {
    console.warn('Reserva rechazada:', c.error, req.body);
    return res.status(400).json({ error: c.error });
  }
  const monto = c.total;

  /* Si la página mandó el total que le mostró al cliente y NO coincide con el
     del servidor, NO SE COBRA. Puede pasar si el cliente tenía abierta una
     versión vieja de la página o si booking.js y server.js quedaron con precios
     distintos. Cobrar un monto diferente al que el cliente vio sería cobrarle
     de más o de menos: mejor pedirle que recargue. */
  if (typeof total !== 'number' || Math.round(total) !== monto) {
    console.warn(`PRECIO DISTINTO AL MOSTRADO: la página dice ${total} y el servidor ${monto}. ` +
                 `Si pasa seguido, revisa que booking.js y server.js tengan los mismos precios.`);
    return res.status(409).json({
      error: 'El precio de tu reserva cambió. Recarga la página para ver el precio actual.',
      recargar: true
    });
  }

  const personas = c.adultos + c.ninos;

  /* ── Calendario: fecha, turno, equipo y lugar disponible ── */
  let apartado = null;
  if (almacen) {
    if (!cupos.fechaValida(fecha) || ![1, 2].includes(turno)) {
      return res.status(409).json({ error: 'Actualizamos las reservas: recarga la página y elige día y turno.', recargar: true });
    }
    const eq = cupos.validarEquipo(personas, tablas, kayaks);
    if (!eq.ok) {
      return res.status(400).json({ error: 'Revisa cuántas tablas y kayaks van a usar.', motivo: eq.motivo, faltan: eq.faltan });
    }
    const inicio = cupos.inicioTurnoMs(fecha, turno), ahora = Date.now();
    if (inicio < ahora + 8 * 3600000) {
      return res.status(400).json({ error: 'Ese turno ya no admite reservas en línea (se reserva con 8 horas de anticipación). Escríbenos por WhatsApp.', motivo: 'muy_pronto' });
    }
    if (inicio > ahora + 365 * 86400000) {
      return res.status(400).json({ error: 'Solo se puede reservar hasta con un año de anticipación.', motivo: 'muy_lejos' });
    }
    try {
      const ap = await almacen.apartar(fecha, turno, { personas, tablas, kayaks, privada: c.privada }, {
        nombre: lineaSegura(nombre, 60), telefono: lineaSegura(telefono, 30), email: lineaSegura(email, 100), paquete
      });
      if (!ap.ok) {
        return res.status(409).json({ error: mensajeSinCupo(ap), sinCupo: true, motivo: ap.motivo, libres: ap.libres });
      }
      apartado = { id: ap.id, fecha, turno, paquete, tablas, kayaks, personas, privada: c.privada };
    } catch (e) {
      console.error('Calendario (apartar):', e.message);
      return res.status(503).json({ error: 'No pudimos revisar la disponibilidad en este momento. Intenta de nuevo o escríbenos por WhatsApp.' });
    }
  }

  const pl = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
  const detalle = `${c.nombre} — ${pl(c.adultos, 'adulto', 'adultos')}` +
    (c.ninos ? ` + ${c.esTour ? pl(c.ninos, 'menor de 7 años', 'menores de 7 años') : pl(c.ninos, 'niño', 'niños')}` : '') +
    (c.descPaquete ? ` · descuento ${c.tipoDesc} -$${c.descPaquete}` : '') +
    (c.fotos ? ` + fotos ($${c.fotos})` : '');

  /* Los datos de la reserva viajan también DENTRO del pago de PayPal. El correo
     de "Ha recibido un pago" que te manda PayPal trae esta descripción, así que
     aunque el correo del servidor falle, ahí ves qué reservó, cuándo, quién y su
     teléfono. PayPal acepta máximo 127 caracteres en la descripción. */
  const quien = [lineaSegura(nombre, 22), lineaSegura(telefono, 18)].filter(Boolean).join(' · ');
  const descripcion = [
    `Tour ${c.privada ? 'privado' : 'compartido'} · ${personas} pers`,
    apartado ? `Turno ${turno}` : '',
    equipoTexto(tablas, kayaks, 'es', true),
    fechaCorta(fecha), quien
  ].filter(Boolean).join(' · ').slice(0, 127);
  /* "custom_id" (hasta 255): primero la parte que lee el servidor al cobrar
     (qué lugar se apartó), luego el correo del cliente y el detalle del precio. */
  const maquina = apartado
    ? `H:${apartado.id}|${fecha}|${turno}|${paquete}|${tablas}|${kayaks}|${personas}|${c.privada ? 1 : 0}`
    : '';
  const idPersonalizado = [maquina, lineaSegura(email, 80), detalle].filter(Boolean).join(' | ').slice(0, 255);

  try {
    const accessToken = await getAccessToken();
    const order = await axios({
      url: `${PAYPAL_API}/v2/checkout/orders`,
      method: 'post',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`
      },
      data: {
        intent: 'CAPTURE',
        purchase_units: [{
          description: descripcion || detalle.slice(0, 127),
          custom_id: idPersonalizado,
          amount: {
            currency_code: 'MXN',
            value: monto.toFixed(2)
          }
        }]
      }
    });
    res.json({ id: order.data.id }); // devuelve el ID de la orden al frontend
  } catch (error) {
    console.error('Error creando orden:', error.response?.data || error);
    if (apartado) almacen.liberar(apartado.fecha, apartado.turno, apartado.id).catch(() => {});
    res.status(500).json({ error: 'No se pudo crear la orden' });
  }
});

// Reembolso automático (solo si se cobró y justo entonces ya no había lugar).
async function reembolsarCaptura(accessToken, captureId) {
  const r = await axios({
    url: `${PAYPAL_API}/v2/payments/captures/${captureId}/refund`,
    method: 'post',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${accessToken}` },
    data: {}
  });
  return r.data;
}

// 3. Ruta para capturar (finalizar) el pago y notificar por correo
app.post('/api/capturar-orden', async (req, res) => {
  const { orderID, reserva } = req.body;
  let cupo = null;
  try {
    const accessToken = await getAccessToken();

    /* Antes de cobrar, se revisa en PayPal cuánto dice esa orden. Si el monto
       no es uno de los que puede salir de la tabla de precios, no se cobra:
       significa que la orden se creó por fuera de la página. */
    const orden = await axios({
      url: `${PAYPAL_API}/v2/checkout/orders/${orderID}`,
      method: 'get',
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });
    const valorOrden = Math.round(Number(orden.data?.purchase_units?.[0]?.amount?.value));
    if (!MONTOS_VALIDOS.has(valorOrden)) {
      console.warn(`Captura rechazada: la orden ${orderID} vale ${valorOrden}, ` +
                   `que no corresponde a ninguna reserva posible.`);
      return res.status(400).json({ error: 'El monto de la orden no es válido' });
    }

    /* El lugar apartado al crear la orden viene escrito en la orden de PayPal
       (la escribió ESTE servidor, el navegador no puede cambiarlo). */
    const cid = String(orden.data?.purchase_units?.[0]?.custom_id || '');
    const m = /^H:([a-z0-9]+)\|(\d{4}-\d{2}-\d{2})\|([12])\|([a-z0-9]+)\|(\d+)\|(\d+)\|(\d+)\|([01])/.exec(cid);
    if (m) cupo = { id: m[1], fecha: m[2], turno: +m[3], paquete: m[4], tablas: +m[5], kayaks: +m[6], personas: +m[7], privada: m[8] === '1' };

    if (almacen && cupo) {
      // Que el apartado siga vigente (si venció, se intenta apartar otra vez). Si ya no hay lugar, NO se cobra.
      const rf = await almacen.refrescar(cupo.fecha, cupo.turno, cupo.id, cupo);
      if (!rf.ok) {
        return res.status(409).json({ error: mensajeSinCupo(rf), sinCupo: true, motivo: rf.motivo, libres: rf.libres });
      }
    }

    const capture = await axios({
      url: `${PAYPAL_API}/v2/checkout/orders/${orderID}/capture`,
      method: 'post',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`
      }
    });

    console.log('Pago exitoso:', capture.data.id);

    // Datos para el correo y para el calendario (lo del lugar sale del servidor, no del navegador).
    const r = reserva || {};
    const cap0 = (((capture.data.purchase_units || [])[0] || {}).payments || {}).captures || [];
    const capturaId = (cap0[0] || {}).id;
    const completa = Object.assign({}, r, cupo ? { fecha: cupo.fecha, turno: cupo.turno, tablas: cupo.tablas, kayaks: cupo.kayaks, privada: cupo.privada } : {},
      (almacen && !cupo) ? { sinCupo: true } : {});

    if (almacen && cupo) {
      const conf = await almacen.confirmar(cupo.fecha, cupo.turno, cupo.id, cupo, {
        nombre: lineaSegura(r.nombre, 60), telefono: lineaSegura(r.telefono, 30), email: lineaSegura(r.email, 100),
        paquete: cupo.paquete, orden: orderID, captura: capturaId, total: r.total || '', idioma: r.idioma === 'en' ? 'en' : 'es'
      });
      if (!conf.ok) {
        /* Muy raro: se cobró y justo ahora ya no hay lugar. Se devuelve el dinero
           completo, se avisa al cliente y al dueño. */
        console.error('COBRADO SIN LUGAR — se reembolsa:', orderID, capturaId, conf.motivo);
        let reembolsado = false;
        try { await reembolsarCaptura(accessToken, capturaId); reembolsado = true; } catch (e) { console.error('FALLÓ EL REEMBOLSO AUTOMÁTICO:', e.response?.data || e.message); }
        avisarProblemaDeCupo(completa, capture.data, reembolsado).catch(() => {});
        return res.status(409).json({
          error: reembolsado ? 'El turno se llenó justo mientras pagabas. Te devolvimos tu pago completo.' : 'El turno se llenó justo mientras pagabas. Te escribiremos para devolverte tu pago.',
          sinCupo: true, reembolsado
        });
      }
    }

    res.json({ success: true, data: capture.data });

    // El correo con los datos de la reserva se manda después de contestar.
    notificarReserva(completa, capture.data)
      .catch(e => console.error('Error inesperado al notificar la reserva:', e));
  } catch (error) {
    console.error('Error capturando orden:', error.response?.data || error);
    if (almacen && cupo) almacen.liberar(cupo.fecha, cupo.turno, cupo.id).catch(() => {});
    res.status(500).json({ error: 'Error al capturar el pago' });
  }
});

// Aviso (al dueño y al cliente) cuando se cobró pero ya no había lugar.
async function avisarProblemaDeCupo(reserva, captureData, reembolsado) {
  const en = esIngles(reserva);
  const cuando = `${fechaLarga(reserva.fecha, false, en ? 'en' : 'es')} · ${etiquetaTurno(reserva.turno, en ? 'en' : 'es')}`;
  await enviarMail({
    to: EMAIL_DESTINO,
    subject: `⚠️ Pago ${reembolsado ? 'REEMBOLSADO' : 'POR REEMBOLSAR'}: el turno se llenó — ${lineaSegura(reserva.nombre || 'Cliente', 50)}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:520px"><h2>⚠️ El turno se llenó mientras el cliente pagaba</h2>` +
      `<p><strong>${esc(reserva.nombre)}</strong> · ${esc(reserva.telefono)} · ${esc(reserva.email)}<br>${esc(cuando)}</p>` +
      `<p>${reembolsado ? 'Ya se le reembolsó el pago completo automáticamente.' : '<strong>No se pudo reembolsar automáticamente: hazlo tú desde PayPal.</strong>'} Escríbele para ofrecerle otro turno.</p></div>`
  });
  const para = correoValido(reserva.email);
  if (!para) return;
  await enviarMail({
    to: para, replyTo: EMAIL_DESTINO,
    subject: en ? 'Your cabopaddle booking: the shift filled up' : 'Tu reserva en cabopaddle: el turno se llenó',
    html: en
      ? `<div style="font-family:Arial,sans-serif;max-width:520px"><p>Hi ${esc(lineaSegura(reserva.nombre, 40))},</p><p>While you were paying, the last spots in the shift you chose (${esc(cuando)}) were taken. ${reembolsado ? 'We have refunded your payment in full.' : 'We will refund your payment in full shortly.'}</p><p>Please reply to this email or message us on WhatsApp and we will find you another shift.</p></div>`
      : `<div style="font-family:Arial,sans-serif;max-width:520px"><p>Hola ${esc(lineaSegura(reserva.nombre, 40))},</p><p>Mientras pagabas, se ocuparon los últimos lugares del turno que elegiste (${esc(cuando)}). ${reembolsado ? 'Ya te devolvimos tu pago completo.' : 'Te devolveremos tu pago completo en breve.'}</p><p>Responde a este correo o escríbenos por WhatsApp y te ayudamos a elegir otro turno.</p></div>`
  });
}

/* ── Disponibilidad pública: solo números, sin nombres ── */
app.get('/api/disponibilidad', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const fecha = String(req.query.fecha || '');
  if (!cupos.fechaValida(fecha)) return res.status(400).json({ ok: false, error: 'Fecha no válida' });
  if (!almacen) return res.status(503).json({ ok: false, error: 'calendario_no_configurado' });
  try {
    res.json({ ok: true, fecha, capacidad: cupos.CAPACIDAD, turnos: await almacen.disponibilidad(fecha) });
  } catch (e) {
    console.error('Calendario (disponibilidad):', e.message);
    res.status(503).json({ ok: false, error: 'calendario_no_disponible' });
  }
});

/* ── Pantalla privada del dueño (admin.html): protegida con ADMIN_CLAVE ── */
const intentosAdmin = new Map();   // ip -> { n, hasta }
function guardiaAdmin(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!ADMIN_CLAVE) return res.status(503).json({ error: 'La pantalla privada no está activada (falta ADMIN_CLAVE).' });
  const ip = req.ip || 'x', ahora = Date.now();
  const reg = intentosAdmin.get(ip) || { n: 0, hasta: 0 };
  if (reg.n >= 8 && ahora < reg.hasta) return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.' });
  const dada = Buffer.from(String(req.get('x-admin-clave') || ''));
  const real = Buffer.from(ADMIN_CLAVE);
  const bien = dada.length === real.length && crypto.timingSafeEqual(dada, real);
  if (!bien) {
    intentosAdmin.set(ip, { n: (ahora < reg.hasta ? reg.n : 0) + 1, hasta: ahora + 10 * 60000 });
    return res.status(401).json({ error: 'Contraseña incorrecta' });
  }
  intentosAdmin.delete(ip);
  if (!almacen) return res.status(503).json({ error: 'calendario_no_configurado' });
  next();
}
const turnoDe = (v) => { const n = parseInt(v, 10); return n === 1 || n === 2 ? n : 0; };

app.get('/api/admin/dia', guardiaAdmin, async (req, res) => {
  const fecha = String(req.query.fecha || '');
  if (!cupos.fechaValida(fecha)) return res.status(400).json({ error: 'Fecha no válida' });
  try { res.json({ ok: true, fecha, capacidad: cupos.CAPACIDAD, turnos: await almacen.dia(fecha) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Resumen de los próximos días (la "agenda"): cuántas personas hay en cada turno.
app.get('/api/admin/agenda', guardiaAdmin, async (req, res) => {
  const desde = String(req.query.desde || '');
  const dias = Math.min(Math.max(parseInt(req.query.dias, 10) || 14, 1), 31);
  if (!cupos.fechaValida(desde)) return res.status(400).json({ error: 'Fecha no válida' });
  try {
    const lista = [];
    for (let i = 0; i < dias; i++) {
      const d = new Date(Date.parse(desde + 'T12:00:00Z') + i * 86400000).toISOString().slice(0, 10);
      lista.push(d);
    }
    const filas = await Promise.all(lista.map(async (d) => {
      const dia = await almacen.dia(d);
      const resumen = {};
      [1, 2].forEach(t => {
        const rs = dia[t].reservas;
        resumen[t] = { personas: rs.reduce((s, x) => s + (x.personas || 0), 0), reservas: rs.filter(x => x.estado !== 'cierre').length,
                       privada: rs.some(x => x.privada && x.estado !== 'cierre'), cerrado: dia[t].cerrado, apartados: rs.filter(x => x.estado === 'hold').length };
      });
      return { fecha: d, turnos: resumen };
    }));
    res.json({ ok: true, dias: filas });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/bloquear', guardiaAdmin, async (req, res) => {
  const { fecha, nota } = req.body || {}, turno = turnoDe(req.body && req.body.turno);
  if (!cupos.fechaValida(fecha) || !turno) return res.status(400).json({ error: 'Datos no válidos' });
  try { res.json(await almacen.bloquear(fecha, turno, nota)); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/manual', guardiaAdmin, async (req, res) => {
  const b = req.body || {}, turno = turnoDe(b.turno);
  if (!cupos.fechaValida(b.fecha) || !turno) return res.status(400).json({ error: 'Datos no válidos' });
  const personas = parseInt(b.personas, 10) || 0, tablas = parseInt(b.tablas, 10) || 0, kayaks = parseInt(b.kayaks, 10) || 0;
  if (personas < 1 || personas > cupos.CAPACIDAD.personas) return res.status(400).json({ error: 'Personas: de 1 a 8' });
  const eq = cupos.validarEquipo(personas, tablas, kayaks);
  if (!eq.ok) return res.status(400).json({ error: 'Las tablas y kayaks no coinciden con las personas', motivo: eq.motivo, faltan: eq.faltan });
  try {
    const r = await almacen.agregarManual(b.fecha, turno, { personas, tablas, kayaks, privada: b.privada === true }, {
      nombre: lineaSegura(b.nombre, 60) || 'Reserva manual', telefono: lineaSegura(b.telefono, 30), nota: lineaSegura(b.nota, 120)
    }, b.forzar === true);
    res.status(r.ok ? 200 : 409).json(Object.assign({}, r, r.ok ? {} : { error: mensajeSinCupo(r) }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/quitar', guardiaAdmin, async (req, res) => {
  const { fecha, id } = req.body || {}, turno = turnoDe(req.body && req.body.turno);
  if (!cupos.fechaValida(fecha) || !turno || !id) return res.status(400).json({ error: 'Datos no válidos' });
  try { const r = await almacen.quitar(fecha, turno, String(id)); res.status(r.ok ? 200 : 404).json(r); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Responde "ok" y la versión: sirve para comprobar que Render ya tiene el código nuevo.
// Con ?correo=1 además revisa (SIN mandar ningún correo, máximo una vez por minuto) que el
// servicio de correo acepte las credenciales que tiene ESTE servidor:
//  · Resend: manda una petición incompleta a propósito; si la clave es buena, Resend contesta
//    "faltan datos" (422); si la clave es mala, contesta 401/403.
//  · Gmail (respaldo): intenta iniciar sesión por SMTP.
let ultimaVerificacion = { t: 0, r: null };
app.get('/salud', async (req, res) => {
  const base = { ok: true, version: '2026-12-14-cupos', correo: !!(RESEND_API_KEY || transporter), via: RESEND_API_KEY ? 'resend' : (transporter ? 'smtp' : null),
                 calendario: !!almacen, admin: !!ADMIN_CLAVE };
  if (req.query.correo !== '1' || !(RESEND_API_KEY || transporter)) return res.json(base);
  if (Date.now() - ultimaVerificacion.t > 60000) {
    ultimaVerificacion.t = Date.now();
    try {
      if (RESEND_API_KEY) {
        const r = await axios({
          url: 'https://api.resend.com/emails', method: 'post', timeout: 15000, validateStatus: () => true,
          headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
          data: { from: EMAIL_REMITENTE }
        });
        const buena = r.status === 422 || r.status === 400;
        ultimaVerificacion.r = buena
          ? { clave: 'valida' }
          : { clave: 'RECHAZADA', codigo: r.status, detalle: String((r.data && (r.data.message || r.data.name)) || '').slice(0, 160) };
      } else {
        await transporter.verify();
        ultimaVerificacion.r = { smtp: 'ok' };
      }
    } catch (e) {
      ultimaVerificacion.r = { error: 'no se pudo comprobar', codigo: e.code || '', detalle: String(e.message || '').slice(0, 160) };
    }
  }
  res.json({ ...base, ...ultimaVerificacion.r });
});

// Comprueba (sin tocar datos) que la base de datos del calendario conteste.
app.get('/salud/calendario', async (req, res) => {
  if (!almacen) return res.json({ calendario: 'no configurado (faltan UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)' });
  try { res.json({ calendario: (await ejecutarRedis(['PING'])) === 'PONG' ? 'ok' : 'respuesta rara' }); }
  catch (e) { res.json({ calendario: 'ERROR', detalle: String(e.message).slice(0, 160) }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Backend corriendo en http://localhost:${PORT}`);
});
