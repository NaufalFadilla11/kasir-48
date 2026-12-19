# Sistem A: Kasir (port 3000)

Mencatat transaksi (subtotal, diskon, total, tunai, kembalian; harga sudah termasuk PPN 11%), mencetak struk, lalu
mengirim event "transaksi selesai" ke Sistem B secara asinkron. Basis data sendiri: **MySQL/MariaDB** (database `kasir`).
Sistem B memakai SQLite, sehingga kedua sistem memakai DBMS yang berbeda.

## Fitur
- Layar kasir dengan pencarian, kategori barang, ketik kode lalu Enter, diskon, dan metode bayar **Tunai / QRIS / Transfer** (non-tunai masuk akun Bank di akuntansi).
- **Riwayat** dengan filter tanggal, cetak ulang struk, ekspor CSV, kirim ulang, dan **Batalkan transaksi** (jurnal di Sistem B dibalik otomatis; data tidak dihapus).
- **Barang** dengan kategori, **Laporan** penjualan (omzet harian, barang terlaris, per metode dan per kasir), halaman **Integrasi** (status Sistem B, kirim ulang semua yang gagal), dan **ganti password**.
- Nama toko dan alamat di struk diatur lewat `NAMA_TOKO` dan `ALAMAT_TOKO`.
- Database lama aman: kolom baru ditambahkan otomatis saat server pertama dijalankan.

## Prasyarat
- Node.js 22.5 atau lebih baru (`node -v`).
- MySQL menyala. Di Laragon: klik **Start All**. Pengaturan bawaan Laragon (user `root`, tanpa password, port 3306) sudah cocok.
  Database `kasir` dan semua tabelnya dibuat otomatis saat server pertama kali dijalankan.

## Menjalankan
```
npm install
npm start
```
Buka http://localhost:3000. Login awal: `kasir1` / `kasir123`. Sistem B (folder `akuntansi`) harus berjalan di port 4000.

## Pengaturan (variabel lingkungan, semua opsional)
| Variabel | Bawaan | Fungsi |
|---|---|---|
| PORT | 3000 | port kasir |
| AKUNTANSI_URL | http://127.0.0.1:4000 | alamat Sistem B |
| MYSQL_HOST / MYSQL_PORT | 127.0.0.1 / 3306 | alamat MySQL |
| MYSQL_USER / MYSQL_PASSWORD | root / (kosong) | akun MySQL |
| MYSQL_DATABASE | kasir | nama database |
| KASIR_JWT_SECRET | rahasia-sesi-kasir | kunci token login kasir |
| CLIENT_ID / CLIENT_SECRET | kasir-app / rahasia-kasir | identitas A untuk meminta token ke B (harus sama dengan di B) |
| NAMA_TOKO / ALAMAT_TOKO | Toko Contoh / (kosong) | nama dan alamat di struk dan halaman login |
| RETRY_DASAR_MS / RETRY_MAKS | 2000 / 8 | jeda dasar retry (berlipat dua, maksimal 30 detik) dan jumlah percobaan sebelum GAGAL |

## Pengiriman asinkron ke Sistem B (pola transactional outbox)
Saat transaksi disimpan, event pengirimannya ikut disimpan di tabel `outbox` dalam transaksi database yang sama.
Pekerja latar belakang mengirimnya ke Sistem B (token JWT) dan mengulang otomatis dengan jeda berlipat.
Karena antrean ada di database, event **tidak hilang** saat Sistem B mati atau server kasir dimatikan lalu dinyalakan lagi.
Setiap percobaan dicatat di tabel `log_pengiriman` (lihat kartu "Log pengiriman ke Sistem B" di halaman kasir).
Status: PENDING, RETRY (sedang diulang), POSTED (sudah dicatat B), GAGAL (ditolak B atau melewati batas percobaan, bisa dikirim ulang).

## Endpoint
- `POST /api/login` : login kasir, mengembalikan JWT
- `GET /api/produk`, `GET /api/produk/:kode/harga`, `POST|PUT|DELETE /api/produk` : barang dan cek harga
- `GET /api/validasi/:kode` : cek kode barang ke Sistem B (sinkron)
- `POST /api/transaksi` : simpan transaksi dan antrekan event ke B (asinkron)
- `GET /api/transaksi`, `GET /api/transaksi/:id` : riwayat dan status
- `POST /api/transaksi/:id/kirim-ulang` : kirim ulang event
- `POST /api/transaksi/:id/batal` : batalkan transaksi (membalik jurnal di Sistem B; B harus aktif jika sudah dijurnal)
- `GET /api/laporan/ringkasan`, `GET /api/integrasi/status`, `POST /api/integrasi/kirim-ulang-semua`, `POST /api/ganti-password`
- `GET /api/integrasi/log` : log percobaan pengiriman

## Mengulang dari nol
Matikan kedua server. Hapus database `kasir` (HeidiSQL di Laragon, atau `mysql -uroot -e "DROP DATABASE kasir"`)
**dan** file `akuntansi.db` di folder akuntansi, bersamaan. Menghapus hanya satu sisi membuat nomor transaksi bertabrakan.

## Hosting (mode production)
Setel `APP_ENV=production` dan isi variabel yang tercantum di tabel Pengaturan di atas lewat panel environment hosting. Pada mode ini server menolak berjalan jika `KASIR_JWT_SECRET`,
`CLIENT_SECRET`, atau `AKUNTANSI_URL` belum diisi, password akun pertama wajib ditentukan lewat `KASIR_PASSWORD_AWAL`, percobaan login
dibatasi (5 kali gagal per 5 menit per IP), dan alamat IP asli dibaca dari proxy hosting. `GET /health` tersedia untuk pemeriksaan hosting.
- Hosting wajib menyediakan **MySQL**. Jika koneksi harus terenkripsi, setel `MYSQL_SSL=true`. Database boleh sudah dibuat penyedia.
- `AKUNTANSI_URL` harus alamat Sistem B yang bisa dijangkau dari server ini, sebaiknya `https://`.
- Jalankan **satu instance** saja (pekerja pengiriman berjalan di dalam proses ini).
- Perintah menjalankan: `npm install` lalu `npm start`. Platform hosting mengatur `PORT` sendiri.

## Teknologi
Sistem A memakai **Node.js dengan framework Express 4** dan **MySQL** (driver `mysql2`). Tampilan memakai HTML, CSS, dan JavaScript biasa. JWT ditulis sendiri di `jwt.js` dengan modul `crypto` bawaan Node.js.
Sistem B (folder `akuntansi`) memakai bahasa, framework, dan database yang berbeda: **Python dengan Flask** dan **SQLite**. Karena itu kedua sistem heterogen dan hanya berkomunikasi lewat REST API.
