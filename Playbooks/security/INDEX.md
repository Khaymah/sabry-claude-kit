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
