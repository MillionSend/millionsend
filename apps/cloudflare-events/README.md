# Cloudflare events Worker

Cloudflare Email Service reports what happened to each message (delivered,
deferred, bounced, failed, rejected, complained) only through **event
subscriptions**, which publish to a Cloudflare Queue. This Worker consumes that
queue and posts each batch to MillionSend's API at `POST /cloudflare/events`.
It signs every batch with the shared `CLOUDFLARE_EVENTS_SECRET` (an HMAC-SHA256
in the Standard Webhooks style: `webhook-id`, `webhook-timestamp`,
`webhook-signature`). The API normalizes the events into the same pipeline as
SES events, so statuses, suppressions, webhooks, counters and the breakers work
the same on both providers.

A batch is acknowledged only after the API answers 2xx. Any other answer is
retried with backoff (30 s, doubling, up to an hour). After `max_retries` the
batch moves to the dead letter queue, where it waits to be replayed instead of
being lost.

Without this Worker, MillionSend still records what Cloudflare answers when it
accepts a send: accepted, immediate permanent bounces and suppressed
recipients. Deliveries, later bounces and complaints need the Worker.

## Setup

1. On the API, set the secret and restart:

   ```sh
   CLOUDFLARE_EVENTS_SECRET=$(openssl rand -hex 32)
   ```

   `POST /cloudflare/events` exists only while it is set. If the API sits
   behind the dashboard's hostname, route that path to the API, as for
   `/ses/events`.

2. Create the queue and its dead letter queue:

   ```sh
   cd apps/cloudflare-events
   npx wrangler queues create millionsend-email-events
   npx wrangler queues create millionsend-email-events-dlq
   ```

3. Give the Worker the same secret and deploy it with the API's URL:

   ```sh
   npx wrangler secret put MILLIONSEND_EVENTS_SECRET
   npx wrangler deploy --var MILLIONSEND_EVENTS_URL:https://api.example.com/cloudflare/events
   ```

4. Subscribe each sending domain's events to the queue. In the dashboard, open
   Email Service, then the domain, then Event subscriptions. Send every email
   sending event type to `millionsend-email-events`.

## Notes

- Cloudflare's docs say events are published only for messages to verified
  destination addresses while Email Service is in beta. The send's own answer
  covers the immediate outcomes either way.
- The API drops, and logs, events of another Cloudflare account than
  `CLOUDFLARE_ACCOUNT_ID` and event types it does not know. It acknowledges
  them, so they are not retried.
- Redelivered events are harmless: each one carries a dedupe key, so a status
  is recorded once.

`pnpm test` runs the Worker's tests under Node. The Worker itself only needs
`wrangler` (run through `npx`) to deploy.
