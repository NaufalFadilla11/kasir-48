// Adapter transformasi: format Kasir -> format Akuntansi
const PPN = 0.11;
// cadangan untuk barang lama yang belum punya kode_akun
const MAP = { 'BRG-001': '4101', 'BRG-002': '4102', 'BRG-003': '4103', 'BRG-004': '4104' };
const AKUN = { kas: '1101', bank: '1102', ppn: '2201', diskon: '4901' };   // tunai -> Kas, QRIS/transfer -> Bank
const r2 = n => Math.round(n * 100) / 100;

// Harga di Kasir sudah termasuk PPN: pendapatan = harga / 1,11, sisanya PPN.
function toJurnal(trx, items, attempt = 1) {
  const k = 1 + PPN, rev = {};
  for (const it of items) {
    const akun = it.kode_akun || MAP[it.kode];            // kode_barang -> kode_akun pendapatan barang itu
    if (!akun) throw new Error('Kode barang tanpa akun pendapatan: ' + it.kode);
    rev[akun] = r2((rev[akun] || 0) + r2(it.harga * it.qty / k));
  }
  const sumRev = Object.values(rev).reduce((s, v) => s + v, 0);
  const dsk = r2(trx.diskon / k);                          // bagian diskon di luar PPN
  const ppn = r2(trx.total + dsk - sumRev);                // PPN = penyeimbang, jurnal selalu tepat seimbang
  const lines = [{ kode_akun: (trx.metode || 'TUNAI') === 'TUNAI' ? AKUN.kas : AKUN.bank, nilai_debit: trx.total, nilai_kredit: 0 }]; // total_bayar
  if (dsk > 0) lines.push({ kode_akun: AKUN.diskon, nilai_debit: dsk, nilai_kredit: 0 });
  for (const [a, v] of Object.entries(rev)) lines.push({ kode_akun: a, nilai_debit: 0, nilai_kredit: v });
  lines.push({ kode_akun: AKUN.ppn, nilai_debit: 0, nilai_kredit: ppn });
  return {
    transaction_id: trx.id,
    request_id: `REQ-${trx.id}-${attempt}`,
    tanggal_jurnal: new Date(trx.waktu).toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' }),
    lines
  };
}
module.exports = { MAP, toJurnal };
