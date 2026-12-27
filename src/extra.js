import bcrypt from 'bcryptjs';
import { redis, User, Order } from './db.js';

const km = (a, b) => {
  const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 +
    Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};

// Live view of an order. ETA assumes 20 km/h and about 10 minutes of preparation.
async function snapshot(o) {
  let rider = null;
  if (o.riderId) {
    const [p] = await redis.geopos('riders', o.riderId);
    if (p) rider = { lat: +p[1], lng: +p[0] };
  }
  const travel = (a, b) => (km(a, b) / 20) * 3600;
  let eta = null;
  if (o.status === 'PICKED_UP') eta = travel(rider || o.pickup, o.drop);
  else if (!['DELIVERED', 'CANCELLED'].includes(o.status)) {
    const prep = o.status === 'READY' ? 0 : 600;
    eta = Math.max(prep, rider ? travel(rider, o.pickup) : 0) + travel(o.pickup, o.drop);
  }
  return { id: o.id, status: o.status, total: o.total, rider_id: o.riderId, rider,
    eta_seconds: eta === null ? null : Math.round(eta) };
}

// Delay reasons come from rules on stored data, not from the model
function delayReason(o) {
  const mins = (Date.now() - (o.times?.[o.status] || o.createdAt)) / 60000;
  if (o.status === 'PLACED' && !o.paid) return 'PAYMENT_PENDING';
  if (o.status === 'PLACED' && mins > 5) return 'RESTAURANT_NOT_ACCEPTING';
  if (o.status === 'ACCEPTED' && mins > 15) return 'SLOW_PREPARATION';
  if (o.status === 'READY' && !o.riderId && mins > 2) return 'NO_RIDER_AVAILABLE';
  if (o.status === 'READY' && o.riderId && mins > 10) return 'PICKUP_DELAY';
  if (o.status === 'PICKED_UP' && mins > 30) return 'SLOW_TRANSIT';
  return 'NO_DELAY_DETECTED';
}

async function llm(messages, tools, tool_choice) {
  const res = await fetch(`${process.env.LLM_BASE_URL}/chat/completions`, {
    method: 'POST', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.LLM_API_KEY}` },
    body: JSON.stringify({ model: process.env.LLM_MODEL, messages, tools, tool_choice }),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}`);
  return (await res.json()).choices[0].message;
}

const tool = (name, description) => ({ type: 'function',
  function: { name, description, parameters: { type: 'object', properties: {} } } });
const TOOLS = [tool('get_order_status', 'Current status, rider position and ETA of this order'),
  tool('get_delay_reason', 'Why this order is delayed, if it is')];

export function extraRoutes(app, { auth, load, fail, view }) {
  app.get('/api/orders/:id/track', auth(), async (req, res) => {
    await load(req);                                   // ownership check
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    let timer, closed = false;
    req.on('close', () => { closed = true; clearTimeout(timer); });
    const push = async () => {
      try {
        const data = await snapshot(await Order.findById(req.params.id));
        if (closed) return;
        res.write(`event: update\ndata: ${JSON.stringify(data)}\n\n`);
        if (['DELIVERED', 'CANCELLED'].includes(data.status)) return res.end();
        timer = setTimeout(push, 2000);
      } catch (e) { console.error(e); res.end(); }
    };
    await push();
  });

  app.post('/api/support/ask', auth('customer'), async (req, res) => {
    const question = String(req.body?.question || '').slice(0, 500);
    if (!question) fail(400, 'VALIDATION', 'question required');
    let o;
    if (req.body.order_id) { req.params.id = req.body.order_id; o = await load(req); }
    else o = await Order.findOne({ customerId: req.user.id }).sort({ createdAt: -1 });
    if (!o) fail(404, 'NOT_FOUND', 'No order found');

    // Tools take no arguments, so the model can never read another user's order
    const run = { get_order_status: () => snapshot(o), get_delay_reason: () => ({ reason: delayReason(o) }) };
    const facts = { ...(await snapshot(o)), delay_reason: delayReason(o) };
    let answer = `Your order is ${facts.status}. Delay reason: ${facts.delay_reason}.`;
    const tools_used = [];
    try {
      const messages = [
        { role: 'system', content: 'You are food delivery support. Answer only from tool results. Never guess a status, time or reason.' },
        { role: 'user', content: question }];
      const first = await llm(messages, TOOLS, 'required');
      messages.push(first);
      for (const c of first.tool_calls || []) {
        tools_used.push(c.function.name);
        const out = run[c.function.name] ? await run[c.function.name]() : { error: 'unknown tool' };
        messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(out) });
      }
      if (tools_used.length) answer = (await llm(messages, TOOLS, 'none')).content || answer;
    } catch (e) { console.error(e.message); }          // model down: keep the templated answer
    res.json({ answer, tools_used, order: view(o), delay_reason: facts.delay_reason });
  });

  app.get('/api/ops/delays', auth('admin'), async (_req, res) => {
    const open = await Order.find({ status: { $nin: ['DELIVERED', 'CANCELLED'] } }).limit(500);
    res.json({ delays: open.map((o) => ({ order_id: o.id, status: o.status, reason: delayReason(o) })) });
  });

  const paths = {};
  for (const [method, path] of [['post', '/api/auth/register'], ['post', '/api/auth/login'], ['post', '/api/eval/actors'],
    ['post', '/api/orders'], ['get', '/api/orders/{id}'], ['post', '/api/orders/{id}/status'], ['get', '/api/orders/{id}/track'],
    ['post', '/api/riders/{id}/location'], ['get', '/api/riders/{id}/offers'], ['post', '/api/riders/{id}/offers/{offerId}/accept'],
    ['post', '/api/payments/webhook'], ['post', '/api/support/ask'], ['get', '/api/ops/delays']]) {
    const parameters = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    (paths[path] ||= {})[method] = { parameters, responses: { 200: { description: 'OK' } } };
  }
  app.get('/openapi.json', (_req, res) => res.json({ openapi: '3.0.0', info: { title: 'Tomato Live', version: '1.0.0' }, paths }));
  app.get('/docs', (_req, res) => res.send(`<!doctype html><title>Docs</title><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui.css"><div id="d"></div><script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui-bundle.js"></script><script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#d'})</script>`));
}

export async function seedAdmin() {
  const { ADMIN_EMAIL: email, ADMIN_PASSWORD: pw } = process.env;
  if (email && pw) await User.updateOne({ email }, { role: 'admin', password: await bcrypt.hash(pw, 10) }, { upsert: true });
}
