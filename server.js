const express = require('express');
const crypto = require('crypto');
const db = require('./db');
const { toJurnal } = require('./adapter');
const { sign, verify } = require('./jwt');

const PORT = process.env.PORT || 3000;
const AKUNTANSI_URL = process.env.AKUNTANSI_URL || 'http://127.0.0.1:4000';
const JWT_SECRET = process.env.KASIR_JWT_SECRET || 'rahasia-sesi-kasir';   // untuk login kasir
const CLIENT_ID = process.env.CLIENT_ID || 'kasir-app';                    // identitas Sistem A di Sistem B
const CLIENT_SECRET = process.env.CLIENT_SECRET || 'rahasia-kasir';
const DASAR = +process.env.RETRY_DASAR_MS || 2000;   // jeda dasar retry (ms), berlipat dua tiap percobaan, maksimal 30 detik
const MAKS = +process.env.RETRY_MAKS || 8;           // jumlah percobaan sebelum berstatus GAGAL
const PPN = 0.11;
const NAMA_TOKO = process.env.NAMA_TOKO || 'Toko Contoh', ALAMAT_TOKO = process.env.ALAMAT_TOKO || '';
const METODE = ['TUNAI', 'QRIS', 'TRANSFER'];
const PROD = (process.env.APP_ENV || process.env.NODE_ENV) === 'production';   // mode hosting
if (PROD) {   // di hosting wajib memakai rahasia sendiri, bukan nilai contoh
  const kurang = ['KASIR_JWT_SECRET', 'CLIENT_SECRET', 'AKUNTANSI_URL'].filter(k => !process.env[k]);
  if (kurang.length) { console.error('Mode production: variabel ini wajib diisi: ' + kurang.join(', ')); process.exit(1); }
}
const gagal = new Map();   // pembatas percobaan login per IP (aktif di mode production)
const diblokir = ip => { const g = gagal.get(ip); return !!g && g.n >= 5 && Date.now() < g.sampai; };
const catatGagal = ip => { const g = gagal.get(ip); (!g || Date.now() > g.sampai) ? gagal.set(ip, { n: 1, sampai: Date.now() + 5 * 60000 }) : g.n++; };
setInterval(() => { for (const [k, g] of gagal) if (Date.now() > g.sampai) gagal.delete(k); }, 600000).unref();

const app = express();
if (PROD) app.set('trust proxy', 1);   // di belakang proxy hosting, IP asli diambil dari header
app.use(express.json());
app.use(express.static('public'));
const ah = f => (req, res, next) => f(req, res, next).catch(next);   // tangkap error async

app.get('/health', ah(async (req, res) => { await db.get('SELECT 1 x'); res.json({ status: 'ok', sistem: 'kasir' }); }));  // untuk pemeriksaan hosting

app.get('/api/info', (req, res) => res.json({ toko: NAMA_TOKO, alamat: ALAMAT_TOKO }));   // publik: nama toko untuk login dan struk

/* ---------- Login kasir (JWT sesi) ---------- */
app.post('/api/login', ah(async (req, res) => {
  const { username, password } = req.body || {};
  if (PROD && diblokir(req.ip)) return res.status(429).json({ error: 'Terlalu banyak percobaan login. Coba lagi beberapa menit lagi.' });
  const u = await db.get('SELECT * FROM kasir WHERE username = ?', [String(username || '')]);
  const ok = u && crypto.timingSafeEqual(Buffer.from(db.hashPw(String(password || ''), u.salt)), Buffer.from(u.hash));
  if (!ok) { if (PROD) catatGagal(req.ip); return res.status(401).json({ error: 'Username atau password salah' }); }
  gagal.delete(req.ip);
  res.json({ token: sign({ sub: u.username, nama: u.nama }, JWT_SECRET, 8 * 3600), nama: u.nama });
}));
app.use('/api', (req, res, next) => {   // semua endpoint /api lain wajib login
  try { req.kasir = verify((req.get('Authorization') || '').replace(/^Bearer /, ''), JWT_SECRET); next(); }
  catch (e) { res.status(401).json({ error: 'Silakan login: ' + e.message }); }
});

/* ---------- Token layanan ke Sistem B (JWT) ---------- */
let tok = null, tokExp = 0;
async function getToken(paksa = false) {
  if (!paksa && tok && Date.now() < tokExp - 30000) return tok;
  const r = await fetch(`${AKUNTANSI_URL}/api/auth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET })
  });
  if (!r.ok) throw Object.assign(new Error('Gagal mengambil token dari Sistem B (HTTP ' + r.status + ')'), { auth: r.status === 401 || r.status === 403 });
  const d = await r.json(); tok = d.access_token; tokExp = Date.now() + d.expires_in * 1000;
  return tok;
}
async function callB(path, opt = {}) {
  for (let i = 0; i < 2; i++) { // jika 401 (token kedaluwarsa), ambil token baru dan coba sekali lagi
    const r = await fetch(AKUNTANSI_URL + path, { ...opt, headers: { ...opt.headers, Authorization: 'Bearer ' + await getToken(i > 0) } });
    if (r.status !== 401 || i === 1) return r;
  }
}

/* ---------- Produk ---------- */
app.get('/api/produk', ah(async (req, res) =>
  res.json(await db.all(req.query.semua ? 'SELECT * FROM produk ORDER BY kode' : 'SELECT * FROM produk WHERE aktif = 1 ORDER BY kode'))));

/* ---------- Kelola barang (akun pendapatan dibuat/diperbarui otomatis di Sistem B) ---------- */
async function syncItem(kode, nama) {
  const r = await callB('/api/item/' + encodeURIComponent(kode), {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nama })
  });
  const d = await r.json();
  if (!r.ok) throw Object.assign(new Error(d.error || 'ditolak'), { status: r.status });
  return d;
}
const errB = e => e.auth ? 'Autentikasi ke Sistem B gagal' : e.status ? 'Sistem B menolak: ' + e.message
  : 'Sistem B harus aktif untuk menambah barang atau mengubah namanya (akun pendapatan dibuat di Sistem B)';
function cekProduk(nama, harga) {
  if (!nama || nama.length > 60) return 'Nama barang wajib diisi (maksimal 60 karakter)';
  if (!(harga > 0) || harga > 100000000) return 'Harga harus lebih dari 0';
  return null;
}
app.post('/api/produk', ah(async (req, res) => {
  const nama = String(req.body.nama || '').trim(), harga = Math.round(Number(req.body.harga));
  const err = cekProduk(nama, harga); if (err) return res.status(400).json({ error: err });
  const kategori = String(req.body.kategori || '').trim().slice(0, 30) || null;
  let kode = String(req.body.kode || '').trim().toUpperCase();
  if (!kode) {
    const n = (await db.get("SELECT MAX(CAST(SUBSTR(kode,5) AS UNSIGNED)) m FROM produk WHERE kode LIKE 'BRG-%'")).m || 0;
    kode = 'BRG-' + String(n + 1).padStart(3, '0');
  }
  if (!/^[A-Z0-9-]{2,20}$/.test(kode)) return res.status(400).json({ error: 'Kode barang hanya huruf besar, angka, dan tanda minus' });
  if (await db.get('SELECT 1 x FROM produk WHERE kode = ?', [kode])) return res.status(409).json({ error: 'Kode barang sudah dipakai' });
  try {
    const d = await syncItem(kode, nama);
    await db.run('INSERT INTO produk (kode,nama,harga,kode_akun,aktif,kategori) VALUES (?,?,?,?,1,?)', [kode, nama, harga, d.kode_akun, kategori]);
    res.status(201).json(await db.get('SELECT * FROM produk WHERE kode = ?', [kode]));
  } catch (e) { res.status(502).json({ error: errB(e) }); }
}));
app.put('/api/produk/:kode', ah(async (req, res) => {
  const p = await db.get('SELECT * FROM produk WHERE kode = ?', [req.params.kode]);
  if (!p) return res.status(404).json({ error: 'Barang tidak ditemukan' });
  const nama = String(req.body.nama ?? p.nama).trim(), harga = Math.round(Number(req.body.harga ?? p.harga));
  const err = cekProduk(nama, harga); if (err) return res.status(400).json({ error: err });
  let akun = p.kode_akun;
  try { if (nama !== p.nama || !akun) akun = (await syncItem(p.kode, nama)).kode_akun; }
  catch (e) { return res.status(502).json({ error: errB(e) }); }
  const aktif = req.body.aktif === undefined ? p.aktif : (req.body.aktif ? 1 : 0);
  const kategori = req.body.kategori === undefined ? p.kategori : (String(req.body.kategori).trim().slice(0, 30) || null);
  await db.run('UPDATE produk SET nama=?, harga=?, kode_akun=?, aktif=?, kategori=? WHERE kode=?', [nama, harga, akun, aktif, kategori, p.kode]);
  res.json(await db.get('SELECT * FROM produk WHERE kode = ?', [p.kode]));
}));
app.delete('/api/produk/:kode', ah(async (req, res) => {
  const p = await db.get('SELECT * FROM produk WHERE kode = ?', [req.params.kode]);
  if (!p) return res.status(404).json({ error: 'Barang tidak ditemukan' });
  if (await db.get('SELECT 1 x FROM detail_transaksi WHERE kode = ? LIMIT 1', [p.kode])) { // sudah terjual: jangan hapus riwayat
    await db.run('UPDATE produk SET aktif = 0 WHERE kode = ?', [p.kode]);
    return res.json({ message: 'Barang sudah pernah terjual, jadi dinonaktifkan (riwayat tetap utuh)', dinonaktifkan: true });
  }
  await db.run('DELETE FROM produk WHERE kode = ?', [p.kode]);
  res.json({ message: 'Barang dihapus', dihapus: true });
}));
app.get('/api/produk/:kode/harga', ah(async (req, res) => {
  const p = await db.get('SELECT kode, nama, harga FROM produk WHERE kode = ?', [req.params.kode]);
  p ? res.json(p) : res.status(404).json({ error: 'Produk tidak ditemukan' });
}));
app.get('/api/validasi/:kode', async (req, res) => { // sinkron ke Sistem B
  try {
    const r = await callB('/api/item/' + encodeURIComponent(req.params.kode));
    const d = await r.json();
    if (r.status === 200 || r.status === 404) return res.status(r.status).json(d); // 404 = kode tidak punya akun
    res.status(502).json({ error: 'Sistem B menolak permintaan (HTTP ' + r.status + ')' });
  } catch (e) {
    res.status(502).json({ error: e.auth ? 'Autentikasi ke Sistem B gagal (client_id/client_secret ditolak)' : 'Sistem akuntansi tidak dapat dihubungi' });
  }
});

/* ---------- Transaksi ---------- */
async function nextId() {
  const tgl = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' }).replaceAll('-', '');
  const n = (await db.get('SELECT COUNT(*) c FROM transaksi WHERE id LIKE ?', [`TRX-${tgl}-%`])).c + 1;
  return `TRX-${tgl}-${String(n).padStart(4, '0')}`;
}
app.post('/api/transaksi', ah(async (req, res) => {
  const { items, diskon_persen = 0 } = req.body || {};
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'Item kosong' });
  if (diskon_persen < 0 || diskon_persen > 100) return res.status(400).json({ error: 'Diskon tidak valid' });
  const rows = [];
  for (const it of items) {
    const p = await db.get('SELECT * FROM produk WHERE kode = ? AND aktif = 1', [it.kode]);
    const qty = parseInt(it.qty, 10);
    if (!p || !(qty > 0)) return res.status(400).json({ error: 'Item tidak valid: ' + it.kode });
    rows.push({ ...p, qty });
  }
  // harga barang sudah termasuk PPN: total = subtotal - diskon, PPN dipisahkan dari total
  const r2 = n => Math.round(n * 100) / 100;
  const subtotal = rows.reduce((s, r) => s + r.harga * r.qty, 0);
  const diskon = r2(subtotal * diskon_persen / 100);
  const total = r2(subtotal - diskon);
  const pajak = r2(total * PPN / (1 + PPN));
  const metode = String(req.body.metode || 'TUNAI').toUpperCase();
  if (!METODE.includes(metode)) return res.status(400).json({ error: 'Metode pembayaran tidak dikenal' });
  const bayar = metode === 'TUNAI' ? Number(req.body.bayar) : total;   // QRIS/transfer: dibayar pas
  if (!Number.isFinite(bayar) || bayar < total - 0.005) return res.status(400).json({ error: 'Uang diterima kurang dari total bayar' });
  const kembalian = r2(bayar - total);
  const id = await nextId();
  try {
    await db.tx(async q => { // penjualan, detail, dan event keluar disimpan atomik (transactional outbox)
      await q.run('INSERT INTO transaksi (id,waktu,subtotal,diskon,pajak,total,kasir,bayar,kembalian,metode) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [id, new Date().toISOString(), subtotal, diskon, pajak, total, req.kasir.nama, bayar, kembalian, metode]);
      for (const r of rows) await q.run('INSERT INTO detail_transaksi (transaksi_id,kode,nama,harga,qty,kode_akun) VALUES (?,?,?,?,?,?)',
        [id, r.kode, r.nama, r.harga, r.qty, r.kode_akun]);
      await q.run("INSERT INTO outbox (transaksi_id,status,attempts,next_at) VALUES (?,'PENDING',0,?)", [id, Date.now()]);
    });
  } catch (e) { console.error(e.message); return res.status(500).json({ error: 'Gagal menyimpan transaksi' }); }
  res.status(201).json(await getTrx(id));
  proses(); // langsung coba kirim tanpa menunggu giliran pekerja
}));
async function getTrx(id) {
  const t = await db.get('SELECT * FROM transaksi WHERE id = ?', [id]);
  if (t) t.items = await db.all('SELECT kode,nama,harga,qty,kode_akun FROM detail_transaksi WHERE transaksi_id = ?', [id]);
  return t;
}
app.get('/api/transaksi/:id', ah(async (req, res) => {
  const t = await getTrx(req.params.id);
  t ? res.json(t) : res.status(404).json({ error: 'Transaksi tidak ditemukan' });
}));
const batas = (dari, sampai) => [dari && /^\d{4}-\d{2}-\d{2}$/.test(dari) ? new Date(dari + 'T00:00:00+07:00').toISOString() : '0000',
  sampai && /^\d{4}-\d{2}-\d{2}$/.test(sampai) ? new Date(sampai + 'T23:59:59.999+07:00').toISOString() : '9999'];   // tanggal WIB -> batas UTC
app.get('/api/transaksi', ah(async (req, res) => {
  const [a, b] = batas(req.query.dari, req.query.sampai), q = String(req.query.q || '').trim();
  let sql = 'SELECT * FROM transaksi WHERE waktu BETWEEN ? AND ?'; const p = [a, b];
  if (q) { sql += ' AND (id LIKE ? OR kasir LIKE ?)'; p.push(`%${q}%`, `%${q}%`); }
  if (['PAID', 'VOID'].includes(req.query.status)) { sql += ' AND status = ?'; p.push(req.query.status); }
  res.json(await db.all(sql + ' ORDER BY waktu DESC LIMIT 300', p));
}));
app.get('/api/integrasi/log', ah(async (req, res) => res.json(await db.all('SELECT * FROM log_pengiriman ORDER BY id DESC LIMIT 50'))));
app.post('/api/transaksi/:id/kirim-ulang', ah(async (req, res) => {
  const t = await getTrx(req.params.id);
  if (!t) return res.status(404).json({ error: 'Transaksi tidak ditemukan' });
  if (t.status !== 'PAID') return res.status(409).json({ error: 'Transaksi yang dibatalkan tidak dikirim ulang' });
  await db.run("UPDATE outbox SET status='PENDING', attempts=0, next_at=?, last_error=NULL WHERE transaksi_id=?", [Date.now(), req.params.id]);
  await db.run("UPDATE transaksi SET sync_status='PENDING' WHERE id=?", [req.params.id]);
  res.status(202).json({ message: 'Event dikirim ulang' });
  proses();
}));

/* ---------- Pembatalan transaksi: jurnal di Sistem B ikut dibalik ---------- */
app.post('/api/transaksi/:id/batal', ah(async (req, res) => {
  const t = await getTrx(req.params.id), alasan = String(req.body.alasan || '').trim().slice(0, 120);
  if (!t) return res.status(404).json({ error: 'Transaksi tidak ditemukan' });
  if (t.status === 'VOID') return res.status(409).json({ error: 'Transaksi sudah dibatalkan' });
  if (!alasan) return res.status(400).json({ error: 'Alasan pembatalan wajib diisi' });
  let sync = 'BATAL';
  if (t.sync_status === 'POSTED') {   // sudah dijurnal di B: B harus membuat jurnal pembalik
    try {
      const r = await callB('/api/jurnal/void', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transaction_id: t.id, request_id: `VOID-${t.id}-${Date.now()}`, alasan }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok && r.status !== 409) return res.status(502).json({ error: 'Sistem B menolak pembatalan: ' + (d.error || 'HTTP ' + r.status) });
    } catch (e) { return res.status(502).json({ error: 'Sistem B harus aktif untuk membatalkan transaksi yang sudah dijurnal' }); }
    sync = 'POSTED';
  } else await db.run("UPDATE outbox SET status='BATAL' WHERE transaksi_id=?", [t.id]);   // belum terkirim: batalkan antreannya
  await db.run("UPDATE transaksi SET status='VOID', sync_status=?, catatan_batal=?, waktu_batal=? WHERE id=?", [sync, alasan, new Date().toISOString(), t.id]);
  res.json(await getTrx(t.id));
}));

/* ---------- Laporan penjualan ---------- */
app.get('/api/laporan/ringkasan', ah(async (req, res) => {
  const [a, b] = batas(req.query.dari, req.query.sampai);
  const rows = await db.all("SELECT id,waktu,subtotal,diskon,pajak,total,kasir,metode FROM transaksi WHERE status='PAID' AND waktu BETWEEN ? AND ?", [a, b]);
  const jumlah = (arr, f) => Math.round(arr.reduce((s, x) => s + f(x), 0) * 100) / 100;
  const hari = {}, metode = {}, kasir = {};
  for (const t of rows) {
    const k = new Date(t.waktu).toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });
    (hari[k] ||= { tanggal: k, total: 0, trx: 0 }); hari[k].total += t.total; hari[k].trx++;
    (metode[t.metode] ||= { metode: t.metode, total: 0, trx: 0 }); metode[t.metode].total += t.total; metode[t.metode].trx++;
    (kasir[t.kasir || '-'] ||= { kasir: t.kasir || '-', total: 0, trx: 0 }); kasir[t.kasir || '-'].total += t.total; kasir[t.kasir || '-'].trx++;
  }
  const top = await db.all("SELECT d.nama, SUM(d.qty) qty, SUM(d.harga*d.qty) omzet FROM detail_transaksi d JOIN transaksi t ON t.id=d.transaksi_id WHERE t.status='PAID' AND t.waktu BETWEEN ? AND ? GROUP BY d.kode, d.nama ORDER BY omzet DESC LIMIT 6", [a, b]);
  const batal = (await db.get("SELECT COUNT(*) c FROM transaksi WHERE status='VOID' AND waktu BETWEEN ? AND ?", [a, b])).c;
  res.json({ omzet: jumlah(rows, t => t.total), transaksi: rows.length, rata_rata: rows.length ? Math.round(jumlah(rows, t => t.total) / rows.length) : 0,
    diskon: jumlah(rows, t => t.diskon), pajak: jumlah(rows, t => t.pajak), batal,
    harian: Object.values(hari).sort((x, y) => x.tanggal.localeCompare(y.tanggal)), metode: Object.values(metode), kasir: Object.values(kasir),
    top: top.map(x => ({ nama: x.nama, qty: +x.qty, omzet: +x.omzet })) });
}));

/* ---------- Status integrasi dan akun ---------- */
app.get('/api/integrasi/status', ah(async (req, res) => {
  const c = await db.all("SELECT sync_status s, COUNT(*) n FROM transaksi WHERE status='PAID' GROUP BY sync_status");
  let b = false; try { b = (await fetch(AKUNTANSI_URL + '/health', { signal: AbortSignal.timeout(2500) })).ok; } catch (e) { }
  res.json({ sistem_b: b, url: AKUNTANSI_URL, jumlah: Object.fromEntries(c.map(x => [x.s, +x.n])) });
}));
app.post('/api/integrasi/kirim-ulang-semua', ah(async (req, res) => {
  const r = await db.run("UPDATE outbox o JOIN transaksi t ON t.id=o.transaksi_id SET o.status='PENDING', o.attempts=0, o.next_at=?, o.last_error=NULL WHERE t.status='PAID' AND o.status IN ('GAGAL','RETRY')", [Date.now()]);
  await db.run("UPDATE transaksi SET sync_status='PENDING' WHERE status='PAID' AND sync_status IN ('GAGAL','RETRY')");
  res.status(202).json({ message: `${r.affectedRows || 0} transaksi dikirim ulang` }); proses();
}));
app.post('/api/ganti-password', ah(async (req, res) => {
  const { lama, baru } = req.body || {};
  const u = await db.get('SELECT * FROM kasir WHERE username = ?', [req.kasir.sub]);
  if (!u || !crypto.timingSafeEqual(Buffer.from(db.hashPw(String(lama || ''), u.salt)), Buffer.from(u.hash))) return res.status(403).json({ error: 'Password lama salah' });
  if (String(baru || '').length < 8) return res.status(400).json({ error: 'Password baru minimal 8 karakter' });
  const salt = crypto.randomBytes(16).toString('hex');
  await db.run('UPDATE kasir SET salt=?, hash=? WHERE id=?', [salt, db.hashPw(String(baru), salt), u.id]);
  res.json({ message: 'Password diganti' });
}));

/* ---------- Pekerja latar belakang: kirim event ke Sistem B (JWT + retry berlipat) ---------- */
let jalan = false;
async function proses() {
  if (jalan) return; jalan = true;
  try {
    const due = await db.all("SELECT * FROM outbox WHERE status IN ('PENDING','RETRY') AND next_at <= ? ORDER BY id LIMIT 5", [Date.now()]);
    for (const o of due) await kirim(o);
  } catch (e) { console.error('pekerja:', e.message); } finally { jalan = false; }
}
async function kirim(o) {
  const n = o.attempts + 1, t = await getTrx(o.transaksi_id);
  if (t.status === 'VOID') { await db.run("UPDATE outbox SET status='BATAL' WHERE id=?", [o.id]); return; }   // dibatalkan sebelum sempat terkirim
  let status = null, hasil, pesan, aksi;
  try {
    const r = await callB('/api/jurnal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(toJurnal(t, t.items, n)) });
    const d = await r.json().catch(() => ({})); status = r.status; pesan = d.message || d.error || 'HTTP ' + r.status;
    if (r.ok) { hasil = 'BERHASIL'; aksi = 'POSTED'; }
    else if (r.status === 409) { hasil = 'DUPLIKAT'; aksi = 'POSTED'; }  // B sudah mencatatnya (idempotency)
    else if (r.status < 500) { hasil = 'DITOLAK'; aksi = 'GAGAL'; }       // ditolak B: percuma diulang
    else { hasil = 'ERROR'; aksi = 'RETRY'; }
  } catch (e) {
    hasil = e.auth ? 'DITOLAK' : 'TERPUTUS'; aksi = e.auth ? 'GAGAL' : 'RETRY';
    pesan = e.auth ? 'Autentikasi ke Sistem B ditolak (client_id/client_secret salah)' : 'Sistem B tidak dapat dihubungi (' + (e.cause?.code || e.message) + ')';
  }
  if (aksi === 'RETRY' && n >= MAKS) aksi = 'GAGAL';
  const jeda = Math.min(30000, DASAR * 2 ** (n - 1));
  await db.run('UPDATE outbox SET status=?, attempts=?, next_at=?, last_error=? WHERE id=?',
    [aksi === 'POSTED' ? 'SENT' : aksi, n, Date.now() + jeda, aksi === 'POSTED' ? null : String(pesan).slice(0, 255), o.id]);
  await db.run('UPDATE transaksi SET sync_status=?, sync_attempts=? WHERE id=?', [aksi, n, o.transaksi_id]);
  await db.run('INSERT INTO log_pengiriman (waktu,transaksi_id,percobaan,endpoint,status_code,hasil,pesan) VALUES (?,?,?,?,?,?,?)',
    [new Date().toISOString(), o.transaksi_id, n, 'POST /api/jurnal', status, hasil, String(pesan).slice(0, 255)]);
}

app.use((err, req, res, next) => { console.error(err.message); res.status(500).json({ error: 'Terjadi kesalahan di server' }); });
db.init().then(() => {
  setInterval(proses, 1000);   // event yang tertunda tetap dikirim, juga setelah server kasir dinyalakan ulang
  app.listen(PORT, () => console.log(`Sistem Kasir berjalan di http://localhost:${PORT} (database MySQL)`));
}).catch(e => { console.error('Gagal terhubung ke MySQL: ' + e.message + '\nPastikan MySQL di Laragon sudah menyala (Start All).'); process.exit(1); });
