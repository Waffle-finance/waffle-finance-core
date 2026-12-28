# Coordinator API Integration Guide

## Overview

The WaffleFinance Coordinator is a REST API responsible for coordinating cross-chain swap metadata between supported blockchains. It tracks order lifecycle events, exposes pricing information, manages secret revelation, and provides operational endpoints for monitoring.

The coordinator **does not custody user funds or sign blockchain transactions**. Settlement is enforced by the underlying HTLC smart contracts, while the coordinator acts as a metadata and orchestration service.

---

# Base URL

For local development:

```
http://localhost:3001/api
```

Health and monitoring endpoints are available outside the `/api` prefix.

---

# Authentication

The current Coordinator API does **not require bearer tokens or JWT authentication**.

Instead:

- Public endpoints are accessible without authentication.
- Write endpoints are protected using rate limiting.
- Trusted resolvers may be configured with API keys to bypass certain rate limits.

If deploying the coordinator publicly, it is recommended to place it behind an API gateway or reverse proxy with appropriate access controls.

---

# API Endpoints

> A machine-generated catalog of all routes with method, path, authorization class, and health
> semantics is available at [`docs/ROUTE_CATALOG.md`](../../docs/ROUTE_CATALOG.md).
> The sections below document the coordinator's public endpoints with full request/response schemas.

---

## Announce an Order

**POST**

```
/api/orders/announce
```

Creates a new coordinator order after validating the payload.

### Example Request

```json
{
  "direction": "eth_to_xlm",
  "hashlock": "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "srcChain": "ethereum",
  "srcAddress": "0x1234567890123456789012345678901234567890",
  "srcAsset": "ETH",
  "srcAmount": "1000000000000000000",
  "srcSafetyDeposit": "10000000000000000",
  "dstChain": "stellar",
  "dstAddress": "GBRPYHIL2C2K7YQEXAMPLEADDRESS1234567890ABCDE",
  "dstAsset": "XLM",
  "dstAmount": "250000000"
}
```

### Validation Rules

- `direction` must match the selected source and destination chains.
- `hashlock` must be a 32-byte hexadecimal value prefixed with `0x`.
- Amounts must be decimal integer strings.
- Source and destination addresses are validated according to their blockchain.

### Success Response (201)

```json
{
  "id": "order_123",
  "direction": "eth_to_xlm",
  "status": "announced",
  "hashlock": "0x012345...",
  "src": {
    "chain": "ethereum",
    "address": "0x123...",
    "asset": "ETH",
    "amount": "1000000000000000000"
  },
  "dst": {
    "chain": "stellar",
    "address": "GBR...",
    "asset": "XLM",
    "amount": "250000000"
  },
  "secret": {
    "revealed": false,
    "preimage": null,
    "revealedTx": null
  },
  "resolver": null,
  "createdAt": "2026-06-30T10:00:00Z",
  "updatedAt": "2026-06-30T10:00:00Z"
}
```

---

# Retrieve an Order

**GET**

```
/api/orders/{id}
```

Returns the current coordinator record for an order.

### Example

```
GET /api/orders/order_123
```

### Success Response

Returns the serialized order including:

- status
- source information
- destination information
- resolver
- secret status
- timestamps

---

# Retrieve Order Recovery Context

**GET**

```
/api/orders/{id}/recovery-context
```

Returns a stable, allowlisted snapshot for recovery screens. The response
contains the public order ID, direction, lifecycle status, refundability,
hashlock, source and destination chain references, secret-revealed status and
reveal transaction, resolver, and creation/update timestamps. It excludes the
secret preimage, request metadata, and persistence-only fields. Missing orders
return the same `404 not_found` response as `GET /api/orders/{id}`. The endpoint
supports ETag revalidation.

---

# Retrieve Order History

**GET**

```
/api/orders/history
```

### Query Parameters

| Parameter | Description |
|------------|-------------|
| address | Required wallet address |
| limit | Maximum results (default 50, max 200; invalid or out-of-range values return HTTP 400) |
| cursor | Cursor-based pagination token |
| offset | Legacy offset pagination |

Cursor-based pagination is recommended for new integrations.

Note: Order history responses may be cached for a short time (default 60s). Cursor-based pagination is preferred for consistency; offset pagination is supported for backwards compatibility but may return slightly stale results and is less efficient for large datasets.

### Example

```
GET /api/orders/history?address=0x123...&limit=25
```

---

# Record Source Lock

**POST**

```
/api/orders/{id}/src-locked
```

Records that the source-chain HTLC has been locked.

### Request

```json
{
  "orderId": "12345",
  "txHash": "0xabc123",
  "blockNumber": 123456,
  "timelock": 1735600000
}
```

### Response

```json
{
  "ok": true
}
```

---

# Record Destination Lock

**POST**

```
/api/orders/{id}/dst-locked
```

Records that the destination-chain HTLC has been locked.

### Request

```json
{
  "orderId": "67890",
  "txHash": "0xdef456",
  "blockNumber": 654321,
  "timelock": 1735601000,
  "resolver": "0xResolverAddress"
}
```

The `resolver` field is optional.

### Response

```json
{
  "ok": true
}
```

---

# ETH/XLM Quote

**GET**

```
/api/quotes/eth-xlm
```

Returns pricing information for ETH/XLM swaps.

### Example Response

```json
{
  "ethUsd": "3500",
  "xlmUsd": "0.12",
  "rate": 29166.66,
  "source": "coingecko",
  "staleness": "fresh",
  "fetchedAt": 1735600000000,
  "ageMs": 800
}
```

---

# ETH/SOL Quote

**GET**

```
/api/quotes/eth-sol
```

Returns pricing information for ETH/SOL swaps.

---

# Aggregated Prices

**GET**

```
/api/prices
```

Returns combined pricing information for supported assets.

### Response

```json
{
  "ethUsd": 3500,
  "xlmUsd": 0.12,
  "solUsd": 150,
  "xlmPerEth": 29166.66,
  "ethPerXlm": 0.000034,
  "source": "coingecko",
  "staleness": "fresh",
  "fetchedAt": 1735600000000,
  "ageMs": 1200
}
```

---

# Reveal Secret

**POST**

```
/api/secrets/reveal
```

Records the revealed HTLC preimage.

### Request

```json
{
  "publicId": "order_123",
  "preimage": "0xabcdef1234567890",
  "txHash": "0xdeadbeef"
}
```

### Success Response

```json
{
  "ok": true
}
```

---

# Retrieve Revealed Secret

**GET**

```
/api/secrets/{publicId}
```

### Success Response

```json
{
  "publicId": "order_123",
  "preimage": "0xabcdef1234567890"
}
```

If the secret has not yet been revealed:

```json
{
  "error": "not_revealed",
  "message": "Secret has not been revealed for this order"
}
```

---

# Health Endpoints

## Health

```
GET /health
```

Returns service status and reconciliation information.

---

## Health Check

```
GET /healthz
```

Lightweight health endpoint suitable for load balancers.

---

## Readiness

```
GET /readyz
```

Returns readiness status and dependency checks.

Returns:

- HTTP 200 when ready
- HTTP 503 when degraded

---

## Metrics

```
GET /metrics
```

Returns Prometheus-compatible metrics for monitoring.

---

# Error Handling

All error responses follow a consistent structure.

```json
{
  "error": "validation_error",
  "message": "Request validation failed",
  "details": []
}
```

## Common Errors

| HTTP Status | Error | Meaning |
|--------------|--------|----------|
| 400 | validation_error | Request validation failed |
| 400 | order_validation_error | Business validation failed |
| 404 | not_found | Resource not found |
| 404 | not_revealed | Secret not yet available |
| 504 | request_timeout | A read exceeded its handler deadline; retry if appropriate |
| 504 | mutation_outcome_unknown | A mutation may have committed; reconcile state before retrying |
| 500 | internal_error | Unexpected server error |

Secret reveal failures may also include:

```json
{
  "error": "temporary_failure",
  "message": "...",
  "retryable": true
}
```

Applications should use the `retryable` field to determine whether an operation should be retried.

---

# Request deadlines and timed-out mutations

JSON reads have an 8-second handler deadline and mutations have a 15-second
handler deadline by default. Deployments may set `COORDINATOR_READ_TIMEOUT_MS`
(1–15,000 ms) and `COORDINATOR_MUTATION_TIMEOUT_MS` (1–20,000 ms). Node also
limits request headers to 10 seconds, request-body receipt to 30 seconds,
keep-alive idle time to 5 seconds, and socket inactivity to 60 seconds.
SSE and the streaming audit export are exempt from the handler deadline.
On shutdown, the coordinator drains connections for up to 25 seconds, then
closes remaining sockets; a mutation interrupted during that forced close also
has an unknown outcome.

The SDK client defaults to a 60-second deadline, above the coordinator's
maximum request-body and handler budgets. A shorter client timeout or a lost
connection during a mutation does **not** prove that the mutation failed:
database work is not cancelled after its commit outcome becomes ambiguous.
The server aborts a request-scoped signal on deadline or client disconnect,
but the current persistence adapters do not support safe query cancellation.
The server responds with HTTP 504 and `error: "mutation_outcome_unknown"` when
its mutation handler deadline expires; the SDK exposes this via
`CoordinatorApiError.operationOutcomeUnknown`. A client-side deadline raises
`CoordinatorTimeoutError`, whose `operationOutcomeUnknown` flag is true for
mutations.

Before retrying a timed-out mutation, reconcile against current state:

- For an announce, derive its public ID from the submitted hashlock
  (`wf_` plus the lowercase hashlock) and fetch that order.
- For lock or secret mutations, fetch the order (and the secret endpoint when
  applicable) and compare its state/transaction hash with the intended change.
- Retry only after confirming the mutation did not take effect; a duplicate
  announce or concurrent lock may otherwise return a conflict.

---

# Typical Integration Flow

1. Announce a new order using `POST /api/orders/announce`.
2. Monitor the order using `GET /api/orders/{id}`.
3. Record the source-chain lock using `POST /api/orders/{id}/src-locked`.
4. Record the destination-chain lock using `POST /api/orders/{id}/dst-locked`.
5. Reveal the HTLC secret using `POST /api/secrets/reveal`.
6. Retrieve the revealed secret using `GET /api/secrets/{publicId}` if needed.

---

# Troubleshooting

| Issue | Cause | Resolution |
|-------|-------|------------|
| `validation_error` | Invalid request payload | Ensure the payload matches the documented schema. |
| `order_validation_error` | Business rule violation | Verify chain direction, amounts, and order state. |
| `not_found` | Unknown order ID | Confirm the order was announced successfully. |
| `not_revealed` | Secret has not yet been published | Retry after the destination claim has completed. |
| `invalid_cursor` | Invalid, expired, unsupported-version, or context-mismatched pagination cursor | Restart pagination without the cursor (do not reuse a cursor after changing filters or ordering). |
| HTTP 429 | Rate limit exceeded | Retry later or configure a trusted resolver API key where appropriate. |
| HTTP 503 | Coordinator not ready | Wait until the readiness endpoint reports a healthy status. |
| HTTP 504 / `mutation_outcome_unknown` | Mutation response deadline elapsed | Read current order state before deciding whether to retry. |

---

# Example cURL

Announce an order:

```bash
curl -X POST http://localhost:3001/api/orders/announce \
  -H "Content-Type: application/json" \
  -d @order.json
```

Retrieve an order:

```bash
curl http://localhost:3001/api/orders/order_123
```

Retrieve prices:

```bash
curl http://localhost:3001/api/prices
```

---

# JavaScript Example

```javascript
const response = await fetch("http://localhost:3001/api/orders/order_123");

if (!response.ok) {
  throw new Error("Request failed");
}

const order = await response.json();

console.log(order.status);
```
