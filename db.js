// Basis data Sistem A (Kasir): MySQL / MariaDB (Laragon). Sistem B memakai SQLite, jadi kedua sistem heterogen.
const mysql = require('mysql2/promise');
const crypto = require('crypto');

const cfg = {
  host: process.env.MYSQL_HOST || '127.0.0.1', port: +process.env.MYSQL_PORT || 3306,
  user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || ''   // bawaan Laragon: root tanpa password
};
// MySQL di hosting umumnya mewajibkan koneksi terenkripsi: set MYSQL_SSL=true
if (process.env.MYSQL_SSL === 'true') cfg.ssl = { rejectUnauthorized: process.env.MYSQL_SSL_STRICT !== 'false' };
const PROD = (process.env.APP_ENV || process.env.NODE_ENV) === 'production';
const NAMA_DB = process.env.MYSQL_DATABASE || 'kasir';
let pool;

const DDL = [
`CREATE TABLE IF NOT EXISTS produk (
  kode VARCHAR(20) PRIMARY KEY, nama VARCHAR(60) NOT NULL, harga INT NOT NULL,
  stok INT NOT NULL DEFAULT 0, kode_akun VARCHAR(10) NULL, aktif TINYINT NOT NULL DEFAULT 1)`,
`CREATE TABLE IF NOT EXISTS transaksi (
  id VARCHAR(24) PRIMARY KEY,                 -- id_transaksi -> transaction_id di akuntansi
  waktu VARCHAR(30) NOT NULL,                 -- ISO datetime (UTC)
  subtotal DOUBLE NOT NULL, diskon DOUBLE NOT NULL, pajak DOUBLE NOT NULL,
  total DOUBLE NOT NULL,                      -- total_bayar
  kasir VARCHAR(60) NULL, bayar DOUBLE NOT NULL DEFAULT 0, kembalian DOUBLE NOT NULL DEFAULT 0,
  status VARCHAR(10) NOT NULL DEFAULT 'PAID',
  sync_status VARCHAR(10) NOT NULL DEFAULT 'PENDING',   -- PENDING | RETRY | POSTED | GAGAL
  sync_attempts INT NOT NULL DEFAULT 0)`,
`CREATE TABLE IF NOT EXISTS detail_transaksi (
  id INT AUTO_INCREMENT PRIMARY KEY, transaksi_id VARCHAR(24) NOT NULL, kode VARCHAR(20) NOT NULL,
  nama VARCHAR(60) NOT NULL, harga INT NOT NULL, qty INT NOT NULL, kode_akun VARCHAR(10) NULL,
  INDEX (transaksi_id), FOREIGN KEY (transaksi_id) REFERENCES transaksi(id))`,
`CREATE TABLE IF NOT EXISTS kasir (
  id INT AUTO_INCREMENT PRIMARY KEY, username VARCHAR(40) UNIQUE NOT NULL, nama VARCHAR(60) NOT NULL,
  salt VARCHAR(40) NOT NULL, hash VARCHAR(80) NOT NULL)`,
// Antrean event keluar (transactional outbox): ditulis dalam transaksi yang sama dengan penjualan,
// sehingga event tidak hilang walau server kasir mati atau Sistem B sedang tidak aktif.
`CREATE TABLE IF NOT EXISTS outbox (
  id INT AUTO_INCREMENT PRIMARY KEY, transaksi_id VARCHAR(24) NOT NULL UNIQUE,
  status VARCHAR(10) NOT NULL DEFAULT 'PENDING',        -- PENDING | RETRY | SENT | GAGAL
  attempts INT NOT NULL DEFAULT 0, next_at BIGINT NOT NULL, last_error VARCHAR(255) NULL,
  FOREIGN KEY (transaksi_id) REFERENCES transaksi(id))`,
// Riwayat setiap percobaan kirim ke Sistem B, termasuk yang gagal karena B tidak aktif
`CREATE TABLE IF NOT EXISTS log_pengiriman (
  id INT AUTO_INCREMENT PRIMARY KEY, waktu VARCHAR(30) NOT NULL, transaksi_id VARCHAR(24) NULL,
  percobaan INT NULL, endpoint VARCHAR(80) NULL, status_code INT NULL, hasil VARCHAR(12) NULL, pesan VARCHAR(255) NULL)`
];

async function init() {
  try {   // di hosting database biasanya sudah dibuat penyedia dan akun tidak boleh membuat database baru
    const c = await mysql.createConnection(cfg);
    await c.query(`CREATE DATABASE IF NOT EXISTS \`${NAMA_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await c.end();
  } catch (e) { if (!['ER_DBACCESS_DENIED_ERROR', 'ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR'].includes(e.code)) throw e; }
  pool = mysql.createPool({ ...cfg, database: NAMA_DB, connectionLimit: 10 });
  for (const sql of DDL) await pool.query(sql);
  // migrasi aman untuk database lama: kolom/indeks baru ditambahkan bila belum ada
  const MIGRASI = [
    ["ALTER TABLE transaksi ADD COLUMN metode VARCHAR(10) NOT NULL DEFAULT 'TUNAI'", 'ER_DUP_FIELDNAME'],
    ['ALTER TABLE transaksi ADD COLUMN catatan_batal VARCHAR(120) NULL', 'ER_DUP_FIELDNAME'],
    ['ALTER TABLE transaksi ADD COLUMN waktu_batal VARCHAR(30) NULL', 'ER_DUP_FIELDNAME'],
    ['ALTER TABLE produk ADD COLUMN kategori VARCHAR(30) NULL', 'ER_DUP_FIELDNAME'],
    ['CREATE INDEX ix_transaksi_waktu ON transaksi (waktu)', 'ER_DUP_KEYNAME']];
  for (const [sql, dup] of MIGRASI) { try { await pool.query(sql); } catch (e) { if (e.code !== dup) throw e; } }
  if (!(await get('SELECT COUNT(*) c FROM produk')).c)
    for (const p of [['BRG-001', 'Kopi Susu 250ml', 18000, '4101'], ['BRG-002', 'Roti Coklat', 12000, '4102'],
                     ['BRG-003', 'Air Mineral 600ml', 5000, '4103'], ['BRG-004', 'Mie Instan', 4000, '4104']])
      await run('INSERT INTO produk (kode,nama,harga,stok,kode_akun) VALUES (?,?,?,20,?)', p);
  await run("UPDATE produk SET kategori='Minuman' WHERE kategori IS NULL AND kode IN ('BRG-001','BRG-003')");
  await run("UPDATE produk SET kategori='Makanan' WHERE kategori IS NULL AND kode IN ('BRG-002','BRG-004')");
  if (!(await get('SELECT COUNT(*) c FROM kasir')).c) {
    const pwAwal = process.env.KASIR_PASSWORD_AWAL || (PROD ? null : 'kasir123');   // di production password awal wajib ditentukan sendiri
    if (!pwAwal) throw new Error('KASIR_PASSWORD_AWAL wajib diisi pada mode production (password akun kasir pertama)');
    const salt = crypto.randomBytes(16).toString('hex');
    await run('INSERT INTO kasir (username,nama,salt,hash) VALUES (?,?,?,?)', [process.env.KASIR_USER_AWAL || 'kasir1', 'Kasir Satu', salt, hashPw(pwAwal, salt)]); // akun awal
  }
}
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const all = async (sql, p = []) => (await pool.query(sql, p))[0];
const get = async (sql, p = []) => (await all(sql, p))[0];
const run = async (sql, p = []) => (await pool.query(sql, p))[0];
async function tx(fn) {                                   // semua perintah di dalam fn satu transaksi
  const c = await pool.getConnection();
  try {
    await c.beginTransaction();
    const out = await fn({ run: async (sql, p = []) => (await c.query(sql, p))[0] });
    await c.commit(); return out;
  } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
}
module.exports = { init, get, all, run, tx, hashPw };
