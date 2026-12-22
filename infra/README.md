# Running Medusa and Chatwoot locally

For development only. These steps were worked out on macOS with Docker Desktop, and have not been repeated on a fresh clone.

**Needs:** Docker Desktop, Node.js 22.23.4 or later, and pnpm 10. Running both applications used about 2.3 GB of memory.

All `.env*` files except the examples are ignored by git.

## Chatwoot (http://localhost:3000)

```sh
cd infra/chatwoot
cp .env.example .env          # replace each "change-me", for example with: openssl rand -hex 32
docker compose up -d postgres redis --wait
docker compose run --rm rails bundle exec rails db:chatwoot_prepare
docker compose up -d
```

Create the test inbox, the agent bot, and a staff login:

```sh
printf 'CHATWOOT_STAFF_EMAIL=staff@example.com\nCHATWOOT_STAFF_PASSWORD=Aa1!%s\n' "$(openssl rand -hex 12)" > .env.staff
set -a; . ./.env.staff; set +a
docker compose exec -T -e CHATWOOT_STAFF_PASSWORD rails bundle exec rails runner - \
  < ../../scripts/stage0/chatwoot-setup.rb | grep '^CHATWOOT_' > .env.stage0
```

Sign in with the email and password in `.env.staff`.

## Medusa (http://localhost:9000, admin at /app)

The database runs in Docker, on port 5434. Medusa runs with Node.

```sh
cd infra/medusa
docker compose up -d --wait
cd app
cp .env.example .env          # replace the two secrets
pnpm install
npx medusa db:migrate         # creates the tables and the starter data
pnpm dev
```

Create an admin user, in another terminal:

```sh
cd infra/medusa
printf 'MEDUSA_ADMIN_EMAIL=admin@example.com\nMEDUSA_ADMIN_PASSWORD=%s\n' "$(openssl rand -hex 16)" > .env.admin
set -a; . ./.env.admin; set +a
cd app && npx medusa user -e "$MEDUSA_ADMIN_EMAIL" -p "$MEDUSA_ADMIN_PASSWORD"
```

## Checks

From the repository root, with both applications running:

```sh
set -a; . infra/medusa/.env.admin; . infra/chatwoot/.env.stage0; set +a
node scripts/stage0/medusa.mjs              # creates test orders
node scripts/stage0/chatwoot.mjs            # listens on port 4567
node scripts/stage0/chatwoot-delivery.mjs   # takes about a minute
```

## Stop

`docker compose stop` in `infra/chatwoot` and in `infra/medusa`, and Ctrl+C for `pnpm dev`. The data is kept.
