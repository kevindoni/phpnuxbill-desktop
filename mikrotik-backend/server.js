'use strict';

/**
 * MIKROTIK CREDENTIAL BACKEND
 * - Express + SQLite lokal (node:sqlite bawaan Node), terikat 127.0.0.1
 * - Auth Bearer token dari env var APP_API_TOKEN (perbandingan timing-safe)
 * - Password dienkripsi AES-256-GCM, master key dari env var APP_MASTER_KEY
 * - Password tidak pernah dikembalikan dalam respons API
 * - Test Connection: klien RouterOS API TCP dengan retry utk salah-forwarding tunnel
 */

const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const net = require('node:net');
const path = require('node:path');

const { rosTestConnection, rosRun } = require('./ros-client');

// ==================================================
// CONFIGURATION
// ==================================================

const CONFIG = {
  HOST: '127.0.0.1',
  PORT: 3021,
  DATABASE: path.join(__dirname, 'mikrotik.db'),

  // Budget retry test koneksi: tunnel.id bisa salah-forwarding sementara
  // (login ditolak padahal kredensial benar) — retry dalam budget ini.
  TEST_BUDGET_MS: 45000,
  TEST_SPACING_MS: 8000,
  TEST_TIMEOUT_MS: 12000
};

const MASTER_KEY_RAW = process.env.APP_MASTER_KEY;
const API_TOKEN = process.env.APP_API_TOKEN;

if (!MASTER_KEY_RAW || !API_TOKEN) {
  throw new Error('APP_MASTER_KEY dan APP_API_TOKEN wajib dikonfigurasi (lihat start-backend.ps1).');
}

const MASTER_KEY = Buffer.from(MASTER_KEY_RAW, 'base64');
if (MASTER_KEY.length !== 32) {
  throw new Error('APP_MASTER_KEY harus 32 byte dalam Base64.');
}
if (API_TOKEN.length < 32) {
  throw new Error('APP_API_TOKEN minimal 32 karakter.');
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

// ==================================================
// DATABASE
// ==================================================

const db = new DatabaseSync(CONFIG.DATABASE);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS routers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    ip TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 8728,
    password_encrypted TEXT NOT NULL,
    encryption_iv TEXT NOT NULL,
    encryption_tag TEXT NOT NULL,
    username TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

// ==================================================
// ENCRYPTION: AES-256-GCM
// ==================================================

function encryptPassword(password) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', MASTER_KEY, iv);
  const encrypted = Buffer.concat([
    cipher.update(password, 'utf8'),
    cipher.final()
  ]);
  return {
    encrypted: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64')
  };
}

function decryptPassword(record) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    MASTER_KEY,
    Buffer.from(record.encryption_iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(record.encryption_tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(record.password_encrypted, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

// ==================================================
// AUTHENTICATION — Bearer token, perbandingan timing-safe
// ==================================================

function authenticate(req, res, next) {
  const authorization = req.headers.authorization || '';
  const parts = authorization.split(' ');
  const scheme = parts[0];
  const token = parts.slice(1).join(' ');

  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }

  const supplied = Buffer.from(token, 'utf8');
  const expected = Buffer.from(API_TOKEN, 'utf8');

  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return res.status(401).json({ success: false, message: 'Invalid API token' });
  }

  next();
}

app.use('/api', authenticate);

// ==================================================
// VALIDATION + SANITASI TARGET KONEKSI (anti-SSRF)
// Alamat router memang boleh privat/tunnel (itu inti produknya), tapi
// input HARUS hostname/IP polos — tanpa scheme URL, userinfo @, path,
// atau karakter liar — sehingga tidak bisa dialihkan ke URL arbitrer.
// ==================================================

function sanitizeConnectHost(raw) {
  if (typeof raw !== 'string') return null;
  const host = raw.trim();
  if (!host || host.length > 253) return null;
  if (/[:/@\\?#%\s]/.test(host)) return null; // scheme/userinfo/path/query/spasi
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host)) return null;
  if (host.includes('..')) return null;
  if (!net.isIP(host) && !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host)) return null;
  return host;
}

function validateRouter(data, isUpdate = false) {
  const errors = [];

  if (!isUpdate || data.name !== undefined) {
    if (typeof data.name !== 'string' || !data.name.trim()) {
      errors.push('Nama router wajib diisi.');
    }
  }

  if (!isUpdate || data.ip !== undefined) {
    if (sanitizeConnectHost(data.ip) === null) {
      errors.push('IP Address atau hostname tidak valid.');
    }
  }

  if (data.port !== undefined || !isUpdate) {
    const port = Number(data.port ?? 8728);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push('Port harus antara 1 dan 65535.');
    }
  }

  if (!isUpdate || data.username !== undefined) {
    if (typeof data.username !== 'string' || !data.username.trim()) {
      errors.push('Username wajib diisi.');
    }
  }

  if (!isUpdate || data.password !== undefined) {
    if (typeof data.password !== 'string' || data.password.length < 1 || data.password.length > 1024) {
      errors.push('Password tidak valid.');
    }
  }

  return errors;
}

// ==================================================
// RESPONSE FORMAT — password tidak pernah ditampilkan
// ==================================================

function publicRouter(router) {
  return {
    id: router.id,
    name: router.name,
    ip: router.ip,
    port: router.port,
    username: router.username,
    hasPassword: true,
    created_at: router.created_at,
    updated_at: router.updated_at
  };
}

// ==================================================
// INTERNAL CREDENTIAL ACCESS
// Password didekripsi HANYA di memori untuk koneksi MikroTik.
// Tidak ada endpoint yang mengekspos password.
// ==================================================

function getRouterCredentials(id) {
  const router = db.prepare('SELECT * FROM routers WHERE id = ?').get(id);
  if (!router) {
    throw new Error('Router tidak ditemukan.');
  }
  return {
    id: router.id,
    name: router.name,
    host: router.ip,
    port: router.port,
    user: router.username,
    password: decryptPassword(router)
  };
}

// Gerbang anti-SSRF di TITIK KONEKSI: nilai dari DB divalidasi ulang
// sebelum dipakai untuk koneksi (jaga-jaga bila DB diubah di luar API).
// Alamat privat/tunnel memang diizinkan (inti produk), tapi harus
// hostname/IP polos — tanpa scheme URL, userinfo @, path, atau karakter liar.
function connectTarget(cred) {
  const host = sanitizeConnectHost(cred.host);
  if (!host) {
    throw new Error('Alamat router tersimpan tidak valid (harus hostname/IP polos).');
  }
  const port = Number(cred.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Port router tersimpan tidak valid.');
  }
  return { host, port };
}

// ==================================================
// ROUTER: CREATE
// ==================================================

app.post('/api/routers', (req, res) => {
  try {
    const errors = validateRouter(req.body || {});
    if (errors.length) {
      return res.status(400).json({ success: false, errors });
    }

    const { name, ip, port = 8728, username, password } = req.body;
    const encrypted = encryptPassword(password);

    const result = db.prepare(`
      INSERT INTO routers (name, ip, port, username, password_encrypted, encryption_iv, encryption_tag)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(name.trim(), ip.trim(), Number(port), username.trim(),
      encrypted.encrypted, encrypted.iv, encrypted.tag);

    const router = db.prepare('SELECT * FROM routers WHERE id = ?')
      .get(Number(result.lastInsertRowid));

    res.status(201).json({
      success: true,
      message: 'Router berhasil disimpan.',
      data: publicRouter(router)
    });
  } catch (error) {
    console.error('CREATE ERROR:', error.message);
    res.status(500).json({ success: false, message: 'Gagal menyimpan router.' });
  }
});

// ==================================================
// ROUTER: LIST
// ==================================================

app.get('/api/routers', (req, res) => {
  const routers = db.prepare('SELECT * FROM routers ORDER BY id DESC').all();
  res.json({ success: true, total: routers.length, data: routers.map(publicRouter) });
});

// ==================================================
// ROUTER: DETAIL
// ==================================================

function parseId(raw) {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

app.get('/api/routers/:id', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ success: false, message: 'Router tidak ditemukan.' });

  const router = db.prepare('SELECT * FROM routers WHERE id = ?').get(id);
  if (!router) {
    return res.status(404).json({ success: false, message: 'Router tidak ditemukan.' });
  }
  res.json({ success: true, data: publicRouter(router) });
});

// ==================================================
// ROUTER: UPDATE
// ==================================================

app.put('/api/routers/:id', (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).json({ success: false, message: 'Router tidak ditemukan.' });

    const existing = db.prepare('SELECT * FROM routers WHERE id = ?').get(id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Router tidak ditemukan.' });
    }

    // Password kosong = tidak diubah (frontend form edit menyisakan kosong)
    if (req.body && req.body.password === '') delete req.body.password;

    const errors = validateRouter(req.body || {}, true);
    if (errors.length) {
      return res.status(400).json({ success: false, errors });
    }

    const name = req.body.name ?? existing.name;
    const ip = req.body.ip ?? existing.ip;
    const port = Number(req.body.port ?? existing.port);
    const username = req.body.username ?? existing.username;

    let encrypted = {
      encrypted: existing.password_encrypted,
      iv: existing.encryption_iv,
      tag: existing.encryption_tag
    };

    if (req.body.password !== undefined) {
      encrypted = encryptPassword(req.body.password);
    }

    db.prepare(`
      UPDATE routers SET
        name = ?, ip = ?, port = ?, username = ?,
        password_encrypted = ?, encryption_iv = ?, encryption_tag = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(name.trim(), ip.trim(), port, username.trim(),
      encrypted.encrypted, encrypted.iv, encrypted.tag, id);

    const updated = db.prepare('SELECT * FROM routers WHERE id = ?').get(id);
    res.json({ success: true, message: 'Router berhasil diperbarui.', data: publicRouter(updated) });
  } catch (error) {
    console.error('UPDATE ERROR:', error.message);
    res.status(500).json({ success: false, message: 'Gagal memperbarui router.' });
  }
});

// ==================================================
// ROUTER: DELETE
// ==================================================

app.delete('/api/routers/:id', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ success: false, message: 'Router tidak ditemukan.' });

  const result = db.prepare('DELETE FROM routers WHERE id = ?').run(id);
  if (!result.changes) {
    return res.status(404).json({ success: false, message: 'Router tidak ditemukan.' });
  }
  res.json({ success: true, message: 'Router berhasil dihapus.' });
});

// ==================================================
// ROUTER: TEST CONNECTION
// Login RouterOS API + /system/resource/print + /system/identity/print.
// Retry dalam budget utk salah-forwarding tunnel. Password tidak pernah
// masuk respons atau log.
// ==================================================

app.post('/api/routers/:id/test', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ success: false, message: 'Router tidak ditemukan.' });

  let cred, target;
  try {
    cred = getRouterCredentials(id);
    target = connectTarget(cred);
  } catch (error) {
    const status = error.message === 'Router tidak ditemukan.' ? 404 : 400;
    return res.status(status).json({ success: false, message: error.message });
  }

  const t0 = Date.now();
  rosTestConnection(
    { host: target.host, port: target.port, user: cred.user, password: cred.password },
    {
      budgetMs: CONFIG.TEST_BUDGET_MS,
      spacingMs: CONFIG.TEST_SPACING_MS,
      timeoutMs: CONFIG.TEST_TIMEOUT_MS
    }
  ).then((info) => {
    res.json({
      success: true,
      message: 'Koneksi MikroTik OK.',
      data: {
        id: cred.id,
        name: cred.name,
        host: cred.host,
        port: cred.port,
        identity: info.identity,
        version: info.version,
        board: info.board,
        uptime: info.uptime,
        cpu_load: info.cpuLoad,
        latency_ms: Date.now() - t0
      }
    });
  }).catch((error) => {
    console.error('TEST ERROR:', error.message);
    res.status(502).json({
      success: false,
      message: 'Koneksi ke MikroTik gagal: ' + error.message
    });
  });
});

// ==================================================
// ALLOWLIST TARGET KONEKSI (anjuran audit keamanan)
// Host privat/tunnel memang kebutuhan produk (router ada di LAN/tunnel),
// jadi keputusan keamanan dibuat EKSPLISIT:
//   MIKROTIK_ALLOWED_HOSTS kosong  → semua host tervalidasi diizinkan
//   MIKROTIK_ALLOWED_HOSTS diisi   → hanya host dalam daftar (koma)
// ==================================================

const ALLOWED_HOSTS = String(process.env.MIKROTIK_ALLOWED_HOSTS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

function hostAllowed(host) {
  if (!ALLOWED_HOSTS.length) return true;
  return ALLOWED_HOSTS.includes(host.toLowerCase());
}

// Konteks live endpoint: BACA DB langsung (tanpa accessor kredensial),
// validasi host/port + allowlist, dekripsi password untuk koneksi.
// Alur ke socket HANYA melewati hasil fungsi validasi ini.
function loadLiveContext(id) {
  const router = db.prepare('SELECT * FROM routers WHERE id = ?').get(id);
  if (!router) {
    throw new Error('Router tidak ditemukan.');
  }

  const host = sanitizeConnectHost(router.ip);
  if (!host) {
    throw new Error('Alamat router tersimpan tidak valid (harus hostname/IP polos).');
  }

  const port = Number(router.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Port router tersimpan tidak valid.');
  }

  if (!hostAllowed(host)) {
    throw new Error('Host "' + host + '" tidak ada dalam allowlist MIKROTIK_ALLOWED_HOSTS.');
  }

  return {
    id: router.id,
    name: router.name,
    host,
    port,
    username: router.username,
    password: decryptPassword(router)
  };
}

// GET /api/routers/:id/resource — informasi resource penuh MikroTik
app.get('/api/routers/:id/resource', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ success: false, message: 'Router tidak ditemukan.' });

  let ctx;
  try {
    ctx = loadLiveContext(id);
  } catch (error) {
    const status = error.message === 'Router tidak ditemukan.' ? 404 : 400;
    return res.status(status).json({ success: false, message: error.message });
  }

  rosRun(
    { host: ctx.host, port: ctx.port, user: ctx.username, password: ctx.password },
    [['/system/resource/print']],
    {
      budgetMs: CONFIG.TEST_BUDGET_MS,
      endpoint: 'resource' // label diagnostik saja
    }
  ).then((results) => {
    const rows = results[0];
    if (!rows.length) {
      return res.status(502).json({ success: false, message: 'Balasan resource kosong.' });
    }
    res.json({ success: true, data: rows[0] });
  }).catch((error) => {
    console.error('RESOURCE ERROR:', error.message);
    res.status(502).json({ success: false, message: 'Gagal mengambil resource router: ' + error.message });
  });
});

// GET /api/routers/:id/interfaces — daftar seluruh interface MikroTik
app.get('/api/routers/:id/interfaces', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ success: false, message: 'Router tidak ditemukan.' });

  let ctx;
  try {
    ctx = loadLiveContext(id);
  } catch (error) {
    const status = error.message === 'Router tidak ditemukan.' ? 404 : 400;
    return res.status(status).json({ success: false, message: error.message });
  }

  rosRun(
    { host: ctx.host, port: ctx.port, user: ctx.username, password: ctx.password },
    [['/interface/print']],
    { budgetMs: CONFIG.TEST_BUDGET_MS }
  ).then((results) => {
    const rows = results[0];
    res.json({ success: true, total: rows.length, data: rows });
  }).catch((error) => {
    console.error('INTERFACES ERROR:', error.message);
    res.status(502).json({ success: false, message: 'Gagal mengambil interface router: ' + error.message });
  });
});

app.get('/health', (req, res) => {
  res.json({ success: true, service: 'MikroTik Node.js Backend', status: 'running' });
});

// ==================================================
// 404 + ERROR HANDLER
// ==================================================

app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Endpoint tidak ditemukan.' });
});

app.use((error, req, res, next) => {
  if (error && (error.type === 'entity.parse.failed' || error.status === 400)) {
    return res.status(400).json({ success: false, message: 'Body JSON tidak valid.' });
  }
  console.error('SERVER ERROR:', error.message);
  res.status(500).json({ success: false, message: 'Internal server error.' });
});

// ==================================================
// START SERVER
// ==================================================

const server = app.listen(CONFIG.PORT, CONFIG.HOST, () => {
  console.log('MikroTik Backend jalan di http://' + CONFIG.HOST + ':' + CONFIG.PORT);
  console.log('Database: ' + CONFIG.DATABASE + ' | Enkripsi: AES-256-GCM | Auth: Bearer');
});

function shutdown() {
  console.log('Shutting down...');
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Export untuk integrasi internal (dipakai service lain di repo ini)
module.exports = { app, db, getRouterCredentials };
