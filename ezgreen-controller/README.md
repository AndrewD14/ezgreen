# ezgreen-controller

Internal Controller/API service. It binds only to `127.0.0.1`; browsers and
mobile clients must use the website server instead.

Requires Node.js 24 or 25 and PostgreSQL. Copy `.env.example` to `.env`,
set the local database settings, and configure a random
`WEBSITE_SHARED_SECRET` of at least 32 bytes. Never commit the real secret.
The parser API URL defaults to `http://127.0.0.1:8782`; the parser command
API itself is not implemented yet.

```text
npm install
npm run dev
npm test
npm run typecheck
npm run build
npm start
```

`GET /health` is an unauthenticated liveness check, not a database or parser
readiness check. No application, notification, or WebSocket routes are exposed
yet. The shared secret is validated at startup but request authentication is
not implemented; do not treat this service as ready for production use.
