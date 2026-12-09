# Development

mailsift needs Node 22.5 or newer.

```bash
npm install
npm run dev        # run from source: the supervisor (src/server.ts) and the service, restarting on saved settings
npm run check      # report on the settings stored in the local database
npm test           # builds the page first, then runs the tests
npm run typecheck  # both projects: the server (tsconfig.json) and the page (web/tsconfig.json)
npm run build      # the server, the page (dist/web) and the skill (dist/skills)
npm run preview    # the page over fixture mail, with two agents at work
```

`npm run dev` keeps its database and key in `data/` (`STATE_DB_PATH` and `MAILSIFT_KEY_FILE` move them) and prints the first-run setup block in the terminal; open `http://127.0.0.1:8410/` and set it up as on a server. It does not reload on code changes; stop and start it. It serves the page from `dist/web`, so run `npm run build:web` after changing `web/`.

## The catalogue, the gate and the doors

Everything that can be asked of mailsift is an operation, defined once, in `src/ops/catalogue.ts` and the three families beside it (`src/ops/work.ts` for the queue and proposals, `src/ops/leash.ts` for the agents, `src/ops/page.ts` for what the page asks for): its name, its description, what it takes (a zod shape) and what it does. `src/ops/standing.ts` is the one table of which grant each operation needs, whether it reads or writes, and which are the owner's alone; a test holds the two together, so an operation that is not in the table does not ship. The model behind them is under `src/agents/`: grants and roles, who is calling, the agents and their tokens, the ledger, proposals, the first look, the wake, and the clock that ends holds and gives back what an agent kept too long.

`src/ops/gate.ts` runs every call, whoever asks and by which door: it checks what the caller stands on for the grant the call needs, keeps a call on Ask me as a proposal, refuses one on Off or one of the owner's, writes the ledger and the access audit, and leaves a verification code out of an answer to an agent that is not granted `codes`. It is the only place a call is let through, so no door can do more than another.

The doors are views of the catalogue through a transport, and define nothing of their own:

- `src/mcp.ts`: MCP, with the operations a caller may run or ask for as its tools, the resources, the prompts (`src/mcp-prompts.ts`) and the skill (`src/mcp-skills.ts`, serving `.agents/skills/mailsift/SKILL.md`).
- `src/api.ts`: the HTTP API, `POST /v1/<operation>`, with `/v1/events` and `/v1/attachment`.
- `src/cli.ts`: the command line, `call` and `operations` as a client of `/v1`, and `agent` and `agents`, the leash at the server's own keyboard.
- The page, which calls `/v1` and nothing else.

`src/listen.ts` is the one port: it holds every request to HTTPS or a loopback address and to a budget, finds out who is calling on `/mcp` from the token alone, and hands everything else to `src/site.ts`, which tells the owner (a browser signed in with the password, under `/auth`) from an agent (a bearer token) and serves the page's shell and `/v1`. The action layer the mail operations run is `src/web-actions.ts` and `src/web-mailbox.ts` (marking, filing, sending, reading live), and the settings layer is `src/admin-api.ts`; each check has its one implementation there.

A new operation is a definition in the catalogue and a line in `standing.ts`; every door has it from then on. Add it to the table in [docs/agent-model.md](agent-model.md#operations) too: `test/docs.test.ts` checks that every operation and every grant is named there.

## Settings

Every setting the page offers is listed once, in `src/settings-catalog.ts`: its key (the environment name the code has always read), section, type, limits, default and words in both languages, and whether it is `live`, read where it is used so that a save takes effect without a restart (the agents' three are). The settings store (`src/services/settings-store.ts`) keeps them encrypted in the database, and `src/bootstrap.ts` hands them to the rest of the code as `process.env` values and to `config.ts` as the mailboxes, before any other module loads. So a module reads its setting the way it always has; a new setting needs only its catalog entry, and the page draws its field from what `get_settings` says of it. Tests and one-off tools that never load `bootstrap.ts` can still set `MAIL_ACCOUNT_N` and the other names in the environment.

## Working on the page

The page is a Preact application in `web/`: `web/main.tsx` is the shell and its four places, `web/pages/` the places themselves, the reader and the composer, `web/ui/` what they share (a message as a list shows it, a proposal's card, the timeline's words), and `web/lib/` the state, the API client and the cleaning of a message's markup. `scripts/build-web.mjs` bundles it with esbuild into `dist/web`, which the server reads once and serves under names that carry a digest of the content (`npm run build:web`; `npm test` runs it first). It has its own `web/tsconfig.json`, and `npm run typecheck` checks it beside the server's.

Every word the page shows lives in `web/lib/strings.ts`, in English and Chinese side by side; the Chinese table is typed against the English one, so a key missing from either fails the typecheck. Mail markup is never inserted into the page: it is rebuilt from an allowlist into a sandboxed frame (`web/lib/clean.ts`), served with a policy of its own (`src/web-worker.ts`).

To work on the page without a mailbox, `npm run preview` (`npx tsx scripts/web-preview.ts`) serves it over a week of fixture mail at `http://127.0.0.1:8499/`, and rebuilds it as the files under `web/` change. There is no password: whoever opens it at a localhost address is the owner. Two agents are at work, `hermes` (an assistant) and `scout` (an apprentice), with their tokens printed at start, so that everything about agents has something to show: a message handed over with its reason, one an agent took, one inside its first look (for two minutes after the preview starts), a letter and a batch of filing waiting for your word, and a day of what they did. Nothing real is behind it: opening a message reads a made-up body (one of them hostile, to see the reader hold), actions move rows between pretend folders, sending goes nowhere (the console prints each letter as it would leave), and the assistant answers from a script. Two messages are put off, one until tomorrow morning and one whose reminder has come, and a reminder set in the page comes back on its minute, as in the service; a device that subscribed is told on the console instead.

| Flag | Does |
|---|---|
| `--port N` | Listen on another port. |
| `--no-agents` | Leave the two agents out, to see the page as it is before the first agent is made. |
| `--arrive N` | File a new message every N seconds, to watch the live line bring it in. |
| `--failing` | Leave one mailbox failing to sign in. |

Its refresh button files one more verification code each time it is pressed. Behind the stored mail is a made-up mailbox (`scripts/preview-mailbox.ts`): each pretend account has folders with counts (the Gmail one with nested labels), older mail to page through, a search (Gmail's over subject, sender and text, QQ's limited to subject and sender, as the real one is), and actions that move messages between its folders and refuse a live handle once its message has moved. The agents' tokens reach the preview's `/mcp` and `/v1` like any server's.

Regenerate the icon with `npx tsx scripts/icons.ts` after changing the mark.

## Releases

Pushing a `v*` tag runs the release workflow: the tests, an image for linux/amd64 and linux/arm64 published to GHCR under the version (and `latest`), and a GitHub Release with generated notes.
