import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { redis, queue, User, Order, Event } from './db.js';
import { release, startWorker } from './dispatch.js';
import { extraRoutes, seedAdmin } from './extra.js';


const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.raw = buf; } }));
app.get('/', (_req, res) => res.redirect('/docs'));

const fail = (status, code, message) => { throw Object.assign(new Error(message), { status, code }); };
const sign = (u) => jwt.sign({ id: u.id, role: u.role }, process.env.JWT_SECRET, { expiresIn: '7d' });
const auth = (...roles) => (req, _res, next) => {
  try { req.user = jwt.verify(req.headers.authorization?.split(' ')[1], process.env.JWT_SECRET); }
  catch { fail(401, 'UNAUTHORIZED', 'Missing or invalid token'); }
  if (roles.length && !roles.includes(req.user.role)) fail(403, 'FORBIDDEN', 'Wrong role');
  next();
};
const self = (req) => { if (req.params.id !== req.user.id) fail(403, 'FORBIDDEN', 'Not your account'); };
const Point = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) });
const view = (o) => ({ id: o.id, status: o.status, total: o.total, rider_id: o.riderId, paid: o.paid });

// Auth (admin accounts are seeded, never self-registered)
const Creds = z.object({ email: z.string().email(), password: z.string().min(8) });
app.post('/api/auth/register', async (req, res) => {
  const b = Creds.extend({ role: z.enum(['customer', 'restaurant', 'rider']), location: Point.optional() }).parse(req.body);
  const u = await User.create({ ...b, password: await bcrypt.hash(b.password, 10) });
  res.status(201).json({ id: u.id, token: sign(u) });
});
app.post('/api/auth/login', async (req, res) => {
  const b = Creds.parse(req.body);
  const u = await User.findOne({ email: b.email });
  if (!u || !(await bcrypt.compare(b.password, u.password))) fail(401, 'UNAUTHORIZED', 'Bad credentials');
  res.json({ id: u.id, token: sign(u) });
});

app.post('/api/eval/actors', async (req, res) => {
  if (process.env.ENABLE_EVAL !== 'true') fail(404, 'NOT_FOUND', 'Disabled');
  const b = req.body;
  const make = async (role, n = 0) => Promise.all(Array.from({ length: n }, async () => {
    const u = await User.create({ role, location: b.near, capacity: b.rider_capacity ?? 2 });
    return { id: u.id, token: sign(u), ...(role === 'rider' && { capacity: u.capacity }) };
  }));
  res.json({ riders: await make('rider', b.riders), restaurants: await make('restaurant', b.restaurants),
    customers: await make('customer', b.customers) });
});

app.post('/api/orders', auth('customer'), async (req, res) => {
  const idemKey = req.get('Idempotency-Key') || fail(400, 'VALIDATION', 'Idempotency-Key required');
  const b = z.object({
    restaurant_id: z.string().regex(/^[a-f0-9]{24}$/), drop: Point.optional(),
    items: z.array(z.object({ name: z.string(), qty: z.number().int().positive(), price: z.number().positive() })).min(1),
  }).parse({ ...req.body, restaurant_id: req.body?.restaurant_id ?? req.body?.restaurantId });
  const drop = b.drop ?? (await User.findById(req.user.id))?.location;
  if (!drop) fail(400, 'VALIDATION', 'drop required');
  const r = await User.findOne({ _id: b.restaurant_id, role: 'restaurant' });
  if (!r) fail(404, 'NOT_FOUND', 'Restaurant not found');
  try {
    const o = await Order.create({ customerId: req.user.id, restaurantId: r.id, items: b.items, drop,
      pickup: r.location, idemKey, total: b.items.reduce((s, i) => s + i.qty * i.price, 0) });
    res.status(201).json(view(o));
  } catch (e) {
    if (e.code !== 11000) throw e;   // unique index makes retries safe, even in parallel
    res.json(view(await Order.findOne({ customerId: req.user.id, idemKey })));
  }
});

const load = async (req) => {
  const o = await Order.findById(req.params.id);
  if (!o) fail(404, 'NOT_FOUND', 'Order not found');
  const { id, role } = req.user;
  if (role !== 'admin' && ![o.customerId, o.restaurantId, o.riderId].includes(id)) fail(403, 'FORBIDDEN', 'Not your order');
  return o;
};
app.get('/api/orders/:id', auth(), async (req, res) => res.json(view(await load(req))));

// next status -> [allowed current statuses, allowed roles]
const RULES = {
  ACCEPTED: [['PLACED'], ['restaurant']],
  READY: [['ACCEPTED'], ['restaurant']],
  PICKED_UP: [['READY'], ['rider']],
  DELIVERED: [['PICKED_UP'], ['rider']],
  CANCELLED: [['PLACED', 'ACCEPTED'], ['customer', 'restaurant', 'admin']],
};
app.post('/api/orders/:id/status', auth(), async (req, res) => {
  const o = await load(req);
  const next = req.body?.status;
  if (!Object.hasOwn(RULES, next)) fail(400, 'VALIDATION', 'Unknown status');
  const [from, roles] = RULES[next];
  if (!roles.includes(req.user.role)) fail(403, 'FORBIDDEN', 'Wrong role');
  if (!from.includes(o.status) || (req.user.role === 'customer' && o.status !== 'PLACED'))
    fail(409, 'ILLEGAL_TRANSITION', `${o.status} -> ${next}`);
  if (next === 'ACCEPTED' && !o.paid) fail(409, 'UNPAID', 'Payment not received');
  const updated = await Order.findOneAndUpdate({ _id: o.id, status: o.status }, { status: next, [`times.${next}`]: new Date() }, { new: true });
  if (!updated) fail(409, 'CONFLICT', 'Order changed, retry');
  if (next === 'READY') await queue.add('offer', { orderId: o.id }, { removeOnComplete: true });
  if (next === 'DELIVERED') await release(updated.riderId);
  res.json(view(updated));
});

app.post('/api/riders/:id/location', auth('rider'), async (req, res) => {
  self(req);
  const { lat, lng } = Point.parse(req.body);
  await redis.multi().geoadd('riders', lng, lat, req.user.id).zadd('seen', Date.now(), req.user.id).exec();
  res.sendStatus(204);
});
app.get('/api/riders/:id/offers', auth('rider'), async (req, res) => {
  self(req);
  const list = await Order.find({ 'offer.riderId': req.user.id, 'offer.expiresAt': { $gt: new Date() } });
  res.json({ offers: list.map((o) => ({ offer_id: o.offer.id, order_id: o.id })) });
});
app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), async (req, res) => {
  self(req);
  // One conditional write: a late or duplicate accept matches nothing
  const o = await Order.findOneAndUpdate(
    { 'offer.id': req.params.offerId, 'offer.riderId': req.user.id, 'offer.expiresAt': { $gt: new Date() }, status: 'READY', riderId: null },
    { $set: { riderId: req.user.id }, $unset: { offer: 1 } }, { new: true });
  if (!o) fail(409, 'OFFER_EXPIRED', 'Offer is no longer available');
  res.json(view(o));
});

app.post('/api/payments/webhook', async (req, res) => {
  const { t, v1 = '' } = Object.fromEntries((req.get('X-Signature') || '').split(',').map((p) => p.split('=')));
  const want = createHmac('sha256', process.env.WEBHOOK_SECRET).update(`${t}.${req.raw}`).digest('hex');
  const ok = v1.length === want.length && timingSafeEqual(Buffer.from(v1), Buffer.from(want));
  if (!ok || !(Math.abs(Date.now() / 1000 - t) <= 300)) fail(401, 'BAD_SIGNATURE', 'Rejected');
  const { id, type, data } = req.body;
  if (await Event.exists({ _id: id })) return res.json({ duplicate: true });
  if (type === 'payment.succeeded') {
    const o = await Order.findById(data.order_id);
    if (!o || o.total !== data.amount) fail(400, 'VALIDATION', 'Unknown order or wrong amount');
    await Order.updateOne({ _id: o.id }, { paid: true });   // safe to repeat
  }
  await Event.updateOne({ _id: id }, {}, { upsert: true });  // recorded only after success
  res.json({ ok: true });
});

extraRoutes(app, { auth, load, fail, view });

app.use((_req, _res) => fail(404, 'NOT_FOUND', 'No such route'));
app.use((e, _req, res, _next) => {
  const status = e instanceof z.ZodError ? 400 : e.code === 11000 ? 409 : e.name === 'CastError' ? 400 : e.status || 500;
  if (status === 500) console.error(e);
  res.status(status).json({ error: {
    code: status === 500 ? 'INTERNAL' : typeof e.code === 'string' ? e.code : status === 409 ? 'CONFLICT' : 'VALIDATION',
    message: status === 500 ? 'Something went wrong' : e.message } });
});

await seedAdmin();
startWorker();
app.listen(process.env.PORT || 3000, () => console.log('up'));
