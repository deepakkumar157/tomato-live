import mongoose from 'mongoose';
import Redis from 'ioredis';
import { Queue } from 'bullmq';

const { Schema, model } = mongoose;
await mongoose.connect(process.env.MONGO_URL);
export const redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
export const queue = new Queue('dispatch', { connection: redis });

const point = { lat: Number, lng: Number };
export const User = model('User', new Schema({
  email: { type: String, unique: true, sparse: true }, password: String,
  role: String, location: point,
  capacity: { type: Number, default: 2 }, load: { type: Number, default: 0 },
}));

const order = new Schema({
  customerId: String, restaurantId: String, riderId: { type: String, default: null },
  items: [{ _id: false, name: String, qty: Number, price: Number }], total: Number,
  pickup: point, drop: point,
  status: { type: String, default: 'PLACED' }, paid: { type: Boolean, default: false },
  offer: { type: { _id: false, id: String, riderId: String, expiresAt: Date } },
  tried: [String], idemKey: String, times: Object,
}, { timestamps: true });
order.index({ customerId: 1, idemKey: 1 }, { unique: true });
order.index({ 'offer.riderId': 1 });
export const Order = model('Order', order);

export const Event = model('Event', new Schema({ _id: String }));
