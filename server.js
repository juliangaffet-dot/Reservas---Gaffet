const express = require('express');
const { google } = require('googleapis');
const cors = require('cors');
const path = require('path');
const Database = require('better-sqlite3');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '14mb' }));
app.use(cors());
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// ─── BASE DE DATOS ────────────────────────────────────────────────────────────
const fs = require('fs');
const DB_DIR = fs.existsSync('/data') ? '/data' : __dirname;
const db = new Database(path.join(DB_DIR, 'asistencia.db'));
console.log(`📦 Base de datos en: ${path.join(DB_DIR, 'asistencia.db')}`);

db.exec(`
  CREATE TABLE IF NOT EXISTS turnos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre TEXT NOT NULL,
    email TEXT,
    telefono TEXT,
    acompanante TEXT,
    profesional TEXT NOT NULL,
    fecha TEXT NOT NULL,
    hora TEXT NOT NULL,
    estado TEXT DEFAULT 'pendiente',
    paciente_id INTEGER,
    cancel_token TEXT,
    creado_en TEXT DEFAULT (datetime('now','-3 hours'))
  );

  CREATE TABLE IF NOT EXISTS pacientes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre TEXT NOT NULL,
    obra_social TEXT,
    plan TEXT,
    sesiones_total INTEGER NOT NULL DEFAULT 10,
    sesiones_usadas INTEGER NOT NULL DEFAULT 0,
    profesional TEXT NOT NULL DEFAULT 'julian',
    email TEXT,
    telefono TEXT,
    sin_completar INTEGER NOT NULL DEFAULT 1,
    activo INTEGER NOT NULL DEFAULT 1,
    creado_en TEXT DEFAULT (datetime('now','-3 hours'))
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS planilla_pacientes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre TEXT NOT NULL,
    obra_social TEXT DEFAULT '',
    sesiones_autorizadas INTEGER DEFAULT 10,
    telefono TEXT DEFAULT '',
    observaciones TEXT DEFAULT '',
    profesional TEXT NOT NULL DEFAULT 'julian',
    activo INTEGER NOT NULL DEFAULT 1,
    creado_en TEXT DEFAULT (datetime('now','-3 hours'))
  );

  CREATE TABLE IF NOT EXISTS planilla_sesiones (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paciente_id INTEGER NOT NULL,
    mes TEXT NOT NULL,          -- formato 'YYYY-MM'
    col INTEGER NOT NULL,       -- posición de la celda 0-9
    fecha TEXT DEFAULT '',      -- texto libre ej '15-Jul'
    pagada INTEGER NOT NULL DEFAULT 0,
    UNIQUE(paciente_id, mes, col)
  );
`);

// Migraciones suaves
try { db.exec(`ALTER TABLE planilla_pacientes ADD COLUMN mes TEXT`); } catch(e) {}
// Todos los pacientes de planilla existentes (sin mes) quedan en julio del año actual
try {
  const anio = new Date(new Date().getTime() - 3*60*60*1000).getUTCFullYear();
  db.prepare(`UPDATE planilla_pacientes SET mes = ? WHERE mes IS NULL OR mes = ''`).run(anio + '-07');
  // Sus sesiones también se mueven a julio (por si se cargaron parado en otro mes)
  db.prepare(`UPDATE OR IGNORE planilla_sesiones SET mes = ? WHERE paciente_id IN (SELECT id FROM planilla_pacientes WHERE mes = ?)`).run(anio + '-07', anio + '-07');
} catch(e) { console.error('Migración mes planilla:', e.message); }
try { db.exec(`ALTER TABLE pacientes ADD COLUMN email TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE pacientes ADD COLUMN telefono TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE pacientes ADD COLUMN sin_completar INTEGER NOT NULL DEFAULT 1`); } catch(e) {}
try { db.exec(`ALTER TABLE turnos ADD COLUMN cancel_token TEXT`); } catch(e) {}

// ─── WEB EDITABLE (landing administrable) ─────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS web_config (
    clave TEXT PRIMARY KEY,
    valor TEXT
  );
  CREATE TABLE IF NOT EXISTS web_media (
    clave TEXT PRIMARY KEY,       -- 'logo' | 'hero' | 'nosotros'
    mime TEXT,
    datos TEXT,                   -- base64 (sin el prefijo data:)
    actualizado TEXT DEFAULT (datetime('now','-3 hours'))
  );
`);

// Horarios por defecto: replican exactamente los que estaban escritos en el
// código del turnero. 'hasta' es la hora del ÚLTIMO turno del bloque.
const DIAS_LABORALES = [1,2,3,4,5];
function horariosProf(manana, tarde, exc){
  const dias = {};
  DIAS_LABORALES.forEach(d => {
    const e = (exc && exc[d]) || {};
    dias[d] = {
      atiende: !e.cerrado,
      manana: manana
        ? { activo:true, desde: e.mananaDesde || manana.desde, hasta: e.mananaHasta || manana.hasta, cupos: manana.cupos }
        : { activo:false, desde:'09:00', hasta:'11:30', cupos:3 },
      tarde: tarde
        ? { activo:true, desde: e.tardeDesde || tarde.desde, hasta: e.tardeHasta || tarde.hasta, cupos: tarde.cupos }
        : { activo:false, desde:'15:00', hasta:'19:30', cupos:2 }
    };
  });
  return { intervalo: 30, dias };
}
const DEFAULT_HORARIOS = {
  julian:  horariosProf(null, { desde:'16:30', hasta:'19:30', cupos:2 }, { 3:{tardeHasta:'19:00'}, 5:{tardeHasta:'19:00'} }),
  mauro:   horariosProf({ desde:'09:00', hasta:'11:30', cupos:3 }, { desde:'15:00', hasta:'18:30', cupos:2 }, { 5:{tardeHasta:'17:30'} }),
  esteban: horariosProf(null, { desde:'15:00', hasta:'19:30', cupos:2 }, {})
};
function horariosGenericos(){ return horariosProf(null, { desde:'15:00', hasta:'19:30', cupos:2 }, {}); }

// Config por defecto (se usa si el admin todavía no guardó nada)
const DEFAULT_WEB = {
  color: "#8a8c52",
  hero: {
    tag: "Salta \u00b7 Kinesiolog\u00eda & Fisioterapia",
    titulo: "Volv\u00e9 a moverte",
    destacado: "sin l\u00edmites",
    sub: "Tratamientos a medida, con experiencia cl\u00ednica y un trato cercano."
  },
  servicios: {
    visible: true,
    titulo: "Servicios pensados para vos",
    sub: "Cada tratamiento se dise\u00f1a a partir de una evaluaci\u00f3n y de tus objetivos.",
    items: [
      { icono: "\ud83e\uddb4", nombre: "Kinesiolog\u00eda y Fisioterapia", desc: "Evaluaci\u00f3n y tratamiento del dolor y las lesiones para devolverte la funcionalidad." },
      { icono: "\ud83c\udfc3", nombre: "Readaptaci\u00f3n F\u00edsica", desc: "El puente entre la lesi\u00f3n y tu vuelta a la actividad, con progresi\u00f3n segura." },
      { icono: "\ud83d\udcaa", nombre: "Rehabilitaci\u00f3n Deportiva", desc: "Volv\u00e9 a competir con confianza, con un plan orientado a tu deporte." },
      { icono: "\ud83d\udccb", nombre: "Planes personalizados", desc: "Rutinas a medida que segu\u00eds en el centro, en casa o el gimnasio, con seguimiento." }
    ]
  },
  nosotros: {
    visible: true,
    titulo: "Recuperaci\u00f3n con acompa\u00f1amiento real",
    p1: "Somos un equipo de kinesi\u00f3logos especializados en rehabilitaci\u00f3n f\u00edsica y readaptaci\u00f3n deportiva. Combinamos experiencia cl\u00ednica con un trato cercano.",
    p2: "Dise\u00f1amos cada tratamiento a medida y te acompa\u00f1amos en cada etapa del proceso."
  },
  equipo: {
    visible: true,
    titulo: "Profesionales matriculados",
    mensajeWa: "Hola {nombre}! Te escribo desde la web de Kine House. Quer\u00eda hacerte una consulta.",
    items: [
      { iniciales: "JG", nombre: "Lic. Juli\u00e1n Gaffet", rol: "Kinesi\u00f3logo", mp: "M.P. 1321", tel: "" },
      { iniciales: "MA", nombre: "Lic. Mauro Ayub", rol: "Kinesi\u00f3logo", mp: "M.P. 1263", tel: "" },
      { iniciales: "EV", nombre: "Lic. Esteban Videla", rol: "Kinesi\u00f3logo", mp: "M.P. 1337", tel: "" }
    ]
  },
  ubicacion: {
    visible: true,
    direccion: "Cmte. Piedrabuena 820",
    ciudad: "Salta, Argentina",
    maps: "https://maps.app.goo.gl/aRSoRvJjGjk8eqDq5",
    mapaVisible: true,
    mapaEmbed: ""   // opcional: pegar el c\u00f3digo "Insertar un mapa" de Google Maps
  },
  horarios: DEFAULT_HORARIOS,
  turnero: {
    colorPropio: false,
    color: "#8a8c52",
    titulo: "Reservar turno",
    sub: "Centro de Kinesiolog\u00eda y Fisioterapia \u00b7 Readaptaci\u00f3n F\u00edsica",
    labelProfesional: "Eleg\u00ed tu profesional",
    notaEmail: "\ud83d\udce7 Recibir\u00e1s una invitaci\u00f3n en tu email con recordatorio 30 minutos antes.",
    exitoTitulo: "\u00a1Turno confirmado!",
    exitoNota: "Revis\u00e1 tu email \u2014 te llegar\u00e1 una invitaci\u00f3n de Google Calendar con recordatorio 30 min antes."
  },
  cta: {
    titulo: "\u00bfListo para empezar?",
    sub: "Reserv\u00e1 tu sesi\u00f3n online en pocos pasos. Eleg\u00ed profesional, d\u00eda y horario."
  }
};

function getWebConfig() {
  const row = db.prepare("SELECT valor FROM web_config WHERE clave = 'landing'").get();
  if (!row) return JSON.parse(JSON.stringify(DEFAULT_WEB));
  try {
    const saved = JSON.parse(row.valor);
    // merge superficial con defaults por si se agregan campos nuevos
    return Object.assign(JSON.parse(JSON.stringify(DEFAULT_WEB)), saved);
  } catch(e) { return JSON.parse(JSON.stringify(DEFAULT_WEB)); }
}

function setWebConfig(cfg) {
  db.prepare("INSERT INTO web_config (clave, valor) VALUES ('landing', ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor")
    .run(JSON.stringify(cfg));
}

function hasMedia(clave) {
  return !!db.prepare("SELECT 1 FROM web_media WHERE clave = ?").get(clave);
}

// ─── CONFIGURACIÓN ────────────────────────────────────────────────────────────
const CLIENT_ID      = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET  = process.env.GOOGLE_CLIENT_SECRET;
const REDIRECT_URI   = process.env.REDIRECT_URI || 'http://localhost:3000/auth/callback';
const REFRESH_TOKEN  = process.env.GOOGLE_REFRESH_TOKEN;
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || 'kinehouse2025';
const BASE_URL       = process.env.BASE_URL || 'https://reservas-kinehouse.up.railway.app';

const PROFESIONALES = {
  julian:  { nombre: 'Lic. Julián Gaffet',  mp: '1321', calendarId: 'primary' },
  mauro:   { nombre: 'Lic. Mauro Ayub',     mp: '1263', calendarId: 'mauroayub@gmail.com' },
  esteban: { nombre: 'Lic. Esteban Videla', mp: '1337', calendarId: 'tebyvidela@gmail.com' }
};

const PALABRAS_BLOQUEO = ['bloqueado', 'no disponible', 'feriado', 'cerrado', 'ocupado', 'no atiende'];

// ─── OAUTH ────────────────────────────────────────────────────────────────────
const oauth2Client = new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET, REDIRECT_URI);

// ─── UTILS ────────────────────────────────────────────────────────────────────
function obtenerOCrearPaciente(nombre, profesional, email, telefono) {
  const existente = db.prepare(`
    SELECT id FROM pacientes WHERE LOWER(nombre) = LOWER(?) AND profesional = ? AND activo = 1 LIMIT 1
  `).get(nombre, profesional);
  if (existente) {
    if (email || telefono) {
      db.prepare(`UPDATE pacientes SET email = COALESCE(NULLIF(email,''), ?), telefono = COALESCE(NULLIF(telefono,''), ?) WHERE id = ?`).run(email || '', telefono || '', existente.id);
    }
    return existente.id;
  }
  const result = db.prepare(`
    INSERT INTO pacientes (nombre, obra_social, plan, sesiones_total, sesiones_usadas, profesional, email, telefono, sin_completar)
    VALUES (?, '', '', 10, 0, ?, ?, ?, 1)
  `).run(nombre, profesional, email || '', telefono || '');
  return result.lastInsertRowid;
}

function getHoraArgentina() {
  const arg = new Date(new Date().getTime() - 3 * 60 * 60 * 1000);
  return { hora: arg.getUTCHours(), minuto: arg.getUTCMinutes() };
}
function getFechaArgentina() {
  const arg = new Date(new Date().getTime() - 3 * 60 * 60 * 1000);
  return arg.toISOString().substring(0, 10);
}

function formatFechaDisplay(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  const days = ['domingo','lunes','martes','miércoles','jueves','viernes','sábado'];
  const months = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  return days[d.getDay()] + ' ' + d.getDate() + ' de ' + months[d.getMonth()];
}

// ─── ENVIAR EMAIL VIA GMAIL API ───────────────────────────────────────────────
async function enviarEmailConfirmacion({ nombre, email, fecha, hora, profesional, cancelToken, acompanante }) {
  try {
    oauth2Client.setCredentials({ refresh_token: REFRESH_TOKEN });
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const prof = PROFESIONALES[profesional] || PROFESIONALES.julian;
    const fechaDisplay = formatFechaDisplay(fecha);
    const cancelUrl = `${BASE_URL}/cancelar?token=${cancelToken}`;

    const htmlBody = `
<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:'Helvetica Neue',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:30px 0;">
    <tr><td align="center">
      <table width="520" cellpadding="0" cellspacing="0" style="background:white;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);">
        <!-- Header -->
        <tr><td style="background:#2D4A3E;padding:28px 32px;">
          <div style="font-size:22px;font-weight:700;color:white;letter-spacing:-0.5px;">Kine House</div>
          <div style="font-size:13px;color:#9FE1CB;margin-top:4px;">Centro de Kinesiología y Fisioterapia</div>
        </td></tr>
        <!-- Body -->
        <tr><td style="padding:32px;">
          <p style="font-size:16px;color:#1C1C1E;margin:0 0 8px;">Hola <strong>${nombre}</strong> 👋</p>
          <p style="font-size:15px;color:#6b6b5a;margin:0 0 24px;">Tu turno quedó confirmado. Acá están los detalles:</p>

          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f7f4;border-radius:10px;padding:20px;margin-bottom:24px;">
            <tr><td style="padding:6px 0;">
              <span style="font-size:13px;color:#6b6b5a;display:block;">📅 Fecha</span>
              <span style="font-size:15px;font-weight:600;color:#1C1C1E;text-transform:capitalize;">${fechaDisplay}</span>
            </td></tr>
            <tr><td style="padding:6px 0;border-top:1px solid #d4ead9;">
              <span style="font-size:13px;color:#6b6b5a;display:block;">🕐 Horario</span>
              <span style="font-size:15px;font-weight:600;color:#1C1C1E;">${hora} hs</span>
            </td></tr>
            <tr><td style="padding:6px 0;border-top:1px solid #d4ead9;">
              <span style="font-size:13px;color:#6b6b5a;display:block;">👨‍⚕️ Profesional</span>
              <span style="font-size:15px;font-weight:600;color:#1C1C1E;">${prof.nombre}</span>
            </td></tr>
            ${acompanante ? `<tr><td style="padding:6px 0;border-top:1px solid #d4ead9;">
              <span style="font-size:13px;color:#6b6b5a;display:block;">👥 Acompañante</span>
              <span style="font-size:15px;font-weight:600;color:#1C1C1E;">${acompanante}</span>
            </td></tr>` : ''}
            <tr><td style="padding:6px 0;border-top:1px solid #d4ead9;">
              <span style="font-size:13px;color:#6b6b5a;display:block;">📍 Dirección</span>
              <span style="font-size:15px;font-weight:600;color:#1C1C1E;">Cmte. Piedrabuena 820, Salta</span>
            </td></tr>
          </table>

          <p style="font-size:14px;color:#6b6b5a;margin:0 0 20px;">Si necesitás cancelar el turno, hacé clic en el botón de abajo. Por favor cancelá con al menos 2 horas de anticipación.</p>

          <table width="100%" cellpadding="0" cellspacing="0">
            <tr><td align="center">
              <a href="${cancelUrl}" style="display:inline-block;background:#A32D2D;color:white;text-decoration:none;padding:12px 28px;border-radius:8px;font-size:14px;font-weight:600;">Cancelar turno</a>
            </td></tr>
          </table>
        </td></tr>
        <!-- Footer -->
        <tr><td style="background:#f8f8f8;padding:16px 32px;border-top:1px solid #eee;">
          <p style="font-size:12px;color:#aaa;margin:0;text-align:center;">Kine House · Cmte. Piedrabuena 820, Salta · Este email fue enviado automáticamente</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

    const subject = `✅ Turno confirmado — ${fechaDisplay} ${hora} hs`;
    const message = [
      `From: Kine House <juliangaffet@gmail.com>`,
      `To: ${email}`,
      `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`,
      `MIME-Version: 1.0`,
      `Content-Type: text/html; charset=UTF-8`,
      ``,
      htmlBody
    ].join('\n');

    const encoded = Buffer.from(message).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    await gmail.users.messages.send({ userId: 'me', resource: { raw: encoded } });
    console.log(`📧 Email enviado a ${email}`);
  } catch(err) {
    console.error('Error enviando email:', err.message);
    // No fallar la reserva si el email falla
  }
}

// ─── JOB AUTOMÁTICO 21hs ─────────────────────────────────────────────────────
function marcarAsistenciaDelDia() {
  const hoy = getFechaArgentina();
  const pendientes = db.prepare(`SELECT * FROM turnos WHERE fecha = ? AND estado = 'pendiente'`).all(hoy);
  const marcar = db.transaction((turno) => {
    db.prepare(`UPDATE turnos SET estado = 'asistio' WHERE id = ?`).run(turno.id);
    if (turno.paciente_id) {
      db.prepare(`UPDATE pacientes SET sesiones_usadas = sesiones_usadas + 1 WHERE id = ? AND sesiones_usadas < sesiones_total`).run(turno.paciente_id);
    }
  });
  pendientes.forEach(t => marcar(t));
  console.log(`✅ Asistencia automática: ${pendientes.length} turno(s) marcados para ${hoy}`);
}

setInterval(() => {
  const { hora, minuto } = getHoraArgentina();
  if (hora === 21 && minuto === 0) marcarAsistenciaDelDia();
}, 60 * 1000);

// ─── AUTH GOOGLE ──────────────────────────────────────────────────────────────
app.get('/auth', (req, res) => {
  const url = oauth2Client.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: ['https://www.googleapis.com/auth/calendar', 'https://www.googleapis.com/auth/gmail.send'] });
  res.redirect(url);
});
app.get('/auth/callback', async (req, res) => {
  const { tokens } = await oauth2Client.getToken(req.query.code);
  console.log('\n✅ REFRESH TOKEN:\n', tokens.refresh_token);
  res.send('<h2>✅ Autorización exitosa!</h2>');
});

// ─── CANCELAR TURNO ───────────────────────────────────────────────────────────
app.get('/cancelar', async (req, res) => {
  const { token } = req.query;
  if (!token) return res.send(paginaCancelacion('error', 'Link inválido.'));

  const turno = db.prepare(`SELECT * FROM turnos WHERE cancel_token = ?`).get(token);
  if (!turno) return res.send(paginaCancelacion('error', 'Este link ya fue usado o no es válido.'));
  if (turno.estado === 'cancelado') return res.send(paginaCancelacion('ya_cancelado', '', turno));
  if (turno.estado === 'asistio') return res.send(paginaCancelacion('error', 'Este turno ya fue marcado como asistido y no puede cancelarse.'));

  // Verificar que no sea menos de 2 horas antes
  const slotTime = new Date(turno.fecha + 'T' + turno.hora + ':00-03:00');
  if (slotTime - new Date() < 30 * 60 * 1000) {
    return res.send(paginaCancelacion('error', 'No se puede cancelar con menos de 30 minutos de anticipación. Comunicate directamente con el centro.'));
  }

  // Mostrar página de confirmación de cancelación
  res.send(paginaConfirmarCancelacion(token, turno));
});

app.post('/cancelar', async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ ok: false, error: 'Token inválido' });

  const turno = db.prepare(`SELECT * FROM turnos WHERE cancel_token = ?`).get(token);
  if (!turno) return res.status(404).json({ ok: false, error: 'Turno no encontrado' });
  if (turno.estado === 'cancelado') return res.json({ ok: true, mensaje: 'Ya estaba cancelado' });

  try {
    // Cancelar en Google Calendar
    oauth2Client.setCredentials({ refresh_token: REFRESH_TOKEN });
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const prof = PROFESIONALES[turno.profesional] || PROFESIONALES.julian;

    // Buscar el evento en el calendario
    const fechaStr = turno.fecha;
    const response = await calendar.events.list({
      calendarId: prof.calendarId,
      timeMin: `${fechaStr}T00:00:00-03:00`,
      timeMax: `${fechaStr}T23:59:59-03:00`,
      singleEvents: true,
    });

    const eventos = response.data.items || [];
    const evento = eventos.find(ev => {
      const horaEv = ev.start?.dateTime?.substring(11, 16);
      const titulo = ev.summary || '';
      return horaEv === turno.hora && titulo.toLowerCase().includes(turno.nombre.toLowerCase());
    });

    if (evento) {
      await calendar.events.delete({ calendarId: prof.calendarId, eventId: evento.id, sendUpdates: 'all' });
      console.log(`🗑 Evento cancelado en Google Calendar: ${evento.id}`);
    }

    // Actualizar en DB
    db.prepare(`UPDATE turnos SET estado = 'cancelado' WHERE cancel_token = ?`).run(token);

    res.json({ ok: true });
  } catch(err) {
    console.error('Error cancelando:', err.message);
    res.status(500).json({ ok: false, error: 'No se pudo cancelar. Comunicate con el centro.' });
  }
});

function paginaCancelacion(tipo, mensaje, turno) {
  const iconos = { error: '❌', ya_cancelado: 'ℹ️', exito: '✅' };
  const titulos = { error: 'No se pudo cancelar', ya_cancelado: 'Turno ya cancelado', exito: '¡Turno cancelado!' };
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Kine House</title>
  <link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png"><link rel="apple-touch-icon" href="/icon-192.png">
  <style>body{font-family:'Helvetica Neue',Arial,sans-serif;background:#f5f5f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;}
  .card{background:white;border-radius:16px;padding:40px 32px;max-width:400px;width:90%;text-align:center;box-shadow:0 4px 20px rgba(0,0,0,0.08);}
  .icon{font-size:48px;margin-bottom:16px;}
  h2{color:#1C1C1E;font-size:20px;margin:0 0 8px;}
  p{color:#6b6b5a;font-size:15px;margin:0 0 24px;}
  a{display:inline-block;background:#2D4A3E;color:white;text-decoration:none;padding:12px 24px;border-radius:8px;font-size:14px;font-weight:600;}
  </style></head><body><div class="card">
  <div class="icon">${iconos[tipo] || '❌'}</div>
  <h2>${titulos[tipo] || 'Error'}</h2>
  <p>${mensaje || (turno ? `Tu turno del ${formatFechaDisplay(turno.fecha)} a las ${turno.hora} hs ya estaba cancelado.` : '')}</p>
  <a href="/">Reservar nuevo turno</a>
  </div></body></html>`;
}

function paginaConfirmarCancelacion(token, turno) {
  const prof = PROFESIONALES[turno.profesional] || PROFESIONALES.julian;
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Cancelar turno — Kine House</title>
  <link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png"><link rel="apple-touch-icon" href="/icon-192.png">
  <style>body{font-family:'Helvetica Neue',Arial,sans-serif;background:#f5f5f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;}
  .card{background:white;border-radius:16px;padding:40px 32px;max-width:420px;width:90%;text-align:center;box-shadow:0 4px 20px rgba(0,0,0,0.08);}
  .icon{font-size:48px;margin-bottom:16px;}
  h2{color:#1C1C1E;font-size:20px;margin:0 0 8px;}
  p{color:#6b6b5a;font-size:15px;margin:0 0 20px;}
  .detalle{background:#f8f8f8;border-radius:10px;padding:16px;margin-bottom:24px;text-align:left;}
  .detalle div{font-size:14px;color:#1C1C1E;padding:4px 0;}
  .detalle span{color:#6b6b5a;font-size:12px;display:block;}
  .btn-cancel{background:#A32D2D;color:white;border:none;padding:13px 28px;border-radius:8px;font-size:15px;font-weight:600;cursor:pointer;width:100%;margin-bottom:10px;}
  .btn-cancel:hover{background:#8a2424;}
  .btn-volver{background:none;color:#6b6b5a;border:1px solid #ddd;padding:11px 28px;border-radius:8px;font-size:14px;cursor:pointer;width:100%;}
  .loading{display:none;color:#6b6b5a;font-size:14px;margin-top:12px;}
  </style></head><body><div class="card">
  <div class="icon">⚠️</div>
  <h2>¿Cancelar este turno?</h2>
  <p>Esta acción no se puede deshacer.</p>
  <div class="detalle">
    <div><span>Paciente</span>${turno.nombre}${turno.acompanante ? ' + ' + turno.acompanante : ''}</div>
    <div><span>Fecha</span>${formatFechaDisplay(turno.fecha)}</div>
    <div><span>Horario</span>${turno.hora} hs</div>
    <div><span>Profesional</span>${prof.nombre}</div>
  </div>
  <button class="btn-cancel" onclick="cancelar()">Sí, cancelar turno</button>
  <button class="btn-volver" onclick="window.location='/'">No, volver</button>
  <div class="loading" id="loading">Cancelando...</div>
  </div>
  <script>
  async function cancelar() {
    document.querySelector('.btn-cancel').disabled = true;
    document.querySelector('.btn-volver').disabled = true;
    document.getElementById('loading').style.display = 'block';
    try {
      const r = await fetch('/cancelar', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({token:'${token}'}) });
      const d = await r.json();
      if (d.ok) {
        document.querySelector('.card').innerHTML = '<div class="icon">✅</div><h2>Turno cancelado</h2><p>Tu turno fue cancelado correctamente. Si querés reservar otro, hacé clic abajo.</p><a href="/" style="display:inline-block;background:#2D4A3E;color:white;text-decoration:none;padding:12px 24px;border-radius:8px;font-size:14px;font-weight:600;">Reservar nuevo turno</a>';
      } else {
        alert(d.error || 'No se pudo cancelar');
        document.querySelector('.btn-cancel').disabled = false;
        document.querySelector('.btn-volver').disabled = false;
        document.getElementById('loading').style.display = 'none';
      }
    } catch(e) {
      alert('Error de conexión. Intentá de nuevo.');
      document.querySelector('.btn-cancel').disabled = false;
      document.querySelector('.btn-volver').disabled = false;
      document.getElementById('loading').style.display = 'none';
    }
  }
  </script>
  </body></html>`;
}

// ─── RESERVAR ─────────────────────────────────────────────────────────────────
app.post('/api/reservar', async (req, res) => {
  try {
    const { nombre, email, telefono, fecha, hora, acompanante } = req.body;
    if (!nombre || !email || !fecha || !hora) return res.status(400).json({ error: 'Faltan datos obligatorios' });

    const profId = req.body.profesional || 'julian';
    const prof = PROFESIONALES[profId] || PROFESIONALES.julian;
    oauth2Client.setCredentials({ refresh_token: REFRESH_TOKEN });
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });

    const [startHour, startMin] = hora.split(':').map(Number);
    const startTime = `${fecha}T${String(startHour).padStart(2,'0')}:${String(startMin).padStart(2,'0')}:00-03:00`;
    const endTime   = `${fecha}T${String(startHour+1).padStart(2,'0')}:${String(startMin).padStart(2,'0')}:00-03:00`;

    let descripcion = `Paciente: ${nombre}\nTeléfono: ${telefono}\nEmail: ${email}`;
    if (acompanante) descripcion += `\nAcompañante: ${acompanante}`;
    let titulo = `Turno - ${nombre}`;
    if (acompanante) titulo += ` + ${acompanante}`;

    const response = await calendar.events.insert({
      calendarId: prof.calendarId || 'primary',
      resource: {
        summary: titulo, location: 'Cmte. Piedrabuena 820, A4400 Salta, Argentina',
        description: descripcion,
        start: { dateTime: startTime, timeZone: 'America/Argentina/Salta' },
        end:   { dateTime: endTime,   timeZone: 'America/Argentina/Salta' },
        attendees: [{ email }],
        reminders: { useDefault: false, overrides: [{ method: 'email', minutes: 30 }, { method: 'popup', minutes: 30 }] },
        sendUpdates: 'all',
      },
      sendNotifications: true,
    });

    const cancelToken = crypto.randomBytes(24).toString('hex');
    const pacienteId = obtenerOCrearPaciente(nombre, profId, email, telefono);
    db.prepare(`INSERT INTO turnos (nombre, email, telefono, acompanante, profesional, fecha, hora, estado, paciente_id, cancel_token) VALUES (?, ?, ?, ?, ?, ?, ?, 'pendiente', ?, ?)`).run(nombre, email||'', telefono||'', acompanante||'', profId, fecha, hora, pacienteId, cancelToken);

    if (acompanante) {
      const pacAcompId = obtenerOCrearPaciente(acompanante, profId, '', '');
      db.prepare(`INSERT INTO turnos (nombre, email, telefono, acompanante, profesional, fecha, hora, estado, paciente_id) VALUES (?, '', '', '', ?, ?, ?, 'pendiente', ?)`).run(acompanante, profId, fecha, hora, pacAcompId);
    }

    // Enviar email de confirmación con link de cancelación
    await enviarEmailConfirmacion({ nombre, email, fecha, hora, profesional: profId, cancelToken, acompanante });

    res.json({ ok: true, eventId: response.data.id });
  } catch (err) {
    console.error('Error reservar:', err.message);
    res.status(500).json({ error: 'No se pudo crear el evento.' });
  }
});

// ─── CUPOS ────────────────────────────────────────────────────────────────────
app.get('/api/cupos', async (req, res) => {
  try {
    const { fecha } = req.query;
    if (!fecha) return res.status(400).json({ error: 'Falta fecha' });
    const prof = PROFESIONALES[req.query.profesional] || PROFESIONALES.julian;
    oauth2Client.setCredentials({ refresh_token: REFRESH_TOKEN });
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const response = await calendar.events.list({
      calendarId: prof.calendarId,
      timeMin: `${fecha}T00:00:00-03:00`, timeMax: `${fecha}T23:59:59-03:00`,
      singleEvents: true, orderBy: 'startTime',
    });
    const eventos = response.data.items || [];
    const cupos = {};
    let diaBloqueado = false;
    function timeToMinutes(hhmm) { const [h,m] = hhmm.split(':').map(Number); return h*60+m; }
    function minutesToTime(mins) { return String(Math.floor(mins/60)).padStart(2,'0')+':'+String(mins%60).padStart(2,'0'); }
    eventos.forEach(ev => {
      const titulo = (ev.summary || '').toLowerCase().trim();
      const esBloqueo = PALABRAS_BLOQUEO.some(p => titulo.includes(p));
      if (ev.start?.date && !ev.start?.dateTime && esBloqueo) { diaBloqueado = true; return; }
      if (!ev.start?.dateTime) return;
      const horaInicio = ev.start.dateTime.substring(11,16);
      if (esBloqueo) {
        const ini = timeToMinutes(horaInicio), fin = timeToMinutes(ev.end?.dateTime?.substring(11,16) || horaInicio);
        for (let m = ini; m < fin; m += 30) cupos[minutesToTime(m)] = 999;
      } else {
        cupos[horaInicio] = (cupos[horaInicio] || 0) + ((ev.summary||'').includes(' + ') ? 2 : 1);
      }
    });
    if (diaBloqueado) return res.json({ cupos: {}, diaBloqueado: true });
    res.json({ cupos });
  } catch (err) {
    console.error('Error cupos:', err.message);
    res.status(500).json({ error: 'No se pudieron obtener los cupos' });
  }
});

// ─── PROFESIONALES ────────────────────────────────────────────────────────────
app.get('/api/profesionales', (req, res) => {
  res.json({ profesionales: Object.entries(PROFESIONALES).map(([id,p]) => ({ id, nombre: p.nombre, mp: p.mp })) });
});

// ─── MIDDLEWARE AUTH PANEL ────────────────────────────────────────────────────
function authPanel(req, res, next) {
  if (req.headers['x-panel-password'] !== PANEL_PASSWORD) return res.status(401).json({ error: 'No autorizado' });
  next();
}

// ─── SINCRONIZAR ─────────────────────────────────────────────────────────────
app.post('/api/sincronizar', authPanel, async (req, res) => {
  try {
    const { fecha, profesional } = req.body;
    if (!fecha || !profesional) return res.status(400).json({ error: 'Faltan datos' });
    const profsASincronizar = profesional === 'todos' ? Object.keys(PROFESIONALES) : [profesional];
    oauth2Client.setCredentials({ refresh_token: REFRESH_TOKEN });
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    let agregados = 0, eliminados = 0;
    for (const profId of profsASincronizar) {
      const prof = PROFESIONALES[profId];
      const response = await calendar.events.list({ calendarId: prof.calendarId, timeMin: `${fecha}T00:00:00-03:00`, timeMax: `${fecha}T23:59:59-03:00`, singleEvents: true, orderBy: 'startTime' });
      const eventos = (response.data.items || []).filter(ev => { if (!ev.start?.dateTime) return false; const titulo = (ev.summary || '').toLowerCase(); return !PALABRAS_BLOQUEO.some(p => titulo.includes(p)); });
      const eventosReales = eventos.map(ev => ({ nombre: (ev.summary || '').replace(/^turno\s*[-–]\s*/i, '').trim(), hora: ev.start.dateTime.substring(11, 16) }));
      const turnosDB = db.prepare(`SELECT * FROM turnos WHERE fecha = ? AND profesional = ?`).all(fecha, profId);
      for (const turno of turnosDB) {
        if (turno.estado !== 'pendiente') continue;
        const estaEnCalendario = eventosReales.some(ev => ev.hora === turno.hora && ev.nombre.toLowerCase() === turno.nombre.toLowerCase());
        if (!estaEnCalendario) { db.prepare(`DELETE FROM turnos WHERE id = ?`).run(turno.id); eliminados++; }
      }
      for (const ev of eventosReales) {
        const nombres = ev.nombre.includes(' + ') ? ev.nombre.split(' + ').map(n => n.trim()) : [ev.nombre];
        for (const nombre of nombres) {
          const yaExiste = db.prepare(`SELECT id FROM turnos WHERE fecha = ? AND profesional = ? AND hora = ? AND LOWER(nombre) = LOWER(?)`).get(fecha, profId, ev.hora, nombre);
          if (!yaExiste) { const pacienteId = obtenerOCrearPaciente(nombre, profId, '', ''); db.prepare(`INSERT INTO turnos (nombre, email, telefono, acompanante, profesional, fecha, hora, estado, paciente_id) VALUES (?, '', '', '', ?, ?, ?, 'pendiente', ?)`).run(nombre, profId, fecha, ev.hora, pacienteId); agregados++; }
        }
      }
    }
    res.json({ ok: true, agregados, eliminados });
  } catch (err) { console.error('Error sincronizar:', err.message); res.status(500).json({ error: 'No se pudo sincronizar' }); }
});

// ─── API PACIENTES ────────────────────────────────────────────────────────────
app.get('/api/pacientes', authPanel, (req, res) => {
  const { profesional } = req.query;
  let query = 'SELECT * FROM pacientes WHERE activo = 1';
  const params = [];
  if (profesional && profesional !== 'todos') { query += ' AND profesional = ?'; params.push(profesional); }
  query += ' ORDER BY nombre ASC';
  res.json({ pacientes: db.prepare(query).all(...params) });
});

app.post('/api/pacientes', authPanel, (req, res) => {
  const { nombre, obra_social, plan, sesiones_total, profesional } = req.body;
  if (!nombre || !sesiones_total || !profesional) return res.status(400).json({ error: 'Faltan datos' });
  const result = db.prepare(`INSERT INTO pacientes (nombre, obra_social, plan, sesiones_total, sesiones_usadas, profesional) VALUES (?, ?, ?, ?, 0, ?)`).run(nombre, obra_social||'', plan||'', parseInt(sesiones_total), profesional);
  res.json({ ok: true, id: result.lastInsertRowid });
});

app.patch('/api/pacientes/:id', authPanel, (req, res) => {
  const p = db.prepare('SELECT * FROM pacientes WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'No encontrado' });
  const { nombre, obra_social, plan, sesiones_total, sesiones_usadas, profesional, activo } = req.body;
  const sinCompletar = (obra_social !== undefined && obra_social !== '') ? 0 : p.sin_completar;
  db.prepare(`UPDATE pacientes SET nombre=?, obra_social=?, plan=?, sesiones_total=?, sesiones_usadas=?, profesional=?, activo=?, sin_completar=? WHERE id=?`).run(nombre??p.nombre, obra_social??p.obra_social, plan??p.plan, sesiones_total??p.sesiones_total, sesiones_usadas??p.sesiones_usadas, profesional??p.profesional, activo??p.activo, sinCompletar, req.params.id);
  res.json({ ok: true });
});

app.delete('/api/pacientes/:id', authPanel, (req, res) => {
  db.prepare('UPDATE pacientes SET activo = 0 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

app.get('/api/pacientes/recientes', authPanel, (req, res) => {
  const { desde, hasta, profesional } = req.query;
  if (!desde || !hasta) return res.status(400).json({ error: 'Faltan fechas' });
  let query = `SELECT p.*, MAX(t.fecha) as ultima_fecha, COUNT(t.id) as turnos_en_rango FROM pacientes p INNER JOIN turnos t ON t.paciente_id = p.id WHERE p.activo = 1 AND t.fecha >= ? AND t.fecha <= ?`;
  const params = [desde, hasta];
  if (profesional && profesional !== 'todos') { query += ' AND p.profesional = ?'; params.push(profesional); }
  query += ' GROUP BY p.id';
  try {
    let pacientes = db.prepare(query).all(...params);
    pacientes.sort((a, b) => { const aF = (a.sin_completar===1||!a.obra_social)?1:0, bF = (b.sin_completar===1||!b.obra_social)?1:0; if (aF!==bF) return bF-aF; return (b.ultima_fecha||'').localeCompare(a.ultima_fecha||''); });
    res.json({ pacientes });
  } catch (err) { console.error('Error pacientes/recientes:', err.message); res.status(500).json({ error: 'Error' }); }
});

// ─── API ASISTENCIA ───────────────────────────────────────────────────────────
app.get('/api/asistencia', authPanel, (req, res) => {
  const { fecha, profesional } = req.query;
  if (!fecha) return res.status(400).json({ error: 'Falta fecha' });
  let query = `SELECT t.*, p.obra_social, p.plan, p.sesiones_total, p.sesiones_usadas FROM turnos t LEFT JOIN pacientes p ON t.paciente_id = p.id WHERE t.fecha = ?`;
  const params = [fecha];
  if (profesional && profesional !== 'todos') { query += ' AND t.profesional = ?'; params.push(profesional); }
  query += ' ORDER BY t.hora ASC';
  res.json({ turnos: db.prepare(query).all(...params) });
});

app.patch('/api/asistencia/:id', authPanel, (req, res) => {
  const { estado } = req.body;
  if (!['pendiente','asistio','ausente'].includes(estado)) return res.status(400).json({ error: 'Estado inválido' });
  const turno = db.prepare('SELECT * FROM turnos WHERE id = ?').get(req.params.id);
  if (!turno) return res.status(404).json({ error: 'No encontrado' });
  db.transaction(() => {
    db.prepare('UPDATE turnos SET estado = ? WHERE id = ?').run(estado, req.params.id);
    if (turno.paciente_id) {
      if (estado === 'asistio' && turno.estado !== 'asistio') db.prepare('UPDATE pacientes SET sesiones_usadas = sesiones_usadas + 1 WHERE id = ? AND sesiones_usadas < sesiones_total').run(turno.paciente_id);
      if (turno.estado === 'asistio' && estado !== 'asistio') db.prepare('UPDATE pacientes SET sesiones_usadas = MAX(0, sesiones_usadas - 1) WHERE id = ?').run(turno.paciente_id);
    }
  })();
  res.json({ ok: true });
});

app.post('/api/asistencia/manual', authPanel, (req, res) => {
  const { nombre, profesional, fecha, hora } = req.body;
  if (!nombre || !profesional || !fecha || !hora) return res.status(400).json({ error: 'Faltan datos' });
  db.transaction(() => {
    const pacienteId = obtenerOCrearPaciente(nombre, profesional, '', '');
    db.prepare(`INSERT INTO turnos (nombre, email, telefono, acompanante, profesional, fecha, hora, estado, paciente_id) VALUES (?, '', '', '', ?, ?, ?, 'asistio', ?)`).run(nombre, profesional, fecha, hora, pacienteId);
    db.prepare('UPDATE pacientes SET sesiones_usadas = sesiones_usadas + 1 WHERE id = ? AND sesiones_usadas < sesiones_total').run(pacienteId);
  })();
  res.json({ ok: true });
});

app.post('/api/asistencia/cerrar-dia', authPanel, (req, res) => {
  const { fecha } = req.body;
  if (!fecha) return res.status(400).json({ error: 'Falta fecha' });
  const pendientes = db.prepare(`SELECT * FROM turnos WHERE fecha = ? AND estado = 'pendiente'`).all(fecha);
  db.transaction(() => {
    pendientes.forEach(t => {
      db.prepare(`UPDATE turnos SET estado = 'asistio' WHERE id = ?`).run(t.id);
      if (t.paciente_id) db.prepare('UPDATE pacientes SET sesiones_usadas = sesiones_usadas + 1 WHERE id = ? AND sesiones_usadas < sesiones_total').run(t.paciente_id);
    });
  })();
  res.json({ ok: true, actualizados: pendientes.length });
});

// ─── API PLANILLA DE ASISTENCIA ──────────────────────────────────────────────
// Listar pacientes de un profesional con sus sesiones del mes
app.get('/api/planilla', authPanel, (req, res) => {
  const { profesional, mes } = req.query;
  if (!profesional || !mes) return res.status(400).json({ error: 'Faltan datos' });
  const pacs = db.prepare(`SELECT * FROM planilla_pacientes WHERE profesional = ? AND mes = ? AND activo = 1 ORDER BY id ASC`).all(profesional, mes);
  const result = pacs.map(p => {
    const sesiones = db.prepare(`SELECT col, fecha, pagada FROM planilla_sesiones WHERE paciente_id = ? AND mes = ? ORDER BY col ASC`).all(p.id, mes);
    return { ...p, sesiones };
  });
  res.json({ pacientes: result });
});

// Crear paciente
app.post('/api/planilla/pacientes', authPanel, (req, res) => {
  const { nombre, obra_social, sesiones_autorizadas, telefono, observaciones, profesional, mes } = req.body;
  if (!profesional || !mes) return res.status(400).json({ error: 'Faltan datos' });
  const r = db.prepare(`INSERT INTO planilla_pacientes (nombre, obra_social, sesiones_autorizadas, telefono, observaciones, profesional, mes) VALUES (?,?,?,?,?,?,?)`)
    .run(nombre||'', obra_social||'', parseInt(sesiones_autorizadas)||10, telefono||'', observaciones||'', profesional, mes);
  res.json({ ok: true, id: r.lastInsertRowid });
});

// Actualizar datos de paciente
app.patch('/api/planilla/pacientes/:id', authPanel, (req, res) => {
  const p = db.prepare('SELECT * FROM planilla_pacientes WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'No encontrado' });
  const { nombre, obra_social, sesiones_autorizadas, telefono, observaciones } = req.body;
  db.prepare(`UPDATE planilla_pacientes SET nombre=?, obra_social=?, sesiones_autorizadas=?, telefono=?, observaciones=? WHERE id=?`)
    .run(nombre??p.nombre, obra_social??p.obra_social, sesiones_autorizadas??p.sesiones_autorizadas, telefono??p.telefono, observaciones??p.observaciones, req.params.id);
  res.json({ ok: true });
});

// Eliminar (desactivar) paciente
app.delete('/api/planilla/pacientes/:id', authPanel, (req, res) => {
  db.prepare('UPDATE planilla_pacientes SET activo = 0 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Guardar/actualizar una celda de sesión (fecha y/o pagada)
app.put('/api/planilla/sesion', authPanel, (req, res) => {
  const { paciente_id, mes, col, fecha, pagada } = req.body;
  if (!paciente_id || !mes || col === undefined) return res.status(400).json({ error: 'Faltan datos' });
  db.prepare(`
    INSERT INTO planilla_sesiones (paciente_id, mes, col, fecha, pagada)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(paciente_id, mes, col) DO UPDATE SET fecha = excluded.fecha, pagada = excluded.pagada
  `).run(paciente_id, mes, col, fecha||'', pagada?1:0);
  res.json({ ok: true });
});

// ─── HELPERS DE COLOR Y ESCAPE ───────────────────────────────────────────────
function esc(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function darken(hex, f){
  // f: 0..1 cuánto oscurecer
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(String(hex||'').trim());
  if(!m) return '#56583a';
  let r=parseInt(m[1],16), g=parseInt(m[2],16), b=parseInt(m[3],16);
  r=Math.round(r*(1-f)); g=Math.round(g*(1-f)); b=Math.round(b*(1-f));
  const h=n=>('0'+n.toString(16)).slice(-2);
  return '#'+h(r)+h(g)+h(b);
}

function lighten(hex, f){
  // f: 0..1 cuánto blanco se le mezcla
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(String(hex||'').trim());
  if(!m) return '#f2f2e9';
  let r=parseInt(m[1],16), g=parseInt(m[2],16), b=parseInt(m[3],16);
  r=Math.round(r+(255-r)*f); g=Math.round(g+(255-g)*f); b=Math.round(b+(255-b)*f);
  const h=n=>('0'+n.toString(16)).slice(-2);
  return '#'+h(r)+h(g)+h(b);
}
function colorPrincipal(cfg){
  return (cfg.color && /^#?[a-f\d]{6}$/i.test(String(cfg.color).replace('#',''))) ? (cfg.color[0]==='#'?cfg.color:'#'+cfg.color) : '#8a8c52';
}
// Devuelve la URL para el <iframe> del mapa.
// Si en el panel pegaron el código "Insertar un mapa" de Google, se usa ese src.
// Si no, se arma uno con la dirección (no necesita API key).
function mapaEmbedSrc(ub){
  const pegado = String((ub && ub.mapaEmbed) || '').trim();
  if (pegado) {
    const m = /src\s*=\s*["']([^"']+)["']/i.exec(pegado);
    const url = m ? m[1] : pegado;
    if (/^https:\/\/(www\.)?google\.[a-z.]+\/maps\/embed|^https:\/\/maps\.google\.[a-z.]+\/maps\?/i.test(url)) return url;
  }
  const dir = [ub && ub.direccion, ub && ub.ciudad].filter(Boolean).join(', ')
    || (DEFAULT_WEB.ubicacion.direccion + ', ' + DEFAULT_WEB.ubicacion.ciudad);
  return 'https://maps.google.com/maps?q=' + encodeURIComponent(dir) + '&z=16&hl=es&output=embed';
}

// Fondo opcional de una sección: la imagen subida en el panel, con un velo
// claro encima para que el texto se siga leyendo.
const VELOS = { sinvelo: 0, suave: 0.45, medio: 0.70, fuerte: 0.88 };
function fondoSeccion(sec, clave){
  if (!hasMedia(clave)) return '';
  const a = (sec && VELOS[sec.fondoVelo] !== undefined) ? VELOS[sec.fondoVelo] : VELOS.medio;
  const velo = `linear-gradient(rgba(250,248,244,${a}),rgba(250,248,244,${a})),`;
  return ` style="background-image:${velo}url(/media/${clave});background-size:cover;background-position:center;"`;
}

function logoSrcDe(){ return hasMedia('logo') ? '/media/logo' : '/03%20KINE%20ISO%20COMBINADO.png'; }

// ─── RENDER DE LA LANDING DESDE LA CONFIG ────────────────────────────────────
function renderLanding(cfg){
  // Estética Kine House: Poppins, oliva #7b753f, gris #3c393a, arena #faf4f0
  const OL = '#7b753f', OLL = '#A39C5E', GR = '#3c393a', AR = '#faf4f0';
  const LOGO_CLARO = 'data:image/png;base64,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';
  const ISO_CLARO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAANwAAAC7AQMAAAA0ZWIgAAAABlBMVEUAAAD69PDQWZlsAAAAAXRSTlMAQObYZgAAAspJREFUeNrtmEGumzAQhn87KLCIGpZZVCpHyAEilaPkKKz6jlUU9SBUvYC7oxJiusAGG89MnrJr9djkoe+NPfk8HlsBPp7/9zHfklebvH0ynQyvuMuwRy3CA3AS4Wn3btMpkWYUP0RvNAiRBwBJRjH87Odl4X0Nj4fy7r4DP24wPRd5jOIzeEk+dtCHFOxyERG9EREXeQx/cI7OREQlUeRoi6wBUJrRBhsAM5QymSTYapVHRORKIhrzSAMATptzEKBdqo+HhZbPmYgIQkIIgrhh61zQBptckId3XpAFtjIfuUzLYbE3rNlet8iLtzfEWyrA+16jL2cL4NCtezfaxqucZTLCOudXFyKvAKqdoCrAnhF09PDAlni3wBNr777AayivRNBlrazBC9qypRmAjaYc9pPapT5MntKmjSmvywqLfO8ViXDKVtputma+EtK+lUGuvJI5Rwm2+RbbYKfMaZj9l87Zc0VLRL/Id65tVWgOkQWzxdZhK2gSWHse1qygKHLUoNOgmtCgwR6CoSCINcQL0hMqckElZZGTNuyIVyU4DQ4afEAxVCa6KDVUdfKwVLcynLWvMjWNDMe2lrN15ORsf3OFbVdBhQwf/BIs05Q0y3NWXIezQRC39a0iKMCp4U4zu10EGilb5+8kbLaO7X8e/owawx9jTBvDB3veW/0iUBIRnZcM2C1I/AmxwFnr1BPfV6Pvmftb4DiGRs9ANz3pQ4y/eD0rqRKeDltIsOP6g9U6X/zfRt4OjD8Lxd+7mhQr18Z9sX6lYbCnlo27eCFFcv7e1297xl/ab7uX23irnQ6NAKenR0ctQK4401OweOlYZuSmx7J5/bTvtEvETRt21u4mXwTIFOfuPlR12lfpecjIjSI7AHbQhnXKpdCMAsz97Ye9CdBl/vaX30Yb9izAvF3b3XJVQuTir9dqSPqZogNg3cePUv/y8xc2oTrWeiBe4QAAAABJRU5ErkJggg==';
  const heroHas = hasMedia('hero');

  const h = cfg.hero||{}, se=cfg.servicios||{}, no=cfg.nosotros||{}, eq=cfg.equipo||{}, ub=cfg.ubicacion||{}, ct=cfg.cta||{};
  const sinEmoji = s => String(s==null?'':s).replace(/\p{Extended_Pictographic}\uFE0F?\s?/gu,'').trim();

  const servItems = (se.items||[]).map((it,i)=>{
    const foto = hasMedia('servicio-'+i) ? ` style="background-image:linear-gradient(180deg,rgba(40,38,38,0) 25%,rgba(40,38,38,.92) 100%),url(/media/servicio-${i});"` : '';
    return `
    <article class="svc${foto?' has-foto':''}"${foto}>
      ${foto?'':`<img class="svc-wm" src="${ISO_CLARO}" alt="" aria-hidden="true">`}
      <span class="num">${String(i+1).padStart(2,'0')}</span>
      <h3>${esc(sinEmoji(it.nombre))}</h3>
      <p>${esc(it.desc)}</p>
      <a href="/" class="more">Reservar turno →</a>
    </article>`;
  }).join('');

  const msgWaBase = (typeof eq.mensajeWa === 'string' && eq.mensajeWa.trim()) ? eq.mensajeWa : DEFAULT_WEB.equipo.mensajeWa;
  const teamItems = (eq.items||[]).map((m,i)=>{
    const tel = String(m.tel||'').replace(/[^\d]/g,'');
    const msgWa = msgWaBase.replace(/\{nombre\}/g, String(m.nombre||'').trim());
    const waHref = 'https://wa.me/' + tel + '?text=' + encodeURIComponent(msgWa);
    const contacto = tel ? `
      <div class="tcontact">
        <button type="button" class="tcbtn" onclick="toggleContacto(${i})">Contactar</button>
        <div class="tcopts" id="tcopts-${i}">
          <a href="tel:+${tel}" class="tcopt">Llamar</a>
          <a href="${esc(waHref)}" target="_blank" rel="noopener noreferrer" class="tcopt wa">WhatsApp</a>
        </div>
      </div>` : '';
    const foto = hasMedia('equipo-'+i)
      ? `<div class="tfoto" style="background-image:url(/media/equipo-${i});" role="img" aria-label="${esc(m.nombre)}"></div>`
      : `<div class="tfoto vacia"><span>${esc(m.iniciales)}</span></div>`;
    return `
    <div class="tmember">
      ${foto}
      <div class="tline"></div>
      <h3>${esc(m.nombre)}</h3>
      <div class="role">${esc(m.rol)}</div>
      <span class="mp">${esc(m.mp)}</span>
      ${contacto}
    </div>`;
  }).join('');

  const secServicios = se.visible===false ? '' : `
<section class="servicios" id="servicios">
  <div class="wrap sec-head">
    <div>
      <div class="kicker light">Qué hacemos</div>
      <h2 class="title">${esc(se.titulo)}</h2>
    </div>
    <p class="sub light">${esc(se.sub)}</p>
  </div>
  <div class="svc-grid">${servItems}</div>
</section>`;

  const secNosotros = no.visible===false ? '' : `
<section class="enfoque" id="enfoque">
  <div class="wrap narrow">
    <div class="kicker">Quiénes somos</div>
    <div class="line"></div>
    <h2 class="big">${esc(no.titulo)}</h2>
    <div class="cols">
      <p>${esc(no.p1)}</p>
      <p>${esc(no.p2)}</p>
    </div>
  </div>
</section>`;

  const secEquipo = eq.visible===false ? '' : `
<section class="equipo" id="equipo">
  <div class="wrap narrow">
    <div class="center">
      <div class="kicker">Nuestro equipo</div>
      <div class="line mid"></div>
      <h2 class="title">${esc(eq.titulo)}</h2>
    </div>
    <div class="team-grid">${teamItems}</div>
  </div>
</section>`;

  const mapaHTML = (ub.visible===false || ub.mapaVisible===false) ? '' : `
    <iframe class="loc-map" src="${esc(mapaEmbedSrc(ub))}" title="Ubicación de Kine House" loading="lazy" referrerpolicy="no-referrer-when-downgrade" allowfullscreen></iframe>`;
  const secUbic = ub.visible===false ? '' : `
<section class="ubicacion" id="ubicacion">
  <div class="wrap narrow loc">
    <div>
      <div class="kicker">Ubicación</div>
      <div class="line"></div>
      <h2 class="addr">${esc(ub.direccion)}</h2>
      <div class="city">${esc(ub.ciudad)}</div>
      <a href="${esc(ub.maps)}" target="_blank" rel="noopener noreferrer" class="btn btn-outline">Cómo llegar ↗</a>
    </div>
    ${mapaHTML}
  </div>
</section>`;

  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<link rel="manifest" href="/manifest.json">
<meta name="theme-color" content="${GR}">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Kine House">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<link rel="icon" type="image/png" sizes="512x512" href="/icon-512.png">
<link rel="apple-touch-icon" href="/icon-192.png">
<title>Kine House — Centro de Kinesiología y Fisioterapia</title>
<meta property="og:title" content="Kine House">
<meta property="og:description" content="Centro de Kinesiología y Fisioterapia · Readaptación Física en Salta">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@300;400;500;600&display=swap" rel="stylesheet">
<style>
:root{--ol:${OL};--oll:${OLL};--gr:${GR};--ar:${AR};--grd:#2e2c2c;--muted:#6a6562;--soft:#d6cfc7;--track:.2em;}
*{box-sizing:border-box;margin:0;padding:0;}
html{scroll-behavior:smooth;}
body{font-family:'Poppins',sans-serif;background:var(--gr);color:var(--ar);line-height:1.6;-webkit-font-smoothing:antialiased;overflow-x:hidden;}
a{color:inherit;text-decoration:none;} img{max-width:100%;display:block;}
.wrap{max-width:1280px;margin:0 auto;padding:0 40px;}
.wrap.narrow{max-width:1120px;}
.kicker{font-size:12px;font-weight:600;letter-spacing:.22em;text-transform:uppercase;color:var(--ol);}
.kicker.light{color:var(--oll);}
.line{width:56px;height:3px;background:var(--ol);margin:22px 0 28px;}
.line.mid{margin:22px auto 28px;}
.title{font-size:clamp(28px,3.4vw,42px);font-weight:600;line-height:1.2;letter-spacing:.08em;text-transform:uppercase;margin-top:16px;}
.center .title{margin-top:0;}
.sub{font-size:15px;font-weight:300;line-height:1.7;color:var(--muted);max-width:420px;}
.sub.light{color:var(--soft);}
.center{text-align:center;}
.btn{display:inline-block;font-family:inherit;font-size:12px;font-weight:600;letter-spacing:var(--track);text-transform:uppercase;padding:18px 32px;border:0;cursor:pointer;transition:background .15s,color .15s,border-color .15s;}
.btn-ol{background:var(--ol);color:var(--ar);}
.btn-ol:hover{background:var(--ar);color:var(--gr);}
.btn-gr{background:var(--gr);color:var(--ar);}
.btn-gr:hover{background:var(--ar);color:var(--gr);}
.btn-outline{border:1px solid var(--gr);color:var(--gr);padding:15px 26px;margin-top:36px;}
.btn-outline:hover{background:var(--gr);color:var(--ar);}
.link-line{display:inline-block;padding:8px 0;border-bottom:1px solid var(--oll);font-size:12px;font-weight:500;letter-spacing:var(--track);text-transform:uppercase;}
.link-line:hover{color:var(--oll);}

/* NAV */
.nav{position:relative;z-index:5;display:flex;align-items:center;justify-content:space-between;gap:24px;flex-wrap:wrap;padding-top:28px;padding-bottom:28px;}
.nav-logo img{width:118px;height:auto;}
.nav-right{display:flex;align-items:center;gap:36px;flex-wrap:wrap;}
.nav-link{font-size:12px;font-weight:500;letter-spacing:var(--track);text-transform:uppercase;color:#e6dfd6;}
.nav-link:hover{color:var(--oll);}
.nav-cta{background:var(--ar);color:var(--gr);padding:14px 24px;font-size:12px;font-weight:600;letter-spacing:var(--track);text-transform:uppercase;}
.nav-cta:hover{background:var(--ol);color:var(--ar);}
@media(max-width:700px){ .nav-link{display:none;} .nav-logo img{width:96px;} }

/* HERO */
.hero{position:relative;background:var(--gr);overflow:hidden;}
.hero-wm{position:absolute;right:-6%;bottom:-12%;width:46%;max-width:720px;opacity:.06;pointer-events:none;}
.hero-grid{position:relative;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,440px),1fr));gap:64px;align-items:center;padding-top:56px;padding-bottom:96px;}
.hero-tag{display:inline-block;background:var(--ol);color:var(--ar);padding:9px 16px;font-size:11px;font-weight:500;letter-spacing:.22em;text-transform:uppercase;}
.hero .line{background:var(--oll);margin:44px 0 28px;}
.hero h1{font-size:clamp(44px,7vw,92px);font-weight:600;line-height:1.02;letter-spacing:.04em;text-transform:uppercase;}
.hero h1 .hl{color:var(--oll);}
.hero p{margin-top:32px;max-width:520px;font-size:17px;font-weight:300;line-height:1.7;color:var(--soft);}
.hero-actions{margin-top:44px;display:flex;align-items:center;gap:28px;flex-wrap:wrap;}
.hero-visual{position:relative;}
.hero-visual .foto{width:100%;aspect-ratio:4/5;max-height:640px;background-size:cover;background-position:center;filter:grayscale(.85) sepia(.35) contrast(1.05);}
.hero-visual .sin-foto{width:100%;aspect-ratio:4/5;max-height:640px;display:flex;align-items:center;justify-content:center;background:var(--grd);}
.hero-visual .sin-foto img{width:70%;opacity:.12;}
.hero-visual .etiqueta{position:absolute;left:-1px;bottom:32px;background:var(--ar);color:var(--gr);padding:14px 20px;font-size:11px;font-weight:600;letter-spacing:var(--track);text-transform:uppercase;}
.scroll-hint{position:absolute;right:28px;bottom:40px;writing-mode:vertical-rl;font-size:10px;letter-spacing:.4em;text-transform:uppercase;color:#8f8983;}
@media(max-width:700px){ .wrap{padding:0 22px;} .hero-grid{gap:44px;padding-top:24px;padding-bottom:64px;} .scroll-hint{display:none;} }

/* ENFOQUE (Quiénes somos) */
.enfoque{background:var(--ar);color:var(--gr);padding:120px 0;}
.enfoque .big{font-size:clamp(28px,4vw,50px);font-weight:600;line-height:1.18;letter-spacing:.05em;text-transform:uppercase;}
.enfoque .cols{margin-top:56px;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:48px;}
.enfoque .cols p{font-size:16px;font-weight:300;line-height:1.8;color:#5a5653;}

/* SERVICIOS */
.servicios{background:var(--gr);}
.sec-head{display:flex;justify-content:space-between;align-items:flex-end;gap:24px;flex-wrap:wrap;padding-top:100px;padding-bottom:48px;}
.svc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:2px;background:var(--grd);}
.svc{position:relative;overflow:hidden;min-height:520px;display:flex;flex-direction:column;justify-content:flex-end;padding:40px;background:linear-gradient(180deg,#46433f 0%,#2b2929 100%);background-size:cover;background-position:center;}
.svc-wm{position:absolute;top:36px;right:-30px;width:220px;opacity:.08;}
.svc .num{align-self:flex-start;border:1px solid var(--oll);color:var(--oll);padding:5px 11px;font-size:11px;font-weight:600;letter-spacing:.2em;}
.svc h3{margin-top:20px;font-size:21px;font-weight:600;line-height:1.3;letter-spacing:.1em;text-transform:uppercase;}
.svc p{margin-top:14px;max-width:340px;font-size:14px;font-weight:300;line-height:1.7;color:#e3dcd3;}
.svc .more{margin-top:24px;font-size:11px;font-weight:600;letter-spacing:.22em;text-transform:uppercase;}
.svc .more:hover{color:var(--oll);}
@media(max-width:700px){ .sec-head{padding-top:72px;} .svc{min-height:380px;padding:32px 26px;} }

/* EQUIPO */
.equipo{background:var(--ar);color:var(--gr);padding:120px 0;}
.team-grid{margin-top:64px;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:32px;}
.tfoto{width:100%;aspect-ratio:3/4;background-size:cover;background-position:50% 25%;filter:grayscale(.85) sepia(.35) contrast(1.05);}
.tfoto.vacia{display:flex;align-items:center;justify-content:center;background:#e9e1d7;filter:none;}
.tfoto.vacia span{font-size:40px;font-weight:600;letter-spacing:.1em;color:var(--ol);}
.tline{width:32px;height:2px;background:var(--ol);margin:24px 0 16px;}
.tmember h3{font-size:17px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;}
.tmember .role{margin:6px 0 14px;font-size:13px;font-weight:300;color:var(--muted);}
.tmember .mp{display:inline-block;border:1px solid var(--ol);color:var(--ol);padding:5px 11px;font-size:11px;font-weight:500;letter-spacing:.18em;}
.tcontact{margin-top:18px;}
.tcbtn{font-family:inherit;font-size:11px;font-weight:600;letter-spacing:var(--track);text-transform:uppercase;background:var(--gr);color:var(--ar);border:0;padding:12px 20px;cursor:pointer;}
.tcbtn:hover{background:var(--ol);}
.tcopts{display:none;flex-direction:column;gap:8px;margin-top:10px;}
.tcopts.open{display:flex;}
.tcopt{display:block;text-align:center;font-size:12px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;padding:12px 16px;border:1px solid var(--gr);}
.tcopt.wa{background:var(--ol);border-color:var(--ol);color:var(--ar);}

/* CTA */
.cta{position:relative;background:var(--ol);overflow:hidden;text-align:center;}
.cta-wm{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:620px;max-width:90%;opacity:.1;pointer-events:none;}
.cta-in{position:relative;max-width:760px;margin:0 auto;padding:130px 40px;}
.cta-tag{display:inline-block;background:var(--gr);color:var(--ar);padding:9px 16px;font-size:11px;font-weight:500;letter-spacing:.22em;text-transform:uppercase;}
.cta h2{margin-top:36px;font-size:clamp(34px,5.4vw,68px);font-weight:600;line-height:1.08;letter-spacing:.05em;text-transform:uppercase;color:var(--ar);}
.cta p{margin:28px auto 0;max-width:520px;font-size:16px;font-weight:300;line-height:1.7;color:#efe8da;}
.cta .btn{margin-top:40px;}
@media(max-width:700px){ .cta-in{padding:90px 22px;} }

/* UBICACIÓN */
.ubicacion{background:var(--ar);color:var(--gr);padding:110px 0;}
.loc{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,380px),1fr));gap:56px;align-items:center;}
.addr{font-size:clamp(24px,3vw,36px);font-weight:600;line-height:1.3;letter-spacing:.08em;text-transform:uppercase;}
.city{margin-top:10px;font-size:15px;font-weight:300;color:var(--muted);}
.loc-map{width:100%;aspect-ratio:4/3;border:1px solid #d9cfc3;display:block;filter:grayscale(.6) sepia(.15);}

/* FOOTER */
.footer{background:var(--gr);border-top:3px solid var(--ol);}
.footer-in{display:flex;align-items:center;justify-content:space-between;gap:28px;flex-wrap:wrap;padding-top:44px;padding-bottom:44px;}
.footer-in img{width:92px;height:auto;}
.footer-dir{font-size:12px;letter-spacing:.12em;color:var(--soft);}
.footer-links{display:flex;gap:28px;flex-wrap:wrap;font-size:12px;letter-spacing:.12em;}
.footer-links a:hover{color:var(--oll);}
.footer-links .dim{color:#8f8983;}
.footer-copy{border-top:1px solid #4a4746;padding-top:18px;padding-bottom:24px;font-size:11px;letter-spacing:.1em;color:#8f8983;}
</style>
</head>
<body>

<header class="hero" id="top">
  <img class="hero-wm" src="${ISO_CLARO}" alt="" aria-hidden="true">
  <nav class="wrap nav" aria-label="Principal">
    <a href="#top" class="nav-logo"><img src="${LOGO_CLARO}" alt="Kine House, Rehabilitación y Movimiento"></a>
    <div class="nav-right">
      ${se.visible===false?'':'<a href="#servicios" class="nav-link">Servicios</a>'}
      ${eq.visible===false?'':'<a href="#equipo" class="nav-link">Equipo</a>'}
      ${ub.visible===false?'':'<a href="#ubicacion" class="nav-link">Ubicación</a>'}
      <a href="/" class="nav-cta">Reservar turno</a>
    </div>
  </nav>
  <div class="wrap hero-grid">
    <div>
      <span class="hero-tag">${esc(h.tag)}</span>
      <div class="line"></div>
      <h1>${esc(h.titulo)}<br><span class="hl">${esc(h.destacado)}</span></h1>
      <p>${esc(h.sub)}</p>
      <div class="hero-actions">
        <a href="/" class="btn btn-ol">Reservar turno</a>
        ${no.visible===false?'':'<a href="#enfoque" class="link-line">Conocé el centro</a>'}
      </div>
    </div>
    <div class="hero-visual">
      ${heroHas ? `<div class="foto" style="background-image:url(/media/hero);" role="img" aria-label="Kine House"></div>` : `<div class="sin-foto"><img src="${ISO_CLARO}" alt=""></div>`}
      <div class="etiqueta">De la camilla al gimnasio</div>
    </div>
  </div>
  <div class="scroll-hint" aria-hidden="true">Deslizá</div>
</header>
${secNosotros}
${secServicios}
${secEquipo}
<section class="cta" id="agendar">
  <img class="cta-wm" src="${ISO_CLARO}" alt="" aria-hidden="true">
  <div class="cta-in">
    <span class="cta-tag">Turnos online</span>
    <h2>${esc(ct.titulo)}</h2>
    <p>${esc(ct.sub)}</p>
    <a href="/" class="btn btn-gr">Reservar turno</a>
  </div>
</section>
${secUbic}

<footer class="footer">
  <div class="wrap footer-in">
    <a href="#top"><img src="${LOGO_CLARO}" alt="Kine House"></a>
    <div class="footer-dir">${esc(ub.direccion)} · ${esc(ub.ciudad)}</div>
    <div class="footer-links">
      <a href="https://instagram.com/kinehouse__" target="_blank" rel="noopener noreferrer">@kinehouse__</a>
      <a href="/">Turnos online</a>
      <a href="/staff" class="dim">Acceso equipo</a>
    </div>
  </div>
  <div class="wrap footer-copy">© <span id="yr"></span> Kine House · Rehabilitación &amp; Movimiento</div>
</footer>
<script>
document.getElementById('yr').textContent = new Date().getFullYear();
function toggleContacto(i){
  var el = document.getElementById('tcopts-'+i);
  var abierto = el.classList.contains('open');
  var todos = document.querySelectorAll('.tcopts');
  for (var k=0;k<todos.length;k++) todos[k].classList.remove('open');
  if(!abierto) el.classList.add('open');
}
if ('serviceWorker' in navigator) { window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(()=>{}); }); }
</script>
</body>
</html>`;
}

// ─── RENDER DEL TURNERO (public/index.html + config) ──────────────────────────
function renderTurnero(cfg){
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const tuColor = cfg.turnero || {};
  const olive = (tuColor.colorPropio === true)
    ? colorPrincipal({ color: tuColor.color })
    : colorPrincipal(cfg);
  const oliveDark = darken(olive, 0.28);
  const oliveDeep = darken(olive, 0.48);
  const vars = `--olive:${olive};--olive-dark:${oliveDark};--olive-deep:${oliveDeep};`
             + `--olive-soft:${lighten(olive, 0.88)};--olive-line:${lighten(olive, 0.55)};`;
  const tu = Object.assign({}, DEFAULT_WEB.turnero, cfg.turnero || {});
  const ub = cfg.ubicacion || {};
  // horarios y cupos de cada profesional (lo editado en el panel, o el default)
  const horarios = {};
  Object.keys(PROFESIONALES).forEach(id => {
    horarios[id] = (cfg.horarios && cfg.horarios[id]) || DEFAULT_HORARIOS[id] || horariosGenericos();
  });
  // foto de cada profesional: se reusa la que se subió en la sección Equipo
  const fotosProf = {};
  const equipoItems = (cfg.equipo && cfg.equipo.items) || [];
  Object.keys(PROFESIONALES).forEach(id => {
    const p = PROFESIONALES[id];
    const i = equipoItems.findIndex(m =>
      (String(m.mp||'').replace(/\D/g,'') && String(m.mp||'').replace(/\D/g,'') === String(p.mp)) ||
      String(m.nombre||'').trim().toLowerCase() === String(p.nombre||'').trim().toLowerCase()
    );
    if (i >= 0 && hasMedia('equipo-' + i)) fotosProf[id] = '/media/equipo-' + i;
  });
  const data = {
    titulo: tu.titulo, sub: tu.sub, labelProfesional: tu.labelProfesional,
    notaEmail: tu.notaEmail, exitoTitulo: tu.exitoTitulo, exitoNota: tu.exitoNota,
    direccion: ub.direccion || DEFAULT_WEB.ubicacion.direccion,
    ciudad: ub.ciudad || DEFAULT_WEB.ubicacion.ciudad,
    maps: ub.maps || DEFAULT_WEB.ubicacion.maps,
    logo: logoSrcDe(),
    heroFoto: hasMedia('turnero-hero') ? '/media/turnero-hero' : '',
    mapa: mapaEmbedSrc(ub),
    mapaVisible: !(ub.visible===false || ub.mapaVisible===false),
    horarios: horarios,
    fotosProf: fotosProf
  };
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return html
    .replace('/*KH_VARS*/', vars)
    .replace('/*KH_CFG*/', 'window.KH_CFG = Object.assign(window.KH_CFG, ' + json + ');')
    .replace('content="#46482c"', 'content="' + oliveDeep + '"');
}

// ─── ENDPOINTS WEB ───────────────────────────────────────────────────────────
app.get('/api/web', (req, res) => { res.json(getWebConfig()); });

app.post('/api/web', authPanel, (req, res) => {
  try { setWebConfig(req.body || {}); res.json({ ok: true }); }
  catch(e){ res.status(500).json({ error: e.message }); }
});

app.post('/api/web/upload', authPanel, (req, res) => {
  const { clave, dataUri } = req.body || {};
  if (!/^(logo|hero|nosotros|turnero-hero|equipo-\d+|fondo-(servicios|nosotros|equipo|cta|ubicacion))$/.test(clave)) return res.status(400).json({ error: 'Clave inválida' });
  const m = /^data:([^;]+);base64,(.+)$/.exec(dataUri||'');
  if (!m) return res.status(400).json({ error: 'Imagen inválida' });
  db.prepare("INSERT INTO web_media (clave, mime, datos, actualizado) VALUES (?,?,?,datetime('now','-3 hours')) ON CONFLICT(clave) DO UPDATE SET mime=excluded.mime, datos=excluded.datos, actualizado=excluded.actualizado")
    .run(clave, m[1], m[2]);
  res.json({ ok: true });
});

app.delete('/api/web/upload/:clave', authPanel, (req, res) => {
  db.prepare("DELETE FROM web_media WHERE clave = ?").run(req.params.clave);
  res.json({ ok: true });
});

app.get('/media/:clave', (req, res) => {
  const row = db.prepare("SELECT mime, datos FROM web_media WHERE clave = ?").get(req.params.clave);
  if (!row) return res.status(404).send('Sin imagen');
  res.set('Content-Type', row.mime);
  res.set('Cache-Control', 'no-cache');
  res.send(Buffer.from(row.datos, 'base64'));
});

app.get('/', (req, res) => {
  res.set('Cache-Control','no-cache');
  try { res.send(renderTurnero(getWebConfig())); }
  catch(e) { console.error('Error render turnero:', e.message); res.sendFile(path.join(__dirname, 'public', 'index.html')); }
});
app.get('/asistencia', (req, res) => res.sendFile(path.join(__dirname, 'public', 'asistencia.html')));
app.get('/agenda', (req, res) => res.sendFile(path.join(__dirname, 'public', 'agenda.html')));
app.get('/inicio', (req, res) => { res.set('Cache-Control','no-cache'); res.send(renderLanding(getWebConfig())); });
app.get('/admin-web', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-web.html')));
app.get('/staff', (req, res) => res.sendFile(path.join(__dirname, 'public', 'staff.html')));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`✅ Servidor corriendo en http://localhost:${PORT}`));
