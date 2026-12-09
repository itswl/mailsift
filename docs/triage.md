# Triage

This page explains how mailsift decides what a message is worth, and what it sends to the LLM.

- [How a message is judged](#how-a-message-is-judged)
- [What the model is shown](#what-the-model-is-shown)
- [The LLM](#the-llm)
- [Two-stage triage](#two-stage-triage)
- [When the LLM fails](#when-the-llm-fails)
- [Verification codes and sign-in links](#verification-codes-and-sign-in-links)

## How a message is judged

1. A forwarded copy of mail that another of your mailboxes already received is recorded but not judged again (`SUPPRESS_SELF_FORWARDS`; see [Configuration](configuration.md#forwarding-between-mailboxes)).
2. Sender rules decide without the LLM: `MAIL_ALWAYS_IMPORTANT`, `MAIL_NEVER_IMPORTANT`, and the rules inferred from feedback (see [Configuration](configuration.md#your-own-rules)).
3. The content of verification codes, one-time passwords and sign-in links never reaches the LLM (see [below](#verification-codes-and-sign-in-links)).
4. Everything else goes to the LLM in batches of `LLM_BATCH_SIZE` (default `10`), or through the two-stage pipeline when that is configured.
5. Without an LLM, or when a call fails, the local keyword fallback decides.

The result is a level (`critical`, `warning` or `info`), a category, a one-line summary, the reason, and a deadline when there is one. The level decides what is pushed and what waits for the digest (see [Configuration](configuration.md#what-gets-pushed)).

An agent changes when you are told, not how a message was judged. While one is at work it has a short first look before a message is pushed, and it can hand you a message whatever its level (see [Agents](agent-model.md#the-first-look)). That notification is sent at least as a warning, its summary leads with the agent's name and reason, and it is marked as decided by `agent` (`decided_by` in the webhook payload); the stored judgement stays as it was.

## What the model is shown

Before any of this, the body is cleaned: the quoted history below a reply, and the signature at the end, are removed.

The budget is the reason. Only the first 1200 characters of a body are sent (Settings → AI model → More options → **Body characters sent per message**, `LLM_BODY_CHARS`), and the stored preview is shorter still, so a reply that answers in one line would otherwise spend the rest of both on last week's mail and a footer. Three quote markers are recognised, in English and in what QQ, 163, Foxmail and Outlook write in Chinese: an attribution line (`On ... wrote:`, `... 写道：`), an original-message separator, and a header block (`From:`/`Sent:`/`To:`, `发件人：`/`发送时间：`/`收件人：`). A forwarded message is deliberately kept, header block and all, because its content is usually the point.

Both steps give the whole text back when they would leave nothing, and the signature is kept when under 200 characters would be left, so a message that is only "Thanks" or only a quoted block still reaches triage intact. Cleaning happens once, when the message is first read, so it also shapes the stored preview, the digest and what `search_mail` matches on. The full body is untouched: `mailsift://imap/{account}/{messageId}` still fetches the message as the mailbox has it.

## The LLM

In Settings → AI model, enter the **Endpoint address**, the **API key** and the **Model**; **Test** sends one short request with the values as typed. Any OpenAI-compatible endpoint works, a gateway or a self-hosted one included: mailsift posts to `<address>/chat/completions`, and an address, a key and a model are the whole of the configuration — there is no provider to choose. Without an API key, mail is judged by your rules and keywords only.

The LLM integration is OpenAI-compatible: mailsift posts to `<endpoint>/chat/completions` with `model`, `messages`, and (when enabled) `response_format: {"type":"json_object"}`. The response must provide JSON in `choices[0].message.content` with one result per input index. Turn off More options → **Ask for JSON output** (`LLM_JSON_MODE`) for providers that reject `response_format`; mailsift also retries once without it when the rejection is explicit.

**Language of summaries** (`LLM_OUTPUT_LANGUAGE`) sets the language of summaries and reasons: English (the default), Simplified or Traditional Chinese, or the language of each message.

Categories are not translated. They come from a fixed vocabulary, `Security`, `Finance`, `Delivery`, `Travel`, `Health`, `Legal`, `Work`, `Personal`, `Social`, `Marketing`, `System`, `Other`, and anything else the model returns is folded into `Other`. The daily digest groups by category and MCP callers search on it, so a stable vocabulary matters more than a vivid label. Rule-decided mail may also carry `Always important`, `Never important`, `Feedback rule` or `Forwarded copy`.

**Body characters sent per message** (default `1200`) is how much of each body is sent. A larger **Messages per request** (`LLM_BATCH_SIZE`) costs less, but a failed call then affects more messages.

**Earlier messages of the thread included** (`LLM_THREAD_CONTEXT_MESSAGES`, default `3`, range `0`-`5`) adds recent earlier messages from the same mailbox thread to a new message's LLM input. It uses stored subjects, senders, summaries, and bounded snippets, plus bounded snippets from earlier messages fetched in the same poll. It does not fetch older messages or persist additional body text. Context is sent only when the message already needs LLM classification, and the normal PII redaction applies. Set it to `0` to disable.

Settings → Privacy and retention → **Redact identifiers before the model sees them** (`LLM_REDACT_PII`, on by default) redacts direct identifiers from fields sent to the LLM: email addresses, phone numbers, payment card numbers (Luhn-checked), IBANs (mod-97), resident IDs (ISO 7064), US SSNs, license plates, and common API keys or tokens. A value that fails its checksum is left alone, so waybill, order, and invoice numbers stay readable in summaries. The recogniser list runs most-specific first, so an IBAN is not half-eaten by the phone rule. Local state and notifications keep the original values. Turn it off only when the configured endpoint is trusted and the additional context is necessary.

Privacy and retention → More options → **Warn when a summary repeats an identifier** (`LLM_SCAN_OUTPUT`, off by default) counts direct identifiers that the model repeats in its summary or reason and logs a warning with the types and counts only — never the values. The text is not rewritten: the summary is for the reader, and silently changing it would hide the problem. Turn it on when tuning a new model or prompt; it costs one pass over each generated summary.

The regression corpus in `test/fixtures/verification.ts` and `test/fixtures/redaction.ts` pins the shapes this logic must keep handling. When a real message defeats a heuristic, add it there (with synthetic values) before changing the rule.

## Two-stage triage

By default one batched LLM call decides everything: the level, the category, and the summary. Settings → **Two-stage decision model** splits that into two stages, on once an **API key** and an **Endpoint address** are set there. A decision model answers typed questions to decide `importance`, `category`, and `action_required` first, then the model above only writes the `summary`, `reason`, and `deadline`. Any service that speaks the protocol works — Cloudflare Workers AI, or a gateway that fronts one:

- **Endpoint address** (`DECIDER_BASE_URL`): the complete address the request is posted to, exactly as given; the model travels in the request. On Cloudflare Workers AI it ends with the model — `https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/run/@cf/cloudflare/clef-flash`; a gateway names its own path, such as `https://gateway.example/v1/systemone`.
- **Model** (`DECIDER_MODEL`): `clef-flash` by default, or a decision model as the gateway names it (for example `provider/@cf/cloudflare/clef-flash`).
- **API key** (`DECIDER_API_TOKEN`): the bearer token for that address.

Why: the decision model cannot invent a label outside the vocabulary (it answers a `choice`, not free text), returns a confidence with every answer, and screens a message for roughly a quarter of the tokens of the cheapest text model. The summary keeps the nuance only a generative model has.

The decision stage inherits the body length, the redaction and sensitive-mail settings, and **About you** (`MAIL_CONTEXT`); verification-code mail is hidden from it exactly as from the LLM. If the decision service fails, the batch falls back to the single-stage pipeline. After **Alert after this many failed requests in a row** (`LLM_ALERT_AFTER_FAILURES`) polls in a row in which it failed, an alert says so. It is not repeated within the mailbox alert interval (Checking and digest → More options) while the service keeps failing, and a recovery notice follows once it answers again. If only the summary stage fails, the validated decisions are kept and the summary degrades to the decision's level and confidence. Remove the decision model token to return to the original flow.

**Cloudflare AI Gateway ID** (`AI_GATEWAY_ID`, e.g. `default`) routes both stages through a Cloudflare AI Gateway for per-request analytics, logs, and rate limiting. The gateway changes nothing about the models, their responses, or the free Neuron allocation; leave it empty when the triage endpoints are not Cloudflare.

## When the LLM fails

If an LLM request fails, returns invalid JSON/schema, or returns duplicate or out-of-range indices, the affected batch uses the local fallback, because a misaligned index list cannot be trusted for any message in it. A message that is merely omitted from an otherwise valid response falls back on its own. Keyword matches (Triage rules → More options → **Fallback keywords**, plus a built-in list of high-risk words) remain warning-level and can be pushed; messages without a high-risk keyword become info and are queued for digest/review. Fallback does not stop polling.

After that many consecutive failures, mailsift sends an outage alert. When calls recover, it re-triages fallback messages that are still waiting in the digest, using their locally stored snippets; already delivered messages are left alone. If re-triage also fails, those digest entries stay available for a later retry.

## Verification codes and sign-in links

A verification code appears in the Feishu card itself; the webhook payload and the signal event only say that one arrived. In the [page](web-view.md#verification-codes) the code is set large and copies on tap. No agent is shown a stored code unless you grant it `codes` (see [Reading, and codes](agent-model.md#reading-and-codes)), and none is ever held for an agent's first look.

Settings → Privacy and retention → **Judge codes and sign-in links locally** (`LLM_SKIP_SENSITIVE`, on by default) keeps verification codes, one-time passwords, and auth-code messages in the local keyword/rule path. They remain eligible for normal notifications, but their content is never sent to the configured LLM.

The words a code mail is known by are kept apart from the logic that reads it, in `src/imap/lexicon/`: one lexicon per language (English, Chinese, Spanish), each with the sample mails it is tested with. Mail is read through one normalisation before it meets them: fullwidth digits made halfwidth, lower case, accents off Latin letters, Traditional Chinese made Simplified, so a mail that says 確認碼 meets the word 确认码 and one that says "código de verificación" meets "codigo de verificacion". A sender may also put the code in the message's `OTP-Token` header (draft-goto-otp-token); when it is there and shaped like a code, it is the code whatever the body says. Adding a language is adding a lexicon and its samples, and nothing in the logic.

When the words have made a mail a code mail and still no number scored as the code, the HTML is read for the one code it sets apart: alone in its block, large, bold, letter-spaced or monospaced, never inside a link, and only when there is exactly one. A link mail works the same way: a subject that offers a reset or a sign-in, a link that carries no token any shape would know, and exactly one link drawn as a button, is a link mail still. Two candidates of either kind are left alone.

A code mail usually says how long its code is good for ("expires in 10 minutes", "5 分钟内有效"); the shortest time said near a word of expiry is kept with the code, counted from when the mail was sent. In the page a code past that time is shown quieter and says it expired, and a code fetched after its time, as old mail caught up with, is not pushed. And a code that names one service in its subject ("Your GitHub code") but comes from a domain that is not that service (github-login.example, not github.com) is the commonest way a code is phished: the page, the push and the Feishu card say so under the code, never instead of it. The rule reads the sender's registered name against the words the subject sets off with a capital; a service that sends from a name of its own with another word in it may be said to mismatch. The owner judges.

To see what mailsift makes of a mail and by which rule, Settings → Privacy and retention has a test box: paste a mail's subject and body, as text or as its HTML source, and the page says whether it is a code mail, a link mail or a credential, the code or link found, and each rule the recogniser went by with its points. A verification code is pushed as it arrives and is worth nothing a day later, so the daily digest counts the day's codes in one line and does not list them.

Sign-in and password-reset links are handled the same way. mailsift recognises one by two things together: a subject that offers a sign-in link, a magic link or a password reset (or starts "Sign in to …", "Log in to …"), and a link in the body that carries a token where tokens are put. The token is either in a parameter such as `token=`, `code=` or `reset_password_token=`, or after a path segment such as `/reset/` or `/login/`, and mixes letters with digits. Replies, repository notification threads ("[owner/repo] …"), confirmations that a password was changed, slugs and unsubscribe links do not count.

A third kind covers credential leaks: a private-key block, a JWT the message presents as a credential (near "token", "bearer" and the like), or a token with a provider prefix (`ghp_`, `github_pat_`, `sk-`, `sk_live_`, `AKIA`, `xox…`, `AIza…`). Such a message is judged locally and its body is replaced wherever it would be shown or sent, because forwarding a live key to a model is worse than losing a summary. A message that merely mentions "API key" without one is not affected, and neither is a JWT inside a link: unsubscribe URLs and tracking pixels carry one routinely. Turn off **Treat mail carrying keys or tokens as sensitive** (`SENSITIVE_SECRET_MAIL`) to treat credential mail as ordinary; its values are still redacted before the LLM sees them.

Such a message is judged locally, and the push, the digest, the webhook payload and the signal event say only that a link arrived, so the link that would sign someone in never leaves the host; open the original message to use it. Even with that switch off, the LLM sees placeholders in place of all three kinds.

A sender you muted through feedback still gets its codes and sign-in links through, because that is mail you asked for and are waiting on; an explicit **Never important senders** rule still wins. A sign-in link in bulk mail or in a spam folder is the exception: a reset lure is the commonest phishing, so it is hidden all the same but kept for the digest, and every output carries a warning not to open it unless you asked for it. Only an always-important rule, or with local judging switched off the model judging from the sender alone, can push it.

In the page these messages say they were judged by mailsift, which is not the keyword fallback used when the LLM fails ("keywords (the model failed)"). It is a heuristic: a link mail it does not recognise is triaged like any other message.
