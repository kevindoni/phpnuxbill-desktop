const { app, BrowserWindow, Menu, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const { importDump } = require('./sql-import.js');

let db = null;
let mainWindow = null;

function getDbPath() {
    const localDir = path.join(__dirname, '..', 'database');
    fs.mkdirSync(localDir, { recursive: true });
    const localDb = path.join(localDir, 'pppoe-desktop.db');
    if (!fs.existsSync(localDb)) {
        const oldDb = path.join(app.getPath('userData'), 'pppoe-desktop.db');
        if (fs.existsSync(oldDb)) {
            try { fs.copyFileSync(oldDb, localDb); } catch (_) {}
        }
    }
    return localDb;
}

function openDatabase() {
    if (db) return db;
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(getDbPath());
    db.exec('PRAGMA journal_mode = WAL;');
    initSchema();
    migrateRouterPasswords();
    return db;
}

/* ===== Enkripsi kredensial router at-rest (AES-256-GCM) =====
   Kunci 32-byte di database/app-secret.key — dibuat otomatis saat
   pertama kali dipakai. Hilangnya file kunci = password tak terdekripsi. */
let _appKey = null;
function appSecretKey() {
    if (_appKey) return _appKey;
    const keyPath = path.join(path.dirname(getDbPath()), 'app-secret.key');
    if (!fs.existsSync(keyPath)) {
        fs.writeFileSync(keyPath, crypto.randomBytes(32).toString('base64'), 'utf8');
    }
    _appKey = Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'base64');
    if (_appKey.length !== 32) throw new Error('app-secret.key rusak (harus 32 byte base64)');
    return _appKey;
}

function encryptRouterPassword(plain) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', appSecretKey(), iv);
    const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
    return { enc: enc.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

function decryptRouterPassword(row) {
    if (!row) return '';
    if (row.password_encrypted) {
        const decipher = crypto.createDecipheriv('aes-256-gcm', appSecretKey(), Buffer.from(row.encryption_iv, 'base64'));
        decipher.setAuthTag(Buffer.from(row.encryption_tag, 'base64'));
        return Buffer.concat([
            decipher.update(Buffer.from(row.password_encrypted, 'base64')),
            decipher.final()
        ]).toString('utf8');
    }
    return row.password || ''; // fallback: baris lama yang belum dimigrasi
}

function migrateRouterPasswords() {
    const cols = db.prepare('PRAGMA table_info(routers)').all().map((c) => c.name);
    const ensure = (name) => {
        if (!cols.includes(name)) {
            db.exec("ALTER TABLE routers ADD COLUMN " + name + " TEXT NOT NULL DEFAULT ''");
            cols.push(name);
        }
    };
    ensure('password_encrypted');
    ensure('encryption_iv');
    ensure('encryption_tag');
    const legacy = db.prepare("SELECT id, password FROM routers WHERE password != '' AND password_encrypted = ''").all();
    for (const row of legacy) {
        const e = encryptRouterPassword(row.password);
        db.prepare("UPDATE routers SET password_encrypted = ?, encryption_iv = ?, encryption_tag = ?, password = '' WHERE id = ?")
            .run(e.enc, e.iv, e.tag, row.id);
        console.log('[security] password router #' + row.id + ' dienkripsi (at-rest)');
    }
}

function initSchema() {
    db.exec(`
        CREATE TABLE IF NOT EXISTS customers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            fullname TEXT NOT NULL,
            username TEXT NOT NULL,
            pppoe_username TEXT NOT NULL DEFAULT '',
            pppoe_password TEXT NOT NULL DEFAULT '',
            pppoe_ip TEXT NOT NULL DEFAULT '',
            address TEXT NOT NULL DEFAULT '',
            phonenumber TEXT NOT NULL DEFAULT '',
            email TEXT NOT NULL DEFAULT '',
            balance REAL NOT NULL DEFAULT 0,
            service_type TEXT NOT NULL DEFAULT 'PPPoE',
            status TEXT NOT NULL DEFAULT 'Active',
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        );

        CREATE TABLE IF NOT EXISTS bandwidths (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name_bw TEXT NOT NULL,
            rate_down INTEGER NOT NULL DEFAULT 1,
            rate_down_unit TEXT NOT NULL DEFAULT 'Mbps',
            rate_up INTEGER NOT NULL DEFAULT 1,
            rate_up_unit TEXT NOT NULL DEFAULT 'Mbps'
        );

        CREATE TABLE IF NOT EXISTS plans (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name_plan TEXT NOT NULL,
            type TEXT NOT NULL DEFAULT 'PPPOE',
            id_bw INTEGER NOT NULL DEFAULT 0,
            price REAL NOT NULL DEFAULT 0,
            validity INTEGER NOT NULL DEFAULT 30,
            validity_unit TEXT NOT NULL DEFAULT 'Days',
            routers TEXT NOT NULL DEFAULT '',
            enabled INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS routers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            ip_address TEXT NOT NULL DEFAULT '',
            username TEXT NOT NULL DEFAULT '',
            password TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'Online'
        );

        CREATE TABLE IF NOT EXISTS pools (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            pool_name TEXT NOT NULL,
            range_ip TEXT NOT NULL DEFAULT '',
            routers TEXT NOT NULL DEFAULT ''
        );

        CREATE TABLE IF NOT EXISTS transactions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            invoice TEXT NOT NULL,
            username TEXT NOT NULL,
            customer_id INTEGER NOT NULL,
            plan_id INTEGER NOT NULL,
            plan_name TEXT NOT NULL,
            price REAL NOT NULL DEFAULT 0,
            recharged_on TEXT NOT NULL,
            expiration TEXT NOT NULL,
            method TEXT NOT NULL DEFAULT 'Cash',
            type TEXT NOT NULL DEFAULT 'PPPOE',
            status TEXT NOT NULL DEFAULT 'paid',
            admin_id INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS debts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id INTEGER NOT NULL REFERENCES customers(id),
            description TEXT NOT NULL DEFAULT 'Tagihan bulanan',
            amount REAL NOT NULL,
            paid_amount REAL NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'unpaid',
            due_date TEXT NOT NULL DEFAULT '',
            invoice TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            paid_at TEXT
        );

        CREATE TABLE IF NOT EXISTS payments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            debt_id INTEGER NOT NULL REFERENCES debts(id),
            customer_id INTEGER NOT NULL REFERENCES customers(id),
            amount REAL NOT NULL,
            method TEXT NOT NULL DEFAULT 'Cash',
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        );

        CREATE TABLE IF NOT EXISTS appconfig (
            key TEXT PRIMARY KEY,
            value TEXT
        );

        CREATE TABLE IF NOT EXISTS wa_renew_sent (
            username TEXT NOT NULL,
            expiration TEXT NOT NULL,
            sent_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            PRIMARY KEY (username, expiration)
        );
    `);

    /* migrasi ringan: kolom paid_amount untuk pembayaran parsial */
    const debtCols = db.prepare('PRAGMA table_info(debts)').all().map(c => c.name);
    if (!debtCols.includes('paid_amount')) {
        db.exec('ALTER TABLE debts ADD COLUMN paid_amount REAL NOT NULL DEFAULT 0');
    }

    /* migrasi ringan: kolom api_port (router via VPN/NAT pakai port custom) */
    const routerCols = db.prepare('PRAGMA table_info(routers)').all().map(c => c.name);
    if (!routerCols.includes('api_port')) {
        db.exec('ALTER TABLE routers ADD COLUMN api_port INTEGER NOT NULL DEFAULT 8728');
    }

    /* migrasi ringan: kolom id_pool di plans (integrasi IP Pool) */
    const planCols = db.prepare('PRAGMA table_info(plans)').all().map(c => c.name);
    if (!planCols.includes('id_pool')) {
        db.exec('ALTER TABLE plans ADD COLUMN id_pool INTEGER NOT NULL DEFAULT 0');
    }
    for (const [col, def] of [
        ['prepaid', "'yes'"],
        ['plan_type', "'Personal'"],
        ['price_old', "''"],
        ['expired_date', '20'],
        ['plan_expired', '0'],
        ['device', "''"],
        ['block_pool', '0']
    ]) {
        if (!planCols.includes(col)) db.exec(`ALTER TABLE plans ADD COLUMN ${col} TEXT NOT NULL DEFAULT ${def}`);
    }

    /* migrasi ringan: kolom pppoe_ip (database versi lama belum ada) */
    const custCols = db.prepare('PRAGMA table_info(customers)').all().map(c => c.name);
    if (!custCols.includes('pppoe_ip')) {
        db.exec("ALTER TABLE customers ADD COLUMN pppoe_ip TEXT NOT NULL DEFAULT ''");
    }

    /* migrasi: tabel pemakaian kumulatif per pelanggan PPPoE (tahan mati lampu —
       counter router disampel berkala, deltanya dijumlah ke hari & bulan) */
    db.exec(`
        CREATE TABLE IF NOT EXISTS usage_daily (
            username TEXT NOT NULL, day TEXT NOT NULL,
            rx INTEGER NOT NULL DEFAULT 0, tx INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (username, day)
        );
        CREATE TABLE IF NOT EXISTS usage_monthly (
            username TEXT NOT NULL, month TEXT NOT NULL,
            rx INTEGER NOT NULL DEFAULT 0, tx INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (username, month)
        );
        CREATE TABLE IF NOT EXISTS usage_state (
            username TEXT PRIMARY KEY,
            rx_last INTEGER NOT NULL DEFAULT 0, tx_last INTEGER NOT NULL DEFAULT 0,
            ts TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS wa_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            number TEXT NOT NULL, label TEXT,
            ok INTEGER NOT NULL DEFAULT 1, error TEXT,
            ts TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        );
    `);

    /* migrasi ringan: tambah kolom burst (tbl_bandwidth phpNuxBill) */
    const bwCols = db.prepare('PRAGMA table_info(bandwidths)').all().map(c => c.name);
    if (!bwCols.includes('burst')) {
        db.exec("ALTER TABLE bandwidths ADD COLUMN burst TEXT NOT NULL DEFAULT ''");
    }
}

function genInvoice(d = new Date()) {
    const ymd = d.toISOString().slice(0, 10).replace(/-/g, '');
    return 'INV' + ymd + '-' + crypto.randomInt(1000, 10000);
}

function addDays(dateStr, n, unit) {
    const d = dateStr ? new Date(dateStr + 'T00:00:00') : new Date();
    if (unit === 'Months') d.setMonth(d.getMonth() + n);
    else d.setDate(d.getDate() + n);
    return d.toISOString().slice(0, 10);
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1320,
        height: 860,
        minWidth: 1024,
        minHeight: 680,
        backgroundColor: '#f1f5f9',
        autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        },
        show: false
    });

    mainWindow.loadFile(path.join(__dirname, 'index.html'));
    mainWindow.once('ready-to-show', () => mainWindow.show());
    mainWindow.on('closed', () => { mainWindow = null; });
}

function buildMenu() {
    const template = [
        { label: 'File', submenu: [{ role: 'reload' }, { type: 'separator' }, { label: 'Keluar', click: () => app.quit() }] },
        { label: 'View', submenu: [{ role: 'toggleDevTools' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
        {
            label: 'Help',
            submenu: [{
                label: 'Tentang',
                click: () => dialog.showMessageBox(mainWindow, {
                    type: 'info',
                    title: 'PhpNuxBill Desktop',
                    message: 'PhpNuxBill Desktop v2.0.0',
                    detail: 'Aplikasi desktop Electron untuk pelanggan PPPoE dengan sistem utang.\nStruktur menu mengadopsi phpNuxBill. Database lokal SQLite.'
                })
            }]
        }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ============ DASHBOARD ============ */
ipcMain.handle('dashboard:stats', () => {
    const d = openDatabase();
    const customers = d.prepare('SELECT COUNT(*) AS c FROM customers').get().c;
    const active = d.prepare("SELECT COUNT(*) AS c FROM customers WHERE status = 'Active'").get().c;
    const totalDebt = d.prepare("SELECT COALESCE(SUM(amount - paid_amount),0) AS s FROM debts WHERE status = 'unpaid'").get().s;
    const debtors = d.prepare("SELECT COUNT(DISTINCT customer_id) AS c FROM debts WHERE status = 'unpaid' AND amount - paid_amount > 0.001").get().c;
    const overdue = d.prepare("SELECT COUNT(*) AS c FROM debts WHERE status = 'unpaid' AND due_date != '' AND due_date < date('now','localtime')").get().c;
    const incomeTotal = d.prepare("SELECT COALESCE(SUM(price),0) AS s FROM transactions WHERE status = 'paid'").get().s;
    const activeServices = d.prepare("SELECT COUNT(*) AS c FROM transactions WHERE expiration >= date('now','localtime')").get().c;
    const plansCount = d.prepare("SELECT COUNT(*) AS c FROM plans WHERE enabled = 1").get().c;
    const routersCount = d.prepare('SELECT COUNT(*) AS c FROM routers').get().c;

    const incomeRows = d.prepare(`
        SELECT strftime('%Y-%m', recharged_on) AS m, COALESCE(SUM(price),0) AS s
        FROM transactions WHERE status = 'paid'
        GROUP BY m ORDER BY m DESC LIMIT 6
    `).all();
    const incomeMonthly = incomeRows.reverse();

    const recentPayments = d.prepare(`
        SELECT t.invoice, t.username, t.plan_name, t.price, t.method, t.recharged_on
        FROM transactions t WHERE t.status = 'paid'
        ORDER BY t.id DESC LIMIT 8
    `).all();

    const topDebtors = d.prepare(`
        SELECT c.fullname, COALESCE(SUM(dt.amount - dt.paid_amount),0) AS total
        FROM customers c
        JOIN debts dt ON dt.customer_id = c.id AND dt.status = 'unpaid'
        GROUP BY c.id HAVING total > 0.001 ORDER BY total DESC LIMIT 8
    `).all();

    const planMix = d.prepare(`
        SELECT plan_name AS name, COALESCE(SUM(price),0) AS total, COUNT(*) AS cnt
        FROM transactions GROUP BY plan_id ORDER BY total DESC LIMIT 8
    `).all();

    return { customers, active, totalDebt, debtors, overdue, incomeTotal, incomeMonthly, activeServices, plansCount, routersCount, recentPayments, topDebtors, planMix };
});

/* ============ CUSTOMERS ============ */
ipcMain.handle('customers:list', () => {
    const d = openDatabase();
    return d.prepare(`
        SELECT c.*,
            COALESCE((SELECT SUM(amount - paid_amount) FROM debts WHERE customer_id = c.id AND status = 'unpaid'), 0) AS unpaid_total,
            (SELECT COUNT(*) FROM debts WHERE customer_id = c.id AND status = 'unpaid' AND amount - paid_amount > 0.001) AS unpaid_count,
            (SELECT expiration FROM transactions WHERE customer_id = c.id ORDER BY expiration DESC, id DESC LIMIT 1) AS active_until,
            (SELECT plan_name FROM transactions WHERE customer_id = c.id ORDER BY expiration DESC, id DESC LIMIT 1) AS active_plan,
            (SELECT COUNT(*) FROM debts WHERE customer_id = c.id AND status = 'unpaid' AND due_date != '' AND due_date < date('now','localtime')) AS overdue_count,
            (SELECT p.block_pool FROM transactions t JOIN plans p ON p.id = t.plan_id WHERE t.customer_id = c.id ORDER BY t.id DESC LIMIT 1) AS block_pool,
            (SELECT pp.pool_name FROM transactions t JOIN plans p ON p.id = t.plan_id LEFT JOIN pools pp ON pp.id = p.block_pool WHERE t.customer_id = c.id ORDER BY t.id DESC LIMIT 1) AS block_pool_name
        FROM customers c
        WHERE c.service_type = 'PPPoE'
        ORDER BY c.fullname
    `).all();
});

ipcMain.handle('customers:add', (e, x) => {
    const d = openDatabase();
    const r = d.prepare(`
        INSERT INTO customers (fullname, username, pppoe_username, pppoe_password, pppoe_ip, address, phonenumber, email, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(x.fullname, x.username, x.pppoe_username || '', x.pppoe_password || '', x.pppoe_ip || '', x.address || '', x.phonenumber || '', x.email || '', x.status || 'Active');
    return { id: Number(r.lastInsertRowid) };
});

ipcMain.handle('customers:update', (e, x) => {
    const d = openDatabase();
    d.prepare(`
        UPDATE customers SET fullname = ?, username = ?, pppoe_username = ?, pppoe_password = ?, pppoe_ip = ?,
            address = ?, phonenumber = ?, email = ?, status = ? WHERE id = ?
    `).run(x.fullname, x.username, x.pppoe_username || '', x.pppoe_password || '', x.pppoe_ip || '', x.address || '', x.phonenumber || '', x.email || '', x.status, x.id);
    return { ok: true };
});

ipcMain.handle('debts:pay-partial', (e, x) => {
    const d = openDatabase();
    const cust = d.prepare('SELECT * FROM customers WHERE id = ?').get(x.customer_id);
    if (!cust) return { ok: false, error: 'Pelanggan tidak ditemukan' };
    const amount = Math.round(Number(x.amount) * 100) / 100;
    if (!amount || amount <= 0) return { ok: false, error: 'Nominal harus lebih dari 0' };

    const unpaid = d.prepare(`
        SELECT * FROM debts WHERE customer_id = ? AND status = 'unpaid'
        ORDER BY due_date ASC, id ASC
    `).all(x.customer_id);
    const totalDue = unpaid.reduce((s, dd) => s + (dd.amount - (dd.paid_amount || 0)), 0);

    const insPay = d.prepare('INSERT INTO payments (debt_id, customer_id, amount, method) VALUES (?, ?, ?, ?)');
    let remaining = amount;
    let settled = 0;
    let applied = 0;

    for (const debt of unpaid) {
        if (remaining <= 0) break;
        const due = debt.amount - (debt.paid_amount || 0);
        if (due <= 0) continue;
        const pay = Math.min(remaining, due);
        insPay.run(debt.id, x.customer_id, pay, x.method || 'Cash');
        const newPaid = (debt.paid_amount || 0) + pay;
        if (newPaid >= debt.amount - 0.001) {
            d.prepare("UPDATE debts SET paid_amount = ?, status = 'paid', paid_at = datetime('now','localtime') WHERE id = ?").run(newPaid, debt.id);
            settled++;
        } else {
            d.prepare('UPDATE debts SET paid_amount = ? WHERE id = ?').run(newPaid, debt.id);
        }
        applied += pay;
        remaining -= pay;
    }

    remaining = Math.round(remaining * 100) / 100;
    let excess = 0;
    if (remaining > 0) {
        excess = remaining;
        d.prepare('UPDATE customers SET balance = balance + ? WHERE id = ?').run(excess, x.customer_id);
    }

    const after = d.prepare("SELECT COALESCE(SUM(amount - paid_amount),0) AS s FROM debts WHERE customer_id = ? AND status = 'unpaid'").get(x.customer_id).s;
    return { ok: true, applied, settled, excess, remainingDebt: Math.round(after * 100) / 100 };
});

ipcMain.handle('customers:debts', (e, id) => {
    const d = openDatabase();
    const customer = d.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    if (!customer) return null;
    const unpaid = d.prepare(`
        SELECT * FROM debts WHERE customer_id = ? AND status = 'unpaid' ORDER BY due_date ASC
    `).all(id);
    const paid = d.prepare(`
        SELECT * FROM debts WHERE customer_id = ? AND status = 'paid' ORDER BY paid_at DESC LIMIT 12
    `).all(id);
    return { customer, unpaid, paid };
});

ipcMain.handle('customers:delete', (e, id) => {
    const d = openDatabase();
    const unpaid = d.prepare('SELECT COUNT(*) AS c FROM debts WHERE customer_id = ? AND status = ?', [id, 'unpaid']).get().c;
    if (unpaid > 0) return { ok: false, error: 'Pelanggan masih punya ' + unpaid + ' tagihan belum dibayar' };
    d.prepare('DELETE FROM payments WHERE customer_id = ?').run(id);
    d.prepare('DELETE FROM debts WHERE customer_id = ?').run(id);
    d.prepare('DELETE FROM transactions WHERE customer_id = ?').run(id);
    d.prepare('DELETE FROM customers WHERE id = ?').run(id);
    return { ok: true };
});

/* ============ DEBTS ============ */
ipcMain.handle('debts:list', (e, status) => {
    const d = openDatabase();
    let sql = `
        SELECT dt.*, c.fullname, c.username, c.phonenumber, c.pppoe_username,
            (SELECT expiration FROM transactions WHERE customer_id = dt.customer_id ORDER BY expiration DESC, id DESC LIMIT 1) AS active_until,
            (SELECT plan_name FROM transactions WHERE customer_id = dt.customer_id ORDER BY expiration DESC, id DESC LIMIT 1) AS active_plan
        FROM debts dt JOIN customers c ON c.id = dt.customer_id
    `;
    const params = [];
    if (status && status !== 'all') { sql += ' WHERE dt.status = ?'; params.push(status); }
    sql += ' ORDER BY dt.due_date ASC, dt.id DESC';
    return d.prepare(sql).all(...params);
});

ipcMain.handle('debts:add', (e, x) => {
    const d = openDatabase();
    const r = d.prepare(`
        INSERT INTO debts (customer_id, description, amount, status, due_date)
        VALUES (?, ?, ?, 'unpaid', ?)
    `).run(x.customer_id, x.description || 'Tagihan bulanan', x.amount, x.due_date || '');
    return { id: Number(r.lastInsertRowid) };
});

ipcMain.handle('debts:generate', (e, x) => {
    const d = openDatabase();
    const today = new Date();
    const bulan = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'][today.getMonth()] + ' ' + today.getFullYear();
    const cutoff = today.toISOString().slice(0, 10);
    const rows = d.prepare(`
        SELECT c.id,
            (SELECT expiration FROM transactions WHERE customer_id = c.id ORDER BY expiration DESC, id DESC LIMIT 1) AS active_until,
            (SELECT price FROM transactions WHERE customer_id = c.id ORDER BY id DESC LIMIT 1) AS last_price
        FROM customers c
        WHERE c.status = 'Active' AND c.service_type = 'PPPoE'
    `).all();
    const insert = d.prepare(`INSERT INTO debts (customer_id, description, amount, status, due_date) VALUES (?, ?, ?, 'unpaid', ?)`);
    const hasOpen = d.prepare(`SELECT COUNT(*) AS c FROM debts WHERE customer_id = ? AND status = 'unpaid' AND created_at >= date('now','localtime','start of month')`);
    let created = 0, skipped = 0, total = 0;
    for (const row of rows) {
        if (!row.active_until || row.active_until < cutoff) { skipped++; continue; } // layanan tidak aktif
        if (!row.last_price) { skipped++; continue; }
        if (hasOpen.get(row.id).c > 0) { skipped++; continue; } // sudah ada tagihan bulan ini
        insert.run(row.id, 'Tagihan bulan ' + bulan, row.last_price, row.active_until);
        created++; total += row.last_price;
    }
    return { ok: true, created, skipped, total, bulan };
});

ipcMain.handle('debts:pay', (e, x) => {
    const d = openDatabase();
    const debt = d.prepare('SELECT * FROM debts WHERE id = ?').get(x.debt_id);
    if (!debt) return { ok: false, error: 'Tagihan tidak ditemukan' };
    if (debt.status === 'paid') return { ok: false, error: 'Tagihan sudah dibayar' };
    d.prepare(`INSERT INTO payments (debt_id, customer_id, amount, method) VALUES (?, ?, ?, ?)`)
        .run(debt.id, debt.customer_id, debt.amount, x.method || 'Cash');
    d.prepare("UPDATE debts SET status = 'paid', paid_at = datetime('now','localtime') WHERE id = ?").run(debt.id);
    return { ok: true };
});

/* ===== Perlu Tindakan (dashboard) + Isolir cepat + WhatsApp ===== */
ipcMain.handle('overview:actions', () => {
    const d = openDatabase();
    const today = new Date().toISOString().slice(0, 10);
    // layanan yang jatuh tempo dalam 7 hari ke depan (kandidat isi ulang)
    const soon = d.prepare(`
        SELECT t.username, MAX(c.fullname) AS fullname, t.expiration
        FROM transactions t LEFT JOIN customers c ON c.username = t.username
        WHERE t.id IN (SELECT MAX(id) FROM transactions GROUP BY username)
          AND t.expiration != '' AND t.expiration >= ? AND t.expiration <= date(?, '+7 day')
        GROUP BY t.username ORDER BY t.expiration ASC
    `).all(today, today);
    const hutang = d.prepare(`
        SELECT dt.id AS debt_id, dt.customer_id, dt.description, dt.amount,
               COALESCE(dt.paid_amount, 0) AS paid_amount, dt.due_date,
               c.fullname, c.username, c.phonenumber
        FROM debts dt JOIN customers c ON c.id = dt.customer_id
        WHERE dt.status = 'unpaid' ORDER BY dt.due_date ASC, dt.id ASC
    `).all();
    return { soon, hutang };
});

// peta username -> profil PPPoE saat ini di router (untuk pill Isolir & tombol Buka/Isolir)
let isolirCacheTs = 0, isolirCacheMap = null;
// peta username → profil PPPoE (cache 60 dtk) — dipakai halaman isolir
// dan perhitungan pelanggan offline di monitor:list
async function isolirMap() {
    const d = openDatabase();
    const router = d.prepare("SELECT * FROM routers WHERE ip_address != '' ORDER BY id LIMIT 1").get();
    if (!router || !router.ip_address) return { ok: false, error: 'belum ada router terdaftar' };
    if (isolirCacheMap && Date.now() - isolirCacheTs < 60000) return { ok: true, map: isolirCacheMap };
    try {
        const g = await rosRun(router, [['/ppp/secret/print', '=.proplist=name,profile']], 8000, 90000);
        const map = {};
        for (const row of (g[0] || [])) if (row.name) map[row.name] = row.profile || '';
        isolirCacheTs = Date.now();
        isolirCacheMap = map;
        return { ok: true, map };
    } catch (err) {
        return { ok: false, error: 'router tidak menjawab: ' + err.message };
    }
}

ipcMain.handle('isolir:map', () => isolirMap());

ipcMain.handle('isolir:set', async (e, x) => {
    const d = openDatabase();
    const cust = d.prepare('SELECT * FROM customers WHERE id = ?').get(x.customer_id);
    if (!cust) return { ok: false, error: 'Pelanggan tidak ditemukan' };
    const user = cust.pppoe_username || cust.username;
    // router dari paket aktif terakhir; fallback router pertama
    const active = d.prepare(`
        SELECT p.routers AS routers, p.name_plan AS name_plan
        FROM transactions t LEFT JOIN plans p ON p.id = t.plan_id
        WHERE t.username = ? ORDER BY t.id DESC LIMIT 1`).get(user);
    const rname = (active && active.routers) ? active.routers : '';
    let router = rname ? d.prepare('SELECT * FROM routers WHERE name = ?').get(rname) : null;
    if (!router) router = d.prepare("SELECT * FROM routers WHERE ip_address != '' ORDER BY id LIMIT 1").get();
    if (!router || !router.ip_address) return { ok: false, error: 'Router belum tersedia' };
    const buka = x.mode === 'buka';
    const targetProfile = buka ? ((active && active.name_plan) ? active.name_plan : null) : 'Blokir';
    if (buka && !targetProfile) return { ok: false, error: 'Paket aktif tidak ditemukan — atur profil manual di Winbox' };
    try {
        const found = await rosRun(router, [['/ppp/secret/print', '?name=' + user]], 8000, 30000);
        const secret = (found[0] || [])[0];
        if (!secret || !secret['.id']) return { ok: false, error: 'Secret PPPoE "' + user + '" tidak ditemukan di router' };
        const cmds = [['/ppp/secret/set', '=.id=' + secret['.id'], '=profile=' + targetProfile]];
        // putus sesi aktif agar perubahan profil langsung efektif (reconnect)
        const act = await rosRun(router, [['/ppp/active/print', '?name=' + user]], 8000, 30000);
        const ses = (act[0] || [])[0];
        if (ses && ses['.id']) cmds.push(['/ppp/active/remove', '=.id=' + ses['.id']]);
        await rosRun(router, cmds, 8000, 45000);
        isolirCacheMap = null; // paksa refresh peta berikutnya
        return {
            ok: true,
            message: buka
                ? 'Blokir dibuka — "' + user + '" kembali ke paket "' + targetProfile + '", sesi diputus agar reconnect'
                : '"' + user + '" di-ISOLIR ke profil Blokir, sesi diputus agar langsung efektif'
        };
    } catch (err) {
        return { ok: false, error: err.message + ' — coba lagi saat tunnel sehat' };
    }
});

/* ===== ISOLIR & AKTIFASI OTOMATIS =====
   Sekali sehari (dan tombol manual di Pengaturan): pelanggan yang masanya
   sudah lewat N hari → profil Blokir; yang sudah bayar (masa aktif ≥ hari ini)
   tapi masih Blokir → kembali ke profil paketnya. Semua perubahan dikirim
   BATCH dalam satu koneksi router (ramah rate-limit tunnel). */
function aiGetConfig(d) {
    const get = (k) => (d.prepare('SELECT value FROM appconfig WHERE key = ?').get(k) || {}).value || '';
    return { enabled: get('ai_enabled'), grace: parseInt(get('ai_grace')) || 0, last: get('ai_last') };
}

async function autoIsolirTick(manual) {
    const d = openDatabase();
    const cfg = aiGetConfig(d);
    if (!manual && cfg.enabled !== '1') return null;
    const today = new Date().toISOString().slice(0, 10);
    if (!manual && cfg.last === today) return null;

    const router = d.prepare("SELECT * FROM routers WHERE ip_address != '' ORDER BY id LIMIT 1").get();
    if (!router || !router.ip_address) {
        if (manual) return { ok: false, error: 'belum ada router terdaftar' };
        return null;
    }

    const groups = await rosRun(router, [['/ppp/secret/print'], ['/ppp/active/print']], 8000, 90000);
    const secrets = {}; // name → {id, profile}
    for (const row of (groups[0] || [])) if (row.name) secrets[row.name] = { id: row['.id'] || '', profile: row.profile || '' };
    const active = {}; // name → .id sesi aktif
    for (const row of (groups[1] || [])) if (row.name) active[row.name] = row['.id'] || '';

    const rows = d.prepare(`
        SELECT c.fullname, c.username,
               COALESCE(NULLIF(c.pppoe_username, ''), c.username) AS user,
               (SELECT expiration FROM transactions WHERE customer_id = c.id ORDER BY expiration DESC, id DESC LIMIT 1) AS active_until,
               (SELECT plan_name FROM transactions WHERE customer_id = c.id ORDER BY id DESC LIMIT 1) AS plan_name
        FROM customers c
        WHERE c.status = 'Active' AND c.service_type = 'PPPoE'`).all();

    const cutoff = new Date(Date.now() - cfg.grace * 86400000).toISOString().slice(0, 10);
    const cut = [], restored = [], errors = [];
    const cmds = [];
    for (const r of rows) {
        const sec = secrets[r.user];
        if (!sec) continue; // belum ada secret PPPoE di router — biarkan
        if (!r.active_until) continue;
        if (r.active_until < cutoff && sec.profile !== 'Blokir') {
            // masa aktif sudah lewat N hari → putus
            cmds.push(['/ppp/secret/set', '=.id=' + sec.id, '=profile=Blokir']);
            if (active[r.user]) cmds.push(['/ppp/active/remove', '=.id=' + active[r.user]]);
            cut.push(r.fullname + ' (' + r.user + ')');
        } else if (r.active_until >= today && sec.profile === 'Blokir') {
            // sudah bayar / masa aktif berjalan tapi masih Blokir → aktifkan kembali
            if (!r.plan_name) { errors.push(r.fullname + ': profil paket tidak ditemukan'); continue; }
            cmds.push(['/ppp/secret/set', '=.id=' + sec.id, '=profile=' + r.plan_name]);
            if (active[r.user]) cmds.push(['/ppp/active/remove', '=.id=' + active[r.user]]);
            restored.push(r.fullname + ' (' + r.user + ')');
        }
    }

    if (cmds.length) {
        await rosRun(router, cmds, 8000, 90000);
    }

    const result = {
        at: new Date().toISOString(),
        checked: rows.length,
        cut, restored,
        errors,
        note: cmds.length ? (cut.length + ' diisolir, ' + restored.length + ' diaktifkan ulang') : 'tidak ada perubahan'
    };
    const up = d.prepare('INSERT INTO appconfig (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    up.run('ai_last_result', JSON.stringify(result));
    if (!manual) up.run('ai_last', today);
    console.log('[isolir-auto] ' + result.note + ' (' + today + ')' + (cut.length ? ' | cut: ' + cut.join(', ') : '') + (restored.length ? ' | aktif: ' + restored.join(', ') : ''));
    return { ok: true, ...result };
}

ipcMain.handle('isolir:auto:get', () => {
    const d = openDatabase();
    const cfg = aiGetConfig(d);
    const lr = (d.prepare('SELECT value FROM appconfig WHERE key = ?').get('ai_last_result') || {}).value || '';
    let lastResult = null;
    try { lastResult = lr ? JSON.parse(lr) : null; } catch (_) {}
    return { enabled: cfg.enabled === '1', grace: cfg.grace, lastResult };
});

ipcMain.handle('isolir:auto:save', (e, x) => {
    const d = openDatabase();
    const up = d.prepare('INSERT INTO appconfig (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    up.run('ai_enabled', x.enabled ? '1' : '0');
    up.run('ai_grace', String(Math.max(0, parseInt(x.grace) || 0)));
    return { ok: true };
});

ipcMain.handle('isolir:auto:run', async () => {
    try { return await autoIsolirTick(true); }
    catch (err) { return { ok: false, error: err.message + ' — coba lagi saat tunnel sehat' }; }
});

// pemeriksaan otomatis: segera setelah boot, lalu tiap 30 menit
setTimeout(() => { autoIsolirTick(false).catch((err) => console.log('[isolir-auto] error: ' + err.message)); }, 90000);
setInterval(() => { autoIsolirTick(false).catch((err) => console.log('[isolir-auto] error: ' + err.message)); }, 30 * 60 * 1000);

/* ===== WhatsApp Bot — dijalankan sebagai PROSES ANAK plain Node =====
   Boot whatsapp-web.js terbukti selalu selesai di plain Node, tapi kadang
   menggantung di dalam Electron — maka prosesnya dipisah; komando & status
   lewat baris JSON di stdio. API jembatan sama persis dengan modul lama. */
const wa = (() => {
    const pathM = require('path');
    const { spawn } = require('child_process');
    let child = null, seq = 0;
    const waiters = new Map();
    let state = { status: 'idle', qr: null, number: '', queueLen: 0 };
    let getWC = null, onSendHook = null, sessionPath = '', cachePath = '';

    const push = () => { try { const wc = getWC && getWC(); if (wc && !wc.isDestroyed()) wc.send('wa:state', state); } catch (_) {} };
    const handle = (m) => {
        if (m.t === 'state') { state = { status: m.status, qr: m.qr, number: m.number, queueLen: m.queueLen }; push(); }
        else if (m.t === 'sent') { try { if (onSendHook) onSendHook({ to: m.to, label: m.label, ok: m.ok, error: m.error }); } catch (_) {} }
        else if (m.t === 'send-result') { const w = waiters.get(m.id); if (w) { waiters.delete(m.id); w({ ok: m.ok, error: m.error }); } }
    };
    const start = () => {
        if (child) return child;
        child = spawn(process.execPath, [pathM.join(__dirname, 'wa-client.js'), sessionPath, cachePath], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe']
        });
        let buf = '';
        child.stdout.on('data', (c) => {
            buf += c.toString();
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i); buf = buf.slice(i + 1);
                if (!line.trim()) continue;
                let m; try { m = JSON.parse(line); } catch (_) { continue; }
                handle(m);
            }
        });
        child.stderr.on('data', (c) => console.log('[wa-anak]', c.toString().trim().slice(0, 200)));
        child.on('exit', () => {
            child = null;
            state = { status: 'idle', qr: null, number: state.number, queueLen: 0 };
            for (const [, w] of waiters) { try { w({ ok: false, error: 'proses bot berhenti' }); } catch (_) {} }
            waiters.clear();
            push();
        });
        return child;
    };
    const cmd = (o) => { start(); try { child.stdin.write(JSON.stringify(o) + '\n'); } catch (_) {} };

    return {
        init(getWC_, sPath, hooks) {
            getWC = getWC_; onSendHook = hooks && hooks.onSend; sessionPath = sPath;
            cachePath = pathM.join(pathM.dirname(sPath), 'wwebjs_cache');
        },
        ensureClient() { cmd({ t: 'init' }); },
        enqueue(to, text, label) {
            const id = ++seq;
            cmd({ t: 'init' });
            return new Promise(res => { waiters.set(id, res); cmd({ t: 'send', id, to, text, label }); });
        },
        logout() { cmd({ t: 'logout' }); return Promise.resolve({ ok: true }); },
        setDelay(min, max) { cmd({ t: 'set-delay', min, max }); },
        // matikan proses anak BESERTA Chrome-nya saat aplikasi ditutup (cegah zombie)
        stop() {
            if (!child) return;
            try {
                if (process.platform === 'win32') {
                    require('child_process').exec('taskkill /PID ' + child.pid + ' /T /F');
                } else { child.kill(); }
            } catch (_) {}
            child = null;
        },
        getStatus: () => state
    };
})();

wa.init(
    () => (mainWindow && !mainWindow.isDestroyed()) ? mainWindow.webContents : null,
    require('path').join(require('path').dirname(getDbPath()), 'wa-session'),
    { onSend: (r) => {
        try {
            openDatabase().prepare('INSERT INTO wa_logs (number, label, ok, error) VALUES (?, ?, ?, ?)')
                .run(r.to, r.label || '', r.ok ? 1 : 0, r.error || '');
        } catch (_) {}
    } }
);

const WA_DEFAULT_TEMPLATE = 'Yth. *{nama}*,\n\nKami informasikan bahwa tagihan internet Anda untuk layanan *{deskripsi}* sebesar *Rp{jumlah}* akan jatuh tempo pada *{jatuh_tempo}*.\n\nMohon melakukan pembayaran sebelum atau pada tanggal jatuh tempo agar layanan internet Anda tetap aktif dan lancar.\n\nTerima kasih atas kepercayaan Anda menggunakan layanan *{isp}*. 🙏\n\nSalam,\n*{isp}*';
const WA_DEFAULT_TEMPLATE_AKTIF = 'Yth. *{nama}*,\n\nLayanan internet Anda saat ini aktif hingga *{aktif_sampai}*. Namun terdapat tagihan *{deskripsi}* sebesar *Rp{jumlah}* yang masih menunggu pelunasan.\n\nMohon dilunasi sesuai kesepakatan. Terima kasih atas kepercayaan Anda menggunakan layanan *{isp}*. 🙏\n\nSalam,\n*{isp}*';
const WA_DEFAULT_TEMPLATE_RECEIPT = 'Yth. *{nama}*,\n\nPembayaran internet (*{paket}*) sebesar *Rp{jumlah}* telah kami terima ({metode}). Layanan Anda aktif hingga *{kedaluwarsa}*.\n\nTerima kasih atas kepercayaan Anda menggunakan layanan *{isp}*. 🙏\n\nSalam,\n*{isp}*';
const WA_DEFAULT_TEMPLATE_RENEW = 'Yth. *{nama}*,\n\nLayanan internet Anda (*{paket}*) akan mencapai masa aktif terakhir pada *{jatuh_tempo}*. Mohon lakukan pengisian ulang sebelum tanggal tersebut agar layanan tetap lancar tanpa gangguan.\n\nTerima kasih atas kepercayaan Anda menggunakan layanan *{isp}*. 🙏\n\nSalam,\n*{isp}*';

function waRenderTemplate(tpl, vars) {
    return String(tpl || '').replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ''));
}

function waNormNumber(raw) {
    let n = String(raw || '').replace(/\D/g, '');
    if (n.startsWith('0')) n = '62' + n.slice(1);
    if (n.startsWith('8')) n = '62' + n;
    return n;
}

const WA_BULAN_ID = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

function waFormatDate(iso) {
    const p = String(iso || '').split('-');
    return p.length === 3 ? Number(p[2]) + ' ' + (WA_BULAN_ID[Number(p[1]) - 1] || '') + ' ' + p[0] : '-';
}

function waBuildText(row, tpl, isp) {
    const sisa = row.amount - (row.paid_amount || 0);
    return waRenderTemplate(tpl, {
        nama: row.fullname, deskripsi: row.description || 'langganan',
        jumlah: Number(sisa).toLocaleString('id-ID'),
        jatuh_tempo: waFormatDate(row.due_date),
        aktif_sampai: waFormatDate(row.active_until),
        isp
    });
}

function waGetConfig(d) {
    const cfg = {};
    d.prepare("SELECT key, value FROM appconfig WHERE key LIKE 'wa\\_%' ESCAPE '\\'").all().forEach(r => { cfg[r.key] = r.value; });
    cfg.wa_template = cfg.wa_template || WA_DEFAULT_TEMPLATE;
    cfg.wa_template_aktif = cfg.wa_template_aktif || WA_DEFAULT_TEMPLATE_AKTIF;
    cfg.wa_template_receipt = cfg.wa_template_receipt || WA_DEFAULT_TEMPLATE_RECEIPT;
    cfg.wa_template_renew = cfg.wa_template_renew || WA_DEFAULT_TEMPLATE_RENEW;
    cfg.wa_auto_time = cfg.wa_auto_time || '09:00';
    cfg.wa_delay_min = cfg.wa_delay_min || '20';
    cfg.wa_delay_max = cfg.wa_delay_max || '40';
    cfg.isp = (d.prepare("SELECT value FROM appconfig WHERE key = 'company_name'").get() || {}).value || '';
    return cfg;
}

function cfgWaReceiptOn(d) {
    return (d.prepare("SELECT value FROM appconfig WHERE key = 'wa_receipt_enabled'").get() || {}).value !== '0';
}

ipcMain.handle('wa:config:get', () => waGetConfig(openDatabase()));

// terapkan jeda antar pesan sesuai konfigurasi (dipanggil saat boot & saat disimpan)
function waApplyDelay(d) {
    const c = waGetConfig(d);
    wa.setDelay(c.wa_delay_min, c.wa_delay_max);
}

ipcMain.handle('wa:config:save', (e, obj) => {
    const d = openDatabase();
    const up = d.prepare('INSERT INTO appconfig (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const k of ['wa_template', 'wa_template_aktif', 'wa_template_receipt', 'wa_template_renew', 'wa_auto_enabled', 'wa_auto_time', 'wa_delay_min', 'wa_delay_max']) {
        if (obj[k] !== undefined) up.run(k, String(obj[k]));
    }
    waApplyDelay(d);
    return { ok: true };
});

ipcMain.handle('wa:logs', () => openDatabase().prepare('SELECT * FROM wa_logs ORDER BY id DESC LIMIT 5').all());

ipcMain.handle('wa:test-send', (e, x) => {
    const d = openDatabase();
    const cfg = waGetConfig(d);
    const num = waNormNumber(x.to);
    if (num.length < 9) return { ok: false, error: 'nomor tidak valid' };
    // uji keempat template sekaligus dengan data contoh
    const sampai = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const contohPutus = { fullname: 'Contoh Pelanggan', description: 'Tunggakan Oktober + November 2026', amount: 200000, paid_amount: 0, due_date: '2026-11-24', active_until: '2026-11-20' };
    const contohAktif = { fullname: 'Contoh Pelanggan', description: 'Tagihan November 2026', amount: 100000, paid_amount: 0, due_date: '2026-11-24', active_until: sampai };
    wa.enqueue(num, waBuildText(contohPutus, cfg.wa_template, cfg.isp), 'tes-1-hutang');
    wa.enqueue(num, waBuildText(contohAktif, cfg.wa_template_aktif, cfg.isp), 'tes-2-halus');
    wa.enqueue(num, waRenderTemplate(cfg.wa_template_receipt, {
        nama: 'Contoh Pelanggan', paket: 'Rumahan 20',
        jumlah: Number(100000).toLocaleString('id-ID'),
        kedaluwarsa: waFormatDate(sampai),
        metode: 'Cash', isp: cfg.isp
    }), 'tes-3-konfirmasi');
    wa.enqueue(num, waRenderTemplate(cfg.wa_template_renew, {
        nama: 'Contoh Pelanggan', paket: 'Rumahan 20',
        jumlah: Number(100000).toLocaleString('id-ID'),
        jatuh_tempo: waFormatDate(sampai),
        isp: cfg.isp
    }), 'tes-4-perpanjangan');
    return { ok: true, queued: 4 };
});

// kirim otomatis harian: sekali sehari setelah jam yang ditentukan, ke semua
// pelanggan telat yang punya nomor HP — teks dari template tersimpan
setInterval(() => {
    try {
        const d = openDatabase();
        const cfg = waGetConfig(d);
        if (cfg.wa_auto_enabled !== '1') return;
        const now = new Date();
        const hm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
        if (cfg.wa_auto_time && hm < cfg.wa_auto_time) return;
        const today = now.toISOString().slice(0, 10);
        if (cfg.wa_auto_last === today) return;
        if (wa.getStatus().status !== 'ready') return;
        const list = d.prepare(`
            SELECT c.fullname, c.phonenumber, dt.description, dt.amount,
                   COALESCE(dt.paid_amount, 0) AS paid_amount, dt.due_date,
                   (SELECT MAX(expiration) FROM transactions t WHERE t.username = c.username) AS active_until
            FROM debts dt JOIN customers c ON c.id = dt.customer_id
            WHERE dt.status = 'unpaid' AND TRIM(COALESCE(c.phonenumber, '')) != ''`).all();
        let n = 0;
        for (const r of list) {
            const num = waNormNumber(r.phonenumber);
            if (num.length < 9) continue;
            // sudah di-isi-ulang (layanan aktif) → template halus; belum → pengingat biasa
            const tpl = (r.active_until && r.active_until >= today) ? cfg.wa_template_aktif : cfg.wa_template;
            wa.enqueue(num, waBuildText(r, tpl, cfg.isp), r.fullname);
            n++;
        }

        // (2) pengingat perpanjangan H-3: masa aktif = hari ini + 3 hari;
        // dedupe per siklus via tabel wa_renew_sent (sekalipun tick jalan 2×)
        let nr = 0;
        const target = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
        const renews = d.prepare(`
            SELECT c.fullname, c.phonenumber, c.username,
                   (SELECT expiration FROM transactions WHERE customer_id = c.id ORDER BY expiration DESC, id DESC LIMIT 1) AS active_until,
                   (SELECT price FROM transactions WHERE customer_id = c.id ORDER BY id DESC LIMIT 1) AS price,
                   (SELECT plan_name FROM transactions WHERE customer_id = c.id ORDER BY id DESC LIMIT 1) AS plan_name
            FROM customers c
            WHERE c.status = 'Active' AND c.service_type = 'PPPoE' AND TRIM(COALESCE(c.phonenumber, '')) != ''`).all()
            .filter((r) => r.active_until === target);
        const insRenew = d.prepare('INSERT OR IGNORE INTO wa_renew_sent (username, expiration) VALUES (?, ?)');
        for (const r of renews) {
            const ins = insRenew.run(r.username, r.active_until);
            if (ins.changes === 0) continue; // sudah terkirim utk siklus ini
            const num = waNormNumber(r.phonenumber);
            if (num.length < 9) continue;
            wa.enqueue(num, waRenderTemplate(cfg.wa_template_renew, {
                nama: r.fullname,
                paket: r.plan_name || '',
                jumlah: Number(r.price || 0).toLocaleString('id-ID'),
                jatuh_tempo: waFormatDate(r.active_until),
                isp: cfg.isp
            }), r.fullname);
            nr++;
        }

        upsertWaAuto(d, today);
        console.log('[wa] auto kirim harian: ' + n + ' tunggakan + ' + nr + ' pengingat perpanjangan (' + today + ')');
    } catch (err) { console.log('[wa] auto error: ' + err.message); }
}, 60000);

function upsertWaAuto(d, today) {
    d.prepare("INSERT INTO appconfig (key, value) VALUES ('wa_auto_last', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(today);
}

// terapkan jeda tersimpan saat boot
ipcMain.handle('wa:status', () => wa.getStatus());
ipcMain.handle('wa:connect', () => { wa.ensureClient(); return { ok: true }; });
ipcMain.handle('wa:logout', () => wa.logout());
ipcMain.handle('wa:send', (e, x) => wa.enqueue(x.to, x.text, x.label));
ipcMain.handle('wa:send-many', (e, list) => {
    for (const j of (list || [])) wa.enqueue(j.to, j.text, j.label);
    return { ok: true, queued: (list || []).length };
});

/* ============ PLANS (Paket PPPoE) ============ */
ipcMain.handle('plans:list', () => {
    const d = openDatabase();
    return d.prepare(`
        SELECT p.*, b.name_bw, COALESCE(b.rate_down, 0) AS rate_down, COALESCE(b.rate_up, 0) AS rate_up,
            COALESCE(b.rate_down_unit, 'Mbps') AS rate_down_unit, COALESCE(b.rate_up_unit, 'Mbps') AS rate_up_unit,
            COALESCE(pp.pool_name, '') AS pool_name,
            COALESCE(bp.pool_name, '') AS block_pool_name,
            (SELECT COUNT(*) FROM transactions t WHERE t.plan_id = p.id) AS used_count
        FROM plans p
        LEFT JOIN bandwidths b ON b.id = p.id_bw
        LEFT JOIN pools pp ON pp.id = p.id_pool
        LEFT JOIN pools bp ON bp.id = p.block_pool
        ORDER BY p.name_plan
    `).all();
});

ipcMain.handle('plans:save', (e, x) => {
    const d = openDatabase();
    if (x.id) {
        d.prepare(`UPDATE plans SET name_plan = ?, id_bw = ?, id_pool = ?, price = ?, price_old = ?, validity = ?,
            validity_unit = ?, routers = ?, enabled = ?, prepaid = ?, plan_type = ?, expired_date = ?, plan_expired = ?, device = ?, block_pool = ?
            WHERE id = ?`)
            .run(x.name_plan, Number(x.id_bw) || 0, Number(x.id_pool) || 0, x.price, x.price_old || '',
                x.validity, x.validity_unit, x.routers || '', x.enabled ? 1 : 0,
                x.prepaid || 'yes', x.plan_type || 'Personal', Number(x.expired_date) || 20,
                Number(x.plan_expired) || 0, x.device || '', Number(x.block_pool) || 0, x.id);
    } else {
        const r = d.prepare(`INSERT INTO plans (name_plan, type, id_bw, id_pool, price, price_old, validity, validity_unit, routers, enabled, prepaid, plan_type, expired_date, plan_expired, device, block_pool)
            VALUES (?, 'PPPOE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(x.name_plan, Number(x.id_bw) || 0, Number(x.id_pool) || 0, x.price, x.price_old || '',
                x.validity, x.validity_unit, x.routers || '', x.enabled ? 1 : 0,
                x.prepaid || 'yes', x.plan_type || 'Personal', Number(x.expired_date) || 20,
                Number(x.plan_expired) || 0, x.device || '', Number(x.block_pool) || 0);
        return { id: Number(r.lastInsertRowid) };
    }
    return { ok: true };
});

ipcMain.handle('plans:delete', (e, id) => {
    const d = openDatabase();
    const used = d.prepare('SELECT COUNT(*) AS c FROM transactions WHERE plan_id = ?').get(id).c;
    if (used > 0) return { ok: false, error: 'Paket sudah dipakai di ' + used + ' transaksi — matikan lewat opsi Enabled saja' };
    d.prepare('DELETE FROM plans WHERE id = ?').run(id);
    return { ok: true };
});

/* ============ BANDWIDTHS ============ */
ipcMain.handle('bandwidths:list', () => openDatabase().prepare(`
    SELECT b.*, (SELECT COUNT(*) FROM plans WHERE id_bw = b.id) AS used_count
    FROM bandwidths b ORDER BY b.name_bw
`).all());

ipcMain.handle('bandwidths:generate', (e, list) => {
    const d = openDatabase();
    const ins = d.prepare('INSERT INTO bandwidths (name_bw, rate_down, rate_down_unit, rate_up, rate_up_unit, burst) VALUES (?,?,?,?,?,?)');
    let created = 0, skipped = 0;
    for (const item of (list || [])) {
        if (!item.name_bw || !item.rate_down) { skipped++; continue; }
        if (d.prepare('SELECT id FROM bandwidths WHERE name_bw = ?').get(item.name_bw)) { skipped++; continue; }
        ins.run(item.name_bw, item.rate_down, item.rate_down_unit || 'Mbps', item.rate_up || item.rate_down, item.rate_up_unit || item.rate_down_unit || 'Mbps', item.burst || '');
        created++;
    }
    return { ok: true, created, skipped };
});

ipcMain.handle('bandwidths:save', (e, x) => {
    const d = openDatabase();
    if (x.id) {
        d.prepare('UPDATE bandwidths SET name_bw = ?, rate_down = ?, rate_down_unit = ?, rate_up = ?, rate_up_unit = ?, burst = ? WHERE id = ?')
            .run(x.name_bw, x.rate_down, x.rate_down_unit, x.rate_up, x.rate_up_unit, x.burst || '', x.id);
    } else {
        const r = d.prepare('INSERT INTO bandwidths (name_bw, rate_down, rate_down_unit, rate_up, rate_up_unit, burst) VALUES (?,?,?,?,?,?)')
            .run(x.name_bw, x.rate_down, x.rate_down_unit, x.rate_up, x.rate_up_unit, x.burst || '');
        return { id: Number(r.lastInsertRowid) };
    }
    return { ok: true };
});

ipcMain.handle('bandwidths:delete', (e, id) => {
    const d = openDatabase();
    const used = d.prepare('SELECT COUNT(*) AS c FROM plans WHERE id_bw = ?').get(id).c;
    if (used > 0) return { ok: false, error: 'Bandwidth dipakai oleh ' + used + ' paket' };
    d.prepare('DELETE FROM bandwidths WHERE id = ?').run(id);
    return { ok: true };
});

/* ============ ROUTERS ============ */
ipcMain.handle('routers:list', async (e) => {
    const d = openDatabase();
    // password TIDAK dikirim ke renderer — koneksi tetap bisa karena
    // rosRun/rtSessionStart mendekripsi dari kolom terenkripsi sendiri.
    const routers = d.prepare('SELECT * FROM routers ORDER BY name').all().map((r) => {
        const copy = Object.assign({}, r);
        delete copy.password;
        return copy;
    });
    const upd = d.prepare('UPDATE routers SET status = ? WHERE id = ?');
    // balas LANGSUNG dengan status tersimpan — halaman tidak pernah kosong;
    // cek live berjalan di latar belakang dan dikirim lewat event routers:live
    (async () => {
        for (const r of routers) {
            try {
                const live = await rosLive(r, 6000, 20000);
                r.live = live;
                r.status = live.online ? 'Online' : 'Offline';
                upd.run(r.status, r.id);
                if (!e.sender.isDestroyed()) e.sender.send('routers:live', { id: r.id, live, status: r.status });
            } catch (_) {}
        }
    })();
    return routers;
});

ipcMain.handle('routers:save', (e, x) => {
    const d = openDatabase();
    if (x.id) {
        if (x.password) {
            const e2 = encryptRouterPassword(x.password);
            d.prepare("UPDATE routers SET name = ?, ip_address = ?, api_port = ?, username = ?, status = ?, password_encrypted = ?, encryption_iv = ?, encryption_tag = ?, password = '' WHERE id = ?")
                .run(x.name, x.ip_address, Number(x.api_port) || 8728, x.username, x.status, e2.enc, e2.iv, e2.tag, x.id);
        } else {
            // password kosong = tidak diubah
            d.prepare('UPDATE routers SET name = ?, ip_address = ?, api_port = ?, username = ?, status = ? WHERE id = ?')
                .run(x.name, x.ip_address, Number(x.api_port) || 8728, x.username, x.status, x.id);
        }
        return { ok: true };
    }
    if (!x.password) return { ok: false, error: 'Password wajib diisi untuk router baru.' };
    const e3 = encryptRouterPassword(x.password);
    const r = d.prepare("INSERT INTO routers (name, ip_address, api_port, username, status, password_encrypted, encryption_iv, encryption_tag, password) VALUES (?,?,?,?,?,?,?,?, '')")
        .run(x.name, x.ip_address, Number(x.api_port) || 8728, x.username, x.status, e3.enc, e3.iv, e3.tag);
    return { id: Number(r.lastInsertRowid) };
});

ipcMain.handle('routers:test', async (e, x) => {
    // form edit dengan password kosong = uji dengan password tersimpan (dekripsi)
    let password = x.password;
    if (!password && x.id) {
        const row = openDatabase().prepare('SELECT * FROM routers WHERE id = ?').get(Number(x.id));
        if (row) password = decryptRouterPassword(row);
    }
    const live = await rosLive({ ip_address: x.ip, api_port: x.port, username: x.username, password }, 6000);
    if (!live.online) return { ok: false, error: live.error || 'Tidak dapat terhubung' };
    return { ok: true, version: live.version, board: live.board, uptime: live.uptime };
});


ipcMain.handle('routers:delete', (e, id) => {
    const d = openDatabase();
    const r = d.prepare('SELECT name FROM routers WHERE id = ?').get(id);
    if (!r) return { ok: false };
    const used = d.prepare('SELECT COUNT(*) AS c FROM plans WHERE routers = ?').get(r.name).c;
    if (used > 0) return { ok: false, error: 'Router dipakai oleh ' + used + ' paket' };
    d.prepare('DELETE FROM routers WHERE id = ?').run(id);
    return { ok: true };
});

/* ============ POOLS ============ */
ipcMain.handle('pools:list', () => openDatabase().prepare('SELECT * FROM pools ORDER BY pool_name').all());

ipcMain.handle('pools:save', (e, x) => {
    const d = openDatabase();
    if (x.id) {
        d.prepare('UPDATE pools SET pool_name = ?, range_ip = ?, routers = ? WHERE id = ?')
            .run(x.pool_name, x.range_ip, x.routers, x.id);
    } else {
        const r = d.prepare('INSERT INTO pools (pool_name, range_ip, routers) VALUES (?,?,?)')
            .run(x.pool_name, x.range_ip, x.routers);
        return { id: Number(r.lastInsertRowid) };
    }
    return { ok: true };
});

ipcMain.handle('pools:delete', (e, id) => {
    openDatabase().prepare('DELETE FROM pools WHERE id = ?').run(id);
    return { ok: true };
});

/* ============ TRANSACTIONS / RECHARGES ============ */
ipcMain.handle('transactions:create', async (e, x) => {
    const d = openDatabase();
    const cust = d.prepare('SELECT * FROM customers WHERE id = ?').get(x.customer_id);
    const plan = d.prepare('SELECT * FROM plans WHERE id = ?').get(x.plan_id);
    if (!cust || !plan) return { ok: false, error: 'Pelanggan atau paket tidak ditemukan' };
    const today = new Date().toISOString().slice(0, 10);
    let expiration = addDays(today, Number(plan.validity) || 30, plan.validity_unit);
    // Bulanan / Period: jatuh tempo mengikuti tanggal tagihan paket (mis. tgl 20/25)
    if ((plan.validity_unit === 'Months' || plan.validity_unit === 'Period') && Number(plan.expired_date) >= 1 && Number(plan.expired_date) <= 28) {
        const d = new Date(expiration + 'T00:00:00');
        const snap = (y, m) => {
            const maxDay = new Date(y, m + 1, 0).getDate();
            return `${y}-${String(m + 1).padStart(2, '0')}-${String(Math.min(Number(plan.expired_date), maxDay)).padStart(2, '0')}`;
        };
        let y = d.getFullYear(), m = d.getMonth();
        expiration = snap(y, m);
        if (expiration <= today) {
            const n = new Date(y, m + 2, 1);
            expiration = snap(n.getFullYear(), n.getMonth());
        }
    }
    const invoice = genInvoice();
    const paid = !!x.is_paid;
    d.prepare(`
        INSERT INTO transactions (invoice, username, customer_id, plan_id, plan_name, price, recharged_on, expiration, method, type, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PPPOE', ?)
    `).run(invoice, cust.pppoe_username || cust.username, cust.id, plan.id, plan.name_plan, plan.price, today, expiration, x.method || 'Cash', paid ? 'paid' : 'unpaid');
    if (!paid) {
        const bulan = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'][new Date().getMonth()];
        d.prepare(`INSERT INTO debts (customer_id, description, amount, status, due_date, invoice) VALUES (?, ?, ?, 'unpaid', ?, ?)`)
            .run(cust.id, 'Tagihan ' + bulan + ' ' + new Date().getFullYear() + ' - ' + plan.name_plan, plan.price, expiration, invoice);
    }

    // isi ulang terbayar + paket Mikrotik → singkronkan profil PPPoE di router:
    // keluar dari profil Blokir, kembali ke profil paket, putus sesi agar reconnect
    let routerSync = null;
    if (paid && (plan.device || '').includes('Mikrotik')) {
        const router = d.prepare('SELECT * FROM routers WHERE name = ?').get(plan.routers || '');
        if (router && router.ip_address) {
            const user = cust.pppoe_username || cust.username;
            try {
                const found = await rosRun(router, [['/ppp/secret/print', '?name=' + user]], 8000, 30000);
                const secret = (found[0] || [])[0];
                if (secret && secret['.id']) {
                    const cmds = [['/ppp/secret/set', '=.id=' + secret['.id'], '=profile=' + plan.name_plan]];
                    const act = await rosRun(router, [['/ppp/active/print', '?name=' + user]], 8000, 30000);
                    const ses = (act[0] || [])[0];
                    if (ses && ses['.id']) cmds.push(['/ppp/active/remove', '=.id=' + ses['.id']]);
                    await rosRun(router, cmds, 8000, 45000);
                    routerSync = 'Profil PPPoE "' + user + '" di router diset ke "' + plan.name_plan + '"' + (ses ? ', sesi aktif diputus agar reconnect' : '');
                } else {
                    routerSync = 'Peringatan: PPPoE secret "' + user + '" tidak ditemukan di router — atur profil manual di Winbox';
                }
            } catch (err) {
                routerSync = 'Gagal sinkron router: ' + err.message + ' — atur profil manual di Winbox bila perlu';
            }
        }
    }
    // konfirmasi isi ulang otomatis via WA (bayar cash/lunas) — jika pelanggan punya nomor
    try {
        if (paid && cfgWaReceiptOn(d)) {
            const num = waNormNumber(cust.phonenumber);
            if (num.length >= 9) {
                const cfgR = waGetConfig(d);
                const teks = waRenderTemplate(cfgR.wa_template_receipt, {
                    nama: cust.fullname, paket: plan.name_plan,
                    jumlah: Number(plan.price).toLocaleString('id-ID'),
                    kedaluwarsa: waFormatDate(expiration),
                    metode: x.method || 'Cash', isp: cfgR.isp
                });
                wa.enqueue(num, teks, cust.fullname);
                routerSync = (routerSync ? routerSync + ' ' : '') + 'Konfirmasi WA dikirim ke pelanggan.';
            }
        }
    } catch (_) {}

    return { ok: true, invoice, expiration, router_sync: routerSync };
});

ipcMain.handle('transactions:list', (e, opt) => {
    const d = openDatabase();
    opt = opt || {};
    let sql = `
        SELECT t.*, c.fullname FROM transactions t
        LEFT JOIN customers c ON c.id = t.customer_id
    `;
    const params = [];
    const where = [];
    if (opt.status === 'active') where.push("t.expiration >= date('now','localtime')");
    if (opt.from) { where.push('t.recharged_on >= ?'); params.push(opt.from); }
    if (opt.to) { where.push('t.recharged_on <= ?'); params.push(opt.to); }
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    sql += ' ORDER BY t.recharged_on DESC, t.id DESC';
    if (opt.limit) { sql += ' LIMIT ?'; params.push(opt.limit); }
    return d.prepare(sql).all(...params);
});

ipcMain.handle('transactions:summary', (e, opt) => {
    const d = openDatabase();
    opt = opt || {};
    let sql = "SELECT COALESCE(SUM(price),0) AS total, COUNT(*) AS cnt FROM transactions WHERE status = 'paid'";
    const params = [];
    if (opt.from) { sql += ' AND recharged_on >= ?'; params.push(opt.from); }
    if (opt.to) { sql += ' AND recharged_on <= ?'; params.push(opt.to); }
    return d.prepare(sql).get(...params);
});

/* ============ SETTINGS ============ */
ipcMain.handle('settings:get', () => {
    const d = openDatabase();
    const rows = d.prepare('SELECT key, value FROM appconfig').all();
    const cfg = {};
    rows.forEach(r => cfg[r.key] = r.value);
    return cfg;
});

ipcMain.handle('settings:save', (e, obj) => {
    const d = openDatabase();
    const up = d.prepare('INSERT INTO appconfig (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    Object.entries(obj).forEach(([k, v]) => up.run(k, String(v)));
    return { ok: true };
});

/* ============ ROUTEROS API CLIENT (murni JS, port 8728, v6 & v7) ============ */
function rosEncodeLength(len) {
    if (len < 0x80) return [len];
    if (len < 0x4000) { len |= 0x8000; return [(len >> 8) & 0xFF, len & 0xFF]; }
    if (len < 0x200000) { len |= 0xC00000; return [(len >> 16) & 0xFF, (len >> 8) & 0xFF, len & 0xFF]; }
    if (len < 0x10000000) { len |= 0xE0000000; return [(len >> 24) & 0xFF, (len >> 16) & 0xFF, (len >> 8) & 0xFF, len & 0xFF]; }
    return [0xF0, (len >> 24) & 0xFF, (len >> 16) & 0xFF, (len >> 8) & 0xFF, len & 0xFF];
}

function rosEncodeSentence(words) {
    const chunks = [];
    for (const w of words) {
        const data = Buffer.from(w, 'utf8');
        chunks.push(Buffer.from(rosEncodeLength(data.length)));
        chunks.push(data);
    }
    chunks.push(Buffer.from([0]));
    return Buffer.concat(chunks);
}

function rosApiRequest({ host, port = 8728, user, pass, sentences, timeout = 12000 }) {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection({ host, port });
        let buffer = Buffer.alloc(0);
        const collected = [];
        let settled = false;
        let sockErr = null;

        const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            if (err || sockErr) reject(new Error(err || ('Koneksi gagal: ' + sockErr)));
            else resolve(collected);
        };

        const timer = setTimeout(() =>
            finish('Timeout — router tidak merespons (cek IP / port ' + port + ' / firewall)'), timeout);

        socket.on('close', () => {
            if (!settled) finish('Koneksi ditutup sebelum selesai');
        });

        const parseSentence = (words) => {
            const type = words[0];
            const row = {};
            for (const w of words.slice(1)) {
                if (w.startsWith('=')) {
                    const idx = w.indexOf('=', 1);
                    if (idx > 0) row[w.slice(1, idx)] = w.slice(idx + 1);
                }
            }
            collected.push({ type, row, words });
        };

        socket.on('connect', () => {
            socket.write(rosEncodeSentence(['/login', '=name=' + (user || ''), '=password=' + (pass || '')]));
        });

        const sentenceWords = [];
        let loggedIn = false;

        function processSentenceQueue() {
            const words = sentenceWords.splice(0);
            parseSentence(words);
            const last = collected[collected.length - 1];

            if (!loggedIn) {
                if (last.type === '!trap') return finish('LOGIN_FAIL: ' + (last.row.message || 'Login gagal'));
                if (last.type === '!done') {
                    if (last.row.ret) {
                        // RouterOS lama (≤6.42): challenge-response MD5
                        const md5 = crypto.createHash('md5').update(pass + last.row.ret, 'binary').digest('hex');
                        socket.write(rosEncodeSentence(['/login', '=name=' + (user || ''), '=response=00' + md5]));
                        return;
                    }
                    loggedIn = true;
                    collected.length = 0; // buang hasil login, mulai fase perintah
                    socket.write(rosEncodeSentence(sentences[0]));
                }
                return;
            }

            // fase perintah: kirim sentence berikutnya saat !done
            if (last.type === '!trap') return finish(last.row.message || 'Perintah gagal');
            if (last.type === '!done') {
                if (sentences.length > 1) {
                    sentences.shift();
                    socket.write(rosEncodeSentence(sentences[0]));
                    return;
                }
                return finish(null);
            }
            // !re — baris data, tunggu word berikutnya
        }

        socket.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            for (;;) {
                if (buffer.length === 0) break;
                // baca 1 word (length-prefixed)
                let len = 0, offset = 0, first = buffer[offset];
                if (first < 0x80) { len = first; offset = 1; }
                else if ((first & 0xC0) === 0x80) { len = ((first & 0x3F) << 8) | buffer[offset + 1]; offset = 2; }
                else if ((first & 0xE0) === 0xC0) { len = ((first & 0x1F) << 16) | (buffer[offset + 1] << 8) | buffer[offset + 2]; offset = 3; }
                else if ((first & 0xF0) === 0xE0) { len = ((first & 0x0F) << 24) | (buffer[offset + 1] << 16) | (buffer[offset + 2] << 8) | buffer[offset + 3]; offset = 4; }
                else { len = (buffer[offset + 1] << 24) | (buffer[offset + 2] << 16) | (buffer[offset + 3] << 8) | buffer[offset + 4]; offset = 5; }
                if (buffer.length < offset + len) return;
                const word = len === 0 ? '' : buffer.slice(offset, offset + len).toString('utf8');
                buffer = buffer.slice(offset + len);

                if (word === '') {
                    // akhir sentence — proses, lalu LANJUTKAN sisa buffer
                    // (balasan '!re' + '!done' sering datang dalam satu chunk TCP)
                    processSentenceQueue();
                    if (settled) return;
                    continue;
                }
                sentenceWords.push(word);
            }
        });

        socket.on('error', (e) => {
            sockErr = e.message;
            finish('Koneksi gagal: ' + e.message);
        });
    });
}

/* ===== Realtime monitor: SATU koneksi API persisten, poll ringan tiap 2 dtk =====
   Tidak memberatkan Mikrotik (proplist kecil) dan aman untuk tunnel — tidak ada
   login berulang yang memicu limit koneksi. Renderer memulai/berhenti via IPC. */
const rtSessions = new Map(); // routerId -> state

function rtStop(routerId) {
    const s = rtSessions.get(routerId);
    if (s) {
        s.closed = true;
        if (s.timer) clearInterval(s.timer);
        if (s.reconnect) clearTimeout(s.reconnect);
        if (s.socket) s.socket.destroy();
        rtSessions.delete(routerId);
    }
}

function rtSessionStart(router, wc, routerId) {
    rtStop(routerId);
    const state = { closed: false, routerId, ourBoard: null, socket: null, buffer: Buffer.alloc(0), words: [], loggedIn: false, round: null, roundIx: 0, pollCount: 0, lastSessions: null, timer: null, reconnect: null, lastDb: null };
    rtSessions.set(routerId, state);

    const sendRT = (payload) => {
        if (payload.online && payload.interfaces) {
            try { accumulateUsage(payload.interfaces); } catch (err) { console.error('usage:', err.message); }
        }
        try { if (!wc.isDestroyed()) wc.send('router:rt', payload); }
        catch (_) { rtStop(routerId); } // window ditutup — hentikan sesi
    };

    const connect = () => {
        if (state.closed) return;
        state.loggedIn = false; state.round = null; state.roundIx = 0; state.wrong = false;
        state.connectAt = Date.now();
        state.lastDataAt = Date.now();
        state.buffer = Buffer.alloc(0); state.words = [];
        const s = net.createConnection({ host: router.ip_address, port: router.api_port || 8728 });
        state.socket = s;
        s.on('connect', () => s.write(rosEncodeSentence(['/login', '=name=' + (router.username || ''), '=password=' + decryptRouterPassword(router)])));
        s.on('data', (c) => { state.lastDataAt = Date.now(); state.buffer = Buffer.concat([state.buffer, c]); rtParse(state, sendRT); });
        s.on('error', () => {});
        s.on('close', () => {
            if (state.closed) return;
            sendRT({ online: false });
            try { openDatabase().prepare('UPDATE routers SET status = ? WHERE id = ?').run('Offline', state.routerId); state.lastDb = 'Offline'; } catch (_) {}
            state.reconnect = setTimeout(() => connect(), 8000); // sopan untuk tunnel & limit koneksi
        });

        // poll RINGAN tiap 2 dtk (interface + CPU saja); hitung sesi PPPoE tiap poll ke-5 (10 dtk)
        // — respons kecil = cepat lewat tunnel & nyaris tanpa beban Mikrotik
        if (state.timer) clearInterval(state.timer);
        state.timer = setInterval(() => {
            if (state.closed || !state.socket || state.socket.destroyed) return;
            if (!state.loggedIn) {
                // penjaga login: TCP hidup tapi tunnel BENAR-BENAR diam (tidak ada byte
                // sama sekali >15 dtk) = half-open → paksa tutup; close → reconnect otomatis.
                // Data yang lambat tapi mengalir (tunnel lelet) TIDAK diputus.
                if (Date.now() - state.lastDataAt > 15000) { try { state.socket.destroy(); } catch (_) {} }
                return;
            }
            if (state.round) {
                // penjaga ronde: ronde berjalan tapi tunnel diam total (tidak ada byte)
                // >12 dtk = half-open → paksa tutup. Ronde lambat yang masih mengalir
                // data dibiarkan selesai (tunnel kadang butuh 10-20 dtk).
                if (Date.now() - state.lastDataAt > 12000) { try { state.socket.destroy(); } catch (_) {} }
                return;
            }
            state.pollCount++;
            state.round = [
                { sentences: ['/interface/print', '=.proplist=name,running,rx-byte,tx-byte'], rows: [] },
                { sentences: ['/system/resource/print', '=.proplist=cpu-load,version,board-name,uptime,total-memory,free-memory'], rows: [] }
            ];
            if (state.pollCount % 5 === 0) state.round.push({ sentences: ['/ppp/active/print', '=.proplist=.id'], rows: [] });
            state.roundIx = 0;
            state.roundStart = Date.now();
            state.socket.write(rosEncodeSentence(state.round[0].sentences));
        }, 2000);
    };
    connect();
}

function rtRow(rowWords) {
    const o = {};
    for (const w of rowWords.slice(1)) {
        if (w.startsWith('=')) { const i = w.indexOf('=', 1); if (i > 0) o[w.slice(1, i)] = w.slice(i + 1); }
    }
    return o;
}

function rtParse(state, sendRT) {
    for (;;) {
        if (!state.buffer.length) break;
        let len = 0, off = 0;
        const f = state.buffer[0];
        if (f < 0x80) { len = f; off = 1; }
        else if ((f & 0xC0) === 0x80) { len = ((f & 0x3F) << 8) | state.buffer[1]; off = 2; }
        else if ((f & 0xE0) === 0xC0) { len = ((f & 0x1F) << 16) | (state.buffer[1] << 8) | state.buffer[2]; off = 3; }
        else if ((f & 0xF0) === 0xE0) { len = ((f & 0x0F) << 24) | (state.buffer[1] << 16) | (state.buffer[2] << 8) | state.buffer[3]; off = 4; }
        else { len = (state.buffer[1] << 24) | (state.buffer[2] << 16) | (state.buffer[3] << 8) | state.buffer[4]; off = 5; }
        if (state.buffer.length < off + len) return;
        const word = len === 0 ? '' : state.buffer.slice(off, off + len).toString('utf8');
        state.buffer = state.buffer.slice(off + len);
        if (word === '') {
            const t = state.words[0] || '';
            if (!state.loggedIn) {
                if (t === '!trap' || t === '!fatal') { console.log('[rt] login ditolak — tunnel salah-forwarding, coba lagi'); state.socket.destroy(); return; } // close → reconnect
                if (t === '!done') { state.loggedIn = true; console.log('[rt] login OK (router ' + state.routerId + ')'); }
            } else if (t === '!trap' || t === '!fatal') {
                state.socket.destroy(); return; // salah-tujuan tunnel → reconnect
            } else if (t === '!re') {
                // klasifikasi berdasarkan ISI baris — kebal salah urutan antar grup
                const row = rtRow(state.words);
                const g = state.round && state.round[state.roundIx];
                if (g) {
                    if (row['rx-byte'] !== undefined) g.rows.push({ kind: 'iface', row });
                    else if (row['cpu-load'] !== undefined) g.rows.push({ kind: 'sys', row });
                    else g.rows.push({ kind: 'ppp', row });
                }
            } else if (t === '!done') {
                if (state.round) {
                    state.roundIx++;
                    const next = state.round[state.roundIx];
                    if (next) {
                        state.socket.write(rosEncodeSentence(next.sentences));
                    } else {
                        // semua grup dalam round lunas → emit
                        const ifaceRows = [], pppRows = [];
                        let sys = null;
                        for (const g of state.round) for (const it of g.rows) {
                            if (it.kind === 'iface') ifaceRows.push(it.row);
                            else if (it.kind === 'sys') sys = it.row;
                            else pppRows.push(it.row);
                        }
                        state.round = null; state.roundIx = 0;
                        if (sys && sys.version) {
                        // pelajari board router kita di poll pertama; kalau berubah → tunnel
                        // meneruskan ke router lain — JANGAN catat/tampilkan datanya, tapi
                        // JANGAN memutus koneksi: lewati ronde ini dan terus poll di koneksi
                        // yang sama. Saat tunnel kembali mengarah ke router kita, ronde
                        // berikutnya langsung sehat tanpa menunggu reconnect.
                        if (!state.ourBoard) state.ourBoard = sys['board-name'] || '';
                        if (sys['board-name'] !== state.ourBoard) {
                            if (!state.wrong) {
                                state.wrong = true;
                                console.log('[rt] SALAH TUJUAN — board ' + (sys['board-name'] || '?') + ', data diabaikan');
                                sendRT({ online: false, wrong: true });
                            }
                            return;
                        }
                        if (state.wrong) { state.wrong = false; console.log('[rt] tunnel kembali benar — aliran lanjut'); }
                            if (pppRows.length) state.lastSessions = pppRows.length;
                            try { openDatabase().prepare('UPDATE routers SET status = ? WHERE id = ?').run('Online', state.routerId); state.lastDb = 'Online'; } catch (_) {}
                            if (!state.healthyLogged) {
                                state.healthyLogged = true;
                                console.log('[rt] aliran sehat: ' + (sys.version || '?') + ' / ' + (sys['board-name'] || '?') + ' / uptime=' + JSON.stringify(sys.uptime || ''));
                            }
                            sendRT({
                                online: true,
                                cpuLoad: sys['cpu-load'] || '0',
                                version: sys.version || '', board: sys['board-name'] || '', uptime: sys.uptime || '',
                                memFree: sys['free-memory'] || '', memTotal: sys['total-memory'] || '',
                                sessions: state.lastSessions != null ? state.lastSessions : 0,
                                interfaces: ifaceRows.map(i => ({
                                    name: i.name || '', type: i.type || '', running: i.running === 'true',
                                    rx: Number(i['rx-byte'] || 0), tx: Number(i['tx-byte'] || 0)
                                }))
                            });
                        }
                    }
                }
            }
            state.words = [];
            if (state.closed) return;
            continue;
        }
        state.words.push(word);
    }
}

ipcMain.handle('router:rt:start', (e, routerId) => {
    const d = openDatabase();
    const router = d.prepare('SELECT * FROM routers WHERE id = ?').get(routerId);
    if (!router) return { ok: false, error: 'Router tidak ditemukan' };
    rtSessionStart(router, e.sender, routerId);
    return { ok: true };
});

ipcMain.handle('router:rt:stop', (e, routerId) => {
    rtStop(routerId);
    return { ok: true };
});

/* ===== Realtime monitor END ===== */

/* akumulasi pemakaian: delta counter interface <pppoe-user> → tabel hari & bulan.
   kumulatif: sesi putus/matai lampu tidak menghapus catatan; counter reset (reboot) → delta 0 */
function accumulateUsage(ifaces) {
    const d = openDatabase();
    const now = new Date();
    const day = new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const ts = now.toISOString();
    const getSt = d.prepare('SELECT rx_last, tx_last FROM usage_state WHERE username = ?');
    const setSt = d.prepare('INSERT INTO usage_state (username, rx_last, tx_last, ts) VALUES (?,?,?,?) ON CONFLICT(username) DO UPDATE SET rx_last = excluded.rx_last, tx_last = excluded.tx_last, ts = excluded.ts');
    const upDay = d.prepare('INSERT INTO usage_daily (username, day, rx, tx) VALUES (?,?,?,?) ON CONFLICT(username, day) DO UPDATE SET rx = rx + excluded.rx, tx = tx + excluded.tx');
    const upMon = d.prepare('INSERT INTO usage_monthly (username, month, rx, tx) VALUES (?,?,?,?) ON CONFLICT(username, month) DO UPDATE SET rx = rx + excluded.rx, tx = tx + excluded.tx');
    for (const i of ifaces) {
        const m = /^<pppoe-(.+)>$/.exec(i.name || '');
        if (!m) continue;
        const user = m[1];
        const st = getSt.get(user);
        if (!st) { setSt.run(user, i.rx, i.tx, ts); continue; } // sampel pertama: baseline saja
        let dRx = i.rx - st.rx_last, dTx = i.tx - st.tx_last;
        if (dRx < 0) dRx = 0; // counter reset (router reboot) — jangan dihitung
        if (dTx < 0) dTx = 0;
        if (dRx || dTx) { upDay.run(user, day, dRx, dTx); upMon.run(user, month, dRx, dTx); }
        setSt.run(user, i.rx, i.tx, ts);
    }
}

ipcMain.handle('usage:get', (e, username) => {
    const d = openDatabase();
    const now = new Date();
    const day = new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const since = new Date(now - 29 * 86400000).toISOString().slice(0, 10);
    const daily = d.prepare('SELECT day, rx, tx FROM usage_daily WHERE username = ? AND day >= ? ORDER BY day').all(username, since);
    const monthly = d.prepare('SELECT month, rx, tx FROM usage_monthly WHERE username = ? ORDER BY month DESC LIMIT 12').all(username);
    const today = d.prepare('SELECT rx, tx FROM usage_daily WHERE username = ? AND day = ?').get(username, day) || { rx: 0, tx: 0 };
    const mon = d.prepare('SELECT rx, tx FROM usage_monthly WHERE username = ? AND month = ?').get(username, month) || { rx: 0, tx: 0 };
    return { ok: true, today, month: mon, daily, monthly };
});

/* akumulasi pemakaian END */

/* Antrian serial PER ROUTER: tunnel/API router sering menolak koneksi paralel,
   tapi router berbeda = endpoint berbeda, jadi tidak perlu saling menunggu */
const rosQueues = new Map();
function rosQueued(key, fn) {
    const q = rosQueues.get(key) || Promise.resolve();
    const p = q.then(fn, fn);
    rosQueues.set(key, p.catch(() => {}));
    return p;
}

async function rosRun(router, sentences, timeout, budgetMs = 90000) {
    return rosQueued(router.ip_address + ':' + (router.api_port || 8728), async () => {
        // tunnel (mis. tunnel.id) memutar backend: fase baik ~12 detik tiap siklus ±60 detik.
        // retry harus melintasi sekurang-kurangnya satu siklus penuh, bukan cuma 6x backoff.
        const deadline = Date.now() + budgetMs;
        for (;;) {
            try {
                const collected = await rosApiRequest({
                    host: router.ip_address,
                    port: router.api_port || 8728,
                    user: router.username || '',
                    pass: decryptRouterPassword(router),
                    sentences,
                    timeout
                });
                const groups = [];
                let cur = [];
                for (const item of collected) {
                    if (item.type === '!re') cur.push(item.row);
                    else if (item.type === '!done') { groups.push(cur); cur = []; }
                }
                if (cur.length) groups.push(cur);
                return groups;
            } catch (err) {
                const msg = String(err.message || err);
                // gagal sementara (login ditolak saat fase buruk / koneksi putus) → coba lagi
                // server tunnel membatasi koneksi beruntun — jeda 8 detik agar tidak menumpuk
                const transient = /LOGIN_FAIL|Timeout|ditutup|di-reset|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|getaddrinfo/i.test(msg);
                if (!transient || Date.now() + 8000 > deadline) throw err;
                await new Promise(r => setTimeout(r, 8000));
            }
        }
    });
}

async function rosLive(router, timeout = 12000, budgetMs = 90000) {
    // budgetMs = total waktu mencoba; harus cukup untuk melintasi satu siklus flap (±60-90 detik).
    // Untuk cek status list, panggil dengan budget kecil agar tetap responsif.
    try {
        const groups = await rosRun(router, [['/system/resource/print'], ['/ppp/active/print'], ['/interface/print']], timeout, budgetMs);
        const res = (groups[0] || [])[0] || {};
        const act = groups[1] || [];
        const ifaces = (groups[2] || []).map(i => ({
            name: i.name || '', type: i.type || '', running: i.running === 'true',
            rx: Number(i['rx-byte'] || 0), tx: Number(i['tx-byte'] || 0)
        }));
        return {
            online: true,
            version: res.version || '', board: res['board-name'] || '', uptime: res.uptime || '',
            cpuLoad: res['cpu-load'] || '', memFree: res['free-memory'] || '', memTotal: res['total-memory'] || '', sessions: act.length,
            interfaces: ifaces
        };
    } catch (err) {
        let msg = err.message || 'Tidak dapat terhubung';
        if (/LOGIN_FAIL/i.test(msg)) msg = 'Login ditolak — kemungkinan tunnel sedang mengarah ke router lain (flap). Tunggu ±30 detik lalu coba lagi. (' + msg.replace('LOGIN_FAIL: ', '') + ')';
        if (/ECONNRESET/i.test(msg)) msg = 'Koneksi di-reset oleh router/tunnel - coba lagi (kemungkinan tunnel sedang sibuk)';
        return { online: false, error: msg };
    }
}

ipcMain.handle('monitor:list', async (e, routerId) => {
    const d = openDatabase();
    const router = d.prepare('SELECT * FROM routers WHERE id = ?').get(routerId);
    if (!router) return { ok: false, error: 'Router tidak ditemukan' };
    try {
        const groups = await rosRun(router, [['/system/resource/print'], ['/ppp/active/print']]);
        const resource = (groups[0] || [])[0] || {};
        const active = groups[1] || [];
        // pelanggan offline = layanan aktif (expiration >= hari ini) tapi tidak ada
        // di ppp/active; pelanggan Blokir (isolir) dikeluarkan agar daftar bersih.
        const onlineNames = new Set(active.map(r => r.name || ''));
        let blokir = null;
        try {
            const iso = await isolirMap();
            if (iso && iso.ok && iso.map) blokir = new Set(Object.keys(iso.map).filter(k => iso.map[k] === 'Blokir'));
        } catch (_) {}
        const today = new Date().toISOString().slice(0, 10);
        const offline = d.prepare(`
            SELECT c.id, c.fullname, c.phonenumber,
                COALESCE(NULLIF(c.pppoe_username, ''), c.username) AS pppoe_user,
                (SELECT expiration FROM transactions WHERE customer_id = c.id ORDER BY expiration DESC, id DESC LIMIT 1) AS active_until,
                (SELECT plan_name FROM transactions WHERE customer_id = c.id ORDER BY id DESC LIMIT 1) AS active_plan
            FROM customers c
            WHERE c.status = 'Active' AND c.service_type = 'PPPoE'
        `).all().filter((c) => {
            if (!c.active_until || c.active_until < today) return false;
            if (blokir && blokir.has(c.pppoe_user)) return false;
            return !onlineNames.has(c.pppoe_user);
        });
        return {
            ok: true,
            routerName: router.name,
            version: resource.version || '-',
            boardName: resource['board-name'] || '-',
            cpuLoad: resource['cpu-load'] || '0',
            uptime: resource.uptime || '-',
            offline,
            sessions: active.map(r => ({
                id: r['.id'] || '',
                name: r.name || '',
                address: r.address || '',
                callerId: r['caller-id'] || '',
                uptime: r.uptime || '',
                service: r.service || 'pppoe'
            }))
        };
    } catch (err) {
        return { ok: false, error: err.message };
    }
});

/* ============ QUEUE & PROFIL PPPoE ============ */
ipcMain.handle('queues:list', async (e, routerId) => {
    const d = openDatabase();
    const router = d.prepare('SELECT * FROM routers WHERE id = ?').get(Number(routerId) || 0);
    if (!router) return { ok: false, error: 'Router tidak ditemukan' };
    try {
        const groups = await rosRun(router, [['/queue/simple/print'], ['/ppp/profile/print']], 8000, 45800);
        // klasifikasi berdasarkan ISI baris (kebal salah urutan antar grup —
        // pelajaran yang sama dengan rtParse): baris queue punya target/parent/
        // packet-marks; baris profil punya use-encryption/only-one/bridge-learning.
        const queues = [], profiles = [];
        for (const g of groups) {
            for (const row of (g || [])) {
                const isQueue = row.target !== undefined || row.parent !== undefined || row['packet-marks'] !== undefined;
                const isProfile = row['use-encryption'] !== undefined || row['only-one'] !== undefined || row['bridge-learning'] !== undefined;
                if (isQueue) {
                    queues.push({ name: row.name || '', target: row.target || '', maxLimit: row['max-limit'] || '', rate: row.rate || '', bytes: row.bytes || '' });
                } else if (isProfile) {
                    profiles.push({ id: row['.id'] || '', name: row.name || '', rateLimit: row['rate-limit'] || '', remoteAddress: row['remote-address'] || '' });
                }
            }
        }
        return { ok: true, queues, profiles };
    } catch (err) {
        return { ok: false, error: err.message };
    }
});

ipcMain.handle('profiles:setrate', async (e, x) => {
    const d = openDatabase();
    const router = d.prepare('SELECT * FROM routers WHERE id = ?').get(Number(x.router_id) || 0);
    if (!router) return { ok: false, error: 'Router tidak ditemukan' };
    const rate = String(x.rate_limit || '').trim();
    if (!/^\d+(\.\d+)?[KkMmGg]?\/\d+(\.\d+)?[KkMmGg]?$/.test(rate)) {
        return { ok: false, error: 'Format rate-limit salah — pakai naik/turun, cth: 3M/10M' };
    }
    try {
        await rosRun(router, [['/ppp/profile/set', '=.id=' + String(x.dotId), '=rate-limit=' + rate]], 8000, 45000);
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err.message };
    }
});

ipcMain.handle('monitor:disconnect', async (e, x) => {
    const d = openDatabase();
    const router = d.prepare('SELECT * FROM routers WHERE id = ?').get(x.router_id);
    if (!router) return { ok: false, error: 'Router tidak ditemukan' };
    try {
        await rosRun(router, [['/ppp/active/remove', '=.id=' + x.dotId]]);
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err.message };
    }
});

ipcMain.handle('data:import', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
        title: 'Pilih file dump phpNuxBill (.sql)',
        filters: [{ name: 'SQL Dump', extensions: ['sql'] }],
        properties: ['openFile']
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    try {
        const counts = importDump(openDatabase(), r.filePaths[0]);
        return { ok: true, counts, file: r.filePaths[0] };
    } catch (err) {
        return { ok: false, error: err.message };
    }
});

ipcMain.handle('app:info', () => {
    const d = openDatabase();
    const c = (t) => d.prepare('SELECT COUNT(*) AS c FROM ' + t).get().c;
    const dbPath = getDbPath();
    return {
        version: '2.2',
        dbPath,
        dbSize: fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0,
        engine: 'SQLite (node:sqlite)',
        counts: {
            customers: c('customers'),
            plans: c('plans'),
            transactions: c('transactions'),
            routers: c('routers'),
            bandwidths: c('bandwidths'),
            pools: c('pools'),
            activeServices: d.prepare("SELECT COUNT(*) AS c FROM transactions WHERE expiration >= date('now','localtime')").get().c,
            debts: d.prepare("SELECT COUNT(*) AS c FROM debts WHERE status = 'unpaid' AND amount - paid_amount > 0.001").get().c
        }
    };
});

ipcMain.handle('app:open-db-folder', () => {
    shell.showItemInFolder(getDbPath());
    return { ok: true };
});

/* ============ APP ============ */
// backup database (VACUUM INTO dengan parameter binding = aman saat WAL aktif),
// dipakai auto-harian sekaligus tombol "Backup Sekarang" di Pengaturan
function backupNow() {
    const dbPath = getDbPath();
    const dir = path.dirname(dbPath);
    const stamp = new Date();
    const today = stamp.toISOString().slice(0, 10) + '-' + String(stamp.getHours()).padStart(2, '0') + String(stamp.getMinutes()).padStart(2, '0');
    const target = path.join(dir, 'backup-' + today + '.db');
    openDatabase().prepare('VACUUM INTO ?').run(target);
    console.log('[backup] tersimpan: ' + target);
    const files = fs.readdirSync(dir)
        .filter(f => /^backup-\d{4}-\d{2}-\d{2}(-\d{4})?\.db$/.test(f))
        .sort().reverse();
    const daily = files.filter(f => !/-\d{4}\.db$/.test(f));
    const manual = files.filter(f => /-\d{4}\.db$/.test(f));
    for (const f of daily.slice(1)) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) {} }
    for (const f of manual.slice(5)) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) {} }
    return target;
}

function dailyBackup() {
    try {
        const dbPath = getDbPath();
        const dir = path.dirname(dbPath);
        const today = new Date().toISOString().slice(0, 10);
        const target = path.join(dir, 'backup-' + today + '.db');
        if (!fs.existsSync(target)) {
            openDatabase().prepare('VACUUM INTO ?').run(target);
            console.log('[backup] tersimpan: ' + target);
        }
        const files = fs.readdirSync(dir)
            .filter(f => /^backup-\d{4}-\d{2}-\d{2}\.db$/.test(f))
            .sort().reverse();
        for (const f of files.slice(7)) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) {} }
    } catch (err) { console.log('[backup] gagal: ' + err.message); }
}

ipcMain.handle('backup:now', () => {
    try { return { ok: true, path: backupNow() }; }
    catch (err) { return { ok: false, error: err.message }; }
});

app.whenReady().then(() => {
    openDatabase();
    dailyBackup();
    try { waApplyDelay(openDatabase()); } catch (_) {}
    buildMenu();
    createWindow();
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
    // matikan proses bot + Chrome-nya saat aplikasi ditutup (cegah profil nyangkut)
    app.on('before-quit', () => { try { wa.stop(); } catch (_) {} });
    // bot WA auto-konek saat aplikasi dibuka kalau folder sesi (hasil pindaian) sudah ada
    setTimeout(() => {
        try {
            const sessDir = require('path').join(require('path').dirname(getDbPath()), 'wa-session');
            if (require('fs').existsSync(sessDir)) {
                console.log('[wa] auto-konek: sesi tersimpan ditemukan');
                wa.ensureClient();
            }
        } catch (_) {}
    }, 5000);
    // pemantauan pemakaian realtime jalan otomatis sejak aplikasi siap
    // (kumulatif — tetap tercatat walau sesi pelanggan putus / mati lampu)
    setTimeout(() => {
        try {
            const r = openDatabase().prepare('SELECT * FROM routers ORDER BY id LIMIT 1').get();
            if (r && mainWindow && !mainWindow.isDestroyed()) rtSessionStart(r, mainWindow.webContents, r.id);
        } catch (_) {}
    }, 8000);
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});