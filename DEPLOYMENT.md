# Deploying Student Hub to Vercel

The project is already optimized for Vercel — every push to `main` auto-deploys once connected. Follow these steps for a working production deployment.

---

## 1. Import the project

1. Go to [vercel.com/new](https://vercel.com/new).
2. Connect your GitHub account and select **abubakar826/student-hub**.
3. Click **Import**. Vercel auto-detects Next.js — leave the build settings as-is (`npm run build`, output auto-detected).
4. **Before clicking Deploy**, add the environment variables (step 2), or add them now and redeploy later.

## 2. Configure environment variables

Add these in **Project → Settings → Environment Variables** (production scope minimum; add to Preview too if you want preview deploys to work):

| Variable | Value / where to get it | Required |
|---|---|---|
| `DATABASE_URL` | Neon Console → Project → Connection Details → **Pooled** connection string — the hostname MUST contain `-pooler` (e.g. `ep-xxxx-pooler.region.aws.neon.tech`). Add `?sslmode=require` if missing. The pooled endpoint routes through PgBouncer and is what lets thousands of concurrent serverless requests share a handful of Postgres connections; the direct (non-pooler) endpoint exhausts `max_connections` under exactly the burst load this site is built for. | ✅ |
| `AUTH_SECRET` | Generate with `openssl rand -base64 32` (use a *different* value than local/dev) | ✅ |
| `AUTH_URL` | Your production URL, e.g. `https://student-hub-xxx.vercel.app` (no trailing slash) | ✅ |
| `APP_URL` | Same as `AUTH_URL` — used in email links & metadata (server-side only, no `NEXT_PUBLIC_` prefix needed) | ✅ |
| `R2_ACCOUNT_ID` | Cloudflare Dashboard → account ID | ✅ |
| `R2_ACCESS_KEY_ID` | Cloudflare R2 → Manage R2 API Tokens | ✅ |
| `R2_SECRET_ACCESS_KEY` | Same place as above | ✅ |
| `R2_BUCKET_NAME` | Your R2 bucket name | ✅ |
| `R2_PUBLIC_URL` | Public bucket URL (`https://<bucket>.<account>.r2.dev`) | ✅ |
| `RESEND_API_KEY` | [resend.com/api-keys](https://resend.com/api-keys) | ✅ |
| `EMAIL_FROM` | Verified sender, e.g. `Student Hub <noreply@yourdomain.com>` | ✅ |
| `RESEND_WEBHOOK_SECRET` | Resend Dashboard → Webhooks | ✅ |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | Your GitHub OAuth app | ✅ (if GitHub login used) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth app | Optional |

> **Important:** the Neon database must be reachable from Vercel. Use the **pooled** connection string (Neon's serverless driver over HTTPS) — Neon free-tier projects work out of the box with Vercel.

## 3. Point the OAuth apps at production

For each OAuth provider, update the callback URL to your production domain:

- **GitHub OAuth app:** `https://your-app.vercel.app/api/auth/callback/github`
- **Google OAuth client:** `https://your-app.vercel.app/api/auth/callback/google`

If you sign in with email/password only (no OAuth), you can skip this.

## 4. Run the database migrations

Migrations are **not** applied automatically on deploy. From your machine with `DATABASE_URL` set to the *production* Neon string:

```bash
npm run db:migrate
```

Or apply the SQL in `drizzle/` from the Neon SQL editor.

> **Note:** run migrations against the **direct** (non-`-pooler`) endpoint — drizzle-kit needs
> a stable session for schema drift detection, and PgBouncer's transaction pooling can break
> migration tooling. The app itself runs on the pooled endpoint; only migrations use direct.

## 5. Deploy

1. Click **Deploy** in Vercel (or, if the project was already imported without env vars, go to **Deployments → ⋯ → Redeploy** after adding them).
2. Every subsequent `git push origin main` triggers an automatic production deploy; PRs get preview deployments.

To deploy from the CLI instead:

```bash
npm i -g vercel
vercel          # preview deployment
vercel --prod   # production
```

## 6. Post-deploy checklist

- [ ] Site loads at the `*.vercel.app` URL (or your custom domain: **Settings → Domains**)
- [ ] Login / signup works (check `AUTH_URL` and OAuth callback URLs match the live domain)
- [ ] File upload works (R2 keys + `R2_PUBLIC_URL` are for the production bucket) **with a file over ~1 MB** — small files pass even when the size ceiling is wrong, so a 50 KB test proves nothing
- [ ] Password-reset / verification emails send and use `APP_URL` in their links
- [ ] Resend webhook points at `https://your-app.vercel.app/api/webhooks/resend`
- [ ] Admin panel is reachable only for your admin emails
- [ ] `robots.txt` and `sitemap.xml` reflect the production domain
- [ ] TLS still negotiates hybrid post-quantum key exchange and serves a valid certificate — re-run the checks below after every deploy and after pointing a custom domain at the app

### Checking TLS (post-quantum) and the certificate

Paste the actual hostname into `DOMAIN` (the `*.vercel.app` URL or your custom domain).
The `X25519MLKEM768` probe needs **OpenSSL 3.5+** — check with `openssl version`. On an older
client the group is unknown and the handshake fails before reaching the server; that's a
local tool limitation, not a TLS problem on the site (browsers negotiate it on their own).

```bash
DOMAIN=student-hub-uet.vercel.app   # replace with the deployed / custom domain

# 1. Hybrid post-quantum key exchange.
#    Expect: "Negotiated TLS1.3 group: X25519MLKEM768"
openssl s_client -connect "$DOMAIN:443" -servername "$DOMAIN" -tls1_3 -groups X25519MLKEM768 </dev/null 2>&1 \
  | grep -Ei "Negotiated TLS1.3 group|Cipher is|Peer signature"

# 2. Certificate issuer, subject, expiry and key type.
#    Expect: issuer=<your CA>, subject=CN=$DOMAIN, notAfter in the future
openssl s_client -connect "$DOMAIN:443" -servername "$DOMAIN" </dev/null 2>/dev/null \
  | openssl x509 -noout -issuer -subject -enddate -text \
  | grep -E "issuer=|subject=|notAfter|Public Key Algorithm|Public-Key|Signature Algorithm"
```

What the output should say:

| Line | Expected |
|---|---|
| `Negotiated TLS1.3 group` | `X25519MLKEM768` — hybrid X25519 + ML-KEM-768 (falls back to `X25519` only for clients without ML-KEM) |
| `Cipher is` | `TLS_AES_128_GCM_SHA256`, `TLS_AES_256_GCM_SHA384` or `TLS_CHACHA20_POLY1305_SHA256` |
| `issuer=` | `Google Trust Services` on a Vercel-managed cert, your own CA for an uploaded certificate |
| `subject=` | `CN=*.vercel.app` for the Vercel URL, `CN=<your domain>` for a custom domain |
| `Public Key Algorithm` | `rsaEncryption` / `Public-Key: (2048 bit)` until a Vercel cert renews to `id-ecPublicKey` / `Public-Key: (384 bit)` (ECDSA P-384); a P-384 certificate is only guaranteed if you install one yourself |
| `notAfter` | Always in the future — Vercel renews managed certificates automatically |

Notes:

- **These are edge/CA settings, not app code.** The Next.js app never configures TLS; Vercel's
  edge terminates HTTPS. Vercel offers `X25519MLKEM768` by default and rotates managed
  certificates to ECDSA P-384 as they renew — nothing to set in this repo.
- **Custom domain:** after adding it under **Settings → Domains**, run both commands against
  the custom hostname — it gets its own certificate. Let's Encrypt (Vercel's default issuer)
  only issues ECDSA P-256, so a P-384 key means a commercial CA or your own PKI uploaded as a
  custom certificate.
- **Self-hosted / another TLS terminator** (nginx, Cloudflare, a load balancer): enable the
  hybrid group on the terminator, e.g. nginx `ssl_ecdh_curve X25519MLKEM768:X25519:P-256;`
  (OpenSSL 3.5+), and install a P-384 ECDSA certificate there.

## 7. Raising the file size ceiling

The upload path is browser → `/api/upload` (a Vercel Function) → R2, so it is
bounded by Vercel's 4.5 MB Function body limit (and `/api/download` is bounded
by the same limit on responses). `MAX_FILE_SIZE` in `lib/uploads.ts` is set to
4 MB so that every file the site accepts can also be downloaded back.

To genuinely support larger files you have to take the bytes off the Function
path in **both** directions:

1. **Upload** — issue a presigned PUT URL from a route handler and have the
   browser PUT straight to R2 (`@aws-sdk/s3-request-presigner`). No bytes
   through the Function, so no body limit. This needs a one-time bucket CORS
   rule allowing `PUT` from the site's origin, otherwise the browser blocks the
   request before it is sent (the local `.env.local` bucket currently sends no
   CORS headers at all).
2. **Download** — return a redirect to the public object URL instead of
   streaming the body through `/api/download`, so the response size stops
   mattering.

Then raise `MAX_FILE_SIZE` and the copy in `app/upload/UploadForm.tsx` (which
reads the constant) to the new value.

## 8. Troubleshooting

| Symptom | Likely fix |
|---|---|
| 500 on every page / "DATABASE_URL missing" | Env var not set in the *Production* scope — set it and redeploy |
| "too many connections" errors under load | `DATABASE_URL` is using the direct Neon endpoint — switch to the **pooled** (`-pooler`) connection string (see step 2) |
| Login redirects loop | `AUTH_URL` doesn't match the actual production URL |
| OAuth "redirect_uri mismatch" | Callback URL in the OAuth app doesn't match the live domain |
| Uploads fail with "Upload failed" and the file is large | Vercel caps a Function's request body at 4.5 MB — files over `MAX_FILE_SIZE` (`lib/uploads.ts`, currently 4 MB) are rejected at the edge. Lower the file size, or see *Raising the file size ceiling* below |
| Uploads fail for every file | R2 credentials/bucket wrong, or `R2_PUBLIC_URL` not public |
| Downloads fail or truncate on big files | Same 4.5 MB ceiling on Function *responses* — `/api/download` streams through a Function |
| Emails not sending | `RESEND_API_KEY` missing or `EMAIL_FROM` domain not verified in Resend |
