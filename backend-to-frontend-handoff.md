# Backend -> Frontend Handoff (polling frontend)

Date: 2026-12-27. Backend repo: `messaging-app-backend` (main after the
frontend-contract pass). Production API alias:
`https://messaging-app-backend-self.vercel.app`.

## Current state (what is real right now)

- Backend deployed on Vercel + Neon Postgres. `GET /api/health` -> 200
  `{ status:"ok", checks:{server:"ok",database:"ok"}, timestamp }`.
- Auth: email/password signup + login + HttpOnly cookie + email OTP verification.
  `POST /auth/signup` auto-sends the first code. OAuth routes exist but are NOT
  finished/production-ready (todo 7.9b) - do not wire OAuth in the polling UI.
- Daily Vercel cron `/api/cron/sweep` runs at 03:00 UTC (tombstone anonymize +
  stale OTP prune). Not frontend-facing; ignore it.
- This phase is the polling frontend. WebSockets are NOT built yet. Vercel
  rewrites do not proxy WebSockets; later WS needs a custom domain or a
  short-lived auth ticket. Do not design polling assuming WS is coming next week.
- Backend tests: `npm test` -> 113/113 pass. Contract source of truth is
  `routes/*.js`, `controllers/*.js`, `middlewares/validation.js`, and `tests/`.

Known test-data note: username `mehrdad` is currently held by an unverified
smoke account (`mehrdadsoltanin+smoke...@gmail.com`). Use a different username
for frontend testing unless that account is cleaned up/renamed first.

## 1. Origin, rewrites and cookies (READ FIRST)

The frontend will live on `*.vercel.app` and the backend is also on
`*.vercel.app`. That is CROSS-SITE: `vercel.app` is a public suffix, so the
browser will not send the backend's `SameSite=Lax` auth cookie on cross-origin
`fetch`, and `Set-Cookie` from a cross-origin call is blocked/misbehaves.
The backend already has CORS for localhost, but CORS does not fix SameSite.

Fix: put the frontend and API behind ONE origin using a Vercel rewrite in the
**frontend** project (`vercel.json`):

```json
{
  "rewrites": [
    {
      "source": "/api/:path*",
      "destination": "https://messaging-app-backend-self.vercel.app/api/:path*"
    },
    {
      "source": "/auth/:path*",
      "destination": "https://messaging-app-backend-self.vercel.app/auth/:path*"
    }
  ]
}
```

- Both prefixes are required: `/api/*` is data, `/auth/*` is auth.
- If you add an SPA catch-all rewrite (`/(.*) -> /index.html`), order the
  `/api` and `/auth` rewrites before it so they are not swallowed.
- In frontend code use RELATIVE URLs only: `fetch('/api/...')`,
  `fetch('/auth/...')`, redirect to `/auth/google` later. Never hardcode the
  backend alias in browser code.
- Cookie: name `token`, `HttpOnly`, `Secure` in production, `SameSite=Lax`,
  `Path=/`, `Max-Age=604800` (7 days). JS cannot read it; the browser sends it
  automatically on same-origin requests. If you call cross-origin in local dev,
  use `credentials: 'include'`; for relative same-origin URLs the default is
  already `same-origin`.
- Backend `FRONTEND_URL` should be set to the frontend production origin
  (localhost:5173 is already allowed in code). Same-origin rewrites make browser
  CORS moot, but OAuth redirects later use `FRONTEND_URL`.
- Verify early after deploying the frontend:
  - `curl -i https://<frontend>/api/health` -> 200 JSON from the backend.
  - Signup/login through the frontend: DevTools shows the response's
    `Set-Cookie: token=...` and subsequent `GET /auth/check` returns
    `{authenticated:true,...}`.
- Local dev options:
  1. Vite proxy (recommended, mirrors production):
     `server.proxy = { '/api': 'http://localhost:3000', '/auth': 'http://localhost:3000' }`
  2. Or call `http://localhost:3000` directly with `credentials:'include'`
     (localhost:5173 is in the backend's CORS allow-list; localhost is same-site
     across ports so the cookie works locally).

## 2. Response and error contract

- Success bodies have no envelope: the payload is the JSON body.
- Errors are always `{ "error": "message" }` (single string).
- Validation errors are 400 `{ "errors": [...] }` (express-validator objects
  with `path`, `msg`, `location`, `value`).
- Branch on HTTP status, not error text:
  - 400 bad input (or invalid/expired OTP)
  - 401 not logged in / bad or expired token / invalid credentials
  - 403 logged in but not allowed; unverified users get
    `403 { "error": "Please verify your email first" }` on gated routes
  - 404 missing resource / not a participant
  - 409 conflict (username/email taken, DM already exists, bad role change)
  - 429 rate limited (also send `RateLimit-*` headers, draft-7)
  - 500 unexpected bug (generic body `{ "error": "Something went wrong" }`)

## 3. Auth + email verification flow

Cookie is set by signup, login, and OAuth callbacks; logout/delete clear it.
JWT lives 7 days. There is no refresh endpoint and no token in the response body.

### Signup
`POST /auth/signup` (no cookie) body:

```json
{ "username": "alice", "displayName": "Alice", "email": "alice@example.com", "password": "secret123" }
```

- Validation: username trimmed, required, 3-30 chars; displayName trimmed,
  required, max 50 chars; email valid (normalized trim+lowercase); password
  min 6.
- 201 `{ "userId": 1, "authenticated": true, "verificationSent": true }` +
  sets auth cookie. Code is emailed immediately.
- `verificationSent:false` means the account WAS created but the email send
  failed (by design; offer resend). 409 if username or email already exists.
- User starts UNVERIFIED. Unverified users can login/check/request-code/
  verify-code/update user/delete user, but every `/api/*` data route (including
  `GET /api/user`) returns 403 until verified.

### Login
`POST /auth/login` body `{ "username": "...", "password": "..." }`.
Username ONLY (not email); the backend trims surrounding whitespace. 200:

```json
{ "userId": 1, "authenticated": true, "emailVerified": true }
```

- If the account was soft-deleted and is still in its 14-day grace window,
  login restores it and adds `"reactivated": true`. Past grace -> 401 with no
  write. Wrong username/password -> 401 `{ "error": "Invalid credentials" }`.
- Login NEVER sends an OTP. Only signup, email change, and explicit
  `POST /auth/request-code` send mail.

### Check auth
`GET /auth/check` requires cookie. 200
`{ "authenticated": true, "user": { "id", "username", "emailVerified": bool, ...jwt claims } }`.
`username` and `emailVerified` are re-read from the DB on every request, so a
rename or verification is reflected immediately without re-login. Use this on
app boot and after login to learn whether the email is verified (use
`GET /api/user` for the full profile). 401 means clear local auth state and
show login.

### Email OTP
- `POST /auth/request-code` requires cookie, no body. 201 `{ "message": "..." }`
  in production (raw code is only returned outside production when
  `DEV_RETURN_CODE=true`). 60-second resend cooldown -> 429
  `{ "error": "A code was just sent, please wait before retrying" }`.
- `POST /auth/verify-code` requires cookie, body `{ "code": "123456" }`
  (6 digits). 200 `{ "verified": true, "message": "..." }`. Codes expire after
  10 minutes; 5 wrong guesses burn the code; wrong/expired/reused all return
  400 `{ "error": "Invalid or expired code" }`.
- The frontend should show a verify banner/screen when `emailVerified` is
  false, a resend countdown (60s), and a 6-digit input. After 200, re-check
  `/auth/check` (or trust success) and load data.
- Changing email via `POST /api/user` clears verification and sends a new code
  (see update user below).

### Logout
`POST /auth/logout` (no auth needed) clears cookie, 200 `{ "message": "Logged out successfully" }`.

### Passwords (no forgot-password flow exists)
- `POST /auth/passwordReset` requires cookie, body `{ currentPassword, newPassword }`,
  both min 6. 401 if OAuth account or wrong current password; 409 if new equals old.
- `POST /auth/passwordSetForOAuth` requires cookie, body `{ password }` min 6;
  409 if account already has a password. OAuth login isn't production-ready yet.
- There is NO logged-out forgot-password-by-email flow. Do not build a link to one.

### OAuth (not ready)
`GET /auth/google` and `GET /auth/github` (browser navigation) exist, callbacks
redirect to `FRONTEND_URL` (or `FRONTEND_URL?error=<reason>`), but client ids,
callback URLs and the remaining OAuth flow are deferred (todo 7.9b). Skip
OAuth buttons for this frontend phase.

## 4. Data endpoints (all require auth cookie; verified email except where noted)

### User
- `GET /api/user` -> 200 `{ "user": { id, username, email, displayName, picture, provider, createdAt, deletedAt } }`.
  (Unverified -> 403; no/deleted token -> 401.)
- `GET /api/users/search?q=<term>&limit=20` -> 200
  `{ "users": [{ "id", "username", "displayName", "picture" }] }`.
  Case-insensitive username PREFIX match, sorted by username ascending.
  `q` is trimmed and must be 2-30 chars; `limit` is optional, 1-50, default 20.
  Excludes soft-deleted users and the caller; returns no email. No pagination
  beyond `limit`; 400 for missing/short/long `q` or bad `limit`.
- `GET /api/profile/:targetUserId` -> 200
  `{ "user": { id, username, displayName, picture } }`; 404 if missing/deleted.
  Public fields only (no email, no deletedAt).
- `POST /api/user` (NO verified gate - an unverified typo'd email must stay fixable) body any of:
  `newUsername` (3-30), `newDisplayName` (1-50), `newEmail` (valid email, normalized),
  `newPicture` (string; not currently validated as a URL).
  200 `{ "user": { id, username, email, displayName, picture, provider, emailVerified, createdAt }, ...(emailChanged ? { verificationSent } : {}) }`.
  Changing email sets `emailVerified:null`, burns old codes, and sends a new
  code; you must show the verify screen again. 409 on duplicate username/email.
- `DELETE /api/user` (no body) soft-deletes: 200
  `{ "user": { id, deletedAt }, "restorableUntil": "...", "graceDays": 14 }`,
  clears the cookie. Account can be restored by logging in within the window
  (login returns `reactivated:true`). Confirm destructively in UI.

### Conversations
- `GET /api/conversations?limit=30&before=<cursor>&after=<cursor>` ->
  `{ "conversations": [{ "id", "name", "conversationType": "DM|GROUPCHAT|CHANNEL", "lastMessageAt", "participants": [{ "id", "username", "displayName", "picture", "role" }] }], "nextCursor": "<ms>_<id>" | null, "hasMore": bool }`.
  Sorted newest activity first (`lastMessageAt DESC, id DESC`). `before` walks
  older, `after` walks newer; do not send both (400). Default limit 30, max
  100. Cursor is opaque `<epochMillis>_<conversationId>`; only pass nextCursor
  values from the server. `participants` contains ACTIVE participants only
  (removed participants are omitted), sorted by user id ascending, including
  the caller; no emails. For a DM, both people are listed with role `MEMBER`,
  so the UI identifies the peer as the participant whose id differs from the
  logged-in user. `name` is still null for DMs. No last message text and no
  unread count.
- `POST /api/conversations`:
  - DM: `{ "conversationType": "DM", "targetUserId": <id> }` ->
    201 `{ "conversation": {...} }`. Self-DM 403; missing target 404;
    existing DM pair 409 `"this dm already exist"` (no "get or create" route
    and no reopen/restore route).
  - GROUPCHAT / CHANNEL:
    `{ "conversationType": "GROUPCHAT"|"CHANNEL", "conversationName": "...", "conversationParticipantsIds": [ids] }`
    (`conversationName` required max 100; participants optional array max 100)
    -> 201 `{ "conversation": {...}, "existingParticipantsIds": [...], "nonExistingParticipantsIds": [...] }`.
    Creator becomes OWNER, valid invitees MEMBER.
- `DELETE /api/conversations/:conversationId` -> 200 `{ "conversation": {...} }`.
  Only OWNER, only GROUPCHAT/CHANNEL; DMs cannot be deleted (403). Non-member 403.
- Participant routes (owner/admin rules; DMs refuse all participant changes):
  - `POST /api/conversations/:conversationId/participants/:targetUserId` ->
    201 `{ "conversationParticipant": {...} }`; restores a previously removed
    participant; 409 if already active; OWNER/ADMIN only.
  - `DELETE /api/conversations/:conversationId/participants/:targetUserId` ->
    200 `{ "conversationParticipant": {...} }`. MEMBER can remove only self;
    ADMIN can remove MEMBER/self but not OWNER or another ADMIN; OWNER can
    remove others. DM removal is 403 even for self (DM self-leave is deferred).
  - `POST .../participants/:targetUserId/promote` -> 200
    `{ "conversationParticipant": { id, userId, conversationId, role } }`
    (MEMBER -> ADMIN; not further; caller must be ADMIN/OWNER).
  - `POST .../participants/:targetUserId/demote` -> 200 same shape
    (ADMIN -> MEMBER; MEMBER cannot be demoted further, 409). Only the OWNER
    can demote an ADMIN. The OWNER can never be demoted (including by
    themselves), and an ADMIN cannot demote an ADMIN - both are 403. Caller
    must be ADMIN/OWNER.
  There is no standalone GET conversation details or GET participant-list
  endpoint; participants come on each `GET /api/conversations` row. A removed
  participant disappears on the next list fetch. Call `DELETE .../participants/:id`
  with the caller's own id for group self-leave, or remove an active participant
  by id from the list row.

### Messages
- `GET /api/conversations/:conversationId/messages?limit=30&before=<id>&after=<id>` ->
  ```json
  {
    "messages": [
      { "id": 12, "content": "hi", "createdAt": "2026-12-25T...", "user": { "id": 1, "username": "alice", "displayName": "Alice", "picture": null } }
    ],
    "nextCursor": 12,
    "hasMore": false
  }
  ```
  Messages are ALWAYS sorted ascending by `id` within a page. No cursor / `before`
  -> newest page (the latest `limit` messages, ascending). `after=<id>` -> up to
  `limit` messages with `id > after`, ascending, for polling new messages.
  `before=<id>` -> older page. Never send both (400). Default limit 30, max 100.
  `nextCursor`: when `hasMore`, it is the oldest message id for a back-walk
  (pass as `before`) or the newest id for a forward-walk (pass as `after`).
  Soft-deleted messages are filtered out, but incremental polling does NOT
  report deletions: `?after=` returns only newer visible messages, so a message
  already rendered on another screen stays until that screen refetches (see
  polling workaround in section 6). Must be an active participant: 404
  conversation missing, 403 not participant. No read-receipt/reaction/edit
  data in message rows.
- `POST /api/conversations/:conversationId/messages` body
  `{ "messageContent": "..." }` (trimmed non-empty, max 5000) -> 201
  `{ "message": { id, content, createdAt, conversationId, user: {id, username, displayName, picture} } }`.
  Bumps the conversation's `lastMessageAt` in the same transaction. A CHANNEL
  MEMBER cannot send (403); regular participants can.
- `POST /api/conversations/:conversationId/messages/delete` body
  `{ "messageIds": [1,2] }` -> 200
  `{ requestedIds, existingIds, deletedIds, missingIds, forbiddenIds }`
  (all sorted id arrays; set-like, duplicates deduped). Soft delete. This is a
  batch endpoint: permission failures are reported in `forbiddenIds` with HTTP
  200, not a 403 for the whole batch. OWNER deletes any; ADMIN own or MEMBER
  authors; MEMBER only own.
- `POST /api/conversations/:conversationId/messages/read?from=<id>&to=<id>`:
  `from` and `to` are QUERY params (not body), positive ints inclusive,
  `from <= to` (otherwise 400). Marks the caller's read state for messages in
  the range; creates rows only for messages authored by others. 201
  `{ "userId": <id>, "readMessageIds": [...only newly created rows...] }`.
  There is NO GET for read receipts and no unread-count endpoint.

## 5. Rate limits (important for polling)

Per IP, fixed windows, in-memory store (skipped when `NODE_ENV=test`);
`draft-7` headers on every response: `RateLimit: limit=60, remaining=59, reset=60`
(seconds) and `RateLimit-Policy: 60;w=60`; 429 body
`{ "error": "too many requests, slow down" }` (or
`"too many attempts, please try again later"` for auth).

| Limiter | Routes | Budget |
|---|---|---|
| `authLimiter` | POST `/auth/signup`, `/auth/login` | 10 / 15 min |
| `checkLimiter` | GET `/auth/check`, POST `/auth/request-code`, `/auth/verify-code`, `/auth/passwordReset`, `/auth/passwordSetForOAuth` | 60 / min |
| `readLimiter` | GET `/api/user`, `/api/users/search`, `/api/profile/:id`, `/api/conversations`, `/api/conversations/:id/messages`, GET `/auth/google|github` | 100 / min |
| `writeLimiter` | POST `/api/user`, DELETE `/api/user`, participant add/remove/promote/demote, POST `/messages/read` | 30 / min |
| `conversationLimiter` | POST/DELETE `/api/conversations` | 10 / min |
| `messageLimiter` | POST `/messages`, `/messages/delete` | 30 / min |
| `globalLimiter` | EVERY request | 300 / min |

On Vercel the in-memory store is per function instance, so limits are not exact
global counters. Treat them as budgets and back off gracefully.

DEPLOY-TIME GATE (when the frontend rewrite exists): requests proxied through
the frontend rewrite may reach the backend with a shared proxy IP, which would
make every user share the authLimiter budget (10 signups/logins per 15 min) and
globalLimiter. Before relying on limits from the frontend, temporarily log the
backend-visible `req.ip` plus `x-forwarded-for`, `x-vercel-forwarded-for` and
`x-real-ip` through the rewrite from two different networks, then remove the
diagnostic. If the backend sees one shared proxy IP, use separate same-site
custom subdomains (`app.` + `api.`) or a shared limiter store with a reliable
client-IP source. Do not hardcode assumptions about rewrite headers.

## 6. Recommended polling design

1. Boot: `GET /auth/check`.
   - 401 -> login/signup screen.
   - 200 + `user.emailVerified === false` -> verify-email screen (request-code,
     verify-code, resend countdown); after verified continue.
   - 200 + verified -> load app (`GET /api/user`, `GET /api/conversations`).
   - Login success: use `emailVerified` from login response to decide whether
     to show verification vs app; still call `/auth/check` on reload.
2. Conversations: fetch `GET /api/conversations` on mount, on window focus, after
   sending a message, and optionally every 15s. Don't poll every conversation.
3. Active conversation messages:
   - Initial load: `GET /api/conversations/:id/messages?limit=30` (newest page,
     ascending). Keep `lastSeenId = max(message.id)`.
   - Poll: every ~5s while `document.visibilityState === 'visible'`:
     `GET /api/conversations/:id/messages?after=${lastSeenId}&limit=50`.
     Server returns only newer messages ascending; append, dedupe by id, update
     `lastSeenId` from the last message. If `hasMore`, immediately request the
     next page with `after=${nextCursor}` and keep going until `hasMore` is false
     (cap loops, e.g. 5 pages, to avoid runaway).
   - On switching conversation, abort in-flight requests (`AbortController`) and
     reset `lastSeenId`.
   - Pause polling when the tab is hidden; fetch immediately on focus/visibility
     return and after sending. Stop everything on logout/unmount.
   - Deletion workaround (MVP): because `?after=` never reports deletes, reload
     the active conversation's newest page on conversation switch and on window
     focus (and after a delete action) and replace/dedupe by id, so soft-deleted
     messages disappear without a full page reload. A changes endpoint/WS event
     is the proper fix later.
   - Scroll back history: `before=${oldestLoadedId}&limit=30`; prepend older page
     while preserving scroll position.
   - After sending: POST message -> append returned `message` (or invalidate and
     refetch after cursor) and refresh conversation list (lastMessageAt changed).
4. Read receipts: when the active conversation is visible and you have newly
   loaded messages authored by others, call
   `POST /api/conversations/:id/messages/read?from=<minOtherUnreadId>&to=<maxOtherUnreadId>`.
   Debounce/throttle (e.g. once per poll, only if ids changed). There is no
   server-side unread count; track locally if you want a badge, and accept that
   multi-device sync of unread state isn't supported.
5. 429 handling: stop/pause the affected poller, wait at least the `reset`
   seconds from the `RateLimit` header (or `Retry-After` if present), use
   exponential backoff (e.g. 5s -> 10s -> 20s -> max 60s) with jitter, reset
   backoff after a success. Never run a tight retry
   loop. Watch global 300/min: one active-conversation poll at 5s (~12/min) +
   list poll every 15s (~4/min) + occasional user/focus reads is comfortably
   under budget; multiple tabs share the IP budget.
6. Polling limits to avoid: don't poll all conversations' message endpoints in
   parallel; don't poll at 1-2s; don't call `/auth/check` repeatedly in a loop;
   don't fetch messages when the tab is hidden.
7. User search is user-driven, NOT polled:
   - Do not call `GET /api/users/search` on a timer or for 0-1 trimmed chars;
     the backend returns 400 for `q` shorter than 2 chars. Show a "type at
     least 2 characters" hint or empty state instead.
   - Either wait for a search button / Enter and make one request, or implement
     live search with a ~250-400ms debounce after the user stops typing.
   - Abort/cancel the previous request when the query changes or the search
     UI closes (`AbortController`), and ignore stale out-of-order responses.
   - It is prefix search only (`ILIKE 'term%'` conceptually), not regex or
     display-name/email search.
   - On 429, pause/back off using the `RateLimit` reset header; don't retry in
     a tight loop. Search shares `readLimiter` (100/min per IP) with message
     and conversation reads.
   - Use the selected result's `id` as `targetUserId` when creating a DM or
     adding a participant.

## 7. Gaps / things NOT available yet (don't assume)

- User search is username-prefix only (`GET /api/users/search`), no email or
  display-name search, no pagination beyond `limit` (max 50), and it excludes
  the caller. Starting a DM still needs the selected user's `targetUserId` from
  search (or from conversation-list participants).
- No standalone conversation details endpoint. `GET /api/conversations` rows
  include active `participants` (id, username, displayName, picture, role), but
  there is no last message preview or unread count.
- No deletion events for polling (`?after=` is append-only; deletions require
  the newest-page refetch workaround above until a changes endpoint/WS exists).
- No GET read receipts / unread counts; read endpoint only writes read state.
- No message edit/reply/pin/attachment endpoints (only text content + soft delete).
- DM self-leave is blocked (deferred gap S); DMs cannot be deleted; duplicate DM
  create returns 409 with no "get or create".
- No forgot-password-by-email flow; no JWT invalidation/logout-everywhere after
  password change; OAuth unfinished.
- No WebSockets / realtime events yet; polling REST is the only realtime path.
- `/auth/google` and `/auth/github` exist but are untested for production; don't
  show OAuth buttons in this phase.
- Backend service separation refactor (todo 7.22-7.25) and WS come after this
  polling frontend. API paths/shapes above are the contract to build against now.

## 8. Quick contract references in backend repo

- Routes: `routes/authRoutes.js`, `routes/appRoutes.js`
- Controllers: `controllers/authController.js`, `controllers/appController.js`
- Validation: `middlewares/validation.js`
- Auth middleware / verification gate: `middlewares/auth.js`
- Rate limits: `middlewares/rateLimiter.js`
- Tests: `tests/auth.test.js`, `tests/authInput.test.js`,
  `tests/emailVerification.test.js`, `tests/oauth.test.js`,
  `tests/createConversation.test.js`, `tests/participantRoles.test.js`,
  `tests/profile.test.js`, `tests/userSearch.test.js`,
  `tests/getConversationMessages.test.js`, `tests/getUsersConversations.test.js`,
  `tests/deleteMessage.test.js`, `tests/messagesRead.test.js`,
  `tests/cron.test.js`, `tests/smoke.test.js`
- Living plan / decisions: `todo.md`
