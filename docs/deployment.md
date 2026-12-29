# Deployment

`.github/workflows/deploy.yml` (workflow `ci`) runs `check` → `deploy` → `verify`.

**check** runs on every pull request and every push to `main`: `npm ci`,
`npm run typecheck`, `npm test` (against a Postgres 18 service container) and
`npm run build`. A newer push to a pull request cancels its running check; runs
on `main` are queued, so pushes deploy strictly in order.

**deploy** runs only on `main` after a green check, one at a time. It builds the
image on GitHub Actions with the commit SHA baked in as `APP_VERSION`, pushes
`ghcr.io/time-4-action/t4a-admin:<sha>` and `:latest` to GitHub Container
Registry, then SSHes to the VM as `deploy` and, in
`/data/stack/apps/time-4-action/admin`:

1. records the image the running `t4a-admin` container uses;
2. logs in to `ghcr.io` with the job's own `GITHUB_TOKEN` (valid only while the
   job runs; logged out again on exit, so the VM stores no registry
   credential), `docker compose pull t4a-admin` (three attempts) and `docker compose up -d`
   with `APP_IMAGE` exported to the new SHA;
3. waits up to 60 s for `http://127.0.0.1:3005/healthz` to answer 200;
4. checks the container reports `APP_VERSION` equal to the commit SHA.

If 3 or 4 fails it prints the logs, rolls back to the recorded image and fails
the run. **verify** then requests `/healthz` on the public URL
(`https://admin.time-4-action.com`, override with the `PRODUCTION_URL`
repository variable).

`/healthz` is excluded from the auth proxy (`middleware.ts`) and does not touch
the database, so an outage of a running app never triggers a rollback. **Starting**
does need it: the server brings its schema up to date first (`instrumentation.ts`)
and exits when `DATABASE_URL` is missing or does not answer.

The deploy only swaps images. `.env.local` and `docker-compose.yaml` on the
server are edited by hand; the server copy of the compose file is
`deploy/docker-compose.yaml` (the root one is for local builds). To go back to
an older release, re-run that commit's workflow, or on the server:
`export APP_IMAGE=ghcr.io/time-4-action/t4a-admin:<sha> && docker compose up -d`
(a `docker login ghcr.io` first if the package is private).

## GitHub settings

The image lives in GHCR as `ghcr.io/time-4-action/t4a-admin`. Pushing and
pulling use the workflow's `GITHUB_TOKEN` (`packages: write` on the deploy job),
so there is no registry secret. The `org.opencontainers.image.source` label in
the Dockerfile links the package to this repository.

Organization secrets (shared with the other time-4-action repos on this VM):

| Secret                         | Value |
| ------------------------------ | ----- |
| `PROD_DEPLOY_HOST`                  | The VM's hostname or IP |
| `PROD_DEPLOY_SSH_KEY`               | Private key whose public half is in `deploy`'s `authorized_keys` |
| `PROD_DEPLOY_FINGERPRINT`           | `SHA256:…` from `ssh-keygen -lf /etc/ssh/ssh_host_ecdsa_key.pub` (the action prefers ECDSA; the ED25519 one fails with "host key fingerprint mismatch") |

Repository variables (baked into the client bundle at build time, replacing the
values `scripts/build.bat` reads from `.env.local`):
`NEXT_PUBLIC_AI_ROLE_NAME`,
`NEXT_PUBLIC_DEV_ROLE_NAME`, `NEXT_PUBLIC_EUR_USD_RATE`. Unset ones build empty,
as they do locally.

The SSH user is `deploy` unless the `DEPLOY_USER` repository variable names
another. It must be in the `docker` group, be able to write the server
directory, and have `curl`.

## Server setup (once)

The server's `docker-compose.yaml` must be `deploy/docker-compose.yaml`. A copy
with a `build:` section or a fixed `image:` tag ignores `APP_IMAGE`, so every
deploy would fail its `APP_VERSION` check and roll back. `.env.local` sits
beside it and holds the runtime secrets (`AUTH0_*`, `DATABASE_URL`, `CHAT_DATABASE_URL`, `MK_*`, …).

## Dependency updates

`.github/dependabot.yml` opens at most one grouped pull request per ecosystem a
month (npm minor + patch, GitHub Actions); each goes through `check` like any
other pull request. Major npm versions are left to a deliberate upgrade.

## Production on t4a (since 2026-11-06)

Production moved from t2 to t4a (Hetzner, `77.42.42.60`; time-4-action/t4a-infra, `servers/t4a`), together with
the other apps on the shared `t4a` MongoDB database (t4a-partner-portal-api, t4a-admin, t4a-chat-ui, t4a-mcp).
Where this document says `/data/stack/apps/time-4-action/admin` or nginx, that was t2.

- `/srv/admin` (owned by `deploy`) holds `docker-compose.yaml` (= `deploy/docker-compose.t4a.yaml` in this repo: Traefik labels,
  loopback port 3005 for the deploy's health check) and `.env.local`. Traefik (`/srv/edge`) routes `admin.time-4-action.com` and `b2b.time-4-action.com` (the B2B customer portal)
  here, behind Cloudflare.
- Postgres is t4a's shared one (`/srv/postgres`), reached over the external `db` network: `DATABASE_URL` is
  `postgres://t4a-admin:...@postgres:5432/t4a-admin`, `CHAT_DATABASE_URL` the same role on t4a-chat's database
  (see "Moving from MongoDB"). Until that move the data was in the shared MongoDB (`/srv/mongo`, database `t4a`).
- The deploy workflow now runs `cd` on `vars.DEPLOY_DIR` (the default stays t2's directory).
- The `production` environment overrides the organization's deploy secrets: `PROD_DEPLOY_HOST` (`77.42.42.60`),
  `PROD_DEPLOY_SSH_KEY` (the key `github-actions@t4a-admin-t4a`, public half in `/home/deploy/.ssh/authorized_keys`
  on t4a), `PROD_DEPLOY_FINGERPRINT` (t4a's **ECDSA** host key, `SHA256:2wkXWs0QETKFiXKXbxbJRASeNd9I6zigPKVQGBtwfTk`;
  the Ed25519 one fails with "host key fingerprint mismatch") and the variable `DEPLOY_DIR=/srv/admin`.
- The move: the four apps stopped on t2 at 14:38 UTC, `mongodump` of `t4a` restored on t4a (all 34 collections'
  counts equal, 31,838 documents), the same images started on t4a, then the DNS records (proxied CNAMEs to
  `production.time-4-action.com`, overriding the `*` wildcard that still points at t2). About 4 minutes down.
  The t2 containers are stopped, not removed. To go back: delete the DNS record(s), the four settings above,
  copy the `t4a` database back, then `docker compose start` on t2 (for all four apps together).

## Moving from MongoDB to Postgres (once)

The app does not read MongoDB any more; `scripts/copy-from-mongo` copies its eight
collections. AI usage, limits and conversations are t4a-chat's to move. Move both apps in
the same window: a limit set in one database is not seen by a chat app on the other.

**Before** (nothing changes for users)

1. On the server: `sh /srv/postgres/new-app-db.sh t4a-admin`. Put the printed `DATABASE_URL`
   into `/srv/admin/.env.local`. Keep `MONGODB_URI` there for the copy and the way back.
2. When t4a-chat's tables exist, give this app's role access to them (in t4a-chat's database):

   ```sql
   GRANT CONNECT ON DATABASE "<chat database>" TO "t4a-admin";
   GRANT USAGE ON SCHEMA public TO "t4a-admin";
   GRANT SELECT, DELETE ON conversations, user_usage TO "t4a-admin";
   GRANT SELECT, INSERT, UPDATE, DELETE ON user_limits TO "t4a-admin";
   ```

   and add `CHAT_DATABASE_URL` (the same user and password, t4a-chat's database name).
3. `npm run build:copy` in this repository and put `dist/copy-from-mongo.cjs` into `/srv/admin/`.
   It is one file and needs only Node.
4. A dry run. It does everything, checks included, and writes nothing:

   ```bash
   cd /srv/admin
   copy() { docker run --rm --network db --network mongo --env-file .env.local \
     -v "$PWD/copy-from-mongo.cjs:/copy.cjs:ro" node:20-alpine node /copy.cjs "$@"; }
   copy --dry-run; echo "exit $?"
   ```

   Read what it lists under each collection: fields the app does not know, missing or odd
   values, with the ids of the documents. A document that cannot be stored ends in
   `FAILED` and exit code 1; fix it in MongoDB first.

**Go-live** (admin and customer portal are down from step 1 to 4)

1. `cp docker-compose.yaml docker-compose.mongo.yaml`, then `docker compose stop t4a-admin`, so
   that no preorder is written to MongoDB any more.
2. `copy; echo "exit $?"` must say `OK`, with equal numbers on every line, and exit 0.
3. Replace `docker-compose.yaml` with `deploy/docker-compose.t4a.yaml` (network `db`).
4. Merge. The deploy starts the new version.
5. Check: `/healthz`; the preorder list, one campaign with its prices, one submission with its
   Metakocka order; the customer directory; a saved build; the AI dashboard. Compare the
   preorder count with the copy's `preordersubmissions` line.

Never run the copy again once people work on the new version: it would bring back what they
have deleted.

**Way back:** `docker compose stop t4a-admin`, put `docker-compose.mongo.yaml` back, and start the
previous image (`APP_IMAGE=ghcr.io/time-4-action/t4a-admin:<previous sha> docker compose up -d
t4a-admin`). The copy does not change MongoDB, so it is as it was at go-live. Preorders and
edits made since then are only in Postgres and have to be carried over by hand, so decide early.
