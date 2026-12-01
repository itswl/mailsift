# mailsift signal event v1

mailsift keeps the existing `mail` / `triage` webhook payload and adds a
source-neutral `signal` object. This lets a downstream work system consume a
small event without copying the message body through every hop.

```json
{
  "schema": "signal.v1",
  "source": "mailsift",
  "type": "email.received",
  "source_event_id": "<message-id>",
  "occurred_at": "2026-09-16T10:00:00.000Z",
  "title": "Domain renewal notice",
  "summary": "example.com expires on 2026-09-20; renew it to avoid service interruption.",
  "priority": "critical",
  "dedup_key": "account@example.com|<message-id>",
  "evidence_ref": {
    "kind": "mcp",
    "uri": "mailsift://imap/account%40example.com/%3Cmessage-id%3E"
  },
  "payload": {
    "account": "account@example.com",
    "account_label": "personal",
    "provider": "imap",
    "folder": "INBOX",
    "in_spam": false,
    "from": "billing@example.com",
    "from_name": "Example Billing",
    "category": "Renewal",
    "deadline": "2026-09-20",
    "has_attachments": false
  }
}
```

The event contains a decision-ready summary and metadata, not the raw body.
Consumers that need more context use the `evidence_ref` URI with the mailsift MCP
server's Resource API, authenticated with an agent's token as the Bearer credential
(Agents → Add agent; an observer, which only reads, is enough), over HTTPS or from
a localhost address.

The IMAP Resource fetches a bounded normalized body on demand, in read-only mode,
and does not persist it. Lookup is bounded by `MCP_LIVE_BODY_CHARS`,
`MCP_LIVE_SOURCE_BYTES`, `MCP_LIVE_LOOKBACK_DAYS`, and
`MCP_LIVE_SEARCH_MAX_MESSAGES`; an over-limit lookup fails rather than scanning
without a bound. The reference contains identifiers only; it never carries
credentials or tokens.

## A message an agent hands over

When an agent hands a message to the owner (`hand_to_owner`, see
[Handing over](agent-model.md#handing-over)), the webhook is told of it again, at once,
in the same shape. It names the same message as its first notification:
`type` is still `email.received`, and `source_event_id`, `dedup_key`,
`evidence_ref` and `occurred_at` (when the message arrived, not when it was handed
over) are what they were, so a consumer that drops a repeated `dedup_key` drops
the handover too. What differs:

- `priority` is at least `warning`, whatever the message was judged.
- `summary` begins with the agent's line, `Handed to you by <agent>: <reason>`
  (in the language summaries are written in), followed by the stored summary.
- `payload.provider` is empty.
- In the `mail` / `triage` payload beside it, `triage.decided_by` is `agent` and
  `triage.action_required` is `true`.

While an agent is at work, a first notification can also come later than the
message: when the agent's first look ends (`AGENT_HOLD_SECONDS`), or, for a message
an agent took, when it gives the message back or its time runs out
(`AGENT_TAKEN_MINUTES`). It does not come at all for a message the agent settled
first. See [The first look](agent-model.md#the-first-look).
