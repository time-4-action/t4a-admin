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

1. records the image the `t4a-admin` container uses, also when it is stopped;
2. logs in to `ghcr.io` with the job's own `GITHUB_TOKEN` (valid only while the
   job runs; logged out again on exit, so the VM stores no registry
   credential), `docker compose pull t4a-admin` (three attempts) and `docker compose up -d`
   with `APP_IMAGE` exported to the new SHA. Between the two it waits, for at most 10 minutes, while a file
   `hold-deploy` exists in that directory: for a release that needs work on the server first;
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

## Moving from MongoDB to Postgres (once): t4a-chat and t4a-admin together

The apps do not read MongoDB any more. Each has a script that copies its own collections: this one the eight of
`scripts/copy-from-mongo`, t4a-chat's the conversations, usage, limits and settings. They move in one go,
because this app reads t4a-chat's database and sets the limits in it. **This is the full order for both**;
t4a-chat's `docs/deployment.md` explains its own parts.

The data is copied while the old apps run, and again after they have stopped. The new images are on the server
before the stop. So the apps are down only from step 9 to step 11 (chat) and step 12 (admin).

Keep to these, whatever happens:

- `previous-image` is written once, in step 4, and never again: later it would name the new image.
- No deploy by hand and no other merge in either repository from step 4 until both apps are checked. That
  includes dependency updates (in this repository #53).
- The old t4a-admin never runs next to the new t4a-chat: it would show old usage and set limits that t4a-chat
  does not see. So the way back is always for both.
- Never `--overwrite` while a new version runs: what people wrote in it would be lost. Both copies refuse it, up to
  3 minutes after that version last ran.

**Before** (users notice nothing)

1. On the server, create both databases. Put each printed `DATABASE_URL` into the app's `.env.local`, and
   admin's once more into its own as `CHAT_DATABASE_URL`, with `/t4a-chat` at the end instead of `/t4a-admin`.
   `MONGODB_URI` stays in both, for the copy and the way back.

   ```bash
   sh /srv/postgres/new-app-db.sh t4a-chat     # into /srv/chat/.env.local
   sh /srv/postgres/new-app-db.sh t4a-admin    # into /srv/admin/.env.local, twice
   ```
2. In both `/srv/chat` and `/srv/admin`: `cp docker-compose.yaml docker-compose.mongo.yaml`, then save the
   repository's `deploy/docker-compose.t4a.yaml` as `docker-compose.yaml`. It adds the `db` network and keeps
   `mongo`, so the new and the old image both run with it. The running containers do not notice.
3. In each repository, on the branch to be merged:

   ```bash
   npm ci && npm run build:copy && scp dist/copy-from-mongo.cjs t4a:/srv/chat/     # t4a-chat
   npm ci && npm run build:copy && scp dist/copy-from-mongo.cjs t4a:/srv/admin/    # t4a-admin
   ```
4. On the server, in a shell that stays open until the end. This writes down the images that run now; each line
   must show one image with a commit SHA. `copy` gives the script the two database addresses and nothing else
   from `.env.local`. (Two `--network` need Docker 25 or newer.)

   ```bash
   remember() { (
     cd /srv/$1 || exit 1
     [ -s previous-image ] || docker inspect --format '{{.Config.Image}}' $(docker compose ps -q $2) > previous-image
     cat previous-image
   ) }
   copy() { (
     cd /srv/$1 || exit 1; shift
     val() { sed -n "s/^$1=//p" .env.local | tail -n 1 | tr -d '\r' | sed -E "s/^(['\"])(.*)\1\$/\2/"; }
     MONGODB_URI=$(val MONGODB_URI) DATABASE_URL=$(val DATABASE_URL) \
       docker run --rm -l traefik.enable=false --network db --network mongo -e MONGODB_URI -e DATABASE_URL \
       -v "$PWD/copy-from-mongo.cjs:/tmp/copy.cjs:ro" "$(cat previous-image)" node /tmp/copy.cjs "$@"
     echo "$PWD: exit $?"
   ) }
   remember chat ai-agent-ui
   remember admin t4a-admin
   ```

**First copies** (both apps still run)

5. `copy chat --dry-run` and `copy admin --dry-run` do everything and write nothing. Read what they list: fields
   the apps do not know, missing or odd values, documents that cannot be stored. Those have to be corrected in
   MongoDB first.
6. The real ones. Each must end with `OK` and `exit 0`; the second run for t4a-chat shows that the one after the
   stop will be accepted.

   ```bash
   time copy chat; copy chat; time copy admin
   ```

   Note the times: steps 9 to 12 have to fit into the 10 minutes of the hold, and these two copies are the
   longest part. When they take more than 4 minutes together, stop here and raise the wait and
   `command_timeout` in both `deploy.yml` first.
7. t4a-chat's tables exist now. Give t4a-admin its rights on three of them; it must answer `GRANT` four times. This
   is done once: the later copies replace the rows, not the tables.

   ```bash
   (cd /srv/postgres && docker compose exec -T postgres psql -U postgres -d t4a-chat -v ON_ERROR_STOP=1) <<'EOF'
   GRANT CONNECT ON DATABASE "t4a-chat" TO "t4a-admin";
   GRANT USAGE ON SCHEMA public TO "t4a-admin";
   GRANT SELECT, DELETE ON conversations, user_usage TO "t4a-admin";
   GRANT SELECT, INSERT, UPDATE, DELETE ON user_limits TO "t4a-admin";
   EOF
   ```

**Both images waiting**

8. `touch /srv/chat/hold-deploy /srv/admin/hold-deploy`. Then merge both pull requests, each with a merge
   commit. CI checks, builds and pulls the images, and waits. Go on when this returns:

   ```bash
   CHAT=ghcr.io/time-4-action/t4a-chat-ui:<merge commit of t4a-chat>
   ADMIN=ghcr.io/time-4-action/t4a-admin:<merge commit of t4a-admin>
   until docker image inspect $CHAT $ADMIN >/dev/null 2>&1; do sleep 2; done; echo "both are here"
   ```

   CI waits 10 minutes, counted from the arrival of each image. When there is not enough of that left, let both
   runs end red (nothing was changed) and start them again with "Re-run failed jobs".

**The switch**

9. Stop both, so that nothing is written to MongoDB any more:

   ```bash
   (cd /srv/admin && docker compose stop t4a-admin) & (cd /srv/chat && docker compose stop ai-agent-ui) & wait
   ```
10. The final copies: `copy chat; copy admin`. Both must say `OK` with equal numbers on every line and `exit 0`.
    If not, and it can't be solved in a few minutes: "The way back", below.
11. Release t4a-chat. CI starts it within 5 seconds and checks it; the second line prints its merge commit.

    ```bash
    ready() { until curl -fs http://127.0.0.1:$1/healthz >/dev/null; do sleep 1; done; (cd /srv/$2 && docker compose exec -T $3 printenv APP_VERSION); }
    rm -f /srv/chat/hold-deploy; ready 3003 chat ai-agent-ui
    ```

    Check: log in, open an old conversation, send a message.
12. Release t4a-admin:

    ```bash
    rm -f /srv/admin/hold-deploy; ready 3005 admin t4a-admin
    ```

    Check: the preorder list, one campaign with its prices, one submission with its Metakocka order; the customer
    directory; a saved build; the AI dashboard and a user's conversations. Compare the preorder count with the
    copy's `preordersubmissions` line.

**When the hold runs out while the apps are stopped**, CI's run ends red and the app stays down. Start the new
version by hand, after the final copies ended with `OK` and `exit 0`, t4a-chat first. `ready` prints the merge
commit; the checks are those of steps 11 and 12.

```bash
(cd /srv/chat && rm -f hold-deploy && APP_IMAGE=$CHAT docker compose up -d ai-agent-ui); ready 3003 chat ai-agent-ui
(cd /srv/admin && rm -f hold-deploy && APP_IMAGE=$ADMIN docker compose up -d t4a-admin); ready 3005 admin t4a-admin
```

**When CI, a pull or a final copy fails after the stop** and it can't be solved in a few minutes: nothing starts
the apps again by itself. Start both old images by hand, with the commands of the way back. Before step 11
nothing is lost by that.

**The way back**, always for both apps:

```bash
touch /srv/chat/hold-deploy /srv/admin/hold-deploy
(cd /srv/chat && APP_IMAGE=$(cat previous-image) docker compose up -d ai-agent-ui)
(cd /srv/admin && APP_IMAGE=$(cat previous-image) docker compose up -d t4a-admin)
sleep 10; curl -fsS http://127.0.0.1:3003/healthz; curl -fsS http://127.0.0.1:3005/healthz
```

Never leave `APP_IMAGE` out here: without it Compose takes `:latest`, which is the new version. A deploy whose
health check fails goes back to the old image by itself, but only for its own app. After t4a-chat did that, do not
release t4a-admin; run the commands above. After t4a-admin did that, stop it at once
(`cd /srv/admin && docker compose stop t4a-admin`) and repair it, or take both back.

The copies do not change MongoDB, so it is as it was in step 9. What people wrote after that is only in Postgres
and does not come along, so decide early.

`main` still holds the new versions, and any merge or re-run would put them live again, with old data. So before
anything else is merged, revert the two merges (`git revert -m 1 <merge commit>`, through a pull request in each
repository). Keep both `hold-deploy` files until then and remove each just before its revert is merged.

To try again, revert the reverts on a branch and start at step 3. Delete both `previous-image` files before
step 4: the old code now runs from the images of the reverts. Every copy, the dry runs and the final ones too, now
needs `--overwrite` (`copy chat --overwrite`, `copy admin --overwrite`), because the apps have started on Postgres
before. Each refuses for 3 minutes after its new version last ran.

**After a registration that failed or got no answer**, for example after trouble with the database or Metakocka: the
order may be in Metakocka all the same. Wait 5 minutes, look in Metakocka for the preorder's `buyer_order` (it is on the
preorder's page, `T4A…`), then use "Register in Metakocka" there: it looks the order up first, and links it or creates
it. Do not unlock the preorder before that.

**Once it has proved itself**, remove `MONGODB_URI`, `copy-from-mongo.cjs`, `docker-compose.mongo.yaml`,
`previous-image` and the `mongo` network on the server, and here the copy script with its test, the `mongodb` and
`esbuild` packages, `build:copy`, the MongoDB service in CI and the `data_move` table (with a migration).
