# Deployment and operations

This page describes installing and running mailsift. Nothing is configured in a file: the server starts with a setup page, and every setting is made in the page and kept in its database. A deployment of 0.1 configured with a `.env` file is not migrated; start it with empty volumes and set it up in the browser. An upgrade from 0.2 or 0.3 keeps everything (see [Upgrading](#upgrading)).

- [Docker](#docker)
- [First start](#first-start)
- [Setup](#setup)
- [Reaching it from another computer](#reaching-it-from-another-computer)
- [Signing in](#signing-in)
- [Gmail and Outlook sign-in](#gmail-and-outlook-sign-in)
- [How saved settings are applied](#how-saved-settings-are-applied)
- [Backups and the encryption key](#backups-and-the-encryption-key)
- [Upgrading](#upgrading)
- [Building the image from source](#building-the-image-from-source)
- [Without Docker](#without-docker)
- [Commands](#commands)
- [Monitoring](#monitoring)
- [Recovery](#recovery)

## Docker

The repository's [`docker-compose.yml`](../../../raw/main/docker-compose.yml) runs the published image, and it is the only file needed: download it into a directory named `mailsift` ([Quick start](../README.md#quick-start) has the command) and run Compose there, without cloning the repository. The directory's name becomes the volumes' prefix, as in [Backups](#backups-and-the-encryption-key). The application reads no `.env` file and needs nothing edited before the first start; Compose itself does interpolate one variable from the environment or a `.env` file beside the compose file, `TRUSTED_PROXY` (default `false`), which only matters behind an HTTPS reverse proxy — see [Reaching it from another computer](#reaching-it-from-another-computer):

```bash
docker compose up -d
```

What it sets up:

- **The port**, published as `127.0.0.1:8410` only. The server itself can reach it and nothing else can; see [Reaching it from another computer](#reaching-it-from-another-computer).
- **Two named volumes.** `mailsift-data`, at `/app/data`, holds the SQLite database: the settings, the mailboxes with their passwords and OAuth records (encrypted), the triage records, and the agents with what each is granted (a token only as its SHA-256), their proposals and the ledger. `mailsift-secrets`, at `/app/secrets`, holds the 32-byte key those credentials are encrypted with (AES-256-GCM). See [Backups and the encryption key](#backups-and-the-encryption-key).
- **`restart: unless-stopped`** and **`init: true`**. Logs go to Docker's json-file driver, rotated at 10 MB, three files. **`stop_grace_period: 60s`**, because on a stop mailsift finishes the poll in progress first.

The container runs as uid `10001`. The image sets `MCP_BIND=0.0.0.0` and `MCP_PORT=8410` (so Docker's port forwarding reaches the service; Compose then publishes it on loopback only), `STATE_DB_PATH` and `MAILSIFT_KEY_FILE` (the database and the key, one in each volume), and `TZ=Asia/Shanghai`. The time zone is a setting like the others: Settings → Checking and digest → Time zone. Its command is the supervisor, `node dist/src/server.js`, which runs the service and starts it again when saved settings need a restart (see [How saved settings are applied](#how-saved-settings-are-applied)).

## First start

```bash
docker compose logs mailsift
```

The log shows a framed block:

```text
──────────────────────────────────────────────────────────────
 mailsift is waiting to be set up.

 Open http://127.0.0.1:8410/ on this machine.
 On a remote server, tunnel the port first from your computer:
   ssh -N -L 8410:127.0.0.1:8410 you@your-server

 One-time setup code: XXXX-XXXX-XXXX-XXXX
 (a new code is printed each time mailsift starts until it is used)
──────────────────────────────────────────────────────────────
```

On a remote server, run the `ssh` line on your own computer, with your login and the server's address, and leave it running; then open `http://127.0.0.1:8410/` on your computer. The code is sixteen characters in four groups. Case, dashes and spaces do not matter when you type it.

Until the code is used, every start prints a new one and the previous one stops working. A code lost with the log is therefore not a dead end: `docker compose restart mailsift` prints a fresh one.

The page opens on **Make this mailsift yours**. Enter the code, choose an administrator password of at least 10 characters, and press **Claim this server**. The code is then spent, and the browser is signed in.

## Setup

The page is then the setup, **Set mailsift up**: three steps, and only the first is required.

1. **Add a mailbox.** At least one that is ready: a password mailbox with its app password (**Test connection** signs in once and says how many folders it has), or a Gmail or Outlook mailbox signed in with OAuth (see [Gmail and Outlook sign-in](#gmail-and-outlook-sign-in)). The fields are described in [Configuration](configuration.md#mailboxes-and-folders).
2. **Choose a model.** Settings → AI model: a provider, a model and an API key; **Ask the model once** tries the values as typed. Without a model, mail is judged by your rules and keywords. See [Triage](triage.md#the-llm).
3. **Where to be told.** Settings → Notifications: a Feishu or Lark bot, a webhook of your own, or both; **Send a test notification** sends one with the values as typed. See [Configuration](configuration.md#outputs). The page can notify your phone by itself as well, once it runs (Settings → This device).

**Start mailsift** restarts the service into monitoring, the first check of your mailboxes begins, and the page opens on the inbox.

Before Start, nothing connects to a mailbox and nothing is polled; MCP answers `503` (`setup_required`), and an agent's call under `/v1` is refused with `SERVER_MISCONFIGURED`. Every place of the page is the setup until then, so an agent made before Start is made with the `agent` command (see [Commands](#commands)); it starts working when Start is pressed. Everything else (triage rules, checking and the digest, privacy, web mail, access, limits) is in Settings whenever you want it.

Once setup is finished, a server with no mailbox it can check (all switched off, or all waiting for sign-in) serves the page only, and Settings → System says that no mailbox is being checked.

## Reaching it from another computer

mailsift has no TLS of its own. It accepts passwords, setup codes, OAuth codes and agents' tokens only on a channel where they cannot cross a network in clear:

- **A loopback address.** The address in the browser is `localhost`, `127.0.0.1` or `[::1]`: the server itself, or your computer at the end of an SSH tunnel.
- **HTTPS.** TLS on the connection, or a reverse proxy that terminated TLS and says so with `X-Forwarded-Proto: https` (or `Forwarded: proto=https`) — with the caveat below: forwarded headers are believed only when `TRUSTED_PROXY=true`.

Anything else, such as plain `http://<public-ip>:8410/` on a port published beyond loopback, gets a 403 page that explains the tunnel and the proxy; `/mcp`, and a call that does not ask for a page (an agent's, under `/v1`), get a JSON 403 with `https_required`. The decision is made on the address the browser was pointed at (its `Host` and `Origin` headers), not on the connection's peer address, because behind Docker's port forwarding every peer is the bridge gateway. `/healthz` is exempt.

**An SSH tunnel** is enough for setup and for occasional use:

```bash
ssh -N -L 8410:127.0.0.1:8410 you@your-server
```

Then open `http://127.0.0.1:8410/` on your computer.

**An HTTPS reverse proxy** is the way to use it every day, from a phone or another computer. Run it on the same host, forward to `127.0.0.1:8410`, pass on the `Host` the browser asked for, and set `X-Forwarded-Proto`. Caddy does all of that by default, and obtains the certificate:

```caddy
mail.example.com {
    reverse_proxy 127.0.0.1:8410
}
```

With nginx:

```nginx
server {
    listen 443 ssl;
    server_name mail.example.com;
    # ssl_certificate and ssl_certificate_key as usual

    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 40m;          # letters with attachments

    location / {
        proxy_pass http://127.0.0.1:8410;
    }
    location /v1/events {              # the page's live updates: never buffered, long-lived
        proxy_pass http://127.0.0.1:8410;
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
    location /v1/send_mail {           # a send can wait minutes for the mail server
        proxy_pass http://127.0.0.1:8410;
        proxy_read_timeout 10m;
    }
}
```

`client_max_body_size 40m` covers the default attachment limit (a letter with 20 MiB of files is about 28 MB as a request); raise it to `48m` if you raise Settings → Web mail → Attachment limit per letter to its ceiling. Why each line matters is in [Behind a reverse proxy](web-view.md#behind-a-reverse-proxy).

With the proxy in place:

- Set `TRUSTED_PROXY=true` in the environment — in the compose file that is the `TRUSTED_PROXY` interpolation shown there (a shell variable or a `.env` beside the compose file), for a bare-metal install the service's environment. Without it, `X-Forwarded-*` headers are not trusted at all: the forwarded protocol is ignored, so the HTTPS gate above refuses requests that arrive through the proxy. Turn it on only when mailsift is reachable solely through that proxy (as it is with the compose file's loopback-only port) **and** the proxy strips or rewrites any `X-Forwarded-*` headers a client sends itself; if a client could set those headers directly, it could forge both the protocol and the client address they carry. It also makes the rate limits and the audit count each visitor rather than the proxy.
- Cookies are marked `Secure` automatically when a request comes over HTTPS. Settings → Access → More options → **Secure cookies** can make that Always or Never instead of Automatic.
- Browser notifications and installing the page as an app need HTTPS, or a localhost address.

Agents then reach `https://mail.example.com/mcp` and the operations under `https://mail.example.com/v1/`; see [Connecting it](agent-model.md#connecting-it).

## Signing in

The page is opened with the administrator password, on its sign-in form. A browser stays signed in for 30 days. The password is the owner's alone: no token opens the page, and an agent never uses the password. Agents present their own tokens to `/mcp` and `/v1`, and are made and stopped under Agents (see [Agents](agent-model.md)).

Settings → Password and sessions:

- **Change password** asks for the current one and signs out every other browser.
- **Sign out other browsers** ends every session but your own.

If the password is forgotten:

```bash
docker compose exec mailsift node dist/src/main.js --reset-admin
```

This clears the password and every browser session, and prints a new one-time setup code. Open the page, which asks for a setup code again (**Make this mailsift yours**), enter the code and choose a new password. Mailboxes, settings and agents are not touched: the agents go on working with their tokens meanwhile. If the password was reset because a credential may have leaked, give the agents new tokens as well (**Give it a new token** on each agent's page, or `agent <name>` at the server), or revoke them.

## Gmail and Outlook sign-in

Gmail and Outlook have switched off plain password sign-in to IMAP for most accounts, so their mailboxes sign in with OAuth, through an OAuth app you register once with Google or Microsoft. The other providers (QQ, 163, iCloud, Fastmail and the rest) keep using an app password or authorization code and need none of this.

Enter the app under Settings → **Gmail and Outlook sign-in**; the mailbox form points there for a Gmail or Outlook mailbox while there is none. Every mailbox of that provider then uses it. Two ways round it without an app at all are a personal Gmail account's app password (the **Gmail (app password)** preset, below) and forwarding Gmail into a mailbox that signs in with a password ([Forwarding between mailboxes](configuration.md#forwarding-between-mailboxes)).

The same steps as a walkthrough, with room for questions, are in the discussion [Gmail / Outlook OAuth sign-in](../../../discussions/99).

### Google

1. In Google Cloud Console, create a project.
2. Configure the OAuth consent screen with user type **External**, and add your own Gmail address as a test user.
3. Add the scope `https://mail.google.com/`, which IMAP needs. It is one of Google's restricted scopes; for an app only you use, the "unverified app" warning on the consent screen is expected, and you continue past it.
4. Under APIs & Services → Credentials, create an OAuth client ID of type **Desktop app**. A desktop client accepts `http://localhost` on any port without registering it.
5. Enter its client ID and client secret as **Google client ID** and **Google client secret**.
6. **Publish the consent screen** (In production) once it works. While it is in Testing, Google expires the sign-in every 7 days, which shows up as a "mailbox cannot be read" alert every week; the alert says so too.

A personal Gmail account with 2-step verification can skip all of this: create an app password in the Google account and use the **Gmail (app password)** preset. Google Workspace administrators usually switch app passwords off, which leaves OAuth.

### Microsoft

1. In the Microsoft Entra admin center, go to App registrations → New registration. Under supported account types, choose personal Microsoft accounts only, or any organisational directory plus personal accounts if work mailboxes should sign in too.
2. Under Authentication, add the platform **Mobile and desktop applications** with the redirect URI `http://localhost`, and turn on **Allow public client flows**. mailsift uses no client secret here, and without public client flows the token exchange is refused.
3. Under API permissions, add the delegated permissions `IMAP.AccessAsUser.All`, `SMTP.Send` (for sending, from the page or by an agent) and `offline_access`.
4. Enter the **Microsoft application (client) ID**. Leave the client secret empty. **Microsoft tenant** is `common` (personal and work accounts), `consumers` (personal accounts only), or your organisation's tenant ID.
5. Outlook.com keeps IMAP off by default, which is the usual reason a correct sign-in still fails: in Outlook on the web, Settings → Mail → Forwarding and IMAP → allow devices and apps to use IMAP.

Right after signing in, Outlook's IMAP sometimes answers `User is authenticated but not connected` before the first command. mailsift treats that as a passing failure and tries again; a line of it in the log at each connection is normal.

### Signing a mailbox in

Add the mailbox and press **Sign in with Google** (or **Microsoft**), which saves it first; a mailbox that is signed in offers **Sign in again**. The provider's page opens in a new tab. After you allow access:

- If the page is open at a loopback address (on the server, or through the SSH tunnel), the provider sends the browser straight back to `http://localhost:<port>/`, and the sign-in finishes by itself; the page says so when it opens.
- If the page is reached over HTTPS through a proxy, the provider sends the browser to `http://localhost:8765/`, which does not load. Copy that full address from the address bar, paste it into the mailbox form under **The address you landed on**, and press **Finish sign-in**.

The code in that address is exchanged by the server and works once; a sign-in left unfinished expires after 15 minutes. A Google desktop client accepts both addresses without registering them, and Microsoft's registered `http://localhost` covers them because Microsoft ignores the port of a localhost redirect.

Gmail's one scope covers reading and sending. Outlook asks for permission to send only while sending is on (Settings → Web mail → **Allow sending from the web view and MCP**); a mailbox signed in before that is marked "reads only" under Settings → Mailboxes, and **Sign in again** asks for it.

The sign-in records are encrypted in the database and refreshed automatically. Deleting a mailbox forgets its record. If the provider revokes access, the inbox says the mailbox is not answering (see [Web view](web-view.md#mailboxes-that-cannot-be-read)); sign in again from its entry under Settings → Mailboxes.

### Borrowing a public client ID

Desktop and mobile mail apps cannot keep a secret, so their OAuth client IDs are public and ship with the app. Any of them that asks for the scopes above could, technically, be entered here and used to sign in your own mailbox: you approve the access yourself and the tokens are yours alone. For Microsoft, the borrowed app must have `http://localhost` registered as a redirect; a Google desktop client always works. The consent screen then shows the other app's name and may list more than mailsift needs, so read it before you allow.

Registering your own takes about ten minutes, and is still the recommendation, because the cost of borrowing falls on the project you borrow from:

1. Your calls count against their app. Unusual volume, repeated sign-in failures or a provider's risk checks get **their** app throttled or suspended, for all of their real users, who never agreed to vouch for your server.
2. It usually breaks the provider's terms, and the intent with which the ID was published.
3. When they rotate or revoke the ID, your mailbox stops without warning, and there is no one to appeal to.
4. The consent records show their app's name, which makes it hard, months later, to audit what you granted to whom.

### From a terminal

A fallback exists for a browser that cannot reach the page at all. It uses the mailboxes and the OAuth app saved in Settings, prints the provider's address to open on any computer, and asks for the address the browser ends on. The setup helper is not part of the published image (it is a developer tool, not the running service), so run it from a source checkout against the same stored settings, not with `docker compose exec`:

```bash
npm run oauth -- --account you@gmail.com --manual
docker compose restart mailsift
```

Add `--send` for an Outlook mailbox that should send, and `--force` to sign in a mailbox that already has a record.

## How saved settings are applied

Each section of Settings has its own **Save**. Values are checked on the server, and nothing is saved unless every value passes; what it refuses is said under the section, with the reason. Secrets (API keys, webhook addresses, passwords) are never sent back to the page: a stored secret's field says only that one is stored, a value typed into it replaces it, and **Clear** removes it. The AI model and Notifications sections have test buttons, which use the values as typed, before they are saved.

Most settings are read when the service starts, so a save that changes what the running service uses restarts it. The poll in progress finishes, the service exits, and the supervisor (`node dist/src/server.js`, the image's command) starts it again at once; saves in quick succession restart once. The page says that mailsift restarts to use the new settings, and reads everything again once it is back. A save that changes nothing the service runs on, such as adding a Gmail mailbox that still waits for sign-in, does not restart it, and neither does a save of the agents' settings, which take effect at once. Nothing about the agents themselves needs a restart either: a new agent, a new token, a revoked one or a moved grant holds from the agent's next call.

The mailboxes are taken in place while mail is being checked. A mailbox added, changed, switched on or off, removed, or signed in to is in effect when the save returns, without a restart, and only its own connections change: its IDLE listeners and the reader's kept connection are closed and, unless it was removed, made again with its new settings. A mailbox that is new, whose server, sign-in or folders changed, or that was signed in to again is checked at once, on its own, rather than at the next poll; one saved with only another name, sender name or sending server keeps its connections. Every other mailbox keeps its connections. Two changes still restart the service, because they change how it runs: the first mailbox that can be checked, when none could and the service was serving the page alone, and the last one removed or switched off. A mailbox saved while a restart is already coming waits for that restart.

An agent granted `settings` (or `rules`) saves through the same layer, and its answer says the same in `applied`: `scheduled` (the restart is coming), `manual` (it has to be done by hand) or `none` (the change is in effect now, a mailbox taken in place included).

Started without the supervisor (`node dist/src/main.js` directly), mailsift cannot start itself again: the page says the change is saved and that mailsift has to be restarted by hand. Any exit other than a restart for settings, a crash included, is passed on to Docker's or systemd's restart policy.

## Backups and the encryption key

Back up both volumes, together:

- `mailsift-data` (`/app/data`): `mailsift.db`, the SQLite database. It holds the settings and the mailboxes, with their passwords and OAuth records encrypted, the triage records, the agents (their tokens only as SHA-256 digests), their proposals, the ledger, the audit and the notification subscriptions.
- `mailsift-secrets` (`/app/secrets`): `mailsift.key`, the key the settings and credentials are encrypted with.

Neither is of use without the other. A copy of the database alone carries no credential, and the key alone is 32 random bytes. Together they hold every mailbox credential, so keep the backup as safe as the mailboxes themselves. One way, with the service stopped so the database is quiet:

```bash
docker compose stop mailsift
docker run --rm -v mailsift_mailsift-data:/data -v mailsift_mailsift-secrets:/secrets -v "$PWD":/backup \
  alpine tar czf /backup/mailsift-backup.tgz /data /secrets
docker compose start mailsift
```

Compose prefixes the volume names with the project name, by default the name of the directory holding `docker-compose.yml`; `docker volume ls` shows them.

If the key is missing while the database holds encrypted settings, or a different key is present, mailsift refuses to start and the log says that the stored settings cannot be read. It never makes a new key over existing data, which would destroy every stored credential. Restore the key from the backup of `mailsift-secrets`. To start over instead, remove both volumes:

```bash
docker compose down -v
```

That deletes every setting, credential and triage record. Mail on the servers is not touched.

## Upgrading

```bash
docker compose pull && docker compose up -d
```

When running from a git checkout, pull the source as well so the compose file matches the release. Settings, credentials and records stay in the volumes. The compose file's `image:` line pins a release (written without the leading `v`); to move to another release, change that tag and run `docker compose pull` — a pinned tag is not re-pulled on its own. The Releases page lists them.

### From 0.3

An upgrade from 0.3 needs nothing more. 0.3 had three API tokens instead of agents; at the first start each token it kept is carried over, once, as an agent of its own, so that a client connected before the upgrade goes on working with exactly what it had:

| Token of 0.3 | Agent | Granted |
| --- | --- | --- |
| read (`MCP_TOKEN`) | `reader` | nothing: it reads (an observer) |
| write (`MCP_WRITE_TOKEN`) | `operator` | everything about mail, on (an operator) |
| admin (`MCP_ADMIN_TOKEN`) | `admin` | an operator's grants, and `settings` |

The log says which were carried over, and each agent's note says where it came from. A name that is already taken gets `-2`. Each token is carried over once, by its digest: an agent you later revoke, remove or give a new token is not made again from it. From then on they are agents like any other, to be moved and revoked under Agents. What 0.3's admin token could do besides the settings (make tokens, change the password, end browser sessions) is the owner's alone now, and so are the settings that decide who reaches mailsift and where what it holds goes: `admin` reads them, and changes the rest (see [The leash](agent-model.md#the-leash)).

The tokens themselves stay in the stored settings, where nothing reads them any more, so that a server rolled back to 0.3 finds the tokens its clients hold. Revoking one of these agents, or giving it a new token, removes its token from the stored settings too, so a rollback does not bring back a token you took away. A token set in the environment (`MCP_TOKEN` and the others in the compose file) is the environment's: remove it there. Agents made after the upgrade, and anything they were granted, do not exist for 0.3.

## Building the image from source

To build the checked-out source instead of pulling the image:

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

## Without Docker

mailsift needs Node 22.5 or newer.

```bash
npm ci
npm run build
npm start
```

`npm start` runs the supervisor, `dist/src/server.js`, and the setup block appears in the terminal. By default the service listens on `127.0.0.1:8410`, keeps its database in `data/mailsift.db` and the key in `data/mailsift.key`, relative to the working directory. Where it keeps its files and where it listens are the only things set outside the page: `STATE_DB_PATH` and `MAILSIFT_KEY_FILE` move the database and the key (the image puts them in separate volumes), and `MCP_BIND` and `MCP_PORT` move the listening address.

For a persistent install, use [deploy/mailsift.service](../deploy/mailsift.service), which runs `dist/src/server.js` under systemd. Set `WorkingDirectory` to the application directory and `ExecStart` to the absolute Node path (confirm it with `which node`), and run it as a dedicated low-privilege user that owns the directory (the unit's comments show how). It gives a stop 90 seconds, so the poll in progress can finish. Behind an HTTPS reverse proxy, a bare-metal install needs the same `TRUSTED_PROXY=true` in its environment as the compose file's interpolation — without it the forwarded protocol is not trusted and the HTTPS gate refuses proxied requests; only enable it when the proxy strips client-supplied `X-Forwarded-*` headers (see [Reaching it from another computer](#reaching-it-from-another-computer)).

```bash
sudo cp deploy/mailsift.service /etc/systemd/system/mailsift.service
sudo systemctl daemon-reload && sudo systemctl enable --now mailsift
journalctl -u mailsift -f
```

The journal shows the setup block. The commands below run as `node dist/src/main.js <flag>` from the application directory, as the service user.

## Commands

In Docker, run them in the running container:

```bash
docker compose exec mailsift node dist/src/main.js --check
```

| Flag | Does |
|---|---|
| `--reset-admin` | Clears the administrator password and every browser session, and prints a new one-time setup code. |
| `--check` | Reports on the stored configuration: each mailbox and whether it is signed in, the outputs, the model, the thresholds and the schedule. Exits with status `1` when a mailbox waits for sign-in. |
| `--healthcheck` | Asks the running service's `/healthz`; what the image's healthcheck runs. |
| `--once` | Polls once and exits, with status `2` if a mailbox could not be read. |
| `--dry-run` | Logs notifications instead of sending them, and sends no mail. With `--once`, for trying things by hand. |
| `--digest-now` | Sends the current digest at once. |
| `--recover` | Drops records an interrupted run left undecided and rewinds the folder cursors; see [Recovery](#recovery). |

Without a flag, `main.js` is the service itself; the supervisor runs it.

Given a command instead of a flag, `main.js` is the command line of the agents:

| Command | Does |
|---|---|
| `agent <name> [--role R] [--note "…"]` | Makes an agent, as an assistant unless `--role` says `operator`, `apprentice` or `observer`, and prints its token once, alone on the first line, with what it is granted on the lines after. For a name that exists it gives that agent a new token (the old one stops working) and keeps its grants unless `--role` is given; a revoked agent is put back to work that way. |
| `agent <name> --revoke` | Takes the agent's token away: it is refused from its next call. What it had taken is given back, and what it was asking for is withdrawn. |
| `agent <name> --forget` | Removes a revoked agent from the list; what it did stays in the ledger. |
| `agents` | Lists the agents, revoked ones included, with their role, when each was last seen and what each is granted. |
| `call <operation> [key=value …]` | Runs one operation through the running service's `/v1`, as the agent whose token is in `MAILSIFT_TOKEN`, at `MAILSIFT_URL` (`http://127.0.0.1:8410` by default), and prints the answer as JSON. A value that reads as JSON is taken as that. |
| `operations [detail=true]` | Lists the operations, with whether that agent may run each. |

`agent` and `agents` write to the database directly and need no token and no password: whoever can run a command on the machine is the owner. They are how the first agent is made on a server nobody has opened in a browser, and how an agent is stopped when the page cannot be reached. `call` and `operations` are a client like any other and need an agent's token; see [Agents](agent-model.md#the-command-line). In Docker:

```bash
docker compose exec mailsift node dist/src/main.js agent hermes --note "works the queue at night"
docker compose exec -e MAILSIFT_TOKEN=ms_... mailsift node dist/src/main.js call list_work wait=30
```

From a source checkout, `npm run check` is `--check`, and `npm run probe` signs in to each stored mailbox and lists its folders, their recent message counts, and whether the server supports IMAP IDLE (`npm run probe -- --account me@example.com` for one mailbox, `-- --no-counts` for a lighter look). The probe helper is not part of the published image, so in a Docker deployment run it from a checkout against the same stored settings rather than with `docker compose exec`.

## Monitoring

The image's healthcheck runs `node dist/src/main.js --healthcheck` every minute, which asks the service's `/healthz`. Waiting for setup counts as healthy, and so does a server with no mailbox to check. While mailboxes are being checked, it is unhealthy only when no check has finished for three poll intervals, after a 15-minute grace at start for a first check that takes long (a large backfill, say). `/healthz` needs no credential and answers `{status, mode, version, boot}`, where `mode` is `setup`, `idle` or `running`, with `lastPollAt` once a check has finished.

A healthy container does not prove that every mailbox, LLM call or notification output is healthy. The inbox names a mailbox that cannot be read, Settings → System has the details, and so do `health` and `recovery_status` for an agent (see [MCP](mcp.md#health-and-recovery)). mailsift alerts through the configured outputs when a mailbox or the LLM keeps failing; see [Configuration](configuration.md#alerts).

To notice when the host or the process stops, enter a monitor's address under Settings → Notifications → **Heartbeat URL** (`HEARTBEAT_PING_URL`). mailsift sends it a plain GET after each completed poll; the request carries no mail data, does not hold up a poll, and only the monitor's host is logged.

Logs are plain lines on stderr. Settings → Advanced → **Log level** sets the level. Credentials are redacted from lines mailsift writes, including OAuth tokens and client secrets, JWTs, authorization headers, and secrets in URLs and form bodies.

Metrics use OpenTelemetry and stay off until Settings → Advanced → **OpenTelemetry collector** is set. Metric attributes use low-cardinality values such as provider, outcome, channel, importance and decision source; they never include mailbox addresses, Message-IDs or subjects.

## Recovery

Triage state is stored in the same SQLite database (`data/mailsift.db`, in the `mailsift-data` volume). Messages are deduplicated by mailbox plus Message-ID.

If processing was interrupted and left records that were never decided, `--recover` drops them and clears the folder cursors, so the next poll fetches the last few days again (Settings → Checking and digest → More options → **Days looked back for a new mailbox**, 3 by default). Messages already handled are skipped by deduplication. With nothing interrupted it changes nothing.

```bash
docker compose stop mailsift
docker compose run --rm mailsift node dist/src/main.js --recover
docker compose start mailsift
```

Messages that cannot be processed become dead letters; see [MCP](mcp.md#health-and-recovery) for `list_dead_letters` and `retry_dead_letter`.
