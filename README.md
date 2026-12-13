# CivicX

A small web app where neighbours report local problems, back the ones they share, and watch each one get fixed.

**Live:** https://civicx-silk.vercel.app

![CivicX home page](docs/screenshot.png)

## Why I built it

Potholes, dead streetlights and overflowing bins usually stay broken because nobody knows who has already reported them. CivicX puts every report on one map and one board, shows how many people are affected, and keeps a public log of what the team did.

## Features

- Sign up and sign in (JWT, passwords hashed with bcrypt)
- Report an issue with a title, details, category, photo and a pin on the map
- Live map of all reports, coloured by status
- "Me too" votes: one per person, and five votes make an issue high priority
- Search, filter by status and category, sort by urgency, votes or date, and a "My reports" view
- Public progress timeline on every report
- Admin view: change a status and post a note
- Photos are shrunk in the browser before upload
- Works on phones, keyboard friendly, respects reduced motion

## Tech

Node.js 22, Express, SQLite (better-sqlite3), JSON Web Tokens, Leaflet with OpenStreetMap, plain HTML, CSS and JavaScript. Deployed on Vercel.

## Run it

```bash
nvm use 22        # better-sqlite3 needs Node 22
cp .env.example .env
npm install
npm start
```

Open http://localhost:4000. Run the tests with `npm test`.

Demo accounts (password `demo1234` for both): `admin@civicx.demo` and `citizen@civicx.demo`.

## Main logic

1. `server.js` checks the token on every protected route and looks the user up in the database, so role changes apply at once.
2. A new report gets "High" priority if its text mentions danger words such as flood, exposed wire or accident.
3. `POST /api/issues/:id/vote` adds or removes your vote. At five votes a Medium issue is promoted to High and the timeline records why.
4. Only admins can call `PATCH /api/issues/:id/status`. Every change adds a timeline entry.
5. The list is sorted so open issues come first, then by priority, then newest.

## Fixes in this version

- The app crashed on Node 26 because the SQLite addon had no build. It now pins Node 22 (`.nvmrc`, `engines`).
- Uploads that were too large or the wrong type returned an HTML error page. They now return a clear JSON message.
- Resolved issues no longer sit at the top of the list.
- Registering showed "already registered" for any error. It now validates the name, email and password first.
- The JWT secret had a guessable default in production. A missing secret now becomes a random one.
- Search for `%` or `_` matched everything. It now matches the characters literally.
- Status notes could not be typed and the history was never shown. Both now work.
- Added rate limiting on sign in, JSON 404s for unknown API routes and basic security headers.
- Removed Socket.IO and CORS (the page polls every 20 seconds instead, which also works on Vercel).

## Deploy to Vercel

```bash
npx vercel link --project civicx
echo "a-long-random-secret" | npx vercel env add JWT_SECRET production
npx vercel --prod
```

Vercel only allows writing to a temporary folder, so the demo database is rebuilt from the seed data when the server restarts, and reports or accounts made on the live site can disappear. Move to a hosted database such as Postgres or Turso before using it for real.

## Before using it for real

- Replace the demo accounts and seed data.
- Add a hosted database and permanent photo storage.
- Add a privacy notice and a way to report abuse.
