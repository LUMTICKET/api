# Lumticket API

Next.js App Router API for authentication, business verification profiles, team roles, team invitations, sessions, audit logs, and the full operational surface (catalog, bookings, parcels, fleet, dispatch, POS, finance, and platform administration).

- [Frontend quick start](#frontend-quick-start) — base URL, CORS, and the complete endpoint index
- [Wiring the frontend](#wiring-the-frontend) — typed client, sign-in/2FA, `nextStep` routing, screen-to-endpoint map
- [Authentication](#authentication) — signup, login, two-factor, Google, sessions
- [Business profile (KYB)](#business-profile-kyb), [Payments and events](#payments-and-events)
- [Operational API](#operational-api-catalog-bookings-fleet-pos-finance-admin), [Team](#team-roles), [Audit logs](#audit-logs)

## Requirements

- Node.js 20 or newer
- PostgreSQL database
- SMTP account for sending team invitations and two-factor login codes

## Setup

Install dependencies and create a `.env` file in the project root:

```bash
npm install
npm run dev
```

The production API base URL is `https://api.lumticket.com`.

For local development, the API still runs at `http://localhost:3000` by default. Set `APP_URL` to the public API or web URL used in invitation links when deploying.

```env
DATABASE_URL="postgresql://user:password@host:5432/database?sslmode=require"
JWT_SECRET="replace-with-a-long-random-secret"
APP_URL="https://business.lumticket.com"

# Gmail SMTP example. Use a Google App Password, not your normal password.
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=sender@example.com
SMTP_PASSWORD=your-google-app-password
SMTP_SECURE=false
FROM_EMAIL=Lum Team <sender@example.com>
```

For SMTP providers that require implicit TLS, use port `465` or set `SMTP_SECURE=true`. The database schema can be applied with:

```bash
npm run db:push
```

### Create the tables automatically on Vercel

The database tables are created on every deployment, after you add `DATABASE_URL`
to the Vercel project.

1. In Vercel, open the project, then **Settings > Environment Variables**.
2. Add `DATABASE_URL` with the full Postgres URL, for **Production** (and **Preview**
   if you deploy previews).
3. Redeploy. The build now runs `npm run db:push` before `next build`
   (see `vercel.json` and `scripts/db-push.mjs`).

`npm run db:push` runs `drizzle-kit push --force`, which makes the database match
`drizzle/schema.ts`. It only applies the difference, so it is safe to run again.
Then it checks that the main tables exist and fails the build if they do not, so a
wrong URL is visible in the build log instead of as a `500` at sign-in.

- Keep **Build Command** unset in Vercel, or set it to `npm run db:push && next build`.
  If you type another command there, the schema step is skipped.
- The step is skipped when `DATABASE_URL` is not set, so the deploy still works.
- Set `SKIP_DB_PUSH=1` in an environment if you do not want that environment to
  touch the database (for example Preview).
- `drizzle-kit` is a dev dependency. Keep the default install command so Vercel
  installs it.
- Check the result at `https://api.lumticket.com/api/health`.

## Frontend quick start

- **Base URL (production):** `https://api.lumticket.com`
- **Base URL (local API):** `http://localhost:3000`
- **Transport:** JSON request and response bodies. Send `Content-Type: application/json`
  with any request that has a body.
- **Auth:** every protected route expects `Authorization: Bearer <access token>`.
- **CORS:** `middleware.ts` allows `https://business.lumticket.com`,
  `https://lumticket.com`, `https://lumiticketui.vercel.app`,
  `https://luticketnewui.vercel.app`, `http://localhost:8081` (Expo),
  `http://localhost:19006`, and any `https://localhost*` origin. Add your web client's
  origin there before shipping it.
- **Sessions:** access tokens last 24 hours, refresh tokens 7 days and are rotated on
  every use.
- **Money:** every `amount` is an integer in minor units and defaults to `MWK` unless a
  `currency` is supplied.

### Complete endpoint index

`Public` = no token required, `Bearer` = access token required,
`Platform` = authenticated user holding a platform role (see
[Platform administration](#platform-administration)).

#### Authentication and identity

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/auth/signup` | Public | Create login credentials only; returns `nextStep: "register-business"` |
| `PATCH` | `/api/auth/signup` | Bearer | Change the account's stored business type |
| `POST` | `/api/auth/login` | Public | Identifier (Business ID / email / phone) + password; starts the 2FA challenge |
| `POST` | `/api/auth/2fa` | Public | Exchange `challengeToken` + 6-digit `code` for a session |
| `POST` | `/api/auth/2fa/resend` | Public | Email a fresh code, keeping the same challenge token |
| `POST` | `/api/auth/google` | Public | Google `idToken` sign-in (no API-side 2FA) |
| `POST` | `/api/auth/refresh` | Public | Rotate the refresh token, return a new access token |
| `POST` | `/api/auth/logout` | Bearer | Revoke the current session |
| `GET` | `/api/auth/me` | Bearer | Identity, business linkage, role and permissions |
| `GET` | `/api/business-types` | Public | Business types shown on the registration form |

#### Onboarding and business profile (KYB)

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/business/register` | Bearer | Minimal business registration (`businessType`, `businessName`) |
| `GET` | `/api/business/register` | Bearer | Registration status: `registered`, `missingFields`, `nextStep` |
| `POST` | `/api/kyb` | Bearer | Full KYB form in one shot |
| `GET` | `/api/kyb` | Bearer | The caller's own profile |
| `GET` | `/api/kyb/:id` | Bearer | Owned profile by id |
| `PUT` | `/api/kyb/:id` | Bearer | Partial profile update (omitted fields are kept) |
| `DELETE` | `/api/kyb/:id` | Bearer | Delete the owned profile |

#### Public catalog and customers

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/countries` | Public | Supported countries with currency and live flag |
| `GET` | `/api/catalog/routes` | Public | Bus route search (`origin`, `destination`, `q`) |
| `GET` | `/api/catalog/events` | Public | Published events with `fromPrice` and derived `status` |
| `GET` | `/api/bookings` | Bearer | The caller's bookings (all kinds) |
| `POST` | `/api/bookings` | Bearer | Record a booking (`kind`, `title`, `scheduledFor`) |
| `GET` | `/api/bookings/:reference` | Bearer | One owned booking by `LMT-…` reference |
| `GET` | `/api/parcels` | Bearer | Courier operator parcel queue |
| `POST` | `/api/parcels` | Bearer | Send a parcel (auto-priced from weight) |
| `GET` | `/api/parcels/:reference/tracking` | Public | Tracking timeline; names masked for non-owners |

#### Operator operations (own business profile)

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` `POST` | `/api/bus-bookings` | Bearer | List / create bus bookings (seat inventory enforced) |
| `PUT` `DELETE` | `/api/bus-bookings?id=` | Bearer | Update / remove a booking |
| `GET` `POST` | `/api/fleet` | Bearer | Vehicles list / create (`plate` required) |
| `PUT` `DELETE` | `/api/fleet?id=` | Bearer | Update / remove a vehicle |
| `GET` `POST` | `/api/schedules` | Bearer | Departures list / create (`routeId`, `departureAt`) |
| `PUT` `DELETE` | `/api/schedules?id=` | Bearer | Update (status, seats) / remove a departure |
| `GET` `POST` | `/api/drivers` | Bearer | Driver roster |
| `PUT` `DELETE` | `/api/drivers?id=` | Bearer | Update / remove a driver |
| `GET` `POST` | `/api/assignments` | Bearer | Driver assignments (`driverId` required) |
| `PUT` `DELETE` | `/api/assignments?id=` | Bearer | Update / remove an assignment |
| `GET` `POST` | `/api/couriers` | Bearer | Courier roster with derived `activeParcels` |
| `PUT` `DELETE` | `/api/couriers?id=` | Bearer | Update / remove a courier (parcels are detached) |
| `GET` `POST` | `/api/compliance` | Bearer | Compliance documents (`expiresAt` required) |
| `PUT` `DELETE` | `/api/compliance?id=` | Bearer | Update / remove a document |
| `POST` | `/api/validations` | Bearer | Resolve a scanned code and log `valid`/`invalid`/`duplicate` |
| `GET` | `/api/validations` | Bearer | Scan log, newest first |
| `GET` `POST` | `/api/pos/transactions` | Bearer | Agent POS sales |
| `POST` | `/api/pos/tills` | Bearer | Open a till (`409` if one is already open) |
| `GET` | `/api/pos/tills` | Bearer | Open till + today's cash/mobile totals + history |
| `PUT` | `/api/pos/tills?id=` | Bearer | Close the till and store its totals |

#### Payments, events, finance

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/payments/paychangu` | Bearer | Pay the publishing fee with PayChangu direct charge (`tnm`/`airtel` push payment to the phone) |
| `GET` | `/api/payments/paychangu?businessProfileId=[&paymentId=]` | Bearer | Payments for an owned profile / poll one (verifies with PayChangu while pending) |
| `GET` | `/api/payments/paychangu/config` | Platform staff | PayChangu setup check (key mode, direct mobile money availability, webhook URL) |
| `POST` | `/api/payments/paychangu/webhook` | Signature | PayChangu payment webhooks (`Signature` header, HMAC-SHA256) |
| `GET` | `/api/checkout/config` | Public | How to collect payment: `{ provider: "paychangu", hosted, methods }` |
| `POST` | `/api/checkout/email` | Public | Buying without an account, step 1: `{ email }` emails a 6-digit code -> `{ challengeToken, expiresIn, maskedEmail }` |
| `POST` | `/api/checkout/email/confirm` | Public | Step 2: `{ challengeToken, code }` -> `{ email, emailToken, expiresIn }` (proof of the address, valid 30 min) |
| `POST` | `/api/checkout/tickets` · `/api/checkout/bus` | `emailToken` or Bearer | Step 3: start the payment; the ticket is emailed to the confirmed address |
| `POST` | `/api/events` | Bearer | Publish an event + ticket types (needs a succeeded `paymentId`) |
| `GET` | `/api/events?businessProfileId=` | Bearer | Events for an owned profile |
| `GET` | `/api/events/:id` | Bearer | Event with its ticket types (owner or team `admin`) |
| `PUT` | `/api/events/:id` | Bearer | Partial event edit; include `tickets` to replace tiers |
| `GET` | `/api/finance/settlements?status=` | Bearer | Settlements for an owned profile |

#### Team and audit

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` `GET` | `/api/team/roles` | Bearer | Create / list roles (`GET` needs `?businessProfileId=`) |
| `POST` `GET` | `/api/team/invitations` | Bearer | Send / list invitations (`GET` needs `?businessProfileId=`) |
| `GET` | `/api/team/invitations/:token` | Public | Preview an invitation from the emailed link |
| `POST` | `/api/team/invitations/:token` | Public | Accept; with `password` it also creates the member's credentials |
| `GET` | `/api/audit?businessProfileId=` | Bearer | Business audit log |

#### Platform administration

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` `PUT` | `/api/admin/commission` | Platform | Commission rules per service; `PUT {service, rate}` |
| `GET` `POST` | `/api/admin/kyc` | Platform | KYC queue; `POST {id, status, riskTier?}` decides |
| `GET` `PATCH` | `/api/admin/operators` | Platform | Operators directory; `PATCH ?id=` sets `accountStatus` |
| `GET` `POST` `PATCH` | `/api/admin/reconciliation` | Platform | Payment flags; `PATCH ?id=` resolves one |
| `GET` | `/api/admin/platform-audit` | Platform | Platform audit trail (last 200) |
| `GET` `POST` `PATCH` | `/api/admin/support-cases` | Platform | Support console; `PATCH ?id=` moves `status` |
| `GET` `POST` `PUT` | `/api/admin/roles` | Platform | Platform RBAC; `PUT ?name=` replaces permissions |

## Wiring the frontend

### 1. A typed client with automatic token refresh

Copy this into the Expo/web client (`lib/api.ts`). It attaches the bearer token,
refreshes once on `401`, and clears the session when refresh fails.

```ts
export const API_URL = "https://api.lumticket.com";
// local API: "http://localhost:3000"

export type Tokens = { token: string; refreshToken: string };

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

let tokens: Tokens | null = null;
let onSessionLost: (() => void) | undefined;

export function setSession(next: Tokens | null) {
  tokens = next;
  // Persist in expo-secure-store / AsyncStorage, or memory only for web.
  if (!next) onSessionLost?.();
}
export function getSession() {
  return tokens;
}
export function setSessionLostHandler(handler: () => void) {
  onSessionLost = handler;
}

async function refreshTokens(): Promise<boolean> {
  if (!tokens?.refreshToken) return false;
  const res = await fetch(`${API_URL}/api/auth/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: tokens.refreshToken }),
  });
  if (!res.ok) {
    setSession(null);
    return false;
  }
  const data = await res.json();
  setSession({ token: data.token, refreshToken: data.refreshToken });
  return true;
}

export async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; auth?: boolean } = {},
): Promise<T> {
  const { method = "GET", body, auth = true } = options;
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(auth && tokens ? { Authorization: `Bearer ${tokens.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  // One transparent refresh-and-retry; never retry /api/auth/refresh itself.
  if (res.status === 401 && tokens?.refreshToken && path !== "/api/auth/refresh") {
    if (await refreshTokens()) return api<T>(path, options);
  }

  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(res.status, payload?.error ?? `Request failed (${res.status})`);
  }
  return payload as T;
}
```

### 2. Sign-in: password, then two-factor

`POST /api/auth/login` has two possible success shapes, so branch on `requires2FA`
rather than on HTTP status alone.

```ts
export type NextStep = "register-business" | "complete-profile" | "dashboard";

export interface AuthUser {
  id: number;
  name: string | null;
  email: string;
  phone: string | null;
  businessId: string;
  isInBusiness: boolean;
  businessProfileId: number | null;
  businessName: string | null;
  role: "owner" | "admin" | "operator" | "viewer" | null;
  permissions: string[];
  twoFactorEnabled: boolean;
  businessType: { id: number; name: string; slug: string } | null;
}

export type SignInResult =
  | { status: "authenticated"; token: string; refreshToken: string; user: AuthUser; nextStep: NextStep }
  | { status: "needs2FA"; challengeToken: string; maskedDestination: string; expiresIn: number };

export async function signIn(identifier: string, password: string): Promise<SignInResult> {
  const res = await fetch(`${API_URL}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // identifier accepts a Business ID, an email, or a phone number
    body: JSON.stringify({ identifier, password }),
  });
  const data = await res.json();
  if (!res.ok) throw new ApiError(res.status, data.error);

  if (data.requires2FA) {
    return {
      status: "needs2FA",
      challengeToken: data.challengeToken,
      maskedDestination: data.maskedDestination,
      expiresIn: data.expiresIn, // seconds; the code lives 10 minutes
    };
  }
  return {
    status: "authenticated",
    token: data.token,
    refreshToken: data.refreshToken,
    user: data.user,
    nextStep: data.nextStep,
  };
}

export async function verifyTwoFactor(challengeToken: string, code: string) {
  const res = await fetch(`${API_URL}/api/auth/2fa`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ challengeToken, code }),
  });
  const data = await res.json();
  if (!res.ok) throw new ApiError(res.status, data.error);
  setSession({ token: data.token, refreshToken: data.refreshToken });
  return { user: data.user as AuthUser, nextStep: data.nextStep as NextStep };
}

export async function resendTwoFactor(challengeToken: string) {
  return api("/api/auth/2fa/resend", {
    method: "POST",
    body: { challengeToken },
    auth: false,
  });
}
```

Signup and Google sign-in return the same `token` / `refreshToken` / `user` / `nextStep`
payload, so they can call `setSession(...)` and then the same routing function below.
Non-Google 2FA states to handle: `401` wrong code, `429` five failed attempts (restart
login), `410` expired challenge, `502` the code email could not be delivered.

### 3. Route the user with `nextStep`

Every session-producing endpoint (`signup`, `login`, `2fa`, `google`, invitation
accept) returns `nextStep`. Do not infer onboarding state from local flags.

| `nextStep` | Meaning | Client route |
| --- | --- | --- |
| `register-business` | Account exists, no business yet | Business type + name form |
| `complete-profile` | Business created, `missingFields` still empty-able | KYB details form |
| `dashboard` | Fully onboarded | Dashboard |

On app resume, call `GET /api/auth/me` and `GET /api/business/register`; the latter
returns `{ registered, missingFields, nextStep }` and is the cheapest way to decide where
to land without re-running login.

```ts
export async function resolveRoute() {
  const status = await api<{ registered: boolean; missingFields: string[]; nextStep: NextStep }>(
    "/api/business/register",
  );
  if (!status.registered) return "/onboarding/business";
  if (status.missingFields.length) return "/onboarding/profile";
  return "/dashboard";
}
```

### 4. Which endpoints power which screen

| Screen | Calls |
| --- | --- |
| Sign up | `POST /api/auth/signup`, then `GET /api/business-types` for the next form |
| Login | `POST /api/auth/login` → `POST /api/auth/2fa` (or `POST /api/auth/2fa/resend`) |
| App resume / gate | `GET /api/auth/me`, `GET /api/business/register` |
| Business registration | `POST /api/business/register` |
| Business details form | `GET /api/kyb`, `PUT /api/kyb/:id` |
| Browse events (public) | `GET /api/catalog/events?country=&q=` |
| Browse bus routes (public) | `GET /api/catalog/routes?origin=&destination=` |
| Event detail / checkout | `GET /api/events/:id`, `POST /api/payments/paychangu`, `POST /api/bookings` |
| My tickets / trips | `GET /api/bookings`, `GET /api/bookings/:reference` |
| Send a parcel | `POST /api/parcels`, then `GET /api/parcels/:reference/tracking` |
| Track a parcel (public) | `GET /api/parcels/:reference/tracking` |
| Operator dashboard | `GET /api/fleet`, `/api/schedules`, `/api/drivers`, `/api/assignments`, `/api/bus-bookings` |
| Counter / POS | `POST /api/pos/tills`, `GET /api/pos/tills`, `POST /api/pos/transactions`, `PUT /api/pos/tills?id=` |
| Scanner | `POST /api/validations` (replay offline scans with `synced: false` + `occurredAt`) |
| Compliance | `GET`/`POST`/`PUT`/`DELETE /api/compliance` |
| Finance | `GET /api/finance/settlements` |
| Team settings | `POST`/`GET /api/team/roles`, `POST`/`GET /api/team/invitations` |
| Invitation deep link | `GET /api/team/invitations/:token`, then `POST /api/team/invitations/:token` |
| Audit trail | `GET /api/audit?businessProfileId=` |
| Platform console | `/api/admin/*` (see [Platform administration](#platform-administration)) |

### 5. Invitation deep links

`GET /api/team/invitations/:token` is public, so the landing page can render the
invitation before anyone signs in. `POST` with `{ password, phone? }` creates the
member's credentials and returns a full session (the person lands signed in with their
role); `POST` with no password requires the invitee's own bearer token. Both paths set
`user.isInBusiness`, `user.businessProfileId`, `user.role`, and `user.permissions` the
same way, so the client just calls `setSession(...)` and routes on `nextStep`.

### 6. Error handling

Every failure is `{ "error": "human readable message" }` with the status codes listed in
[Common errors](#common-errors). The client rules that matter:

- `401` on any protected call → refresh once (handled in `api()`); if that fails, clear
  the session and return to the login screen.
- `404` on an operator or team endpoint → the account has no business profile yet (or is
  not the owner). Re-run `GET /api/business/register` and route to onboarding.
- `409` → conflict the user can act on: duplicate signup, business already registered,
  till already open, schedule sold out, team member already exists.
- `410` / `429` / `502` on the 2FA endpoints → expired code, too many wrong codes, and
  undelivered email respectively. Restart from `POST /api/auth/login`.

## Authentication

### Business types

`GET /api/business-types` is a public endpoint that lists only **active** business types available for selection during **business registration** (the step after login credentials are created). Paused types are hidden and cannot be selected. Accounts already linked to a paused type cannot sign in: login, 2FA verify, Google sign-in, `/api/auth/me` and refresh return `403` with `code: "BUSINESS_TYPE_INACTIVE"` and a message naming the inactive type. The `business_types` table is seeded by default with Event Organizer, Bus Operator, Airline / Flight Operator, and Tourism / Tour Operator.

```bash
curl https://api.lumticket.com/api/business-types
```

Response shape:

```json
{
  "businessTypes": [
    { "id": 1, "name": "Event Organizer", "slug": "event-organizer", "description": "Concerts, festivals, sports, and other live events", "isActive": true }
  ]
}
```

`businessType` values are accepted as an id (`1`), a slug (`"event-organizer"`), or a name (`"Event Organizer"`). Inactive types are rejected with `400`. Admins manage paused and active types through `/api/admin/categories`.

### Sign up (login credentials only)

`POST /api/auth/signup` creates the **login credentials only**: full name, a validated email address, an optional phone number, and a password. The business is *not* created here — business type selection happens in the next step (see [Register the business](#register-the-business-minimal-first-form)), so a long form never blocks account creation.

- `email` is required and must be a valid address (`400 "Enter a valid email address"` otherwise).
- `phone` is optional but must be a valid number when supplied; it becomes a login identifier alongside email and Business ID.
- `password` must be at least 8 characters.
- Every new account is issued a unique **Business ID** (`businessId`, e.g. `LMT-8F3K2QZ4`), another way to log in.

```bash
curl -X POST https://api.lumticket.com/api/auth/signup \
  -H 'Content-Type: application/json' \
  -d '{"email":"owner@example.com","password":"Password123!","name":"Business Owner","country":"MW","phone":"+260991234567"}'
```

Supported signup country codes are `MW` (Malawi), `ZM` (Zambia), `ZW` (Zimbabwe), `MZ` (Mozambique), `TZ` (Tanzania), `ZA` (South Africa), `BW` (Botswana), and `NA` (Namibia). The `country` field is optional and is persisted on the user record when supplied.

The response includes `token`, `refreshToken`, `sessionId`, `expiresAt`, `refreshExpiresAt`, a `user` object (with `businessId`, `isInBusiness: false`, `role: null`) and `nextStep: "register-business"`, which tells the client to open the business registration form.

`businessType` is still accepted for legacy clients but is optional: it only stores a preference on the user record and never creates the business.

To change the stored business type later, call `PATCH /api/auth/signup` with a bearer token:

```bash
curl -X PATCH https://api.lumticket.com/api/auth/signup \
  -H 'Authorization: Bearer <token>' \
  -H 'Content-Type: application/json' \
  -d '{"businessType":"bus-operator"}'
```

### Register the business (minimal first form)

Business registration is a **separate step that runs after the login credentials exist**. The first form is deliberately minimal so users are not discouraged during onboarding; everything else is completed later from the dashboard.

`POST /api/business/register` requires only `businessType` and `businessName`:

```bash
curl -X POST https://api.lumticket.com/api/business/register \
  -H 'Authorization: Bearer <token>' \
  -H 'Content-Type: application/json' \
  -d '{"businessType":"event-organizer","businessName":"Lum Events"}'
```

Optional on this form: `type` (`individual` or `company`), `country`, `phone`, and `email` — the contact fields default to the owner's own account details when omitted.

On `201` the business profile is created with the KYB detail fields still empty, a pending `kyc_reviews` row is queued, and the account is linked to the business (`user.isInBusiness = true`, `user.businessProfileId = <profile id>`, `user.businessTypeId` set). The response contains the profile, `missingFields`, `nextStep: "complete-profile"`, and the updated `user`.

`GET /api/business/register` reports registration status so the dashboard can route the account:

- `{ "registered": false, "nextStep": "register-business" }`
- `{ "registered": true, "missingFields": ["address", ...], "nextStep": "complete-profile" }`
- `{ "registered": true, "missingFields": [], "nextStep": "dashboard" }`

The remaining business profile details are completed from the dashboard with the existing `PUT /api/kyb/:id`, which accepts any subset of `phone`, `address`, `city`, `country`, `website`, `description`, `executives`, `documents`, and keeps omitted fields unchanged. Registering twice returns `409` (with the existing `businessProfileId`).

### Log in

`POST /api/auth/login` accepts **a single identifier that can be a Business ID, an email address, or a phone number**, plus the password. `identifier` is the preferred key; the aliases `email`, `phone`, and `businessId` also work and resolve identically.

```bash
curl -X POST https://api.lumticket.com/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"identifier":"owner@example.com","password":"Password123!"}'

# or: {"identifier":"LMT-8F3K2QZ4","password":"Password123!"}
# or: {"identifier":"+260991234567","password":"Password123!"}
```

Two-factor authentication is enabled by default (`users.two_factor_enabled`), so a correct password alone does **not** create a session. Instead the response starts the second factor:

```json
{
  "requires2FA": true,
  "userId": 12,
  "challengeToken": "9f2c…",
  "channel": "email",
  "delivery": "sent",
  "expiresIn": 600,
  "maskedDestination": "o***@example.com"
}
```

Accounts with `twoFactorEnabled: false` skip the challenge and receive `token`, `refreshToken`, `sessionId`, `user`, and `nextStep` immediately. Unknown identifiers and wrong passwords both return `401 Invalid credentials`.

### Two-factor verification

`POST /api/auth/2fa` exchanges the 6-digit code emailed to the account address for the session:

```bash
curl -X POST https://api.lumticket.com/api/auth/2fa \
  -H 'Content-Type: application/json' \
  -d '{"challengeToken":"<token-from-login>","code":"123456"}'
```

On success it returns the same payload as a direct login (`token`, `refreshToken`, `sessionId`, `expiresAt`, `refreshExpiresAt`, `user`, `nextStep`). An incorrect code returns `401`; after 5 failed attempts the challenge is invalidated and returns `429`; an expired challenge returns `410`. Codes live for 10 minutes.

`POST /api/auth/2fa/resend` with `{ "challengeToken": "…" }` emails a fresh code and keeps the same token so the client does not need to restart the login.

Google sign-in does not use this flow — Google enforces its own second factor.

### Continue with Google

`POST /api/auth/google` accepts the Google `idToken` plus `email`, `name`, and `avatar`. The email is validated before the account is created. `businessType` is optional: the business is registered in its own step afterwards, exactly like a password account.

```bash
curl -X POST https://api.lumticket.com/api/auth/google \
  -H 'Content-Type: application/json' \
  -d '{"idToken":"<google-id-token>","email":"owner@example.com","name":"Business Owner"}'
```

New Google accounts return `nextStep: "register-business"` (or `"dashboard"` for returning users who already belong to a business) and `isNewAccount: true` on creation.

For protected endpoints, send the access token as a bearer token:

```http
Authorization: Bearer <token>
```

### Current user

`GET /api/auth/me` returns the authenticated account together with its identity — login identifiers, business linkage, and the role it signs in with:

```json
{
  "id": 12,
  "email": "owner@example.com",
  "phone": "+260991234567",
  "businessId": "LMT-8F3K2QZ4",
  "isInBusiness": true,
  "businessProfileId": 1,
  "businessName": "Lum Events",
  "role": "owner",
  "permissions": ["*"],
  "twoFactorEnabled": true,
  "businessType": { "id": 1, "name": "Event Organizer", "slug": "event-organizer" }
}
```

```bash
curl https://api.lumticket.com/api/auth/me \
  -H 'Authorization: Bearer <token>'
```

### Login identity fields

Every auth response's `user` object shares the same identity shape, backed by the `users` table columns added in `drizzle/migrations/0007_auth_identity_business_flow.sql`:

| Field | Meaning |
| --- | --- |
| `businessId` | Unique per-account Business ID (e.g. `LMT-8F3K2QZ4`); a login identifier |
| `phone` | Optional second login identifier |
| `isInBusiness` | `true` once the account owns or has joined a business |
| `businessProfileId` | Which business the account operates inside |
| `role` | `owner`, or the invited team role (`admin` / `operator` / `viewer`) — `null` before a business exists |
| `permissions` | `"*"` for owners, otherwise the custom `team_roles.permissions` of the member's role |
| `twoFactorEnabled` | Whether password logins require the emailed second factor |

### Refresh a session

`POST /api/auth/refresh` rotates the refresh token and returns a new access token. Replace the stored refresh token with the returned one.

```bash
curl -X POST https://api.lumticket.com/api/auth/refresh \
  -H 'Content-Type: application/json' \
  -d '{"refreshToken":"<refresh-token>"}'
```

Sessions expire after 24 hours. Refresh tokens are rotated on every use and are valid for 7 days; always replace the stored refresh token with the returned one. A revoked or expired session returns `401 Unauthorized`. `POST /api/auth/refresh` needs no bearer token — the refresh token in the body is the credential.

### Log out

`POST /api/auth/logout` revokes the current database session.

```bash
curl -X POST https://api.lumticket.com/api/auth/logout \
  -H 'Authorization: Bearer <token>'
```

## Business profile (KYB)

All KYB endpoints require authentication and are restricted to the current user's own business profile.

### Create a profile

`POST /api/kyb` is the full KYB form and requires `businessName`, `email`, `phone`, `address`, `city`, and `country` (`email` is validated). It is an alternative to the minimal `POST /api/business/register` flow: use it when the client collects everything in one shot. Either way the account is linked to the created business (`isInBusiness: true`, `businessProfileId`).

```bash
curl -X POST https://api.lumticket.com/api/kyb \
  -H 'Authorization: Bearer <token>' \
  -H 'Content-Type: application/json' \
  -d '{
    "businessName":"Example Business",
    "email":"business@example.com",
    "phone":"+260971234567",
    "address":"123 Main Street",
    "city":"Lusaka",
    "country":"ZM",
    "type":"company",
    "website":"https://example.com",
    "description":"Business description"
  }'
```

The response contains the profile `id`. Save it as `businessProfileId` for team and audit requests.

### Read the current profile

`GET /api/kyb` returns the authenticated user's profile.

```bash
curl https://api.lumticket.com/api/kyb \
  -H 'Authorization: Bearer <token>'
```

### Read, update, or delete a profile

Use `GET`, `PUT`, or `DELETE /api/kyb/:id`. `PUT` accepts any profile fields and keeps omitted fields unchanged.

```bash
curl -X PUT https://api.lumticket.com/api/kyb/<business-profile-id> \
  -H 'Authorization: Bearer <token>' \
  -H 'Content-Type: application/json' \
  -d '{"description":"Updated business description"}'
```

## Customer ticket purchases (lumticket.com)

Buyers do not own a business profile and need no account: they confirm an email address (see
"Buying without an account" below), or a signed-in customer can send their Bearer token instead.
The price and the business that gets paid are always decided by the server from the ticket type.

1. `GET /api/catalog/events` now includes `tickets: [{ id, name, price, currency, remaining, perks }]`
   and `maxPerUser` for every event.
2. `POST /api/checkout/tickets` (`emailToken` in the body, or Bearer) with `{ ticketTypeId, quantity, emailToken, method: "tnm"|"airtel"|"card", phone? }`
   creates a pending PayChangu payment and returns `{ paymentId, status, amount }`. With `tnm`/`airtel` and a `phone`, PayChangu sends a push payment (PIN prompt) to that phone. No hosted page is used.
   `409` = sold out / not enough left, `404` = not on sale.
3. `GET /api/checkout/tickets/:paymentId` (`?token=<accessToken>` from step 2, or Bearer; the buyer only) returns `{ status: "pending" | "failed" }`
   or, once the server has verified the payment with PayChangu (webhook, or this poll), `{ status: "succeeded", booking }`.
   `booking.reference` (`LMT-EVT-…`) is the QR payload. `{ status: "succeeded", problem: "sold-out" }`
   means the last tickets went first; the payment is flagged in `/api/admin/reconciliation` for refund.
4. The booking is created exactly once per payment (`bookings.payment_id` is unique), by the webhook
   or by the buyer's poll, whichever arrives first. Stock is decremented at that moment.
5. `POST /api/validations` with `kind: "ticket"` accepts these booking references; a booking for N
   tickets scans valid N times, then `duplicate`.
6. `POST /api/bookings` now rejects `kind: "event"` (403) so event tickets cannot be created without paying.

After the secure page, PayChangu sends the payer back to `BUYER_SITE_URL` + `BUYER_RETURN_PATH`
(default `https://lumticket.com/tickets`).

## Publishing fee

`GET /api/payments/publishing-fee` (public) returns `{ amount, currency: "MWK" }`; set the amount with the
`PUBLISHING_FEE_MWK` env var (default 10000). `POST /api/events` now rejects (`402`) a payment below that
amount, a customer ticket payment or reversed payment (`400`), and a payment already used by another
listing (`409`).

## Payments and events

Event publishing requires a successful payment belonging to the same authenticated user and business profile. Customers use `https://lumticket.com`, businesses use `https://business.lumticket.com`, and both call the API at `https://api.lumticket.com`. **All payments go through [PayChangu](https://developer.paychangu.com)** (TNM Mpamba, Airtel Money and bank cards); there is no other provider. A payment only becomes `succeeded` after the API has verified it with PayChangu itself, so a forged webhook or a tampered redirect can never mark anything as paid.

### How a payment flows

- **Mobile money, own screen** (`tnm` / `airtel` + `phone`, when PayChangu's direct charge is available): the API sends a PIN prompt to the payer's phone (`POST /mobile-money/payments/initialize`) and later confirms it with `GET /mobile-money/payments/{charge_id}/verify`.
- **Direct charge only:** every payment uses `POST /mobile-money/payments/initialize` and is confirmed with `GET /mobile-money/payments/{charge_id}/verify`. There is no hosted checkout page, so no `checkoutUrl` is returned. A failure is returned as a plain error message.
- The webhook and the apps' status polls both run the same verification, so whichever arrives first settles the payment; a missed webhook never leaves a payer stuck.
- Amounts are whole MWK. A payment for less than the price, or in another currency, is never accepted.

### Environment variables

```
PAYCHANGU_SECRET_KEY=                        # sec-test-... while testing, your live key in production
PAYCHANGU_WEBHOOK_SECRET=                    # webhook signing secret (falls back to the secret key)
BUYER_SITE_URL=https://lumticket.com         # payers return here after the secure page (tickets)
BUYER_RETURN_PATH=/tickets                   # appended to BUYER_SITE_URL
BUSINESS_SITE_URL=https://business.lumticket.com   # publishing-fee payers return here
BUSINESS_RETURN_PATH=                        # optional, e.g. /dashboard
# Optional: PAYCHANGU_CALLBACK_URL, PAYCHANGU_BASE_URL, PAYCHANGU_OPERATOR_TNM, PAYCHANGU_OPERATOR_AIRTEL
```

### Checking the setup

Copy `.env.example` to `.env.local` (or set the same variables in Vercel) and fill it in. Then, signed in as platform staff, call:

```bash
curl https://api.lumticket.com/api/payments/paychangu/config -H 'Authorization: Bearer <staff-token>'
```

It reports which variables are missing (never their values), whether the key is a `test` or `live` key, the first 8 characters of the key (`keyPrefix`) so a public key (`pub-...`) or a quoted value is easy to spot, whether the TNM and Airtel operators were found (`mobileMoneyDirect: true` means direct push payments work), and the exact webhook URL to register.

### "PayChangu rejected the secret key" on Vercel

A `401` or `403` from PayChangu means the key the API sent is not a valid secret key. Check these in order:

1. **Redeploy.** Vercel reads environment variables only at deploy time. After you add or change `PAYCHANGU_SECRET_KEY`, open Deployments and redeploy the API. Restarting is not enough.
2. **Right project and environment.** The variable must be on the API project, for the environment you open (Production for the live site). A Preview-only variable leaves Production empty.
3. **Secret key, not public key.** The value starts with `sec-live-` (or `sec-test-`). A `pub-` key is rejected. PayChangu's dashboard shows the key in capitals; capitals or small letters both work now. Paste the key exactly as it is shown, with no quotes and no spaces.
4. **No quotes or spaces.** Paste only the key. The API strips quotes, `Bearer ` and line breaks, but a key that was copied partly still fails.
5. **Live mode activated.** PayChangu rejects live keys until the account passes compliance. Use the `sec-test-` key until then.
6. **Key not rotated.** If someone regenerated the key in the PayChangu dashboard, copy the new one.

`GET /api/payments/paychangu/config` (platform staff) shows `mode`, `keyPrefix`, `keyIsSecret` and `keyWasCleaned`, and tries the key against PayChangu.

### Webhook

In the PayChangu dashboard (Settings → API & Webhooks) register:

```
https://api.lumticket.com/api/payments/paychangu/webhook
```

and copy the webhook secret into `PAYCHANGU_WEBHOOK_SECRET`. The handler verifies the `Signature` header (HMAC-SHA256 over the raw body), uses the payload only to find our payment, then re-checks the real status with PayChangu. These settings are used by the API, not by the frontend. Set the variables in the deployed API's environment, then redeploy/restart the API.

### Testing

With a `sec-test-` key you must pay with PayChangu's test mobile money numbers, not a real one:

| Network | Number | Result |
| --- | --- | --- |
| TNM Mpamba | 0899817565 | Success |
| TNM Mpamba | 0899817566 | Failed |
| Airtel Money | 0990000000 | Success |
| Airtel Money | 0990000001 | Failed |

No PIN is needed for the success number in test mode. A real number with a test key does not complete.

Use a `sec-test-` key. PayChangu's test mode lets you complete the hosted page and direct mobile money charges with its test details (see PayChangu's docs) without moving real money; switch to the live secret key and live webhook secret for production.

### Frontend integration with `api.lumticket.com`

The web or Expo client calls Lumticket's API over HTTPS. Configure the **frontend** with the public API origin:

```env
NEXT_PUBLIC_API_URL=https://api.lumticket.com
```

For a frontend that does not use Next.js environment variables, set the same value in its runtime configuration. The API's Vercel project separately needs the `PAYCHANGU_*` variables above. Never put PayChangu secret keys or webhook secrets in frontend environment variables or browser code. Adding a variable in Vercel only affects new deployments, so redeploy after changing API settings.

Protected API calls use the signed-in user's access token:

```ts
const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "https://api.lumticket.com";

async function apiRequest<T>(path: string, token: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.error ?? `API request failed (${response.status})`);
  }
  return response.json() as Promise<T>;
}
```

#### Pay the business listing/publishing fee

1. Load the current fee from the public `GET /api/payments/publishing-fee`; it returns `{ "amount": 10000, "currency": "MWK" }` by default. The API owner can change the default with `PUBLISHING_FEE_MWK`. Use this returned amount rather than hardcoding a different price.
2. With the signed-in business owner's bearer token and their `businessProfileId`, call `POST /api/payments/paychangu`. The amount is always the server-side publishing fee. Send `method` (`tnm` or `airtel`) and the payer's `phone`: PayChangu then sends a push payment (PIN prompt) to that phone. Card is not accepted.

```ts
const fee = await fetch(`${API_URL}/api/payments/publishing-fee`).then(async (response) => {
  if (!response.ok) throw new Error("Could not load the publishing fee");
  return response.json() as Promise<{ amount: number; currency: string }>;
});

const payment = await apiRequest<{
  id: number;
  status: "pending";
  flow: "mobile-money";
}>("/api/payments/paychangu", token, {
  businessProfileId,
  currency: fee.currency,
  method: "tnm", // "airtel" is also supported
  phone: "0991234567", // required: the push payment goes to this number
});
```

`POST /api/payments/paychangu` returns HTTP `201` when PayChangu accepts the initiation. The payment stays `pending` while the payer approves the prompt on the phone. For publishing, use the returned payment `id` as the `paymentId` when creating the event.

For `tnm` and `airtel`, `phone` is accepted in any common Malawian format — `0991234567`, `991234567`, `265991234567`, `+265991234567` or `00991234567` — and is normalised to `0991234567` before it is sent to PayChangu. A value that cannot be a TNM/Airtel number is rejected with `400` before any payment is initiated.

3. Poll the authenticated `GET /api/payments/paychangu?businessProfileId=<id>&paymentId=<payment-id>` endpoint while the payment is pending. Each poll verifies the payment with PayChangu, so the status changes even if a webhook is missed. Continue only when status is `succeeded`; stop and show an appropriate error for `failed`. A browser redirect or the initial `201` is not proof of payment.
4. Call `POST /api/events` with the `paymentId` and event details. The event API verifies that the payment succeeded, belongs to the current user and business profile, and meets the publishing-fee requirement.

#### Buying without an account (confirm your email first)

Nobody has to sign up to buy a ticket, but nobody can pay until they have proved the email address is theirs, so a ticket can never be sent to (or bought for) the wrong person.

1. `POST /api/checkout/email` with `{ "email": "you@example.com" }` emails a 6-digit code (valid 10 minutes) and returns `{ challengeToken, expiresIn, maskedEmail }`. Asking again for the same address sends a new code and cancels the old one. Outside production the response also has `devCode`, so you can test without a mailbox.
2. `POST /api/checkout/email/confirm` with `{ "challengeToken": "…", "code": "123456" }` returns `{ email, emailToken, expiresIn }`. A code allows 5 wrong tries and works once. `emailToken` lasts 30 minutes and can be reused for retries.
3. `POST /api/checkout/tickets` or `POST /api/checkout/bus` with `emailToken` in the body. The email is taken from the token, never from the request body. Without a valid `emailToken` (or Bearer token) the API answers `401` with `{ code: "email-not-confirmed" }`: send the buyer back to step 1. The response includes an `accessToken`; poll `GET /api/checkout/tickets/:paymentId?token=<accessToken>`.

#### Buy event tickets

Customer ticket checkout uses `POST /api/checkout/tickets` rather than the business publishing endpoint. The API calculates the amount from the selected ticket type; do not send or trust a client-calculated amount. Send `{ "ticketTypeId": 123, "quantity": 2, "emailToken": "…", "method": "tnm", "phone": "0991234567" }` with the buyer's `emailToken` (or bearer token). `method` must be `tnm` or `airtel`, and `phone` is required: PayChangu sends the push payment (PIN prompt) to it. A `201` response starts a pending payment. Poll `GET /api/checkout/tickets/<paymentId>` (with `?token=<accessToken>`, or the bearer token). The booking is created only after the payment is verified with PayChangu; the status endpoint returns the booking when issuance succeeds.

#### Errors and deployment checks

- `401` means the access token is missing or invalid; sign in or refresh the session.
- `400` means a required field, payment method, currency, or mobile number is invalid. PayChangu rejecting the request is also reported as `400`, with PayChangu's own reason in `error`:

```json
{ "error": "The mobile field is invalid.", "paymentId": 1, "providerStatus": 422 }
```

  `providerStatus` is the HTTP status PayChangu returned.
- `404` for publishing payments can mean the profile doesn't belong to the signed-in user.
- `502` means PayChangu could not be reached or failed on its side (wrong `PAYCHANGU_SECRET_KEY`, or a test key against live, etc.). Check the API project's function logs for `PayChangu rejected` or `initiation error`.

Do not automatically retry a `502` without checking the failed attempt: every new POST creates a new payment record and a fresh provider reference. The webhook endpoint is `https://api.lumticket.com/api/payments/paychangu/webhook`; it is server-to-server and must not be called by the frontend.

### Create an event and ticket types

`POST /api/events` requires the business profile owner and a successful `paymentId`. Supported categories are `event`, `bus`, `flight`, and `tourism`. The API accepts `tickets`; the Expo form uses `tiers`, which must be mapped before sending.

```bash
curl -X POST https://api.lumticket.com/api/events \
  -H 'Authorization: Bearer <owner-token>' \
  -H 'Content-Type: application/json' \
  -d '{
    "businessProfileId": 1,
    "paymentId": 1,
    "title":"Lilongwe Food Fest",
    "subtitle":"Food, music, and local makers",
    "category":"event",
    "organizer":"Lum Events",
    "description":"An open-air food festival.",
    "location":"Lilongwe Civic Centre",
    "startsAt":"2026-09-20T14:00:00.000Z",
    "maxPerUser":5,
    "tags":["food","music"],
    "tickets":[
      {"name":"General Admission","price":25000,"currency":"MWK","capacity":500,"perks":["Entry"]},
      {"name":"VIP","price":75000,"currency":"MWK","capacity":50,"perks":["Priority entry","Reserved seating"]}
    ]
  }'
```

The API creates the event and all ticket types in one transaction. Each ticket type starts with `remaining` equal to `capacity`. The event creator, business profile, and payment are linked in the database, and event creation is added to the audit log.

### Read and edit an event

`GET /api/events/:id` returns an event and its ticket types. `PUT /api/events/:id` allows the business owner or an accepted team member with the `admin` role to edit the event. Send only the fields that should change. Include `tickets` or `tiers` when replacing all ticket types; omitted ticket arrays leave existing ticket types unchanged.

```bash
curl -X PUT https://api.lumticket.com/api/events/1 \
  -H 'Authorization: Bearer <owner-or-admin-token>' \
  -H 'Content-Type: application/json' \
  -d '{
    "category":"bus",
    "title":"Blantyre to Mzuzu Express",
    "location":"Blantyre Bus Terminal",
    "startsAt":"2026-09-25T06:00:00.000Z",
    "tickets":[
      {"name":"Standard Seat","price":15000,"currency":"MWK","capacity":40,"perks":["Luggage"]}
    ]
  }'
```

Ticket types are normalized under the event and can represent tickets for all four categories. For bus and flight products, use ticket names such as `Standard Seat` or `Economy`; for tourism, use names such as `Day Pass`; for events, use names such as `General Admission` or `VIP`.

The update is transactional: event changes and ticket replacement either both succeed or neither is committed. Every update is written to the audit log with the acting user's ID. A team member must be accepted into the business and have `role: "admin"`; an invitation alone does not grant edit access.

### List events and payments

```bash
curl 'https://api.lumticket.com/api/events?businessProfileId=1' \
  -H 'Authorization: Bearer <owner-token>'

curl 'https://api.lumticket.com/api/payments/paychangu?businessProfileId=1' \
  -H 'Authorization: Bearer <owner-token>'
```

### Event publishing client checklist

After the payment status becomes `succeeded`, send `POST /api/events` with the returned payment `id` as `paymentId`. Map each form tier to a ticket with `name`, numeric `price`, `currency`, `perks` array, and numeric `capacity`. Show the event-published confirmation only after the API returns `201`.

## Operational API (catalog, bookings, fleet, POS, finance, admin)

The operational tables (see `drizzle/migrations/0006_operational_tables.sql`) are bootstrapped
idempotently at request time, so no manual migration step is required on a fresh database.
Monetary amounts are integer minor units and default to `MWK` unless a `currency` is supplied.
All authenticated endpoints use the same bearer token as the rest of the API.

### Public catalog & discovery

- `GET /api/countries` — seeded country list (code, name, currency, flag, `live` flag).
- `GET /api/catalog/routes?origin=&destination=&q=` — published bus routes with the operator
  business name, `fromPrice`, duration, rating, and departures per day.
- `GET /api/catalog/events?country=&q=` — published, on-sale events across all operators with
  derived `status` (`on-sale` / `selling-fast` / `sold-out`) and `fromPrice`.

### Customer bookings & parcels

- `GET /api/bookings` — the authenticated customer's bookings (kind `bus` | `event` | `parcel`).
- `POST /api/bookings` — create a booking ({kind, title, scheduledFor, amount, ...}); the
  `LMT-` reference is generated automatically.
- `GET /api/bookings/:reference` — one owned booking by reference.
- `POST /api/parcels` — send a parcel ({senderName, recipientName, origin, destination,
  weightKg?, courierId?}); cost defaults to base fee + per-kg and the first tracking event is
  written.
- `GET /api/parcels/:reference/tracking` — public tracking timeline (recipient names masked for
  non-owners).

```bash
# Create a customer booking (kind: bus | event | parcel)
curl -X POST https://api.lumticket.com/api/bookings \
  -H 'Authorization: Bearer <customer-token>' \
  -H 'Content-Type: application/json' \
  -d '{"kind":"bus","title":"Lilongwe to Blantyre","scheduledFor":"2026-09-25T06:00:00.000Z","amount":15000}'

# Read it back by the generated LMT- reference (owner only)
curl https://api.lumticket.com/api/bookings/LMT-BUS-8F3K2M \
  -H 'Authorization: Bearer <customer-token>'

# Send a parcel, then track it (tracking needs no token)
curl -X POST https://api.lumticket.com/api/parcels \
  -H 'Authorization: Bearer <operator-token>' \
  -H 'Content-Type: application/json' \
  -d '{"senderName":"Alice","recipientName":"Bob","origin":"Lilongwe","destination":"Blantyre","weightKg":5}'

curl https://api.lumticket.com/api/parcels/LMT-PCL-7KD2QP/tracking
```

`GET /api/parcels/:reference/tracking` returns `reference`, `status`, `origin`,
`destination`, `weightKg`, and a chronological `timeline` of scans. Sender/recipient names
come back masked (`A***`) and `amount` is omitted for everyone except the owning profile,
so the tracking screen works for anonymous customers without leaking PII.

### Operator operations (owned business profile)

All operator endpoints resolve the caller's business profile automatically; a missing profile
returns `404`.

The CRUD resources below share one shape: `GET` to list, `POST` to create,
`PUT ?id=<rowId>` to update (omitted fields are kept), `DELETE ?id=<rowId>` to remove, and
a `404` when the row does not belong to the caller's business profile. `/api/validations`
and `/api/pos/tills` are the two exceptions: neither is deletable, and a till is opened with
`POST` and closed with `PUT ?id=`.

- `/api/bus-bookings` — `GET` list, `POST` create ({scheduleId?, customerName, seats[], amount,
  channel `online|pos`, status `confirmed|checked-in|cancelled`}), `PUT ?id=`, `DELETE ?id=`.
  Confirmed bookings bump the schedule's `seats_sold`; overbooking returns `409`.
- `/api/fleet` — vehicles CRUD (plate, type, capacity, status, roadworthy expiry).
- `/api/schedules` — departures CRUD joined with route/vehicle/driver; `PUT` moves status
  through `scheduled → boarding → departed → completed`.
- `/api/drivers` — driver roster CRUD; `/api/assignments` — driver assignments CRUD
  ({driverId required, vehicleId?, scheduleId?, passengerCount, parcelCount, status
  `upcoming|in-progress|completed`}).
- `/api/couriers` — courier roster CRUD; `GET` derives `activeParcels` per courier; deletion
  detaches their parcels instead of dropping history.
- `/api/compliance` — compliance documents CRUD ({subject, kind, expiresAt, documentUrl?});
  `GET` computes `daysLeft` per document.
- `/api/validations` — `POST` resolves a scanned code ({code, kind `ticket|parcel`, mode
  `auto|manual`, device?, synced?, occurredAt?}) against parcels/tickets and records
  `valid | invalid | duplicate`; `GET` returns the scan log. Offline scans can be replayed with
  `synced: false` and their original `occurredAt`.
- `/api/pos/transactions` — `GET` agent transactions, `POST` record a sale ({kind
  `bus-ticket|parcel|event-ticket`, amount, method `cash|mobile-money`, reference?}).
- `/api/pos/tills` — `POST` open a till ({openingFloat, limitAmount?}; `409` if one is already
  open), `GET` current open till + today's cash/mobile totals + history, `PUT ?id=` closes the
  till and stores the totals computed from its transactions.

### Finance

- `GET /api/finance/settlements?status=pending|paid` — settlements for the owned profile
  (period, gross/commission/net amounts, `paidAt` when settled).

### Platform administration

Admin endpoints require a platform role via `user_platform_roles`. On a fresh install (no roles
assigned yet) any authenticated user passes so the endpoints are usable out of the box; assign
roles and set `ADMIN_STRICT=1` to lock this down. Every admin mutation writes to the platform
audit log.

- `GET /api/admin/overview` — live platform KPIs, attention list and category totals.
- `GET /api/admin/customers` — customer directory; `PATCH ?id=` updates name/phone/email/country/status.
- `GET` `POST` `DELETE /api/admin/providers` — provider directory; `POST` creates the owner login
  and business profile, and `DELETE ?id=` removes a business with no bookings, payments or
  invoices (suspend it instead when it has financial history). `PATCH` is disabled with `403`:
  the admin dashboard is view only and must not change a provider's information or documents.
- `GET /api/admin/verification` — KYC review queue joined with business profiles and documents;
  `?id=<profileId>` returns one provider with the full business/owner details and documents;
  `POST {businessProfileId, decision, note?}` decides (`approve|request_changes|reject`).
  `request_changes` emails the provider through the SMTP settings and returns `emailSent`.
- `GET /api/admin/documents/:id` — streams a provider's uploaded verification document to the
  signed-in administrator (used by the View button on the verification screen).
- `GET /api/admin/bookings` — platform-wide bookings with `?kind=`/`?status=` filters.
- `GET /api/admin/categories` — service categories (business types); `POST`/`PATCH ?id=`
  create or update a category.
- `GET /api/admin/countries` — countries and currencies; `POST`/`PATCH ?code=` create or update.
- `GET /api/admin/gateways` — payment gateways; `POST`/`PATCH ?id=` create or update.
- `GET /api/admin/transactions` — payments/transactions with filters.
- `GET /api/admin/commissions` — commission invoices; `POST {action: "remind", id?}` emails reminders.
- `GET /api/admin/invoices` — invoice list.
- `GET /api/admin/channels` — retail counters/channels; `POST`/`PATCH ?id=` create or update
  (status `active|pending|suspended`).
- `GET /api/admin/ticket-selling` — booking officers (role assignments).
- `GET /api/admin/disputes` — disputes; `POST` opens one, `PATCH ?id=` resolves/asks/rejects.
- `GET /api/admin/reports` — analytics by country/category/period.
- `GET /api/admin/roles` — platform RBAC (roles, permissions, assignments).
- `GET /api/admin/settings` — platform settings; `PUT` updates them.
- `GET /api/admin/invitations` — platform invitations; `POST` creates one.
- `GET /api/admin/pos` — POS channels with open till and today's sales; `POST` runs
  `open-till`/`close-till`/`sale` actions.
- `GET /api/admin/commission` / `PUT /api/admin/commission` — commission rules per service
  (`bus`, `events`, `parcels`, `agent`, `gateway`); `PUT {service, rate}` inserts or updates the rule and audits it.
- `GET /api/admin/payouts` — payouts with provider, amounts, status and platform revenue totals;
  `POST` retries open/failed payouts.
- `GET /api/admin/kyc` — KYC review queue joined with business profiles. `POST /api/admin/kyc`
  decides ({id, status `approved|rejected|re-verification`, riskTier?}); approving also sets
  `business_profiles.is_verified`.
- `GET /api/admin/operators` — operators & agents directory (type, country, commission rate,
  account status). `PATCH /api/admin/operators?id=<profileId>` sets {accountStatus
  `active|suspended`}.
- `/api/admin/reconciliation` — `GET` flags, `POST {gatewayRef, amount?, currency?, issue?}`
  create, `PATCH ?id=` resolves {status `auto-refunded|booking-completed|needs-review`}.
- `GET /api/admin/platform-audit` — platform-level audit trail (actor, action, target).
- `/api/admin/support-cases` — `GET` list with `?status=`/`?kind=` filters, `POST
  {customerName, subject, reference?, kind?}`, `PATCH ?id=` moves {status
  `open|waiting|resolved`}.
- `/api/admin/roles` — `GET` roles with permission keys + the full permission list, `POST`
  create role ({name, scope `platform|operator|field`, permissions?}), `PUT ?name=<role>`
  replaces the role's permission set ({permissions: ["manage-commission", ...]}).

```bash
# KYC review queue, then approve
curl https://api.lumticket.com/api/admin/kyc \
  -H 'Authorization: Bearer <platform-token>'

curl -X POST https://api.lumticket.com/api/admin/kyc \
  -H 'Authorization: Bearer <platform-token>' \
  -H 'Content-Type: application/json' \
  -d '{"id":3,"status":"approved","riskTier":"low"}'

# Suspend an operator, set the events commission rate, resolve a payment flag
curl -X PATCH 'https://api.lumticket.com/api/admin/operators?id=7' \
  -H 'Authorization: Bearer <platform-token>' \
  -H 'Content-Type: application/json' \
  -d '{"accountStatus":"suspended"}'

curl -X PUT https://api.lumticket.com/api/admin/commission \
  -H 'Authorization: Bearer <platform-token>' \
  -H 'Content-Type: application/json' \
  -d '{"service":"events","rate":12.5}'

curl -X PATCH 'https://api.lumticket.com/api/admin/reconciliation?id=4' \
  -H 'Authorization: Bearer <platform-token>' \
  -H 'Content-Type: application/json' \
  -d '{"status":"auto-refunded"}'
```

### KYB integration

`POST /api/kyb` now also seeds a pending `kyc_reviews` row for the created profile, so new
businesses appear in the platform KYC queue immediately. `POST`/`PUT /api/events` accept the
catalog fields `venue`, `city`, and `countryCode` used by the public events listing.

## Team roles

Only the business profile owner can create or list roles.

Team members sign in through the **same** `POST /api/auth/login` endpoint as
the owner (with their Business ID, email, or phone, plus the two-factor code).
After sign-in their `user.role` and `user.permissions` come from the
`team_members` row created when the invitation was accepted, and
`user.isInBusiness` / `user.businessProfileId` identify which business they
operate inside.

### Create a role

`POST /api/team/roles`:

```bash
curl -X POST https://api.lumticket.com/api/team/roles \
  -H 'Authorization: Bearer <token>' \
  -H 'Content-Type: application/json' \
  -d '{
    "businessProfileId": 1,
    "name":"Project Admin",
    "description":"Can manage project staff",
    "permissions":["read","write","invite"]
  }'
```

The response contains the role `id`, which can be supplied as `roleId` when creating an invitation. Role creation creates an audit event.

### List roles

`GET /api/team/roles?businessProfileId=<id>` returns roles for the owned business profile.

```bash
curl 'https://api.lumticket.com/api/team/roles?businessProfileId=1' \
  -H 'Authorization: Bearer <token>'
```

## Team invitations

### Send an invitation

`POST /api/team/invitations` creates a pending invitation and sends an email through the configured SMTP account. The owner must provide `businessProfileId`, `email`, and `name`. `roleId` is optional; `role` can be used as a fallback role name. Invitations expire after seven days by default.

```bash
curl -X POST https://api.lumticket.com/api/team/invitations \
  -H 'Authorization: Bearer <owner-token>' \
  -H 'Content-Type: application/json' \
  -d '{
    "businessProfileId": 1,
    "email":"member@example.com",
    "name":"Team Member",
    "roleId": 1,
    "expiresInDays": 7
  }'
```

The invitation is stored in the database before email delivery and the action is written to the audit log. The `email` must be a valid address (`400` otherwise) because it becomes the invited person's login identifier. A successful `201` response means the invitation record was created; check the server log if the SMTP provider rejects delivery.

### List invitations

`GET /api/team/invitations?businessProfileId=<id>` lists invitations for the owned profile.

```bash
curl 'https://api.lumticket.com/api/team/invitations?businessProfileId=1' \
  -H 'Authorization: Bearer <owner-token>'
```

### Preview an invitation

`GET /api/team/invitations/:token` is public and validates that the invitation exists, is pending, and has not expired.

```bash
curl https://api.lumticket.com/api/team/invitations/<invitation-token>
```

### Accept an invitation (creates the member's login credentials)

`POST /api/team/invitations/:token` can now mint credentials in the `users`
table at approval time — the invited person does not need an account
beforehand:

```bash
curl -X POST https://api.lumticket.com/api/team/invitations/<invitation-token> \
  -H 'Content-Type: application/json' \
  -d '{"password":"Password123!","phone":"+260991234567"}'
```

No bearer token is required — the emailed token is the secret. On success
(`201`) the endpoint:

1. validates the invitation's email and creates the account in `users` with a
   hashed password, a fresh Business ID, and an optional phone identifier;
2. links the account to the business (`isInBusiness: true`,
   `businessProfileId` set);
3. records the `team_members` row carrying the invited `role` / `roleId` and
   marks the invitation accepted;
4. writes the audit event and returns a full session (`token`,
   `refreshToken`, …) with `user.role` and `user.permissions`, so the new
   member lands on the dashboard already signed in with their role.

If an account with that email already exists, the endpoint returns `409` and
the person can accept while signed in (legacy flow).

Legacy flow: the invited person signs up or logs in first, then calls
`POST /api/team/invitations/:token` with their access token and **no**
`password` in the body. This also links their account to the business
(`isInBusiness: true`, `businessProfileId`).

An expired invitation returns `410`. A user who already belongs to a team returns `409`.

## Audit logs

`GET /api/audit?businessProfileId=<id>` returns audit events for an owned business profile in creation order.

```bash
curl 'https://api.lumticket.com/api/audit?businessProfileId=1' \
  -H 'Authorization: Bearer <owner-token>'
```

Audit records include the actor, business profile, affected resource, action, details, and timestamp. Team role creation, invitation creation, and invitation acceptance are currently recorded.

## Common errors

| Status | Meaning |
| --- | --- |
| `400` | Required input is missing or invalid (including an invalid email) |
| `401` | Access token or credentials are missing, invalid, expired, or revoked |
| `404` | Resource does not exist or is not owned by the authenticated user |
| `409` | Duplicate account or the user already belongs to a team |
| `410` | Invitation or two-factor challenge has expired |
| `429` | Too many incorrect two-factor codes; start login again |
| `500` | Unexpected server or database error |
| `502` | The two-factor email could not be delivered (production) |

## Parcel logistics

The courier business type (`parcel-operator`) now has a complete parcel vertical: courier service
listings, publishing-fee gate, public discovery and quotes, customer shipment checkout, operator
delivery workflow, public tracking, and commission on settlement.

### Database migration

`drizzle/migrations/0017_parcel_services.sql` adds `parcel_services` and extends `parcels` and
`parcel_events`. Apply it to an existing database with:

```bash
psql "$DATABASE_URL" -f drizzle/migrations/0017_parcel_services.sql
```

`npm run db:push` also applies the same schema from `drizzle/schema.ts`; these operations are
also idempotently ensured at request time by `lib/ensure-schema.ts`.

### Operator endpoints (Bearer: owner, admin or authorised parcel team member)

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` `POST` | `/api/parcel-services` | List owned services (optional `?status=`) / create a private draft |
| `GET` `PUT` `DELETE` | `/api/parcel-services/:id` | Read with readiness + payment history / edit / archive safely |
| `POST` | `/api/parcel-services/:id/publishing-payment` | Start the platform publishing-fee push payment |
| `GET` | `/api/parcel-services/:id/publishing-payment?paymentId=` | Poll a listing publishing payment |
| `POST` | `/api/parcel-services/:id/publish` | Verify and atomically claim the payment; publish once |
| `POST` | `/api/parcel-services/:id/pause` / `resume` | Pause, or resume after re-checking eligibility and the original payment |
| `GET` | `/api/parcel-services/:id/image` | Service image (private for drafts, public for live listings) |
| `GET` `POST` | `/api/parcels` | Parcel queue / register a shipment against a published service |
| `GET` `PATCH` `DELETE` | `/api/parcels/:reference` | Read one shipment with its timeline / edit contact, address and rider details / delete an unpaid shipment that has not moved |
| `POST` | `/api/parcels/:reference/status` | Move a shipment through the delivery workflow |
| `POST` | `/api/parcels/:reference/assign` | Assign or change the rider |

### Public customer endpoints

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/api/catalog/parcel-services?origin=&destination=&category=&q=` | Published courier services only |
| `GET` | `/api/catalog/parcel-services/:id` | One published service |
| `POST` | `/api/catalog/parcel-services/:id/quote` | Server-calculated shipment price |
| `POST` | `/api/checkout/parcels` | Start shipment payment into the operator's verified merchant account |
| `GET` | `/api/checkout/parcels/:paymentId` | Poll payment; returns the shipment and tracking URL when verified |
| `GET` | `/api/parcels/:reference/tracking` | Public tracking timeline (masked PII) |

### Publishing gate and republish policy

The publishing fee always comes from `publishingFeeMwk()` and is charged to Lumticket's platform
merchant account with metadata `paymentType: "publishing-fee"`, `collection: "platform"`,
`service: "parcel"`, `listingId` and `businessProfileId`. Publishing requires verified KYB, an
active business, an active verified operator PayChangu merchant account, and a succeeded unused
payment for this exact listing. The payment claim and status change run in one transaction, so one
payment publishes one service and concurrent requests get `409`.

Publishing fees are one-time. Editing non-material fields (description, contact, policies, capacity,
image, tags) keeps a live listing live. Changing coverage, pricing, weights, delivery estimates,
operating days, branches, pickup/local-delivery flags or the service name needs `republish: true`;
the listing becomes hidden (`pending_payment`) and needs a fresh publishing fee. Archived services
are never hard-deleted.

### Delivery workflow and proof

`registered → picked-up → in-transit → at-branch → out-for-delivery → delivered`, with
`delivery-failed` (increments attempts), `cancelled`, and `returned` branches. Every change adds a
`parcel_events` timeline row and an audit record. `out-for-delivery` needs a rider. `delivered`
needs `receivedBy`, which is stored as proof of delivery. A shipment can be edited until it is delivered,
cancelled or returned, but price, weight, category and payment status are not editable. A shipment can
only be deleted while it is `registered` and unpaid; paid or moving shipments must be cancelled through
the status workflow so their financial and tracking history stays intact.

### Parcel money flow and commission

Customer shipment payments go into the operator's own verified PayChangu merchant account
(`collection: "business"`), never into Lumticket's platform account. When the payment is verified,
`lib/paychangu.ts` creates exactly one shipment and `lib/commission.ts` adds the platform
commission to the operator's settlement invoice. The default parcel commission is 12%
(`PLATFORM_PARCEL_COMMISSION_PERCENT`); a business-specific `commissionRate` still wins. The
existing commission-invoice payment flow is used to settle it. Publishing fees never create a
shipment or commission charge.

## Validation

Run the project checks before deployment:

```bash
npm run lint
npm run build
```
