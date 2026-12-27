# Architecture

One deployable: API, dispatch worker and SSE gateway in one Node process.

```mermaid
flowchart LR
  Client --> API[Express API]
  Provider[Payment provider] --> API
  API --> Mongo[(MongoDB)]
  API -->|pings| Redis[(Redis GEO)]
  API -->|order READY| Queue[[BullMQ]]
  Queue --> Worker[Dispatch worker]
  Worker --> Redis
  Worker --> Mongo
  API -->|SSE| Client
  API --> LLM
```

## Data model

- **User:** role, email, password hash, location, capacity, load
- **Order:** customerId, restaurantId, riderId, items, total, pickup, drop, status, paid, offer {id, riderId, expiresAt}, tried[], idemKey, times
- **Event:** processed webhook ids
- **Redis:** `riders` (GEO positions), `seen` (last ping time)

## Dispatch

1. READY adds an `offer` job.
2. The worker finds online riders within 5 km of the restaurant, nearest first.
3. It reserves capacity with a conditional update (`load < capacity`).
4. It attaches the offer only if the order has none; otherwise it releases the slot.
5. A delayed job expires the offer after 30 s, releases the slot and tries the next rider.

Accept is one conditional update requiring the same offer, the same rider and `expiresAt > now`,
so a late or repeated accept gets 409.

## Other guarantees

- Unique index on (customerId, idemKey) prevents duplicate orders.
- Status changes match on the current status, so illegal or concurrent changes fail.
- Webhooks: HMAC over the raw body, 5 minute window, stored event ids.

## Scaling location writes

100 riders pinging every 5 s is about 20 pings per second. Each ping is two Redis writes and none to MongoDB.
To grow: partition the GEO keys by city or zone.

## Trade-offs and limits

- SSE reads the database every 2 s per subscriber. Redis pub/sub would scale better.
- A crash between reserving capacity and saving the offer leaks a slot. A reconciliation job would fix it.
- A crash after marking READY but before queueing leaves the order undispatched.
- ETA uses straight-line distance at 20 km/h.
- Offline riders stay in the GEO set and are filtered by last ping time.
- No rate limiting.
