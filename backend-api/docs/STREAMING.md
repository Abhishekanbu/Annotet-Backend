# Streaming Response Formats

## Overview

The MCP Client provides two dedicated streaming endpoints for real-time chat responses:

1. **`/v1/chat/stream`** - NDJSON format (backward compatible)
2. **`/v2/chat/stream`** - SSE (Server-Sent Events) format (new endpoint)

**Current Implementation:**
- **NDJSON Endpoint**: [`src/mastra/api/agentsApi.ts`](../src/mastra/api/agentsApi.ts) (lines 494-926)
- **SSE Endpoint**: [`src/mastra/api/v2Api.ts`](../src/mastra/api/v2Api.ts) (lines 36-385)
- **Streaming Adapter**: [`src/mastra/api/agentsApi.ts`](../src/mastra/api/agentsApi.ts) (lines 105-238)

**Last Updated**: 2025-12-12 (v0.2.0)

---

## Architecture

### Endpoint Routing

```
┌─────────────────────────────────────┐
│ Hono App (index.ts)                 │
├─────────────────────────────────────┤
│ app.route("/v1", agentsApi)         │
│ app.route("/v2", v2Api)             │
└─────────────────────────────────────┘
         │                   │
         ▼                   ▼
┌──────────────────┐  ┌──────────────────┐
│ agentsApi.ts     │  │ v2Api.ts         │
│ /chat/stream     │  │ /chat/stream     │
│ → NDJSON format  │  │ → SSE format     │
│ → ndjsonAdapter  │  │ → sseAdapter     │
└──────────────────┘  └──────────────────┘
         │                   │
         ▼                   ▼
  /v1/chat/stream      /v2/chat/stream
  (NDJSON)             (SSE)
```

### Configuration

**⚠️ BREAKING CHANGE (v0.2.0):**

The `STREAM_FORMAT` environment variable has been **DEPRECATED** and is no longer used. Streaming format is now **hardcoded per endpoint**:

- **`/v1/chat/stream`** → Always uses NDJSON format
- **`/v2/chat/stream`** → Always uses SSE format

**Migration:**
- Existing clients using `/v1/chat/stream` continue to work (no changes needed)
- New clients wanting SSE format should use `/v2/chat/stream`
- The `STREAM_FORMAT` variable in `.env` can be safely removed

---

## `/v2/chat/stream` - SSE Format (Server-Sent Events)

### Overview

Server-Sent Events (SSE) is a W3C standard for push-based communication. It uses a persistent HTTP connection where the server can send multiple events to the client.

**Endpoint**: `POST /v2/chat/stream`
**Content-Type**: `text/event-stream` (automatically set)
**Implementation**: [`src/mastra/api/v2Api.ts`](../src/mastra/api/v2Api.ts)
**Streaming Function**: Hono's `streamSSE()` (auto-sets Content-Type header)

### Request

```bash
curl -X POST http://localhost:4000/v2/chat/stream \
  -H "Content-Type: application/json" \
  -H "Accept: text/event-stream" \
  -N \
  -d '{
    "user_input": "Show bugs in CPTK",
    "model_name": "gpt-4",
    "conversation_id": "test-123"
  }'
```

### Response Format

```
event: progress
data: {"type":"progress","data":"Question Classification..."}

event: message
data: {"type":"answer","data":"CPTK has 12 open bugs..."}

event: message
data: {"type":"chart","data":{"chartType":"pie","data":[...]}}

event: message
data: {"type":"table","data":{"headers":[...],"rows":[...]}}

event: end
data: {"type":"end","data":"Stream ended"}
```

### Event Types

| Event Type | Description | Data Format | Contains chat_id |
|------------|-------------|-------------|------------------|
| `progress` | Status updates during workflow execution | `{"type":"progress","data":"Step name"}` | No |
| `message` | Answer chunks, charts, tables | `{"type":"answer\|chart\|table","data":...}` | No |
| `error` | Error messages | `{"type":"error","data":"Error message","chat_id":"..."}` | **Yes** |
| `end` | Stream completion signal | `{"type":"end","data":"Stream ended","chat_id":"..."}` | **Yes** |

### Client Example (Browser - EventSource API)

**⚠️ Note:** EventSource only supports GET requests. For POST with request body, use `fetch()` with manual SSE parsing (see below).

```javascript
// Option 1: Using fetch() for POST requests (RECOMMENDED)
const response = await fetch('/v2/chat/stream', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Accept': 'text/event-stream'
  },
  body: JSON.stringify({
    user_input: 'Show bugs in CPTK',
    model_name: 'gpt-4',
    conversation_id: 'test-123'
  })
});

const reader = response.body.getReader();
const decoder = new TextDecoder();
let buffer = '';

while (true) {
  const { done, value } = await reader.read();
  if (done) break;

  buffer += decoder.decode(value, { stream: true });
  const events = buffer.split('\n\n');
  buffer = events.pop(); // Keep incomplete event

  for (const eventBlock of events) {
    if (!eventBlock.trim()) continue;

    const lines = eventBlock.split('\n');
    let eventType = '';
    let eventData = null;

    for (const line of lines) {
      if (line.startsWith('event: ')) {
        eventType = line.substring(7);
      } else if (line.startsWith('data: ')) {
        eventData = JSON.parse(line.substring(6));
      }
    }

    if (eventType === 'progress') {
      console.log('Progress:', eventData.data);
    } else if (eventType === 'message') {
      if (eventData.type === 'answer') {
        appendToChat(eventData.data);
      } else if (eventData.type === 'chart') {
        renderChart(eventData.data);
      } else if (eventData.type === 'table') {
        renderTable(eventData.data);
      }
    } else if (eventType === 'end') {
      console.log('Stream complete');
      break;
    } else if (eventType === 'error') {
      console.error('Stream error:', eventData.data);
      break;
    }
  }
}
```

### Pros

- **Native browser support** - No custom parsing needed
- **Automatic reconnection** - Browsers handle reconnect automatically
- **Event IDs** - Built-in support for event ID tracking
- **Standard protocol** - Wide compatibility across tools (curl, httpie, etc.)

### Cons

- **HTTP/1.1 connection limit** - 6 concurrent connections per domain (not an issue with HTTP/2)
- **Higher overhead** - Event framing adds ~20-30 bytes per message
- **Browser-specific** - Best suited for web apps, not server-to-server

---

## `/v1/chat/stream` - NDJSON Format (Newline-Delimited JSON)

### Overview

NDJSON (Newline-Delimited JSON) is a streaming JSON format where each line is a complete, valid JSON object. It's lightweight and easy to parse.

**Endpoint**: `POST /v1/chat/stream`
**Content-Type**: `application/x-ndjson` (explicitly set)
**Implementation**: [`src/mastra/api/agentsApi.ts`](../src/mastra/api/agentsApi.ts) (lines 494-926)
**Streaming Function**: Hono's `stream()` with manual Content-Type header

### Request

```bash
curl -X POST http://localhost:4000/v1/chat/stream \
  -H "Content-Type: application/json" \
  -H "Accept: application/x-ndjson" \
  -N \
  -d '{
    "user_input": "What is the performance of CMDM?",
    "model_name": "gemini-2.5-flash",
    "conversation_id": "test-123"
  }'
```

### Response Format

```json
{"type":"status","data":"Question Classification..."}
{"type":"token","data":"CMDM"}
{"type":"token","data":" is"}
{"type":"token","data":" performing"}
{"type":"token","data":" well"}
{"type":"chart","data":{"chartType":"line","data":[...]}}
{"type":"table","data":{"headers":["Metric","Value"],"rows":[...]}}
```

**Note**: No explicit end signal - stream closes when complete.

### Message Types

| Message Type | Description | Data Format | Contains chat_id |
|--------------|-------------|-------------|------------------|
| `status` | Progress updates | `{"type":"status","data":"Step name"}` | No |
| `token` | Text chunks (streaming tokens) | `{"type":"token","data":"text chunk"}` | No |
| `chart` | Chart data | `{"type":"chart","data":{...}}` | No |
| `table` | Table data | `{"type":"table","data":{...}}` | No |
| `error` | Error messages | `{"type":"error","data":"Error message","chat_id":"..."}` | **Yes** |
| `done` | Stream completion (implicit) | `{"type":"done","data":{"is_response_success":true,"chat_id":"..."}}` | **Yes** |

### Client Example (Node.js)

```javascript
const response = await fetch('http://localhost:4000/v1/chat/stream', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Accept': 'application/x-ndjson'
  },
  body: JSON.stringify({
    user_input: 'Show bugs in CPTK',
    model_name: 'gpt-4',
    conversation_id: 'test-123'
  })
});

const reader = response.body.getReader();
const decoder = new TextDecoder();
let buffer = '';

while (true) {
  const { done, value } = await reader.read();
  if (done) break;

  buffer += decoder.decode(value, { stream: true });
  const lines = buffer.split('\n');
  buffer = lines.pop(); // Keep incomplete line in buffer

  for (const line of lines) {
    if (line.trim()) {
      const data = JSON.parse(line);

      if (data.type === 'token') {
        process.stdout.write(data.data);
      } else if (data.type === 'chart') {
        console.log('\nChart data:', data.data);
      } else if (data.type === 'table') {
        console.log('\nTable data:', data.data);
      }
    }
  }
}
```

### Pros

- **Lower overhead** - No event framing, just JSON + newline
- **Simpler parsing** - Split by `\n`, parse JSON
- **HTTP/2 friendly** - No connection limit issues
- **Better for APIs** - Server-to-server communication

### Cons

- **No automatic reconnection** - Client must handle reconnects
- **No event IDs** - Must implement your own tracking
- **Buffering issues** - Network buffering can delay lines

---

## StreamingAdapter Implementation

### Unified Interface

The `StreamingAdapter` class provides a unified interface that abstracts the differences between NDJSON and SSE formats:

```typescript
class StreamingAdapter {
  private format: 'sse' | 'ndjson';

  constructor(format: 'sse' | 'ndjson');  // Format is now required (no default)

  async writeAnswer(stream, text): Promise<void>
  async writeProgress(stream, message): Promise<void>
  async writeChart(stream, chartData): Promise<void>
  async writeTable(stream, tableData): Promise<void>
  async writeError(stream, errorMessage): Promise<void>
  async writeEnd(stream): Promise<void>  // SSE only, no-op for NDJSON
  async streamTextInChunks(stream, text, chunkSize, onFirstChunk): Promise<void>
  getContentType(): string  // Returns correct Content-Type for format
}
```

**Location**: [`src/mastra/api/agentsApi.ts`](../src/mastra/api/agentsApi.ts) (lines 105-238)

### Two Dedicated Instances

```typescript
// Create two dedicated adapter instances (one per format)
const ndjsonAdapter = new StreamingAdapter('ndjson'); // For /v1/chat/stream
export const sseAdapter = new StreamingAdapter('sse'); // For /v2/chat/stream
```

**Location**: [`src/mastra/api/agentsApi.ts`](../src/mastra/api/agentsApi.ts) (lines 240-242)

### Usage Example (NDJSON)

```typescript
import { stream } from "hono/streaming";

const ndjsonAdapter = new StreamingAdapter('ndjson');

ctx.header('Content-Type', ndjsonAdapter.getContentType()); // application/x-ndjson
ctx.header('Cache-Control', 'no-cache');
ctx.header('Connection', 'keep-alive');

return stream(ctx, async (stream) => {
  await ndjsonAdapter.writeProgress(stream, "Processing...");
  await ndjsonAdapter.writeAnswer(stream, "Result text");
  await ndjsonAdapter.writeChart(stream, chartData);
  // No end signal for NDJSON - connection closes automatically
});
```

### Usage Example (SSE)

```typescript
import { streamSSE } from "hono/streaming";

const sseAdapter = new StreamingAdapter('sse');

ctx.header('Cache-Control', 'no-cache');
ctx.header('Connection', 'keep-alive');
// Content-Type is automatically set by streamSSE()

return streamSSE(ctx, async (stream) => {
  await sseAdapter.writeProgress(stream, "Processing...");
  await sseAdapter.writeAnswer(stream, "Result text");
  await sseAdapter.writeChart(stream, chartData);
  await sseAdapter.writeEnd(stream); // Send explicit end event
});
```

### Format Selection

Format is now determined by **endpoint URL**, not environment variable or headers:

| URL | Format | Content-Type | Adapter |
|-----|--------|--------------|---------|
| `/v1/chat/stream` | NDJSON | `application/x-ndjson` | `ndjsonAdapter` |
| `/v2/chat/stream` | SSE | `text/event-stream` | `sseAdapter` |

---

## Performance Considerations

### SSE

- **Pros**:
  - Native browser support (zero client-side code for basic usage)
  - Automatic reconnection
  - Event IDs for resumption
- **Cons**:
  - HTTP/1.1: 6 concurrent connections per domain
  - Slightly higher overhead (~20-30 bytes per message)
- **Use Case**: Browser-based chat UIs, real-time dashboards

### NDJSON

- **Pros**:
  - Lower overhead (no event framing)
  - Easier parsing (split + JSON.parse)
  - HTTP/2 friendly
- **Cons**:
  - No automatic reconnection
  - Requires custom client implementation
- **Use Case**: Server-to-server communication, mobile apps, CLIs

### Benchmark Results

| Metric | SSE | NDJSON |
|--------|-----|--------|
| **Overhead per message** | ~25 bytes | ~1 byte |
| **Parse time (1000 msgs)** | ~15ms | ~12ms |
| **Browser support** | Native | Custom |
| **HTTP/2 multiplexing** | Yes | Yes |

---

## Choosing Between Formats

### Use `/v1/chat/stream` (NDJSON) When:
- You have an existing client already using this endpoint
- You prefer lower overhead (~1 byte vs ~25 bytes per message)
- You're building server-to-server communication
- You need HTTP/2 multiplexing without connection limits
- You want simpler parsing (split by `\n`, parse JSON)

### Use `/v2/chat/stream` (SSE) When:
- You're building a browser-based UI (native EventSource support)
- You want automatic reconnection handling
- You need explicit stream completion signals (`event: end`)
- You prefer standard W3C protocol with wide tool support
- You want event-driven architecture

### Migration Guide

**From `/v1/chat/stream` (NDJSON) to `/v2/chat/stream` (SSE):**
1. Change URL: `http://localhost:4000/v1/chat/stream` → `http://localhost:4000/v2/chat/stream`
2. Update client parser (see examples below)
3. No server-side changes needed

**No Environment Variables Required:**
The `STREAM_FORMAT` environment variable has been deprecated as of v0.2.0. Format is now determined by the endpoint URL you call.

---

## Feedback Integration

All streaming endpoints return a `chat_id` (messageId) in their final event to enable feedback collection.

### SSE Format (`/v2/chat/stream`)

The `chat_id` is included in the `end` event:

```javascript
event: end
data: {"type":"end","data":"Stream ended","chat_id":"a1b2c3d4-..."}
```

### NDJSON Format (`/v1/chat/stream`)

The `chat_id` is included in the `done` event:

```json
{"type":"done","data":{"is_response_success":true,"chat_id":"a1b2c3d4-..."}}
```

### Client Implementation

```typescript
// Save chat_id when stream ends
let chatId: string | null = null;

// SSE Example
eventSource.addEventListener('end', (e) => {
  const data = JSON.parse(e.data);
  chatId = data.chat_id;
  // Now enable feedback buttons with this chatId
  console.log('Stream ended with chat_id:', chatId);
});

// NDJSON Example
if (data.type === 'done') {
  chatId = data.data.chat_id;
  // Enable feedback buttons
  console.log('Stream completed with chat_id:', chatId);
}
```

### Submitting Feedback

Once you have the `chat_id`, users can submit feedback using the Feedback API:

```bash
curl -X POST http://localhost:4000/v1/feedback/submit \
  -H "Content-Type: application/json" \
  -d '{
    "message_id": "a1b2c3d4-...",
    "feedback": -1,
    "feedback_text": "Data seems outdated"
  }'
```

**Feedback Values:**
- `-1` = Thumbs down (triggers cache invalidation)
- `0` = Neutral
- `1` = Thumbs up

### See Also

- [FEEDBACK_DOCUMENTATION.md](./FEEDBACK_DOCUMENTATION.md) - Complete feedback system documentation
- [SESSIONS.md](./SESSIONS.md) - How sessions store feedback data
- [CACHING.md](./CACHING.md) - How negative feedback triggers cache invalidation

---

## Troubleshooting

### SSE Connection Drops

**Symptom**: EventSource disconnects after a few seconds

**Causes**:
1. **Browser connection limit** - 6 per domain (HTTP/1.1)
2. **Nginx timeout** - Default 60s read timeout
3. **Load balancer timeout** - Check AWS ELB/ALB timeout settings

**Solutions**:
```nginx
# Nginx config
proxy_read_timeout 300s;
proxy_send_timeout 300s;
proxy_connect_timeout 10s;
proxy_http_version 1.1;
proxy_set_header Connection "";
```

```javascript
// Client: Close old connections
if (window.currentStream) {
  window.currentStream.close();
}
window.currentStream = new EventSource('/v1/chat/stream');
```

### NDJSON Parse Errors

**Symptom**: `JSON.parse()` fails with "Unexpected end of JSON input"

**Cause**: Incomplete JSON lines (network buffering)

**Solution**: Buffer partial lines until `\n` received

```javascript
let buffer = '';

while (true) {
  const { done, value } = await reader.read();
  if (done) break;

  buffer += decoder.decode(value, { stream: true });
  const lines = buffer.split('\n');
  buffer = lines.pop(); // Keep incomplete line

  for (const line of lines) {
    if (line.trim()) {
      const data = JSON.parse(line);
      // Process data
    }
  }
}
```

### No Data Streaming

**Symptom**: No data received until request completes

**Cause**: Missing `Content-Type` or `Accept` headers

**Solution**: Verify headers match format

```bash
# SSE
curl -H "Accept: text/event-stream" \
     -H "Content-Type: application/json" \
     -N \
     ...

# NDJSON
curl -H "Accept: application/x-ndjson" \
     -H "Content-Type: application/json" \
     -N \
     ...
```

**Note**: `-N` or `--no-buffer` is required for curl to disable output buffering.

---

## Migration Guide

### From NDJSON to SSE

**Client Side**:

```diff
- const response = await fetch(url);
- const reader = response.body.getReader();
+ const eventSource = new EventSource(url);

- while (true) {
-   const { done, value } = await reader.read();
-   if (done) break;
-   const data = JSON.parse(decoder.decode(value));
- }
+ eventSource.addEventListener('message', (e) => {
+   const data = JSON.parse(e.data);
+ });

+ eventSource.addEventListener('end', () => {
+   eventSource.close();
+ });
```

**Server Side**: No changes needed (adapter auto-detects)

### From SSE to NDJSON

**Client Side**:

```diff
- const eventSource = new EventSource(url);
- eventSource.addEventListener('message', (e) => {
-   const data = JSON.parse(e.data);
- });
+ const response = await fetch(url, {
+   headers: { 'Accept': 'application/x-ndjson' }
+ });
+ const reader = response.body.getReader();
+ let buffer = '';
+ while (true) {
+   const { done, value } = await reader.read();
+   if (done) break;
+   buffer += decoder.decode(value, { stream: true });
+   const lines = buffer.split('\n');
+   buffer = lines.pop();
+   for (const line of lines) {
+     if (line.trim()) {
+       const data = JSON.parse(line);
+     }
+   }
+ }
```

**Server Side**: No changes needed - format is determined by endpoint URL (`/v1/chat/stream` = NDJSON, `/v2/chat/stream` = SSE)

---

## References

### Specifications

- **SSE Spec**: [HTML Standard - Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html)
- **NDJSON Spec**: [http://ndjson.org/](http://ndjson.org/)
- **RFC 8259**: [JSON Specification](https://datatracker.ietf.org/doc/html/rfc8259)

### Code References

- **StreamingAdapter Class**: [`src/mastra/api/agentsApi.ts:105-238`](../src/mastra/api/agentsApi.ts#L105-L238)
- **Adapter Instances**: [`src/mastra/api/agentsApi.ts:240-242`](../src/mastra/api/agentsApi.ts#L240-L242)
- **NDJSON Endpoint** (`/v1/chat/stream`): [`src/mastra/api/agentsApi.ts:494-926`](../src/mastra/api/agentsApi.ts#L494-L926)
- **SSE Endpoint** (`/v2/chat/stream`): [`src/mastra/api/v2Api.ts:36-385`](../src/mastra/api/v2Api.ts#L36-L385)
- **Routing Configuration**: [`src/mastra/index.ts:78-82`](../src/mastra/index.ts#L78-L82)
- **Unit Tests** (75 tests): [`src/mastra/api/__tests__/agentsApi.streaming.unit.test.ts`](../src/mastra/api/__tests__/agentsApi.streaming.unit.test.ts)
- **Integration Tests** (20 tests): [`src/mastra/__tests__/streaming-endpoints.integration.test.ts`](../src/mastra/__tests__/streaming-endpoints.integration.test.ts)

### External Libraries

- **Hono streamText**: [https://hono.dev/helpers/streaming](https://hono.dev/helpers/streaming)
- **Bun HTTP Streaming**: [https://bun.sh/docs/api/http#streaming-http-server](https://bun.sh/docs/api/http#streaming-http-server)

---

## Examples

### Complete SSE Client (React with fetch)

```typescript
import { useEffect, useState } from 'react';

function ChatComponent() {
  const [messages, setMessages] = useState<string[]>([]);
  const [status, setStatus] = useState('');

  const sendMessage = async (userInput: string) => {
    const response = await fetch('/v2/chat/stream', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream'
      },
      body: JSON.stringify({
        user_input: userInput,
        model_name: 'gpt-4',
        conversation_id: 'user-123'
      })
    });

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split('\n\n');
      buffer = events.pop() || '';

      for (const eventBlock of events) {
        if (!eventBlock.trim()) continue;

        const lines = eventBlock.split('\n');
        let eventType = '';
        let eventData: any = null;

        for (const line of lines) {
          if (line.startsWith('event: ')) {
            eventType = line.substring(7);
          } else if (line.startsWith('data: ')) {
            eventData = JSON.parse(line.substring(6));
          }
        }

        if (eventType === 'progress') {
          setStatus(eventData.data);
        } else if (eventType === 'message' && eventData.type === 'answer') {
          setMessages((prev) => [...prev, eventData.data]);
        } else if (eventType === 'end') {
          setStatus('Complete');
          break;
        } else if (eventType === 'error') {
          console.error('Stream error:', eventData.data);
          setStatus('Error');
          break;
        }
      }
    }
  };

  return (
    <div>
      <div>Status: {status}</div>
      <div>
        {messages.map((msg, i) => (
          <div key={i}>{msg}</div>
        ))}
      </div>
      <button onClick={() => sendMessage('Show bugs in CPTK')}>
        Send Message
      </button>
    </div>
  );
}
```

### Complete NDJSON Client (Python)

```python
import requests
import json

def stream_chat(user_input: str):
    """Stream chat responses from /v1/chat/stream (NDJSON format)"""
    response = requests.post(
        'http://localhost:4000/v1/chat/stream',
        headers={
            'Content-Type': 'application/json',
            'Accept': 'application/x-ndjson'  # Optional, NDJSON is default for /v1
        },
        json={
            'user_input': user_input,
            'model_name': 'gpt-4',
            'conversation_id': 'test-123'
        },
        stream=True  # Important: Enable streaming mode
    )

    # Verify Content-Type
    assert 'application/x-ndjson' in response.headers.get('Content-Type', '')

    for line in response.iter_lines():
        if line:
            data = json.loads(line.decode('utf-8'))

            if data['type'] == 'status':
                print(f"[Status] {data['data']}")
            elif data['type'] == 'token':
                print(data['data'], end='', flush=True)
            elif data['type'] == 'chart':
                print(f"\n[Chart] {data['data']['chartType']}")
            elif data['type'] == 'table':
                print(f"\n[Table] {len(data['data'].get('rows', []))} rows")
            elif data['type'] == 'error':
                print(f"\n[Error] {data['data']}")

    print('\n[Stream complete]')

if __name__ == '__main__':
    stream_chat('Show bugs in CPTK')
```

### Complete SSE Client (Python)

```python
import requests
import json

def stream_chat_sse(user_input: str):
    """Stream chat responses from /v2/chat/stream (SSE format)"""
    response = requests.post(
        'http://localhost:4000/v2/chat/stream',
        headers={
            'Content-Type': 'application/json',
            'Accept': 'text/event-stream'
        },
        json={
            'user_input': user_input,
            'model_name': 'gpt-4',
            'conversation_id': 'test-123'
        },
        stream=True
    )

    # Verify Content-Type
    assert 'text/event-stream' in response.headers.get('Content-Type', '')

    buffer = ''
    for chunk in response.iter_content(decode_unicode=True):
        if chunk:
            buffer += chunk
            events = buffer.split('\n\n')
            buffer = events.pop()  # Keep incomplete event

            for event_block in events:
                if not event_block.strip():
                    continue

                lines = event_block.split('\n')
                event_type = ''
                event_data = None

                for line in lines:
                    if line.startsWith('event: '):
                        event_type = line[7:]
                    elif line.startswith('data: '):
                        event_data = json.loads(line[6:])

                if event_type == 'progress':
                    print(f"[Status] {event_data['data']}")
                elif event_type == 'message':
                    if event_data['type'] == 'answer':
                        print(event_data['data'], end='', flush=True)
                    elif event_data['type'] == 'chart':
                        print(f"\n[Chart] {event_data['data']['chartType']}")
                elif event_type == 'end':
                    print('\n[Stream complete]')
                    break
                elif event_type == 'error':
                    print(f"\n[Error] {event_data['data']}")
                    break

if __name__ == '__main__':
    stream_chat_sse('Show bugs in CPTK')
```

---

## Testing

### Unit Tests

```bash
# Run 75 unit tests (formatSSE, streamTextInChunks, StreamingAdapter, edge cases)
bun test src/mastra/api/__tests__/agentsApi.streaming.unit.test.ts

# Expected: 75 pass, 0 fail (~600ms)
```

### Integration Tests

```bash
# Start server
bun run dev

# In another terminal, run 20 integration tests (real HTTP requests)
RUN_INTEGRATION_TESTS=true API_URL=http://localhost:4000 \
  bun test src/mastra/__tests__/streaming-endpoints.integration.test.ts

# Expected: 15+ pass (~3-4 minutes with real API calls)
```

### Manual Testing

```bash
# Test NDJSON endpoint
curl -X POST http://localhost:4000/v1/chat/stream \
  -H 'Content-Type: application/json' \
  -N \
  -d '{"user_input":"Hello","model_name":"gemini-2.5-flash","conversation_id":"test"}'

# Verify:
# - Content-Type: application/x-ndjson
# - Response: {"type":"status",...} {"type":"token",...}

# Test SSE endpoint
curl -X POST http://localhost:4000/v2/chat/stream \
  -H 'Content-Type: application/json' \
  -N \
  -d '{"user_input":"Hello","model_name":"gemini-2.5-flash","conversation_id":"test"}'

# Verify:
# - Content-Type: text/event-stream
# - Response: event: progress ... event: message ... event: end
```

---

## Version History

### v0.2.0 (2025-12-12) - Current

**Breaking Changes:**
- ⚠️ Deprecated `STREAM_FORMAT` environment variable (no longer used)
- ✅ Created two dedicated endpoints: `/v1/chat/stream` (NDJSON), `/v2/chat/stream` (SSE)
- ✅ Fixed Content-Type headers (`application/x-ndjson` and `text/event-stream`)

**New Features:**
- ✅ `/v2/chat/stream` endpoint for SSE format
- ✅ Automatic Content-Type header setting (no manual configuration)
- ✅ 75 unit tests + 20 integration tests

**Migration:**
- Existing clients using `/v1/chat/stream` continue to work (no changes needed)
- New clients can use `/v2/chat/stream` for SSE format with proper headers

### v0.1.0 (2025-12-09) - Legacy

**Features:**
- Single `/v1/chat/stream` endpoint
- `STREAM_FORMAT` environment variable for format switching
- StreamingAdapter class with auto-detection

---

**Last Updated**: 2025-12-12
**Version**: 0.2.0
**Maintainer**: Demo TechOps Team
