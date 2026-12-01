#!/usr/bin/env node
// ============================================================
// Sinkronisasi data phpNuxBill produksi -> aplikasi desktop
// Pakai:  set PNB_PMA_USER=... && set PNB_PMA_PASS=... && node sync-from-web.mjs
//   atau: PNB_PMA_USER=... PNB_PMA_PASS=... node sync-from-web.mjs  (Git Bash)
// Tanpa env var -> akan diminta lewat prompt (tidak pernah disimpan di file ini)
// ============================================================
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const BASE = process.env.PNB_PMA_URL || 'http://187.77.113.180:9980/admin/phpmyadmin';
const DB_NAME = process.env.PNB_DB_NAME || 'pnbrad';
const DB_PATH = path.join(import.meta.dirname, 'database', 'pppoe-desktop.db');

// ---------- kredensial: env var atau prompt ----------
let PMA_USER = process.env.PNB_PMA_USER || '';
let PMA_PASS = process.env.PNB_PMA_PASS || '';
if (!PMA_USER || !PMA_PASS) {
  const rl = readline.createInterface({ input, output });
  if (!PMA_USER) PMA_USER = await rl.question('phpMyAdmin user: ');
  if (!PMA_PASS) PMA_PASS = await rl.question('phpMyAdmin password: ');
  rl.close();
}

// ---------- HTTP client phpMyAdmin (sesi segar per query, tahan flap) ----------
let cookies = {};
const cookieHeader = () => Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
function absorb(res) {
  for (const c of res.headers.getSetCookie?.() || []) {
    const [kv] = c.split(';');
    const i = kv.indexOf('=');
    cookies[kv.slice(0, i)] = kv.slice(i + 1);
  }
}
async function get(p) {
  const res = await fetch(BASE + p, { headers: { Cookie: cookieHeader() } });
  absorb(res);
  return { status: res.status, text: await res.text() };
}
async function post(p, body) {
  const res = await fetch(BASE + p, {
    method: 'POST', redirect: 'manual',
    headers: { Cookie: cookieHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString()
  });
  absorb(res);
  const loc = res.headers.get('location');
  if (res.status >= 300 && res.status < 400 && loc) return await get(loc.startsWith('http') ? loc.replace(BASE, '') : loc);
  return { status: res.status, text: await res.text() };
}
async function login() {
  const lp = await get('/index.php');
  const token = lp.text.match(/name="token" value="([^"]*)"/)?.[1];
  const ss = lp.text.match(/name="set_session" value="([^"]*)"/)?.[1];
  const r = await post('/index.php?route=/', { token, set_session: ss, pma_username: PMA_USER, pma_password: PMA_PASS, server: '1' });
  if (r.text.includes('login_form')) throw new Error('login phpMyAdmin gagal — cek PNB_PMA_USER/PNB_PMA_PASS');
  return token;
}
// pola terbukti: sesi segar + token halaman login, tiap query
async function querySafe(sql) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const token = await login();
    const r = await post('/index.php?route=/sql', { token, server: '1', db: DB_NAME, sql_query: sql });
    if (r.text.includes('table_results')) return r;
    console.log('  percobaan', attempt, 'tanpa hasil, login ulang...');
  }
  throw new Error('gagal setelah 3 percobaan: ' + sql.slice(0, 60));
}
function decode(s) {
  return s.replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&nbsp;/g, ' ').trim();
}
function rowsFrom(r) {
  let html = r.text;
  const cut = html.indexOf('table_results');
  if (cut > 0) { const end = html.indexOf('</table>', cut); html = html.slice(cut, end > 0 ? end : undefined); }
  const all = [];
  for (const m of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map(c => decode(c[1]));
    if (cells.length >= 2) all.push(cells);
  }
  const headers = all[0].map(h => h.split('\n')[0].trim()).filter(Boolean);
  return all.slice(1)
    .filter(x => x.length >= headers.length && x.some(c => c !== ''))
    .map(x => Object.fromEntries(headers.map((h, i) => [h, x.slice(-headers.length)[i]])));
}
const PAGE = 25;
async function fetchTable(table, cols) {
  const out = [];
  for (let off = 0; ; off += PAGE) {
    const rows = rowsFrom(await querySafe(`SELECT ${cols.join(',')} FROM ${table} ORDER BY 1 LIMIT ${PAGE} OFFSET ${off}`));
    out.push(...rows);
    if (rows.length < PAGE) break;
    if (off > 20000) break;
  }
  return out;
}

// ---------- kolom yang diambil ----------
const COLS = {
  tbl_customers: ['id', 'username', 'fullname', 'pppoe_username', 'pppoe_password', 'pppoe_ip', 'address', 'phonenumber', 'email', 'balance', 'service_type', 'status', 'created_at'],
  tbl_transactions: ['invoice', 'username', 'user_id', 'plan_name', 'price', 'recharged_on', 'expiration', 'method', 'routers', 'type'],
  tbl_user_recharges: ['customer_id', 'username', 'plan_id', 'namebp', 'recharged_on', 'expiration', 'status', 'method', 'routers', 'type'],
  tbl_plans: ['id', 'name_plan', 'id_bw', 'price', 'price_old', 'type', 'validity', 'validity_unit', 'routers', 'enabled', 'pool', 'plan_expired', 'expired_date', 'prepaid', 'plan_type', 'device'],
  tbl_bandwidth: ['id', 'name_bw', 'rate_down', 'rate_down_unit', 'rate_up', 'rate_up_unit'],
  tbl_pool: ['id', 'pool_name', 'range_ip', 'routers'],
  tbl_appconfig: ['setting', 'value']
};

console.log('menarik data dari', BASE, 'db', DB_NAME, '...');
const src = {};
for (const [table, cols] of Object.entries(COLS)) {
  src[table] = await fetchTable(table, cols);
  console.log(' ', table + ':', src[table].length, 'baris');
}

// ---------- tulis ke SQLite aplikasi ----------
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA foreign_keys = OFF'); // harus sebelum BEGIN (no-op di dalam transaksi)
db.exec('BEGIN');
try {
  // router TIDAK disentuh — koneksi & kredensial diatur lewat menu Network -> Router
  // debts & payments TIDAK dihapus — itu catatan administratif lokal, bukan data web
  // FK dimatikan sementara: id pelanggan dipertahankan sehingga referensi tetap valid
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('DELETE FROM customers; DELETE FROM transactions; DELETE FROM plans; DELETE FROM bandwidths; DELETE FROM pools; DELETE FROM appconfig;');
  db.exec("DELETE FROM sqlite_sequence WHERE name IN ('customers','transactions','plans','bandwidths','pools')");

  const po = db.prepare('INSERT INTO pools (id, pool_name, range_ip, routers) VALUES (?,?,?,?)');
  for (const p of src.tbl_pool) po.run(Number(p.id), p.pool_name, p.range_ip || '', p.routers || '');
  const poolId = (name) => {
    if (!name || name === 'NULL') return 0;
    const row = db.prepare('SELECT id FROM pools WHERE pool_name = ?').get(name);
    return row ? row.id : 0;
  };

  const bw = db.prepare('INSERT INTO bandwidths (id, name_bw, rate_down, rate_down_unit, rate_up, rate_up_unit) VALUES (?,?,?,?,?,?)');
  for (const b of src.tbl_bandwidth) bw.run(Number(b.id), b.name_bw, Number(b.rate_down), b.rate_down_unit, Number(b.rate_up), b.rate_up_unit);

  // konvensi mengikuti plans:save aplikasi: id_pool 0=tanpa pool, prepaid string yes/no,
  // plan_expired 0=tidak ada, expired_date = angka hari tagihan, price_old ''=kosong
  const pl = db.prepare(`INSERT INTO plans (id, name_plan, type, id_bw, price, price_old, validity, validity_unit, routers, enabled,
      id_pool, plan_expired, expired_date, prepaid, plan_type, device, block_pool)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const p of src.tbl_plans) pl.run(
    Number(p.id), p.name_plan, p.type || 'PPPOE', Number(p.id_bw) || 0,
    Number(p.price) || 0, p.price_old && p.price_old !== 'NULL' && p.price_old !== '0' ? Number(p.price_old) : '',
    Number(p.validity) || 1, p.validity_unit || 'Period', p.routers || '',
    p.enabled === '1' || p.enabled === 1 ? 1 : 0,
    poolId(p.pool),
    String(Number(p.plan_expired) || 0),
    String(Number(p.expired_date) || 20),
    p.prepaid === 'no' ? 'no' : 'yes',
    p.plan_type || 'Personal',
    p.device || 'MikrotikPppoe',
    '0'
  );

  const cu = db.prepare('INSERT INTO customers (id, fullname, username, pppoe_username, pppoe_password, pppoe_ip, address, phonenumber, email, balance, service_type, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const c of src.tbl_customers) cu.run(Number(c.id), c.fullname, c.username, c.pppoe_username || '', c.pppoe_password || '', c.pppoe_ip || '', c.address || '', c.phonenumber || '', c.email === '1' ? '' : (c.email || ''), Number(c.balance) || 0, c.service_type === 'PPPoE' ? 'PPPoE' : (c.service_type || 'PPPoE'), c.status || 'Active', c.created_at);

  const tr = db.prepare('INSERT INTO transactions (invoice, username, customer_id, plan_id, plan_name, price, recharged_on, expiration, method, type, status, admin_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const t of src.tbl_transactions) tr.run(t.invoice, t.username, Number(t.user_id) || 0, 0, t.plan_name, Number(t.price) || 0, t.recharged_on, t.expiration, t.method, t.type || 'PPPOE', 'paid', 1);

  // koreksi perpanjangan manual: tbl_user_recharges bisa lebih baru dari transaksi terakhir
  // (contoh: embek diperpanjang admin s/d 2036-02-20 tanpa baris transaksi)
  const fixExp = db.prepare('UPDATE transactions SET expiration = ? WHERE username = ? AND plan_name = ?');
  let fixed = 0;
  for (const r of src.tbl_user_recharges) {
    if (r.status !== 'on') continue;
    const trs = src.tbl_transactions.filter(t => t.username === r.username && t.plan_name === r.namebp);
    if (!trs.length) continue;
    const latest = trs.sort((a, b) => b.recharged_on.localeCompare(a.recharged_on))[0];
    if (r.expiration > latest.expiration) {
      fixExp.run(r.expiration, r.username, r.namebp);
      fixed++;
      console.log('  koreksi masa aktif:', r.username, '→ s/d', r.expiration);
    }
  }
  if (!fixed) console.log('  tidak ada koreksi masa aktif');

  const cfgMap = { CompanyName: 'company_name', address: 'company_address', phone: 'company_phone', note: 'invoice_note' };
  const cf = db.prepare('INSERT INTO appconfig (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const row of src.tbl_appconfig) {
    const k = cfgMap[row.setting];
    if (k) cf.run(k, row.value || '');
  }

  db.exec('PRAGMA foreign_keys = ON');
  db.exec('COMMIT');
  const cnt = (t) => db.prepare('SELECT COUNT(*) c FROM ' + t).get().c;
  console.log('sinkronisasi selesai:');
  for (const t of ['customers', 'transactions', 'plans', 'bandwidths', 'pools', 'routers', 'debts']) console.log(' ', t + ':', cnt(t));
} catch (e) {
  db.exec('ROLLBACK');
  throw e;
} finally {
  db.close();
}
