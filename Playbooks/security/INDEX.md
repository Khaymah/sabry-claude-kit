# Security playbooks

Pick 1–3 files whose situation matches the task. Most security decisions live next to the feature they protect, so this index points into `backend/` as well. `planned` = not written yet: work without it, follow `Roles/Cyber-Security.md`, and say so.

| Situation | File | Status |
|---|---|---|
| Brute force on sign-in, credential stuffing, OTP or reset abuse, scraping | `../backend/reliability/rate-limit.md` | ✅ |
| Sign-in, sessions, tokens, "log out of all devices" | `../backend/auth/sessions.md` | ✅ |
| Forgot password, magic links, email verification | `../backend/auth/password-reset.md` | ✅ |
| OTP and two-factor | `../backend/auth/otp.md` | ✅ |
| Roles, permissions, IDOR ("a user saw another user's order") | `../backend/auth/rbac.md` | ✅ |
| One company seeing another company's data | `../backend/data/multi-tenancy.md` | ✅ |
| API keys and webhook signing secrets | `../backend/auth/api-keys.md` | ✅ |
| Uploaded files: type checks, private documents, serving safely | `../backend/files/uploads.md` | ✅ |
| CSV and Excel formula injection | `../backend/files/import-export.md` | ✅ |
| Secrets in code, env and logs; rotation | `secrets.md` | ✅ |
| Security headers, CORS, CSRF, cookies | `headers-cors-csrf.md` | ✅ |
| Injection: SQL built from strings, XSS, SSRF | `injection.md` | ✅ |
| Personal data, retention, export and deletion requests | `personal-data.md` | ✅ |
| Request carries other ids (assignee, category, file, tags) that could belong to another company | `idor-object-access.md` | ✅ |
| A user changed their own role, price or status by sending extra fields | `mass-assignment.md` | ✅ |
| Redirect after login, returnTo, OAuth redirect_uri, tracked email links | `open-redirect.md` | ✅ |
| Storing or upgrading password hashes, importing old MD5/bcrypt users | `password-storage-hashing.md` | ✅ |
| Lock the account after failed sign-ins without letting attackers lock real users out | `brute-force-lockout.md` | ✅ |
| Verifying JWTs: alg, kid, JWKS, audience, one token type used as another | `jwt-pitfalls.md` | ✅ |
| Receiving webhooks: raw-body signature, replay, per-tenant secrets, rotation | `incoming-webhook-verification.md` | ✅ |
| Encryption keys for stored fields: per-tenant keys, rotating, re-encrypting millions of rows | `encryption-at-rest-key-rotation.md` | ✅ |
| New npm package, postinstall scripts, audit alerts, compromised dependency | `dependency-supply-chain.md` | ✅ |
| Turning on Postgres RLS: roles, policies, views, migrations, pooled connections | `row-level-security-postgres.md` | ✅ |
| Log security events and alert when someone is attacking | `security-events.md` | ✅ |
| Malicious uploads: image bombs, SVG/HTML, polyglots, filename headers | `file-upload-attacks.md` | ✅ |
| Users upload ZIP archives: zip slip, zip bombs, extraction | `path-traversal-zip-slip.md` | ✅ |
| Comparing tokens or signatures safely; "email already registered" leaks accounts | `timing-attacks-comparisons.md` | ✅ |
| Rich-text editor or markdown from users shown in React, emails or PDFs | `xss-user-content.md` | ✅ |
| A hacked account changed the email, phone or payout bank; new-device alerts, "this wasn't me" revert, holds after risky sign-ins | `account-takeover-signals.md` | ✅ |
| Securing the store or clinic admin dashboard: first admin, default passwords, MFA, public job or DB tools, admin on its own host | `admin-panel-hardening.md` | ✅ |
| Can a hacker who owns the server delete or read our backups; who holds the key; restoring safely | `backup-security.md` | ✅ |
| Customer data leaked or another tenant saw it: contain, scope affected people, notify on time | `breach-response-runbook.md` | ✅ |
| Negative quantities, returning more than bought, calling later workflow steps directly, splitting to dodge limits, trial reuse | `business-logic-abuse.md` | ✅ |
| Add CAPTCHA (Turnstile) to sign-up, OTP or contact forms, verify it on the server, and handle the provider being down | `captcha-bot-defence.md` | ✅ |
| Non-session cookies (cart, tenant, locale), CDN caching personal pages, cookie too large, sign-out leftovers | `cookie-security.md` | ✅ |
| Enforcing CSP with nonces, third parties breaking under CSP, too many violation reports | `csp-deep.md` | ✅ |
| A customer name ran a formula in Excel; escaping CSV/Excel exports without breaking phones, negative amounts or re-imports | `csv-formula-injection.md` | ✅ |
| A person asks for, corrects or deletes their data by email or WhatsApp; verify and meet the deadline | `data-subject-requests.md` | ✅ |
| Someone took over staging.example.com, old CNAME to a deleted site, tenant custom domains after they leave | `dns-subdomain-takeover.md` | ✅ |
| Fake emails sent as our domain, set up SPF/DKIM/DMARC, Gmail bulk-sender rules, sending on behalf of users | `email-spoofing-spf-dkim-dmarc.md` | ✅ |
| Attackers can tell which phones, emails or records exist through 403 vs 404, invites, checkout messages or availability checks | `enumeration-attacks.md` | ✅ |
| App connects as postgres or owner; separate roles for app, migrations, reports and backups | `least-privilege-db-roles.md` | ✅ |
| Phone numbers, national ids or emails found in logs, Sentry or Nginx access logs | `log-scrubbing-pii.md` | ✅ |
| Pentest on Sign in with Google/Microsoft/Apple, account linking by email, Connect Google button, workspace-only sign-in | `oauth-flow-attacks.md` | ✅ |
| Someone paid less by editing prices, fees or options in the request or app, faking the return URL, or replaying another order's payment | `payment-tampering.md` | ✅ |
| Are we compliant with Egypt's data protection law: consent, marketing, sensitive data, transfers abroad | `privacy-law-egypt.md` | ✅ |
| Welcome or influencer codes abused with many accounts, leaked codes, minimum-order tricks, campaign budgets, staff-made 100% codes | `promo-coupon-abuse.md` | ✅ |
| Deep-merging request JSON into settings, user-chosen keys, __proto__ in bodies, unsafe YAML or serialised objects | `prototype-pollution-deserialisation.md` | ✅ |
| Attackers fire parallel requests to spend a balance twice, reuse a one-time coupon or token, or exceed seat and attempt limits | `race-condition-exploits.md` | ✅ |
| One request with a long string froze the server; safe validation regexes, user-supplied patterns, regex advisories | `regex-dos.md` | ✅ |
| Competitors or bots scraping prices, listings or phone numbers, huge page sizes, fake sign-ups, SMS pumping through OTP | `scraping-bot-abuse.md` | ✅ |
| A developer left or a key leaked: rotate DB password, JWT keys and provider keys without downtime | `secret-rotation-runbook.md` | ✅ |
| Someone used another user's session, session id in URLs, cookies shared across subdomains, session not renewed after login or 2FA | `session-hijack-fixation.md` | ✅ |
| SMS bill jumped, thousands of OTPs nobody verifies, codes to strange countries or sequential numbers | `sms-pumping-otp-fraud.md` | ✅ |
| Link previews, import from URL, webhook URLs or HTML-to-PDF could make our server call internal services or cloud metadata | `ssrf.md` | ✅ |
| Prove nobody (even a DBA) edited the audit log; hash chain and external anchor | `tamper-evident-audit.md` | ✅ |
| Is this feature secure? write a threat model before building money, auth, data or integration features | `threat-modelling.md` | ✅ |
| GraphQL subscriptions over WebSocket or SSE: auth, limits on the socket, revoked users still getting updates | `websocket-graphql-security.md` | ✅ |
| Importing XML, SAML or SOAP from outside: XXE, entity bombs, parser errors leaking file contents | `xml-xxe.md` | ✅ |
