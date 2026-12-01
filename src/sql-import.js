/* Importer dump MySQL phpNuxBill -> SQLite desktop (tanpa dependensi) */

function unescapeSql(v) {
    let out = '';
    for (let i = 0; i < v.length; i++) {
        const c = v[i];
        if (c === '\\' && i + 1 < v.length) {
            const n = v[++i];
            out += n === 'n' ? '\n' : n === 'r' ? '\r' : n === 't' ? '\t' : n === '0' ? '\0' : n === 'Z' ? '\x1a' : n;
        } else {
            out += c;
        }
    }
    return out;
}

function parseTupleValues(body) {
    const vals = [];
    let cur = '';
    let depth = 0;
    let inStr = false;
    let content = false;
    for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (inStr) {
            if (c === '\\') { cur += c + (body[++i] || ''); content = true; continue; }
            if (c === "'") {
                if (!content) { inStr = false; vals.push(cur.trim()); cur = ''; continue; }
                if (body[i + 1] === "'") { cur += "'"; i++; content = true; continue; }
                inStr = false;
                continue;
            }
            cur += c;
            content = true;
            continue;
        }
        if (c === "'") { inStr = true; content = false; cur += c; continue; }
        if (c === '(') { depth++; cur += c; continue; }
        if (c === ')') { depth--; cur += c; continue; }
        if (c === ',' && depth === 0) { vals.push(cur.trim()); cur = ''; continue; }
        cur += c;
    }
    vals.push(cur.trim());
    return vals.map(v => {
        if (/^NULL$/i.test(v)) return null;
        if (v.startsWith("'") && v.endsWith("'")) return unescapeSql(v.slice(1, -1));
        return v;
    });
}

function extractInsertTuples(text, table) {
    const tuples = [];
    const re = new RegExp('INSERT\\s+INTO\\s+`' + table + '`\\s*(\\([^)]*\\))?\\s*(?:VALUE|VALUES)\\s*', 'gi');
    let m;
    while ((m = re.exec(text)) !== null) {
        const cols = m[1] ? (m[1].match(/`([^`]+)`/g) || []).map(s => s.slice(1, -1)) : null;
        let i = m.index + m[0].length;
        let depth = 0, inStr = false, content = false, tuple = '';
        for (; i < text.length; i++) {
            const c = text[i];
            if (inStr) {
                if (c === '\\') { const n = text[++i] || ''; if (depth > 0) tuple += n; content = true; continue; }
                if (c === "'") {
                    if (!content) { inStr = false; continue; }
                    if (text[i + 1] === "'") { if (depth > 0) tuple += c; i++; content = true; continue; }
                    inStr = false;
                    continue;
                }
                if (depth > 0) tuple += c;
                content = true;
                continue;
            }
            if (c === "'") { inStr = true; content = false; continue; }
            if (c === '(') {
                depth++;
                if (depth === 1) { tuple = ''; continue; }
            }
            if (c === ')') {
                depth--;
                if (depth === 0) { tuples.push({ cols, values: parseTupleValues(tuple) }); tuple = ''; continue; }
            }
            if (c === ';' && depth === 0) break;
            if (depth > 0) tuple += c;
        }
        re.lastIndex = i;
    }
    return tuples;
}

function rowsToObjects(tuples) {
    return tuples.map(t => {
        const o = {};
        t.cols.forEach((c, i) => { o[c] = t.values[i]; });
        return o;
    });
}

function importDump(db, filePath) {
    const text = require('fs').readFileSync(filePath, 'utf8');
    const counts = {};

    const wipe = ['customers', 'bandwidths', 'plans', 'pools', 'routers', 'transactions', 'vouchers', 'debts', 'payments', 'appconfig'];
    for (const t of wipe) db.exec('DELETE FROM ' + t);
    db.exec("DELETE FROM sqlite_sequence WHERE name IN ('customers','bandwidths','plans','pools','routers','transactions','vouchers','appconfig')");

    // POOL
    const pools = rowsToObjects(extractInsertTuples(text, 'tbl_pool'));
    const insPool = db.prepare('INSERT INTO pools (id, pool_name, range_ip, routers) VALUES (?,?,?,?)');
    const poolIdByName = {};
    for (const p of pools) {
        insPool.run(Number(p.id) || null, p.pool_name || '', p.range_ip || '', p.routers || '');
        poolIdByName[p.pool_name] = Number(p.id);
    }
    counts.pools = pools.length;

    // BANDWIDTH
    const bws = rowsToObjects(extractInsertTuples(text, 'tbl_bandwidth'));
    const insBw = db.prepare('INSERT INTO bandwidths (id, name_bw, rate_down, rate_down_unit, rate_up, rate_up_unit, burst) VALUES (?,?,?,?,?,?,?)');
    for (const b of bws) {
        insBw.run(Number(b.id) || null, b.name_bw || '', Number(b.rate_down) || 0, b.rate_down_unit || 'Mbps',
            Number(b.rate_up) || 0, b.rate_up_unit || 'Mbps', b.burst || '');
    }
    counts.bandwidths = bws.length;

    // ROUTERS (host:port dipisah)
    const rts = rowsToObjects(extractInsertTuples(text, 'tbl_routers'));
    const insRt = db.prepare('INSERT INTO routers (id, name, ip_address, api_port, username, password, status) VALUES (?,?,?,?,?,?,?)');
    for (const r of rts) {
        const addr = String(r.ip_address || '');
        const pm = addr.match(/^(.+):(\d+)$/);
        const host = pm ? pm[1] : addr;
        const port = pm ? Number(pm[2]) : 8728;
        insRt.run(Number(r.id) || null, r.name || '', host, port, r.username || '', r.password || '', r.status || 'Offline');
    }
    counts.routers = rts.length;

    // PLANS (pool berupa nama -> resolve id)
    const pls = rowsToObjects(extractInsertTuples(text, 'tbl_plans'));
    const insPlan = db.prepare(`INSERT INTO plans (id, name_plan, type, id_bw, id_pool, price, price_old, validity, validity_unit, routers, enabled, prepaid, plan_type, expired_date, plan_expired, device)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    let planCount = 0;
    for (const p of pls) {
        if (p.type && p.type !== 'PPPOE') continue;
        insPlan.run(Number(p.id) || null, p.name_plan || '', p.type || 'PPPOE', Number(p.id_bw) || 0,
            poolIdByName[p.pool] || 0, Number(p.price) || 0, p.price_old || '', Number(p.validity) || 30,
            p.validity_unit || 'Days', p.routers || '', Number(p.enabled) === 0 ? 0 : 1,
            p.prepaid || 'yes', p.plan_type || 'Personal', Number(p.expired_date) || 20,
            Number(p.plan_expired) || 0, p.device || '');
        planCount++;
    }
    counts.plans = planCount;

    // CUSTOMERS
    const custs = rowsToObjects(extractInsertTuples(text, 'tbl_customers'));
    const insC = db.prepare(`INSERT INTO customers (id, fullname, username, pppoe_username, pppoe_password, pppoe_ip, address, phonenumber, email, balance, service_type, status, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const c of custs) {
        insC.run(Number(c.id) || null, c.fullname || c.username || '', c.username || '',
            c.pppoe_username || '', c.pppoe_password || '', c.pppoe_ip || '',
            c.address || '', c.phonenumber || '', c.email || '', Number(c.balance) || 0,
            c.service_type || 'PPPoE', c.status || 'Active', (c.created_at || '').toString().slice(0, 19).replace('T', ' '));
    }
    counts.customers = custs.length;

    // TRANSACTIONS
    const trx = rowsToObjects(extractInsertTuples(text, 'tbl_transactions'));
    const insT = db.prepare(`INSERT INTO transactions (id, invoice, username, customer_id, plan_id, plan_name, price, recharged_on, expiration, method, type, status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const t of trx) {
        insT.run(Number(t.id) || null, t.invoice || '', t.username || '', Number(t.user_id) || 0, 0,
            t.plan_name || '', Number(t.price) || 0, t.recharged_on || '', t.expiration || '',
            t.method || 'Cash', t.type || 'PPPOE', 'paid');
    }
    counts.transactions = trx.length;

    // USER RECHARGES (aktivasi berjalan di phpNuxBill) — hindari duplikat dgn transaksi
    const rch = rowsToObjects(extractInsertTuples(text, 'tbl_user_recharges'));
    const insR = db.prepare(`INSERT INTO transactions (invoice, username, customer_id, plan_id, plan_name, price, recharged_on, expiration, method, type, status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    const dupCheck = db.prepare('SELECT id FROM transactions WHERE username = ? AND expiration = ? AND plan_name = ? LIMIT 1');
    let rcount = 0;
    for (const r of rch) {
        const uname = r.username || '';
        const exp = r.expiration || '';
        const pname = r.namebp || r.plan_name || '';
        if (!uname || !exp) continue;
        if (dupCheck.get(uname, exp, pname)) continue;
        insR.run('UR-' + (r.id || rcount + 1), uname, Number(r.customer_id) || 0, Number(r.plan_id) || 0,
            pname, Number(r.price) || 0, r.recharged_on || '', exp, r.method || '-', r.type || 'PPPOE', 'paid');
        rcount++;
    }
    counts.recharges = rcount;

    // APPCONFIG
    const cfg = rowsToObjects(extractInsertTuples(text, 'tbl_appconfig'));
    const up = db.prepare('INSERT INTO appconfig (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    const alias = { CompanyName: 'company_name', address: 'company_address', phone: 'company_phone', note: 'invoice_note' };
    for (const r of cfg) {
        if (r.setting === undefined) continue;
        up.run(r.setting, r.value === null ? '' : String(r.value));
        if (alias[r.setting]) up.run(alias[r.setting], r.value === null ? '' : String(r.value));
    }
    counts.appconfig = cfg.length;

    return counts;
}

module.exports = { importDump, extractInsertTuples, parseTupleValues };