// JWT HS256 minimal (tanpa library tambahan)
const crypto = require('crypto');
const b64 = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
const sig = (data, secret) => crypto.createHmac('sha256', secret).update(data).digest('base64url');

function sign(payload, secret, ttlDetik = 900) {
  const now = Math.floor(Date.now() / 1000);
  const data = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ ...payload, iat: now, exp: now + ttlDetik });
  return data + '.' + sig(data, secret);
}
function verify(token, secret) {
  const p = String(token || '').split('.');
  if (p.length !== 3) throw new Error('format token salah');
  const a = Buffer.from(sig(p[0] + '.' + p[1], secret)), b = Buffer.from(p[2]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('tanda tangan token tidak valid');
  const pl = JSON.parse(Buffer.from(p[1], 'base64url').toString());
  if (pl.exp < Math.floor(Date.now() / 1000)) throw new Error('token kedaluwarsa');
  return pl;
}
module.exports = { sign, verify };
