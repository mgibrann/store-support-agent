# Running locally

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

## Support agent (port 4567), approval page (http://localhost:4600), and demo shop (http://localhost:8000)

With both applications running, from the repository root:

```sh
pnpm install
pnpm setup-env                # writes .env, and creates a secret API key in Medusa
pnpm seed                     # adds the region, products, customers, and orders, once
```

Add a [SumoPod API key](https://docs.sumopod.com/guides/ai/create-api-key), ideally with a credit limit, after `SUMOPOD_API_KEY=` in `.env`. Add yourself as staff, which prints a password once:

```sh
pnpm staff:add you@example.com
```

Then, in two terminals:

```sh
pnpm start                    # the agent and the approval page; needs the key
pnpm shop                     # the demo shop page
```

Open the shop page, sign in as one of the made-up customers, and ask about an order, or for a refund of a broken item from a delivered one. The request then waits on the approval page.

If `.env` is from before stage 2, run `pnpm setup-env` again. It adds the missing settings and keeps the others.

## Tests and checks of the agent

| Command | Needs | Does |
|---|---|---|
| `pnpm test` | The Postgres in `infra/medusa` | Unit and integration tests, with a scripted model |
| `pnpm typecheck` | Nothing | Checks types |
| `pnpm check:orders` | Medusa, seed data | A customer sees only their own orders |
| `pnpm e2e` | Both applications, seed data, and `pnpm start` not running | Talks to the chat widget as a visitor. Uses the model if a key is set, otherwise a stand-in. |
| `pnpm e2e:refunds` | As `pnpm e2e` | Three customers ask for a refund, staff approve, and two refunds meet a lost request or answer. Adds customers and orders to the store on every run. |
| `pnpm check:models` | The key | Calls each of the three models a few times, over two tool steps |

`scripts/stage1/with-medusa.sh <command>` starts Medusa for one command and stops it afterwards.

## Stage 0 checks

From the repository root, with both applications running:

```sh
set -a; . infra/medusa/.env.admin; . infra/chatwoot/.env.stage0; set +a
node scripts/stage0/medusa.mjs              # creates test orders
node scripts/stage0/chatwoot.mjs            # listens on port 4567
node scripts/stage0/chatwoot-delivery.mjs   # takes about a minute
```

## Stop

`docker compose stop` in `infra/chatwoot` and in `infra/medusa`, and Ctrl+C for `pnpm dev`, `pnpm start`, and `pnpm shop`. The data is kept.
