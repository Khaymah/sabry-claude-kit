# Hosting a static site or SPA

- **Situation:** a landing page, a marketing site in Astro, a Vite/React SPA talking to our API, "host the built `dist` folder", refresh on `/orders/12` gives 404, `ChunkLoadError` or a blank page after a deploy, a client's old WordPress URLs, several small sites on one VPS, `.env` or `.git` reachable on a static host.
- **Skip when:** the site needs server rendering (`devops/nextjs-self-hosting.md`); CDN cache rules in depth (`quality/performance/cdn-static-assets.md`); a platform (Cloudflare Pages, Netlify) already hosts it and the client prefers that, which is fine for a site with no VPS: keep the header, secret and asset rules.
- **Decision:** CI builds the site once and uploads it to `/srv/sites/<site>/releases/<sha>`; Nginx serves `/srv/sites/<site>/current`, a symlink switched atomically, with hashed assets kept from previous releases in a shared directory so open tabs never miss a chunk; HTML is `no-cache`, hashed files are immutable for a year, the SPA fallback to `index.html` applies to routes only and never to `/assets/`, and security headers plus a dotfile deny are set on the server block.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any public static site: CI build, atomic symlink switch, cache headers, dotfile deny, HTTPS, no secrets in the bundle |
| Standard | Client site or SPA in production: shared asset directory for old chunks, CSP and security headers, `gzip_static`, 301 map for old URLs, 404 page with status 404 |
| Advanced | Campaign traffic or global users: CDN in front with origin locked to it, hidden source maps to error tracking, synthetic check of the key pages |

## Rules

### Minimum — always, never cut

- Build in CI, never on the server; the artifact is the `dist/` folder of one commit.
- Releases are directories; `current` is switched with `ln -sfn` + `mv -Tf`. Nginx needs no reload (keep `open_file_cache` off, or reload after the switch).
- Everything in the bundle is public: `VITE_*`, `PUBLIC_*` and `NEXT_PUBLIC_*` values are readable by anyone. Only publishable keys (Maps browser key restricted by referrer, Stripe `pk_`) go there. CI fails if `dist/` contains `sk_live_`, `-----BEGIN` or the API's secret names.
- `location ~ /\.(?!well-known/) { return 404; }` so `.env`, `.git` or editor files that slip into a release are never served.
- `index.html` and other unhashed files: `Cache-Control: no-cache`; `/assets/*` (hashed names): `public, max-age=31536000, immutable`.
- SPA fallback `try_files $uri $uri/ /index.html` only in `location /`; `location /assets/` uses `try_files $uri =404`, so a missing chunk is a `404`, never `index.html` served as JavaScript.
- Each site has its own server block and directory, owned by `deploy`, readable by `www-data`; one site's deploy cannot write another's.

### Standard — adds

- Hashed assets from every release are copied (no delete) into `/srv/sites/<site>/shared/assets`, served from there, and pruned when older than 30 days and not referenced by the last 3 releases (`quality/performance/cdn-static-assets.md` keeps them at least 7 days).
- Headers: `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and a `Content-Security-Policy` listing the API origin and every third-party script; `frame-ancestors 'none'` unless the client embeds the site.
- Precompressed `.gz` files from the build with `gzip_static on`; text only.
- A static `404.html` returned with status `404` (`error_page 404 /404.html`) for multi-page sites; an SPA shows its own not-found view.
- Moving from an old site: a `map` of old paths to new ones returning `301`, built from the old sitemap; unknown old paths get the `404` page, not a redirect to the home page (`frontend/seo-technical.md`).
- Staging copies of the site send `X-Robots-Tag: noindex` (`devops/staging-environment.md`).

### Advanced — adds

- Cloudflare in front with origin accepting only its ranges (`devops/cloudflare-ddos-waf.md`); HTML may get a short edge cache purged on deploy.
- Source maps built `hidden`, uploaded to error tracking, deleted from `dist/` before upload to the server.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User has the old `index.html` open and clicks a lazy route after a deploy | The old chunk is still in `shared/assets`, served `200`; no `ChunkLoadError` |
| A chunk is truly gone (pruned after 30 days) | `/assets/x-abc.js` returns `404` with no HTML body pretending to be JS; the SPA's chunk-error handler reloads once |
| Refresh on `/orders/12` in the SPA | `try_files` falls back to `index.html` with `200`; the app router renders the page |
| Attacker requests `/.env`, `/.git/config`, `/dist.zip` | `/.env` and `/.git/config` get `404` from the dotfile rule; `/dist.zip` is not in the release, so the SPA fallback answers with `index.html` (the app's not-found view), never a file outside the release |
| `VITE_PAYMOB_SECRET_KEY` added "for a quick test" | CI's secret scan of `dist/` fails the build; the key never ships; if it did, rotate it (`security/secrets.md`) |
| Old WordPress URL `/?p=123` or `/about-us/` from Google | The `map` returns `301` to the new path; unmapped paths get the `404` page with status `404` |
| Data at 100×: a campaign sends 5,000 requests/s | Nginx serves files with `sendfile` and cached headers, no app process involved; with Cloudflare in front, assets are edge hits and the origin sees mostly HTML revalidations |
| Twice / parallel: two deploys of the site at once | `flock /var/lock/site-<site>.lock` lets one run; each writes its own release directory and the switch is atomic, so visitors see one full release or the other |
| A third-party chat widget is compromised and injects a script | CSP allows only listed origins; anything else is blocked and reported in the console |
| Arabic page path `/ar/من-نحن` | Build emits UTF-8 file names; Nginx decodes the percent-encoded URI and serves the file; links in the sitemap are percent-encoded |

## Example — Standard, Nginx and deploy

```nginx
server {
    listen 443 ssl http2;
    server_name www.example.com;
    ssl_certificate /etc/letsencrypt/live/www.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/www.example.com/privkey.pem;
    root /srv/sites/www/current;
    server_tokens off;
    gzip_static on;

    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy strict-origin-when-cross-origin always;
    add_header Content-Security-Policy "default-src 'self'; connect-src 'self' https://api.example.com; img-src 'self' data:; frame-ancestors 'none'" always;

    location ~ /\.(?!well-known/) { return 404; }

    location /assets/ {
        root /srv/sites/www/shared;
        try_files $uri =404;
        add_header Cache-Control "public, max-age=31536000, immutable" always;
        add_header X-Content-Type-Options nosniff always;
    }

    location / {
        try_files $uri $uri/ /index.html;
        add_header Cache-Control "no-cache" always;
        add_header Strict-Transport-Security "max-age=31536000" always;
        add_header X-Content-Type-Options nosniff always;
        add_header Content-Security-Policy "default-src 'self'; connect-src 'self' https://api.example.com; img-src 'self' data:; frame-ancestors 'none'" always;
    }
}
```

```bash
set -euo pipefail
Site="$1"; Sha="$2"; Host="$3"
[[ "$Site" =~ ^[a-z0-9-]{1,30}$ && "$Sha" =~ ^[0-9a-f]{40}$ && "$Host" =~ ^[a-z0-9.-]{1,253}$ ]] || { echo "bad site, sha or host"; exit 1; }
Root="/srv/sites/$Site"
exec 9>"/var/lock/site-$Site.lock"
flock -n 9 || { echo "deploy already running"; exit 1; }
[ -f "$Root/releases/$Sha/index.html" ] || { echo "release missing index.html"; exit 1; }
rsync -a "$Root/releases/$Sha/assets/" "$Root/shared/assets/"
ln -sfn "$Root/releases/$Sha" "$Root/current.tmp"
mv -Tf "$Root/current.tmp" "$Root/current"
Live=$(readlink -e "$Root/current")
{ echo "$Live"; ls -1dt "$Root"/releases/* | head -3; } | while read -r Dir; do
  [ -d "$Dir/assets" ] || continue
  (cd "$Dir/assets" && find . -type f -exec touch -c -- "$Root/shared/assets/{}" \;)
done
ls -1dt "$Root"/releases/* | tail -n +6 | while read -r Dir; do
  [ "$Dir" = "$Live" ] || rm -rf -- "$Dir"
done
find "$Root/shared/assets" -type f -mtime +30 -delete
curl -fsS -o /dev/null "https://$Host/"
```

`add_header` inside a `location` replaces every header from the server level, which is why the `location` blocks repeat the security headers. Assets are copied before the switch, so the new HTML never references a file that is not there yet. Each deploy touches the shared copies of the live release's and the last 3 releases' assets (a rollback to an older release keeps its chunks), so the 30-day prune by modification time never removes a file one of them still references, even when an unchanged chunk was first built months ago; the release prune never deletes what `current` points at. Other stacks: Astro static output and plain HTML sites use the same layout; Cloudflare Pages keeps old assets itself and takes the same headers through a `_headers` file.

## Verify

- [ ] `[M]` `curl -I https://www.example.com/.env` and `/.git/config` return `404`.
- [ ] `[M]` `curl -I …/assets/<hashed>.js` shows `immutable`; `curl -I …/` shows `no-cache`; `curl -I …/assets/missing.js` is `404`.
- [ ] `[M]` `grep -rE 'sk_live_|BEGIN (RSA|EC|PRIVATE)' dist/` in CI prints nothing.
- [ ] `[S]` Open the site, deploy a new release, click a lazy route in the old tab: it loads.
- [ ] `[S]` securityheaders-style scan shows HSTS, CSP, nosniff and Referrer-Policy on `/` and on `/assets/`.
- [ ] `[A]` Direct requests to the origin IP from a non-Cloudflare address are refused.

## Pitfalls

- **`try_files … /index.html` for every path** → missing chunks return HTML with `200`, browsers fail with MIME errors and the cache keeps it → `=404` under `/assets/`.
- **`rsync --delete` of `dist/` into the live root** → old chunks vanish mid-session and half-copied releases are served → release directories and a symlink.
- **Secrets in `VITE_*` variables** → public in every visitor's browser → server-side API, publishable keys only.
- **Security headers only at server level plus an `add_header` in a location** → headers silently dropped → repeat them, or use an `include` snippet.

## Related

`quality/performance/cdn-static-assets.md` · `devops/nginx-tls.md` · `devops/cloudflare-ddos-waf.md` · `frontend/seo-technical.md` · `security/headers-cors-csrf.md` · `devops/deploy-zero-downtime.md`
