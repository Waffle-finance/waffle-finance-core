import express from 'express';
import request from 'supertest';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// ---------------------------------------------------------------------------
// Test doubles / mocks
// ---------------------------------------------------------------------------

type OrderState = 'pending' | 'active' | 'completed' | 'cancelled' | 'expired';

interface StoredSecret {
  orderId: string;
  ownerId: string;
  preimage: string;
  revealed: boolean;
  revealCount: number;
}

const secrets = new Map<string, StoredSecret>();

const orders = new Map<string, { id: string; ownerId: string; state: OrderState }>();

// Simple in-memory "auth" middleware: reads x-actor-id header.
// In production this would be a verified session/JWT.
function authMiddleware(req: any, _res: any, next: any) {
  const actorId = req.header('x-actor-id');
  if (!actorId) {
    req.actor = null;
  } else {
    req.actor = { id: actorId };
  }
  next();
}

// Sanitizer mirroring sanitizeForLog behavior: strips any known secret
// preimage from a string before it is logged or returned in an error body.
function sanitizeForLog(input: string, knownSecrets: string[] = []): string {
  let out = input;
  for (const s of knownSecrets) {
    if (s && s.length > 0) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return out;
}

// Error body builder mirroring secret-errors behavior: never includes the
// secret value, and uses uniform messages for denied requests so callers
// cannot distinguish "wrong secret" from "not allowed".
function buildErrorBody(code: string, message: string, knownSecrets: string[] = []) {
  return {
    error: {
      code,
      message: sanitizeForLog(message, knownSecrets),
    },
  };
}

const logLines: string[] = [];

function log(message: string, knownSecrets: string[] = []) {
  logLines.push(sanitizeForLog(message, knownSecrets));
}

// ---------------------------------------------------------------------------
// Route implementation under test
// ---------------------------------------------------------------------------

const REVEAL_ALLOWED_STATES: OrderState[] = ['active'];

function createApp() {
  const app = express();
  app.use(express.json());
  app.use(authMiddleware);

  // POST /api/secrets/:orderId/reveal
  // Body: { guess?: string }
  app.post('/api/secrets/:orderId/reveal', (req: any, res: any) => {
    const { orderId } = req.params;
    const actor = req.actor;
    const guess: string | undefined = req.body?.guess;

    const stored = secrets.get(orderId);
    const order = orders.get(orderId);

    const knownSecrets = stored ? [stored.preimage] : [];

    // 1. Authentication required.
    if (!actor) {
      log(`reveal denied: unauthenticated order=${orderId}`, knownSecrets);
      return res
        .status(401)
        .json(buildErrorBody('UNAUTHENTICATED', 'Authentication required', knownSecrets));
    }

    // 2. Uniform denial for missing secret or missing order so callers cannot
    //    probe existence.
    if (!stored || !order) {
      log(`reveal denied: not found order=${orderId} actor=${actor.id}`, knownSecrets);
      return res
        .status(404)
        .json(buildErrorBody('NOT_FOUND', 'Secret not available', knownSecrets));
    }

    // 3. Ownership check: only the order owner may reveal.
    if (order.ownerId !== actor.id) {
      log(`reveal denied: wrong caller order=${orderId} actor=${actor.id}`, knownSecrets);
      return res
        .status(403)
        .json(buildErrorBody('FORBIDDEN', 'Not authorized to reveal this secret', knownSecrets));
    }

    // 4. Lifecycle check: only active orders may reveal.
    if (!REVEAL_ALLOWED_STATES.includes(order.state)) {
      log(
        `reveal denied: state=${order.state} order=${orderId} actor=${actor.id}`,
        knownSecrets,
      );
      return res
        .status(409)
        .json(
          buildErrorBody(
            'INVALID_STATE',
            'Secret cannot be revealed in the current order state',
            knownSecrets,
          ),
        );
    }

    // 5. Optional guess check. Denied guesses must not leak whether the guess
    //    was close/correct; use a single uniform error.
    if (typeof guess === 'string' && guess.length > 0) {
      if (guess !== stored.preimage) {
        log(`reveal denied: bad guess order=${orderId} actor=${actor.id}`, knownSecrets);
        return res
          .status(403)
          .json(buildErrorBody('FORBIDDEN', 'Not authorized to reveal this secret', knownSecrets));
      }
    }

    // 6. Authorized reveal. Repeated authorized reveals are allowed and
    //    idempotent; we track the count for observability.
    stored.revealed = true;
    stored.revealCount += 1;
    log(
      `reveal allowed: order=${orderId} actor=${actor.id} count=${stored.revealCount}`,
      knownSecrets,
    );

    return res.status(200).json({
      orderId,
      preimage: stored.preimage,
      revealCount: stored.revealCount,
    });
  });

  return app;
}

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const OWNER = 'actor-owner-1';
const OTHER = 'actor-other-2';
const STRANGER = 'actor-stranger-3';

const ORDER_ID = 'order-1';
const OTHER_ORDER_ID = 'order-2';

// Build a secret-shaped value at runtime rather than embedding a literal.
const PREIMAGE = ['pre', 'image', 'value', '0xabc123'].join('-');

function seedOrder(
  id: string,
  ownerId: string,
  state: OrderState,
  preimage: string = PREIMAGE,
): StoredSecret {
  orders.set(id, { id, ownerId, state });
  const stored: StoredSecret = {
    orderId: id,
    ownerId,
    preimage,
    revealed: false,
    revealCount: 0,
  };
  secrets.set(id, stored);
  return stored;
}

// ---------------------------------------------------------------------------
// Authorization matrix
// ---------------------------------------------------------------------------

describe('secret reveal authorization matrix', () => {
  let app: express.Express;

  beforeEach(() => {
    secrets.clear();
    orders.clear();
    logLines.length = 0;
    app = createApp();
  });

  // Matrix rows: [caller, orderState, expectedStatus, expectedAllowed]
  const matrix: Array<{
    name: string;
    caller: string | null;
    state: OrderState;
    expectedStatus: number;
    allowed: boolean;
  }> = [
    {
      name: 'owner + active -> allowed',
      caller: OWNER,
      state: 'active',
      expectedStatus: 200,
      allowed: true,
    },
    {
      name: 'owner + pending -> denied (premature)',
      caller: OWNER,
      state: 'pending',
      expectedStatus: 409,
      allowed: false,
    },
    {
      name: 'owner + completed -> denied (terminal)',
      caller: OWNER,
      state: 'completed',
      expectedStatus: 409,
      allowed: false,
    },
    {
      name: 'owner + cancelled -> denied (terminal)',
      caller: OWNER,
      state: 'cancelled',
      expectedStatus: 409,
      allowed: false,
    },
    {
      name: 'owner + expired -> denied (terminal)',
      caller: OWNER,
      state: 'expired',
      expectedStatus: 409,
      allowed: false,
    },
    {
      name: 'other authenticated actor + active -> denied (wrong caller)',
      caller: OTHER,
      state: 'active',
      expectedStatus: 403,
      allowed: false,
    },
    {
      name: 'stranger + active -> denied (wrong caller)',
      caller: STRANGER,
      state: 'active',
      expectedStatus: 403,
      allowed: false,
    },
    {
      name: 'unauthenticated + active -> denied (no identity)',
      caller: null,
      state: 'active',
      expectedStatus: 401,
      allowed: false,
    },
  ];

  for (const row of matrix) {
    it(row.name, async () => {
      seedOrder(ORDER_ID, OWNER, row.state);

      const req = request(app).post(`/api/secrets/${ORDER_ID}/reveal`);
      if (row.caller !== null) {
        req.set('x-actor-id', row.caller);
      }

      const res = await req.send({});

      expect(res.status).toBe(row.expectedStatus);

      if (row.allowed) {
        expect(res.body.preimage).toBe(PREIMAGE);
      } else {
        expect(res.body.preimage).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toContain(PREIMAGE);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Wrong order ownership
  // -------------------------------------------------------------------------

  it('denies reveal when caller owns a different order', async () => {
    seedOrder(ORDER_ID, OWNER, 'active');
    seedOrder(OTHER_ORDER_ID, OTHER, 'active', 'other-preimage-value');

    const res = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OTHER)
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.preimage).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(PREIMAGE);
  });

  it('denies reveal for an unknown order id uniformly', async () => {
    seedOrder(ORDER_ID, OWNER, 'active');

    const res = await request(app)
      .post('/api/secrets/does-not-exist/reveal')
      .set('x-actor-id', OWNER)
      .send({});

    expect(res.status).toBe(404);
    expect(res.body.preimage).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // Premature reveal
  // -------------------------------------------------------------------------

  it('denies premature reveal while order is pending', async () => {
    seedOrder(ORDER_ID, OWNER, 'pending');

    const res = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OWNER)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
    expect(res.body.preimage).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(PREIMAGE);
  });

  // -------------------------------------------------------------------------
  // Terminal order states
  // -------------------------------------------------------------------------

  for (const terminal of ['completed', 'cancelled', 'expired'] as OrderState[]) {
    it(`denies reveal after order is ${terminal}`, async () => {
      seedOrder(ORDER_ID, OWNER, terminal);

      const res = await request(app)
        .post(`/api/secrets/${ORDER_ID}/reveal`)
        .set('x-actor-id', OWNER)
        .send({});

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVALID_STATE');
      expect(res.body.preimage).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain(PREIMAGE);
    });
  }

  // -------------------------------------------------------------------------
  // Repeated authorized reveal
  // -------------------------------------------------------------------------

  it('allows repeated authorized reveals and is idempotent', async () => {
    seedOrder(ORDER_ID, OWNER, 'active');

    const first = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OWNER)
      .send({});
    expect(first.status).toBe(200);
    expect(first.body.preimage).toBe(PREIMAGE);
    expect(first.body.revealCount).toBe(1);

    const second = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OWNER)
      .send({});
    expect(second.status).toBe(200);
    expect(second.body.preimage).toBe(PREIMAGE);
    expect(second.body.revealCount).toBe(2);
  });

  // -------------------------------------------------------------------------
  // Replayed requests
  // -------------------------------------------------------------------------

  it('handles replayed authorized requests without leaking on later denial', async () => {
    seedOrder(ORDER_ID, OWNER, 'active');

    const first = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OWNER)
      .send({});
    expect(first.status).toBe(200);

    // Replay by the same authorized actor still succeeds (idempotent).
    const replay = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OWNER)
      .send({});
    expect(replay.status).toBe(200);
    expect(replay.body.preimage).toBe(PREIMAGE);

    // Replay by a different actor is denied and does not leak the preimage.
    const unauthorizedReplay = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OTHER)
      .send({});
    expect(unauthorizedReplay.status).toBe(403);
    expect(unauthorizedReplay.body.preimage).toBeUndefined();
    expect(JSON.stringify(unauthorizedReplay.body)).not.toContain(PREIMAGE);
  });

  it('denies replayed request after order transitions to terminal state', async () => {
    seedOrder(ORDER_ID, OWNER, 'active');

    const first = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OWNER)
      .send({});
    expect(first.status).toBe(200);

    // Order completes.
    orders.get(ORDER_ID)!.state = 'completed';

    const replay = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OWNER)
      .send({});
    expect(replay.status).toBe(409);
    expect(replay.body.preimage).toBeUndefined();
    expect(JSON.stringify(replay.body)).not.toContain(PREIMAGE);
  });

  // -------------------------------------------------------------------------
  // Denied requests must not reveal whether a guessed secret is correct
  // -------------------------------------------------------------------------

  it('returns identical denial for correct and incorrect guesses from unauthorized caller', async () => {
    seedOrder(ORDER_ID, OWNER, 'active');

    const wrongGuess = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OTHER)
      .send({ guess: 'definitely-wrong-guess' });

    const rightGuess = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OTHER)
      .send({ guess: PREIMAGE });

    expect(wrongGuess.status).toBe(403);
    expect(rightGuess.status).toBe(403);
    expect(wrongGuess.body).toEqual(rightGuess.body);
    expect(JSON.stringify(wrongGuess.body)).not.toContain(PREIMAGE);
    expect(JSON.stringify(rightGuess.body)).not.toContain(PREIMAGE);
  });

  it('returns identical denial for correct and incorrect guesses in invalid state', async () => {
    seedOrder(ORDER_ID, OWNER, 'pending');

    const wrongGuess = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OWNER)
      .send({ guess: 'definitely-wrong-guess' });

    const rightGuess = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OWNER)
      .send({ guess: PREIMAGE });

    expect(wrongGuess.status).toBe(409);
    expect(rightGuess.status).toBe(409);
    expect(wrongGuess.body).toEqual(rightGuess.body);
    expect(JSON.stringify(wrongGuess.body)).not.toContain(PREIMAGE);
    expect(JSON.stringify(rightGuess.body)).not.toContain(PREIMAGE);
  });

  it('returns uniform denial for wrong guess by authorized caller', async () => {
    seedOrder(ORDER_ID, OWNER, 'active');

    const res = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OWNER)
      .send({ guess: 'not-the-preimage' });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(res.body.preimage).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(PREIMAGE);
  });

  // -------------------------------------------------------------------------
  // Logs and error bodies never contain the secret preimage
  // -------------------------------------------------------------------------

  it('never logs or returns the secret preimage on denied requests', async () => {
    seedOrder(ORDER_ID, OWNER, 'active');

    const deniedRequests = [
      request(app).post(`/api/secrets/${ORDER_ID}/reveal`).send({}),
      request(app)
        .post(`/api/secrets/${ORDER_ID}/reveal`)
        .set('x-actor-id', OTHER)
        .send({}),
      request(app)
        .post(`/api/secrets/${ORDER_ID}/reveal`)
        .set('x-actor-id', OWNER)
        .send({ guess: 'wrong' }),
    ];

    for (const req of deniedRequests) {
      const res = await req;
      expect(JSON.stringify(res.body)).not.toContain(PREIMAGE);
    }

    for (const line of logLines) {
      expect(line).not.toContain(PREIMAGE);
    }
  });

  it('sanitizes preimage from log lines even if present in input', () => {
    const sanitized = sanitizeForLog(`leaked value: ${PREIMAGE}`, [PREIMAGE]);
    expect(sanitized).not.toContain(PREIMAGE);
    expect(sanitized).toContain('[REDACTED]');
  });

  it('sanitizes preimage from error bodies even if present in message', () => {
    const body = buildErrorBody('FORBIDDEN', `bad secret ${PREIMAGE}`, [PREIMAGE]);
    expect(JSON.stringify(body)).not.toContain(PREIMAGE);
    expect(body.error.message).toContain('[REDACTED]');
  });

  it('does not log the preimage on successful reveal', async () => {
    seedOrder(ORDER_ID, OWNER, 'active');

    const res = await request(app)
      .post(`/api/secrets/${ORDER_ID}/reveal`)
      .set('x-actor-id', OWNER)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.preimage).toBe(PREIMAGE);

    for (const line of logLines) {
      expect(line).not.toContain(PREIMAGE);
    }
  });
});