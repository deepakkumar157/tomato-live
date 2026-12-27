# Tomato Live

Order dispatch and live tracking backend. Node.js, Express, MongoDB, Redis, BullMQ, SSE.

**Live:** https://tomato-live-6xem.onrender.com (API docs at `/docs`)

## Setup

Requires Node 22.9+, MongoDB and Redis 6.2+ (eviction policy `noeviction`).

    npm install
    cp .env.example .env     # fill in the values
    npm start
    node --env-file=.env e2e.js   # end-to-end check, server must be running

## Test logins

`POST /api/auth/login` with password `demo-pass-123`:
`customer@demo.com`, `restaurant@demo.com`, `rider@demo.com`.
Admin is seeded from `ADMIN_EMAIL` and `ADMIN_PASSWORD`.

## Tracking

`GET /api/orders/:id/track` with `Authorization: Bearer <token>`. Server-sent `update` events every 2 s:
`{id, status, total, rider_id, rider: {lat, lng}, eta_seconds}`. The stream closes on DELIVERED or CANCELLED.

## Order body

    {"restaurant_id": "...", "drop": {"lat": 0, "lng": 0}, "items": [{"name": "Dosa", "qty": 2, "price": 80}]}

Header: `Idempotency-Key`.

## AI support

`POST /api/support/ask` with `{"question": "...", "order_id": "..."}`.
Tools: `get_order_status`, `get_delay_reason`. Ops view (admin): `GET /api/ops/delays`.

## Feature status

| Item                                            | Status                                     |
| ----------------------------------------------- | ------------------------------------------ |
| M1 auth and roles, M2 state machine             | Done                                       |
| M3 locations, M4 dispatch                       | Done; not load tested                      |
| M5 tracking and ETA, M6 payments, M7 AI support | Done                                       |
| API docs                                        | Lists routes; request schemas not included |
| G1 race tests, G2 simulator, bonus features     | Not done                                   |

`e2e.js` covers one order from creation to delivery.

## AI usage log

- Claude (Anthropic): generated the initial code, the end-to-end script and these documents, and helped debug setup.
- Me: set up MongoDB Atlas, Redis Cloud and the LLM provider, ran the tests and deployed.
- Runtime: an OpenAI-compatible LLM answers support questions using the two tools above.

