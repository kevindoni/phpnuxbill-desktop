# PhpNuxBill Desktop (Electron)

Aplikasi desktop **Electron** yang mengadopsi **phpNuxBill**: manajemen pelanggan **PPPoE** lengkap dengan **sistem utang/tagihan** untuk recharge yang belum dibayar. Struktur menu mengikuti sidebar admin phpNuxBill, dan **tampilan meniru tema default phpNuxBill** (`ui/ui/styles/phpnuxbill.css`): sidebar & header navy `rgb(28 36 52)`, menu aktif indigo `#2e298e`, garis submenu hijau `#10d435`, konten `#f6f9fc`, kartu radius 15px dengan shadow lavender, label & tombol bootstrap, font Satoshi/Open Sans.

## Menu (mengadopsi phpNuxBill `header.tpl`)

| phpNuxBill | Di aplikasi ini |
|---|---|
| Dashboard | **Dashboard** — statistik + grafik pendapatan 6 bulan + grafik utang + transaksi terakhir |
| Customer | **Pelanggan** — CRUD penuh (field `tbl_customers`: pppoe_username/password/ip, saldo, status) |
| Services → Active Customers | **Layanan → Pelanggan Aktif** — layanan yang belum kedaluwarsa |
| Services → Recharge Customer | **Layanan → Isi Ulang** — aktivasi paket, bisa bayar langsung atau dicatat jadi utang |
| Services → Vouchers | **Layanan → Voucher** — generate kode PPPOE, tandai terpakai/hapus |
| Internet Plan → PPPOE | **Paket Internet → Paket PPPoE** — CRUD paket (harga, masa aktif, router, enabled) |
| Internet Plan → Bandwidth | **Paket Internet → Bandwidth** — CRUD profil kecepatan |
| — | **Utang & Tagihan** — daftar tagihan, badge jumlah debitur di sidebar, proses pembayaran (Cash/Transfer/E-Wallet/QRIS) |
| Reports → Daily Reports | **Laporan → Laporan Harian** — rentang tanggal + total pendapatan |
| Reports → Activation History | **Laporan → Riwayat Aktivasi** — semua isi ulang |
| Network → Routers | **Network → Router** — CRUD Mikrotik |
| Network → IP Pool | **Network → IP Pool** — CRUD pool IP |
| Settings → General Settings | **Pengaturan** — nama usaha, alamat, telepon, catatan invoice |

## Teknologi

- Electron 45
- Database lokal **SQLite** via `node:sqlite` (tanpa native module, tanpa internet)
- Chart.js lokal
- Tabel mengikuti konvensi phpNuxBill: `customers`, `bandwidths`, `plans`, `routers`, `pools`, `transactions`, `vouchers`, `debts`, `payments`, `appconfig`

## Menjalankan

```powershell
cd desktop-app
npm install
npm start
```

> **Catatan:** jika ada variabel `ELECTRON_RUN_AS_NODE=1`, hapus dulu, kalau tidak Electron jalan
> sebagai Node biasa dan muncul error `ipcMain is undefined`:
>
> ```powershell
> Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
> npm start
> ```

## Build Installer Windows

```powershell
npm run dist
```

Output installer NSIS ada di `dist/`.

## Alur kerja utama

1. Tambah **Bandwidth** → tambah **Paket PPPoE** (pilih bandwidth) → tambah **Router**
2. Tambah **Pelanggan** (isi pppoe_username/password)
3. **Layanan → Isi Ulang**: pilih pelanggan + paket
   - *Bayar sekarang* → transaksi lunas, layanan aktif s/d masa aktif paket
   - *Catat sebagai utang* → transaksi unpaid + tagihan muncul di **Utang & Tagihan**
4. Tagihan telat ditandai merah; bayar lewat tombol **Bayar**
5. **Laporan** untuk rekap harian & riwayat aktivasi

## Lokasi Database

`%APPDATA%/phpnuxbill-desktop/pppoe-desktop.db`

Saat pertama dijalankan diisi data contoh (6 pelanggan, 3 paket, 3 bandwidth, 2 router, 1 pool, transaksi 6 bulan, beberapa tagihan). Hapus file `.db` untuk reset.
