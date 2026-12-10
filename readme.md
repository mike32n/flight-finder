# ✈️ Flight Finder

A lightweight web application for finding cheap short round-trip flights, with multi-destination search, flexible dates, live results, caching, rate limiting, and user authentication. Choose your departure airport, destinations, departure weekday and number of nights you wanna stay — Flight Finder searches the upcoming weeks and streams the cheapest options.

## Features

- Multi-destination flight search
- One departure airport and up to three destinations per search
- Trip generation by weekday + number of nights
- Search from today or a selected future date
- Search settings and results preserved across page reloads
- Smart Flex with controlled nearby-date search
- Live, price-sorted results via Server-Sent Events (SSE)
- Top 5 cheapest results (by default) with Google Flights booking links
- User registration, email verification, login and password recovery
- Plan-based search permissions configurable through an admin dashboard
- Light/dark theme

## Under the Hood

A concurrency-limited Promise Pool runs searches, while results are streamed, deduplicated and sorted as they arrive.
Individual provider failures do not stop the remaining searches.

- Redis provides caching and rate limiting.
- Search limits and date flexibility are configurable.
- A provider abstraction separates flight access from the application:
  - SerpApi / Google Flights powers real searches
  - Mock provider for development and testing

## Smart Flex

When enabled, Smart Flex checks controlled nearby date variants and shows them when they are cheaper than the original dates.
If disabled, nearby dates are searched only as a fallback when no flights are found for the original dates.
Smart Flex and fallback searches are available according to the active plan’s permissions.

Current variants:

- Departure −1 day, return unchanged
- Departure unchanged, return +1 day

## Flight Provider

Flight access is separated from the main application through a provider abstraction.

**Currently supported for real searches:**

- SerpApi / Google Flights

**Also available:**

- Mock provider for development/testing
- Amadeus providers retained as legacy/deprecated implementations

Provider selection is controlled through `.env`:

```env
FLIGHT_PROVIDER=serpapi
```

## Tech Stack

**Backend:** Node.js, Express, SQLite, Redis  
**Frontend:** HTML, CSS, Vanilla JavaScript  
**Flight data:** SerpApi / Google Flights  
**Authentication:** bcrypt, crypto, validator  
**Email:** Nodemailer, Mailtrap  
**Testing:** Playwright + TypeScript, Jest, Supertest  
**CI:** GitHub Actions  
**Local infrastructure:** Docker Compose for Redis

## Test Automation

- Playwright + TypeScript E2E tests
- Page Object Model (POM) with reusable page objects and helpers
- Authentication, flight search, persistence, plan permissions, admin workflows and UI coverage
- Jest/Supertest unit and integration tests cover backend behavior
- Automated Jest and Playwright execution in GitHub Actions
- Playwright HTML reports available as CI artifacts

## Running Locally

Configure API, Redis and email settings in `.env`, then:

```bash
npm install
docker compose -f docker-compose.redis.yml up -d
npm start
```

Open:

```text
http://localhost:3000
```

## Admin Access

Grant admin access to an existing, verified user:

```bash
npm run admin:grant -- user@example.com
```

Admin access is independent of the user's plan and does not change it.

## SerpAPI Account Snapshot Collection

Run the manual account snapshot command from the repository root:

```bash
node scripts/collectSerpApiAccountSnapshot.js
```

Dotenv loading and relative `DB_PATH` resolution depend on the working directory. `DB_PATH` defaults to `./database.sqlite`; relative paths resolve from the current working directory. Verify the resolved path without opening the database:

```bash
node -p "require('./db').getDatabasePath()"
```

The target must be the intended, existing application database. Take a consistent backup before the first run. If SQLite WAL mode is active, use a SQLite-aware backup or stop all writers and capture a consistent database/WAL/SHM set; do not copy only the main database file while writers are active.

Set `SERPAPI_PRIVATE_KEY` for the Account API; it is separate from the flight-search `SERPAPI_KEY`. Set `SERPAPI_ACCOUNT_SCOPE` to a stable, non-secret account label. Only one manual invocation per account scope may run at a time; this is an operational rule, not an enforced lock.

Exit codes are `0` for a complete observation recorded, `1` for an initialization, collection/persistence, or cleanup failure (persistence may be uncertain), and `2` when an incomplete, malformed, or failed observation was recorded. After execution, verify the newest observations for the configured account scope in the intended database, for example with a read-only SQLite connection and a bound account-scope parameter:

```sql
SELECT observation_id, status, error_class, request_started_at_ms, completed_at_ms
FROM serpapi_account_snapshots
WHERE account_scope = ?
ORDER BY sequence DESC
LIMIT 10;
```

Investigate unresolved `in_progress` observations before rerunning. The command does not retry or recover observations automatically.

## Testing

Unit/integration tests:

```bash
npm test
```

Playwright E2E tests:

```bash
npx playwright install
npm run pw:test
```

## License

MIT License
