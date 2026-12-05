# 📑 cert-it

An app for issuing, hosting and verifying PDF certificates for courses and events, built and tested to be as lightweight
as possible.

Staff upload a base PDF per course, place dynamic fields visually, import participants and issue certificates in bulk.

Each certificate gets a short, non-guessable code and a public page reached by its QR code, where anyone can check that
it's valid, download the PDF or add it to LinkedIn.

https://github.com/user-attachments/assets/4f9d577a-980b-464c-aa07-8c8d9377249b

## 💫 Features

### Courses and participants

- Courses with their own language and date format, and a switch for the public lookup.
- Participants added by hand or imported from CSV, with column mapping, a preview of errors and duplicates, and
  skip/update modes.

### Templates and fonts

- Visual editor ([pdfme Designer](https://pdfme.com/)) for name, date and QR fields, with font, size, color, alignment
  and auto-shrink for long names.
- Live preview with sample data or a real participant.
- Versioned templates: saving creates a new version, and certificates already issued can be regenerated onto it with the
  same codes.
- Fonts uploaded or imported from Google Fonts or Fontsource, stored locally. A missing-glyph check (accents, ñ) runs in
  the editor and before issuing.

### Certificates

- Issue one, a selection, or everyone without a certificate, as a background job with progress.
- Edit and regenerate, revoke with a reason and reinstate, or permanently delete (admins only).
- Download a course's certificates as a ZIP, or export their codes and URLs as CSV.

### Verifiable credentials

- Every certificate is also an [Open Badges 3.0](https://www.imsglobal.org/spec/ob/v3p0) credential, signed by the
  issuer (RS256 VC-JWT), so anyone can check it with the issuer's public key without trusting the certificate page.
- Holders download it from the certificate page, and each PDF carries it as an attached file. The course ZIP includes it
  next to each PDF.
- Revoking, reinstating or deleting a certificate shows up for offline verifiers through a
  signed [Bitstring Status List](https://www.w3.org/TR/vc-bitstring-status-list/).
- The issuer profile (`/issuer`), its public key and the status list are served from `base_url`, so the credentials
  verify as long as that address keeps answering.
  See [Moving to a new address](deploy/README.md#moving-to-a-new-address).

### Public pages

- A page per certificate (`/c/{code}`) showing the name, course, date and a clear Valid/Revoked status, with a preview,
  a download button for the PDF or the signed credential, an "Add to LinkedIn" link and Open Graph tags.
- A "Find my certificate" lookup by email and course, rate-limited and with a neutral answer when nothing matches.
- Spanish and English, accessible, and working under a strict CSP.

### Administration

- Admin, Editor and Viewer roles, checked on the server for every action.
- Rate-limited login, and an audit log of every change.
- Scheduled backups to any rclone remote (S3, Google Drive, Dropbox, etc.) with retention.

## 🚀 Deployment

You need a Linux server with Docker (with Compose) and an nginx that already handles TLS for your domain.

```bash
sudo mkdir -p /srv/cert-it/data /srv/cert-it/config
cd /srv/cert-it
sudo curl -fsSLo docker-compose.yml https://raw.githubusercontent.com/Amgelo563/cert-it/main/deploy/docker-compose.yml
sudo curl -fsSLo config/config.yml https://raw.githubusercontent.com/Amgelo563/cert-it/main/config.example.yml
sudo chown -R 1000:1000 data
# set site.base_url, site.org_name and admin.email in config/config.yml
docker compose up -d      # pulls ghcr.io/amgelo563/cert-it
docker compose logs app   # the first Admin's password is printed once, here
```

Then point nginx at `127.0.0.1:3000` with [`deploy/nginx/host.conf`](deploy/nginx/host.conf) (own host) or
[`deploy/nginx/path.conf`](deploy/nginx/path.conf) (a path of an existing site), and sign in at `{base_url}/admin/`.

The [deployment guide](deploy/README.md) covers the rest: other paths, ports and users, nginx serving the PDFs,
[backups and restoring](deploy/README.md#6-set-up-backups-optional), and
[moving to a new address](deploy/README.md#moving-to-a-new-address).

## 📊 Benchmark

`pnpm bench` issues 500 certificates through the real generator process while a small app keeps answering requests,
and fails if a target is missed. Results in Docker with `--cpus=1 --memory=256m` (2026-12-03):

| Measure                 | Typical base PDF (220 KB) | Large base PDF (2.9 MB) | Target               |
| ----------------------- | ------------------------- | ----------------------- | -------------------- |
| 500 certificates        | 52 s (105 ms each)        | 98 s (196 ms each)      | < 120 s              |
| Idle memory             | 27 MB                     | 26 MB                   | < 80 MB              |
| Peak memory (whole app) | 136 MB                    | 146 MB                  | < 256 MB             |
| Memory after the job    | 31 MB                     | 33 MB                   | within 15 MB of idle |

PDF generation runs in a child process that's only started while there are jobs, so an idle server holds
little more than the HTTP app. While generating, the app kept answering requests in 2 ms (median), 94 ms at worst.

```bash
pnpm bench                     # 500 certificates, base PDF
pnpm bench --base heavy        # large base PDF
pnpm bench --font <file.ttf>   # a large font for the name, e.g. CJK
```

## 💻 Development

Requires Node 24 and pnpm 12.

```bash
pnpm install      # install dependencies and the Git hooks
pnpm dev          # run the server, the admin panel and the public pages' scripts, with reload on changes
pnpm check        # format, lint and type check
pnpm fix          # fix formatting and lint issues
pnpm test         # run every package's tests
pnpm build        # build all packages
```

Public pages are served by the server itself, such as the seeded certificate at
http://localhost:3000/c/DEVA-AAAA-01. To run the server with your own `config/config.yml` instead, use
`pnpm --filter @cert-it/server dev:config` and set `CERT_IT_BASE_URL` to its `base_url` for the admin dev server.

To run the app behind an nginx set up like a real server (under `/certs/` with a strict CSP, and on its own host with
`X-Accel-Redirect`), see [`deploy/dev/compose.yml`](deploy/dev/compose.yml):

```bash
cd deploy/dev
docker compose up -d --build
bash check.sh
```
