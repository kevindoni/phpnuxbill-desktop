const { ipcRenderer } = require('electron');

let customersCache = [];
let plansCache = [];
let routersCache = [];
let bandwidthsCache = [];
let poolsCache = [];
let rechargeCache = [];
let historyCache = [];
let debtsCache = [];
let incomeChart = null;
let debtChart = null;
let planChart = null;

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const fmtIDR = (n) => new Intl.NumberFormat('id-ID', {
    style: 'currency', currency: 'IDR', minimumFractionDigits: 0
}).format(Number(n) || 0);

function esc(text) {
    if (text === null || text === undefined) return '';
    const div = document.createElement('div');
    div.textContent = String(text);
    return div.innerHTML;
}

const MONTHS_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const MONTHS_ID_FULL = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const monthLabel = (ym) => {
    const [y, m] = String(ym).split('-');
    return MONTHS_ID[Number(m) - 1] + ' ' + String(y).slice(2);
};

const statusPaid = (s) => s === 'paid'
    ? '<span class="pill pill-ok">Lunas</span>'
    : '<span class="pill pill-warn">Belum dibayar</span>';

const dateID = (s) => {
    if (!s) return '-';
    const d = new Date(s + 'T00:00:00');
    if (isNaN(d)) return s;
    return d.getDate() + ' ' + MONTHS_ID_FULL[d.getMonth()] + ' ' + d.getFullYear();
};

function showSection(id) {
    $$('.section').forEach(s => s.classList.remove('active'));
    const target = $('#' + id);
    if (target) target.classList.add('active');
    $$('.nav-item[data-section]').forEach(b => b.classList.toggle('active', b.dataset.section === id));
    const loader = LOADERS[id];
    if (loader) loader();
    if (id === 'debts') loadDashboard();
}

function openModal(id) { $('#' + id).style.display = 'block'; }
function closeModal(id) { $('#' + id).style.display = 'none'; }

/* ===== Perlu Tindakan (dashboard) ===== */
let todoDebts = [];
function gotoSection(id) { document.querySelector('.nav-item[data-section="' + id + '"]')?.click(); }
function openPayDebt(i) { const d = todoDebts[i]; if (d) openPayModal(d.debt_id, d.amount - (d.paid_amount || 0), d.fullname); }

function renderTodo(data) {
    todoDebts = data.hutang || [];
    const box = $('#todo-tbody');
    if (!box) return;
    const today = new Date().toISOString().slice(0, 10);
    const rows = [];
    // layanan jatuh tempo ≤7 hari → ajak isi ulang
    for (const s of (data.soon || []).slice(0, 6)) {
        const days = Math.floor((new Date(s.expiration + 'T00:00:00') - new Date(today + 'T00:00:00')) / 86400000);
        rows.push(`
        <tr>
            <td><strong>${esc(s.fullname || s.username)}</strong></td>
            <td>Layanan aktif — jatuh tempo ${dateID(s.expiration)} (${days <= 0 ? 'hari ini' : 'tinggal ' + days + ' hari'})</td>
            <td class="num muted">-</td>
            <td>${dateID(s.expiration)}</td>
            <td class="actions"><button class="btn btn-primary btn-sm" onclick="gotoSection('recharge')">Isi Ulang</button></td>
        </tr>`);
    }
    // tagihan belum dibayar → bayar / ingatkan via WA
    for (let i = 0; i < (data.hutang || []).length && i < 8; i++) {
        const dt = data.hutang[i];
        const sisa = dt.amount - (dt.paid_amount || 0);
        const terlambat = dt.due_date && dt.due_date < today;
        rows.push(`
        <tr class="${terlambat ? 'row-overdue' : ''}">
            <td><strong>${esc(dt.fullname)}</strong></td>
            <td>${esc(dt.description)}${terlambat ? ' <span class="pill pill-danger">telat ' + Math.floor((new Date(today) - new Date(dt.due_date + 'T00:00:00')) / 86400000) + ' hr</span>' : ''}</td>
            <td class="num"><strong>${fmtIDR(sisa)}</strong></td>
            <td>${dt.due_date ? dateID(dt.due_date) : '-'}</td>
            <td class="actions">
                <button class="btn btn-success btn-sm" onclick="openPayDebt(${i})">Bayar</button>
                <button class="btn btn-ghost btn-sm" onclick="remindDebtWA(${i})" title="Pengingat WhatsApp">WA</button>
            </td>
        </tr>`);
    }
    box.innerHTML = rows.length ? rows.join('') : emptyRow(5, 'Tidak ada yang perlu ditindak — semua aman ✅');
}

async function loadDashboard() {
    const s = await ipcRenderer.invoke('dashboard:stats');
    renderTodo(await ipcRenderer.invoke('overview:actions'));
    $('#stat-customers').textContent = s.customers;
    $('#stat-active').textContent = s.activeServices;
    $('#stat-income').textContent = fmtIDR(s.incomeTotal);
    $('#stat-debt').textContent = fmtIDR(s.totalDebt);
    $('#stat-overdue').textContent = s.overdue;
    $('#nav-debt-count').textContent = s.debtors;

    $('#recent-payments').innerHTML = s.recentPayments.length
        ? s.recentPayments.map(t => `
            <tr>
                <td class="mono">${esc(t.invoice)}</td>
                <td>${esc(t.username)}</td>
                <td>${esc(t.plan_name)}</td>
                <td class="num">${fmtIDR(t.price)}</td>
                <td>${dateID(t.recharged_on)}</td>
                <td>${esc(t.method)}</td>
            </tr>`).join('')
        : emptyRow(6, 'Belum ada transaksi');

    const iCtx = $('#income-chart').getContext('2d');
    if (incomeChart) incomeChart.destroy();
    incomeChart = new Chart(iCtx, {
        type: 'bar',
        data: {
            labels: s.incomeMonthly.map(r => monthLabel(r.m)),
            datasets: [{
                data: s.incomeMonthly.map(r => r.s),
                backgroundColor: '#16a34a',
                borderRadius: 4,
                maxBarThickness: 42
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => fmtIDR(c.raw) } } },
            scales: { y: { beginAtZero: true, ticks: { callback: v => 'Rp ' + (v / 1000) + 'rb' } } }
        }
    });

    const dCtx = $('#debt-chart').getContext('2d');
    if (debtChart) debtChart.destroy();
    debtChart = new Chart(dCtx, {
        type: 'bar',
        data: {
            labels: s.topDebtors.map(d => d.fullname),
            datasets: [{
                data: s.topDebtors.map(d => d.total),
                backgroundColor: '#dc2626',
                borderRadius: 6,
                maxBarThickness: 42
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => fmtIDR(c.raw) } } },
            scales: { y: { beginAtZero: true, ticks: { callback: v => 'Rp ' + (v / 1000) + 'rb' } } }
        }
    });

    const palette = ['#16a34a', '#0d9488', '#84cc16', '#059669', '#d97706', '#0ea5e9', '#8b5cf6', '#64748b'];
    const pCtx = $('#plan-chart').getContext('2d');
    if (planChart) planChart.destroy();
    planChart = new Chart(pCtx, {
        type: 'doughnut',
        data: {
            labels: s.planMix.map(p => p.name),
            datasets: [{
                data: s.planMix.map(p => p.total),
                backgroundColor: palette,
                borderWidth: 2,
                borderColor: '#fff'
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            cutout: '62%',
            plugins: {
                legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 10 } } },
                tooltip: { callbacks: { label: c => ' ' + c.label + ': ' + fmtIDR(c.raw) } }
            }
        }
    });
}

function emptyRow(cols, text) {
    return `<tr><td colspan="${cols}" class="muted" style="text-align:center; padding:28px;">${esc(text)}</td></tr>`;
}

/* ============ CUSTOMERS ============ */
let isolatedMap = {}; // username -> profil PPPoE saat ini di router ('Blokir' = terisolir)

async function loadCustomers() {
    customersCache = await ipcRenderer.invoke('customers:list');
    renderCustomers(customersCache);
    // status isolir nyata dari router (peta profil secret) — diperbarui di latar belakang
    ipcRenderer.invoke('isolir:map').then(m => {
        if (m && m.ok) {
            isolatedMap = m.map || {};
            renderCustomers(customersCache);
        }
    }).catch(() => {});
}

function renderCustomers(list) {
    const tbody = $('#customers-tbody');
    if (!list.length) { tbody.innerHTML = emptyRow(8, 'Belum ada pelanggan'); return; }
    tbody.innerHTML = list.map(c => {
        const expired = c.active_until && c.active_until < new Date().toISOString().slice(0, 10);
        const blocked = Number(c.overdue_count) > 0 && Number(c.block_pool) > 0;
        return `
        <tr${blocked ? ' class="row-overdue"' : ''}>
            <td><strong>${esc(c.fullname)}</strong><div class="muted">${esc(c.phonenumber || '')}</div></td>
            <td class="mono">${esc(c.pppoe_username || '-')}</td>
            <td>${esc(c.active_plan || '-')}</td>
            <td>${c.active_until ? dateID(c.active_until) : '-'}${c.active_until && !expired ? ' <span class="pill pill-ok">aktif</span>' : (c.active_until ? ' <span class="pill pill-danger">expired</span>' : '')}</td>
            <td class="num">${fmtIDR(c.balance)}</td>
            <td>${c.unpaid_count > 0
                ? `<button class="pill pill-danger pill-btn" onclick="showCustomerDebts(${c.id})" title="Klik untuk rincian per bulan">${c.unpaid_count} tagihan &middot; ${fmtIDR(c.unpaid_total)}</button>`
                : '<span class="pill pill-ok">Lunas</span>'}${blocked ? `<div class="muted" style="margin-top:3px;"><span class="pill pill-danger">Dialihkan ke ${esc(c.block_pool_name || 'Blokir')}</span></div>` : ''}</td>
            <td><span class="status-badge status-${(c.status || '').toLowerCase()}">${esc(c.status)}</span>${blocked ? ' <span class="pill pill-danger">Blokir</span>' : ''}${isolatedMap[c.pppoe_username || c.username] === 'Blokir' ? ' <span class="pill pill-danger">Isolir</span>' : ''}</td>
            <td class="actions">
                <button class="btn btn-primary btn-sm" onclick="editCustomer(${c.id})">Edit</button>
                <button class="btn ${isolatedMap[c.pppoe_username || c.username] === 'Blokir' ? 'btn-ghost' : 'btn-danger'} btn-sm" onclick="toggleIsolir(${c.id})">${isolatedMap[c.pppoe_username || c.username] === 'Blokir' ? 'Buka' : 'Isolir'}</button>
                <button class="btn btn-danger btn-sm" onclick="deleteCustomer(${c.id})">Hapus</button>
            </td>
        </tr>`;
    }).join('');
}

function searchCustomers() {
    const q = $('#customer-search').value.toLowerCase().trim();
    renderCustomers(customersCache.filter(c =>
        c.fullname.toLowerCase().includes(q) || (c.pppoe_username || '').toLowerCase().includes(q)
    ));
}

// ===== Isolir cepat: set profil PPPoE ke Blokir / kembalikan ke paket aktif =====
async function toggleIsolir(id) {
    const c = (customersCache || []).find(x => x.id === id);
    if (!c) return;
    const terisolir = isolatedMap[c.pppoe_username || c.username] === 'Blokir';
    const mode = terisolir ? 'buka' : 'isolir';
    if (!confirm((terisolir ? 'Buka blokir ' : 'ISOLIR ') + c.fullname + '?')) return;
    const r = await ipcRenderer.invoke('isolir:set', { customer_id: id, mode });
    alert(r.ok ? r.message : 'Gagal: ' + r.error);
    if (r.ok) {
        isolatedMap = {};
        const m = await ipcRenderer.invoke('isolir:map');
        if (m && m.ok) { isolatedMap = m.map || {}; renderCustomers(customersCache); }
    }
}

// ===== Pengingat WhatsApp: link wa.me dengan pesan siap kirim =====
function waNumber(raw) {
    let n = String(raw || '').replace(/\D/g, '');
    if (n.startsWith('0')) n = '62' + n.slice(1);
    if (n.startsWith('8')) n = '62' + n;
    return n.length >= 9 ? n : '';
}

let waState = { status: 'idle', qr: null, number: '', queueLen: 0 };
ipcRenderer.on('wa:state', (e, s) => { waState = s; updateWaUI(); });
async function refreshWa() { waState = await ipcRenderer.invoke('wa:status'); updateWaUI(); }

function waRender(tpl, vars) {
    return String(tpl || '').replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ''));
}

function waText(debt) {
    const today = new Date().toISOString().slice(0, 10);
    // hutang tapi layanan masih aktif → template halus; layanan putus → pengingat biasa
    const aktif = debt.active_until && debt.active_until >= today;
    const tpl = aktif ? (waCfg.wa_template_aktif || '') : (waCfg.wa_template || '');
    const sisa = debt.amount - (debt.paid_amount || 0);
    return waRender(tpl, {
        nama: debt.fullname, deskripsi: debt.description || 'langganan',
        jumlah: Number(sisa).toLocaleString('id-ID'),
        jatuh_tempo: dateID(debt.due_date),
        aktif_sampai: debt.active_until ? dateID(debt.active_until) : '-',
        isp: waCfg.isp || ''
    });
}

function remindDebt(debt) {
    const num = waNumber(debt.phonenumber);
    if (!num) {
        alert('Nomor HP ' + debt.fullname + ' belum diisi — lengkapi lewat menu Pelanggan → Edit.');
        return;
    }
    const teks = waText(debt);
    if (waState.status === 'ready') {
        ipcRenderer.invoke('wa:send', { to: num, text: teks, label: debt.fullname });
        alert('Pesan untuk ' + debt.fullname + ' masuk antrean pengiriman.');
    } else {
        require('electron').shell.openExternal('https://wa.me/' + num + '?text=' + encodeURIComponent(teks));
    }
}

async function sendAllReminders() {
    const list = (debtsCache || []).filter(d => d.status === 'unpaid' && waNumber(d.phonenumber));
    if (!list.length) { alert('Tidak ada nomor HP valid di daftar hutang — isi nomor pelanggan dulu (Pelanggan → Edit).'); return; }
    if (waState.status !== 'ready') { alert('Bot WA belum terhubung — pasang lewat Pengaturan → WhatsApp Bot (scan QR).'); return; }
    if (!confirm('Kirim pengingat ke ' + list.length + ' pelanggan?\nAntrean berjeda 20-40 dtk antar pesan.')) return;
    await ipcRenderer.invoke('wa:send-many', list.map(d => ({ to: waNumber(d.phonenumber), text: waText(d), label: d.fullname })));
    alert(list.length + ' pesan masuk antrean — pantau di Pengaturan → WhatsApp Bot.');
}

function updateWaUI() {
    const st = $('#wa-status-text');
    if (st) {
        const map = {
            idle: 'Belum terpasang',
            qr: 'QR siap — pindai dari HP',
            connecting: 'Menyambungkan…',
            ready: 'Terhubung · +' + (waState.number || '?')
        };
        st.textContent = map[waState.status] || waState.status;
        st.style.color = waState.status === 'ready' ? '#15803d' : '';
        const lb = $('#btn-wa-logout');
        if (lb) lb.style.display = waState.status === 'ready' ? 'inline-block' : 'none';
    }
    const qrImg = $('#wa-qr-img');
    if (qrImg) {
        if (waState.status === 'qr' && waState.qr) {
            qrImg.src = waState.qr;
            qrImg.style.display = 'block';
            $('#wa-qr-hint').textContent = 'Pindai dengan: WhatsApp HP → Perangkat Tertaut → Pindai QR';
        } else if (waState.status === 'connecting') {
            qrImg.style.display = 'none';
            $('#wa-qr-hint').textContent = 'Menyambungkan… tunggu sebentar.';
        } else if (waState.status === 'ready') {
            closeModal('wa-modal');
        } else if (waState.status === 'idle') {
            qrImg.style.display = 'none';
            $('#wa-qr-hint').textContent = 'Gagal menyambung — tutup jendela ini lalu klik Pasang lagi.';
        }
    }
    const q = $('#wa-queue-line');
    if (q) q.textContent = waState.queueLen > 0 ? 'Antrean: ' + waState.queueLen + ' pesan menunggu kirim' : '';
}

function remindDebtWA(i) { const d = todoDebts[i]; if (d) remindDebt(d); }
function remindDebtRow(id) { const d = (debtsCache || []).find(x => x.id === id); if (d) remindDebt(d); }

function openCustomerModal(data) {
    $('#customer-modal-title').textContent = data ? 'Edit Pelanggan' : 'Tambah Pelanggan PPPoE';
    $('#cu-id').value = data ? data.id : '';
    $('#cu-fullname').value = data ? (data.fullname || '') : '';
    $('#cu-username').value = data ? (data.username || '') : '';
    $('#cu-pppoe-username').value = data ? (data.pppoe_username || '') : '';
    $('#cu-pppoe-password').value = data ? (data.pppoe_password || '') : '';
    $('#cu-pppoe-ip').value = data ? (data.pppoe_ip || '') : '';
    $('#cu-address').value = data ? (data.address || '') : '';
    $('#cu-phone').value = data ? (data.phonenumber || '') : '';
    $('#cu-email').value = data ? (data.email || '') : '';
    $('#cu-status').value = data ? (data.status || 'Active') : 'Active';
    openModal('customer-modal');
}

function editCustomer(id) {
    const c = customersCache.find(x => x.id === id);
    if (c) openCustomerModal(c);
}

let custDebtId = null;
let payReturnView = null;

async function showCustomerDebts(id) {
    const data = await ipcRenderer.invoke('customers:debts', id);
    if (!data) return;
    custDebtId = id;
    $('#cd-title').textContent = 'Utang: ' + data.customer.fullname + ' (' + (data.customer.pppoe_username || '-') + ')';

    const today = new Date().toISOString().slice(0, 10);
    $('#cd-body').innerHTML = data.unpaid.length ? data.unpaid.map(d => {
        let late = '<span class="pill pill-muted">-</span>';
        if (d.due_date && d.due_date < today) {
            const days = Math.floor((new Date(today) - new Date(d.due_date + 'T00:00:00')) / 86400000);
            late = `<span class="pill pill-danger">Telat ${days} hari</span>`;
        } else if (d.due_date && d.due_date >= today) {
            late = '<span class="pill pill-info">Belum jatuh tempo</span>';
        }
        return `<tr>
            <td>${esc(d.description)}</td>
            <td class="num"><strong>${fmtIDR(d.amount - (d.paid_amount || 0))}</strong>${(d.paid_amount || 0) > 0 ? `<div class="muted">dari ${fmtIDR(d.amount)}</div>` : ''}</td>
            <td>${dateID(d.due_date)}</td>
            <td>${late}</td>
            <td><button class="btn btn-success btn-sm" onclick="payCustomerDebt(${d.id}, ${d.amount - (d.paid_amount || 0)})">Bayar</button></td>
        </tr>`;
    }).join('') : '<tr><td colspan="5" class="muted" style="text-align:center;">Tidak ada utang — semua lunas</td></tr>';

    $('#cd-paid').innerHTML = data.paid.length ? data.paid.map(d => `
        <tr>
            <td>${esc(d.description)}</td>
            <td class="num">${fmtIDR(d.amount)}</td>
            <td class="muted">${esc(d.paid_at || '')}</td>
        </tr>`).join('') : '<tr><td colspan="3" class="muted">Belum ada riwayat</td></tr>';

    openModal('cust-debt-modal');
}

function payCustomerDebt(debtId, amount) {
    $('#pay-debt-id').value = debtId;
    $('#pay-info').innerHTML = `Bayar tagihan sebesar <strong>${fmtIDR(amount)}</strong>`;
    payReturnView = custDebtId;
    openModal('pay-modal');
}

async function openPartialModal(preselectId) {
    await loadCustomerOptions();
    $('#partial-form').reset();
    if (preselectId) $('#pp-customer').value = preselectId;
    updatePartialInfo();
    openModal('partial-modal');
}

async function updatePartialInfo() {
    const id = Number($('#pp-customer').value);
    if (!id) { $('#pp-info').textContent = ''; return; }
    const data = await ipcRenderer.invoke('customers:debts', id);
    if (!data) return;
    const total = data.unpaid.reduce((s, d) => s + (d.amount - (d.paid_amount || 0)), 0);
    $('#pp-info').textContent = total > 0
        ? `Total utang ${data.customer.fullname}: ${fmtIDR(total)} dari ${data.unpaid.length} tagihan (akan dilunaskan dari bulan terlama)`
        : `${data.customer.fullname} tidak punya utang — seluruh nominal akan masuk saldo`;
}

async function deleteCustomer(id) {
    if (!confirm('Hapus pelanggan ini?')) return;
    const res = await ipcRenderer.invoke('customers:delete', id);
    if (!res.ok) { alert(res.error); return; }
    loadCustomers();
}

/* ============ ACTIVE SERVICES ============ */
async function loadActive() {
    const rows = await ipcRenderer.invoke('transactions:list', { status: 'active' });
    $('#active-tbody').innerHTML = rows.length ? rows.map(t => `
        <tr>
            <td class="mono">${esc(t.invoice)}</td>
            <td>${esc(t.fullname || '-')}</td>
            <td class="mono">${esc(t.username)}</td>
            <td>${esc(t.plan_name)}</td>
            <td>${dateID(t.recharged_on)}</td>
            <td>${dateID(t.expiration)}</td>
            <td><span class="pill pill-ok">Aktif</span></td>
        </tr>`).join('') : emptyRow(7, 'Belum ada layanan aktif');
}

/* ============ RECHARGE ============ */
async function loadRecharge() {
    const now = new Date();
    const from = now.toISOString().slice(0, 8) + '01';
    const to = now.toISOString().slice(0, 10);
    const sum = await ipcRenderer.invoke('transactions:summary', { from, to });
    $('#rchg-month').textContent = sum.cnt;
    $('#rchg-income').textContent = fmtIDR(sum.total);
    rechargeCache = await ipcRenderer.invoke('transactions:list', { limit: 200 });
    renderRechargeTable();
    await loadCustomerOptions();
    await loadPlanOptions();
}

function renderRechargeTable() {
    const q = $('#recharge-search').value.toLowerCase().trim();
    const st = $('#recharge-status').value;
    const rows = rechargeCache.filter(t => {
        if (st !== 'all' && t.status !== st) return false;
        if (!q) return true;
        return (t.invoice + ' ' + (t.fullname || '') + ' ' + t.username + ' ' + t.plan_name).toLowerCase().includes(q);
    });
    $('#recharge-tbody').innerHTML = rows.length ? rows.map(t => `
        <tr>
            <td class="mono">${esc(t.invoice)}</td>
            <td>${esc(t.fullname || t.username)}</td>
            <td>${esc(t.plan_name)}</td>
            <td class="num">${fmtIDR(t.price)}</td>
            <td>${esc(t.method)}</td>
            <td>${dateID(t.recharged_on)}</td>
            <td>${dateID(t.expiration)}</td>
            <td>${statusPaid(t.status)}</td>
        </tr>`).join('') : emptyRow(8, 'Tidak ada isi ulang yang cocok');
}

async function loadCustomerOptions() {
    if (!customersCache.length) customersCache = await ipcRenderer.invoke('customers:list');
    const opts = customersCache.map(c =>
        `<option value="${c.id}">${esc(c.fullname)} (${esc(c.pppoe_username || c.username)})</option>`).join('');
    $('#db-customer').innerHTML = opts;
    $('#rc-customer').innerHTML = opts;
    $('#pp-customer').innerHTML = opts;
}

async function loadPlanOptions() {
    if (!plansCache.length) plansCache = await ipcRenderer.invoke('plans:list');
    const active = plansCache.filter(p => p.enabled);
    $('#rc-plan').innerHTML = active.map(p =>
        `<option value="${p.id}">${esc(p.name_plan)} — ${fmtIDR(p.price)}</option>`).join('');
    updateRechargePreview();
}

function updateRechargePreview() {
    const p = plansCache.find(x => x.id === Number($('#rc-plan').value));
    $('#rc-preview').textContent = p
        ? `Harga ${fmtIDR(p.price)} — masa aktif ${p.validity} ${p.validity_unit === 'Months' ? 'bulan' : 'hari'}`
        : '';
}

async function openRechargeModal() {
    await loadCustomerOptions();
    await loadPlanOptions();
    $('#recharge-form').reset();
    openModal('recharge-modal');
    updateRechargePreview();
}

/* ============ PLANS ============ */
async function loadPlans() {
    plansCache = await ipcRenderer.invoke('plans:list');
    bandwidthsCache = await ipcRenderer.invoke('bandwidths:list');
    poolsCache = await ipcRenderer.invoke('pools:list');
    renderPlans();
}

function renderPlans() {
    const q = $('#plan-search').value.toLowerCase().trim();
    const st = $('#plan-f-status').value;
    const pp = $('#plan-f-prepaid').value;
    const rt = $('#plan-f-router').value;
    const list = plansCache.filter(p => {
        if (st !== 'all' && String(Number(p.enabled)) !== st) return false;
        if (pp !== 'all' && (p.prepaid || 'yes') !== pp) return false;
        if (rt !== 'all' && (p.routers || '') !== rt) return false;
        if (!q) return true;
        return (p.name_plan + ' ' + (p.name_bw || '') + ' ' + (p.pool_name || '')).toLowerCase().includes(q);
    });

    const tb = $('#plans-tbody');
    if (!list.length) { tb.innerHTML = emptyRow(8, 'Tidak ada paket yang cocok'); return; }
    tb.innerHTML = list.map(p => {
        const jenis = `${p.plan_type || 'Personal'} ${(p.prepaid || 'yes') === 'no' ? 'Pascabayar' : 'Prabayar'}`;
        const period = (p.validity_unit === 'Period' || p.validity_unit === 'Months') ? ` <span class="muted">(tgl ${p.expired_date || 20})</span>` : '';
        return `
        <tr>
            <td><strong>${esc(p.name_plan)}</strong></td>
            <td>${esc(jenis)}</td>
            <td>${esc(p.name_bw || '-')} <span class="muted">${p.rate_down ? esc(p.rate_down + '/' + p.rate_up + ' ' + (p.rate_down_unit || 'Mbps')) : ''}</span></td>
            <td class="num">${fmtIDR(p.price)}${Number(p.price_old) > 0 ? `<div class="muted" style="text-decoration:line-through;">${fmtIDR(p.price_old)}</div>` : ''}</td>
            <td>${p.validity} ${p.validity_unit === 'Months' ? 'bulan' : p.validity_unit === 'Period' ? 'Period' : 'hari'}${period}${Number(p.block_pool) > 0 ? ' <span class="pill pill-danger">auto-blokir</span>' : ''}</td>
            <td>${esc(p.pool_name || '-')}</td>
            <td>${esc(p.routers || '-')}${(p.device) ? `<div class="muted">${esc(p.device)}</div>` : ''}</td>
            <td>${p.enabled ? '<span class="pill pill-ok">Aktif</span>' : '<span class="pill pill-muted">Nonaktif</span>'}</td>
            <td class="actions">
                <button class="btn btn-primary btn-sm" onclick="editPlan(${p.id})">Edit</button>
                <button class="btn btn-danger btn-sm" onclick="deletePlan(${p.id})">Hapus</button>
            </td>
        </tr>`;
    }).join('');
}

function syncPlanFilterRouterOptions() {
    const sel = $('#plan-f-router');
    const current = sel.value;
    sel.innerHTML = '<option value="all">Semua Lokasi</option>' +
        [...new Set(plansCache.map(p => p.routers).filter(Boolean))].map(r =>
            `<option value="${esc(r)}">${esc(r)}</option>`).join('');
    sel.value = current;
}

function openPlanModal(data) {
    $('#plan-modal-title').textContent = data ? 'Sunting Paket Layanan — ' + data.name_plan : 'Tambah Paket PPPoE';
    $('#pl-bandwidth').innerHTML = '<option value="">- pilih bandwidth -</option>' +
        bandwidthsCache.map(b =>
        `<option value="${b.id}">${esc(b.name_bw)} (${b.rate_down}/${b.rate_up} ${b.rate_down_unit})</option>`).join('');
    $('#pl-bw-hint').style.display = bandwidthsCache.length ? 'none' : 'block';
    $('#pl-router').innerHTML = '<option value="">- tanpa router -</option>' +
        routersCache.map(r => `<option value="${esc(r.name)}">${esc(r.name)}</option>`).join('');
    $('#pl-pool').innerHTML = '<option value="0">- tanpa pool -</option>' +
        poolsCache.map(p => `<option value="${p.id}">${esc(p.pool_name)} (${esc(p.range_ip)})</option>`).join('');
    $('#pl-plan-expired').innerHTML = '<option value="0">- tidak ada -</option>' +
        plansCache.filter(p => !data || p.id !== data.id).map(p =>
            `<option value="${p.id}">${esc(p.name_plan)}</option>`).join('');
    const defaultBlock = poolsCache.find(p => /blokir/i.test(p.pool_name || ''));
    $('#pl-block-pool').innerHTML = '<option value="0">- tidak dialihkan -</option>' +
        poolsCache.map(p => `<option value="${p.id}">${esc(p.pool_name)} (${esc(p.range_ip)})</option>`).join('');
    $('#pl-id').value = data ? data.id : '';
    $('#pl-name').value = data ? data.name_plan : '';
    $('#pl-device').value = data ? (data.device || 'MikrotikPppoe') : 'MikrotikPppoe';
    $('#pl-prepaid').value = data ? (data.prepaid || 'yes') : 'yes';
    $('#pl-plan-type').value = data ? (data.plan_type || 'Personal') : 'Personal';
    $('#pl-price-old').value = data && Number(data.price_old) > 0 ? Number(data.price_old) : '';
    if (data) {
        $('#pl-bandwidth').value = data.id_bw;
        $('#pl-price').value = data.price;
        $('#pl-validity').value = data.validity;
        $('#pl-validity-unit').value = data.validity_unit;
        $('#pl-expired-date').value = data.expired_date || 20;
        $('#pl-router').value = data.routers || '';
        $('#pl-pool').value = String(data.id_pool || 0);
        $('#pl-plan-expired').value = String(data.plan_expired || 0);
        $('#pl-block-pool').value = String(data.block_pool || (defaultBlock ? defaultBlock.id : 0));
        $('#pl-enabled').value = data.enabled ? '1' : '0';
    } else {
        $('#pl-price').value = '';
        $('#pl-price-old').value = '';
        $('#pl-validity').value = 30;
        $('#pl-expired-date').value = 20;
        $('#pl-plan-expired').value = '0';
        $('#pl-block-pool').value = defaultBlock ? String(defaultBlock.id) : '0';
        $('#pl-enabled').value = '1';
        $('#pl-validity-unit').value = 'Period';
    }
    // Period: sembunyikan "Masa Aktif" hari; Days/Months: tampilkan
    $('#pl-validity-group').style.display = $('#pl-validity-unit').value === 'Period' ? 'none' : 'block';
    $('#pl-expired-date-group').style.display = $('#pl-validity-unit').value !== 'Days' ? 'block' : 'none';
    openModal('plan-modal');
}

function editPlan(id) {
    const p = plansCache.find(x => x.id === id);
    if (p) openPlanModal(p);
}

async function deletePlan(id) {
    if (!confirm('Hapus paket ini?')) return;
    const res = await ipcRenderer.invoke('plans:delete', id);
    if (!res.ok) { alert(res.error); return; }
    loadPlans();
}

/* ============ BANDWIDTHS ============ */
async function loadBandwidths() {
    bandwidthsCache = await ipcRenderer.invoke('bandwidths:list');
    const grid = $('#bandwidths-grid');
    if (!bandwidthsCache.length) {
        grid.innerHTML = '<div class="muted" style="padding:24px; text-align:center;">Belum ada bandwidth — klik + Bandwidth</div>';
        return;
    }
    grid.innerHTML = bandwidthsCache.map(b => `
        <div class="card bw-card">
            <div class="bw-head">
                <strong>${esc(b.name_bw)}</strong>
                ${b.used_count > 0
                    ? `<span class="pill pill-info">dipakai ${b.used_count} paket</span>`
                    : '<span class="pill pill-muted">belum dipakai</span>'}
            </div>
            <div class="bw-rates">
                <div class="bw-rate">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>
                    <div><small>Download</small><strong>${esc(b.rate_down + ' ' + b.rate_down_unit)}</strong></div>
                </div>
                <div class="bw-rate">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
                    <div><small>Upload</small><strong>${esc(b.rate_up + ' ' + b.rate_up_unit)}</strong></div>
                </div>
            </div>
            ${b.burst ? `<div class="bw-burst">Burst: <span class="mono">${esc(b.burst)}</span></div>` : ''}
            <div class="bw-foot">
                <button class="btn btn-primary btn-sm" onclick="editBandwidth(${b.id})">Edit</button>
                <button class="btn btn-danger btn-sm" onclick="deleteBandwidth(${b.id})">Hapus</button>
            </div>
        </div>`).join('');
}

function openBandwidthModal(data) {
    $('#bandwidth-modal-title').textContent = data ? 'Edit Bandwidth' : 'Tambah Bandwidth';
    $('#bw-id').value = data ? data.id : '';
    $('#bw-name').value = data ? data.name_bw : '';
    $('#bw-down').value = data ? data.rate_down : 10;
    $('#bw-down-unit').value = data ? data.rate_down_unit : 'Mbps';
    $('#bw-up').value = data ? data.rate_up : 10;
    $('#bw-up-unit').value = data ? data.rate_up_unit : 'Mbps';
    const symmetric = data ? data.rate_down === data.rate_up : true;
    $('#bw-symmetric').checked = symmetric;
    const rate = data ? data.rate_down : 10;
    $('#bwin-bup').value = Math.round(rate * 1.15);
    $('#bwin-bdown').value = Math.round(rate * 1.15);
    $('#bwin-dur').value = 10;
    $('#bwin-prio').value = 8;
    $('#bwin-th').value = 73.6;
    $('#bwin-la').value = 49;
    bwUploadEdited = false;
    bwBurstEdited = false;
    bwBurstAuto = '';
    $('#bw-burst').value = data ? (data.burst || '') : '';
    autoBurst();
    openModal('bandwidth-modal');
}

let bwBurstEdited = false;
let bwBurstAuto = '';
let bwUploadEdited = false;

const bwSuffix = (u) => u === 'Kbps' ? 'k' : 'M';

/* rumus persis kalkulator Mikrotik (basis desimal 1000k):
   threshold 73,6% • limit-at 49% • burst default = ceil(rate × 1,15) */
function buildRateLimitString(mu, md, bu, bd, dur, prio, thPct, laPct, s) {
    const thU = Math.round(mu * 1000 * thPct / 100);
    const thD = Math.round(md * 1000 * thPct / 100);
    const laU = Math.round(mu * 1000 * laPct / 100);
    const laD = Math.round(md * 1000 * laPct / 100);
    return `${mu}${s}/${md}${s} ${bu}${s}/${bd}${s} ${thU}k/${thD}k ${dur}/${dur} ${prio} ${laU}k/${laD}k`;
}

function autoBurst() {
    if (bwBurstEdited) return;
    const cur = $('#bw-burst').value.trim();
    if (cur && cur !== bwBurstAuto) return;
    const mu = Number($('#bw-up').value) || 0;
    const md = Number($('#bw-down').value) || 0;
    if (!mu || !md) { bwBurstAuto = ''; $('#bw-burst').value = ''; return; }
    const s = bwSuffix($('#bw-down-unit').value);
    const bu = Number($('#bwin-bup').value) || Math.round(mu * 1.15);
    const bd = Number($('#bwin-bdown').value) || Math.round(md * 1.15);
    const dur = Number($('#bwin-dur').value) || 10;
    const prio = Number($('#bwin-prio').value) || 8;
    const pct = (v, def) => {
        const n = parseFloat(String(v).replace(',', '.'));
        return isFinite(n) && n > 0 ? n : def;
    };
    const th = pct($('#bwin-th').value, 73.6);
    const la = pct($('#bwin-la').value, 49);
    bwBurstAuto = buildRateLimitString(mu, md, bu, bd, dur, prio, th, la, s);
    $('#bw-burst').value = bwBurstAuto;
}

function autoUpload() {
    if (!$('#bw-symmetric').checked || bwUploadEdited) return;
    $('#bw-up').value = $('#bw-down').value;
    $('#bw-up-unit').value = $('#bw-down-unit').value;
}

function editBandwidth(id) {
    const b = bandwidthsCache.find(x => x.id === id);
    if (b) openBandwidthModal(b);
}

async function deleteBandwidth(id) {
    if (!confirm('Hapus bandwidth ini?')) return;
    const res = await ipcRenderer.invoke('bandwidths:delete', id);
    if (!res.ok) { alert(res.error); return; }
    loadBandwidths();
}

/* ============ DEBTS ============ */
async function loadDebts() {
    const status = $('#debt-filter').value;
    debtsCache = await ipcRenderer.invoke('debts:list', status);
    const today = new Date().toISOString().slice(0, 10);
    const q = $('#debt-search').value.toLowerCase().trim();
    const debts = debtsCache.filter(d => !q ||
        d.fullname.toLowerCase().includes(q) || (d.pppoe_username || '').toLowerCase().includes(q));
    $('#debts-tbody').innerHTML = debts.length ? debts.map(d => {
        let lateCell = '<span class="pill pill-muted">-</span>';
        if (d.status === 'unpaid' && d.due_date && d.due_date < today) {
            const days = Math.floor((new Date(today) - new Date(d.due_date + 'T00:00:00')) / 86400000);
            lateCell = `<span class="pill pill-danger">Telat ${days} hari</span>`;
        } else if (d.status === 'unpaid' && d.due_date && d.due_date >= today) {
            lateCell = '<span class="pill pill-info">Belum jatuh tempo</span>';
        }
        // hutang yang pelanggannya SUDAH di-isi-ulang (layanan aktif) vs belum (masih putus)
        const recharged = d.active_until && d.active_until >= today;
        if (recharged) {
            lateCell += ` <span class="pill pill-warn" title="Layanan sudah diaktifkan, pembayaran menyusul">Sudah di-isi-ulang s/d ${dateID(d.active_until)}</span>`;
        }
        const sisa = d.amount - (d.paid_amount || 0);
        return `
        <tr class="${d.status === 'unpaid' && d.due_date && d.due_date < today ? 'row-overdue' : ''}">
            <td><strong>${esc(d.fullname)}</strong></td>
            <td class="mono">${esc(d.pppoe_username || '-')}</td>
            <td>${esc(d.description)}</td>
            <td class="num"><strong>${fmtIDR(sisa)}</strong>${d.status === 'unpaid' && (d.paid_amount || 0) > 0 ? `<div class="muted">dari ${fmtIDR(d.amount)}</div>` : ''}</td>
            <td>${dateID(d.due_date)}</td>
            <td>${lateCell}</td>
            <td>${d.status === 'paid'
                ? '<span class="pill pill-ok">Lunas</span>'
                : '<span class="pill pill-warn">Belum dibayar</span>'}</td>
            <td class="actions">
                ${d.status === 'unpaid'
                    ? `<button class="btn btn-success btn-sm" onclick="openPayModal(${d.id}, ${d.amount}, '${esc(d.fullname).replace(/'/g, "\\'")}')">Bayar</button>
                       <button class="btn btn-ghost btn-sm" onclick="remindDebtRow(${d.id})" title="Kirim pengingat via WhatsApp">WA</button>`
                    : `<span class="muted">${esc(d.paid_at || '')}</span>`}
            </td>
        </tr>`;
    }).join('') : emptyRow(8, 'Tidak ada tagihan');
}

async function openDebtModal() {
    await loadCustomerOptions();
    $('#debt-form').reset();
    $('#db-description').value = 'Tagihan bulanan';
    openModal('debt-modal');
}

function openPayModal(debtId, amount, fullname) {
    $('#pay-debt-id').value = debtId;
    $('#pay-info').innerHTML = `Bayar tagihan <strong>${esc(fullname)}</strong> sebesar <strong>${fmtIDR(amount)}</strong>`;
    openModal('pay-modal');
}

/* ============ REPORTS ============ */
async function loadReportsDaily() {
    const now = new Date();
    if (!$('#rep-from').value) $('#rep-from').value = now.toISOString().slice(0, 8) + '01';
    if (!$('#rep-to').value) $('#rep-to').value = now.toISOString().slice(0, 10);
    await runReport();
}

let reportCache = [];

async function runReport() {
    const from = $('#rep-from').value;
    const to = $('#rep-to').value;
    const sum = await ipcRenderer.invoke('transactions:summary', { from, to });
    $('#rep-total').textContent = fmtIDR(sum.total);
    $('#rep-count').textContent = sum.cnt;
    reportCache = await ipcRenderer.invoke('transactions:list', { from, to });
    $('#rep-tbody').innerHTML = reportCache.length ? reportCache.map(t => `
        <tr>
            <td class="mono">${esc(t.invoice)}</td>
            <td class="mono">${esc(t.username)}</td>
            <td>${esc(t.plan_name)}</td>
            <td class="num">${fmtIDR(t.price)}</td>
            <td>${dateID(t.recharged_on)}</td>
            <td>${esc(t.method)}</td>
            <td>${statusPaid(t.status)}</td>
        </tr>`).join('') : emptyRow(7, 'Tidak ada transaksi pada rentang ini');
}

async function loadReportsHistory() {
    historyCache = await ipcRenderer.invoke('transactions:list', { limit: 500 });
    renderHistory();
}

function renderHistory() {
    const q = $('#history-search').value.toLowerCase().trim();
    const st = $('#history-status').value;
    const rows = historyCache.filter(t => {
        if (st !== 'all' && t.status !== st) return false;
        if (!q) return true;
        return (t.invoice + ' ' + (t.fullname || '') + ' ' + t.username + ' ' + t.plan_name).toLowerCase().includes(q);
    });
    $('#history-tbody').innerHTML = rows.length ? rows.map(t => `
        <tr>
            <td class="mono">${esc(t.invoice)}</td>
            <td>${esc(t.fullname || '-')}</td>
            <td class="mono">${esc(t.username)}</td>
            <td>${esc(t.plan_name)}</td>
            <td class="num">${fmtIDR(t.price)}</td>
            <td>${dateID(t.recharged_on)}</td>
            <td>${dateID(t.expiration)}</td>
            <td>${esc(t.method)}</td>
            <td>${statusPaid(t.status)}</td>
        </tr>`).join('') : emptyRow(9, 'Belum ada riwayat');
}

/* ============ ROUTERS ============ */
let routerChart = null, routerSamples = [], rtStartedFor = null;
let ifacePrev = null;      // poll trafik sebelumnya: { time, totals: {nama: {rx, tx}} }
let rtIface = 'total';     // interface terpilih ('total' = gabung semua yang aktif)
// hitung laju RX/TX per-interface: delta dihitung PER INTERFACE (positif saja) lalu dijumlah —
// tahan terhadap interface hide-and-show saat sesi pelanggan flapping
function pushTrafficSample(live) {
    const now = Date.now();
    const totals = {};
    for (const i of live.interfaces || []) {
        if (i.running) totals[i.name] = { rx: i.rx, tx: i.tx };
    }
    let sample = null;
    if (ifacePrev) {
        const dt = (now - ifacePrev.time) / 1000;
        if (dt > 0) {
            let rx = 0, tx = 0;
            for (const [name, cur] of Object.entries(totals)) {
                if (rtIface !== 'total' && name !== rtIface) continue;
                const prev = ifacePrev.totals[name];
                if (!prev) continue; // interface baru — mulai dari baseline berikutnya
                const dRx = cur.rx - prev.rx, dTx = cur.tx - prev.tx;
                if (dRx > 0) rx += dRx;
                if (dTx > 0) tx += dTx;
            }
            const rxRate = (rx * 8 / dt) / 1e6;
            const txRate = (tx * 8 / dt) / 1e6;
            // di atas 20 Gbps jelas anomali counter — lewati sampel ini
            if (rxRate <= 20000 && txRate <= 20000) {
                sample = { t: new Date().toLocaleTimeString('id-ID'), rx: +rxRate.toFixed(2), tx: +txRate.toFixed(2) };
            }
        }
    }
    ifacePrev = { time: now, totals };
    return sample;
}

function updateRouterChart() {
    const ctx = $('#router-chart');
    if (!ctx) return;
    const labels = routerSamples.map(s => s.t);
    if (routerChart) {
        routerChart.data.labels = labels;
        routerChart.data.datasets[0].data = routerSamples.map(s => s.rx);
        routerChart.data.datasets[1].data = routerSamples.map(s => s.tx);
        routerChart.update('none');
        return;
    }
    routerChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels,
            datasets: [
                { label: 'RX unduh (Mbps)', data: routerSamples.map(s => s.rx), borderColor: '#2563eb', backgroundColor: 'rgba(37,99,235,.10)', tension: .3, fill: true, pointRadius: 2 },
                { label: 'TX unggah (Mbps)', data: routerSamples.map(s => s.tx), borderColor: '#16a34a', backgroundColor: 'rgba(22,163,74,.10)', tension: .3, fill: true, pointRadius: 2 }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: { legend: { display: true, labels: { boxWidth: 12 } }, tooltip: { callbacks: { label: c => c.dataset.label + ': ' + c.raw + ' Mbps' } } },
            scales: { y: { beginAtZero: true, ticks: { callback: v => v }, title: { display: true, text: 'Mbps' } } }
        }
    });
}

async function loadRouters() {
    // baris "memeriksa…" agar halaman tidak kosong selama pengecekan live berjalan
    $('#routers-tbody').innerHTML = '<tr><td colspan="8" style="text-align:center;color:#94a3b8;padding:18px;">Memeriksa status router…</td></tr>';
    routersCache = await ipcRenderer.invoke('routers:list');
    renderRoutersTable();

    // mulai sesi realtime (satu koneksi persisten) untuk router pertama
    const first = routersCache.find(r => r.status === 'Online') || routersCache[0];
    const rid = first ? first.id : null;
    if (rid && rtStartedFor !== rid) {
        if (rtStartedFor != null) await ipcRenderer.invoke('router:rt:stop', rtStartedFor);
        rtStartedFor = rid;
        await ipcRenderer.invoke('router:rt:start', rid);
    } else if (!rid && rtStartedFor != null) {
        await ipcRenderer.invoke('router:rt:stop', rtStartedFor);
        rtStartedFor = null;
    }
}

function renderRoutersTable() {
    $('#routers-tbody').innerHTML = routersCache.length ? routersCache.map(r => {
        const lv = r.live || {};
        const on = r.status === 'Online';
        const cpu = Number(lv.cpuLoad) || 0;
        const idp = r.id;
        return `
        <tr>
            <td><strong>${esc(r.name)}</strong></td>
            <td class="mono">${esc(r.ip_address)}${r.api_port && r.api_port !== 8728 ? ':' + r.api_port : ''}</td>
            <td id="rtc-ver-${idp}">${on && lv.version
                ? `<span class="pill pill-info">v${esc(lv.version)}</span><div class="muted">${esc(lv.board || '')}</div>`
                : '<span class="pill pill-muted">memeriksa…</span>'}</td>
            <td id="rtc-cpu-${idp}">${on && lv.cpuLoad !== '' && lv.cpuLoad !== undefined
                ? (cpu >= 70
                    ? `<span class="pill pill-danger">${cpu}%</span>`
                    : `<span class="pill pill-ok">${cpu}%</span>`)
                : '<span class="pill pill-muted">memeriksa…</span>'}</td>
            <td id="rtc-ses-${idp}">${on && lv.sessions != null ? '<strong>' + lv.sessions + '</strong>' : '<span class="pill pill-muted">memeriksa…</span>'}</td>
            <td class="mono">${esc(r.username)}</td>
            <td id="rtc-status-${idp}">${on
                ? '<span class="pill pill-ok">Online</span>'
                : '<span class="pill pill-danger">Offline</span>'}</td>
            <td class="actions">
                <button class="btn btn-primary btn-sm" onclick="editRouter(${r.id})">Edit</button>
                <button class="btn btn-danger btn-sm" onclick="deleteRouter(${r.id})">Hapus</button>
            </td>
        </tr>`;
    }).join('') : '<tr><td colspan="8" style="text-align:center;color:#94a3b8;padding:20px;">Belum ada router — klik "+ Router" untuk menambahkan.</td></tr>';
}

// pembaruan status live per router (dikirim main process setelah cek latar belakang)
ipcRenderer.on('routers:live', (e, u) => {
    const r = (routersCache || []).find(x => x.id === u.id);
    if (!r) return;
    r.live = u.live;
    r.status = u.status;
    renderRoutersTable();
});

// pembaruan realtime dari sesi persisten (push tiap 2 detik, hanya saat halaman Router aktif)
ipcRenderer.on('router:rt', (e, d) => {
    const sec = $('#routers');
    if (!sec || !sec.classList.contains('active')) return;
    if (!d.online) {
        // tunnel salah tujuan: tandai status tanpa menghapus nilai terakhir —
        // begitu kembali sehat, pill Online langsung pulih dari alur berikutnya
        if (d.wrong && rtStartedFor != null) {
            const el = $('#rtc-status-' + rtStartedFor);
            if (el) el.innerHTML = '<span class="pill pill-muted">sinkron tunnel…</span>';
        }
        return;
    }

    // data interface saja sudah cukup untuk sampel trafik — payload parsial tetap dipakai

    // dropdown interface dari data live
    const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
    const sel = $('#rt-iface');
    if (sel && d.interfaces) {
        const names = d.interfaces.filter(i => i.running).map(i => i.name).sort();
        const current = sel.value;
        sel.innerHTML = '<option value="total">Total semua interface aktif</option>' +
            names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
        sel.value = names.includes(current) || current === 'total' ? current : 'total';
        if (!sel.dataset.bound) {
            sel.dataset.bound = '1';
            sel.addEventListener('change', () => {
                rtIface = sel.value;
                routerSamples = [];
                ifacePrev = null;
                updateRouterChart();
            });
        }
    }

    // sampel trafik tiap push (2 detik), simpan 90 titik terakhir (±3 menit)
    const sample = pushTrafficSample(d);
    if (sample) {
        const overlay = $('#rt-traffic-empty');
        if (overlay) overlay.style.display = 'none';
        set('#rt-rx-now', sample.rx.toFixed(2));
        set('#rt-tx-now', sample.tx.toFixed(2));
        routerSamples.push(sample);
        if (routerSamples.length > 90) routerSamples.shift();
        updateRouterChart();
    }

    // perbarui SEL baris tabel router langsung dari data realtime (tanpa re-render penuh)
    const rid = rtStartedFor;
    if (rid != null) {
        const setH = (id, html) => { const el = $(id); if (el) el.innerHTML = html; };
        setH(`#rtc-ver-${rid}`, `<span class="pill pill-info">v${esc(d.version)}</span><div class="muted">${esc(d.board || '')}</div>`);
        setH(`#rtc-cpu-${rid}`, cpu >= 70
            ? `<span class="pill pill-danger">${cpu}%</span>`
            : `<span class="pill pill-ok">${cpu}%</span>`);
        setH(`#rtc-ses-${rid}`, `<strong>${d.sessions != null ? d.sessions : '-'}</strong>`);
        setH(`#rtc-status-${rid}`, '<span class="pill pill-ok">Online</span>');
        const row = (routersCache || []).find(x => x.id === rid);
        if (row) { row.live = d; row.status = 'Online'; }
    }
});

// sesi realtime TIDAK dihentikan saat pindah menu — dia jalan terus untuk
// mencatat pemakaian kumulatif tiap pelanggan (tahan mati lampu/putus sesi)

function openRouterModal(data) {
    $('#router-modal-title').textContent = data ? 'Edit Router' : 'Tambah Router';
    $('#rt-id').value = data ? data.id : '';
    $('#rt-name').value = data ? data.name : '';
    $('#rt-ip').value = data ? data.ip_address : '';
    $('#rt-port').value = data ? (data.api_port || 8728) : 8728;
    $('#rt-username').value = data ? data.username : '';
    // password tidak pernah dikirim balik dari main — biarkan kosong;
    // simpan tanpa mengisi = password tidak diubah (empty = keep)
    $('#rt-password').value = '';
    $('#rt-test-result').style.display = 'none';
    openModal('router-modal');
}

function editRouter(id) {
    const r = routersCache.find(x => x.id === id);
    if (r) openRouterModal(r);
}

async function deleteRouter(id) {
    if (!confirm('Hapus router ini?')) return;
    const res = await ipcRenderer.invoke('routers:delete', id);
    if (!res.ok) { alert(res.error || 'Gagal hapus'); return; }
    loadRouters();
}

/* ============ POOLS ============ */
async function loadPools() {
    routersCache = await ipcRenderer.invoke('routers:list');
    const pools = await ipcRenderer.invoke('pools:list');
    const rstat = (name) => {
        const r = routersCache.find(x => x.name === name);
        if (!r) return '';
        return r.status === 'Online'
            ? ' <span class="pill pill-ok">online</span>'
            : ' <span class="pill pill-danger">offline</span>';
    };
    $('#pools-tbody').innerHTML = pools.length ? pools.map(p => `
        <tr>
            <td><strong>${esc(p.pool_name)}</strong></td>
            <td class="mono">${esc(p.range_ip)}</td>
            <td>${esc(p.routers || '-')}${p.routers ? rstat(p.routers) : ''}</td>
            <td class="actions">
                <button class="btn btn-primary btn-sm" onclick="editPool(${p.id})">Edit</button>
                <button class="btn btn-danger btn-sm" onclick="deletePool(${p.id})">Hapus</button>
            </td>
        </tr>`).join('') : emptyRow(4, 'Belum ada pool');
}

function openPoolModal(data) {
    $('#pool-modal-title').textContent = data ? 'Edit IP Pool' : 'Tambah IP Pool';
    $('#po-router').innerHTML = routersCache.map(r =>
        `<option value="${esc(r.name)}">${esc(r.name)}</option>`).join('');
    $('#po-id').value = data ? data.id : '';
    $('#po-name').value = data ? data.pool_name : '';
    $('#po-range').value = data ? data.range_ip : '';
    $('#po-router').value = data ? data.routers : (routersCache[0] ? routersCache[0].name : '');
    openModal('pool-modal');
}

function editPool(id) {
    ipcRenderer.invoke('pools:list').then(list => {
        const p = list.find(x => x.id === id);
        if (p) openPoolModal(p);
    });
}

async function deletePool(id) {
    if (!confirm('Hapus pool ini?')) return;
    await ipcRenderer.invoke('pools:delete', id);
    loadPools();
}

/* ============ SETTINGS ============ */
async function loadSettings() {
    const cfg = await ipcRenderer.invoke('settings:get');
    $('#st-company').value = cfg.company_name || '';
    $('#st-address').value = cfg.company_address || '';
    $('#st-phone').value = cfg.company_phone || '';
    $('#st-email').value = cfg.company_email || '';
    $('#st-note').value = cfg.invoice_note || '';
    loadAbout();
    loadWaPanel();
    loadAiPanel();
}

/* ===== Panel Otomatis: Isolir & Aktifasi ===== */
async function loadAiPanel() {
    const res = await ipcRenderer.invoke('isolir:auto:get');
    $('#ai-enabled').checked = !!res.enabled;
    $('#ai-grace').value = res.grace || 0;
    $('#ai-status').textContent = res.enabled ? 'aktif (toleransi ' + (res.grace || 0) + ' hari)' : 'nonaktif';
    const box = $('#ai-result');
    if (res.lastResult) {
        const r = res.lastResult;
        box.style.display = 'block';
        box.className = 'test-result info';
        const t = new Date(r.at);
        box.textContent = 'Pemeriksaan terakhir ' + t.toLocaleString('id-ID') + ' — ' + r.note +
            (r.errors && r.errors.length ? ' | masalah: ' + r.errors.join('; ') : '');
    }
}

$('#btn-ai-save').addEventListener('click', async () => {
    await ipcRenderer.invoke('isolir:auto:save', {
        enabled: $('#ai-enabled').checked,
        grace: Number($('#ai-grace').value) || 0
    });
    $('#ai-status').textContent = $('#ai-enabled').checked
        ? 'aktif (toleransi ' + (Number($('#ai-grace').value) || 0) + ' hari)'
        : 'nonaktif';
    const box = $('#ai-result');
    box.style.display = 'block';
    box.className = 'test-result ok';
    box.textContent = '✓ Pengaturan otomatis tersimpan.';
});

$('#btn-ai-run').addEventListener('click', async () => {
    const btn = $('#btn-ai-run');
    btn.disabled = true;
    btn.textContent = 'Memeriksa router...';
    const box = $('#ai-result');
    box.style.display = 'block';
    box.className = 'test-result info';
    box.textContent = 'Menghubungi router — bisa sampai ±1,5 menit bila tunnel sedang lambat...';
    const res = await ipcRenderer.invoke('isolir:auto:run');
    btn.disabled = false;
    btn.textContent = 'Jalankan Pemeriksaan Sekarang';
    if (!res.ok) {
        box.className = 'test-result fail';
        box.textContent = '✗ ' + (res.error || 'gagal');
        return;
    }
    box.className = 'test-result ok';
    box.textContent = '✓ Diperiksa ' + res.checked + ' pelanggan — ' + res.note +
        (res.cut.length ? ' | diisolir: ' + res.cut.join(', ') : '') +
        (res.restored.length ? ' | diaktifkan: ' + res.restored.join(', ') : '') +
        (res.errors.length ? ' | masalah: ' + res.errors.join('; ') : '');
});

// ===== Panel pengaturan bot: template, kirim otomatis, jeda, uji, log =====
let waCfg = {}; // cache konfigurasi bot (template dsb) — dipakai saat WA manual

async function loadWaPanel() {
    waCfg = await ipcRenderer.invoke('wa:config:get');
    $('#wa-template').value = waCfg.wa_template || '';
    $('#wa-template-aktif').value = waCfg.wa_template_aktif || '';
    $('#wa-template-receipt').value = waCfg.wa_template_receipt || '';
    $('#wa-template-renew').value = waCfg.wa_template_renew || '';
    $('#wa-auto').checked = waCfg.wa_auto_enabled === '1';
    $('#wa-auto-time').value = waCfg.wa_auto_time || '09:00';
    $('#wa-delay-min').value = waCfg.wa_delay_min || 20;
    $('#wa-delay-max').value = waCfg.wa_delay_max || 40;
    renderWaLogs(await ipcRenderer.invoke('wa:logs'));
}

function renderWaLogs(logs) {
    const box = $('#wa-logs');
    if (!box) return;
    box.innerHTML = (logs || []).length ? logs.map(l => `
        <div>${l.ok ? '✅' : '❌'} <span class="mono">+${esc(l.number)}</span> ${esc(l.label || '')} <span class="muted">— ${esc(l.ts || '')}${l.error ? ' · ' + esc(l.error) : ''}</span></div>
    `).join('') : 'Belum ada pengiriman tercatat.';
}

$('#btn-wa-savecfg').addEventListener('click', async () => {
    const min = parseInt($('#wa-delay-min').value) || 20;
    const max = parseInt($('#wa-delay-max').value) || 40;
    await ipcRenderer.invoke('wa:config:save', {
        wa_template: $('#wa-template').value,
        wa_template_aktif: $('#wa-template-aktif').value,
        wa_template_receipt: $('#wa-template-receipt').value,
        wa_template_renew: $('#wa-template-renew').value,
        wa_auto_enabled: $('#wa-auto').checked ? '1' : '0',
        wa_auto_time: $('#wa-auto-time').value || '09:00',
        wa_delay_min: String(min),
        wa_delay_max: String(Math.max(min, max))
    });
    alert('Pengaturan bot tersimpan.');
});

$('#btn-wa-test').addEventListener('click', async () => {
    const num = waNumber($('#wa-test-num').value);
    if (!num) { alert('Isi nomor uji dulu (contoh: 08xxx atau 62xxx).'); return; }
    const r = await ipcRenderer.invoke('wa:test-send', { to: num });
    if (r && r.ok !== false) alert('3 pesan uji (hutang / halus / konfirmasi) masuk antrean — cek WhatsApp penerima dalam beberapa menit.');
    else alert('Gagal: ' + ((r && r.error) || 'tidak diketahui'));
});

/* ============ MONITOR PPPOE ============ */
let monTimer = null;

async function loadMonitor() {
    if (!routersCache.length) routersCache = await ipcRenderer.invoke('routers:list');
    const sel = $('#mon-router');
    const current = sel.value;
    sel.innerHTML = routersCache.map(r =>
        `<option value="${r.id}">${esc(r.name)} — ${esc(r.ip_address)}</option>`).join('');
    if (current) sel.value = current;
    await refreshMonitor();
    setMonInterval();
}

async function refreshMonitor() {
    const routerId = Number($('#mon-router').value);
    if (!routerId) {
        $('#mon-status').style.display = 'block';
        $('#mon-status').textContent = 'Belum ada router — tambahkan dulu di menu Router';
        $('#mon-tbody').innerHTML = '';
        return;
    }
    if (!customersCache.length) customersCache = await ipcRenderer.invoke('customers:list');
    const blockedNames = new Set(
        customersCache.filter(c => Number(c.overdue_count) > 0 && Number(c.block_pool) > 0)
            .map(c => (c.pppoe_username || '').toLowerCase())
    );
    const status = $('#mon-status');
    status.style.display = 'block';
    status.textContent = 'Menghubungi router...';
    const res = await ipcRenderer.invoke('monitor:list', routerId);
    if (!res.ok) {
        status.innerHTML = `⚠️ ${esc(res.error)}`;
        $('#mon-online').textContent = '-';
        $('#mon-offline').textContent = '-';
        $('#mon-tbody').innerHTML = '';
        $('#mon-offline-tbody').innerHTML = '';
        return;
    }
    status.style.display = 'none';
    $('#mon-online').textContent = res.sessions.length;
    $('#mon-version').textContent = `v${res.version} · ${res.boardName}`;
    $('#mon-uptime').textContent = res.uptime;
    $('#mon-cpu').textContent = res.cpuLoad + '%';

    const offlineRows = res.offline || [];
    const offCount = $('#mon-offline');
    offCount.textContent = offlineRows.length;
    offCount.style.color = offlineRows.length > 0 ? '#dc2626' : '';
    $('#mon-offline-tbody').innerHTML = offlineRows.length ? offlineRows.map(c => `
        <tr>
            <td><strong>${esc(c.fullname)}</strong></td>
            <td class="mono">${esc(c.pppoe_user)}</td>
            <td>${esc(c.active_plan || '-')}</td>
            <td>${c.active_until ? dateID(c.active_until) : '-'}</td>
            <td class="actions"><button class="btn btn-ghost btn-sm" onclick="showCustomerDebts(${c.id})">Detail</button></td>
        </tr>`).join('') : emptyRow(5, 'Semua pelanggan aktif terhubung');

    monSessionsCache = res.sessions;
    $('#mon-tbody').innerHTML = res.sessions.length ? res.sessions.map(s => {
        const isBlocked = blockedNames.has((s.name || '').toLowerCase());
        return `
        <tr class="row-usage" style="cursor:pointer;" onclick="openUsage('${esc(s.name)}')" title="Klik untuk detail & pemakaian">
            <td><strong class="mono-link">${esc(s.name)}</strong>${isBlocked ? ' <span class="pill pill-danger">Blokir</span>' : ''}</td>
            <td class="mono">${esc(s.address || '-')}</td>
            <td class="mono">${esc(s.callerId || '-')}</td>
            <td class="mono">${esc(s.uptime)}</td>
            <td><span class="pill ${isBlocked ? 'pill-danger' : 'pill-ok'}">${isBlocked ? 'Blokir' : 'Online'}</span></td>
            <td class="actions">
                <button class="btn btn-danger btn-sm" onclick="event.stopPropagation();disconnectPppoe('${esc(s.id)}')">Disconnect</button>
            </td>
        </tr>`;
    }).join('') : emptyRow(6, 'Tidak ada sesi PPPoE aktif');
}

let usageChart = null;
let monSessionsCache = [];

async function openUsage(username) {
    const s = (monSessionsCache || []).find(x => x.name === username);
    $('#us-name').textContent = username;
    $('#us-avatar').textContent = (username[0] || 'U').toUpperCase();
    $('#us-ip').textContent = s ? (s.address || '-') : '-';
    $('#us-mac').textContent = s ? (s.callerId || '-') : '-';
    $('#us-uptime').textContent = s ? (s.uptime || '-') : '-';
    $('#us-iface').textContent = '<pppoe-' + username + '>';
    const statusEl = $('#us-status');
    if (s) { statusEl.style.display = 'inline-block'; statusEl.textContent = 'Online'; }
    else { statusEl.style.display = 'none'; }

    const cust = (customersCache || []).find(c => (c.pppoe_username || '').toLowerCase() === username.toLowerCase());
    const sub = [];
    if (cust) sub.push(cust.fullname);
    const plan = cust && activePlanOf(cust);
    if (plan) sub.push(plan);
    $('#us-sub').textContent = sub.join(' · ') || 'PPPoE';

    const res = await ipcRenderer.invoke('usage:get', username);
    if (!res.ok) return;
    const B = (v) => {
        v = Number(v) || 0;
        if (v >= 1073741824) return (v / 1073741824).toFixed(2) + ' GB';
        if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB';
        return (v / 1024).toFixed(0) + ' KB';
    };
    $('#us-day-rx').textContent = B(res.today.rx);
    $('#us-day-tx').textContent = B(res.today.tx);
    $('#us-mon-rx').textContent = B(res.month.rx);
    $('#us-mon-tx').textContent = B(res.month.tx);

    openModal('usage-modal');

    // grafik 30 hari (bar rx + tx, satuan GB)
    const labels = res.daily.map(r => r.day.slice(5).split('-').reverse().join('/'));
    const gb = (v) => +((Number(v) || 0) / 1073741824).toFixed(2);
    if (usageChart) {
        usageChart.data.labels = labels;
        usageChart.data.datasets[0].data = res.daily.map(r => gb(r.rx));
        usageChart.data.datasets[1].data = res.daily.map(r => gb(r.tx));
        usageChart.update();
        return;
    }
    usageChart = new Chart($('#usage-chart'), {
        type: 'bar',
        data: {
            labels,
            datasets: [
                { label: 'Unduh (GB)', data: res.daily.map(r => gb(r.rx)), backgroundColor: '#2563eb', borderRadius: 3, maxBarThickness: 18 },
                { label: 'Unggah (GB)', data: res.daily.map(r => gb(r.tx)), backgroundColor: '#10d435', borderRadius: 3, maxBarThickness: 18 }
            ]
        },
        options: {
            responsive: true, maintainAspectRatio: false,
            plugins: { legend: { display: true, labels: { boxWidth: 12 } }, tooltip: { callbacks: { label: c => c.dataset.label + ': ' + c.raw + ' GB' } } },
            scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true, ticks: { callback: v => v + 'G' }, title: { display: true, text: 'GB' } } }
        }
    });
}

function activePlanOf(cust) {
    return cust.active_plan || null;
}

function setMonInterval() {
    const sec = Number($('#mon-refresh').value);
    if (monTimer) { clearInterval(monTimer); monTimer = null; }
    if (sec > 0) monTimer = setInterval(() => {
        if ($('#monitor').classList.contains('active')) refreshMonitor();
    }, sec * 1000);
}

async function disconnectPppoe(dotId) {
    if (!confirm('Putuskan sesi PPPoE ini?')) return;
    const res = await ipcRenderer.invoke('monitor:disconnect', {
        router_id: Number($('#mon-router').value),
        dotId
    });
    if (!res.ok) { alert(res.error); return; }
    refreshMonitor();
}

$('#mon-router').addEventListener('change', refreshMonitor);
$('#mon-refresh').addEventListener('change', setMonInterval);
$('#btn-mon-refresh').addEventListener('click', refreshMonitor);

/* ============ QUEUE & PROFIL ============ */
let qTimer = null;
let qProfilesCache = [];

function qHumanize(v) {
    return fmtBpsPair(v);
}

function qCustomerOf(name) {
    // nama queue dinamis = "<pppoe-<username>>" — lepas tanda <>, lalu awalan pppoe-
    const clean = String(name || '').replace(/[<>]/g, '').replace(/^pppoe-/i, '');
    const c = customersCache.find((x) => (x.pppoe_username || x.username) === clean);
    return c ? c.fullname : '';
}

// "7000000/7000000" (bps) → "7M / 7M" ; "101768/190600" → "101.8k / 190.6k"
function fmtBpsPair(v) {
    const raw = String(v || '').trim();
    if (!raw || raw === '-') return '-';
    const one = (s) => {
        const n = Number(s);
        if (!isFinite(n)) return s;
        if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'G';
        if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
        if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
        return String(n);
    };
    return esc(raw.split('/').map(one).join(' / '));
}

// "663183979/6920692218" (byte) → "663 MB / 6.9 GB"
function fmtBytesPair(v) {
    const raw = String(v || '').trim();
    if (!raw || raw === '-') return '-';
    const oneB = (n) => {
        if (!isFinite(n) || n <= 0) return '0';
        if (n >= 1073741824) return parseFloat((n / 1073741824).toFixed(2)) + ' GB';
        if (n >= 1048576) return parseFloat((n / 1048576).toFixed(1)) + ' MB';
        if (n >= 1024) return Math.round(n / 1024) + ' KB';
        return n + ' B';
    };
    return esc(raw.split('/').map((s) => oneB(Number(s))).join(' / '));
}

// rate-limit profil: "7M/7M 8M/8M 5152k/5152k 10/10 8" → utama "7M / 7M", sisa = burst
function fmtRateLimit(raw) {
    const s = String(raw || '').trim();
    if (!s) return { main: '-', burst: '' };
    const parts = s.split(/\s+/);
    const main = parts[0].split('/').join(' / ');
    const burst = parts.length > 1 ? 'burst ' + parts.slice(1).join(' ') : '';
    return { main: esc(main), burst: esc(burst) };
}

async function loadQueues() {
    if (!routersCache.length) routersCache = await ipcRenderer.invoke('routers:list');
    const sel = $('#q-router');
    const current = sel.value;
    sel.innerHTML = routersCache.map((r) =>
        `<option value="${r.id}">${esc(r.name)} — ${esc(r.ip_address)}</option>`).join('');
    if (current) sel.value = current;
    if (!bandwidthsCache.length) bandwidthsCache = await ipcRenderer.invoke('bandwidths:list');
    if (!customersCache.length) customersCache = await ipcRenderer.invoke('customers:list');
    await refreshQueues();
    setQInterval();
}

async function refreshQueues() {
    const routerId = Number($('#q-router').value);
    const status = $('#q-status');
    if (!routerId) {
        status.style.display = 'block';
        status.textContent = 'Belum ada router — tambahkan dulu di menu Router';
        $('#q-tbody').innerHTML = '';
        $('#qp-tbody').innerHTML = '';
        return;
    }
    status.style.display = 'block';
    status.textContent = 'Menghubungi router...';
    const res = await ipcRenderer.invoke('queues:list', routerId);
    if (!res.ok) {
        status.innerHTML = `⚠️ ${esc(res.error)}`;
        $('#q-tbody').innerHTML = emptyRow(6, 'Router belum menjawab — tunnel sering salah-forwarding sementara; otomatis dicoba lagi tiap beberapa detik');
        $('#qp-tbody').innerHTML = emptyRow(5, 'Menunggu router merespons...');
        return;
    }
    status.style.display = 'none';

    $('#q-tbody').innerHTML = res.queues.length ? res.queues.map((q) => `
        <tr>
            <td class="mono">${esc(q.name)}</td>
            <td class="mono">${esc(q.target || '-')}</td>
            <td class="mono">${fmtBpsPair(q.maxLimit)}</td>
            <td class="mono">${fmtBpsPair(q.rate)}</td>
            <td class="mono">${fmtBytesPair(q.bytes)}</td>
            <td>${esc(qCustomerOf(q.name) || '-')}</td>
        </tr>`).join('') : emptyRow(6, 'Tidak ada queue aktif — profil PPPoE belum memakai rate-limit, atau tidak ada sesi online');

    qProfilesCache = res.profiles;
    $('#qp-tbody').innerHTML = res.profiles.length ? res.profiles.map((p) => {
        const used = customersCache.filter((c) => c.active_plan === p.name).length;
        const rl = fmtRateLimit(p.rateLimit);
        return `
        <tr title="${esc(p.rateLimit || '')}">
            <td><strong>${esc(p.name)}</strong></td>
            <td class="mono">${rl.main === '-' ? '<span class="muted">— tanpa batas —</span>' : rl.main + (rl.burst ? ' <span class="muted" style="font-size:11px;">(' + rl.burst + ')</span>' : '')}</td>
            <td class="mono">${esc(p.remoteAddress || '-')}</td>
            <td>${used}</td>
            <td class="actions">
                <button class="btn btn-primary btn-sm" onclick="openRateModal('${esc(p.id)}', '${esc(p.name)}', '${esc(p.rateLimit)}')">Ubah Speed</button>
            </td>
        </tr>`;
    }).join('') : emptyRow(5, 'Tidak ada profil PPPoE di router');
}

function setQInterval() {
    const sec = Number($('#q-refresh').value);
    if (qTimer) { clearInterval(qTimer); qTimer = null; }
    if (sec > 0) qTimer = setInterval(() => {
        if ($('#queues').classList.contains('active')) refreshQueues();
    }, sec * 1000);
}

function openRateModal(dotId, name, currentRate) {
    $('#rate-title').textContent = 'Ubah Speed Profil: ' + name;
    // input hanya pasangan utama (format valid utk router); burst asli ditampilkan sbg info
    const parts = String(currentRate || '').trim().split(/\s+/);
    $('#rp-rate').value = parts[0] || '';
    $('#rp-info').textContent = parts.length > 1 ? 'Rate-limit penuh saat ini: ' + currentRate : '';
    $('#rp-preset').innerHTML = '<option value="">— pilih preset —</option>' + bandwidthsCache.map((b) => {
        const val = (b.rate_up + b.rate_up_unit.charAt(0) + '/' + b.rate_down + b.rate_down_unit.charAt(0)).toLowerCase();
        return `<option value="${esc(val)}">${esc(b.name_bw)} — naik ${esc(b.rate_up + b.rate_up_unit)} / turun ${esc(b.rate_down + b.rate_down_unit)} (${esc(val)})</option>`;
    }).join('');
    $('#rp-preset').dataset.dotId = dotId;
    openModal('rate-modal');
}

$('#rp-preset').addEventListener('change', (e) => {
    if (e.target.value) $('#rp-rate').value = e.target.value;
});

$('#btn-rate-save').addEventListener('click', async () => {
    const dotId = $('#rp-preset').dataset.dotId;
    const rate = $('#rp-rate').value.trim();
    if (!rate) { $('#rp-info').textContent = 'Isi rate-limit dulu.'; return; }
    if (!confirm('Ubah rate-limit profil di router menjadi "' + rate + '"?\n\nBerlaku untuk semua pelanggan profil ini; sesi online perlu reconnect agar batas baru aktif.')) return;
    const btn = $('#btn-rate-save');
    btn.disabled = true;
    btn.textContent = 'Menyimpan...';
    const res = await ipcRenderer.invoke('profiles:setrate', {
        router_id: Number($('#q-router').value),
        dotId,
        rate_limit: rate
    });
    btn.disabled = false;
    btn.textContent = 'Simpan ke Router';
    if (!res.ok) { $('#rp-info').textContent = 'Gagal: ' + res.error; return; }
    closeModal('rate-modal');
    refreshQueues();
});

$('#q-router').addEventListener('change', refreshQueues);
$('#q-refresh').addEventListener('change', setQInterval);
$('#btn-q-refresh').addEventListener('click', refreshQueues);

/* ============ LOADERS MAP ============ */
const LOADERS = {
    'dashboard': loadDashboard,
    'customers': loadCustomers,
    'active': loadActive,
    'recharge': loadRecharge,
    'plans': loadPlans,
    'bandwidths': loadBandwidths,
    'debts': loadDebts,
    'reports-daily': loadReportsDaily,
    'reports-history': loadReportsHistory,
    'routers': loadRouters,
    'queues': loadQueues,
    'pools': loadPools,
    'settings': loadSettings,
    'monitor': loadMonitor
};

/* ============ EVENTS ============ */
$('#debt-filter').addEventListener('change', loadDebts);
$('#rc-plan').addEventListener('change', updateRechargePreview);
$('#btn-run-report').addEventListener('click', runReport);

$('#btn-add-customer').addEventListener('click', () => openCustomerModal(null));

$('#customer-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = {
        fullname: $('#cu-fullname').value.trim(),
        username: $('#cu-username').value.trim(),
        pppoe_username: $('#cu-pppoe-username').value.trim(),
        pppoe_password: $('#cu-pppoe-password').value.trim(),
        pppoe_ip: $('#cu-pppoe-ip').value.trim(),
        address: $('#cu-address').value.trim(),
        phonenumber: $('#cu-phone').value.trim(),
        email: $('#cu-email').value.trim(),
        status: $('#cu-status').value
    };
    const id = $('#cu-id').value;
    if (id) {
        data.id = Number(id);
        await ipcRenderer.invoke('customers:update', data);
    } else {
        await ipcRenderer.invoke('customers:add', data);
    }
    closeModal('customer-modal');
    loadCustomers();
});

$('#debt-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await ipcRenderer.invoke('debts:add', {
        customer_id: Number($('#db-customer').value),
        description: $('#db-description').value.trim(),
        amount: Number($('#db-amount').value),
        due_date: $('#db-due').value
    });
    closeModal('debt-modal');
    loadDebts();
});

$('#pay-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await ipcRenderer.invoke('debts:pay', {
        debt_id: Number($('#pay-debt-id').value),
        method: $('#pay-method').value
    });
    if (!res.ok) { alert(res.error); return; }
    closeModal('pay-modal');
    if (payReturnView) {
        const id = payReturnView;
        payReturnView = null;
        await loadCustomers();
        showCustomerDebts(id);
        return;
    }
    loadDebts();
});

$('#btn-pay-partial').addEventListener('click', () => openPartialModal());

$('#cd-partial').addEventListener('click', () => {
    closeModal('cust-debt-modal');
    openPartialModal(custDebtId);
});

$('#pp-customer').addEventListener('change', updatePartialInfo);

$('#partial-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await ipcRenderer.invoke('debts:pay-partial', {
        customer_id: Number($('#pp-customer').value),
        amount: Number($('#pp-amount').value),
        method: $('#pp-method').value
    });
    if (!res.ok) { alert(res.error); return; }
    closeModal('partial-modal');
    let msg = `Pembayaran diterapkan ke ${res.settled} tagihan (dilunaskan penuh).`;
    if (res.remainingDebt > 0) msg += `\nSisa utang: ${fmtIDR(res.remainingDebt)}`;
    if (res.excess > 0) msg += `\nKelebihan ${fmtIDR(res.excess)} masuk saldo pelanggan.`;
    alert(msg);
    loadDebts();
    loadDashboard();
});

$('#btn-recharge').addEventListener('click', openRechargeModal);

$('#recharge-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await ipcRenderer.invoke('transactions:create', {
        customer_id: Number($('#rc-customer').value),
        plan_id: Number($('#rc-plan').value),
        method: $('#rc-method').value,
        is_paid: $('#rc-paid').value === '1'
    });
    if (!res.ok) { alert(res.error); return; }
    if (res.router_sync) alert(res.router_sync);
    closeModal('recharge-modal');
    loadRecharge();
});

$('#btn-add-plan').addEventListener('click', async () => {
    if (!bandwidthsCache.length) bandwidthsCache = await ipcRenderer.invoke('bandwidths:list');
    if (!routersCache.length) routersCache = await ipcRenderer.invoke('routers:list');
    if (!poolsCache.length) poolsCache = await ipcRenderer.invoke('pools:list');
    if (!plansCache.length) plansCache = await ipcRenderer.invoke('plans:list');
    openPlanModal(null);
});

$('#plan-search').addEventListener('input', renderPlans);
$('#plan-f-status').addEventListener('change', renderPlans);
$('#plan-f-prepaid').addEventListener('change', renderPlans);
$('#plan-f-router').addEventListener('change', renderPlans);
$('#pl-validity-unit').addEventListener('change', () => {
    const unit = $('#pl-validity-unit').value;
    // Period: 1 Periode = 1 bulan berakhir tgl tagihan — kolom "Masa Aktif" hari disembunyikan
    $('#pl-validity-group').style.display = unit === 'Period' ? 'none' : 'block';
    // tanggal tagihan tampil untuk Period & Months (bulanan)
    $('#pl-expired-date-group').style.display = unit !== 'Days' ? 'block' : 'none';
});

$('#plan-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await ipcRenderer.invoke('plans:save', {
        id: $('#pl-id').value ? Number($('#pl-id').value) : null,
        name_plan: $('#pl-name').value.trim(),
        id_bw: Number($('#pl-bandwidth').value) || 0,
        id_pool: Number($('#pl-pool').value) || 0,
        price: Number($('#pl-price').value),
        price_old: $('#pl-price-old').value || '',
        validity: Number($('#pl-validity').value),
        validity_unit: $('#pl-validity-unit').value,
        expired_date: Number($('#pl-expired-date').value) || 20,
        plan_expired: Number($('#pl-plan-expired').value) || 0,
        block_pool: Number($('#pl-block-pool').value) || 0,
        routers: $('#pl-router').value,
        device: $('#pl-device').value.trim() || 'MikrotikPppoe',
        prepaid: $('#pl-prepaid').value,
        plan_type: $('#pl-plan-type').value,
        enabled: $('#pl-enabled').value === '1'
    });
    closeModal('plan-modal');
    loadPlans();
});
$('#btn-add-bandwidth').addEventListener('click', () => openBandwidthModal(null));

$('#bw-down').addEventListener('input', () => { autoBurst(); autoUpload(); });
$('#bw-down-unit').addEventListener('change', () => { autoBurst(); autoUpload(); });
$('#bw-up').addEventListener('input', () => { autoBurst(); bwUploadEdited = true; if ($('#bw-up').value !== $('#bw-down').value) $('#bw-symmetric').checked = false; });
$('#bw-up-unit').addEventListener('change', () => { if ($('#bw-up-unit').value !== $('#bw-down-unit').value) $('#bw-symmetric').checked = false; });
$('#bw-symmetric').addEventListener('change', (e) => { if (e.target.checked) { bwUploadEdited = false; autoUpload(); autoBurst(); } });
['bwin-bup', 'bwin-bdown', 'bwin-dur', 'bwin-prio', 'bwin-th', 'bwin-la'].forEach(id =>
    $('#' + id).addEventListener('input', autoBurst));
$('#bw-burst').addEventListener('input', () => { bwBurstEdited = true; });

$('#bandwidth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await ipcRenderer.invoke('bandwidths:save', {
        id: $('#bw-id').value ? Number($('#bw-id').value) : null,
        name_bw: $('#bw-name').value.trim(),
        rate_down: Number($('#bw-down').value),
        rate_down_unit: $('#bw-down-unit').value,
        rate_up: Number($('#bw-up').value),
        rate_up_unit: $('#bw-up-unit').value,
        burst: $('#bw-burst').value.trim()
    });
    closeModal('bandwidth-modal');
    loadBandwidths();
});

/* ============ GENERATE PROFIL BANDWIDTH ============ */
function parseSpeedList(text, defaultUnit) {
    const out = [];
    const parts = String(text).split(/[\n,;]+/).map(s => s.trim()).filter(Boolean);
    for (const p of parts) {
        const m = p.match(/^(\d+(?:\.\d+)?)\s*(k|m|M|K)?$/);
        if (!m) continue;
        const num = Number(m[1]);
        let unit = defaultUnit;
        let suffix;
        const sfx = (m[2] || '').toLowerCase();
        if (sfx === 'k') { unit = 'Kbps'; suffix = 'k'; }
        else if (sfx === 'm') { unit = 'Mbps'; suffix = 'M'; }
        else suffix = defaultUnit === 'Kbps' ? 'k' : 'M';
        out.push({ num, unit, suffix });
    }
    return out;
}

function buildGenPreview() {
    const unit = $('#bg-unit').value;
    const pattern = $('#bg-pattern').value.trim() || 'PPPOE-{speed}';
    const items = parseSpeedList($('#bg-list').value, unit);
    const withBurst = $('#bg-burst').checked;
    $('#bg-preview').textContent = items.length
        ? 'Akan dibuat: ' + items.map(i => {
            const name = pattern.replace('{speed}', i.num + i.suffix);
            const burst = withBurst ? ` burst: ${buildRateLimitString(i.num, i.num, Math.round(i.num * 1.15), Math.round(i.num * 1.15), 10, 8, 73.6, 49, i.suffix)}` : '';
            return `${name}${burst}`;
        }).join('  |  ')
        : 'Masukkan daftar kecepatan yang valid';
}

$('#btn-gen-bw').addEventListener('click', () => {
    $('#bwgen-form').reset();
    $('#bg-pattern').value = 'PPPOE-{speed}';
    $('#bg-burst').checked = true;
    buildGenPreview();
    openModal('bwgen-modal');
});

$('#bg-list').addEventListener('input', buildGenPreview);
$('#bg-unit').addEventListener('change', buildGenPreview);
$('#bg-pattern').addEventListener('input', buildGenPreview);
$('#bg-burst').addEventListener('change', buildGenPreview);

$('#bwgen-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const unit = $('#bg-unit').value;
    const pattern = $('#bg-pattern').value.trim() || 'PPPOE-{speed}';
    const withBurst = $('#bg-burst').checked;
    const items = parseSpeedList($('#bg-list').value, unit);
    if (!items.length) { alert('Daftar kecepatan tidak valid'); return; }
    const list = items.map(i => ({
        name_bw: pattern.replace('{speed}', i.num + i.suffix),
        rate_down: i.num,
        rate_down_unit: i.unit,
        rate_up: i.num,
        rate_up_unit: i.unit,
        burst: withBurst ? buildRateLimitString(i.num, i.num, Math.round(i.num * 1.15), Math.round(i.num * 1.15), 10, 8, 73.6, 49, i.suffix) : ''
    }));
    const res = await ipcRenderer.invoke('bandwidths:generate', list);
    if (!res.ok) { alert(res.error || 'Gagal generate'); return; }
    closeModal('bwgen-modal');
    alert(`Profil dibuat: ${res.created}` + (res.skipped ? ` — dilewati (nama sudah ada): ${res.skipped}` : ''));
    loadBandwidths();
});

const MONTHS_FULL = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

$('#btn-add-debt').addEventListener('click', async () => {
    await loadCustomerOptions();
    $('#debt-form').reset();
    const now = new Date();
    $('#db-description').value = 'Tagihan ' + MONTHS_FULL[now.getMonth()] + ' ' + now.getFullYear();
    const due = new Date(now);
    due.setDate(due.getDate() + 7);
    $('#db-due').value = due.toISOString().slice(0, 10);
    openModal('debt-modal');
});

$('#btn-gen-debts').addEventListener('click', async () => {
    const ok = confirm('Buat tagihan bulan ini untuk SEMUA pelanggan aktif yang belum punya tagihan bulan ini?\n\n' +
        'Jumlah & jatuh tempo mengikuti paket terakhir masing-masing pelanggan.\n' +
        'Pelanggan yang layanannya sudah berakhir / sudah punya tagihan bulan ini otomatis dilewati.');
    if (!ok) return;
    const btn = $('#btn-gen-debts');
    btn.disabled = true;
    btn.textContent = 'Memproses...';
    const res = await ipcRenderer.invoke('debts:generate');
    btn.disabled = false;
    btn.textContent = 'Generate Tagihan Bulan Ini';
    if (!res.ok) { alert('Gagal: ' + (res.error || 'tidak diketahui')); return; }
    alert('Selesai.\n\n' +
        'Dibuat    : ' + res.created + ' tagihan\n' +
        'Dilewati  : ' + res.skipped + ' pelanggan\n' +
        'Total     : ' + fmtIDR(res.total) + '\n\n' +
        'Periode: ' + res.bulan);
    loadDebts();
    renderTodo(await ipcRenderer.invoke('overview:actions'));
});

$('#btn-add-router').addEventListener('click', () => openRouterModal(null));

let rtTesting = false;

function showRouterTest(res) {
    const box = $('#rt-test-result');
    box.style.display = 'block';
    if (res.ok) {
        box.className = 'test-result ok';
        box.innerHTML = `✅ <strong>Terhubung!</strong> RouterOS v${esc(res.version)} · ${esc(res.board)} · uptime ${esc(res.uptime)}`;
    } else {
        box.className = 'test-result fail';
        box.innerHTML = `❌ <strong>Gagal:</strong> ${esc(res.error)}`;
    }
}

async function runRouterTest() {
    if (rtTesting) return null;
    rtTesting = true;
    const btn = $('#btn-test-router');
    btn.disabled = true;
    btn.classList.add('testing');
    btn.textContent = 'Menguji...';
    const res = await ipcRenderer.invoke('routers:test', {
        id: $('#rt-id').value ? Number($('#rt-id').value) : null,
        ip: $('#rt-ip').value.trim(),
        port: Number($('#rt-port').value) || 8728,
        username: $('#rt-username').value.trim(),
        password: $('#rt-password').value.trim()
    });
    rtTesting = false;
    btn.disabled = false;
    btn.classList.remove('testing');
    btn.textContent = 'Test Koneksi';
    showRouterTest(res);
    return res;
}

$('#btn-test-router').addEventListener('click', runRouterTest);

$('#router-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const box = $('#rt-test-result');
    box.className = 'test-result info';
    box.style.display = 'block';
    box.textContent = 'Test koneksi dulu sebelum menyimpan...';
    const res = await runRouterTest();
    if (!res.ok) {
        const keep = confirm('Test koneksi GAGAL: ' + res.error + '\n\nSimpan router tetap?');
        if (!keep) return;
    }
    await ipcRenderer.invoke('routers:save', {
        id: $('#rt-id').value ? Number($('#rt-id').value) : null,
        name: $('#rt-name').value.trim(),
        ip_address: $('#rt-ip').value.trim(),
        api_port: Number($('#rt-port').value) || 8728,
        username: $('#rt-username').value.trim(),
        password: $('#rt-password').value.trim(),
        status: res.ok ? 'Online' : 'Offline'
    });
    closeModal('router-modal');
    loadRouters();
});

$('#btn-add-pool').addEventListener('click', async () => {
    if (!routersCache.length) routersCache = await ipcRenderer.invoke('routers:list');
    openPoolModal(null);
});

$('#pool-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await ipcRenderer.invoke('pools:save', {
        id: $('#po-id').value ? Number($('#po-id').value) : null,
        pool_name: $('#po-name').value.trim(),
        range_ip: $('#po-range').value.trim(),
        routers: $('#po-router').value
    });
    closeModal('pool-modal');
    loadPools();
});

$('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await ipcRenderer.invoke('settings:save', {
        company_name: $('#st-company').value.trim(),
        company_address: $('#st-address').value.trim(),
        company_phone: $('#st-phone').value.trim(),
        company_email: $('#st-email').value.trim(),
        invoice_note: $('#st-note').value.trim()
    });
    const ok = $('#st-saved');
    ok.style.display = 'inline';
    setTimeout(() => { ok.style.display = 'none'; }, 2500);
});

async function loadAbout() {
    const info = await ipcRenderer.invoke('app:info');
    const chips = [
        ['Pelanggan', info.counts.customers],
        ['Paket', info.counts.plans],
        ['Transaksi', info.counts.transactions],
        ['Online', info.counts.activeServices],
        ['Utang', info.counts.debts],
        ['Router', info.counts.routers],
        ['Bandwidth', info.counts.bandwidths],
        ['Pool', info.counts.pools]
    ];
    $('#about-chips').innerHTML = chips.map(([k, v]) =>
        `<div class="about-chip"><small>${esc(k)}</small><strong>${esc(v)}</strong></div>`).join('');

    const sizeMb = (info.dbSize / 1048576).toFixed(2);
    const rows = [
        ['Engine', info.engine],
        ['Versi Aplikasi', 'v' + info.version],
        ['Ukuran Database', sizeMb + ' MB']
    ];
    $('#about-rows').innerHTML = rows.map(([k, v]) =>
        `<div class="kv"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`).join('') +
        `<div class="kv"><span class="k">Lokasi</span><span class="v mono" style="font-size:11px;">${esc(info.dbPath)}</span></div>`;
}

$('#btn-import-sql').addEventListener('click', async () => {
    if (!confirm('Import akan MENGGANTI semua data saat ini (pelanggan, paket, transaksi) dengan isi file .sql. Lanjutkan?')) return;
    const box = $('#import-result');
    box.className = 'test-result info';
    box.style.display = 'block';
    box.textContent = 'Membaca file dump dan mengimpor...';
    const res = await ipcRenderer.invoke('data:import');
    if (res.canceled) { box.style.display = 'none'; return; }
    if (!res.ok) {
        box.className = 'test-result fail';
        box.innerHTML = '❌ Import gagal: ' + esc(res.error);
        return;
    }
    const c = res.counts;
    box.className = 'test-result ok';
    box.innerHTML = `✅ Import berhasil dari <span class="mono">${esc(res.file)}</span><br>` +
        `${c.customers} pelanggan · ${c.plans} paket PPPoE · ${c.bandwidths} bandwidth · ${c.pools} pool · ${c.routers} router · ${c.transactions} transaksi · ${c.recharges || 0} recharges · ${c.appconfig} pengaturan`;
    customersCache = []; plansCache = []; routersCache = []; bandwidthsCache = []; poolsCache = [];
    loadSettings();
    loadCustomers();
    loadAbout();
});

$('#btn-open-db').addEventListener('click', async () => {
    await ipcRenderer.invoke('app:open-db-folder');
});

$('#btn-backup-now').addEventListener('click', async () => {
    const btn = $('#btn-backup-now');
    btn.disabled = true;
    btn.textContent = 'Membackup...';
    const res = await ipcRenderer.invoke('backup:now');
    btn.disabled = false;
    btn.textContent = 'Backup Sekarang';
    const box = $('#backup-result');
    box.style.display = 'block';
    if (res.ok) {
        box.className = 'test-result ok';
        box.textContent = '✓ Backup tersimpan: ' + res.path;
    } else {
        box.className = 'test-result fail';
        box.textContent = '✗ Backup gagal: ' + res.error;
    }
});

/* nav (delegasi klik — semua menu berfungsi walau DOM berubah) */
document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-section]');
    if (btn && btn.dataset.section) showSection(btn.dataset.section);
});

$('#btn-collapse').addEventListener('click', () => {
    document.body.classList.toggle('sidebar-collapsed');
    try { localStorage.setItem('nux-sidebar', document.body.classList.contains('sidebar-collapsed') ? 'collapsed' : 'expanded'); } catch (_) {}
});
try {
    if (localStorage.getItem('nux-sidebar') === 'collapsed') document.body.classList.add('sidebar-collapsed');
} catch (_) {}

$('#customer-search').addEventListener('input', () => renderCustomers(filteredCustomers()));
$('#recharge-search').addEventListener('input', renderRechargeTable);
$('#recharge-status').addEventListener('change', renderRechargeTable);
$('#history-search').addEventListener('input', renderHistory);
$('#history-status').addEventListener('change', renderHistory);
$('#debt-search').addEventListener('input', loadDebts);

/* ============ EXPORT CSV ============ */
function exportCSV(filename, headers, rows) {
    const cell = (v) => '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"';
    const lines = [headers.map(cell).join(';')];
    rows.forEach(r => lines.push(r.map(cell).join(';')));
    const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
}

const money = (v) => String(Math.round(Number(v) || 0));

$('#btn-export-customers').addEventListener('click', () => exportCSV('pelanggan.csv',
    ['id', 'nama', 'username', 'pppoe_user', 'pppoe_password', 'ip', 'alamat', 'telepon', 'email', 'saldo', 'paket_aktif', 'aktif_sampai', 'utang', 'status'],
    customersCache.map(c => [c.id, c.fullname, c.username, c.pppoe_username, c.pppoe_password, c.pppoe_ip, c.address, c.phonenumber, c.email, money(c.balance), c.active_plan || '', c.active_until || '', money(c.unpaid_total), c.status])));

$('#btn-export-active').addEventListener('click', async () => {
    const rows = await ipcRenderer.invoke('transactions:list', { status: 'active' });
    exportCSV('pelanggan_aktif.csv',
        ['invoice', 'pelanggan', 'pppoe_user', 'paket', 'aktivasi', 'kedaluwarsa'],
        rows.map(t => [t.invoice, t.fullname || '', t.username, t.plan_name, t.recharged_on, t.expiration]));
});

$('#btn-export-recharge').addEventListener('click', () => exportCSV('isi_ulang.csv',
    ['invoice', 'pelanggan', 'username', 'paket', 'jumlah', 'metode', 'aktivasi', 'kedaluwarsa', 'status'],
    rechargeCache.map(t => [t.invoice, t.fullname || '', t.username, t.plan_name, money(t.price), t.method, t.recharged_on, t.expiration, t.status])));

$('#btn-export-debts').addEventListener('click', () => exportCSV('utang_tagihan.csv',
    ['pelanggan', 'pppoe_user', 'keterangan', 'jumlah', 'jatuh_tempo', 'status', 'dibayar_pada', 'status_layanan'],
    debtsCache.map(d => {
        const today0 = new Date().toISOString().slice(0, 10);
        let terlambat = 'belum jatuh tempo';
        if (d.due_date && d.due_date < today0) terlambat = 'telat ' + Math.floor((new Date(today0) - new Date(d.due_date + 'T00:00:00')) / 86400000) + ' hari';
        const layanan = (d.active_until && d.active_until >= today0) ? 'sudah di-isi-ulang s/d ' + d.active_until : 'belum di-isi-ulang (layanan putus)';
        return [d.fullname, d.pppoe_username || '', d.description, money(d.amount), d.due_date, terlambat, d.status, d.paid_at || '', layanan];
    })));

$('#btn-export-report').addEventListener('click', () => exportCSV('laporan_harian.csv',
    ['invoice', 'username', 'paket', 'jumlah', 'tanggal', 'metode', 'status'],
    reportCache.map(t => [t.invoice, t.username, t.plan_name, money(t.price), t.recharged_on, t.method, t.status])));

$('#btn-export-history').addEventListener('click', () => exportCSV('riwayat_aktivasi.csv',
    ['invoice', 'pelanggan', 'username', 'paket', 'jumlah', 'aktivasi', 'kedaluwarsa', 'metode', 'status'],
    historyCache.map(t => [t.invoice, t.fullname || '', t.username, t.plan_name, money(t.price), t.recharged_on, t.expiration, t.method, t.status])));

function filteredCustomers() {
    const q = $('#customer-search').value.toLowerCase().trim();
    return customersCache.filter(c =>
        c.fullname.toLowerCase().includes(q) || (c.pppoe_username || '').toLowerCase().includes(q)
    );
}

$$('.close').forEach(btn => btn.addEventListener('click', () => closeModal(btn.dataset.close)));
window.addEventListener('click', (e) => {
    if (e.target.classList.contains('modal')) e.target.style.display = 'none';
});

$('#btn-wa-connect').addEventListener('click', async () => {
    await ipcRenderer.invoke('wa:connect');
    openModal('wa-modal');
    refreshWa();
});
$('#btn-wa-logout').addEventListener('click', async () => {
    if (!confirm('Putuskan sesi WhatsApp bot?')) return;
    await ipcRenderer.invoke('wa:logout');
    refreshWa();
});
$('#btn-wa-all').addEventListener('click', sendAllReminders);

showSection('dashboard');
loadCustomers();
refreshWa();
loadWaPanel();