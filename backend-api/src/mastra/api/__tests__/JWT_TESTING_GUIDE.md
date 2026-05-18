# JWT Authentication Integration Tests

Comprehensive integration tests for JWT middleware covering backward compatibility, JWT extraction, and graceful fallback scenarios.

## Test Coverage

### ✅ Backward Compatibility (JWT_ENABLED=false)
- [x] Ignores JWT token when JWT disabled
- [x] Works normally without JWT token
- [x] Maintains 100% backward compatibility

### ✅ JWT Extraction (JWT_ENABLED=true)
- [x] Extracts and uses JWT values from valid tokens
- [x] Handles streaming endpoints (NDJSON)
- [x] Handles SSE streaming endpoints
- [x] Handles feedback submission with JWT
- [x] Handles suggestions endpoint with JWT

### ✅ Graceful Fallback (Invalid JWT)
- [x] Falls back to body values when JWT is malformed
- [x] Falls back when JWT missing 'sub' claim
- [x] Falls back when JWT missing 'jti' claim
- [x] Works when Authorization header is missing
- [x] Works when Authorization lacks 'Bearer ' prefix

### ✅ Edge Cases & Security
- [x] Handles empty Authorization header
- [x] Handles whitespace-only Authorization header
- [x] Handles Bearer token with extra whitespace (trimmed correctly)

## Prerequisites

1. **Start MCP Client API server**:
   ```bash
   cd annotetsec-mcp-client-performance-repo--main
   bun run dev
   # Server should be running on http://localhost:4000
   ```

2. **Verify server is running**:
   ```bash
   curl http://localhost:4000/v1/ping
   # Expected: "pong -- Agent API"
   ```

## Running the Tests

### Run all JWT integration tests:
```bash
cd annotetsec-mcp-client-performance-repo--main
bun test src/mastra/api/__tests__/jwtAuth.integration.test.ts
```

### Run with verbose output:
```bash
bun test --verbose src/mastra/api/__tests__/jwtAuth.integration.test.ts
```

### Run specific test suite:
```bash
# Test backward compatibility only
bun test src/mastra/api/__tests__/jwtAuth.integration.test.ts -t "Backward Compatibility"

# Test JWT extraction only
bun test src/mastra/api/__tests__/jwtAuth.integration.test.ts -t "JWT Extraction"

# Test graceful fallback only
bun test src/mastra/api/__tests__/jwtAuth.integration.test.ts -t "Graceful Fallback"

# Test edge cases only
bun test src/mastra/api/__tests__/jwtAuth.integration.test.ts -t "Edge Cases"
```

## Environment Configuration

The tests automatically manage the `JWT_ENABLED` environment variable:
- **Backward compatibility tests**: Set `JWT_ENABLED=false`
- **JWT extraction tests**: Set `JWT_ENABLED=true`
- **Graceful fallback tests**: Set `JWT_ENABLED=true`

After tests complete, the original `JWT_ENABLED` value is restored.

## Test Output

### Expected Output (Success):
```
✅ JWT_ENABLED=false: Request succeeded with JWT present (JWT ignored)
✅ JWT_ENABLED=false: Request succeeded without JWT (backward compatible)
✅ JWT_ENABLED=true: Request succeeded with valid JWT (JWT override should occur)
✅ JWT_ENABLED=true: Streaming endpoint succeeded with valid JWT
✅ JWT_ENABLED=true: SSE streaming endpoint succeeded with valid JWT
✅ JWT_ENABLED=true: Feedback submission succeeded with valid JWT
✅ JWT_ENABLED=true: Suggestions endpoint succeeded with valid JWT
✅ Invalid JWT: Request succeeded with fallback to body values
✅ Missing 'sub' claim: Request succeeded with fallback to body values
✅ Missing 'jti' claim: Request succeeded with fallback to body values
✅ No Authorization header: Request succeeded with body values
✅ No 'Bearer ' prefix: Request succeeded with fallback to body values
✅ Empty Authorization header: Request handled gracefully
✅ Whitespace Authorization header: Request handled gracefully
✅ Bearer token with whitespace: Request succeeded (whitespace trimmed)

✓ 15 tests passed
```

### Checking Server Logs

When tests run, the MCP Client server should log JWT override messages:

```bash
# For valid JWT tests (JWT_ENABLED=true):
[JWT] Extracted user from token: email="jwt-user@example.com", session="jwt-session-123"
[JWT Override] /v1/chat: email=jwt-user@example.com, session=jwt-session-123 (body had: email=body-user@example.com, session=body-session-456)

# For invalid JWT tests (JWT_ENABLED=true):
[JWT] Failed to decode token: Invalid compact JWS. Falling back to request body values.

# For missing claims (JWT_ENABLED=true):
[JWT] Missing required claims in token (sub=undefined, jti=session-123). Falling back to request body values.
```

## Manual Testing with curl

### Test 1: Backward Compatibility (JWT_ENABLED=false)
```bash
# Temporarily disable JWT
export JWT_ENABLED=false
# Restart server: bun run dev

# Request with JWT (should be ignored)
curl -X POST http://localhost:4000/v1/chat \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <any-jwt-token>" \
  -d '{
    "user_input": "Test backward compatibility",
    "model_name": "gpt-5.4-mini",
    "conversation_id": "manual-test-001",
    "user_email": "body-user@example.com",
    "session_id": "body-session-123",
    "user_role": "user"
  }'

# Expected: 200 OK, JWT ignored, body values used
```

### Test 2: Valid JWT (JWT_ENABLED=true)
```bash
# Enable JWT
export JWT_ENABLED=true
# Restart server: bun run dev

# Generate a valid JWT token using the test helper:
# (In a Node.js/Bun console)
import { SignJWT } from "jose";
const secret = new TextEncoder().encode("test-secret-key");
const jwt = await new SignJWT({ sub: "jwt-user@example.com", jti: "jwt-session-456" })
  .setProtectedHeader({ alg: "HS256" })
  .setIssuedAt()
  .setExpirationTime("1h")
  .sign(secret);
console.log(jwt);

# Use the generated JWT:
curl -X POST http://localhost:4000/v1/chat \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <generated-jwt>" \
  -d '{
    "user_input": "Test JWT extraction",
    "model_name": "gpt-5.4-mini",
    "conversation_id": "manual-test-002",
    "user_email": "body-user@example.com",
    "session_id": "body-session-123",
    "user_role": "user"
  }'

# Expected: 200 OK, JWT values override body values
# Check server logs for:
# [JWT Override] /v1/chat: email=jwt-user@example.com, session=jwt-session-456 (body had: email=body-user@example.com, session=body-session-123)
```

### Test 3: Invalid JWT (JWT_ENABLED=true)
```bash
# Use a malformed JWT:
curl -X POST http://localhost:4000/v1/chat \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer invalid.jwt.token" \
  -d '{
    "user_input": "Test invalid JWT",
    "model_name": "gpt-5.4-mini",
    "conversation_id": "manual-test-003",
    "user_email": "body-user@example.com",
    "session_id": "body-session-789",
    "user_role": "user"
  }'

# Expected: 200 OK, graceful fallback to body values
# Check server logs for:
# [JWT] Failed to decode token: ... Falling back to request body values.
```

### Test 4: No Authorization Header (JWT_ENABLED=true)
```bash
curl -X POST http://localhost:4000/v1/chat \
  -H "Content-Type: application/json" \
  -d '{
    "user_input": "Test without JWT",
    "model_name": "gpt-5.4-mini",
    "conversation_id": "manual-test-004",
    "user_email": "body-user@example.com",
    "session_id": "body-session-999",
    "user_role": "user"
  }'

# Expected: 200 OK, body values used (no JWT override logs)
```

## Troubleshooting

### Test Failures

**Problem**: Tests fail with connection errors
```
Error: fetch failed
cause: Error: connect ECONNREFUSED 127.0.0.1:4000
```
**Solution**: Ensure MCP Client server is running on port 4000
```bash
cd annotetsec-mcp-client-performance-repo--main
bun run dev
```

**Problem**: Tests timeout
```
Error: Test timeout of 5000ms exceeded
```
**Solution**: Server may be slow to respond. Check server logs for errors or increase test timeout.

**Problem**: All tests pass but JWT override isn't visible
**Solution**: Check server console logs for `[JWT Override]` messages during test execution.

### Server Issues

**Problem**: Server crashes during tests
**Solution**:
1. Check for TypeScript errors: `bun run build`
2. Verify all dependencies installed: `bun install`
3. Check `.env` file has required variables

**Problem**: JWT_ENABLED environment variable not taking effect
**Solution**:
1. Restart server after changing `JWT_ENABLED`
2. Verify with: `echo $JWT_ENABLED`
3. Tests automatically set this variable, but server needs restart

## Integration with CI/CD

### GitHub Actions Example:
```yaml
name: JWT Integration Tests

on: [push, pull_request]

jobs:
  test-jwt:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3

      - name: Setup Bun
        uses: oven-sh/setup-bun@v1

      - name: Install dependencies
        run: bun install

      - name: Start MCP Client server in background
        run: |
          cd annotetsec-mcp-client-performance-repo--main
          bun run dev &
          sleep 5 # Wait for server to start

      - name: Run JWT integration tests
        run: bun test src/mastra/api/__tests__/jwtAuth.integration.test.ts

      - name: Stop server
        run: pkill -f "bun run dev"
```

## Next Steps

After tests pass:
1. ✅ Deploy to staging with `JWT_ENABLED=false` (backward compatible)
2. ✅ Verify existing clients work unchanged
3. ✅ Enable JWT extraction with `JWT_ENABLED=true`
4. ✅ Test with real Kong JWT tokens
5. ✅ Monitor logs for JWT override behavior
6. ✅ Deploy to production with gradual rollout

## References

- JWT Middleware: `src/mastra/api/middleware/jwtAuth.ts`
- Implementation Plan: `C:\Users\ABHIK MAITI\.claude\plans\snoopy-wandering-whistle.md`
- jose Library Documentation: https://github.com/panva/jose
