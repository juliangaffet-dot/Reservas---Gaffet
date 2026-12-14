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
  // Página de inicio Kine House: réplica del boceto aprobado (colores y fotos de marca).
  // Las fotos están en public/ (kh-*.jpg). Dirección y mapa salen del panel (/admin-web).
  const ub = Object.assign({}, DEFAULT_WEB.ubicacion, cfg.ubicacion || {});
  const ISO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAANwAAAC7AQMAAAA0ZWIgAAAABlBMVEUAAAD69PDQWZlsAAAAAXRSTlMAQObYZgAAAspJREFUeNrtmEGumzAQhn87KLCIGpZZVCpHyAEilaPkKKz6jlUU9SBUvYC7oxJiusAGG89MnrJr9djkoe+NPfk8HlsBPp7/9zHfklebvH0ynQyvuMuwRy3CA3AS4Wn3btMpkWYUP0RvNAiRBwBJRjH87Odl4X0Nj4fy7r4DP24wPRd5jOIzeEk+dtCHFOxyERG9EREXeQx/cI7OREQlUeRoi6wBUJrRBhsAM5QymSTYapVHRORKIhrzSAMATptzEKBdqo+HhZbPmYgIQkIIgrhh61zQBptckId3XpAFtjIfuUzLYbE3rNlet8iLtzfEWyrA+16jL2cL4NCtezfaxqucZTLCOudXFyKvAKqdoCrAnhF09PDAlni3wBNr777AayivRNBlrazBC9qypRmAjaYc9pPapT5MntKmjSmvywqLfO8ViXDKVtputma+EtK+lUGuvJI5Rwm2+RbbYKfMaZj9l87Zc0VLRL/Id65tVWgOkQWzxdZhK2gSWHse1qygKHLUoNOgmtCgwR6CoSCINcQL0hMqckElZZGTNuyIVyU4DQ4afEAxVCa6KDVUdfKwVLcynLWvMjWNDMe2lrN15ORsf3OFbVdBhQwf/BIs05Q0y3NWXIezQRC39a0iKMCp4U4zu10EGilb5+8kbLaO7X8e/owawx9jTBvDB3veW/0iUBIRnZcM2C1I/AmxwFnr1BPfV6Pvmftb4DiGRs9ANz3pQ4y/eD0rqRKeDltIsOP6g9U6X/zfRt4OjD8Lxd+7mhQr18Z9sX6lYbCnlo27eCFFcv7e1297xl/ab7uX23irnQ6NAKenR0ctQK4401OweOlYZuSmx7J5/bTvtEvETRt21u4mXwTIFOfuPlR12lfpecjIjSI7AHbQhnXKpdCMAsz97Ye9CdBl/vaX30Yb9izAvF3b3XJVQuTir9dqSPqZogNg3cePUv/y8xc2oTrWeiBe4QAAAABJRU5ErkJggg==';
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<link rel="manifest" href="/manifest.json">
<meta name="theme-color" content="#3c393a">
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
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Poppins:wght@300;400;500;600&display=swap">
<style>
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:#3c393a;-webkit-font-smoothing:antialiased}
a{color:#faf4f0}a:hover{color:#A39C5E}
img{max-width:100%}
@media(max-width:700px){ nav[aria-label="Principal"] > a:not(:last-child){display:none} }
</style>
</head>
<body>
<div style="font-family: 'Poppins', sans-serif; color: #faf4f0; background: #3c393a; width: 100%; overflow: hidden">

  <!-- HERO -->
  <section style="position: relative; background: #3c393a; overflow: hidden">
    <img src="${ISO}" alt="" aria-hidden="true" style="position: absolute; right: -6%; bottom: -12%; width: 46%; max-width: 720px; opacity: 0.06; pointer-events: none">
    <header style="position: relative; max-width: 1280px; margin: 0 auto; padding: 28px 40px; display: flex; align-items: center; justify-content: space-between; gap: 24px; flex-wrap: wrap">
      <img src="/kh-logo.png" alt="Kine House, Rehabilitación y Movimiento" style="width: 118px; height: auto; display: block">
      <nav aria-label="Principal" style="display: flex; align-items: center; gap: 36px; flex-wrap: wrap">
        <a href="#servicios" style="font-size: 12px; font-weight: 500; letter-spacing: 0.2em; text-transform: uppercase; text-decoration: none; color: #e6dfd6">Servicios</a>
        <a href="#equipo" style="font-size: 12px; font-weight: 500; letter-spacing: 0.2em; text-transform: uppercase; text-decoration: none; color: #e6dfd6">Equipo</a>
        <a href="#ubicacion" style="font-size: 12px; font-weight: 500; letter-spacing: 0.2em; text-transform: uppercase; text-decoration: none; color: #e6dfd6">Ubicación</a>
        <a href="/" style="display: inline-block; background: #faf4f0; color: #3c393a; padding: 14px 24px; font-size: 12px; font-weight: 600; letter-spacing: 0.2em; text-transform: uppercase; text-decoration: none">Reservar turno</a>
      </nav>
    </header>

    <div style="position: relative; max-width: 1280px; margin: 0 auto; padding: 56px 40px 96px; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 440px), 1fr)); gap: 64px; align-items: center">
      <div>
        <div style="display: inline-block; background: #7b753f; color: #faf4f0; padding: 9px 16px; font-size: 11px; font-weight: 500; letter-spacing: 0.22em; text-transform: uppercase">Salta · Kinesiología &amp; Fisioterapia</div>
        <div style="width: 56px; height: 3px; background: #A39C5E; margin: 44px 0 28px"></div>
        <h1 style="margin: 0; font-size: clamp(48px, 7vw, 92px); font-weight: 600; line-height: 1.02; letter-spacing: 0.04em; text-transform: uppercase; color: #faf4f0">Volvé a<br><span style="color: #A39C5E">moverte.</span></h1>
        <p style="margin: 32px 0 0; max-width: 520px; font-size: 17px; font-weight: 300; line-height: 1.7; color: #d6cfc7">Kinesiología, fisioterapia y readaptación física en Salta. Tratamientos personalizados para recuperarte de una lesión y volver a rendir.</p>
        <div style="margin-top: 44px; display: flex; align-items: center; gap: 28px; flex-wrap: wrap">
          <a href="/" style="display: inline-block; background: #7b753f; color: #faf4f0; padding: 18px 32px; font-size: 12px; font-weight: 600; letter-spacing: 0.2em; text-transform: uppercase; text-decoration: none">Reservar turno</a>
          <a href="#enfoque" style="display: inline-block; padding: 8px 0; border-bottom: 1px solid #A39C5E; color: #faf4f0; font-size: 12px; font-weight: 500; letter-spacing: 0.2em; text-transform: uppercase; text-decoration: none">Conocé el centro</a>
        </div>
      </div>
      <div style="position: relative">
        <img src="/kh-hero.jpg" alt="Paciente entrenando con barra en el gimnasio de Kine House" style="display: block; width: 100%; aspect-ratio: 938 / 1021; object-fit: cover">
        <div style="position: absolute; left: -1px; bottom: 32px; background: #faf4f0; color: #3c393a; padding: 14px 20px; font-size: 11px; font-weight: 600; letter-spacing: 0.2em; text-transform: uppercase">De la camilla al gimnasio</div>
      </div>
    </div>
    <div aria-hidden="true" style="position: absolute; right: 28px; bottom: 40px; writing-mode: vertical-rl; font-size: 10px; letter-spacing: 0.4em; text-transform: uppercase; color: #8f8983">Deslizá</div>
  </section>

  <!-- ENFOQUE -->
  <section id="enfoque" style="background: #faf4f0; color: #3c393a">
    <div style="max-width: 1120px; margin: 0 auto; padding: 120px 40px">
      <div style="font-size: 12px; font-weight: 600; letter-spacing: 0.22em; text-transform: uppercase; color: #7b753f">Nuestro enfoque</div>
      <div style="width: 56px; height: 3px; background: #7b753f; margin: 22px 0 30px"></div>
      <h2 style="margin: 0; font-size: clamp(30px, 4vw, 50px); font-weight: 600; line-height: 1.18; letter-spacing: 0.05em; text-transform: uppercase">No tratamos lesiones.<br>Acompañamos <span style="color: #7b753f">recuperaciones.</span></h2>
      <div style="margin-top: 56px; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); gap: 48px">
        <p style="margin: 0; font-size: 16px; font-weight: 300; line-height: 1.8; color: #5a5653">Cada cuerpo se recupera distinto. Por eso combinamos evaluación clínica, trabajo manual y entrenamiento de readaptación en un plan hecho para vos.</p>
        <p style="margin: 0; font-size: 16px; font-weight: 300; line-height: 1.8; color: #5a5653">Un equipo de tres kinesiólogos, un mismo enfoque: que vuelvas a moverte con confianza, sin dolor y preparado para lo que viene.</p>
      </div>
    </div>
  </section>

  <!-- SERVICIOS -->
  <section id="servicios" style="background: #3c393a">
    <div style="max-width: 1280px; margin: 0 auto; padding: 100px 40px 48px; display: flex; justify-content: space-between; align-items: flex-end; gap: 24px; flex-wrap: wrap">
      <div>
        <div style="font-size: 12px; font-weight: 600; letter-spacing: 0.22em; text-transform: uppercase; color: #A39C5E">Qué hacemos</div>
        <h2 style="margin: 16px 0 0; font-size: clamp(28px, 3.4vw, 42px); font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase">Servicios</h2>
      </div>
      <p style="margin: 0; max-width: 420px; font-size: 15px; font-weight: 300; line-height: 1.7; color: #d6cfc7">Cada tratamiento arranca con una evaluación y se diseña según tus objetivos.</p>
    </div>
    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); gap: 2px; background: #2e2c2c">
      <article class="svc" style="min-height: 560px; background: linear-gradient(180deg, rgba(43,41,41,0) 22%, rgba(43,41,41,0.75) 48%, #2b2929 62%), url(/kh-servicio-1.jpg) top center / 100% auto no-repeat, #2b2929; display: flex; flex-direction: column; justify-content: flex-end; padding: 40px">
        <div style="display: inline-block; align-self: flex-start; border: 1px solid #A39C5E; color: #A39C5E; padding: 5px 11px; font-size: 11px; font-weight: 600; letter-spacing: 0.2em">01</div>
        <h3 style="margin: 20px 0 0; font-size: 22px; font-weight: 600; line-height: 1.3; letter-spacing: 0.1em; text-transform: uppercase">Kinesiología y fisioterapia</h3>
        <p style="margin: 14px 0 0; max-width: 340px; font-size: 14px; font-weight: 300; line-height: 1.7; color: #e3dcd3">Evaluación, terapia manual y agentes físicos para tratar el dolor y recuperar la función.</p>
        <a href="/" style="margin-top: 24px; font-size: 11px; font-weight: 600; letter-spacing: 0.22em; text-transform: uppercase; text-decoration: none">Ver más →</a>
      </article>
      <article class="svc" style="min-height: 560px; background: linear-gradient(180deg, rgba(43,41,41,0) 22%, rgba(43,41,41,0.75) 48%, #2b2929 62%), url(/kh-servicio-2.jpg) top center / 100% auto no-repeat, #2b2929; display: flex; flex-direction: column; justify-content: flex-end; padding: 40px">
        <div style="display: inline-block; align-self: flex-start; border: 1px solid #A39C5E; color: #A39C5E; padding: 5px 11px; font-size: 11px; font-weight: 600; letter-spacing: 0.2em">02</div>
        <h3 style="margin: 20px 0 0; font-size: 22px; font-weight: 600; line-height: 1.3; letter-spacing: 0.1em; text-transform: uppercase">Readaptación deportiva</h3>
        <p style="margin: 14px 0 0; max-width: 340px; font-size: 14px; font-weight: 300; line-height: 1.7; color: #e3dcd3">El puente entre la lesión y la cancha: fuerza, control y gesto deportivo para volver a competir.</p>
        <a href="/" style="margin-top: 24px; font-size: 11px; font-weight: 600; letter-spacing: 0.22em; text-transform: uppercase; text-decoration: none">Ver más →</a>
      </article>
      <article class="svc" style="min-height: 560px; background: linear-gradient(180deg, rgba(43,41,41,0) 22%, rgba(43,41,41,0.75) 48%, #2b2929 62%), url(/kh-servicio-3.jpg) top center / 100% auto no-repeat, #2b2929; display: flex; flex-direction: column; justify-content: flex-end; padding: 40px">
        <div style="display: inline-block; align-self: flex-start; border: 1px solid #A39C5E; color: #A39C5E; padding: 5px 11px; font-size: 11px; font-weight: 600; letter-spacing: 0.2em">03</div>
        <h3 style="margin: 20px 0 0; font-size: 22px; font-weight: 600; line-height: 1.3; letter-spacing: 0.1em; text-transform: uppercase">Planes de entrenamiento</h3>
        <p style="margin: 14px 0 0; max-width: 340px; font-size: 14px; font-weight: 300; line-height: 1.7; color: #e3dcd3">Rutinas personalizadas con seguimiento, para sostener la recuperación y mejorar el rendimiento.</p>
        <a href="/" style="margin-top: 24px; font-size: 11px; font-weight: 600; letter-spacing: 0.22em; text-transform: uppercase; text-decoration: none">Ver más →</a>
      </article>
    </div>
  </section>

  <!-- EQUIPO -->
  <section id="equipo" style="background: #faf4f0; color: #3c393a">
    <div style="max-width: 1120px; margin: 0 auto; padding: 120px 40px">
      <div style="text-align: center">
        <div style="font-size: 12px; font-weight: 600; letter-spacing: 0.22em; text-transform: uppercase; color: #7b753f">Nuestro equipo</div>
        <div style="width: 56px; height: 3px; background: #7b753f; margin: 22px auto 28px"></div>
        <h2 style="margin: 0; font-size: clamp(28px, 3.4vw, 42px); font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase">Quiénes te acompañan</h2>
        <p style="margin: 16px 0 0; font-size: 15px; font-weight: 300; color: #6a6562">Tres kinesiólogos, un mismo estándar de cuidado.</p>
      </div>
      <div style="margin-top: 64px; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); gap: 32px">
        <div>
          <img src="/kh-equipo-1.jpg" alt="Lic. Julián Gaffet" style="display: block; width: 100%; aspect-ratio: 3 / 4; object-fit: cover; object-position: 50% 25%">
          <div style="width: 32px; height: 2px; background: #7b753f; margin: 24px 0 16px"></div>
          <h3 style="margin: 0; font-size: 17px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase">Lic. Julián Gaffet</h3>
          <p style="margin: 6px 0 14px; font-size: 13px; font-weight: 300; color: #6a6562">Lic. en Kinesiología y Fisioterapia</p>
          <div style="display: inline-block; border: 1px solid #7b753f; color: #7b753f; padding: 5px 11px; font-size: 11px; font-weight: 500; letter-spacing: 0.18em">M.P. 1321</div>
        </div>
        <div>
          <img src="/kh-equipo-2.jpg" alt="Lic. Mauro Ayub" style="display: block; width: 100%; aspect-ratio: 3 / 4; object-fit: cover; object-position: 50% 25%">
          <div style="width: 32px; height: 2px; background: #7b753f; margin: 24px 0 16px"></div>
          <h3 style="margin: 0; font-size: 17px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase">Lic. Mauro Ayub</h3>
          <p style="margin: 6px 0 14px; font-size: 13px; font-weight: 300; color: #6a6562">Lic. en Kinesiología y Fisioterapia</p>
          <div style="display: inline-block; border: 1px solid #7b753f; color: #7b753f; padding: 5px 11px; font-size: 11px; font-weight: 500; letter-spacing: 0.18em">M.P. 1263</div>
        </div>
        <div>
          <img src="/kh-equipo-3.jpg" alt="Lic. Esteban Videla" style="display: block; width: 100%; aspect-ratio: 3 / 4; object-fit: cover; object-position: 50% 25%">
          <div style="width: 32px; height: 2px; background: #7b753f; margin: 24px 0 16px"></div>
          <h3 style="margin: 0; font-size: 17px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase">Lic. Esteban Videla</h3>
          <p style="margin: 6px 0 14px; font-size: 13px; font-weight: 300; color: #6a6562">Lic. en Kinesiología y Fisioterapia</p>
          <div style="display: inline-block; border: 1px solid #7b753f; color: #7b753f; padding: 5px 11px; font-size: 11px; font-weight: 500; letter-spacing: 0.18em">M.P. 1337</div>
        </div>
      </div>
    </div>
  </section>

  <!-- CTA -->
  <section id="turno" style="position: relative; background: #7b753f; overflow: hidden">
    <img src="${ISO}" alt="" aria-hidden="true" style="position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 620px; max-width: 90%; opacity: 0.1; pointer-events: none">
    <div style="position: relative; max-width: 760px; margin: 0 auto; padding: 130px 40px; text-align: center">
      <div style="display: inline-block; background: #3c393a; color: #faf4f0; padding: 9px 16px; font-size: 11px; font-weight: 500; letter-spacing: 0.22em; text-transform: uppercase">Turnos online</div>
      <h2 style="margin: 36px 0 0; font-size: clamp(36px, 5.4vw, 68px); font-weight: 600; line-height: 1.08; letter-spacing: 0.05em; text-transform: uppercase; color: #faf4f0">Empezá tu<br>recuperación</h2>
      <p style="margin: 28px auto 0; max-width: 520px; font-size: 16px; font-weight: 300; line-height: 1.7; color: #efe8da">Reservá tu turno online y elegí el profesional, el día y el horario.</p>
      <a href="/" style="display: inline-block; margin-top: 40px; background: #3c393a; color: #faf4f0; padding: 18px 34px; font-size: 12px; font-weight: 600; letter-spacing: 0.2em; text-transform: uppercase; text-decoration: none">Reservar turno</a>
    </div>
  </section>

  <!-- UBICACION -->
  <section id="ubicacion" style="background: #faf4f0; color: #3c393a">
    <div style="max-width: 1120px; margin: 0 auto; padding: 110px 40px; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 380px), 1fr)); gap: 56px; align-items: center">
      <div>
        <div style="font-size: 12px; font-weight: 600; letter-spacing: 0.22em; text-transform: uppercase; color: #7b753f">Ubicación</div>
        <div style="width: 56px; height: 3px; background: #7b753f; margin: 22px 0 28px"></div>
        <h2 style="margin: 0; font-size: clamp(26px, 3vw, 36px); font-weight: 600; line-height: 1.3; letter-spacing: 0.08em; text-transform: uppercase">Cmte. Piedrabuena 820</h2>
        <p style="margin: 10px 0 0; font-size: 15px; font-weight: 300; color: #6a6562">Grand Bourg · Salta, Argentina</p>
        <a href="${esc(ub.maps)}" target="_blank" rel="noopener noreferrer" style="display: inline-block; margin-top: 36px; border: 1px solid #3c393a; color: #3c393a; padding: 15px 26px; font-size: 12px; font-weight: 600; letter-spacing: 0.2em; text-transform: uppercase; text-decoration: none">Cómo llegar ↗</a>
      </div>
      <iframe src="${esc(mapaEmbedSrc(ub))}" title="Ubicación de Kine House" loading="lazy" referrerpolicy="no-referrer-when-downgrade" allowfullscreen style="display: block; width: 100%; aspect-ratio: 4 / 3; border: 1px solid #d9cfc3"></iframe>
    </div>
  </section>

  <!-- FOOTER -->
  <footer style="background: #3c393a; border-top: 3px solid #7b753f">
    <div style="max-width: 1280px; margin: 0 auto; padding: 44px 40px; display: flex; align-items: center; justify-content: space-between; gap: 28px; flex-wrap: wrap">
      <img src="/kh-logo.png" alt="Kine House" style="width: 92px; height: auto; display: block">
      <div style="font-size: 12px; font-weight: 400; letter-spacing: 0.12em; color: #d6cfc7">Cmte. Piedrabuena 820 · Salta, Argentina</div>
      <div style="display: flex; gap: 28px; flex-wrap: wrap">
        <a href="https://instagram.com/kinehouse__" target="_blank" rel="noopener noreferrer" style="font-size: 12px; letter-spacing: 0.12em; text-decoration: none">@kinehouse__</a>
        <a href="/" style="font-size: 12px; letter-spacing: 0.12em; text-decoration: none">Turnos online</a>
        <a href="/staff" style="font-size: 12px; letter-spacing: 0.12em; text-decoration: none; color: #8f8983">Acceso equipo</a>
      </div>
    </div>
  </footer>
</div>

<script>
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

// ─── TESTS DE PACIENTES (Örebro corto + PSFS) ────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS tests_pacientes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    creado TEXT DEFAULT (datetime('now','-3 hours')),
    nombre TEXT NOT NULL,
    telefono TEXT,
    profesional TEXT,
    orebro TEXT NOT NULL,          -- JSON: [r1..r10]
    orebro_total INTEGER NOT NULL,
    psfs TEXT NOT NULL,            -- JSON: [{actividad, valor}]
    psfs_promedio REAL,
    token TEXT,                    -- link de reevaluación
    origen_id INTEGER              -- test anterior (si es reevaluación)
  );
`);
try { db.exec(`ALTER TABLE tests_pacientes ADD COLUMN tipo TEXT DEFAULT 'orebro-psfs'`); } catch(e) {}
try { db.exec(`ALTER TABLE tests_pacientes ADD COLUMN modo TEXT DEFAULT 'link'`); } catch(e) {}

const OREBRO_DURACION = ['0–1 semana','1–2 semanas','3–4 semanas','4–5 semanas','6–8 semanas','9–11 semanas','3–6 meses','6–9 meses','9–12 meses','Más de 1 año'];

function calcularOrebro(r) {
  // r[0] = duración (1–10). r[1..9] = 0–10. Invertidos: ítems 3, 4 y 8.
  let total = r[0];
  for (let i = 1; i < 10; i++) {
    const item = i + 1;
    total += (item === 3 || item === 4 || item === 8) ? 10 - r[i] : r[i];
  }
  return total;
}

const enviosPorIp = new Map();
function limiteEnvios(req, res, next) {
  const ip = req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.ip;
  const ahora = Date.now();
  const lista = (enviosPorIp.get(ip) || []).filter(t => ahora - t < 60 * 60 * 1000);
  if (lista.length >= 40) return res.status(429).json({ error: 'Demasiados envíos. Probá más tarde.' });
  lista.push(ahora);
  enviosPorIp.set(ip, lista);
  next();
}

function testParaPanel(row) {
  return {
    id: row.id, creado: row.creado, nombre: row.nombre, telefono: row.telefono || '',
    profesional: row.profesional || '', orebro: JSON.parse(row.orebro), orebro_total: row.orebro_total,
    psfs: JSON.parse(row.psfs), psfs_promedio: row.psfs_promedio, token: row.token, origen_id: row.origen_id,
    tipo: row.tipo || 'orebro-psfs', modo: row.modo || 'link'
  };
}

// Público: datos mínimos para precargar una reevaluación (solo nombre y actividades)
app.get('/api/tests/reevaluacion/:token', (req, res) => {
  const row = db.prepare('SELECT id, nombre, profesional, psfs FROM tests_pacientes WHERE token = ?').get(String(req.params.token || ''));
  if (!row) return res.status(404).json({ error: 'Link no válido' });
  const actividades = JSON.parse(row.psfs).map(p => p.actividad);
  res.json({ nombre: row.nombre, profesional: row.profesional || '', actividades });
});

// Público: el paciente envía el test
app.post('/api/tests', limiteEnvios, (req, res) => {
  try {
    const b = req.body || {};
    const nombre = String(b.nombre || '').trim().slice(0, 120);
    const telefono = String(b.telefono || '').trim().slice(0, 40);
    const profesional = String(b.profesional || '').trim().slice(0, 40);
    if (!nombre) return res.status(400).json({ error: 'Falta el nombre' });

    const r = Array.isArray(b.orebro) ? b.orebro.map(Number) : [];
    if (r.length !== 10) return res.status(400).json({ error: 'Faltan respuestas del Örebro' });
    if (!(Number.isInteger(r[0]) && r[0] >= 1 && r[0] <= 10)) return res.status(400).json({ error: 'Duración inválida' });
    for (let i = 1; i < 10; i++) {
      if (!(Number.isInteger(r[i]) && r[i] >= 0 && r[i] <= 10)) return res.status(400).json({ error: 'Respuesta inválida en el ítem ' + (i + 1) });
    }

    const psfsIn = Array.isArray(b.psfs) ? b.psfs.slice(0, 5) : [];
    const psfs = psfsIn
      .map(p => ({ actividad: String((p && p.actividad) || '').trim().slice(0, 140), valor: Number(p && p.valor) }))
      .filter(p => p.actividad && Number.isInteger(p.valor) && p.valor >= 0 && p.valor <= 10);
    if (psfs.length === 0) return res.status(400).json({ error: 'Completá al menos una actividad de la PSFS' });
    const psfsPromedio = Math.round((psfs.reduce((s, p) => s + p.valor, 0) / psfs.length) * 10) / 10;

    let origenId = null;
    let tel = telefono, prof = profesional;
    if (b.reevaluacion) {
      const prev = db.prepare('SELECT id, telefono, profesional FROM tests_pacientes WHERE token = ?').get(String(b.reevaluacion));
      if (prev) {
        origenId = prev.id;
        if (!tel) tel = prev.telefono || '';
        if (!prof) prof = prev.profesional || '';
      }
    }

    const total = calcularOrebro(r);
    const token = crypto.randomBytes(12).toString('hex');
    const modo = b.modo === 'tablet' ? 'tablet' : 'link';
    const info = db.prepare(`INSERT INTO tests_pacientes (nombre, telefono, profesional, orebro, orebro_total, psfs, psfs_promedio, token, origen_id, tipo, modo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(nombre, tel, prof, JSON.stringify(r), total, JSON.stringify(psfs), psfsPromedio, token, origenId, 'orebro-psfs', modo);

    res.json({ ok: true, id: info.lastInsertRowid, orebro_total: total, psfs_promedio: psfsPromedio });
  } catch (e) {
    console.error('Error guardando test:', e.message);
    res.status(500).json({ error: 'No se pudo guardar. Probá de nuevo.' });
  }
});

// Panel: listado de tests
app.get('/api/tests', authPanel, (req, res) => {
  const rows = db.prepare('SELECT * FROM tests_pacientes ORDER BY creado DESC, id DESC').all();
  res.json(rows.map(testParaPanel));
});

// Panel: borrar un test
app.delete('/api/tests/:id', authPanel, (req, res) => {
  db.prepare('DELETE FROM tests_pacientes WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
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
app.get('/test', (req, res) => { res.set('Cache-Control','no-cache'); res.sendFile(path.join(__dirname, 'public', 'test.html')); });
app.get('/tests', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tests.html')));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`✅ Servidor corriendo en http://localhost:${PORT}`));
