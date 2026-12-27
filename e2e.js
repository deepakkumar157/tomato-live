// Run while the app is up:  node --env-file=.env e2e.js
// Against the live link:    $env:BASE="https://your-app-url"; node --env-file=.env e2e.js
import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.BASE || 'http://localhost:3000';
let failed = 0;
const check = (name, ok, extra) => {
  console.log(ok ? 'PASS' : 'FAIL', name, ok ? '' : JSON.stringify(extra ?? ''));
  if (!ok) failed++;
};
async function call(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

// A random spot, so riders from earlier runs are not nearby
const near = { lat: 10 + Math.random() * 20, lng: 70 + Math.random() * 15 };
const a = (await call('POST', '/api/eval/actors', null,
  { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 })).data;
const [rider] = a.riders, [rest] = a.restaurants, [cust] = a.customers;
check('create actors', rider && rest && cust, a);

const ping = await call('POST', `/api/riders/${rider.id}/location`, rider.token, near);
check('rider location', ping.status === 204, ping);

const body = { restaurant_id: rest.id, drop: { lat: near.lat + 0.01, lng: near.lng },
  items: [{ name: 'Dosa', qty: 2, price: 80 }] };
const key = { 'Idempotency-Key': randomUUID() };
const order = await call('POST', '/api/orders', cust.token, body, key);
check('create order', order.status === 201 && order.data.total === 160, order);
const id = order.data.id;
const again = await call('POST', '/api/orders', cust.token, body, key);
check('same key gives same order', again.data.id === id, again);

const setStatus = (token, status) => call('POST', `/api/orders/${id}/status`, token, { status });
check('unpaid order cannot be accepted', (await setStatus(rest.token, 'ACCEPTED')).status === 409);

const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: id, amount: 160 } });
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', process.env.WEBHOOK_SECRET).update(`${t}.${raw}`).digest('hex');
const pay = (sig) => call('POST', '/api/payments/webhook', null, raw, { 'X-Signature': `t=${t},v1=${sig}` });
check('forged webhook rejected', (await pay('0'.repeat(64))).status === 401);
check('signed webhook accepted', (await pay(v1)).status === 200);
check('replayed webhook ignored', (await pay(v1)).data.duplicate === true);

check('accepted', (await setStatus(rest.token, 'ACCEPTED')).status === 200);
check('ready', (await setStatus(rest.token, 'READY')).status === 200);

let offer;
for (let i = 0; i < 20 && !offer; i++) {
  await new Promise((r) => setTimeout(r, 500));
  offer = (await call('GET', `/api/riders/${rider.id}/offers`, rider.token)).data.offers?.[0];
}
check('rider gets offer', offer?.order_id === id, offer);
const accept = () => call('POST', `/api/riders/${rider.id}/offers/${offer?.offer_id}/accept`, rider.token);
const first = await accept();
check('rider accepts', first.status === 200, first);
check('second accept rejected', (await accept()).status === 409);

const ctrl = new AbortController();
const track = await fetch(`${BASE}/api/orders/${id}/track`,
  { headers: { authorization: `Bearer ${cust.token}` }, signal: ctrl.signal });
const chunk = new TextDecoder().decode((await track.body.getReader().read()).value);
ctrl.abort();
check('tracking sends ETA', chunk.includes('eta_seconds'), chunk);

const help = await call('POST', '/api/support/ask', cust.token, { question: 'Where is my order?', order_id: id });
check('support answers', help.status === 200, help);
console.log('  tools used:', help.data.tools_used, '\n  answer:', help.data.answer);

check('picked up', (await setStatus(rider.token, 'PICKED_UP')).status === 200);
check('delivered', (await setStatus(rider.token, 'DELIVERED')).status === 200);
check('cannot cancel after delivery', (await setStatus(cust.token, 'CANCELLED')).status === 409);

console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
