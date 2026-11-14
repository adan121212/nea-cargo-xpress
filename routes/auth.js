const express = require('express');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { body, validationResult } = require('express-validator');
const pool = require('../db');
const { enviarCorreoConfirmacion, enviarCorreoRecuperacion, enviarCorreoNuevoRegistroAdmin } = require('../utils/mailer');
const { enviarCorreoCasillero } = require('../utils/correoCasillero');
const { generarNumeroCasillero } = require('../utils/casillero');
const { registrarReferido } = require('../utils/referidos');
const cloudinary = require('../utils/cloudinary');

const router = express.Router();

// Hash señuelo para evitar timing attacks en el login
const HASH_SENUELO = bcrypt.hashSync('contraseña_senuelo_para_evitar_timing_attack', 10);

// Multer en memoria para recibir el PDF del aviso de operación
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 }, // máximo 8 MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') {
      cb(null, true);
    } else {
      cb(new Error('Solo se aceptan archivos PDF para el aviso de operación'));
    }
  },
});

// --- POST /api/auth/registro ---
// Acepta multipart/form-data porque las empresas suben el PDF.
// Para cuentas personales también funciona — el PDF es ignorado si tipo_cuenta = 'personal'.
router.post(
  '/registro',
  upload.single('aviso_operacion'),
  async (req, res) => {
    const tipo_cuenta = req.body.tipo_cuenta === 'empresa' ? 'empresa' : 'personal';

    // Validaciones base (aplican a ambos tipos)
    const erroresBase = [];
    if (!req.body.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(req.body.email)) {
      erroresBase.push({ msg: 'Email inválido' });
    }
    if (!req.body.password || req.body.password.length < 8) {
      erroresBase.push({ msg: 'La contraseña debe tener al menos 8 caracteres' });
    }
    if (tipo_cuenta === 'personal') {
      if (!req.body.nombre?.trim()) erroresBase.push({ msg: 'El nombre es obligatorio' });
      if (!req.body.apellido?.trim()) erroresBase.push({ msg: 'El apellido es obligatorio' });
    } else {
      if (!req.body.razon_social?.trim()) erroresBase.push({ msg: 'La razón social es obligatoria' });
      if (!req.body.ruc?.trim()) erroresBase.push({ msg: 'El RUC es obligatorio' });
      if (!req.body.nombre_contacto?.trim()) erroresBase.push({ msg: 'El nombre del contacto es obligatorio' });
      if (!req.file) erroresBase.push({ msg: 'El aviso de operación en PDF es obligatorio para cuentas de empresa' });
    }
    if (erroresBase.length > 0) {
      return res.status(400).json({ errores: erroresBase });
    }

    const {
      nombre, apellido, email, telefono, password,
      razon_social, ruc, nombre_contacto,
    } = req.body;

    const emailNorm = email.trim().toLowerCase();

    const client = await pool.connect();
    try {
      const existente = await client.query('SELECT id FROM usuarios WHERE email = $1', [emailNorm]);
      if (existente.rows.length > 0) {
        return res.status(409).json({ mensaje: 'Ese correo ya está registrado' });
      }

      // Si es empresa, sube el PDF del aviso de operación a Cloudinary.
      let avisoUrl = null, avisoPublicId = null;
      if (tipo_cuenta === 'empresa' && req.file) {
        try {
          const resultado = await new Promise((resolve, reject) => {
            const stream = cloudinary.uploader.upload_stream(
              {
                resource_type: 'raw',
                folder: 'nea-cargo-xpress/avisos-operacion',
                public_id: `aviso_${emailNorm.replace(/[^a-z0-9]/g, '_')}_${Date.now()}`,
                format: 'pdf',
              },
              (error, result) => (error ? reject(error) : resolve(result))
            );
            stream.end(req.file.buffer);
          });
          avisoUrl = resultado.secure_url;
          avisoPublicId = resultado.public_id;
        } catch (errorCloudinary) {
          console.error('Error subiendo aviso de operación a Cloudinary:', errorCloudinary);
          return res.status(500).json({ mensaje: 'No se pudo subir el aviso de operación. Intenta de nuevo.' });
        }
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const tokenVerificacion = crypto.randomBytes(32).toString('hex');

      // Para empresas usamos razon_social como "nombre" y ruc como "apellido"
      // en los campos existentes, y guardamos los datos extra en las columnas nuevas.
      const nombreDB    = tipo_cuenta === 'empresa' ? razon_social.trim() : nombre.trim();
      const apellidoDB  = tipo_cuenta === 'empresa' ? ruc.trim()          : apellido.trim();

      await client.query('BEGIN');

      const insercion = await client.query(
        `INSERT INTO usuarios
           (nombre, apellido, email, telefono, password_hash, token_verificacion,
            tipo_cuenta, razon_social, ruc, nombre_contacto,
            aviso_operacion_url, aviso_operacion_public_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING id, nombre, apellido, email, fecha_registro`,
        [
          nombreDB, apellidoDB, emailNorm, telefono?.trim() || null,
          passwordHash, tokenVerificacion,
          tipo_cuenta,
          tipo_cuenta === 'empresa' ? razon_social.trim() : null,
          tipo_cuenta === 'empresa' ? ruc.trim() : null,
          tipo_cuenta === 'empresa' ? nombre_contacto.trim() : null,
          avisoUrl, avisoPublicId,
        ]
      );

      const nuevoUsuario = insercion.rows[0];
      const numeroCasillero = generarNumeroCasillero(nuevoUsuario.id);

      await client.query('UPDATE usuarios SET numero_casillero = $1 WHERE id = $2', [
        numeroCasillero, nuevoUsuario.id,
      ]);

      // Si vino un código de referido (el numero_casillero de otro cliente),
      // queda registrado aquí mismo. No falla el registro si el código no existe.
      await registrarReferido(client, req.body.codigo_referido, nuevoUsuario.id);

      await client.query('COMMIT');

      // ------------------------------------------------------------------
      // A partir de aquí el usuario YA existe en la base de datos.
      // NINGÚN correo lleva await: si Resend falla, queda en el log pero el
      // cliente recibe su 201 normal. Antes esto tumbaba el registro completo
      // con un 500 aunque el usuario ya estaba creado.
      // ------------------------------------------------------------------
      const nombreParaCorreo = tipo_cuenta === 'empresa' ? razon_social.trim() : nombre.trim();
      const nombreCompleto = tipo_cuenta === 'empresa'
        ? razon_social.trim()
        : `${nombre.trim()} ${apellido.trim()}`;

      enviarCorreoConfirmacion(emailNorm, nombreParaCorreo, tokenVerificacion)
        .catch(err => console.error('Correo confirmación:', err));

      enviarCorreoCasillero(emailNorm, nombreCompleto, numeroCasillero)
        .catch(err => console.error('Correo casillero:', err));

      enviarCorreoNuevoRegistroAdmin({
        ...nuevoUsuario,
        telefono: telefono?.trim() || null,
        numero_casillero: numeroCasillero,
        tipo_cuenta,
        razon_social: tipo_cuenta === 'empresa' ? razon_social.trim() : null,
        ruc: tipo_cuenta === 'empresa' ? ruc.trim() : null,
      }).catch(err => console.error('Aviso admin:', err));

      return res.status(201).json({
        mensaje: 'Cuenta creada correctamente. Revisa tu correo para confirmarla.',
        usuario: { ...nuevoUsuario, numero_casillero: numeroCasillero, tipo_cuenta },
      });
    } catch (error) {
      // El ROLLBACK va protegido: si el error ocurrió después del COMMIT,
      // este rollback ya no aplica y no debe tapar el error real en los logs.
      try { await client.query('ROLLBACK'); } catch (e) { /* ya se había hecho COMMIT */ }
      console.error('Error en /registro:', error);
      return res.status(500).json({ mensaje: 'Error interno al registrar el usuario' });
    } finally {
      client.release();
    }
  }
);

// --- GET /api/auth/verificar/:token ---
router.get('/verificar/:token', async (req, res) => {
  const { token } = req.params;
  try {
    const resultado = await pool.query(
      `UPDATE usuarios
       SET verificado = TRUE, token_verificacion = NULL
       WHERE token_verificacion = $1
       RETURNING id, nombre, email, numero_casillero`,
      [token]
    );

    if (resultado.rows.length === 0) {
      res.status(400).type('html');
      return res.send(`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Enlace inválido — NEA Cargo Xpress</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@600;700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  :root{--navy:#0c1b33;--navy-light:#13284a;--orange:#ff6a1a;--orange-light:#ff8a4d;--text:#eef2f8;--muted:#9fb0c9;}
  *{box-sizing:border-box;}
  html,body{height:100%;margin:0;background:var(--navy);color:var(--text);font-family:'Inter',sans-serif;
    padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px);}
  body{display:flex;align-items:center;justify-content:center;min-height:100%;padding:24px;
    background:radial-gradient(circle at 15% 15%, rgba(255,106,26,0.14), transparent 45%),
               radial-gradient(circle at 85% 85%, rgba(255,106,26,0.10), transparent 45%), var(--navy);}
  .card{width:100%;max-width:420px;background:var(--navy-light);border:1px solid rgba(255,255,255,0.06);
    border-radius:20px;padding:40px 32px 32px;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,0.35);}
  .icon-wrap{width:84px;height:84px;margin:0 auto 22px;border-radius:50%;background:rgba(255,255,255,0.06);
    display:flex;align-items:center;justify-content:center;animation:pop .5s cubic-bezier(.34,1.56,.64,1) both;}
  @keyframes pop{0%{transform:scale(0);opacity:0;}100%{transform:scale(1);opacity:1;}}
  .icon-circle{width:60px;height:60px;border-radius:50%;background:rgba(255,255,255,0.08);
    border:2px solid var(--orange-light);display:flex;align-items:center;justify-content:center;}
  .icon-circle svg{width:28px;height:28px;}
  h1{font-family:'Space Grotesk',sans-serif;font-size:22px;margin:0 0 10px;color:#fff;}
  p.sub{color:var(--muted);font-size:15px;line-height:1.5;margin:0 0 28px;}
  .btn{display:inline-block;width:100%;background:linear-gradient(135deg,var(--orange),var(--orange-light));color:#fff;
    text-decoration:none;font-weight:600;font-size:16px;padding:14px 20px;border-radius:12px;
    box-shadow:0 10px 25px rgba(255,106,26,0.3);margin-bottom:12px;}
  .btn-secondary{display:inline-block;width:100%;background:transparent;color:var(--muted);text-decoration:none;
    font-weight:500;font-size:14px;padding:10px 20px;border-radius:12px;border:1px solid rgba(255,255,255,0.12);}
  .logo{font-family:'Space Grotesk',sans-serif;font-weight:700;letter-spacing:0.5px;color:var(--muted);
    font-size:13px;margin-top:26px;}
</style>
</head>
<body>
  <div class="card">
    <div class="icon-wrap">
      <div class="icon-circle">
        <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M12 9v4M12 16.5h.01M10.3 3.9L2.7 17.1a1.8 1.8 0 0 0 1.56 2.7h15.48a1.8 1.8 0 0 0 1.56-2.7L13.7 3.9a1.8 1.8 0 0 0-3.4 0Z" stroke="#ff8a4d" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </div>
    </div>
    <h1>Este enlace ya no es válido</h1>
    <p class="sub">Puede que tu cuenta ya haya sido verificada antes, o que el enlace haya vencido. Si ya verificaste tu cuenta, puedes iniciar sesión normalmente.</p>
    <a href="/app.html" class="btn">Iniciar sesión</a>
    <a href="https://wa.me/50762937497?text=${encodeURIComponent('Hola, mi enlace de verificación de NEA Cargo Xpress ya no funciona. ¿Me pueden enviar uno nuevo?')}" class="btn-secondary">Escribir por WhatsApp</a>
    <div class="logo">NEA CARGO XPRESS</div>
  </div>
</body>
</html>`);
    }

    const usuario = resultado.rows[0];
    // Ojo: numero_casillero es el CÓDIGO DE CLIENTE, no la dirección de envío.
    // La dirección va en el correo de bienvenida (utils/correoCasillero.js).
    res.type('html');
    return res.send(`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Cuenta verificada — NEA Cargo Xpress</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@600;700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  :root{--navy:#0c1b33;--navy-light:#13284a;--orange:#ff6a1a;--orange-light:#ff8a4d;--text:#eef2f8;--muted:#9fb0c9;}
  *{box-sizing:border-box;}
  html,body{height:100%;margin:0;background:var(--navy);color:var(--text);font-family:'Inter',sans-serif;
    padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px);}
  body{display:flex;align-items:center;justify-content:center;min-height:100%;padding:24px;
    background:radial-gradient(circle at 15% 15%, rgba(255,106,26,0.18), transparent 45%),
               radial-gradient(circle at 85% 85%, rgba(255,106,26,0.12), transparent 45%), var(--navy);}
  .card{width:100%;max-width:420px;background:var(--navy-light);border:1px solid rgba(255,255,255,0.06);
    border-radius:20px;padding:40px 32px 32px;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,0.35);}
  .check-wrap{width:84px;height:84px;margin:0 auto 22px;border-radius:50%;background:rgba(255,106,26,0.12);
    display:flex;align-items:center;justify-content:center;animation:pop .5s cubic-bezier(.34,1.56,.64,1) both;}
  @keyframes pop{0%{transform:scale(0);opacity:0;}100%{transform:scale(1);opacity:1;}}
  .check-circle{width:60px;height:60px;border-radius:50%;background:linear-gradient(135deg,var(--orange),var(--orange-light));
    display:flex;align-items:center;justify-content:center;}
  .check-circle svg{width:30px;height:30px;}
  h1{font-family:'Space Grotesk',sans-serif;font-size:24px;margin:0 0 10px;color:#fff;}
  p.sub{color:var(--muted);font-size:15px;line-height:1.5;margin:0 0 28px;}
  .casillero{display:inline-block;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.1);
    border-radius:10px;padding:8px 16px;font-family:'JetBrains Mono',monospace;font-size:14px;color:var(--orange-light);
    margin-bottom:24px;}
  .btn{display:inline-block;width:100%;background:linear-gradient(135deg,var(--orange),var(--orange-light));color:#fff;
    text-decoration:none;font-weight:600;font-size:16px;padding:14px 20px;border-radius:12px;
    box-shadow:0 10px 25px rgba(255,106,26,0.3);}
  .redirect-note{margin-top:18px;font-size:13px;color:var(--muted);}
  .redirect-note b{color:var(--orange-light);}
  .logo{font-family:'Space Grotesk',sans-serif;font-weight:700;letter-spacing:0.5px;color:var(--muted);
    font-size:13px;margin-top:26px;}
</style>
</head>
<body>
  <div class="card">
    <div class="check-wrap">
      <div class="check-circle">
        <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M5 13l4 4L19 7" stroke="white" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </div>
    </div>
    <h1>¡Tu cuenta está activa! 🎉</h1>
    <p class="sub">Verificamos tu correo correctamente. Tu dirección de envío en Miami te llegó por correo.</p>
    <div class="casillero">Código de cliente: ${usuario.numero_casillero}</div>
    <a href="/app.html" class="btn">Iniciar sesión ahora</a>
    <p class="redirect-note">Te llevaremos al inicio de sesión automáticamente en <b id="contador">5</b> segundos…</p>
    <div class="logo">NEA CARGO XPRESS</div>
  </div>
  <script>
    let n = 5;
    const el = document.getElementById('contador');
    const t = setInterval(() => {
      n--;
      if (el) el.textContent = n;
      if (n <= 0) { clearInterval(t); window.location.href = '/app.html'; }
    }, 1000);
  </script>
</body>
</html>`);
  } catch (error) {
    console.error('Error en /verificar:', error);
    return res.status(500).send('Error interno al verificar la cuenta.');
  }
});

// --- POST /api/auth/login ---
router.post(
  '/login',
  [
    // NO usar .normalizeEmail(): le quita los puntos a los Gmail, y como el registro
    // SÍ guarda el correo tal cual lo escribió el cliente, un cliente con punto en su
    // Gmail no podría iniciar sesión (el correo normalizado ya no coincidiría con el guardado).
    body('email').trim().toLowerCase().isEmail().withMessage('Email inválido'),
    body('password').notEmpty().withMessage('La contraseña es obligatoria'),
  ],
  async (req, res) => {
    const errores = validationResult(req);
    if (!errores.isEmpty()) {
      return res.status(400).json({ errores: errores.array() });
    }

    const { email, password } = req.body;

    try {
      const resultado = await pool.query(
        `SELECT id, nombre, apellido, email, password_hash, verificado,
                numero_casillero, rol, tipo_cuenta
         FROM usuarios WHERE email = $1`,
        [email]
      );

      const usuario = resultado.rows[0];
      const hashParaComparar = usuario ? usuario.password_hash : HASH_SENUELO;
      const coincide = await bcrypt.compare(password, hashParaComparar);

      if (!usuario || !coincide) {
        return res.status(401).json({ mensaje: 'Correo o contraseña incorrectos' });
      }

      if (!usuario.verificado) {
        return res.status(403).json({
          mensaje: 'Debes confirmar tu correo antes de iniciar sesión. Revisa tu bandeja de entrada.',
        });
      }

      const token = jwt.sign(
        { id: usuario.id, email: usuario.email, numero_casillero: usuario.numero_casillero, rol: usuario.rol },
        process.env.JWT_SECRET,
        { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
      );

      return res.json({
        mensaje: 'Inicio de sesión exitoso',
        token,
        usuario: {
          id: usuario.id,
          nombre: usuario.nombre,
          apellido: usuario.apellido,
          email: usuario.email,
          numero_casillero: usuario.numero_casillero,
          rol: usuario.rol,
          tipo_cuenta: usuario.tipo_cuenta,
        },
      });
    } catch (error) {
      console.error('Error en /login:', error);
      return res.status(500).json({ mensaje: 'Error interno al iniciar sesión' });
    }
  }
);

// --- POST /api/auth/olvide-password ---
router.post(
  '/olvide-password',
  [body('email').trim().toLowerCase().isEmail().withMessage('Email inválido')],
  async (req, res) => {
    const errores = validationResult(req);
    if (!errores.isEmpty()) {
      return res.status(400).json({ errores: errores.array() });
    }

    const mensajeGenerico = {
      mensaje: 'Si ese correo tiene una cuenta con nosotros, te enviamos un enlace para restablecer tu contraseña.',
    };

    try {
      const resultado = await pool.query(
        'SELECT id, nombre, email, verificado FROM usuarios WHERE email = $1',
        [req.body.email]
      );

      if (resultado.rows.length === 0 || !resultado.rows[0].verificado) {
        return res.json(mensajeGenerico);
      }

      const usuario = resultado.rows[0];
      const token = crypto.randomBytes(32).toString('hex');
      const expira = new Date(Date.now() + 60 * 60 * 1000);

      await pool.query(
        'UPDATE usuarios SET token_reset_password = $1, token_reset_expira = $2 WHERE id = $3',
        [token, expira, usuario.id]
      );

      await enviarCorreoRecuperacion(usuario.email, usuario.nombre, token);

      return res.json(mensajeGenerico);
    } catch (error) {
      console.error('Error en /olvide-password:', error);
      return res.json(mensajeGenerico);
    }
  }
);

// --- POST /api/auth/restablecer-password ---
router.post(
  '/restablecer-password',
  [
    body('token').trim().notEmpty().withMessage('Falta el token'),
    body('password').isLength({ min: 8 }).withMessage('La contraseña debe tener al menos 8 caracteres'),
  ],
  async (req, res) => {
    const errores = validationResult(req);
    if (!errores.isEmpty()) {
      return res.status(400).json({ errores: errores.array() });
    }

    const { token, password } = req.body;

    try {
      const resultado = await pool.query(
        `SELECT id FROM usuarios
         WHERE token_reset_password = $1 AND token_reset_expira > NOW()`,
        [token]
      );

      if (resultado.rows.length === 0) {
        return res.status(400).json({
          mensaje: 'Este enlace ya expiró o no es válido. Solicita uno nuevo.',
        });
      }

      const passwordHash = await bcrypt.hash(password, 10);

      await pool.query(
        `UPDATE usuarios
         SET password_hash = $1, token_reset_password = NULL, token_reset_expira = NULL,
             token_valido_desde = NOW()
         WHERE id = $2`,
        [passwordHash, resultado.rows[0].id]
      );

      return res.json({ mensaje: 'Tu contraseña se actualizó correctamente. Ya puedes iniciar sesión.' });
    } catch (error) {
      console.error('Error en /restablecer-password:', error);
      return res.status(500).json({ mensaje: 'Error interno al restablecer la contraseña' });
    }
  }
);

module.exports = router;
