'use strict';

/**
 * KLIEN ROUTEROS API TCP (plain API, port tunnel 6182 → 8728)
 * Logika disalin dari klien app desktop yang sudah teruji di tunnel:
 * - login plain (/login =name= =password=) untuk RouterOS v7
 * - penguraian panjang-prefiks 1..5 byte, kata dipisah 0x00
 * - penjaga half-open: timeout per perintah (tunnel bisa diam tanpa FIN/RST)
 * - retry dengan jeda untuk salah-forwarding tunnel
 *   (login ditolak "invalid user name or password" padahal kredensial benar)
 * Password tidak pernah masuk pesan error/log.
 */

const net = require('node:net');

// ---- encoding RouterOS API ---------------------------------------------

function encodeWord(word) {
  if (word === '') return Buffer.from([0]);
  const len = Buffer.byteLength(word, 'latin1');
  const data = Buffer.from(word, 'latin1');
  if (len < 0x80) return Buffer.concat([Buffer.from([len]), data]);
  if (len < 0x4000) return Buffer.concat([Buffer.from([0x80 | (len >> 8), len & 0xff]), data]);
  if (len < 0x200000) return Buffer.concat([Buffer.from([0xC0 | (len >> 16), (len >> 8) & 0xff, len & 0xff]), data]);
  if (len < 0x10000000) {
    return Buffer.concat([Buffer.from([0xE0 | (len >>> 24), (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]), data]);
  }
  throw new Error('word terlalu panjang');
}

function encodeSentence(words) {
  return Buffer.concat(words.map(encodeWord).concat([Buffer.from([0])]));
}

// ---- klien ---------------------------------------------------------------

class RosClient {
  constructor(options) {
    this.host = options.host;
    this.port = options.port;
    this.timeoutMs = options.timeoutMs;
    this.buf = Buffer.alloc(0);
    this.words = [];
    this.queue = [];     // sentence yang sudah datang sebelum next() dipanggil
    this.waiter = null;
    this.waitTimer = null;
    this.sock = null;
    this.connected = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const s = net.createConnection({ host: this.host, port: this.port });
      this.sock = s;

      const fail = (msg) => {
        if (settled) return;
        settled = true;
        try { s.destroy(); } catch (_) { /* noop */ }
        reject(new Error(msg));
      };

      const guard = setTimeout(() => fail('Koneksi TCP timeout (' + this.timeoutMs + ' ms)'), this.timeoutMs);

      s.on('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        resolve();
      });

      s.on('error', (e) => {
        clearTimeout(guard);
        this._failWaiter('Koneksi terputus: ' + e.message);
        fail('Koneksi TCP gagal: ' + e.message);
      });

      s.on('data', (chunk) => {
        this.buf = Buffer.concat([this.buf, chunk]);
        try {
          this._parse();
        } catch (e) {
          this._failWaiter('Paket tidak valid: ' + e.message);
        }
      });

      s.on('close', () => {
        clearTimeout(guard);
        this._failWaiter('Koneksi ditutup oleh peer');
        fail('Koneksi TCP ditutup sebelum login selesai');
      });
    });
  }

  send(words) {
    if (!this.sock || this.sock.destroyed) {
      throw new Error('Socket sudah tertutup');
    }
    this.sock.write(encodeSentence(words));
  }

  // Ambil sentence berikutnya (dari queue atau tunggu), dengan timeout.
  next(timeoutMs) {
    if (this.queue.length) {
      return Promise.resolve(this.queue.shift());
    }
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.waitTimer = setTimeout(() => {
        this.waiter = null;
        reject(new Error('Timeout menunggu balasan RouterOS'));
      }, timeoutMs);
    });
  }

  destroy() {
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.waiter = null;
    this.queue = [];
    if (this.sock) {
      try { this.sock.destroy(); } catch (_) { /* noop */ }
    }
  }

  _failWaiter(msg) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(this.waitTimer);
      w.reject(new Error(msg));
    }
  }

  _parse() {
    for (;;) {
      if (!this.buf.length) return;
      const f = this.buf[0];
      let len, off;
      if (f < 0x80) { len = f; off = 1; }
      else if ((f & 0xC0) === 0x80) { len = ((f & 0x3F) << 8) | this.buf[1]; off = 2; }
      else if ((f & 0xE0) === 0xC0) { len = ((f & 0x1F) << 16) | (this.buf[1] << 8) | this.buf[2]; off = 3; }
      else if ((f & 0xF0) === 0xE0) { len = ((f & 0x0F) << 24) | (this.buf[1] << 16) | (this.buf[2] << 8) | this.buf[3]; off = 4; }
      else { len = this.buf.readUInt32BE(1); off = 5; }
      if (this.buf.length < off + len) return;
      const word = len === 0 ? '' : this.buf.slice(off, off + len).toString('utf8');
      this.buf = this.buf.slice(off + len);
      if (word === '') {
        const sentence = this.words;
        this.words = [];
        this._push(sentence);
      } else {
        this.words.push(word);
      }
    }
  }

  _push(sentence) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(this.waitTimer);
      w.resolve(sentence);
    } else {
      this.queue.push(sentence);
    }
  }
}

// ============================================================
// ALUR TES: login → /system/resource/print → /system/identity/print
// ============================================================

function rowOf(words) {
  const o = {};
  for (const w of words.slice(1)) {
    if (w.startsWith('=')) {
      const i = w.indexOf('=', 1);
      if (i > 0) o[w.slice(1, i)] = w.slice(i + 1);
    }
  }
  return o;
}

function trapMessage(words) {
  for (const w of words.slice(1)) {
    if (w.startsWith('=message=')) return w.slice('=message='.length);
  }
  return 'ditolak router (tanpa pesan)';
}

async function collectRe(client, timeoutMs) {
  const rows = [];
  for (;;) {
    const s = await client.next(timeoutMs);
    if (s[0] === '!re') {
      rows.push(rowOf(s));
    } else if (s[0] === '!trap' || s[0] === '!fatal') {
      throw new Error(trapMessage(s));
    } else if (s[0] === '!done') {
      return rows;
    } else {
      throw new Error('Balasan tidak dikenal: ' + s[0]);
    }
  }
}

// ============================================================
// SATU PERCOBAAN: login + sejumlah perintah print berurutan
// commands: array of sentence-array, mis. [['/interface/print']]
// Semua dijalankan pada SATU koneksi (tunnel rate-limit per port).
// ============================================================

const CMD_RESOURCE_SUMMARY = ['/system/resource/print', '=.proplist=cpu-load,version,board-name,uptime'];
const CMD_IDENTITY = ['/system/identity/print'];

async function rosRunOnce(options) {
  const client = new RosClient({
    host: options.host,
    port: options.port,
    timeoutMs: options.timeoutMs
  });

  await client.connect();

  try {
    // login plain (RouterOS v7)
    client.send(['/login', '=name=' + options.user, '=password=' + options.pass]);
    for (;;) {
      const s = await client.next(options.timeoutMs);
      if (s[0] === '!done') break;
      if (s[0] === '!trap' || s[0] === '!fatal') {
        // gagal cepat — real ROS selalu mengikuti trap dengan !done;
        // menunggu hanya buang waktu budget saat kredensial memang salah
        throw new Error(trapMessage(s));
      }
    }

    const results = [];
    for (const cmd of options.commands) {
      client.send(cmd);
      results.push(await collectRe(client, options.timeoutMs));
    }
    return results;
  } finally {
    client.destroy();
  }
}

// ============================================================
// PEMBUNGKUS RETRY — tahan salah-forwarding tunnel (budget-based)
// ============================================================

const TRANSIENT_RE = /invalid user name or password|timeout|Timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|ditutup|not logged in/i;

function isTransient(error) {
  return TRANSIENT_RE.test(error && error.message ? error.message : '');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function rosRun(cred, commands, options) {
  const budgetMs = options.budgetMs || 45000;
  const spacingMs = options.spacingMs || 8000;
  const timeoutMs = options.timeoutMs || 12000;

  const deadline = Date.now() + budgetMs;
  let lastError = null;
  let attempt = 0;

  while (Date.now() < deadline) {
    attempt++;
    try {
      return await rosRunOnce({
        host: cred.host,
        port: cred.port,
        user: cred.user,
        pass: cred.password,
        timeoutMs,
        commands
      });
    } catch (error) {
      lastError = error;
      if (!isTransient(error)) throw error; // trap perintah (bukan login) → jangan retry
      if (Date.now() + spacingMs >= deadline) break;
      await sleep(spacingMs);
    }
  }

  throw new Error(
    'gagal setelah ' + attempt + ' percobaan dalam ' + Math.round(budgetMs / 1000) +
    ' dtk. Penyebab terakhir: ' + (lastError ? lastError.message : 'tidak diketahui') +
    ' (tunnel.id sering salah-forwarding sementara — coba lagi)'
  );
}

// Tes koneksi = login + ringkasan resource + identity (bentuk lama dipertahankan)
async function rosTestConnection(cred, options) {
  const results = await rosRun(cred, [CMD_RESOURCE_SUMMARY, CMD_IDENTITY], options);
  const resRows = results[0];
  const idRows = results[1];
  if (!resRows.length) throw new Error('Balasan resource kosong');
  return {
    version: resRows[0].version || '',
    board: resRows[0]['board-name'] || '',
    uptime: resRows[0].uptime || '',
    cpuLoad: resRows[0]['cpu-load'] || '',
    identity: idRows.length ? idRows[0].name : ''
  };
}

module.exports = { rosTestConnection, rosRun, rosRunOnce, RosClient };

// ============================================================
// JIKA DIJALANKAN LANGSUNG: node ros-client.js <host> <port> <user> <pass>
// Hanya untuk diagnosa manual; tidak membaca/menulis file apa pun.
// ============================================================

if (require.main === module) {
  const [, , host, port, user, pass] = process.argv;
  if (!host || !port || !user || !pass) {
    console.log('Pemakaian: node ros-client.js <host> <port> <user> <pass>');
    process.exit(1);
  }
  rosTestConnection(
    { host, port: Number(port), user, password: pass },
    { budgetMs: 45000, spacingMs: 8000, timeoutMs: 12000 }
  ).then((info) => {
    console.log('KONEKSI OK:', JSON.stringify(info));
  }).catch((e) => {
    console.error('GAGAL:', e.message);
    process.exit(1);
  });
}
