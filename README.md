# mailsift

mailsift watches all your IMAP mailboxes, spam folders included. It judges each new message with your own rules and an LLM, tells you of the ones that matter (on Feishu, through a webhook, or on your phone) and gathers the rest into a daily digest. It is run by agents and supervised by you: an agent you connect takes the first look at what matters, settles what needs nobody, files and answers mail as far as you let it, and hands you what needs a person, with its reason. You see everything it did, decide what it asks for, and can still do all of it yourself in mailsift's own mail client.

![The mailsift page on a desktop: the inbox on the left, with a fresh code and what two agents ask for, and an invoice open on the right while an agent has the first look at it](docs/images/web-desktop.png)

> mailsift reads your mail, and so does every agent you give a token. An agent acts on mail only as far as you grant it, cannot change what it is granted, and everything it does is recorded under its name with its reason. Classification can be wrong, and so can an agent: keep your provider's mailbox as the source of truth.

中文文档：[README.zh-CN.md](README.zh-CN.md)。

## Features

- **Every mailbox, spam included.** Any IMAP provider and any number of accounts, Gmail and Outlook through OAuth. Spam folders are found per provider and checked like the inbox.
- **Judged, not just filtered.** Your sender rules decide first; an LLM rates the rest critical, warning or info, with a one-line summary and the reason. Without an LLM, or while it fails, keyword rules keep mail moving.
- **Told when it matters.** Important mail reaches Feishu, your webhook or your phone as soon as mailsift sees it, within seconds with IMAP IDLE. The rest waits for one daily digest.
- **Codes at a glance.** A verification code is shown in the Feishu card and, in the page, as one large copy button. Codes and sign-in links never reach the LLM, and no agent sees one unless you allow it.
- **Agents work the mailbox.** Each agent has a token of its own and eight grants (work the queue, tidy, bin, send, hand to you, change rules, change settings, see codes), each set to Off, Ask me or On. On, what it does stands; Ask me, it waits for your word; Off, it is refused. A new agent starts as an assistant: it works the queue and tidies, and asks before it sends, bins or changes a rule.
- **The first look.** While an agent is at work, mail that matters is held for two minutes before you are told: the agent can settle it, take it to look into, or hand it to you at once with its reason. Codes are never held, and without an agent nothing is.
- **You hold the leash.** The inbox says in one sentence what needs you: what agents ask to do, approved, edited or turned down with a tap; what they handed over, and why; and the mail that matters. Activity is the record of who did what and why. Who the agents are and what each may do are yours alone.
- **A mail client of its own.** Read each message as it was sent, safely; mark it done, put it off, file it, answer or forward it, one or many at a time; open any folder or search the whole mailbox, live; ask a question across your mail. It installs to a phone's home screen and notifies you there.
- **Three ways in for an agent**: MCP at `/mcp`, the same operations over HTTP under `/v1`, and a command line. The server serves its own skill and a `work_the_queue` prompt, which tell an agent how to work the queue.
- **Says when it cannot see.** Alerts when a mailbox or the LLM keeps failing, and an optional heartbeat lets an outside monitor notice if mailsift itself stops.

## Quick start

You need Docker with Compose. There is nothing to clone and no configuration file to write: one file, [`docker-compose.yml`](docker-compose.yml), starts it, and everything is set up in the browser.

```bash
mkdir mailsift && cd mailsift
curl -fsSLO https://raw.githubusercontent.com/itswl/mailsift/main/docker-compose.yml
docker compose up -d
docker compose logs mailsift
```

The log shows the setup address and a one-time setup code. Open `http://127.0.0.1:8410/`, enter the code and choose an administrator password. Then add your mailboxes (**Test connection** checks each one and lists its folders), optionally an AI model and a Feishu bot or webhook, and press **Start mailsift**. Until then nothing connects to a mailbox.

On a remote server, open an SSH tunnel from your computer first and use the same address there:

```bash
ssh -N -L 8410:127.0.0.1:8410 you@your-server
```

The port is published on the server's loopback address only, and mailsift accepts passwords and tokens only from a local address or over HTTPS. For everyday use from a phone or another computer, put an HTTPS reverse proxy in front; see [Deployment](docs/deployment.md#reaching-it-from-another-computer).

Gmail and Outlook sign in with OAuth, through an OAuth app you register once with Google or Microsoft; see [Gmail and Outlook sign-in](docs/deployment.md#gmail-and-outlook-sign-in). A personal Gmail account can use an app password instead, or be forwarded into a mailbox that signs in with a password ([Forwarding between mailboxes](docs/configuration.md#forwarding-between-mailboxes)). Both are walked through step by step in the discussions [Gmail / Outlook OAuth sign-in](../../discussions/99) and [Mail forwarding](../../discussions/100).

## Agents

Open **Agents** in the page and press **Add agent**. Give it a name, choose how it starts (assistant, operator, apprentice or observer) and copy its token: it is shown once, with the three ways to connect it.

```bash
claude mcp add --transport http mailsift https://mail.example.com/mcp --header "Authorization: Bearer <token>"
curl -s https://mail.example.com/v1/list_work -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d '{}'
MAILSIFT_URL=https://mail.example.com MAILSIFT_TOKEN=<token> node dist/src/main.js call whoami
```

At the server's own keyboard, without a browser:

```bash
docker compose exec mailsift node dist/src/main.js agent hermes            # makes the agent and prints its token once
docker compose exec mailsift node dist/src/main.js agent hermes --revoke   # its token stops working
```

Then move each of its grants on its page, and write under **Instructions for agents** what you want of them, in your own words: every agent reads it first. Upgrading from 0.3, the read, write and admin tokens become the agents `reader`, `operator` and `admin`, and go on working. See [Agents](docs/agent-model.md).

## The page

Open the page and sign in with the administrator password. It has five places; a wide window shows them in a rail, and on a phone they are in the menu, with everything judged following the inbox on the same page.

- **Inbox**: what needs you, said first, in a sentence. A fresh code to copy; what agents ask to do, with Do it, Edit first and No; what they handed to you, with their reason; the mail that was judged to matter, each with a ring to tick it off or a swipe to put it off until later; and what agents have in hand.
- **Mail**: everything judged, by day, with filters and the search; ask a question across your mail; open any folder, read live; select several to act on at once. On a phone it is the next stretch of the inbox page, not a tab to switch to.
- **Activity**: what the agents, you and mailsift did, with the reasons, as a timeline.
- **Agents**: each agent's grants, moved between Off, Ask me and On; its wake address, a new token, Revoke; the instructions for agents, and how long the first look lasts.
- **Settings**: mailboxes, this device's notifications, the AI model, notifications, triage rules, checking and the daily digest, privacy, web mail, access, the password, and how the system stands. A change the running service depends on restarts it on its own; see [Configuration](docs/configuration.md).

Each message opens as it was sent: remote images wait until you ask, tracking pixels are dropped, and a link that goes somewhere other than it says is marked. Under it are how it was judged, who handed it over, what an agent asks to do with it, and its story.

<img src="docs/images/web-mobile.png" alt="The inbox on a phone: eight things need you, a fresh code to copy, and what two agents ask for: one to archive six messages, the other to send a reply, with its letter and its reason" width="340">

Notifications and installing to a home screen need HTTPS (or the page opened at localhost). More in [docs/web-view.md](docs/web-view.md).

## Everyday commands

```bash
docker compose logs -f                                              # follow the log
docker compose pull && docker compose up -d                         # upgrade to the current image
docker compose exec mailsift node dist/src/main.js --check          # report on the stored configuration
docker compose exec mailsift node dist/src/main.js agents           # list the agents and what each is granted
docker compose exec mailsift node dist/src/main.js --reset-admin    # forgot the administrator password
```

Every command and flag is in [docs/deployment.md](docs/deployment.md#commands).

## Documentation

- [Agents](docs/agent-model.md): who does what, making and connecting an agent, grants and roles, the leash, proposals, the first look, handing over, waking, the ledger, and every operation.
- [Configuration](docs/configuration.md): mailboxes and folders, outputs, push thresholds, your own rules, the digest, polling limits, IMAP IDLE, alerts, the agents' settings.
- [Triage](docs/triage.md): how mail is judged, the LLM and what it sees, two-stage triage, fallback, verification codes and sign-in links.
- [Web view](docs/web-view.md): the five places, reading and what keeps it safe, acting, writing, asking, notifications, the keyboard, and how the page is protected.
- [MCP](docs/mcp.md): connecting, tools by grant, resources, live handles, prompts, errors, attachments, safety clues, the audit.
- [Deployment and operations](docs/deployment.md): Docker, first start, remote access and HTTPS, signing in, Gmail and Outlook OAuth, backups, upgrades, systemd, commands, monitoring, recovery.
- [Troubleshooting](docs/troubleshooting.md)
- [Signal event v1](docs/signal-event-v1.md): the `signal` object in webhook payloads.
- [Development](docs/development.md)

## License

MIT
