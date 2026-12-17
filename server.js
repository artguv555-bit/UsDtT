'use strict';
// Магазин с приёмом USDT (TRC20) на «кошелёк сайта» + вывод из админки на ваш основной кошелёк.
// Приватный ключ кошелька сайта хранится ТОЛЬКО в переменной окружения PRIVATE_KEY (не в коде и не в GitHub).
// Вывод возможен только на PAYOUT_ADDRESS, заданный в окружении: через админку адрес сменить нельзя.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

try { // мини-загрузчик .env
  for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
} catch {}

const WALLET = process.env.WALLET_ADDRESS || '';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const PORT = +process.env.PORT || 3000;
const API = (process.env.TRONGRID_API || 'https://api.trongrid.io').replace(/\/$/, '');
const API_KEY = process.env.TRON_PRO_API_KEY || '';
const TTL_MS = (+process.env.ORDER_TTL_MIN || 60) * 60000;
const USDT = process.env.USDT_CONTRACT || 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const PRIVATE_KEY = (process.env.PRIVATE_KEY || '').trim().replace(/^0x/, '');
const PAYOUT = (process.env.PAYOUT_ADDRESS || '').trim();
const FEE_LIMIT = Math.round((+process.env.FEE_LIMIT_TRX || 30) * 1e6);
const DATA = path.join(__dirname, 'data'); fs.mkdirSync(DATA, { recursive: true });
const ORDERS_FILE = path.join(DATA, 'orders.json');
const WD_FILE = path.join(DATA, 'withdrawals.json');

if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(WALLET)) { console.error('Задайте WALLET_ADDRESS (TRON-адрес, начинается с T) в .env'); process.exit(1); }
if (ADMIN_TOKEN.length < 12) { console.error('Задайте ADMIN_TOKEN (минимум 12 символов) в .env'); process.exit(1); }

let tw = null;
if (PRIVATE_KEY) {
  const { TronWeb } = require('tronweb');
  if (!/^[0-9a-fA-F]{64}$/.test(PRIVATE_KEY)) { console.error('PRIVATE_KEY должен быть 64 hex-символа'); process.exit(1); }
  if (!TronWeb.isAddress(PAYOUT)) { console.error('Задайте PAYOUT_ADDRESS — ваш основной кошелёк, куда будет выводиться USDT'); process.exit(1); }
  if (TronWeb.address.fromPrivateKey(PRIVATE_KEY) !== WALLET) { console.error('PRIVATE_KEY не от кошелька WALLET_ADDRESS. Проверьте, что ключ и адрес — от одного и того же кошелька сайта'); process.exit(1); }
  if (PAYOUT === WALLET) { console.error('PAYOUT_ADDRESS должен отличаться от WALLET_ADDRESS'); process.exit(1); }
  tw = new TronWeb({ fullHost: API, headers: API_KEY ? { 'TRON-PRO-API-KEY': API_KEY } : {}, privateKey: PRIVATE_KEY });
}
const products = JSON.parse(fs.readFileSync(path.join(__dirname, 'products.json'), 'utf8'));
const toMicro = s => { const [a, b = ''] = String(s).split('.'); return +a * 1e6 + +(b + '000000').slice(0, 6); };
const fmt = m => (m / 1e6).toFixed(4);
for (const p of products) p.micro = toMicro(p.price);

let orders = []; try { orders = JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8')); } catch {}
let withdrawals = []; try { withdrawals = JSON.parse(fs.readFileSync(WD_FILE, 'utf8')); } catch {}
const writeJson = (f, d) => { fs.writeFileSync(f + '.tmp', JSON.stringify(d, null, 1)); fs.renameSync(f + '.tmp', f); };
const save = () => writeJson(ORDERS_FILE, orders);

const pub = o => ({ id: o.id, status: o.status, amount: fmt(o.amountMicro), address: WALLET, expiresAt: o.createdAt + TTL_MS, items: o.items, txid: o.txid || null });

function createOrder(body) {
  const items = []; let base = 0;
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50) throw new Error('Корзина пуста');
  for (const it of body.items) {
    const p = products.find(x => x.id === it.id); const q = Math.floor(+it.qty);
    if (!p || !(q >= 1 && q <= 100)) throw new Error('Неверный товар');
    items.push({ id: p.id, name: p.name, qty: q, price: p.price }); base += p.micro * q;
  }
  const contact = String(body.contact || '').trim().slice(0, 300);
  const now = Date.now();
  const used = new Set(orders.filter(o => o.status === 'pending' && now < o.createdAt + TTL_MS).map(o => o.amountMicro));
  // уникальная «копейка» (0.0001–0.0999 USDT) — по ней находим платёж именно этого заказа
  const free = []; for (let n = 1; n <= 999; n++) if (!used.has(base + n * 100)) free.push(n);
  if (!free.length) throw new Error('Слишком много ожидающих заказов, попробуйте позже');
  const n = free[crypto.randomInt(free.length)];
  const o = { id: crypto.randomBytes(12).toString('hex'), status: 'pending', createdAt: now, items, contact, baseMicro: base, amountMicro: base + n * 100 };
  orders.push(o); save(); return o;
}

async function tg(p) {
  const r = await fetch(API + p, { headers: API_KEY ? { 'TRON-PRO-API-KEY': API_KEY } : {} });
  if (!r.ok) throw new Error('TronGrid ' + r.status);
  return r.json();
}
async function incoming(sinceTs, limit = 200) {
  const j = await tg(`/v1/accounts/${WALLET}/transactions/trc20?only_to=true&only_confirmed=true&limit=${limit}&contract_address=${USDT}&min_timestamp=${sinceTs}&order_by=block_timestamp,asc`);
  return (j.data || []).filter(t => t.to === WALLET && t.token_info && t.token_info.address === USDT);
}
async function balance() {
  const j = await tg(`/v1/accounts/${WALLET}`); const acc = (j.data || [])[0] || {};
  const rec = (acc.trc20 || []).find(x => x[USDT] !== undefined);
  return { usdtMicro: rec ? +rec[USDT] : 0, trxSun: acc.balance || 0 };
}
async function sendUsdt(micro) {
  const r = await tw.transactionBuilder.triggerSmartContract(USDT, 'transfer(address,uint256)', { feeLimit: FEE_LIMIT, callValue: 0 },
    [{ type: 'address', value: PAYOUT }, { type: 'uint256', value: String(micro) }], WALLET);
  if (!r || !r.result || !r.result.result) throw new Error('Не удалось создать перевод (проверьте баланс TRX на кошельке сайта)');
  const signed = await tw.trx.sign(r.transaction);
  const b = await tw.trx.sendRawTransaction(signed);
  if (!b || !b.result) throw new Error('Сеть отклонила перевод: ' + JSON.stringify(b && (b.message || b.code) || b).slice(0, 200));
  return signed.txID;
}
let withdrawing = false;
let lastPoll = { ok: null, at: 0, error: null };
async function poll() {
  try {
    const now = Date.now();
    for (const o of orders) if (o.status === 'pending' && now > o.createdAt + TTL_MS + 600000) o.status = 'expired'; // +10 мин запас на подтверждение
    const pend = orders.filter(o => o.status === 'pending');
    if (pend.length) {
      const since = Math.min(...pend.map(o => o.createdAt)) - 60000;
      const txs = await incoming(since);
      const taken = new Set(orders.filter(o => o.txid).map(o => o.txid));
      for (const t of txs) {
        if (taken.has(t.transaction_id)) continue;
        const o = pend.find(x => x.status === 'pending' && x.amountMicro === +t.value && t.block_timestamp >= x.createdAt - 60000);
        if (o) { o.status = 'paid'; o.txid = t.transaction_id; o.paidAt = t.block_timestamp; taken.add(t.transaction_id); console.log('PAID', o.id, fmt(o.amountMicro)); }
      }
    }
    save(); lastPoll = { ok: true, at: Date.now(), error: null };
  } catch (e) { lastPoll = { ok: false, at: Date.now(), error: String(e.message) }; console.error('poll:', e.message); }
}
setInterval(poll, 15000); poll();

const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const readBody = req => new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > 20000) { req.destroy(); no(new Error('big')); } }); req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch { no(new Error('bad json')); } }); });
const isAdmin = req => { const a = Buffer.from(String(req.headers['x-admin-token'] || '')), b = Buffer.from(ADMIN_TOKEN); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const rate = new Map();

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'); const p = u.pathname;
    res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('referrer-policy', 'no-referrer');
    if (p === '/api/products') return send(res, 200, products.map(({ micro, ...x }) => x));
    if (p === '/api/orders' && req.method === 'POST') {
      const ip = req.socket.remoteAddress, t = Date.now(), arr = (rate.get(ip) || []).filter(x => t - x < 60000);
      if (arr.length >= 10) return send(res, 429, { error: 'Слишком часто' }); arr.push(t); rate.set(ip, arr);
      try { return send(res, 200, pub(createOrder(await readBody(req)))); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    let m = p.match(/^\/api\/orders\/([0-9a-f]{24})$/);
    if (m) { const o = orders.find(x => x.id === m[1]); return o ? send(res, 200, pub(o)) : send(res, 404, { error: 'Не найден' }); }
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(req)) return send(res, 401, { error: 'Нет доступа' });
      if (p === '/api/admin/orders') return send(res, 200, { poll: lastPoll, orders: orders.slice().reverse().slice(0, 300) });
      if (p === '/api/admin/balance') {
        const b = await balance();
        return send(res, 200, { address: WALLET, payout: PAYOUT || null, canWithdraw: !!tw, usdt: (b.usdtMicro / 1e6).toFixed(2), trx: (b.trxSun / 1e6).toFixed(2) });
      }
      if (p === '/api/admin/withdrawals') return send(res, 200, withdrawals.slice().reverse().slice(0, 100));
      if (p === '/api/admin/withdraw' && req.method === 'POST') {
        if (!tw) return send(res, 400, { error: 'Вывод не настроен: задайте PRIVATE_KEY и PAYOUT_ADDRESS в окружении сервера' });
        if (withdrawing) return send(res, 429, { error: 'Предыдущий вывод ещё выполняется, подождите' });
        withdrawing = true;
        try {
          const b = await readBody(req); const bal = await balance();
          let micro;
          if (b.all) micro = bal.usdtMicro;
          else { if (!/^\d+(\.\d{1,6})?$/.test(String(b.amount))) return send(res, 400, { error: 'Неверная сумма' }); micro = toMicro(b.amount); }
          if (!(micro > 0)) return send(res, 400, { error: 'Нечего выводить' });
          if (micro > bal.usdtMicro) return send(res, 400, { error: `Недостаточно USDT: на балансе ${(bal.usdtMicro / 1e6).toFixed(2)}` });
          if (bal.trxSun < 10e6) return send(res, 400, { error: `Мало TRX на комиссию: ${(bal.trxSun / 1e6).toFixed(2)} TRX. Пополните кошелёк сайта на 15–30 TRX` });
          const txid = await sendUsdt(micro);
          withdrawals.push({ at: Date.now(), amountMicro: micro, to: PAYOUT, txid }); writeJson(WD_FILE, withdrawals);
          console.log('WITHDRAW', fmt(micro), '->', PAYOUT, txid);
          return send(res, 200, { ok: true, txid, amount: (micro / 1e6).toFixed(2), to: PAYOUT });
        } catch (e) { console.error('withdraw:', e.message); return send(res, 500, { error: e.message }); }
        finally { withdrawing = false; }
      }
      if (p === '/api/admin/incoming') return send(res, 200, (await incoming(Date.now() - 7 * 864e5, 100)).reverse().map(t => ({ txid: t.transaction_id, from: t.from, amount: fmt(+t.value), time: t.block_timestamp })));
      if (p === '/api/admin/mark' && req.method === 'POST') {
        const b = await readBody(req); const o = orders.find(x => x.id === b.id); if (!o) return send(res, 404, { error: 'Не найден' });
        o.status = b.status === 'delivered' ? 'delivered' : 'paid'; save(); return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: 'Нет' });
    }
    const file = p === '/' ? '/index.html' : p === '/admin' ? '/admin.html' : p;
    const fp = path.join(__dirname, 'public', path.normalize(file).replace(/^(\.\.[\/\\])+/, ''));
    if (!fp.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(fp)] || 'application/octet-stream' }); fs.createReadStream(fp).pipe(res);
  } catch (e) { console.error(e); send(res, 500, { error: 'Ошибка сервера' }); }
}).listen(PORT, () => console.log(`Магазин: http://localhost:${PORT}   Админка: http://localhost:${PORT}/admin   Кошелёк: ${WALLET}`));
