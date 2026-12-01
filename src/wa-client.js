// WhatsApp bot client (whatsapp-web.js) — sesi tersimpan lokal, pasang sekali via QR.
// Kirim berantrean dengan jeda acak 20-40 dtk antar pesan (mengurangi risiko pemblokiran).
// Library di-load LAZY (saat dipasang pertama) agar boot aplikasi tetap ringan.
const { randomInt } = require('node:crypto');

let Client = null, LocalAuth = null, QRCode = null;
let client = null;
let status = 'idle'; // idle | qr | connecting | ready
let qrData = null;   // data URL QR untuk renderer
let lastNumber = '';
let sessionPath = 'database/wa-session';
let push = () => {}; // pemberitahuan renderer
let hooks = {};      // { onSend({to,label,ok,error}) } — untuk log pengiriman
let pumping = false;
let delayMin = 20000, delayMax = 40000;
let bootAt = 0, bootTries = 0, bootWatch = null;
const queue = [];    // { to (digit), text, label, resolve }

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let log = (m) => console.log('[wa] ' + m);

// cari browser Chromium yang bisa dipakai: cache puppeteer (versi apa pun yang utuh),
// lalu Edge/Chrome bawaan sistem — supaya tidak bergantung pada unduhan puppeteer
function resolveBrowserPath() {
    const fs2 = require('fs');
    const path2 = require('path');
    const candidates = [
        // Chrome/Edge sistem dulu — selalu versi terbaru, halaman WhatsApp Web menuntutnya
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    ];
    try {
        const root = path2.join(process.env.USERPROFILE || '', '.cache', 'puppeteer');
        for (const kind of ['chrome', 'chrome-headless-shell']) {
            const base = path2.join(root, kind);
            for (const d of (fs2.existsSync(base) ? fs2.readdirSync(base) : []).sort().reverse()) {
                candidates.push(path2.join(base, d, 'chrome-win64', kind === 'chrome' ? 'chrome.exe' : 'chrome-headless-shell.exe'));
            }
        }
    } catch (_) {}
    for (const c of candidates) { try { if (fs2.existsSync(c)) return c; } catch (_) {} }
    return null;
}

function init(getWC, sPath, h) {
    if (sPath) sessionPath = sPath;
    if (h) hooks = h;
    push = () => {
        try {
            const wc = getWC && getWC();
            if (wc && !wc.isDestroyed()) wc.send('wa:state', { status, qr: qrData, number: lastNumber, queueLen: queue.length });
        } catch (_) {}
    };
}

// WA Web bangunan ≥ 2.3000.1055852612 mematahkan deteksi kesiapan — kunci versi
// terakhir sebelum bangunan itu (arsip wppconnect-team/wa-version)
const VERSION_PIN = '2.3000.1055837054-alpha';
const VERSION_URL = 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/' + VERSION_PIN + '.html';

// unduh HTML versi pin SEKALI ke disk agar initialize tidak bergantung jaringan
async function seedVersionCache() {
    const fs2 = require('fs'), path2 = require('path');
    const dir = path2.join(sessionPath, '..', 'wwebjs_cache');
    const file = path2.join(dir, VERSION_PIN + '.html');
    if (fs2.existsSync(file)) return dir;
    fs2.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 3; i++) {
        try {
            const r = await fetch(VERSION_URL);
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const html = await r.text();
            if (html.length < 100000) throw new Error('isi tidak wajar (' + html.length + ' B)');
            fs2.writeFileSync(file, html);
            log('versi web terkunci tersimpan (' + Math.round(html.length / 1024) + ' KB)');
            return dir;
        } catch (err) {
            log('unduh versi pin gagal: ' + err.message + ' — coba lagi…');
            await sleep(3000);
        }
    }
    return null;
}

function ensureClient() {
    if (client) return;
    if (!Client) {
        ({ Client, LocalAuth } = require('whatsapp-web.js'));
        QRCode = require('qrcode');
    }
    status = 'connecting';
    push();
    const exePath = resolveBrowserPath();
    if (exePath) log('browser: ' + exePath);
    seedVersionCache().then(cacheDir => {
        if (client) return; // sudah dibuat jalur lain saat unduhan berlangsung
        client = new Client({
            webVersion: VERSION_PIN,
            webVersionCache: cacheDir
                ? { type: 'local', path: cacheDir, strict: true }
                : { type: 'remote', remotePath: VERSION_URL },
            authStrategy: new LocalAuth({ dataPath: sessionPath }),
            puppeteer: {
                headless: true,
                args: ['--no-sandbox', '--disable-dev-shm-usage'],
                executablePath: exePath || undefined
            }
        });
        client.on('qr', async (qr) => {
            log('QR siap — tunggu dipindai');
            status = 'qr';
            try { qrData = await QRCode.toDataURL(qr, { margin: 1, width: 260 }); } catch (_) { qrData = null; }
            push();
        });
        client.on('authenticated', () => { log('terautentikasi'); status = 'connecting'; qrData = null; push(); });
        client.on('ready', () => {
            status = 'ready';
            bootTries = 0;
            try { lastNumber = (client.info && client.info.wid && client.info.wid.user) || ''; } catch (_) {}
            log('siap sebagai +' + lastNumber);
            push();
        });
        client.on('auth_failure', (m) => { log('auth gagal: ' + m); reset(); push(); });
        client.on('disconnected', (reason) => { log('terputus: ' + reason); reset(); push(); });
        // penjaga boot: nyangkut di connecting/qr >2 menit → putus & sambung ulang sendiri
        bootAt = Date.now();
        bootTries++;
        if (bootWatch) clearInterval(bootWatch);
        bootWatch = setInterval(() => {
            if (status === 'ready' || status === 'idle' || !client) { clearInterval(bootWatch); bootWatch = null; return; }
            if (status === 'qr') { bootAt = Date.now(); return; } // menunggu dipindai — wajar lama
            if (Date.now() - bootAt > 120000) {
                clearInterval(bootWatch); bootWatch = null;
                if (bootTries >= 3) { log('boot macet ' + bootTries + 'x — berhenti, coba Pasang manual'); reset(); push(); return; }
                log('boot macet >2 mnt — sambung ulang otomatis (percobaan ' + bootTries + '/3)');
                reset();
                setTimeout(() => ensureClient(), 5000);
            }
        }, 5000);
        client.initialize().catch(err => { log('init gagal: ' + err.message); reset(); push(); });
    }).catch(err => { log('persiapan versi gagal: ' + err.message); reset(); push(); });
}

function reset() {
    try { if (client) client.destroy(); } catch (_) {}
    client = null;
    status = 'idle';
    qrData = null;
}

async function logout() {
    try { if (client) await client.logout(); } catch (_) {}
    reset();
    push();
}

// antrean kirim: satu pesan per waktu, jeda acak 20-40 dtk antar pesan
async function pump() {
    if (pumping) return;
    pumping = true;
    while (queue.length) {
        if (status !== 'ready') { await sleep(2000); continue; }
        const job = queue.shift();
        let result;
        try {
            const nid = await client.getNumberId(job.to);
            if (!nid) throw new Error('nomor tidak terdaftar di WhatsApp');
            await client.sendMessage(nid._serialized, job.text);
            result = { ok: true };
            log('terkirim → ' + job.to + ' (' + (job.label || '') + ')');
        } catch (err) {
            result = { ok: false, error: err.message };
            log('gagal → ' + job.to + ': ' + err.message);
        }
        try { job.resolve(result); } catch (_) {}
        try { if (hooks.onSend) hooks.onSend({ to: job.to, label: job.label, ok: result.ok, error: result.error || '' }); } catch (_) {}
        push();
        await sleep(randomInt(delayMin, delayMax)); // jeda acak anti-spam (bisa diatur)
    }
    pumping = false;
}

function enqueue(to, text, label) {
    const num = String(to || '').replace(/\D/g, '');
    if (num.length < 9) return Promise.resolve({ ok: false, error: 'nomor tidak valid' });
    ensureClient();
    return new Promise(resolve => {
        queue.push({ to: num, text, label, resolve });
        push();
        pump().catch(err => log('pump error: ' + err.message));
    });
}

function setDelay(minS, maxS) {
    const a = Math.max(5, Math.min(600, Number(minS) || 20));
    const b = Math.max(a, Math.min(600, Number(maxS) || 40));
    delayMin = a * 1000;
    delayMax = b * 1000;
    log('jeda antar pesan: ' + a + '-' + b + ' dtk');
}

module.exports = { init, ensureClient, enqueue, logout, setDelay, getStatus: () => ({ status, qr: qrData, number: lastNumber, queueLen: queue.length }) };

/* ===== Mode proses anak (plain Node) =====
   Dijalankan oleh main.js via `electron.exe ELECTRON_RUN_AS_NODE=1 wa-client.js <sesi> <cache>`
   — protokol baris JSON di stdio. Dipisah dari Electron karena boot whatsapp-web.js
   terbukti selalu selesai di plain Node, tapi kadang menggantung di dalam Electron. */
if (require.main === module) {
    if (process.argv[2]) sessionPath = process.argv[2];
    log = (m) => console.error('[wa] ' + m); // stdout dipakai protokol JSON — log ke stderr
    const writeLine = (o) => { try { process.stdout.write(JSON.stringify(o) + '\n'); } catch (_) {} };
    init(null, sessionPath, { onSend: (r) => writeLine({ t: 'sent', to: r.to, label: r.label, ok: r.ok, error: r.error }) });
    push = () => writeLine({ t: 'state', status, qr: qrData, number: lastNumber, queueLen: queue.length });
    const rl = require('readline').createInterface({ input: process.stdin });
    rl.on('line', (line) => {
        let m;
        try { m = JSON.parse(line); } catch (_) { return; }
        if (m.t === 'init') ensureClient();
        else if (m.t === 'send') enqueue(m.to, m.text, m.label).then(r => writeLine({ t: 'send-result', id: m.id, ok: r.ok, error: r.error }));
        else if (m.t === 'logout') logout().then(() => writeLine({ t: 'state', status, qr: null, number: '', queueLen: 0 }));
        else if (m.t === 'set-delay') setDelay(m.min, m.max);
    });
    // tetap hidup walau stdin diam; tutup jika pipe stdin ditutup (main mati)
    rl.on('close', () => { try { process.exit(0); } catch (_) {} });
}
