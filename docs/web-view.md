# Web view

The page is served with the server at `http://127.0.0.1:8410/`, on the same port as the HTTP API and MCP. It also holds the first-run setup and Settings; see [Deployment](deployment.md#first-start) and [Configuration](configuration.md).

It is where you supervise the agents that work your mailbox, and a mail client of its own. It opens on what needs you, said in one sentence: what agents ask for, what they handed to you and why, and the mail that was judged to matter. Each message is shown as it was sent, with how it was judged and what was done to it, and you deal with it there. Everything the page shows and does is an operation of the same catalogue the agents call, under `/v1` (see [Agents](agent-model.md)): there is nothing the page can do that an agent could not be granted, and nothing an agent does that the page cannot show.

Compose publishes the port on the server's loopback address only, and mailsift takes a password or a token only from a localhost address or over HTTPS: on the server itself, through an SSH tunnel, or behind an HTTPS reverse proxy (see [Reaching it from another computer](deployment.md#reaching-it-from-another-computer)). Notifications, the installed app and offline opening need HTTPS or a localhost address.

- [Signing in](#signing-in)
- [The four places](#the-four-places)
- [What needs you](#what-needs-you)
- [Verification codes](#verification-codes)
- [What agents ask for](#what-agents-ask-for)
- [Later](#later)
- [Mail](#mail)
- [The whole mailbox](#the-whole-mailbox)
- [Reading a message](#reading-a-message)
- [The conversation, and your own mail](#the-conversation-and-your-own-mail)
- [Acting on a message](#acting-on-a-message)
- [Many at once](#many-at-once)
- [Correcting a judgement](#correcting-a-judgement)
- [Writing](#writing)
- [Asking](#asking)
- [Activity](#activity)
- [Agents](#agents)
- [Settings](#settings)
- [Live updates](#live-updates)
- [Notifications](#notifications)
- [Keyboard](#keyboard)
- [Mailboxes that cannot be read](#mailboxes-that-cannot-be-read)
- [Refreshing](#refreshing)
- [Appearance and language](#appearance-and-language)
- [Installing, and opening offline](#installing-and-opening-offline)
- [How the page is protected](#how-the-page-is-protected)
- [Behind a reverse proxy](#behind-a-reverse-proxy)

## Signing in

The page is yours alone. Sign in with the administrator password, the one chosen with the setup code; an agent never signs in here, it presents its own token to `/mcp` or `/v1`. The browser then holds an `HttpOnly` session cookie for 30 days. The cookie is a random session key, stored on the server only as a hash, never the password; changing the password, **Sign out other browsers** (both under Settings → Password and sessions) and `--reset-admin` end sessions. An installed app keeps its own cookies on iOS, so expect to sign in once inside it even if the browser is already signed in. The address after the `#` is kept while you sign in, so a link to a message, or the Latest code shortcut, opens on what it names.

On a server nobody has claimed, the page asks for the one-time setup code from the log and an administrator password of at least ten characters (**Make this mailsift yours**), and then for the setup itself; see [First start](deployment.md#first-start).

**Sign out** (in the rail, or the menu on a phone) ends this browser's session, and removes what this device kept of your mail: the copy of the inbox the page keeps for opening offline, the page's kept shell (see [Installing, and opening offline](#installing-and-opening-offline)), your drafts, and the senders whose images always load. The appearance and the language stay.

## The four places

The page has four places: **Inbox**, **Activity**, **Agents** and **Settings**. Everything judged is the inbox's own: the next stretch of its page, under the heading **Mail**.

- **Inbox** is what needs you, and is where the page opens. Under it, everything that was judged, by day, with the search, the folders of each mailbox read live, and the way to act on several messages at once.
- **Activity** is the ledger: what the agents, you and mailsift did, as a timeline.
- **Agents** is who works the mailbox and how far each may go: the leash.
- **Settings** is the rest: the mailboxes, this device's notifications, every section of settings, the password and the sessions, and how the system stands.

A window 1024 pixels wide or more has a rail on the left with the four places, **Write**, the appearance, the language, the list of keys and **Sign out**; the inbox's line in it counts what needs you. A narrower window and a phone have no rail: the menu at the top right holds the four places, the appearance and the language. Everything judged (**Mail**) follows what needs you on the same page under its own heading, on every screen; `g m` scrolls to it, and the folders are reached from its folder button. In every other place the bar at the top says how many things need you ("3 need you"), which goes back to the inbox. From 900 pixels a message opens beside the list it was opened from; on a phone it takes the screen, and closing it returns to the list where it was left.

Each place keeps its own address after the `#` (`#/agents/hermes`, `#/settings/device`), a message open over it adds `/m/` and its key, and the window and filters of the mail are in the inbox's address too (`#/?hours=72`), so a reload, a link or the back gesture comes back to what was on show. An address that led to the mail's page of its own (`#/mail`, `#/mail?hours=72`, `#/mail/m/<key>`) opens the inbox with what it asked for; the folders keep theirs (`#/mail/folders`). An old address that is not the page (`/settings`, `/signin`) goes to the page.

## What needs you

The inbox opens on a sentence: "All clear." or how many things need you, counting the mail in the queue and what agents ask for. Under it, a line says what makes that number up (how many were handed to you, how many wait for your word, how many were judged important), how much was judged in the last day, and when mail was last checked. The same number is the badge on the installed app's icon.

Below come, in this order, whatever there is of:

- **Fresh code**: verification codes that arrived in the last fifteen minutes (see [Verification codes](#verification-codes)).
- **Waiting for your word**: what agents ask to do (see [What agents ask for](#what-agents-ask-for)).
- **Handed to you**: messages an agent handed over, each with the agent's name and its reason above the summary (see [Handing over](agent-model.md#handing-over)).
- **Needs you**: the rest of the queue: mail that was judged to matter (critical, or notified) and that nobody has dealt with yet, a message whose reminder has come, and mail inside an agent's first look, marked "First look · tells you in …".
- **With agents**: what an agent took to look into, with who has it and until when. It asks nothing of you; it is listed so that you know.
- **Later** and **Done lately**, each with its count, folded until you open them.

The queue is listed newest first, by when each message came into it; the inbox shows the newest thirty, and the sentence counts all of it. When nothing needs you, the page says so, and on a server with no agent yet it offers to add one.

Each row in Handed to you and Needs you has a ring. Pressing it, or swiping the row to the right on a phone, marks the message done: it leaves the queue at once, and a toast offers Undo. Marking done also marks the message read in its mailbox, so "done" here is done there. Archiving, binning, answering and forwarding a message count as dealing with it too, and so does an agent settling it.

Answering a message from your phone's mail app, or any other client, counts as well. The poll reads each mailbox's Sent folder (see [The conversation, and your own mail](#the-conversation-and-your-own-mail)), and a reply found there takes the message it answers off the queue: the message it names in In-Reply-To (else the last of its References), in the same mailbox, that is in the queue or put off. A reply that went only to your own addresses does not count, as a forward to your own mailboxes does not. Your own decisions come first: a message you put back, put off, or whose reminder you moved or took away is taken off only by a reply written after that, never by one from before, and so is one an agent handed to you. A message judged warning or critical that arrives already answered (the reply was sent before mailsift saw the message) is stored as done and never notified, by any output or on any device; one that would have been notified is not listed in the digest either. So is a message answered while it waits for a verdict after an LLM outage or for a notification that could not be delivered yet, one you mark done while its notification waits, and one an agent settles inside its first look. Such a message says "not told: you had already dealt with it" under its judgement in the reader. It is listed under Done lately like anything else, so it can be put back, and comes back to the queue when it is, as a notified message would; the mail-action audit says `handled` by `sent-folder` when a reply did it. A notification delivered late, on a retry, marks the message notified as one delivered at once does. Each reply is held against the queue once: a message you put back is not taken off again by the same reply.

Done moves nothing and deletes nothing, and there is a way back after the toast is gone. **Done lately** lists what was dealt with in the last seven days (`DONE_LIST_DAYS`, see [Configuration](configuration.md)), the most recent 50 of them, whoever dealt with it, each with **Put back**; a message an agent settled says which agent, and its reason, under its summary. Older mail marked done is still in Mail with a longer window, and its ring, ticked, puts it back from there until `STATE_RETENTION_DAYS` removes it.

Verification codes and sign-in links never enter the queue by themselves, since they expire in minutes, and neither do mailsift's own health alerts or digests; one you put off comes back like anything else (see [Later](#later)). The queue starts on the day it was first used, so an upgrade does not present a month of old mail as unfinished, and it looks back at most thirty days.

A mailbox that cannot be read, and notifications that could not be delivered yet, are said above all of it (see [Mailboxes that cannot be read](#mailboxes-that-cannot-be-read)).

## Verification codes

A verification code is the most frequent reason to open the page, so it is never a sentence to read. A code that arrived in the last fifteen minutes is set large at the top of the inbox, under **Fresh code**, with its sender and how long ago it came, and the digits are themselves the copy button: pressing them copies the bare code, and the button says Copied. Six or eight digits are drawn in two halves, for reading aloud; the gap is not copied. A verification message whose code could not be extracted says "Open the message for the code", and opens it.

A code past the time its mail said it was good for is kept, quieter, and says **Expired**. A code whose subject names a service its sender is not carries a warning under it, with the sender's domain (see [Verification codes and sign-in links](triage.md#verification-codes-and-sign-in-links)).

The home-screen shortcut **Latest code** opens the page at `/?focus=code`. It is usually pressed right after asking a site for a code, before the code has arrived, so the page asks every mailbox to be checked at once and, while no fresh code is there, says it is waiting for one, for a minute and a half. The code appears the moment it is judged. Codes are never held for an agent's first look, and no agent is shown one unless you granted it `codes` (see [Reading, and codes](agent-model.md#reading-and-codes)).

In the mail list under **Mail**, a message the inbox shows above as needing you is kept in the list, since the list is everything judged, but quieter.

## What agents ask for

What an agent may not do alone waits for your word as a proposal (see [Proposals](agent-model.md#proposals)). Each is a card: the agent's name and what it wants to do ("wants to archive 6 messages", "wants to send this reply"), the message it is about (which opens), and everything else you would be saying yes to: for a letter To, Cc and Bcc, the mailbox it leaves from, its subject, its files by name and size, whether the original is quoted or its files go along, and its text; for an action on several messages, which ones (three, and the rest of the first ten on request, with how many more there are); for a change of settings, rules, a signature or a mailbox, or a test of them, the values it would set, a secret shown only as one; which device, mailbox or message an id names; the note on a judgement; and whether a handing-over would notify you. Then the agent's reason, and until when it waits. The inbox shows them under **Waiting for your word**, the reader shows those about the message it is showing, and an agent's page shows that agent's.

- **Do it**, or **Send it** for a letter, carries it out now, exactly as asked, as the agent. A toast says it was done, or why it could not be.
- **Edit first**, for a letter, opens it in the composer as the agent wrote it. What you send is your own letter, in your own name ("What you change is sent in your name"), and the proposal is settled by it.
- **No** asks for a line saying why, which is optional and goes to the agent, and turns it down.

Whatever you decide, the agent is told. A proposal nobody decides is dropped after a week.

## Later

A message that needs you, but not now, can be put off. **Later** under the open message, `l` on a desk, or a swipe to the left on a row on a phone opens a short list of times, each with the time it means, in this device's own time:

| Choice | When | Offered |
| --- | --- | --- |
| In 3 hours | three hours from now | always |
| This evening | 19:00 today | before 17:00 |
| Tomorrow morning | 09:00 tomorrow | always |
| Next week | 09:00 on the coming Monday (on a Monday, the one after) | always |
| Pick a time | any minute still to come, within a year | always |

The message leaves the queue at once, and a toast says when it comes back and offers Undo. **Later** at the foot of the inbox, with its count, lists what is put off, soonest first, each with **Back now**; a message that is put off says "back …" in its line of details, here and in Mail. For a message already put off, the list of times also offers **Back now** and **No reminder**.

At its time the message comes back to the queue, whatever it was judged, since you asked to be reminded of it. The queue's thirty days are counted from the reminder, not from the day the message came. Every device with notifications on is told, whatever it chose to hear (see [Notifications](#notifications)). Open pages bring it back on its minute, and one without the live line within the minute after.

Putting off is the queue's own note, like Done: nothing changes in the mailbox. A reminder is for what is not done, so the page offers it for a message that is not done. "Back now" brings the message back as if its time had come: it is in the queue whatever it was judged and however long ago it arrived, and no device is notified, since you are the one who asked. "No reminder" takes the reminder away and leaves the message to its judgement. Undo after putting off a message puts back what it had: the earlier time while that is still to come, and otherwise no reminder at all. An agent puts mail off with the same operation, `snooze`, when its `triage` grant allows (see [MCP](mcp.md#acting-on-mail)).

## Mail

Mail is everything mailsift judged, grouped by day, newest first: the sender, the model's one-line summary (or the subject), the level and the category, the deadline when there is one (overdue in red), whether it came from spam or was rescued from it, how many files it carries, and any first look, agent holding it or reminder. A message an agent settled says which agent and why under its summary. Every row has its ring.

The chips above the list choose the window: 24 hours, 3 days, 7 days or 30 days. **Filters** narrows it by importance, category and mailbox, and to what you were told of, what came from spam, or codes only (which also lists verification emails whose code could not be extracted). The window and the filters are in the address, so a reload or a shared link restores the view. **Show more** at the end reads the next hundred.

The search field searches what mailsift stored, over at least the last thirty days: subject, sender, category, summary, reason, the stored preview, the names of attachments, or a whole Message-ID. Under the results, **Search the whole mailbox** asks the mailbox's own search for the same words (see [The whole mailbox](#the-whole-mailbox)). With a model configured, the field is also a question box (see [Asking](#asking)).

The folder button opens the mailboxes' folders, and the check button starts picking messages to act on together (see [Many at once](#many-at-once)).

## The whole mailbox

Everything above is what mailsift fetched and judged: the folders it watches, as far back as `STATE_RETENTION_DAYS`. The rest of each mailbox is a tap away, read from the mailbox when it is asked for and kept nowhere.

- **Folders.** The folder button in Mail lists a mailbox's folders, with a choice of mailbox at the top when there is more than one: the ones every mailbox has first (Inbox, Starred, Drafts, Sent, Archive or All mail, Spam, Bin), called that in the page's language wherever the server keeps them, with their path beside the name, then your own. Each says how many of its messages are unread, and how many it holds, when the server says so cheaply: in its folder list where it can (`LIST-STATUS`), and otherwise by asking each folder in turn for a few seconds, the rest without a count. A long list has a box to find a folder by part of its name.
- **A folder** lists its messages newest first, fifty at a time, with **Older** for the next fifty, under a line that says it is read live from the mailbox and that nothing in it is judged. Each row is what the mailbox says: the sender, the subject, the date, a dot while it is unread, a star, a clip when it carries files, and "judged" when mailsift stored it. Only the messages' envelopes and flags are read, never a body, and nothing of it is stored, judged or put in the queue; nothing of it goes to the model unless you ask, with **Draft it for me** (see [Writing](#writing)).
- **A message mailsift stored** opens as its record, with its judgement, its ring and its story. It is that record only where the record says it is: in the same mailbox and folder and, when mailsift knows it, at the same UID in the same version of the folder (its UIDVALIDITY); for a record with no UID known, or whose remembered UID no longer holds its message (another mail client moved it out and back), its first message in that folder from its sender (the one the poller stored first, and the one opening it by its key finds), which the listing asks the mailbox about as it lists the folder, in one search for the whole page; the listing then remembers its UID, so the match holds after a restart too. A later copy from the same sender is not it. Where the mailbox's search cannot say (QQ's cannot), the listing does not ask, and acting on the message from the folder settles it instead: the action checks, as it acts, whether the record's own lookup finds this very message, and if so keeps the record's books and remembers where it is. A message without a Message-ID is matched by its place alone. Another message with the same Message-ID (your copy in Sent, a copy in another folder, or a look-alike someone sent with a borrowed Message-ID) is a message of its own: it is listed without the record's judgement, and reading it, acting on it or putting it in spam leaves the record, its place and its sender alone.
- **Reading** a message from a folder is the same reader as anywhere: its text, its pictures (held until asked), its attachments, Reply, Reply all and Forward. What exists only for mail mailsift stored (the judgement and the way to correct it, Done, Later, the conversation, the story) is left out for a message it never stored, which says "Not judged by mailsift".
- **Search the mailbox.** With a mailbox chosen, the field above its folders searches it on its own server: in the folder that is open, or else in the inbox and the archive. Gmail searches All Mail in its own syntax, so what works in its search box (`from:`, `has:attachment`, `older_than:1y`) works here; other servers are asked for the words in the subject, the sender and the text, in UTF-8 where the words need it. Results are listed like a folder, newest first. A search runs on a connection of its own, so reading a message or acting on one never waits behind it. A mailbox has at most two such connections, since providers limit how many sessions an account may have and the listeners, the poll and the reader use some already; a third search waits for one. A search still running after 25 seconds on the mailbox is stopped and its connection closed, and the page says that the mailbox did not answer the search in time; one folder, or other words, is quicker.
- **QQ, and searches that cannot be trusted.** QQ's IMAP search answers some searches with the wrong messages and ignores Chinese on some accounts. So on QQ, and wherever a server refuses a search or finds nothing for text outside ASCII, the newest 2,000 messages of each folder searched are read envelope by envelope and only their subject and sender compared. The line above the results then says that only the subject and sender of the newest messages were compared, and how many.

A message listed this way is named by a live handle: its mailbox, folder, the folder's UIDVALIDITY, its UID and its Message-ID, signed by this server with a key kept in the state database, so text a sender wrote (a Message-ID that starts `live:`) can never pass for one. A Message-ID too long to carry (any sender can write one) is carried as its SHA-256 digest, so every message listed can be opened and acted on. Whatever is done with it is done exactly there. Every time, the server checks that the mailbox is configured, the folder still exists and has not been rebuilt, and (under the lock it acts in, for an action) that the message at that UID still has that Message-ID; when it does not, the request is refused rather than sent looking for the message elsewhere, and the reader says that the message is no longer where it was filed. Where the server says where a moved message landed, the answer gives its new handle, which Undo uses.

The access audit records which mailbox and folder were listed or searched, never what was searched for.

## Reading a message

Opening a message shows at once what mailsift stored about it, and asks the mailbox for the message itself meanwhile. The message is read live, under a read-only lock, so opening it here does not mark it read there. Nothing of it is written to disk; a copy is kept in memory for ten minutes so that answering it does not fetch it twice. The server keeps one connection per mailbox, made when the page is opened and kept for ten minutes after its last use, so the text, the attachment list and a download are three requests on one connection rather than three sign-ins. Each message's place in its folder (its UID, and the folder's UIDVALIDITY) is kept beside its record, from the poll that first saw it or from the first time it is opened, so a message is fetched directly and checked against its Message-ID rather than searched for; it is searched for only when it is no longer there. That matters most on QQ, whose search for one Message-ID answers with nothing or with the whole folder. A message too large to fetch whole (over `MCP_LIVE_SOURCE_BYTES`, 5 MB by default, which means a large attachment) is read as its headers and its text alone, so it opens and can be answered like any other. When the mailbox does not answer, the reader says so and offers to try again; what mailsift stored stays on show.

The order down the reader is the order of the questions a person has. At the top, the subject, the sender, the provider's verdict on the sender, who it went to, and the mailbox, folder and time. Then why you are looking at it:

- who handed it to you, with the agent's reason;
- which agent has it and until when, with **Take it over**, which takes it from the agent: it is yours, and since it is in front of you, you are told of it nowhere;
- that an agent has the first look, and when you are told;
- what an agent asks to do with it, with the same Do it, Edit first and No as in the inbox;
- how it was judged: "Judged Warning by the model" (or by a rule, by the keywords when the model failed, by mailsift's own check of codes and links, or by an agent), whether and when you were told, the reason, the deadline, and the question of whether it was the right call (see [Correcting a judgement](#correcting-a-judgement));
- **What happened**: its story from the ledger, oldest first: who took it, settled it, filed it, answered it or asked to, when, and in their own words why.

Then the model's summary, and the message itself. It is shown as the sender laid it out, and three layers keep that safe:

1. **Rebuilt, not filtered.** The page parses the HTML and builds a new document from an allowlist of elements and attributes. Scripts, forms, frames, embedded objects, SVG and remote stylesheets are never copied across; a link keeps only an `http`, `https`, `mailto` or `tel` address and always opens in a new tab with no referrer.
2. **Sandboxed.** The result is drawn in a frame with its own content policy in which no script runs and nothing loads except images, and those only when asked.
3. **Disclosed.** What the message tried to do is said above it, in the page's own words where no styling inside the message can reach.

That third layer is where the reader's judgement comes in:

- **Remote images are held** until you ask, per message: the line above the message says how many are hidden, with **Show**. Each one leaves a box of its own size with its description. A sender can be remembered so their images always load (**Always for** the sender), but only when the mailbox's own server vouched for that sender (see below): anyone can write a From line. A remembered sender is not silent about it: while their images load on their own, the line above the message says so and offers "Not always", which takes the sender off the list again. The list is kept by this browser alone, in its storage.
- **Tracking pixels are dropped**, never loaded even with images on: an image of a pixel or two, or one hidden, exists only to report that the mail was opened.
- **A link whose text names one site and whose address is another** is marked beside the link and listed above the message as `shown → real`. Hovering any link shows where it really goes.
- **The sender's authentication** is shown under the sender's name when the mailbox's provider reported one: "Verified sender · example.com" when the provider says DMARC passed, a warning when it says DMARC failed. Where the provider reports no DMARC result, a DKIM signature counts only if it was made by the From domain itself or a domain above it. mailsift verifies nothing itself. It reads the first `Authentication-Results` header, and believes it only when it names the server your mailbox is actually on, since a sender can write that header too. Gmail, Outlook, Yahoo, iCloud, Fastmail and QQ (`imap.qq.com`) are recognised; any other provider needs the mailbox's Authentication-Results server ID (`authservId`): what its receiving server calls itself (the first word after `Authentication-Results:` in a message you received), and until it is given no verdict is shown rather than a forgeable one. The page's mailbox form has no field for it; it is set with `manage_mailbox` (see [Configuration](configuration.md#mailboxes-and-folders)).

A message designed for a light page keeps its paper in the dark appearance; one that sets no colours takes the page's own. A layout wider than the reader is scaled down to fit. **Plain text** shows the words alone, quoted history is folded under "Earlier in the conversation", a message longer than is shown says so, and a `List-Unsubscribe` address is offered as **Unsubscribe**, which nothing requests until you press it.

Under the message come its attachments, each with its name and size, **Check** (a bounded local scan: see [MCP](mcp.md#attachments) for its limits) and a download button. Files are downloaded on request, always as a download, and never cached or kept by mailsift. Last comes the conversation (below).

## The conversation, and your own mail

Under a message, after its attachments, is the rest of its conversation when there is any: the messages of its thread that mailsift has stored, in time order, with the one you are reading among them. A message you received shows its sender and its summary, and opens as itself. One of yours is marked "You", with its first lines; pressing it opens it in place to the text you wrote, with whom it went to. Nothing is shown when the thread holds only this message. The conversation is read from mailsift's own store, never from the mailbox. It shows at most fifty messages, the newest of the thread with the one you are reading, and says how many earlier ones are not shown. A copy of one of your own messages that came back into the mailbox (a mailing list sending your post back to you, a Bcc to yourself) is shown once, as yours, and counts once in a thread.

Your own messages come from two places:

- **What you send from here**, or an agent sends through `send_mail`, is stored the moment it leaves, with its exact Message-ID, recipients (Bcc included) and text, so the reply is in the conversation at once, before any poll.
- **Each mailbox's Sent folder**, which the poll reads after the folders it monitors, so a reply sent from your phone or another computer joins the conversation too and takes what it answered off the queue (see [What needs you](#what-needs-you)). The Sent folder is found the way a reply is filed (the server's `\Sent` flag, then the usual names); a mailbox without one is normal. The first time, the poll looks back `SENT_LOOKBACK_DAYS` (30 by default; `0` for no look back at all), newest first and at most 500 messages, over as many polls as that takes; after that it reads what is new. A server that refuses the search is asked again on the next poll rather than taken for an empty folder; while it refuses to search the look back, new mail is still read, and a lasting refusal is logged once. Setting `SENT_LOOKBACK_DAYS` to `0` or lower later also stops or shortens a look back already under way. It has a cursor of its own, separate from any you have on the same folder as a monitored one, and a budget of its own of 50 messages per mailbox per poll, outside `MAX_MESSAGES_PER_POLL_TOTAL`. Of each message it reads the envelope, the References line and the first 64 KB of the message: enough for the text, never a whole attachment. A Sent folder that cannot be read is logged and read again next time; it never makes a mailbox look unhealthy, and nothing in it is a dead letter.

What is kept of a sent message is what a conversation shows: who it went to, its subject and date, the names of its files, and the text you wrote, without the quoted history below it (an "On … wrote:" or "在 … 写道：" line, an Outlook header block, a message forwarded under it, and lines quoted with `>`), at most 8,000 characters. It is stored locally in the state database like the snippets of the mail you receive, kept for `STATE_RETENTION_DAYS` counted from the day it was sent, and used for the conversation only: it is never judged, never sent to the model, never notified and never in a digest, the queue, the list or the search. `SENT_MAIL_ENABLED=false` stops reading Sent and storing what is sent from here; what was stored before stays until retention removes it.

## Acting on a message

The bar under a message offers **Done** (or **Not done**), **Reply** where its mailbox can send, and **Later** while it is not done; on a phone it stays within reach of a thumb at the foot of the screen. **More** holds Reply all and Forward, Archive, **Move to…**, Star or Remove star, Mark read or Mark unread, **Spam** (**Not spam** for a message in the spam folder), **Bin**, and **Open in** the provider's own web mail when there is one. Archiving, moving, binning or marking spam takes the message away, and the reader goes back to the list; the other actions read the message again as it now is. A toast says what was done and, where one more action takes it back, offers Undo: Archive and Bin come back to the inbox, Spam with Not spam, a star or a read mark the other way.

Each action is applied in the mailbox itself, to the message found by its Message-ID, and recorded in the ledger and the mail-action audit, as an agent's would be. A stored message is looked for first where mailsift last saw it; found anywhere else, a message with its Message-ID is it only when it is from the same sender. So once the real one has been moved or deleted with another mail client, a look-alike that borrowed its Message-ID (in the inbox, or in spam) is not opened, answered or acted on in its name: the message is said to be no longer where it was filed, and the record stays as it was. Its books (where it is, whether it is done) follow only its own message. Archive and Bin go to the folder the server marks for that purpose (the special-use flag, then the well-known names); a mailbox that has no such folder is told so rather than given a new one. On Gmail, archiving removes the message from the inbox and leaves it in All Mail. The page follows a message to its new folder, so it can still be opened, answered, or brought back afterwards. A message that is in the archive already (a second press, or one filed there by another client) is not moved again and not refused: it is counted as done, and a second Spam on a message already in spam is not a second vote against its sender.

**Move to…** lists the folders of the message's own mailbox, with a box to find one by name; a message moves within its own mailbox.

**Spam** moves a message into its mailbox's spam folder (the server's `\Junk` flag, then the usual names) and counts it as dealt with; **Not spam**, offered for a message in the spam folder, moves it to the inbox. Either is also a judgement, recorded as feedback (`spam`, `not_spam`) the triage learns from: two of one sender's messages put in spam make that sender's mail low priority from then on, as two corrections of a notification do (see [Correcting a judgement](#correcting-a-judgement)), until you take one of that sender's messages out of spam again. Not spam also undoes what Spam did to the queue: a message Spam counted as dealt with is open again, while one you had marked done before stays done. A mailbox with no spam folder says so, and nothing is moved.

A message mailsift never stored that you move (Move to…, Archive, Bin, back to the inbox, Spam or Not spam) is written down as filed by you where it lands, under the name the poll would give it there. When it lands in a folder mailsift watches (Not spam into the inbox, say), the poll leaves it alone: you have just dealt with it, so it is not judged, notified, queued or put in a digest as new mail. The note is kept as long as the rest of the state (`STATE_RETENTION_DAYS`).

What you do to a message an agent took is done, and the message is yours from then on: the agent's claim on it ends. There is no permanent delete.

## Many at once

In Mail, the check button beside the filters starts picking: each row's ring becomes a box, and a tap picks or puts down a row rather than opening it. A bar (at the foot of the screen on a phone) says how many are picked and offers **Done**, **Later** (the same times as for one message) and, under **More**, Archive, Mark read, Spam and Bin. Pressing the check button again stops picking.

At most 100 messages go at once, in one request; the server reaches each mailbox over its connection eight messages at a time, giving the connection up in between so that opening or acting on another message never waits for the whole batch, checks each message as it would one alone, and answers for each. A message the action does not apply to (Done for one mailsift never stored, Later for one already marked done) is skipped, not failed, and one already where the action puts it (in the archive, in spam) is left there and counted as done. Messages the mailbox has not answered for by the time the request ends are still under way, not failed; they are recorded when it answers. A toast says how many were done, or how many could not be. There is no Undo for a batch. Each message is recorded as it would be alone, in the ledger and the audit.

## Correcting a judgement

Under the judgement of a message the model judged is a line that asks whether it was the right call. "Right" records agreement; the other answer records a false positive for something you were told of ("Should not have told me") and a miss for something you were not ("Should have told me"). Two corrections of the same kind for one sender become a rule, and the page says so when your vote was the one that made it, because that changes how future mail from that sender is judged. See [Configuration](configuration.md#your-own-rules). The line is not offered for mail decided by a rule or by mailsift's own check of codes and links, nor while an agent has the message or its first look.

## Writing

**Write** (the pencil in the bar, the button in the rail, or `c`), **Reply**, **Reply all** and **Forward** open the composer. It is plain text on purpose: a letter does not need markup, and composing HTML would mean sanitising it on the way out. Every letter leaves through `send_mail`, the same operation an agent calls: the page adds nothing of its own to what leaves.

- A reply leaves from the mailbox that received the original, addressed the way a mail client would address it: to the Reply-To address when there is one (to the sender when it names only you), never to yourself. A plain Reply to a message that names neither a usable sender nor a Reply-To is left unaddressed for you to fill; Reply all goes to everyone it was sent to, and a message from your own address is continued to the people it went to, with Cc kept for Reply all. It is threaded under the original, which is quoted below what you write; a switch leaves the quote out.
- **Forward** passes a message on to someone it never named, so To starts empty. The subject is "Fwd:" the original's, and under what you write comes the forwarded message: a header line each for who it was from, when, its subject and who it went to (in the page's language), then its text. The original's files are listed with a box each, all ticked but the pictures of the original's body (logos, icons, a portrait in a signature: images sent inline that its markup shows), which a plain-text forward would otherwise carry as files nobody chose; tick one to send it. Anything else sent inline is a file like the rest; Apple Mail sends a PDF or a photo that way. A part that holds other parts rather than being one file (a Mac file sent as `multipart/appledouble`) cannot be sent on as that file, and is not offered. The files are sent by reference: the server reads them from the mailbox as the forward leaves, so they never pass through the browser, and if one of them cannot be read nothing is sent and the page says why. A forward starts a conversation of its own (it is not threaded under the original), leaves from the mailbox the original reached unless you pick another, and counts the original as dealt with without marking it answered; one sent only to your own mailboxes (from home to work, to deal with it there) leaves it in the queue, since the copy that arrives is not put before you again. It may go without a word of your own.
- A new message leaves from whichever of your mailboxes you pick, under **From**, where more than one can send.
- **Cc, Bcc** at the end of the To line shows both copy lines. Blind-copied addresses are not in the message the recipients get; the copy filed in Sent keeps them.
- **Addresses are suggested** as you type in To, Cc or Bcc, for the address after the last comma: first the people you have written to, by how often and how lately, then people who wrote to you and look like people (not spam, newsletters, notices, codes or no-reply addresses). A name matches from the start of any of its words, an address from the start of its local part, of a word in it or of its domain, in either case; a Chinese, Japanese or Korean name matches anywhere in it. Up and Down move through the list, Enter or Tab puts the highlighted address in place of what you typed, followed by a comma, and Escape closes the list; a tap or a click does the same as Enter. The bare address goes in, since that is what a letter is sent to.
- **Attach** opens a file picker, and files or pictures pasted into the text or dropped on the composer are attached too. Each is a chip with its name and size and a way to take it off. A letter carries at most twenty files and `SMTP_ATTACHMENT_MAX_BYTES` (20 MiB by default) in all, the forwarded ones included; the page refuses what would go over before it sends, and says which limit. Files are sent under their own names, without any path.
- **Signature**: each mailbox has one, plain text of at most 2,000 characters, kept on the server and shown under the text of a letter from that mailbox. Pressing it edits it for every letter from that mailbox; its switch leaves it out of this letter only. Switching the mailbox a new message or a forward leaves from switches the signature. A letter is put together as the composer shows it: your text, then `-- ` on a line of its own and the signature, then the quoted original or the forwarded message. An agent's `send_mail` signs the same way, and `set_signature` changes the same text.
- **Draft it for me** writes a first version from the message being answered and, optionally, a line from you about what to say (for a new message, from that line and the subject alone). It never sends; it fills the text, and you edit. Pressing it is asking for the text of the message being answered to go to the model, the same one, through the same endpoint and key, that triages your mail, after the same redaction (`LLM_REDACT_PII`). That holds for a message listed live that mailsift never stored too: its text reaches the model then, because you asked, and at no other time. A verification code, a sign-in link or a credential is never sent; drafting is refused for it. Each draft is audited, never its text. It is offered when a model is configured.
- What you write is kept on this device as a draft, one for each message answered or forwarded and one for a new message, until it is sent or discarded or you sign out; closing the composer keeps it, and says so. The files you attached are not kept with the draft once the page is closed.
- **Send can be undone for five seconds.** A toast counts down with Undo, which opens the letter again as it was, its files included; after that it leaves. The page has to stay open for those five seconds: a letter whose page is closed first does not leave, and is still a draft on this device.
- **A send is never silently repeated.** If the mail server takes longer than a minute (plus the time a letter's files take to travel, about a second for every 256 KB: there, as long again for the server to read them before it answers, and once more to Sent), or the connection drops after the message was handed over, the page says the mail server did not confirm the message and to look in Sent before sending it again. So does a proxy in front of mailsift that stops waiting first. A send that finishes late is still recorded and filed. The letter stays a draft on this device, and the notice offers **Open it**: opened from there and sent unchanged, it is the same letter, which the server knows, so it does not go twice; changed, it is a new letter, so look in Sent first. A letter that could not be sent for any other reason is put back in front of you as it was, its files included.
- Once sent, an answered original is marked answered in the mailbox, and an answered or forwarded one is done in the queue, unless it was forwarded only to your own mailboxes. Where the provider does not file a copy in Sent by itself, mailsift appends one, with its Bcc line and its attachments.

A letter an agent wrote and you open with **Edit first** comes into the composer as the agent wrote it, its files with it (each of which you can take off), with "What you change is sent in your name" above it. Sent, it goes as yours, and the agent's proposal is settled by it.

Mail is sent over the provider's own SMTP submission server, always encrypted, signed in with the same credential that reads the mailbox. The presets cover every listed provider; a mailbox on a custom host needs its **SMTP host** entered under the mailbox's More options. The audit records of a sent message that one left, from which mailbox and when; never the recipients, the text or the names of its files. The message itself is kept for its conversation (see [The conversation, and your own mail](#the-conversation-and-your-own-mail)) unless `SENT_MAIL_ENABLED=false`. Changing a signature is recorded as that, for which mailbox, never what it says.

Two cases need a step first:

- **Outlook with OAuth.** Microsoft grants sending separately from reading. mailsift asks for both while sending is on; a mailbox signed in for reading only says "reads only" under Settings → Mailboxes, and **Sign in again** asks for sending too (see [Deployment](deployment.md#gmail-and-outlook-sign-in)). Gmail's sign-in already covers sending.
- Settings → Web mail → **Allow sending from the web view and MCP**, turned off, switches sending off for every mailbox, for the page and every agent alike, and so does Settings → Notifications → More options → **Dry run**.

## Asking

When a model is configured for triage, the search field in Mail is also a question box: type a question ("What do I need to pay this week?"), and **Ask** appears under it. The answer comes in a few sentences, each claim marked with the message it came from, and each of those opens.

The question goes to the same model, through the same endpoint and key, that already reads your mail for triage. What it is given is the question and at most forty stored judgements: date, mailbox, sender, level, category, deadline, subject and summary. No message body, no attachment name and never a verification code. Everything passes the same redaction as triage (`LLM_REDACT_PII`), and mail recognised as a code, a sign-in link or a credential is described only by the safe sentence it was stored with.

Finding the relevant judgements is done locally, by words, with no embeddings and no second service. Its known limit is a question in one language about summaries written in another.

`WEB_ASSISTANT_DAILY_LIMIT` (default `300`) caps the model calls the page makes in a day, across questions and drafts, and twenty a minute from one client. The day is the server's (`TZ`), so the budget comes back at its midnight; a restart also starts it again. A request refused before it reaches the model (a code, a message that cannot be read, a new letter with nothing said about it) costs nothing. Asking and drafting are the page's own: an agent is itself the model that would answer, and reads the mail with the tools.

## Activity

Activity is the ledger as a timeline (see [The ledger, and the reasons](agent-model.md#the-ledger-and-the-reasons)): what was done, newest first, by day, each line with who did it (an agent by name, you, or mailsift), what it did, the message it was about (which opens) and, in quotes, the reason given. What an agent was not allowed to do reads as that ("was not allowed to send this message"), what it asked for as asking ("asked to archive 6 messages"), and what failed as failing. Neighbouring lines that say the same thing of different messages fold into one with a count ("settled × 6"), which opens to the messages. A line about grants says which moved, and from which rung to which. The chips at the top show everyone, the agents, you or mailsift alone, and a line above them counts what was judged in the last day. **Show more** pages back.

## Agents

Agents is the leash (see [Agents](agent-model.md)). It lists the agents at work, each with its role (or Custom, once its grants are its own mix), whether it is at work now and when it was last seen, its note, what it did, asked for and handed over in the last seven days, how many messages it has and how many proposals wait; revoked agents are listed apart. Under them are three settings every agent reads and none can change: **Instructions for agents**, in your own words; **First look**, how long agents have with mail that matters before you are told (from Off to 600 seconds), with a line saying for which agents a message would be held now; and **A message an agent takes**, how long it is that agent's before it is given back (5 minutes to 4 hours).

**Add agent** asks for a name, a role and a note, and shows the token once, with three ways to connect it: an MCP client (`claude mcp add …`), anything that speaks HTTP (`curl …`), and the command line (`main.js call whoami`), each with a copy button and this page's own address in it. Copy the token then: it is never shown again.

An agent's own page shows its eight grants, each with **Off**, **Ask me** and **On** (See codes has no middle rung), and **Set all as…** a role; a move holds from the agent's next call, and a toast says when it gave back messages the agent had. Then what it asks for, with the same Do it, Edit first and No as in the inbox; **Waking**, its wake address, an optional bearer token for it, **Send a test wake**, and what the last wake came to; **Give it a new token**, which shows the new one once and stops the old at once; **Revoke**; and what it did, from the ledger. A revoked agent's page offers **Put back to work**, with a new token, and **Remove from the list**.

## Settings

Settings lists, first, **Mailboxes** (with how many need attention), **Agents** and **This device**; then the sections of settings: AI model, Two-stage decision model, Notifications, Triage rules, Checking and digest, Privacy and retention, Web mail, Gmail and Outlook sign-in, Access and Advanced; and last **Password and sessions** and **System**. Every section is drawn from what the server says of each setting (its type, its limits, its default, its words in the page's language), and saves through `update_settings`, the operation an agent granted `settings` also has; what each setting does is in [Configuration](configuration.md), and how a save is applied in [Deployment](deployment.md#how-saved-settings-are-applied).

- **Mailboxes** lists each with its state (Checked, Switched off, Needs sign-in, Needs a password, Settings incomplete, or Not answering, and "reads only" for one that cannot send), and **Add mailbox**. A mailbox opens for editing, with **Test connection**, **Save**, **Sign in with Google** or **Microsoft** for Gmail and Outlook, and **Remove this mailbox**.
- **This device** turns this browser's notifications on and off, and chooses what it is told (see [Notifications](#notifications)); it also lists every device that is told, the one you are holding marked **This device**, each with when it was added and last reached (to the minute), **Rename**, for a name you will know it by (two phones can both come as "iPhone · Safari"), and **Remove**. A device is named when it subscribes, by its system and its browser: an iPhone's Chrome, Edge and Firefox, and the installed Home Screen app, are told apart, and an iPad is known for one though it presents itself as a Mac.
- **AI model** and **Two-stage decision model** are each an address, a key and a model, and each has a test: **Test the model** asks the summary model for one word, **Test the decision model** asks the decision model the questions triage asks of every message, with what is typed and not yet saved; a refusal is said in the service's own words.
- **Notifications** ends with the **Delivery log**: the latest notifications by day, each with its subject, sender and level, and whether it was delivered and when, is waiting, or is being tried again, with the attempts, the next try and the last error.
- **Password and sessions** changes the administrator password, which asks for the current one and signs every other browser out, and has **Sign out other browsers**.
- **System** says which version runs, when mail was last checked and how often, whether the model answers, how many notifications wait to be delivered, when the next digest goes out and how much waits for it, how each mailbox stands (for a failing one, what to do about it: sign in again, check the password or the folder names, or wait out an unreachable server), and the messages that could not be read, each with **Retry**.

Until setup is finished every place is the setup: three steps (a mailbox, which is required, a model and where to be told, which are not) and **Start mailsift**; see [First start](deployment.md#first-start).

## Live updates

The page keeps one long-lived request open (`/v1/events`, server-sent events) on which the server says that the stored mail changed or that a poll finished; the page then reads again what is on show. A message appears when it is judged, not at the next minute. The stream carries no mail, only that something changed. A page that is put away closes its line, and opens it again when it is looked at.

Without the line (a proxy that buffers, too many open pages) the page falls back to asking once a minute. The server takes at most 32 streams, 12 from one browser or agent at one address.

## Notifications

Settings → This device turns on Web Push for the device you are holding: a verification code on the lock screen with the code in it, and important mail the moment it is judged, or when an agent's first look ends without it being settled. Each device chooses whether it is shown codes, and critical mail only or warnings too, and **Send a test** sends one now. What an agent hands to you reaches every device with notifications on, whatever it chose.

- Notifications are encrypted from this server to the device (RFC 8291); the push service relays them and cannot read them. The server's signing key is generated on first use and kept in the state database.
- Delivery is at most once. A code that could not be delivered is not sent late; the page still lists it.
- A notification is about mail that still needs you and has only just arrived: nothing is sent for a message already marked done, for a code fetched more than fifteen minutes ago or sent more than an hour before it was fetched, or for other mail more than a day old, so catching up after downtime does not bury a phone. Mail that was filed quietly while the LLM was down is notified when it is judged properly. Mail inside an agent's first look, or that an agent took, is notified when that time ends, if it still needs you then. A dry run notifies nobody.
- A reminder you asked for ([Later](#later)) is sent to every device with notifications on, whatever level it chose and whether or not it wants codes: "Reminder: Vendor", with the summary or the subject under it. Nothing is sent for one marked done before its time, for one brought back with "Back now", or for one that came more than a day before the service was running to send it; it is back in the queue all the same. A message put off is not notified as mail before its time, here or on Feishu or the webhook, even when it is judged again meanwhile: a notification it was owed waits for that time (and moves with it, or is dropped by Back now), and one for a message marked done meanwhile is dropped. Reminders that come together, as every "Tomorrow morning" does at 09:00, go after a fresh code, never instead of it. The time reminders were last looked for is kept in the database, so a restart neither skips a reminder nor sends one twice.
- Tapping one opens that message, or the code.
- On iPhone and iPad, notifications work only from the app installed to the Home Screen; This device says so in a browser that cannot receive them.
- The list of devices that are told is how a lost phone is cut off: remove it there. An agent can list the devices (`list_push_devices`), and one granted `settings` can stop one (`remove_push_device`).
- Subscriptions are accepted only for the push services browsers actually use (Google, Mozilla, Apple, Microsoft), because the endpoint is an address this server will post to. Settings → Notifications → More options → **Additional push service hosts** adds others; turning off **Browser notifications** removes the feature.

## Keyboard

On a desk, `?` (or **Keyboard** in the rail) lists the keys:

| Key | Does |
|---|---|
| `j` `k` | next, previous message in Mail |
| `Enter` | open |
| `e` | done, or not done |
| `r` | reply |
| `l` | later |
| `a` | archive |
| `c` | write a new message |
| `g` `i` | go to the inbox |
| `g` `m` | go to Mail |
| `g` `a` | go to Activity |
| `Esc` | close what is open |

The keys for a message act on the one open in the reader. None of them acts while a field has the cursor or a sheet is open.

## Mailboxes that cannot be read

A mailbox that cannot be read says so instead of looking quiet. Once one has failed `ACCOUNT_ALERT_AFTER_FAILURES` polls in a row, the inbox says, above everything else, that it is not answering and since when, with **See what is wrong**, which opens Settings → System: every mailbox with its last good check and, for a failing one, what to do about it. Settings → Mailboxes marks it Not answering. Notifications still waiting in the outbox are counted there too, and said in the inbox.

## Refreshing

The refresh button in the bar (**Check mail now**) runs a poll immediately instead of waiting for the next interval. It scans the same folders the scheduled poll does, spam included. A press during a running poll joins it rather than opening a second set of IMAP connections, and manual presses are limited to six a minute. Its title says when mail was last checked, and so does the inbox's line under its sentence.

The page has no pull-to-refresh of its own: in the installed app, scrolling back to the top set it off too easily.

The button appears only when the page is served by the service that checks the mail; where there is no poller to run (before setup is finished, or with no mailbox that can be checked) it is not offered.

## Appearance and language

**Appearance** (in the rail, or the menu on a phone) goes from System, which follows the device's light or dark setting, to Light and to Dark. The choice is stored in the browser and applied before the page is drawn, so it never flashes the other look. On an iPhone or iPad, an installed app that changes between light and dark starts the page again, because its status bar takes its colour from the page only as it loads.

Next to it is the language, English or Simplified Chinese. The page follows the browser's language until it is changed; the choice is kept in the browser, and in a cookie the server reads for the few things it words itself (the install manifest, a notification). Only the page's own words change. Subjects, summaries and reasons are shown as stored, in the language `LLM_OUTPUT_LANGUAGE` told the model to write, and what an agent wrote is shown as it wrote it.

## Installing, and opening offline

It installs to a home screen: the manifest and a maskable icon are served without a session, since a browser asks for them before it has one. Its two shortcuts, on a long press of the icon, are **Latest code** and **What needs me**. On an iPhone or iPad, the menu offers **Install as an app**, which says how (Share, then Add to Home Screen). Installed, it opens without browser chrome, paints the status bar to match the page, and shows on its icon how many things need you.

The page opens at once and then catches up. The browser keeps what the inbox last showed (the counts and the queue's one-line summaries; never a code, never what agents ask for, and never the text of a message), so the installed app paints that immediately and replaces it when the server answers; without a connection it says when what it shows is from, and offers to try again. Two things are kept for opening offline and nothing else:

- the service worker caches the page's shell (the markup and script, no mail), only when the server marks it as such, and always prefers the network;
- the page keeps that copy of the inbox in the browser's storage.

Message bodies, attachments and API answers are never cached, by the worker or by any HTTP cache. When the server answers that it is too busy or failing, the installed app opens its kept shell, which says so in its own words. Signing out removes the copy of the inbox and the cached shell. Drafts and the senders whose images always load are kept in the browser's storage until they are sent, discarded or changed, or you sign out; the appearance and the language stay after that too.

## How the page is protected

- **Credentials only over a safe channel.** A password, a setup code, an OAuth code or a token is accepted only when the browser's address is `localhost`, `127.0.0.1` or `[::1]` (the server itself, or an SSH tunnel), or over HTTPS (TLS, or a proxy that says `X-Forwarded-Proto: https`). Anything else gets a page that explains the tunnel and the proxy. The decision is made on the address the browser was pointed at, not on the connection's peer, which behind Docker is always the bridge gateway. See [Reaching it from another computer](deployment.md#reaching-it-from-another-computer).
- **Sessions.** The administrator password is checked against an scrypt hash, and signing in (ten attempts a minute from one client), claiming with the setup code and changing the password have rate budgets of their own. An agent's token is looked up by its SHA-256, so the token itself is stored nowhere. Cookies are `HttpOnly` and `SameSite=Lax`, and marked `Secure` when the request came over HTTPS; Settings → Access → More options → **Secure cookies** can make that Always (a browser then keeps no cookie from a plain-HTTP address, localhost included) or Never.
- **Every client has a budget**, per minute: the page ten times `MCP_RATE_LIMIT_PER_MINUTE` (1,200 by default), apart from the agents' own, so an agent on the same machine does not use up the page's. Over it, the page says so in its own words.
- **Every request that changes something is a POST, and a POST another site started is refused** (`Sec-Fetch-Site`, then `Origin`), whatever cookie came with it. That includes signing in. An agent's token travels in a header no other site can set.
- **The page runs only its own script.** Its content policy allows the page's own script file and the few lines that set the appearance before the first paint, named by their digest, and nothing from another origin; the page cannot be framed, and a message's markup is never inserted into it (see [Reading a message](#reading-a-message)).
- **Nothing under `/v1` or `/auth` can be loaded as an image, stylesheet or frame**, so a message shown with its images cannot use your session by naming this server as one.
- **The leash is yours alone.** Who the agents are and what each is granted are changed only by the owner, in this page or at the server's command line; no grant reaches them (see [The leash](agent-model.md#the-leash)). Secrets are never sent back to the page.
- **Sending is narrow.** The sender is always the mailbox's own address, every recipient is checked as one bare address before a connection is opened, nothing a request carries can add a header, and sends are limited to ten a minute for each caller.
- **Everything that acts is on record**: every change in the ledger, under who made it and with their reason; mailbox actions and sent messages in the mail-action audit; and every call in the access audit.

## Behind a reverse proxy

Turn on Settings → Access → More options → **Trust the proxy's client address** (`TRUSTED_PROXY`) only when the port can be reached through the proxy alone, as with the compose file's loopback-only port. Otherwise every request arrives from the proxy's address, the per-client limits collapse into one shared budget, and a single noisy caller can lock out your own browser and every agent. With it on, the server uses `CF-Connecting-IP`, `X-Real-IP` or the first `X-Forwarded-For` entry for rate limits and audit records. Leave it off when the port is reached directly, since anyone can send those headers.

The proxy has to say two more things. `X-Forwarded-Proto` tells mailsift the page was reached over HTTPS: without it every sign-in is refused as plain HTTP, and the session cookie is not marked `Secure`. nginx does not send it unless told; Caddy does. And the `Host` the browser asked for: a POST whose `Origin` names another host than the one mailsift is told is refused as coming from another site, sign-in included, by a browser that sends no `Sec-Fetch-Site`. For nginx, in the `server` block:

```nginx
proxy_set_header Host $host;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Real-IP $remote_addr;
```

The live line is a response that never ends, so the proxy must not buffer it or cut it for being quiet. mailsift sends `X-Accel-Buffering: no`, which nginx honours, and a keep-alive every twenty seconds. If the page stays a minute behind, turn buffering off for `/v1/events` and raise the read timeout:

```nginx
location /v1/events {
    proxy_pass http://127.0.0.1:8410;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_read_timeout 1h;
}
```

The MCP endpoint keeps a line open the same way for a client on protocol revision `2026-07-28` (see [MCP](mcp.md#connecting)), with the same `X-Accel-Buffering: no` and a keep-alive every fifteen seconds. That is short enough for nginx's default read timeout, so `/mcp` needs no block of its own: only a proxy that cuts a quiet line in under fifteen seconds has to be set.

The page works without it, a minute behind.

A letter with files is one large request to `/v1/send_mail`: up to about 28 MB with the default attachment limit of 20 MiB (Settings → Web mail → More options) (the files in base64, which is a third larger, and the letter), and up to about 48 MB with the 35 MiB ceiling. nginx refuses anything over 1 MB unless told otherwise, and on a slow link to the mail server the answer can take a few minutes, so give it room for both:

```nginx
location /v1/send_mail {
    proxy_pass http://127.0.0.1:8410;
    client_max_body_size 30m;   # 48m if the attachment limit is raised to its ceiling
    proxy_read_timeout 10m;
}
```

Without it, any letter with more than about 750 KB of files is refused by the proxy before mailsift sees it, and the page says that sending did not work (the server answered `413`). A proxy that stops waiting before the letter is confirmed (Cloudflare does after 100 seconds) makes the page say the mail server did not confirm the message and to look in Sent before sending it again. An agent's call carries at most 14 MiB whatever the proxy allows.
