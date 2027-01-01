---
paths:
  - "daemon/src/{messages,send-message*,message-frame*,inbox-cli,leader-messages*,local-socket,mcp}.ts"
  - "daemon/test/{messages,message-layering,message-route-handler}*.ts"
  - "shared/src/messages*.ts"
  - "scheduler/src/message-route.ts"
  - "claude-mods/**"
---

# Session messages

Requirements, not observations. DESIGN.md's "Session messages" and its "Cross-machine" and "Replies by
handle" subsections are the record; docs/messaging.md keeps the spikes and D1–D4. CLAUDE.md's recurring
rules (peer-pid binding, data-channel stdouts, no text in logs, a new act is a threat-model change) hold
throughout.

## Local delivery: the `message` and `inbox` frames

- The local socket's fourth and fifth frame kinds are `message` (`send_message`,
  `daemon/src/send-message.ts`) and `inbox` (the `inbox` mod's `seance inbox` child,
  `daemon/src/messages.ts`). Both are bound only by peer pid: refused `unbound` where the host names no
  peer (`peerPidSupported`; an `inbox` listener there is told `unsupported`, not `unbound`, since no retry
  can bind) or the pid came back null, never falling back to a claimed pane. Giving either frame any
  other act, or binding by a field, is a threat-model change.
- `inbox` is the first frame that hands text out, and binds once at accept. There is one listener per
  pane, closed (lazily, at the next send or listen) when the pane's task changes. Every bound pane is
  acked, an untasked one included: no task id reaches it, but a reply by handle (below) can.
- The daemon's inbox is memory only (32 messages, `4 × MESSAGE_MAX`), cleared on `ended`, rebind and
  restart.
- A message addressed by task id is delivered only to a live pane carrying a task this machine's launch
  ledger holds, and a sender counts as tasked only when the ledger holds its pane's task.
- Text is never in argv: `--append-system-prompt` carries only constants, the autonomy level's rules
  (`autonomySystemPrompt`) and, on tasked spawns, `STANDING_INSTRUCTION`.
- The mod delivers only by `$.prompt.submit` or `$.session.append`, never `asUser`, `$.prompt.fill` or
  tmux keys.
- The mod holds a question or `wake` note only while the main loop's turn runs, and submits what waited as one prompt of
  verbatim pushes. A request is never held, folded or cancelled by a read: the owner's reply is one. What waits is in
  `$.state` until its prompt entered, and only the main loop's `read_messages` may take a message out of it.
- A sending task may send 20 messages a minute and 200 an hour.
- The daemon's second way into a pane's inbox is `Messages.deliverAsCustodian` (a custodian `nudge`): it
  binds no peer (the `custodian` frame was bound to the round's pane) and has no rate bucket (the verb's
  counts bound it), but it addresses only a live pane carrying a task the ledger holds, and only the pid
  and task the verb counted under.
- `send-message.ts` and `message-frame.ts` are in `seance mcp`'s closure, and `inbox-cli.ts` is silent
  because its stdout is the mod's data channel.

## The owner's reply

DESIGN.md, "Session messages", "The owner's reply", and the Threat model's "The owner's reply is the
owner's turn"; docs/pwa-reply.md.

- `owner-reply` is the owner's sealed act (CLAUDE.md): only sealed `from: "app"` on the relay leg,
  parsed by `parseOwnerReplyRequest` into a fresh value, named by no daemon module but `handlers.ts`
  (and `audit.ts`'s origin), and on none of `LOCAL_OPS`, `BROKER_OPS` or MCP; `deliverAsOwner` and
  `ownerMessage` stay out of `seance mcp`'s and the broker client's closures
  (`message-layering.test.ts`). It never goes through the leader.
- The daemon's third way into a pane's inbox is `Messages.deliverAsOwner`: no peer binding (the sealed
  op bound the caller), one `owner` bucket per daemon at `MESSAGE_RATE`, a task target only at a live
  pane carrying a task the ledger holds, an untasked one only through `Conversations.untaskedAt` (the
  checks `session-tag` makes, one function) and then only for that `claude` (`only`).
- Only the daemon renders the owner's header (`ownerMessage`), as one `request` line, its `push` whole
  (never a stub, at most `MESSAGE_PUSH_MAX`, else `too_long`), under a fresh line id that enters no
  handle table. `MESSAGE_KINDS`, `parseMessageFrame`, an adapter's `deliver` and a custodian verb never
  choose it, and every other sender's body stays `fenced`. Giving any of them a way to render it is a
  threat-model change.
- A reply carries the user's full authority, approvals included (the owner's decision, 2026-12-08); its
  wrapper and both standing instructions say only an unfenced header is the user (the fence is the defence,
  not the header's place in a turn).
  It still never answers a dialog: a pane waiting on any (`needs-input`, whatever its reason) gets the
  reply queued and the answer `waiting`. A task with no pane yet within its launch grace is `starting`.
- It is de-duplicated by the app's `id` for `REPLAY_RETAIN_MS`, at most `OWNER_REPLAY_MAX` ids, and the
  app's id reaches no line, log or session.
- One audit line per reply under origin `owner-reply` (a task id or the constant `untasked`, byte
  count, `waiting`, outcome), never a `message` line, text, id, pane or conversation id.
- `CAPABILITIES.ownerReply` is advertised only beside `messages`; a client offers a reply only to a
  machine advertising it.

## A Codex session: the daemon's own inbox

DESIGN.md, "Session messages", "A Codex session"; docs/codex.md item 12.

- A Codex pane's listener is registered only by the daemon (`Messages.attachCodex`, from `codexSessions`
  for the connection it holds), never by a frame: an `inbox` frame bound to a Codex pane is refused
  `unbound`. `attachCodex` registers nothing for a pane that is not a live Codex pane of ours, and the
  session key it binds is the server's (`sessionProcessOf(…, "codex")`), the one `seance mcp` binds to.
- Everything upstream of the listener is shared: a Codex-only path for binding, grace, handles, receipts,
  adapters, watches or nudges is a threat-model change.
- Delivery (`codex/delivery.ts`) keeps D4: a question, request or `wake` note is `turn/steer`, else
  `turn/start`; any other note is steered, else `thread/inject_items` into the idle thread, never starting
  one. A refused turn's message is injected, never dropped, and never under a running turn; what no request
  carried is held, in order, for the next one the server takes or the next connection, a waking one
  keeping its wake. Held messages keep the inbox's caps and are memory only. The text is the rendered line, as an input item, never argv, a
  file or a log line; `developerInstructions` carries only `CODEX_STANDING_INSTRUCTION`, on tasked
  `thread/start`s.

## A session with no task

**It is reached only as a reply, by the id of a message it sent, by an adapter on its own machine
through a subscription the session made by messaging it, keyed by its verified conversation id, by
the owner's reply at its pane and verified conversation id (below), or by its own id (next section)**
(DESIGN.md "Replies by handle", "Adapters", "The owner's reply" and "By the session's own id";
docs/messaging.md D3, amended; "Tags and session identity").

- The subscription is kept at rest in `conversations.json`, refused when two live processes claim the
  id, usable only over that adapter's stdin.
- A reply's `message` frame carries `inReplyTo` and no `to` (or the same id as `to`, which is the same
  reply).
- Two memory-only tables, with no age limit (docs/messaging.md D3, 2026-12-30) and `REPLY_HANDLE_MAX`
  entries each (past the cap the oldest entry of the busiest pane goes, a note's before a question's),
  hold a handle: `sent` (ids this daemon minted, for the asker) and `received` (ids placed in a pane,
  for the replier).
- A message id is `crypto.randomUUID`, so the id is a bearer handle and no audit line, log line or warn
  carries one (the audit names the recipient as the constant `reply`).
- **Every entry binds the `claude` process, not the pane and its pid alone** (`Bound.session`:
  `<pid>:<start time>` of the innermost process on the peer's chain, peer first, that is called `claude`
  (`sessionOf`, read by `processNames`; a name is a hint any process can take, and only the innermost
  counts, so a wrapper script named `claude` is never the session), never from the pane's start command,
  `BoundPane.ours`, nor the executable's path). None on the chain is no session: that peer still sends by
  task id and listens where its task was launched here, but holds no handle, `sent` entry, `received`
  entry or `wake`. Why: a hand-started session's pane process is the shell, which outlives a restarted
  `claude`, and no `ended` fires for an untasked pane.
- A reply is accepted only from the pane, pid, task (null staying null) and session the message was
  placed for (`unknown` otherwise, in the sender's own rate bucket), and reaches the asker only at the
  pane, pid, task and session the `sent` entry names, while that `claude` still runs, the same process
  by start time as well as pid (`ended` otherwise): held for no other session, never given to the next
  `claude` in the same pane, and a held reply meets a listener of its own session only (`only`).
- A handle ends with its session, never by a clock: every send, listen and delivery drops (`sweep`) those whose
  pane, pid or task no longer stands or whose `claude` no longer runs, and a listener's bind drops every handle of
  its pane made for another pane process or task, or for a session that no longer runs. A session's `leave` to an
  adapter drops its `sent` entries for that adapter and mints none.
- A reply to an asker on another machine goes through the leader as a `session-message` carrying
  `replyTo` (`{id, deviceId}`) and no `to`. The leader resolves nothing for it, forwards it to
  `replyTo.deviceId` only while that machine advertises `CAPABILITIES.messageReply` (`unsupported`
  otherwise), with `origin` the sealer's id (what a later reply routes back to), and the target daemon's
  own `sent` table decides. A client sends a reply to another machine only after the verified-leader
  gate for `messageReply` (`messageRouteGate("reply")`).
- `wake` is on an inbox line only when the daemon's own `sent` table says the message answers a question
  or request that this pane's session sent (never from a frame), and only on that session's listener, or
  when an adapter's `deliver` carried `wake: true` (the adapter's own frame, on stdin, never a
  session's); the mod then submits even a note.

## By the session's own id (`toSession`)

DESIGN.md, "Session messages", "By the session's own id". For any live session, tasked or not.

- `toSession` is a whole conversation id or remote session id (`isSessionAddressId`), a field of its own in
  the `message` frame, `session-message` and `deliver-message`, never beside `to`, `replyTo` or `taskId`. Never
  a prefix, a window name, a pane or a `cshk_` key.
- The daemon holding the session decides, at the act, through `Conversations.addressed` alone, never the
  sender's lookup, a tag or a report: a conversation id by `atAct`, a remote session id by `bridgeSessionId`
  in the live process's own file. No holder is `ended` or `unverified`, two are `ambiguous`; it never guesses
  and never follows a successor chain.
- It is placed for that one `claude` process (`only`) on a listener connected at that moment (`now`), never
  held and never `sent`.
- The leader resolves and keeps nothing for it, and forwards it to `toSession.deviceId` only while that
  machine advertises `CAPABILITIES.messageSession` (`unsupported` otherwise).
- A client looks the id up first (`locateSession`, whole values only) and sends to one machine: none, or two
  machines, is refused with nothing sent, and another machine only after the verified-leader gate for
  `messageSession`. A `cshk_` secret is dropped at the parse (`parseSessionAddressInput`) and echoed nowhere.
- It counts in the sender's one bucket, with every kind and size limit a task address has. No audit line,
  log line, warn or receipt carries the id: the audit names the recipient as the constant `session`.

## Cross-machine: the leader routes and keeps nothing

DESIGN.md, "Session messages", "Cross-machine".

- A `message` frame carries `route` only as `"ask"` or `"send"`. `ask` is answered `remote` (in a rate
  bucket of its own, same limits, so a loop of asks is bounded and a routed message is one count in each
  bucket), and `seance mcp` sends `send` only after it found the **verified** leader advertising
  `CAPABILITIES.messageRoute` (`messageRouteGate`), never on the daemon's own word. That gate is the
  client's: the daemon routes any `send` a bound pane makes, and what binds the message is the leader's
  admit rule below, never an assumption that the sender was gated. A frame with no `route` is answered
  as before (`unknown`/`ended`), never `remote`.
- A routed text is held to `MESSAGE_ROUTE_MAX` of JSON-escaped bytes. The daemon sends `session-message`
  only sealed `from` its own device id (or in process), with `fromTask` only for a task its own ledger
  holds.
- The leader honours it only when it is not sealed `from: "app"`, parsed by `parseSessionMessage` into a
  fresh value, past the one `schedulerGuard`, and sealed by a registered machine; a `fromTask` only when
  the leader's own list places or reserves that task on the sealer (`elsewhere` is dropped with no
  receipt; `absent`, a pruned task, is forwarded without naming `fromTask`, its receipt still going to
  the sealer, whose own ledger bound it).
- The sender's machine name reaches the receiver's wrapper only through `displayTitle`'s scrub, cut to
  `ROUTING_ID_MAX_LENGTH`.
- The leader resolves the target only through its own list (`resolveMessageTarget`), forwards
  `deliver-message` only to a connected machine advertising both `messages` and `messageRoute` (this
  leader's own machine, when the registry lacks it, is delivered to in process: the leader is that
  daemon), for the task its own resolution chose (`settled` only for a finished record), sends
  `message-receipt` (ids, kind and an outcome; never text) only to the machine that sealed the message,
  keeps nothing and logs no line per message, title or id, only a drop or a failed forward or receipt
  that names a task or machine id.
- A daemon acts on `deliver-message` and `message-receipt` only sealed `from` the scheduler (or in
  process), through their own parsers; delivers only to a live pane carrying a task its own launch ledger
  holds, or that a `deliver-message` names and a live pane of ours carries, whose lost launch it first adopts
  (scheduler.md, "The launch ledger"; any other is `unknown`), or, for a `replyTo`, to the pane and session its
  own `sent` table names; de-duplicates a forward by message id, and a receipt by id and outcome, for
  `REPLAY_RETAIN_MS`; and hands a receipt only to the pane its own `sent` table says sent that message
  (an untasked sender's only way, to its session alone) or else the pane carrying the sending task, as
  the one fixed line `receiptNote` makes per outcome, never message text. A `delivered` receipt whose send still waits
  (`RECEIPT_WAIT_MS`) is that send's answer and no note; every other outcome is a note at once, never only an answer.
- A third audit line, `dir=receipt`, carries ids, kind and outcome with `bytes=-`.
