# Infrastructure map

**What exists, where it lives, and which credential opens it.** This is the
"where is everything" reference. For *how to operate* it — deploying, rolling
back, restoring — see [`deploy/README.md`](../deploy/README.md). For *why* the
architecture is shaped this way, see
[`project-plan/PRODUCTION_OVH_R2_PLAN.md`](../project-plan/PRODUCTION_OVH_R2_PLAN.md).

> This file contains **no secret values** and must never contain any. It records
> where each secret lives so it can be found and rotated, nothing more.

---

## Live since 2026-07-20

First production deploy: workflow run `29781571948`, both images at `:latest`.

Verified at go-live:

| Check | Result |
|---|---|
| `https://lordsofholdfast.com` + `www` | 200, valid TLS via Cloudflare → Caddy → Let's Encrypt |
| `/api/health/ready` | `{"status":"ok","database":"up"}` |
| Least-privilege DB account | `database: up` proves `lords_app` authenticated on a real first boot |
| `/api/docs` | 404 — Swagger correctly gated out of production |
| SPA | served, `<title>Lords Regiment Dashboard</title>` |

**Not yet verified** (see [Open items](#open-items)): a real avatar upload
round-trip.

Backups and restore **were** verified against real R2 on 2026-07-27 — see
[Open items](#open-items) for what that took, and `deploy/README.md` for the
seven nights of silent failure that preceded it.

---

## The systems

| System | What it does | Credential lives in | Cost |
|---|---|---|---|
| **OVH VPS-1** | Runs everything: API, SPA, MySQL, Caddy | SSH key `~/.ssh/lords_ovh_deploy` (your laptop) | ~$4.54/mo |
| **Cloudflare DNS + CDN** | DNS, TLS termination at the edge, WAF, caching | Your Cloudflare account | Free |
| **Cloudflare R2 — `lords-media`** | User uploads: avatars, banners, rank/medal icons, gallery | `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` in `~/lords/.env` on the box | ~$0 (free tier) |
| **Cloudflare R2 — `lords-backups`** | Nightly database dumps | `~/.config/rclone/rclone.conf` on the box | ~$0 |
| **GHCR** | Private container images `lords-api`, `lords-web` | `~/.docker/config.json` on the box (PAT with `read:packages`) | Free |
| **GitHub Actions** | Builds images on merge; deploys on manual trigger | `DEPLOY_SSH_KEY`, `DEPLOY_HOST`, `DEPLOY_KNOWN_HOSTS` in the `production` environment | Free |
| **Discord** | Identity provider (OAuth2) + the Quartermaster bot | `DISCORD_CLIENT_SECRET`, `DISCORD_BOT_TOKEN` in `~/lords/.env` | Free |
| **Game server host** | Runs the Holdfast server on a Pterodactyl panel; the dashboard starts, stops, restarts and reinstalls it, and reads its config files. It changes them only while `GAME_PANEL_CONFIG_WRITES=true`. The game itself publishes how many players are on it, at `GAME_SERVER_METRICS_URL` | `GAME_PANEL_API_KEY` in `~/lords/.env` | Billed by the host |

**Host:** OVH VPS-1 · Debian 13 · 2 vCore / 4 GB / 40 GB NVMe
**Access:** `ssh ovh-lords` (user `deploy`; root login and password auth disabled)

The origin's IP is not recorded here, for the same reason no secret value is:
this file says *where* to find things. It is in the operator's `~/.ssh/config`
and in the `DEPLOY_HOST` secret of the `production` environment. See
[`deploy/README.md`](../deploy/README.md) for why that is hygiene rather than a
control — the origin refuses non-Cloudflare TLS handshakes regardless.

---

## Request paths

**A page load**

```
browser → Cloudflare (TLS, cache, WAF)
        → Caddy :443 on the VPS (origin TLS, CSP, security headers)
        → www.…            → 301 to the apex   (one canonical hostname)
        → /sitemap.xml     → api:3000  → /api/sitemap.xml
        → /gallery/*       → api:3000  → /api/share/*   ] crawler
        → /u/*, /roster*   → api:3000  → /api/seo/*     ] User-Agents only
        → /api/*           → api:3000     (NestJS)
        → /*               → web:80       (nginx serving the Angular build)
```

Single origin by design. The SPA's `apiBaseUrl` is the relative string `/api`,
so the build is host-agnostic, there is no CORS, and the OAuth callback lands
same-site. **Do not split the API onto an `api.` subdomain** — it would break
the current auth model for no gain.

The two crawler rows match on `User-Agent` and send only known bots to a
server-rendered shell: `/api/share/*` for per-item Open Graph cards (T-0197),
`/api/seo/*` for the public roster and member profiles (T-0215). Everyone else
gets the SPA. This is **dynamic rendering, not cloaking** — both shells are built
from the same services and the same public-exclusion predicate the signed-out app
reads through, so a crawler sees exactly the facts a human sees, plus honest
status codes the SPA's catch-all route cannot produce. ⚠️ These responses vary on
`User-Agent` on paths nothing caches today; if a Cloudflare cache rule is ever
added for `/gallery/*`, `/roster` or `/u/*`, they need `Vary: User-Agent` or
humans start receiving the crawler shell.

**`robots.txt` is static; `sitemap.xml` is not.** robots.txt belongs in the
frontend repo's `public/` directory and ships inside the `web` image, served by
nginx like any other asset — *it does not exist yet*. The sitemap has to
enumerate every public profile from live data, so it is generated by the API and
Caddy carries an explicit `handle /sitemap.xml` block for it; without that block
the path falls into the SPA fallback and returns `index.html` at 200 `text/html`,
an invalid sitemap that Search Console rejects without explaining why.

**An image upload**

```
browser → API: "give me a presigned PUT"
        → API signs against  <ACCOUNT_ID>.r2.cloudflarestorage.com
        → browser PUTs DIRECTLY to that host (never through the VPS)
        → later reads come from  cdn.lordsofholdfast.com
```

Two different hosts, and they are **not interchangeable**. Presigned URLs work
only against `r2.cloudflarestorage.com`; public reads only work through the
custom domain. `S3_ENDPOINT` signs, `S3_PUBLIC_BASE_URL` serves. Getting these
backwards produces images that upload fine and then 401 forever, with nothing in
the API logs.

**A deploy**

```
merge to main → GitHub Actions builds + pushes to GHCR   (nothing live changes)
manual run    → Actions → Deploy to production
              → ssh deploy@vps  (key is bound to a forced command)
              → lords-deploy: flock → pin tags in .env → pull → up -d → poll ready
```

**Images only.** `lords-deploy` cannot write the `Caddyfile`, the compose files
or `.env` — nothing in its allowlist can. Every edge change above (the crawler
rewrite, `/sitemap.xml`, the www→apex 301) is an out-of-band `scp` plus
`up -d caddy`, and shipping the code without it changes nothing a crawler sees.
See [`deploy/README.md`](../deploy/README.md) ("Edge config is hand-synced").

**A backup**

```
03:30 UTC (systemd USER timer)
  → mysqldump --single-transaction --quick   (inside the db container)
  → zstd
  → rclone → r2:lords-backups
  → heartbeat ping (success path only)
```

**A Discord message**

```
app mutation → DiscordSyncService.enqueue*   (best-effort, post-commit, never throws)
             → row in discord_sync_jobs      (the outbox; MySQL `json` payload)
             → DiscordSyncWorker drains every 3s
             → DiscordGateway (discord.js Client in the API process)
             → bot posts as the Lord Adjutant bot
             → outcome recorded on bot_operations
```

**There is no webhook anywhere.** Every outbound message leaves through the bot
— `sendChannelMessage` for a channel post, `sendDirectMessage` for a DM — so a
single bot token is the only Discord write credential, and every message is
retried, rate-limited and audited by the same outbox. The webhooks that
`src/game-server/` mentions belong to the game: they are settings inside its config
files, and the game server posts to them, not this API.

**A change to a game server config**

```
browser → API: "put this saved version on the server"
        → the version is in MySQL first, encrypted
        → API → hosting panel (HTTPS, GAME_PANEL_API_KEY) → game server's disk
        → API reads the file back and compares every byte
```

Refused while `GAME_PANEL_CONFIG_WRITES` is not `true`. A config takes effect when the
game server starts the next time, never by itself.

**How many players are online**

```
browser → API: /api/game-server/players     (every 30 s while somebody who is signed in
                                             looks at the page; guests get a 401)
        → API → the game's own figures      (plain HTTP, GAME_SERVER_METRICS_URL; every
                                             10 s at most, however many people ask)
        → two numbers, or null when the API doesn't know them
```

---

## Discord delivery matrix

Every row is one `enqueue*` method on `DiscordSyncService`, one for one. A
message is only queued when `discord_bot_settings.bot_enabled` is on **and** the
row's own channel/switch is set; otherwise the enqueue silently no-ops.

| Event | Channel setting | Delivery | Job type | Producing call site |
|---|---|---|---|---|
| Enlistment application submitted | `enlistment_channel_id` | channel embed | `application.submitted` | `applications.service.ts` → `enqueueApplicationSubmitted` |
| Application approved / declined / held | — (DM) | DM embed | `application.decision` | `applications.service.ts` `enqueueDecisionDm` → `enqueueApplicationDecision` |
| Gallery submission declined | — (DM) | DM embed | `application.decision` | `gallery.service.ts` `enqueueDeclineDm` → `enqueueGalleryDecision` |
| Event created | `event_announcement_channel_id` | channel embed | `announce` | `events.service.ts` `create` → `enqueueEventAnnounce` |
| Event lead-time reminder | `event_announcement_channel_id` | channel embed | `event.reminder` | `event-reminder.scheduler.ts` sweep → `enqueueEventReminder` |
| Audit entry mirrored | `audit_log_channel_id` | channel embed | `audit.log` | `audit.service.ts` `mirrorToDiscord` → `enqueueAuditLog` |
| Member joined the guild — welcome | `welcome_channel_id` (optional), **falls back to a DM when unset**; nothing at all when `welcome_enabled` is off | channel embed *or* DM embed | `welcome` | `discord-onboarding.service.ts` → `enqueueWelcome` |
| Member joined the guild — role restore | — | role mutation (**additive**) | `role.sync` (or `member.ban_role`) | `discord-onboarding.service.ts` `restoreRoles` → `enqueueRoleGrant` |
| Application submitted — Applicant marker | — (the `Applicant` rank's role link) | role mutation | `role.assign` | `applications.service.ts` `submit` → `enqueueApplicantRole` |
| Application approved — enlistment | — (the `Applicant` rank's role link) | role mutation (**additive**) | `role.remove`, then `role.sync` | `applications.service.ts` `approve` → `enqueueApplicantRole` + `enqueueRoleGrant` |
| Rank changed | — | role mutation (**scoped: 2 ids**) | `role.scoped_sync` | `members.service.ts` `changeRank` → `enqueueScopedRoleSync` |
| Medal awarded / removed | — | role mutation (**scoped: 1 id**) | `role.scoped_sync` | `members.service.ts` `awardMedal` / `removeMedal` → `enqueueScopedRoleSync` |
| App role changed (Admin/Moderator/…) | — (`membership_role_id`) | role mutation (**scoped: 1 id**) | `role.scoped_sync` | `members.service.ts` `changeRole` → `enqueueMembershipRoleSync` |
| Derived from Discord | — | role mutation (scoped swap + **additive**) | `role.scoped_sync`, `role.sync` | `members.service.ts` `deriveFromDiscord` |
| Member banned in the app | — (`ban_role_id`) | role mutation | `member.ban_role` | `members.service.ts` `ban` → `enqueueMemberBanRole` ⚠️ owner-gated, default off |
| Rank/medal Discord role re-pointed | — | role mutation (bulk) | `role.relink_expand` → `role.relink_apply` | `ranks.service.ts` / `medals.service.ts` `fanOutRelink` → `enqueueRoleRelink` |
| Manual "resync roles" | — | role mutation (bulk, **destructive**) | `role.full_resync` per member | `POST /api/discord/resync` → `resyncAll` |

Notes:

- The five embed rows are composed in one place — `src/discord/embeds/` — and
  clamped to Discord's real embed limits before they are written to the outbox,
  so an over-long answer is shortened rather than becoming a job that fails on
  every retry forever.
- **How far each role job may reach is the load-bearing distinction (T-0209).**
  `role.scoped_sync` converges ONLY the ids listed in its payload — a rank change
  is two roles, a medal is one — so a mutation's blast radius is a property of
  the action rather than of the catalogue's size. `role.sync` is **additive**: it
  assigns what the roster says is owed and can never remove anything. Only
  `role.full_resync`, produced solely by the operator's Resync button, strips
  every managed role the roster cannot account for. `role.relink_apply` is a
  two-id scoped sync. The Applicant marker is the one `role.remove` with a
  producer of its own, because there is no roster state to reconcile it against.
- **No role is removed against an unread member.** When the gateway cannot list
  someone's current roles, every mode does the additive half and removes nothing
  — `fetchMember` returns null identically for "left the guild" and "Discord did
  not answer", so stripping on that signal purged members over transient
  failures.
- **Roles flow BOTH ways at enlistment, and only there.** Every other producer
  treats the roster as the record and Discord as the copy. An approval reads the
  applicant's guild roles FIRST (`discord-role-adoption.service.ts`) and writes
  the rank and medals they already wear onto the new member row, because a
  regiment that ran on Discord before it ran on this dashboard has that history
  recorded nowhere else. The sync queued moments later is additive (T-0209), so
  the carry-over is no longer the only thing standing between a veteran and
  losing every decoration the roster had not caught up with.
- An event's **server password is never announced**. It is gated behind an RSVP
  in the app, and the projection the announcement is built from has no field
  that could carry it.

---

## On the box

```
/home/deploy/
├── lords/                       the stack
│   ├── .env                     0600 — EVERY application secret
│   ├── backup.env               0600 — backup tuning + heartbeat URL
│   ├── docker-compose.yml       base (shared with dev)
│   ├── docker-compose.prod.yml  prod overlay
│   ├── Caddyfile                TLS, CSP, routing
│   ├── mysql/conf.d/tuning.cnf  MySQL sized for a shared 4 GB box
│   ├── mysql/init/              first-boot DB account creation
│   └── deploy/                  synced from this repo
├── bin/
│   ├── lords-deploy             the CI key's forced command
│   ├── lords-backup             run by the timer
│   ├── lords-restore-drill
│   └── rclone
└── .config/
    ├── rclone/rclone.conf       0600 — R2 backup credentials
    └── systemd/user/            lords-backup.{service,timer}
```

**Nothing here needs root.** The `deploy` account owns the docker socket and
`loginctl enable-linger deploy` is set, which is why backups are a systemd
*user* timer rather than a system one. The only root-owned parts of the box are
the Phase 3 basics installed by hand: docker, ufw, sshd hardening, the 2 GB
swapfile, unattended-upgrades (auto-reboot 04:30) and qemu-guest-agent.

`sudo` on the box **requires a password** — don't plan automation that needs it.

### Containers

| Service | Image | Memory | Ports |
|---|---|---|---|
| `caddy` | `caddy:2.11.4` | 128m | **80, 443 — the only published ports** |
| `api` | `ghcr.io/amitoj02/lords-api` | 512m | none |
| `web` | `ghcr.io/amitoj02/lords-web` | none | none |
| `db` | `mysql:8.4` | 1g | none |
| `migrate` | `ghcr.io/amitoj02/lords-api` | — | one-shot, exits before `api` starts |

Only Caddy publishes ports, deliberately. Docker's port publishing writes DNAT
rules in the `nat` table, which are evaluated **before** ufw's INPUT chain — so
any `ports:` entry is reachable from the internet *even when ufw denies it*.
Adding one is equivalent to opening a firewall hole.

`api` is pinned to **one replica** and deploys are **stop-then-start, never
rolling**: the Discord gateway runs in-process, so two overlapping containers
would open two gateway connections on one bot token and deliver duplicate
welcome DMs and role grants to real members.

---

## Database accounts

Nothing that serves traffic connects as root.

| Account | Privileges | Used by |
|---|---|---|
| `lords_app` | `SELECT, INSERT, UPDATE, DELETE` on `lords_dashboard` | the long-lived API |
| `lords_migrate` | `ALL` on `lords_dashboard` | the one-shot `migrate` |
| `root` | everything | healthcheck and `mysqldump` only |

An RCE in the API cannot `DROP` a table, read `mysql.user`, or `GRANT` itself
anything.

> ⚠️ Created by `mysql/init/01-app-users.sh`, which MySQL runs **only when the
> data directory is empty**. Editing `APP_DB_PASSWORD` in `.env` afterwards does
> *not* change MySQL — rotation needs an explicit `ALTER USER`. See the runbook.

---

## Credential inventory

Where each secret lives, and what it can do if leaked. **No values here.**

| Secret | Location | Blast radius | Rotatable? |
|---|---|---|---|
| `ENCRYPTION_KEY` | `~/lords/.env` | Decrypts stored Discord tokens, event passwords and every version of the game server's config files, with the passwords and webhooks in them | ❌ **ONE-WAY DOOR** — see below |
| `JWT_SECRET` | `~/lords/.env` | Mint any session | ✅ everyone re-signs in |
| `DB_PASSWORD` (root) | `~/lords/.env` | Full DB | ✅ `ALTER USER` + `.env` |
| `APP_DB_PASSWORD` | `~/lords/.env` | DML on one schema | ✅ `ALTER USER` + `.env` |
| `MIGRATE_DB_PASSWORD` | `~/lords/.env` | DDL on one schema | ✅ same |
| `DISCORD_CLIENT_SECRET` | `~/lords/.env` | Impersonate the OAuth app | ✅ Discord portal |
| `DISCORD_BOT_TOKEN` | `~/lords/.env` | Act as the bot in the guild | ✅ Discord portal |
| `GAME_PANEL_API_KEY` | `~/lords/.env` | Everything its owner can do on the panel: power, files, reinstall | ✅ panel → Account → API |
| R2 media token | `~/lords/.env` | Read/write `lords-media` only | ✅ R2 dashboard |
| R2 backups token | `~/.config/rclone/rclone.conf` | Read/write `lords-backups` only | ✅ R2 dashboard |
| GHCR PAT | `~/.docker/config.json` | Pull private images | ✅ GitHub settings |
| CI deploy key | `~/.ssh/lords_ci_deploy` + GitHub secret | **Roll images only** — forced command | ✅ regenerate + re-add |
| Your SSH key | `~/.ssh/lords_ovh_deploy` (laptop) | Full box access as `deploy` | ✅ swap `authorized_keys` |

**`ENCRYPTION_KEY` cannot be rotated.** The transformer carries no key id or
version, so there is no way to decrypt existing ciphertext with a new key —
rotating it makes every stored Discord refresh token, event password and version
of the game server's config files permanently unreadable. The files on the game
server itself are not affected. Back it up somewhere you will still have in a year.
Making this rotatable is tracked as an open regression risk (T-0002#0).

### The CI deploy key is deliberately near-useless

Bound to a forced command in `authorized_keys`:

```
command="/home/deploy/bin/lords-deploy",no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-pty,restrict ssh-ed25519 AAAA... github-actions@lords-deploy
```

`$SSH_ORIGINAL_COMMAND` is **parsed against an allowlist, never executed**.
Verified: arbitrary commands, `.env` reads, shell requests, docker escapes,
`;`-injection via the tag and path traversal in the tag are all rejected.
A compromise of GitHub Actions can roll images and nothing else.

---

## What survives what

Knowing this is the difference between a clean guild switch and a confusing mess.

| Action | Database | R2 media | Certs | `.env` |
|---|---|---|---|---|
| `up -d` / redeploy | kept | kept | kept | kept |
| `down` | kept | kept | kept | kept |
| **`down -v`** | **destroyed** | kept | kept | kept |
| Rebuild the box | destroyed | kept | destroyed | destroyed |

Everything guild-coupled lives in the **database**: bot settings (channel and
role IDs), rank/medal `discordRoleName` + `linked` flags, members, identities,
applications. So `down -v` is the correct and complete way to switch Discord
guilds — but R2 objects survive it and become orphaned. Purge them separately:

```bash
rclone delete r2:lords-media       # only when intentionally resetting
```

---

## Open items

| Item | Status |
|---|---|
| Avatar upload round-trip (presign → CORS → PUT → cdn) | **unverified** — the most likely thing to break |
| Backups against real R2 | **verified 2026-07-27** — first object in `r2:lords-backups`. Every run from go-live to that date failed silently; see `deploy/README.md`. |
| Restore drill + recorded RTO | **verified 2026-07-27** — 31/31 tables, all row counts exact, **RTO 1–2s** |
| Better Stack heartbeat + `/api/health/ready` monitor | **not set up** — this is what let seven nights of failed backups go unnoticed |
| Legal pages (privacy policy, delete-my-account, retention job) | **required before public sign-in** — plan Phase 7 |
| Discord bot rollout into the 576-member guild | plan Phase 6, seven-step ladder, not started |
| Guild-membership gate | **built, shipped OFF** — see below |

### Guild membership: enforced, behind a switch that is off

Enforcement exists (T-0166–T-0169) but is gated on
`discord_bot_settings.guild_gate_enabled`, **default false**, flippable from the
Lord Adjutant panel in the admin settings. Until it is turned on, behaviour is
exactly as it was: access is governed by `member.role` → the capability matrix,
plus ban/suspend.

When it is on, a signed-in user who is not in the regiment guild is held on a
`/guild-required` screen. `GET /api/auth/guild-status` re-checks through the bot
behind a 15-minute TTL with in-flight collapse, and live `GuildMemberAdd` /
`GuildMemberRemove` handlers flip the stored verdict immediately. The service is
deliberately **not** wired into `JwtStrategy` or `SessionContextService`, so no
ordinary authenticated request pays for a Discord call.

**Do not turn it on until the bot is connected and verified against the real
guild.** Three things make that survivable if you do it anyway:

- `discord_identities.guild_checked_at IS NULL` means *never confirmed*, not
  *confirmed absent*, and resolves **fail-open** (`guildMember: true`,
  `degraded: true`). That is the state of every row in the live database today.
  Only a completed lookup or a live join/leave event ever writes the verdict
  pair, so a timeout can no longer masquerade as a negative — this is the trap
  this section used to warn about, and it is now closed.
- Anyone holding `manage_settings` is exempt **unconditionally**, so a bot or
  invite misconfiguration cannot lock the regiment out of the panel that would
  switch it back off.
- A gated user can still reach their own profile, account deletion (Discord's
  Developer ToS requires it), the legal pages and sign-out.
