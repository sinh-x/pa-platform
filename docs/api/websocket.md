# WebSocket Protocol

The pa-platform Agent API exposes two WebSocket endpoints and one SSE stream endpoint for real-time communication. This document covers the hub event protocol (`/ws`), the interactive session protocol (`/ws/session`), and the SSE stream format (`GET /api/sessions/:id/stream`).

> **Source of truth:** `packages/pa-core/src/agent-api/ws/hub.ts`, `packages/pa-core/src/agent-api/ws/session-hub.ts`, `packages/pa-core/src/agent-api/ws/watchers.ts`, `packages/pa-core/src/agent-api/index.ts`, `packages/pa-core/src/agent-api/routes/sessions.ts`.
> **Base URL:** `ws://127.0.0.1:9848`
> **Last updated:** 2026-08-13

## Overview

`ppa serve` exposes `/ws` for shared PA change notifications. The message and
heartbeat contracts below do not start deployments. `/ws/session` remains a
compatibility endpoint for bounded errors only; it does not run sessions.

## Hub Events (`/ws`)

Connect to `ws://127.0.0.1:9848/ws` to receive push notifications when platform files change. The server broadcasts `WsEvent` JSON messages to every connected client. Clients are expected to respond to `ping` events with a `pong` message (see [Ping / Pong Behavior](#ping--pong-behavior)).

### Connection Lifecycle

1. **Open** — the server registers the client with the hub (`hub.addClient(ws)`). No handshake message is sent.
2. **Messages from client** — the server parses each message as JSON; if the parsed object has `type: "pong"`, the hub records a pong timestamp for that client. All other client messages are ignored (non-JSON messages are silently dropped).
3. **Close** — the server removes the client from the hub (`hub.removeClient(ws)`).
4. **Error** — the server removes the client from the hub.

> Live updates are always enabled in `pa-core serve` — the start command hardcodes `enableLiveUpdates: true` when creating the app (see [server-lifecycle.md §5.1](./server-lifecycle.md#51-start)). There is no flag to toggle live updates. The `/ws` endpoint always starts file-watchers and broadcasts events (along with `ping` heartbeats) to connected clients.

### Event Types (6)

Every event is a JSON object matching the `WsEvent` interface:

```typescript
interface WsEvent {
  type: "new-inbox-item" | "inbox-item-moved" | "deployment-status-change" | "ticket-changed" | "bulletin-update" | "ping";
  data?: Record<string, unknown>;
  timestamp: string; // ISO 8601 UTC
}
```

The six event types, in the order defined by `WsEventType`:

#### 1. `new-inbox-item`

Broadcast when a new `.md` file appears in the Sinh inputs inbox directory (`<sinh-inputs>/inbox/`). Detected by comparing the current directory listing against the previously known set.

```json
{
  "type": "new-inbox-item",
  "data": {
    "filename": "2026-08-13-idea.md",
    "title": "Note to Self"
  },
  "timestamp": "2026-08-13T10:24:01.123Z"
}
```

| `data` field | Type | Description |
|--------------|------|-------------|
| `filename` | `string` | The markdown filename (e.g. `2026-08-13-idea.md`). |
| `title` | `string` | The first `# ` heading of the file, or the filename without the `.md` extension if no heading is present. |

#### 2. `inbox-item-moved`

Broadcast when a previously known inbox `.md` file is no longer present in the inbox directory (moved, renamed, or deleted).

```json
{
  "type": "inbox-item-moved",
  "data": {
    "filename": "2026-08-12-old.md",
    "from": "inbox",
    "to": "unknown"
  },
  "timestamp": "2026-08-13T10:25:00.000Z"
}
```

| `data` field | Type | Description |
|--------------|------|-------------|
| `filename` | `string` | The markdown filename that disappeared. |
| `from` | `string` | Always `"inbox"` (the watched source directory). |
| `to` | `string` | Always `"unknown"` (the destination is not tracked). |

#### 3. `deployment-status-change`

Broadcast when a new row is appended to the deployment registry SQLite database (`registry.db`). The event `data` contains the full latest registry entry (a `RegistryEvent` object — see [Data Models](./data-models.md#registryevent)).

```json
{
  "type": "deployment-status-change",
  "data": {
    "deployment_id": "d-443e6d",
    "team": "builder",
    "event": "completed",
    "timestamp": "2026-08-13T10:30:00.000Z",
    "status": "success",
    "summary": "Phase 3 complete"
  },
  "timestamp": "2026-08-13T10:30:00.001Z"
}
```

| `data` field | Type | Description |
|--------------|------|-------------|
| *(any `RegistryEvent` field)* | *(varies)* | The full latest registry row, spread into `data`. See [`RegistryEvent`](./data-models.md#registryevent) for all fields. |

#### 4. `ticket-changed`

Broadcast when a ticket JSON file in the tickets directory is created or modified (mtime changes). Compares the current file set and mtimes against the previously known snapshot.

```json
{
  "type": "ticket-changed",
  "data": {
    "ticketId": "PAP-132"
  },
  "timestamp": "2026-08-13T10:31:00.000Z"
}
```

| `data` field | Type | Description |
|--------------|------|-------------|
| `ticketId` | `string` | The ticket id — the JSON filename without the `.json` extension. Excludes `counter.json` and `audit.jsonl`. |

#### 5. `bulletin-update`

Broadcast when a markdown file in the active bulletins directory (`<bulletins>/active/`) is created, modified (mtime change), or removed.

```json
{
  "type": "bulletin-update",
  "data": {
    "bulletinId": "B-007"
  },
  "timestamp": "2026-08-13T10:32:00.000Z"
}
```

| `data` field | Type | Description |
|--------------|------|-------------|
| `bulletinId` | `string` | The bulletin id — the markdown filename without the `.md` extension. The same event type is used for create, update, and delete (clients should re-fetch to determine the current state). |

#### 6. `ping`

Server-initiated heartbeat. Sent on a fixed interval to every connected client. A client that does not respond with a `pong` message within the pong timeout is disconnected.

```json
{
  "type": "ping",
  "timestamp": "2026-08-13T10:33:00.000Z"
}
```

| field | Type | Description |
|-------|------|-------------|
| `type` | `"ping"` | Always `"ping"`. |
| `timestamp` | `string` | ISO 8601 UTC — generated at send time via `new Date().toISOString()`. Note: this is the `WsEvent.timestamp`, not a separate field. |

> The `ping` event has no `data` field. See [Ping / Pong Behavior](#ping--pong-behavior) for the full lifecycle.

### Ping / Pong Behavior

The hub maintains a heartbeat loop (`hub.startPing()`) that runs on a fixed interval. This loop is started alongside file-watchers when live updates are enabled.

| Parameter | Default | Configurable via | Description |
|-----------|---------|------------------|-------------|
| `pingIntervalMs` | `30000` (30s) | `WsHubOptions.pingIntervalMs` | How often a `ping` event is sent to each client. |
| `pongTimeoutMs` | `60000` (60s) | `WsHubOptions.pongTimeoutMs` | Maximum elapsed time since the last pong before a client is considered dead. |

**Server-side loop** (every `pingIntervalMs`):

1. For each connected client, compute `now - lastPong`.
2. If `now - lastPong > pongTimeoutMs`, close the client socket and remove it from the hub.
3. Otherwise, send a `{"type":"ping","timestamp":"<ISO>"}` event.

**Client response** — when a client receives a `ping` event, it should send back a JSON message:

```json
{ "type": "pong" }
```

The server's `onMessage` handler parses each incoming message; if `type === "pong"`, it calls `hub.recordPong(ws)`, which updates `lastPong` to `Date.now()`. Non-JSON or non-`pong` messages from the client are ignored (the hub does not echo or process them).

> **Initial state:** When a client connects, `lastPong` is initialized to `Date.now()`, giving the client a full `pongTimeoutMs` window to respond to its first ping.

### Reconnection Notes

The WebSocket hub is a **stateless broadcast** — there is no per-client message queue or replay buffer. Clients that disconnect and reconnect will miss any events broadcast during the disconnection. Recommended client strategy:

1. **Connect** to `ws://127.0.0.1:9848/ws`.
2. **Respond** to every `ping` event with `{"type":"pong"}` within 60 seconds.
3. **On close/error**, reconnect with exponential backoff. Start at ~1s, double up to ~30s, reset on a stable connection.
4. **After reconnecting**, re-fetch the current state via the REST API:
   - `GET /api/tickets` (for `ticket-changed` events)
   - `GET /api/bulletin` (for `bulletin-update` events)
   - `GET /api/deployments` (for `deployment-status-change` events)
   - `GET /api/inbox` or inspect the inbox directory (for `new-inbox-item` / `inbox-item-moved` events)
5. **Treat events as invalidation hints, not diffs.** Each event tells you *what changed* (a ticket id, a bulletin id, a deployment), not *how it changed*. Always re-fetch the resource to get the current state.

> The server does not send a "you missed N events" message on reconnect. There is no event id, sequence number, or cursor.

---

## Session requests (`/ws/session`)

The socket remains available, but `start` and `resume` reply with an `error`
event (`type`, `message`, `timestamp`). They never allocate a session or spawn a
child. No default runtime is inferred. Use an eligible PPA CLI route to start or
resume a deployment. An existing record is not permission to resume it.

`GET /api/sessions/:id/stream` returns `404`: either the session is unknown or
it is a metadata-only deployment registration with no live stream.
