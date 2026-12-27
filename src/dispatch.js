import { randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import { redis, queue, User, Order } from './db.js';

export const release = (riderId) =>
  User.updateOne({ _id: riderId, load: { $gt: 0 } }, { $inc: { load: -1 } });

const retry = (orderId) =>
  queue.add('offer', { orderId }, { delay: 3000, removeOnComplete: true });

async function offer(orderId) {
  const order = await Order.findOne({ _id: orderId, status: 'READY', riderId: null, offer: null });
  if (!order) return;
  const { lat, lng } = order.pickup;
  const nearby = await redis.geosearch('riders', 'FROMLONLAT', lng, lat, 'BYRADIUS', 5, 'km', 'ASC');

  for (const riderId of nearby) {
    if (order.tried.includes(riderId)) continue;
    const seen = await redis.zscore('seen', riderId);
    if (!seen || Date.now() - seen > 60_000) continue;           // offline

    // Atomic capacity reservation: parallel workers cannot overfill a rider
    const rider = await User.findOneAndUpdate(
      { _id: riderId, $expr: { $lt: ['$load', '$capacity'] } }, { $inc: { load: 1 } });
    if (!rider) continue;

    const offerId = randomUUID();
    // Atomic claim: only one live offer per order
    const res = await Order.updateOne(
      { _id: orderId, status: 'READY', riderId: null, offer: null },
      { offer: { id: offerId, riderId, expiresAt: new Date(Date.now() + 30_000) } });
    if (!res.modifiedCount) return release(riderId);
    return queue.add('expire', { orderId, offerId }, { delay: 30_000, removeOnComplete: true });
  }
  await Order.updateOne({ _id: orderId }, { tried: [] });        // start a new round
  await retry(orderId);
}

async function expire({ orderId, offerId }) {
  const old = await Order.findOneAndUpdate(
    { _id: orderId, 'offer.id': offerId },
    [{ $set: { tried: { $concatArrays: ['$tried', ['$offer.riderId']] } } }, { $unset: 'offer' }]);
  if (!old) return;                                              // already accepted or cancelled
  await release(old.offer.riderId);
  await offer(orderId);
}

export const startWorker = () => new Worker('dispatch',
  (job) => (job.name === 'expire' ? expire(job.data) : offer(job.data.orderId)),
  { connection: redis, concurrency: 20 });
