import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FRIEND_CODE_REGEX,
  type AccountProfile,
  type ApprovedSessionSummary,
  type AuthSessionResponse,
  type InviteSummary,
  type PresenceStateSnapshot,
} from '@elm/protocol';
import {
  GitHubOAuthProvider,
  type AuthProviderAdapter,
  type VerifiedExternalIdentity,
} from '../src/auth/adapter.ts';
import { SignalingCoordinator } from '../src/coordinator.ts';
import { createApiWorker, type Env } from '../src/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Real SQLite-backed D1Database test harness using Node 24's built-in `node:sqlite`.
 */
function createSqliteD1Database(): D1Database {
  const db = new DatabaseSync(':memory:');
  const migrationSql = fs.readFileSync(
    path.resolve(
      __dirname,
      '../migrations/0001_accounts_and_friend_codes.sql'
    ),
    'utf8'
  );
  db.exec(migrationSql);

  const createBoundStatement = (sql: string, boundValues: unknown[] = []) => {
    const normalizeSql = sql.replace(/\?(\d+)/g, '?');
    return {
      bind(...values: unknown[]) {
        return createBoundStatement(sql, values);
      },
      async first<T = Record<string, unknown>>(): Promise<T | null> {
        const stmt = db.prepare(normalizeSql);
        const row = stmt.get(...(boundValues as never[])) as T | undefined;
        return row ?? null;
      },
      async run(): Promise<D1Result> {
        const stmt = db.prepare(normalizeSql);
        stmt.run(...(boundValues as never[]));
        return {
          success: true,
          meta: {} as D1Meta,
          results: [],
        };
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const stmt = db.prepare(normalizeSql);
        const rows = stmt.all(...(boundValues as never[])) as T[];
        return {
          success: true,
          meta: {} as D1Meta,
          results: rows,
        };
      },
      async raw<T = unknown[]>(): Promise<T[]> {
        return [];
      },
    } as unknown as D1PreparedStatement;
  };

  return {
    prepare(query: string) {
      return createBoundStatement(query);
    },
    async batch<T = unknown>(
      statements: D1PreparedStatement[]
    ): Promise<D1Result<T>[]> {
      const out: D1Result<T>[] = [];
      for (const s of statements) {
        out.push(await s.all<T>());
      }
      return out;
    },
    async exec(query: string): Promise<D1ExecResult> {
      db.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

/**
 * Real SQLite-backed DurableObjectNamespace harness for SignalingCoordinator.
 */
function createSqliteCoordinatorNamespace(): DurableObjectNamespace {
  const instances = new Map<string, SignalingCoordinator>();

  const getOrCreateCoordinator = (name: string): SignalingCoordinator => {
    let instance = instances.get(name);
    if (!instance) {
      const sqlite = new DatabaseSync(':memory:');
      const sqlStorage = {
        exec<T extends Record<string, SqlStorageValue>>(
          query: string,
          ...bindings: unknown[]
        ) {
          if (bindings.length === 0) {
            const trimmed = query.trim();
            if (/^SELECT\b/i.test(trimmed)) {
              const stmt = sqlite.prepare(trimmed);
              const rows = stmt.all() as T[];
              return {
                toArray: () => rows,
              };
            }
            sqlite.exec(query);
            return {
              toArray: () => [] as T[],
            };
          }

          const stmt = sqlite.prepare(query);
          if (/^\s*SELECT\b/i.test(query)) {
            const rows = stmt.all(...(bindings as never[])) as T[];
            return {
              toArray: () => rows,
            };
          }
          stmt.run(...(bindings as never[]));
          return {
            toArray: () => [] as T[],
          };
        },
      };

      const fakeState = {
        storage: {
          sql: sqlStorage,
        },
      } as unknown as DurableObjectState;

      instance = new SignalingCoordinator(fakeState, {});
      instances.set(name, instance);
    }
    return instance;
  };

  return {
    idFromName(name: string): DurableObjectId {
      return {
        toString: () => name,
        equals: (other: DurableObjectId) => other.toString() === name,
        name,
      } as unknown as DurableObjectId;
    },
    get(id: DurableObjectId): DurableObjectStub {
      const coordinator = getOrCreateCoordinator(id.toString());
      return {
        id,
        name: id.toString(),
        fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
          const req =
            input instanceof Request ? input : new Request(input, init);
          return coordinator.fetch(req);
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
}

/**
 * Isolated Test Double Auth Provider (never deployed in production index.ts).
 */
class TestDoubleAuthProvider implements AuthProviderAdapter {
  public readonly providerName = 'github-test-double';
  private readonly usersByCode = new Map<string, VerifiedExternalIdentity>();

  constructor(identities: Record<string, VerifiedExternalIdentity>) {
    for (const [code, id] of Object.entries(identities)) {
      this.usersByCode.set(code, id);
    }
  }

  public isConfigured(): boolean {
    return true;
  }

  public buildAuthorizationUrl(params: {
    state: string;
    callbackUrl: string;
  }): string {
    const u = new URL('https://auth.example.test/authorize');
    u.searchParams.set('state', params.state);
    u.searchParams.set('redirect_uri', params.callbackUrl);
    return u.toString();
  }

  public async exchangeCodeForIdentity(params: {
    code: string;
    callbackUrl: string;
  }): Promise<VerifiedExternalIdentity> {
    const found = this.usersByCode.get(params.code);
    if (!found) {
      throw new Error(`Invalid test auth code: ${params.code}`);
    }
    return found;
  }
}

function createTestEnv(): Env {
  return {
    DB: createSqliteD1Database(),
    SIGNALING_COORDINATOR: createSqliteCoordinatorNamespace(),
    SESSION_HMAC_SECRET: 'test-only-hmac-secret-key-for-unit-tests',
  };
}

const dummyCtx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

async function signInViaBrowserFlow(
  worker: ExportedHandler<Env>,
  env: Env,
  oauthCode: string
): Promise<AuthSessionResponse> {
  const loginRes = await worker.fetch!(
    new Request(
      'https://api.elm.local/auth/login?redirect_uri=http://127.0.0.1:49152/auth/callback&desktop_state=xyz123'
    ),
    env,
    dummyCtx
  );
  assert.equal(loginRes.status, 302);
  const location = loginRes.headers.get('Location');
  assert.ok(location);

  const authUrl = new URL(location);
  const stateParam = authUrl.searchParams.get('state');
  assert.ok(stateParam);

  const callbackRes = await worker.fetch!(
    new Request(
      `https://api.elm.local/auth/callback?code=${encodeURIComponent(
        oauthCode
      )}&state=${encodeURIComponent(stateParam)}`,
      {
        headers: {
          Accept: 'application/json',
        },
      }
    ),
    env,
    dummyCtx
  );
  assert.equal(callbackRes.status, 200);
  return (await callbackRes.json()) as AuthSessionResponse;
}

test('1. Real GitHubOAuthProvider fails closed when unconfigured and exchanges OAuth code when configured', async () => {
  const unconfigured = new GitHubOAuthProvider({});
  assert.equal(unconfigured.isConfigured(), false);

  const env = createTestEnv();
  const prodWorker = createApiWorker();
  const res = await prodWorker.fetch!(
    new Request(
      'https://api.elm.local/auth/login?redirect_uri=http://127.0.0.1:45821/auth/callback'
    ),
    env,
    dummyCtx
  );
  assert.equal(res.status, 503);
  const errBody = (await res.json()) as { error: string };
  assert.equal(errBody.error, 'AUTH_PROVIDER_NOT_CONFIGURED');

  // Verify GitHubOAuthProvider with mocked fetch
  const configured = new GitHubOAuthProvider({
    clientId: 'gh-client-id-123',
    clientSecret: 'gh-secret-xyz',
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('/login/oauth/access_token')) {
        return Response.json({ access_token: 'gho_mock_token_999' });
      }
      if (url.includes('api.github.com/user')) {
        return Response.json({
          id: 424242,
          login: 'yashith03',
          name: 'Yashith',
        });
      }
      return new Response('Not found', { status: 404 });
    },
  });

  assert.equal(configured.isConfigured(), true);
  const authUrl = configured.buildAuthorizationUrl({
    state: 'signed-state',
    callbackUrl: 'https://api.elm.local/auth/callback',
  });
  assert.ok(authUrl.startsWith('https://github.com/login/oauth/authorize'));
  assert.ok(authUrl.includes('client_id=gh-client-id-123'));

  const identity = await configured.exchangeCodeForIdentity({
    code: 'sample-gh-code',
    callbackUrl: 'https://api.elm.local/auth/callback',
  });
  assert.deepEqual(identity, {
    provider: 'github',
    providerSubject: '424242',
    displayName: 'Yashith',
  });
});

test('2. Permanent Friend Code is created once in D1 and reused across restarts and repeated sign-ins', async () => {
  const env = createTestEnv();
  let aliceDisplayName = 'Alice (Initial)';

  const worker = createApiWorker({
    authAdapterFactory: () => ({
      providerName: 'github',
      isConfigured: () => true,
      buildAuthorizationUrl: ({ state, callbackUrl }) =>
        `https://auth.example.test/authorize?state=${state}&redirect_uri=${callbackUrl}`,
      exchangeCodeForIdentity: async () => ({
        provider: 'github',
        providerSubject: 'github-user-1001',
        displayName: aliceDisplayName,
      }),
    }),
  });

  const firstSession = await signInViaBrowserFlow(worker, env, 'code-1');
  assert.match(firstSession.account.friendCode, FRIEND_CODE_REGEX);
  assert.equal(firstSession.account.displayName, 'Alice (Initial)');

  // Simulate app restart and second sign-in with updated profile name
  aliceDisplayName = 'Alice (Renamed)';
  const secondSession = await signInViaBrowserFlow(worker, env, 'code-2');

  assert.equal(
    secondSession.account.accountId,
    firstSession.account.accountId,
    'Account ID must remain identical across sign-ins'
  );
  assert.equal(
    secondSession.account.friendCode,
    firstSession.account.friendCode,
    'Permanent Friend Code must be reused and never regenerated'
  );
  assert.equal(secondSession.account.displayName, 'Alice (Renamed)');

  // Verify /auth/me returns the same stored account & Friend Code
  const meRes = await worker.fetch!(
    new Request('https://api.elm.local/auth/me', {
      headers: { Authorization: `Bearer ${secondSession.token}` },
    }),
    env,
    dummyCtx
  );
  assert.equal(meRes.status, 200);
  const meBody = (await meRes.json()) as { account: AccountProfile };
  assert.equal(meBody.account.friendCode, firstSession.account.friendCode);
});

test('3. Invite flow edge cases: invalid codes, self-invites, offline owners, duplicate requests, owner-only accept, simultaneous accepts, 1:1 session limit, and signaling/join security gates', async () => {
  const env = createTestEnv();
  const testAuth = new TestDoubleAuthProvider({
    'code-alice': {
      provider: 'github',
      providerSubject: 'sub-alice',
      displayName: 'Alice Host',
    },
    'code-bob': {
      provider: 'github',
      providerSubject: 'sub-bob',
      displayName: 'Bob Guest',
    },
    'code-charlie': {
      provider: 'github',
      providerSubject: 'sub-charlie',
      displayName: 'Charlie Peer',
    },
  });

  const worker = createApiWorker({
    authAdapterFactory: () => testAuth,
  });

  const alice = await signInViaBrowserFlow(worker, env, 'code-alice');
  const bob = await signInViaBrowserFlow(worker, env, 'code-bob');
  const charlie = await signInViaBrowserFlow(worker, env, 'code-charlie');

  const authHeaders = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  });

  // --- SECURITY INVARIANT A: No signaling admitted while idle (before any invite/acceptance) ---
  const idleSignalRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ signalType: 'webrtc:offer' }),
    }),
    env,
    dummyCtx
  );
  assert.equal(idleSignalRes.status, 403);
  assert.equal(
    ((await idleSignalRes.json()) as { error: string }).error,
    'SIGNALING_NOT_ADMITTED_BEFORE_ACCEPTANCE'
  );

  // --- EDGE CASE 1: Invalid Friend Code format ---
  const invalidFormatRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ friendCode: 'BAD-CODE-123' }),
    }),
    env,
    dummyCtx
  );
  assert.equal(invalidFormatRes.status, 400);
  assert.equal(
    ((await invalidFormatRes.json()) as { error: string }).error,
    'INVALID_FRIEND_CODE_FORMAT'
  );

  // --- EDGE CASE 2: Non-existent valid Friend Code ---
  const notFoundRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ friendCode: 'ELM-2345-6789' }),
    }),
    env,
    dummyCtx
  );
  assert.equal(notFoundRes.status, 404);
  assert.equal(
    ((await notFoundRes.json()) as { error: string }).error,
    'FRIEND_CODE_NOT_FOUND'
  );

  // --- EDGE CASE 3: Self-invite rejected ---
  const selfInviteRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ friendCode: alice.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(selfInviteRes.status, 400);
  assert.equal(
    ((await selfInviteRes.json()) as { error: string }).error,
    'SELF_INVITE_NOT_ALLOWED'
  );

  // --- EDGE CASE 4: Offline owner rejected ---
  const offlineInviteRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ friendCode: alice.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(offlineInviteRes.status, 409);
  assert.equal(
    ((await offlineInviteRes.json()) as { error: string }).error,
    'TARGET_OFFLINE'
  );

  // Bring Alice, Bob, and Charlie online in Presence
  for (const peer of [alice, bob, charlie]) {
    const presRes = await worker.fetch!(
      new Request('https://api.elm.local/presence/connect', {
        method: 'POST',
        headers: authHeaders(peer.token),
      }),
      env,
      dummyCtx
    );
    assert.equal(presRes.status, 200);
  }

  // Bob sends a valid invite to Alice
  const createInviteRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({
        friendCode: alice.account.friendCode.toLowerCase(),
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(createInviteRes.status, 201);
  const { invite: bobInvite } = (await createInviteRes.json()) as {
    invite: InviteSummary;
  };
  assert.equal(bobInvite.requesterAccountId, bob.account.accountId);
  assert.equal(bobInvite.requesterDisplayName, 'Bob Guest');
  assert.equal(bobInvite.targetAccountId, alice.account.accountId);
  assert.equal(bobInvite.status, 'pending');

  // --- EDGE CASE 5: Duplicate invite request rejected ---
  const dupInviteRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ friendCode: alice.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(dupInviteRes.status, 409);
  assert.equal(
    ((await dupInviteRes.json()) as { error: string }).error,
    'DUPLICATE_PENDING_INVITE'
  );

  // --- EDGE CASE 6: Second concurrent outgoing invite from Bob to Charlie rejected ---
  const secondOutgoingRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ friendCode: charlie.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(secondOutgoingRes.status, 409);
  assert.equal(
    ((await secondOutgoingRes.json()) as { error: string }).error,
    'OUTGOING_INVITE_ALREADY_PENDING'
  );

  // --- SECURITY INVARIANT B: No signaling admitted while invite is pending (before acceptance) ---
  const pendingSignalRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ signalType: 'webrtc:offer' }),
    }),
    env,
    dummyCtx
  );
  assert.equal(pendingSignalRes.status, 403);
  assert.equal(
    ((await pendingSignalRes.json()) as { error: string }).error,
    'SIGNALING_NOT_ADMITTED_BEFORE_ACCEPTANCE'
  );

  // --- EDGE CASE 7: Accept only from intended owner (Bob and Charlie cannot accept Alice's invite) ---
  for (const nonOwner of [bob, charlie]) {
    const hijackAcceptRes = await worker.fetch!(
      new Request(
        `https://api.elm.local/invites/${bobInvite.inviteId}/respond`,
        {
          method: 'POST',
          headers: authHeaders(nonOwner.token),
          body: JSON.stringify({ action: 'accept' }),
        }
      ),
      env,
      dummyCtx
    );
    assert.equal(hijackAcceptRes.status, 403);
    assert.equal(
      ((await hijackAcceptRes.json()) as { error: string }).error,
      'NOT_INVITE_OWNER'
    );
  }

  // Charlie also sends an invite to Alice so Alice has 2 incoming pending invites (from Bob and Charlie)
  const charlieInviteRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(charlie.token),
      body: JSON.stringify({ friendCode: alice.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(charlieInviteRes.status, 201);
  const { invite: charlieInvite } = (await charlieInviteRes.json()) as {
    invite: InviteSummary;
  };

  // Verify Alice's presence snapshot shows both incoming invites with requester identities
  const aliceStateRes = await worker.fetch!(
    new Request('https://api.elm.local/presence/state', {
      headers: authHeaders(alice.token),
    }),
    env,
    dummyCtx
  );
  const { snapshot: aliceSnapshot } = (await aliceStateRes.json()) as {
    snapshot: PresenceStateSnapshot;
  };
  assert.equal(aliceSnapshot.incomingInvites.length, 2);

  // --- EDGE CASE 8: Alice accepts Bob's invite with independent media selection (Screen Video ON, Mic OFF, Device Audio ON) ---
  const acceptBobRes = await worker.fetch!(
    new Request(
      `https://api.elm.local/invites/${bobInvite.inviteId}/respond`,
      {
        method: 'POST',
        headers: authHeaders(alice.token),
        body: JSON.stringify({
          action: 'accept',
          mediaSelection: {
            screenVideo: true,
            microphoneAudio: false,
            deviceAudio: true,
          },
        }),
      }
    ),
    env,
    dummyCtx
  );
  assert.equal(acceptBobRes.status, 200);
  const { session: approvedSession } = (await acceptBobRes.json()) as {
    invite: InviteSummary;
    session: ApprovedSessionSummary;
  };
  assert.ok(approvedSession.sessionId);
  assert.equal(approvedSession.hostAccountId, alice.account.accountId);
  assert.equal(approvedSession.guestAccountId, bob.account.accountId);
  assert.deepEqual(approvedSession.hostMediaSelection, {
    screenVideo: true,
    microphoneAudio: false,
    deviceAudio: true,
  });

  // --- EDGE CASE 9: Duplicate accept rejected & viewer cannot be joined by third peer ---
  // Decline Charlie's pending invite so Charlie remains outside the session for Security Invariant C
  const declineCharlieRes = await worker.fetch!(
    new Request(
      `https://api.elm.local/invites/${charlieInvite.inviteId}/respond`,
      {
        method: 'POST',
        headers: authHeaders(alice.token),
        body: JSON.stringify({ action: 'decline' }),
      }
    ),
    env,
    dummyCtx
  );
  assert.equal(declineCharlieRes.status, 200);

  // Duplicate accept on Bob's already accepted invite is rejected
  const duplicateAcceptBobRes = await worker.fetch!(
    new Request(
      `https://api.elm.local/invites/${bobInvite.inviteId}/respond`,
      {
        method: 'POST',
        headers: authHeaders(alice.token),
        body: JSON.stringify({ action: 'accept' }),
      }
    ),
    env,
    dummyCtx
  );
  assert.equal(duplicateAcceptBobRes.status, 409);
  assert.equal(
    ((await duplicateAcceptBobRes.json()) as { error: string }).error,
    'INVITE_ALREADY_RESOLVED'
  );

  // Charlie cannot send a connect invite to Bob while Bob is a viewer in Alice's session
  const inviteViewerBobRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(charlie.token),
      body: JSON.stringify({ friendCode: bob.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(inviteViewerBobRes.status, 409);
  assert.equal(
    ((await inviteViewerBobRes.json()) as { error: string }).error,
    'CANNOT_JOIN_VIEWER_SESSION'
  );

  // --- SECURITY INVARIANT C: Knowing the Friend Code (and even sessionId) CANNOT join an approved session ---
  const charlieJoinByCodeRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/join', {
      method: 'POST',
      headers: authHeaders(charlie.token),
      body: JSON.stringify({
        friendCode: alice.account.friendCode,
        sessionId: approvedSession.sessionId,
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(charlieJoinByCodeRes.status, 403);
  assert.equal(
    ((await charlieJoinByCodeRes.json()) as { error: string }).error,
    'UNAUTHORIZED_SESSION_PARTICIPANT'
  );

  const charlieSignalByCodeRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(charlie.token),
      body: JSON.stringify({
        friendCode: alice.account.friendCode,
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(charlieSignalByCodeRes.status, 403);
  assert.equal(
    ((await charlieSignalByCodeRes.json()) as { error: string }).error,
    'UNAUTHORIZED_SESSION_PARTICIPANT'
  );

  // Disconnect active session and verify non-resumable clean state
  const disconnectRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/disconnect', {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ sessionId: approvedSession.sessionId }),
    }),
    env,
    dummyCtx
  );
  assert.equal(disconnectRes.status, 200);

  // After disconnect, stale signaling referencing the ended sessionId is rejected with SESSION_ALREADY_ENDED,
  // and signaling without a sessionId while idle is rejected with SIGNALING_NOT_ADMITTED_BEFORE_ACCEPTANCE
  const postEndStaleSignalRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ sessionId: approvedSession.sessionId }),
    }),
    env,
    dummyCtx
  );
  assert.equal(postEndStaleSignalRes.status, 409);
  assert.equal(
    ((await postEndStaleSignalRes.json()) as { error: string }).error,
    'SESSION_ALREADY_ENDED'
  );

  const postEndIdleSignalRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({}),
    }),
    env,
    dummyCtx
  );
  assert.equal(postEndIdleSignalRes.status, 403);
  assert.equal(
    ((await postEndIdleSignalRes.json()) as { error: string }).error,
    'SIGNALING_NOT_ADMITTED_BEFORE_ACCEPTANCE'
  );
});

test('4. Approved session WebRTC signaling relay (offer, answer, ICE, media-status) and non-signaling rejection', async () => {
  const env = createTestEnv();
  const testAuth = new TestDoubleAuthProvider({
    'code-alice': {
      provider: 'github',
      providerSubject: 'sub-alice',
      displayName: 'Alice Host',
    },
    'code-bob': {
      provider: 'github',
      providerSubject: 'sub-bob',
      displayName: 'Bob Guest',
    },
    'code-charlie': {
      provider: 'github',
      providerSubject: 'sub-charlie',
      displayName: 'Charlie Peer',
    },
  });

  const worker = createApiWorker({
    authAdapterFactory: () => testAuth,
  });

  const alice = await signInViaBrowserFlow(worker, env, 'code-alice');
  const bob = await signInViaBrowserFlow(worker, env, 'code-bob');
  const charlie = await signInViaBrowserFlow(worker, env, 'code-charlie');

  const authHeaders = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  });

  for (const peer of [alice, bob, charlie]) {
    await worker.fetch!(
      new Request('https://api.elm.local/presence/connect', {
        method: 'POST',
        headers: authHeaders(peer.token),
      }),
      env,
      dummyCtx
    );
  }

  const inviteRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ friendCode: alice.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  const { invite } = (await inviteRes.json()) as { invite: InviteSummary };

  const acceptRes = await worker.fetch!(
    new Request(`https://api.elm.local/invites/${invite.inviteId}/respond`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({
        action: 'accept',
        mediaSelection: {
          screenVideo: false,
          microphoneAudio: false,
          deviceAudio: true,
        },
      }),
    }),
    env,
    dummyCtx
  );
  const { session } = (await acceptRes.json()) as {
    session: ApprovedSessionSummary;
  };

  // Alice sends a WebRTC SDP offer signal to Bob
  const offerRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({
        sessionId: session.sessionId,
        payload: {
          type: 'offer',
          sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\n',
          activeTracks: [
            {
              source: 'deviceAudio',
              kind: 'audio',
              trackId: 'track-dev-1',
              streamId: 'elm-stream-deviceAudio',
              label: 'WASAPI Loopback Audio',
            },
          ],
        },
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(offerRes.status, 200);

  // Charlie cannot poll signals for Alice & Bob's session
  const charliePollRes = await worker.fetch!(
    new Request(
      `https://api.elm.local/sessions/signals?sessionId=${session.sessionId}&afterSeq=0`,
      {
        headers: authHeaders(charlie.token),
      }
    ),
    env,
    dummyCtx
  );
  assert.equal(charliePollRes.status, 403);

  // Bob polls and receives Alice's offer signal
  const bobPollRes = await worker.fetch!(
    new Request(
      `https://api.elm.local/sessions/signals?sessionId=${session.sessionId}&afterSeq=0`,
      {
        headers: authHeaders(bob.token),
      }
    ),
    env,
    dummyCtx
  );
  assert.equal(bobPollRes.status, 200);
  const bobSignals = (await bobPollRes.json()) as {
    signals: Array<{ seq: number; payload: { type: string } }>;
  };
  assert.equal(bobSignals.signals.length, 1);
  assert.equal(bobSignals.signals[0].payload.type, 'offer');

  // Worker rejects non-signaling payloads (media streaming or chat payloads are never handled by Worker)
  const invalidPayloadRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({
        sessionId: session.sessionId,
        payload: {
          type: 'chat-message',
          text: 'should not go through worker',
        },
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(invalidPayloadRes.status, 400);
  assert.equal(
    ((await invalidPayloadRes.json()) as { error: string }).error,
    'INVALID_SIGNAL_PAYLOAD'
  );
});

test('5. Phase 4: Unified idempotent teardown, liveness check vs session duration, stale event rejection, and non-resumable network recovery', async () => {
  const env = createTestEnv();
  const testAuth = new TestDoubleAuthProvider({
    'code-alice': {
      provider: 'github',
      providerSubject: 'sub-alice',
      displayName: 'Alice Host',
    },
    'code-bob': {
      provider: 'github',
      providerSubject: 'sub-bob',
      displayName: 'Bob Guest',
    },
  });

  const worker = createApiWorker({
    authAdapterFactory: () => testAuth,
  });

  const alice = await signInViaBrowserFlow(worker, env, 'code-alice');
  const bob = await signInViaBrowserFlow(worker, env, 'code-bob');

  const authHeaders = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  });

  const connectBothOnline = async () => {
    for (const peer of [alice, bob]) {
      const res = await worker.fetch!(
        new Request('https://api.elm.local/presence/connect', {
          method: 'POST',
          headers: authHeaders(peer.token),
        }),
        env,
        dummyCtx
      );
      assert.equal(res.status, 200);
    }
  };

  const createAndAcceptFreshSession = async (): Promise<ApprovedSessionSummary> => {
    await connectBothOnline();
    const invRes = await worker.fetch!(
      new Request('https://api.elm.local/invites', {
        method: 'POST',
        headers: authHeaders(bob.token),
        body: JSON.stringify({ friendCode: alice.account.friendCode }),
      }),
      env,
      dummyCtx
    );
    assert.equal(invRes.status, 201);
    const { invite } = (await invRes.json()) as { invite: InviteSummary };

    const accRes = await worker.fetch!(
      new Request(`https://api.elm.local/invites/${invite.inviteId}/respond`, {
        method: 'POST',
        headers: authHeaders(alice.token),
        body: JSON.stringify({
          action: 'accept',
          mediaSelection: {
            screenVideo: true,
            microphoneAudio: false,
            deviceAudio: true,
          },
        }),
      }),
      env,
      dummyCtx
    );
    assert.equal(accRes.status, 200);
    const { session } = (await accRes.json()) as {
      session: ApprovedSessionSummary;
    };
    return session;
  };

  // --- CASE 1 & 6: Disconnect from Host A + Duplicate teardown idempotency ---
  const session1 = await createAndAcceptFreshSession();
  const discA1 = await worker.fetch!(
    new Request('https://api.elm.local/sessions/disconnect', {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({
        sessionId: session1.sessionId,
        reason: 'user_top_bar_disconnect',
        subReason: 'top_bar_host_a',
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(discA1.status, 200);
  const discA1Body = (await discA1.json()) as {
    disconnected: boolean;
    alreadyEnded: boolean;
    receipt: { duplicateCallCount: number; reason: string; subReason: string };
  };
  assert.equal(discA1Body.disconnected, true);
  assert.equal(discA1Body.alreadyEnded, false);
  assert.equal(discA1Body.receipt.duplicateCallCount, 0);
  assert.equal(discA1Body.receipt.reason, 'user_top_bar_disconnect');

  // Duplicate teardown from Alice and then from Bob on already-ended session1 succeeds idempotently
  const discA2 = await worker.fetch!(
    new Request('https://api.elm.local/sessions/disconnect', {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ sessionId: session1.sessionId }),
    }),
    env,
    dummyCtx
  );
  assert.equal(discA2.status, 200);
  const discA2Body = (await discA2.json()) as {
    alreadyEnded: boolean;
    receipt: { duplicateCallCount: number };
  };
  assert.equal(discA2Body.alreadyEnded, true);
  assert.equal(discA2Body.receipt.duplicateCallCount, 1);

  const discB3 = await worker.fetch!(
    new Request('https://api.elm.local/sessions/disconnect', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ sessionId: session1.sessionId }),
    }),
    env,
    dummyCtx
  );
  assert.equal(discB3.status, 200);
  const discB3Body = (await discB3.json()) as {
    alreadyEnded: boolean;
    receipt: { duplicateCallCount: number };
  };
  assert.equal(discB3Body.alreadyEnded, true);
  assert.equal(discB3Body.receipt.duplicateCallCount, 2);

  // --- CASE 2: Disconnect from Guest B ---
  const session2 = await createAndAcceptFreshSession();
  assert.notEqual(session2.sessionId, session1.sessionId);
  const discB = await worker.fetch!(
    new Request('https://api.elm.local/sessions/disconnect', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({
        sessionId: session2.sessionId,
        reason: 'user_top_bar_disconnect',
        subReason: 'top_bar_guest_b',
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(discB.status, 200);

  // --- CASE 3: App close from A and B ---
  const session3 = await createAndAcceptFreshSession();
  const closeARes = await worker.fetch!(
    new Request('https://api.elm.local/presence/disconnect', {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({
        reason: 'app_closed',
        subReason: 'app_close_host_a',
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(closeARes.status, 200);
  const closeABody = (await closeARes.json()) as {
    ok: boolean;
    receipt: { sessionId: string; reason: string; subReason: string };
  };
  assert.equal(closeABody.receipt.sessionId, session3.sessionId);
  assert.equal(closeABody.receipt.reason, 'app_closed');

  // Reopen app (reconnect presence) -> old session3 must NOT restart
  const reopenARes = await worker.fetch!(
    new Request('https://api.elm.local/presence/connect', {
      method: 'POST',
      headers: authHeaders(alice.token),
    }),
    env,
    dummyCtx
  );
  const reopenASnap = (await reopenARes.json()) as {
    snapshot: PresenceStateSnapshot;
  };
  assert.equal(reopenASnap.snapshot.online, true);
  assert.equal(reopenASnap.snapshot.activeSession, null);

  // --- CASE 4: Force quit / abrupt loss detected via Liveness Check (and verifying liveness threshold is NOT a time limit) ---
  const session4 = await createAndAcceptFreshSession();
  const baseMs = Date.parse(session4.createdAt);

  // Simulate session running for 60 seconds (20x a 3000ms liveness threshold) with regular heartbeats:
  // Proves liveness threshold is NOT a time limit on a connected session!
  for (const offsetSec of [10, 25, 45, 60]) {
    const tickIso = new Date(baseMs + offsetSec * 1000).toISOString();
    for (const peer of [alice, bob]) {
      const hbRes = await worker.fetch!(
        new Request('https://api.elm.local/sessions/heartbeat', {
          method: 'POST',
          headers: authHeaders(peer.token),
          body: JSON.stringify({
            sessionId: session4.sessionId,
            timestampIso: tickIso,
          }),
        }),
        env,
        dummyCtx
      );
      assert.equal(hbRes.status, 200);
    }

    const checkAliveRes = await worker.fetch!(
      new Request('https://api.elm.local/sessions/check-liveness', {
        method: 'POST',
        headers: authHeaders(alice.token),
        body: JSON.stringify({
          sessionId: session4.sessionId,
          nowIso: new Date(baseMs + offsetSec * 1000 + 500).toISOString(),
          livenessTimeoutMs: 3000,
        }),
      }),
      env,
      dummyCtx
    );
    assert.equal(checkAliveRes.status, 200);
    const aliveBody = (await checkAliveRes.json()) as {
      alive: boolean;
      sessionDurationMs: number;
    };
    assert.equal(aliveBody.alive, true);
  }

  // Now simulate Bob force-quitting at t=60s (no close event arrives; Alice keeps heartbeating at t=64s)
  const t64Iso = new Date(baseMs + 64000).toISOString();
  await worker.fetch!(
    new Request('https://api.elm.local/sessions/heartbeat', {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({
        sessionId: session4.sessionId,
        timestampIso: t64Iso,
      }),
    }),
    env,
    dummyCtx
  );

  const livenessDropRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/check-liveness', {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({
        sessionId: session4.sessionId,
        nowIso: t64Iso,
        livenessTimeoutMs: 3000,
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(livenessDropRes.status, 200);
  const dropBody = (await livenessDropRes.json()) as {
    alive: boolean;
    receipt: { reason: string; subReason: string; detectionTimeMs: number };
  };
  assert.equal(dropBody.alive, false);
  assert.equal(dropBody.receipt.reason, 'connection_lost');
  assert.equal(dropBody.receipt.subReason, 'liveness_timeout_guest_b');

  // --- CASE 5: Stale session events (signal, poll, heartbeat) rejected with 409 SESSION_ALREADY_ENDED ---
  const staleSignalRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({
        sessionId: session4.sessionId,
        payload: { type: 'answer', sdp: 'v=0\r\n' },
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(staleSignalRes.status, 409);
  assert.equal(
    ((await staleSignalRes.json()) as { error: string }).error,
    'SESSION_ALREADY_ENDED'
  );

  const staleHeartbeatRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/heartbeat', {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ sessionId: session4.sessionId }),
    }),
    env,
    dummyCtx
  );
  assert.equal(staleHeartbeatRes.status, 409);
  assert.equal(
    ((await staleHeartbeatRes.json()) as { error: string }).error,
    'SESSION_ALREADY_ENDED'
  );

  // Fresh invite after network recovery creates a brand-new session
  const session5 = await createAndAcceptFreshSession();
  assert.notEqual(session5.sessionId, session4.sessionId);
});

test('6. Phase 5: Pilot installer download page, download manifest, STUN-only policy, and zero-TURN/zero-auto-upgrade invariants', async () => {
  const env = createTestEnv();
  const worker = createApiWorker();

  const healthRes = await worker.fetch!(
    new Request('https://api.elm.local/health'),
    env,
    dummyCtx
  );
  assert.equal(healthRes.status, 200);
  const healthBody = (await healthRes.json()) as {
    status: string;
    phase: string;
    protocolVersion: string;
  };
  assert.equal(healthBody.status, 'ok');
  assert.equal(healthBody.phase, 'phase-5-staging-and-installer-pilot');
  assert.equal(healthBody.protocolVersion, '0.5.0-phase5');

  const manifestRes = await worker.fetch!(
    new Request('https://api.elm.local/download/manifest.json'),
    env,
    dummyCtx
  );
  assert.equal(manifestRes.status, 200);
  const manifest = (await manifestRes.json()) as {
    appName: string;
    platform: string;
    installerFilename: string;
    autoUpgradeEnabled: boolean;
    stunOnlyPilot: boolean;
    turnEnabled: boolean;
    paidServicesEnabled: boolean;
    stunServers: string[];
    restrictiveNetworkNotice: string;
  };
  assert.equal(manifest.appName, 'Elm-AnyDesk');
  assert.equal(manifest.platform, 'win32-x64');
  assert.equal(manifest.installerFilename, 'Elm-AnyDesk-Setup-0.5.0-x64.exe');
  assert.equal(manifest.autoUpgradeEnabled, false);
  assert.equal(manifest.stunOnlyPilot, true);
  assert.equal(manifest.turnEnabled, false);
  assert.equal(manifest.paidServicesEnabled, false);
  assert.ok(manifest.stunServers.every((s) => s.startsWith('stun:')));
  assert.ok(manifest.restrictiveNetworkNotice.includes('STUN-only mode'));

  const pageRes = await worker.fetch!(
    new Request('https://api.elm.local/download', {
      headers: { Accept: 'text/html' },
    }),
    env,
    dummyCtx
  );
  assert.equal(pageRes.status, 200);
  assert.ok(pageRes.headers.get('Content-Type')?.includes('text/html'));
  const html = await pageRes.text();
  assert.ok(html.includes('Elm-AnyDesk-Setup-0.5.0-x64.exe'));
  assert.ok(html.includes('Zero-Bill STUN-Only Pilot'));
  assert.ok(html.includes('TURN Disabled'));
  assert.ok(html.includes('Auto-Upgrade Disabled'));
});

test('7. Anonymous device registration: idempotent retry, secret protection, forced code collision retry, and invite flow', async () => {
  const env = createTestEnv();

  // Sequence of codes:
  // 1st call -> ELM-AAAA-BBBB (assigned to Device 1)
  // 2nd & 3rd calls -> ELM-AAAA-BBBB (forced collision for Device 2!)
  // 4th call -> ELM-CCCC-DDDD (assigned to Device 2 after collision retries)
  const generatedSequence = [
    'ELM-AAAA-BBBB',
    'ELM-AAAA-BBBB',
    'ELM-AAAA-BBBB',
    'ELM-CCCC-DDDD',
  ];
  let seqIdx = 0;

  const worker = createApiWorker({
    codeGenerator: () => {
      const next = generatedSequence[seqIdx];
      seqIdx += 1;
      return next ?? 'ELM-EEEE-FFFF';
    },
  });

  const device1Cred = {
    deviceId: 'device-install-1111-2222-3333',
    deviceSecret: 'secret-11112222333344445555666677778888',
  };
  const device2Cred = {
    deviceId: 'device-install-4444-5555-6666',
    deviceSecret: 'secret-44445555666677778888999900001111',
  };

  // 1. Register Device 1
  const reg1Res = await worker.fetch!(
    new Request('https://api.elm.local/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(device1Cred),
    }),
    env,
    dummyCtx
  );
  assert.equal(reg1Res.status, 200);
  const reg1 = (await reg1Res.json()) as {
    token: string;
    alreadyRegistered: boolean;
    account: AccountProfile;
  };
  assert.equal(reg1.alreadyRegistered, false);
  assert.equal(reg1.account.friendCode, 'ELM-AAAA-BBBB');

  // 2. Idempotent retry / restart for Device 1 preserves the same code and accountId
  const retry1Res = await worker.fetch!(
    new Request('https://api.elm.local/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(device1Cred),
    }),
    env,
    dummyCtx
  );
  assert.equal(retry1Res.status, 200);
  const retry1 = (await retry1Res.json()) as {
    token: string;
    alreadyRegistered: boolean;
    account: AccountProfile;
  };
  assert.equal(retry1.alreadyRegistered, true);
  assert.equal(retry1.account.accountId, reg1.account.accountId);
  assert.equal(retry1.account.friendCode, 'ELM-AAAA-BBBB');

  // 3. Wrong secret for Device 1's deviceId is rejected
  const badSecretRes = await worker.fetch!(
    new Request('https://api.elm.local/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: device1Cred.deviceId,
        deviceSecret: 'wrong-secret-0000000000000000000000000000',
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(badSecretRes.status, 401);
  assert.equal(
    ((await badSecretRes.json()) as { error: string }).error,
    'DEVICE_SECRET_MISMATCH'
  );

  // 4. Register Device 2 with forced code collisions -> retries and receives ELM-CCCC-DDDD
  const reg2Res = await worker.fetch!(
    new Request('https://api.elm.local/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(device2Cred),
    }),
    env,
    dummyCtx
  );
  assert.equal(reg2Res.status, 200);
  const reg2 = (await reg2Res.json()) as {
    token: string;
    alreadyRegistered: boolean;
    account: AccountProfile;
  };
  assert.equal(reg2.alreadyRegistered, false);
  assert.equal(reg2.account.friendCode, 'ELM-CCCC-DDDD');
  assert.equal(seqIdx, 4);

  // 5. Device 1 & Device 2 go online and Device 2 sends an invite to Device 1 without any GitHub login
  for (const token of [reg1.token, reg2.token]) {
    const onlineRes = await worker.fetch!(
      new Request('https://api.elm.local/presence/connect', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      }),
      env,
      dummyCtx
    );
    assert.equal(onlineRes.status, 200);
  }

  const inviteRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${reg2.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ friendCode: reg1.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(inviteRes.status, 201);
});

test('8. Request cancel, close cleanup, 120s expiry, stale presence lookup, and reverse Invite intent', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_780_000_000_000 });

  {
    const env = createTestEnv();
    const worker = createApiWorker({
      codeGenerator: (() => {
        const codes = ['ELM-1111-2222', 'ELM-3333-4444'];
        let idx = 0;
        return () => codes[idx++] ?? 'ELM-9999-0000';
      })(),
    });

    const regA = (await (
      await worker.fetch!(
        new Request('https://api.elm.local/devices/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceId: 'device-a-8888-1111',
            deviceSecret: 'secret-aaaa1111222233334444555566667777',
          }),
        }),
        env,
        dummyCtx
      )
    ).json()) as { token: string; account: AccountProfile };

    const regB = (await (
      await worker.fetch!(
        new Request('https://api.elm.local/devices/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceId: 'device-b-8888-2222',
            deviceSecret: 'secret-bbbb1111222233334444555566667777',
          }),
        }),
        env,
        dummyCtx
      )
    ).json()) as { token: string; account: AccountProfile };

    const goOnline = async (token: string) => {
      const r = await worker.fetch!(
        new Request('https://api.elm.local/presence/connect', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        }),
        env,
        dummyCtx
      );
      assert.equal(r.status, 200);
    };

    const getState = async (token: string) => {
      const r = await worker.fetch!(
        new Request('https://api.elm.local/presence/state', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        env,
        dummyCtx
      );
      assert.equal(r.status, 200);
      return (await r.json()) as {
        snapshot: {
          online: boolean;
          incomingInvites: Array<{ inviteId: string; intent: string }>;
          outgoingInvite: { inviteId: string; intent: string; expiresAt: string } | null;
          recentExpiredOutgoingInvite: { inviteId: string; status: string } | null;
          activeSession: {
            sessionId: string;
            hostAccountId: string;
            guestAccountId: string;
          } | null;
        };
      };
    };

    await goOnline(regA.token);
    await goOnline(regB.token);

    // 1. Presence lookup shows peer B online
    const lookupOnlineRes = await worker.fetch!(
      new Request('https://api.elm.local/presence/lookup', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regA.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ friendCodes: [regB.account.friendCode] }),
      }),
      env,
      dummyCtx
    );
    assert.equal(lookupOnlineRes.status, 200);
    const lookupOnline = (await lookupOnlineRes.json()) as {
      statuses: Record<string, boolean>;
    };
    assert.equal(lookupOnline.statuses[regB.account.friendCode], true);

    // 2. Sender A sends request; Recipient B cannot cancel (403); Sender A cancels (200)
    const inv1Res = await worker.fetch!(
      new Request('https://api.elm.local/invites', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regA.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ friendCode: regB.account.friendCode }),
      }),
      env,
      dummyCtx
    );
    assert.equal(inv1Res.status, 201);
    const inv1 = (await inv1Res.json()) as {
      invite: { inviteId: string; expiresAt: string; intent: string };
    };
    assert.equal(inv1.invite.intent, 'connect');
    assert.ok(inv1.invite.expiresAt);

    const bCancelRes = await worker.fetch!(
      new Request(`https://api.elm.local/invites/${inv1.invite.inviteId}/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regB.token}` },
      }),
      env,
      dummyCtx
    );
    assert.equal(bCancelRes.status, 403);

    const aCancelRes = await worker.fetch!(
      new Request(`https://api.elm.local/invites/${inv1.invite.inviteId}/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regA.token}` },
      }),
      env,
      dummyCtx
    );
    assert.equal(aCancelRes.status, 200);

    const stateBAfterCancel = await getState(regB.token);
    assert.equal(stateBAfterCancel.snapshot.incomingInvites.length, 0);

    // Late accept after cancel fails cleanly
    const lateAcceptAfterCancel = await worker.fetch!(
      new Request(`https://api.elm.local/invites/${inv1.invite.inviteId}/respond`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regB.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'accept' }),
      }),
      env,
      dummyCtx
    );
    assert.equal(lateAcceptAfterCancel.status, 409);

    // 3. Server 60-second expiry: advance clock 61s, verify expiry and single outcome
    const inv2Res = await worker.fetch!(
      new Request('https://api.elm.local/invites', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regA.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ friendCode: regB.account.friendCode }),
      }),
      env,
      dummyCtx
    );
    assert.equal(inv2Res.status, 201);
    const inv2 = (await inv2Res.json()) as { invite: { inviteId: string } };

    // Keep both presences alive while verifying inv2 stays pending at 119s and expires at 120s
    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(25_000);
      await goOnline(regA.token);
      await goOnline(regB.token);
    }
    t.mock.timers.tick(19_000); // t = 119s (< 120s invite, 19s < 30s presence TTL)
    const stateBeforeExpiry = await getState(regA.token);
    assert.equal(stateBeforeExpiry.snapshot.outgoingInvite?.inviteId, inv2.invite.inviteId);

    t.mock.timers.tick(1_000); // t = 120s (at deadline, 20s < 30s since last heartbeat)

    const stateAAfterExpiry = await getState(regA.token);
    assert.equal(stateAAfterExpiry.snapshot.outgoingInvite, null);
    assert.equal(
      stateAAfterExpiry.snapshot.recentExpiredOutgoingInvite?.inviteId,
      inv2.invite.inviteId
    );
    assert.equal(
      stateAAfterExpiry.snapshot.recentExpiredOutgoingInvite?.status,
      'expired'
    );

    const stateBAfterExpiry = await getState(regB.token);
    assert.equal(stateBAfterExpiry.snapshot.incomingInvites.length, 0);

    const lateAcceptExpired = await worker.fetch!(
      new Request(`https://api.elm.local/invites/${inv2.invite.inviteId}/respond`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regB.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'accept' }),
      }),
      env,
      dummyCtx
    );
    assert.equal(lateAcceptExpired.status, 409);
    assert.equal(
      ((await lateAcceptExpired.json()) as { error: string }).error,
      'INVITE_EXPIRED'
    );

    const lateCancelExpired = await worker.fetch!(
      new Request(`https://api.elm.local/invites/${inv2.invite.inviteId}/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${regA.token}` },
      }),
      env,
      dummyCtx
    );
    assert.equal(lateCancelExpired.status, 409);

    // 4. Stale presence > 30s causes offline status in lookup & TARGET_OFFLINE on invite
    t.mock.timers.tick(35_000); // 35s since B's last refresh at stateBAfterExpiry (t = 65s)
    await goOnline(regA.token); // Refresh only A; B is now stale (> 30s)
    const lookupStaleRes = await worker.fetch!(
      new Request('https://api.elm.local/presence/lookup', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regA.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ friendCodes: [regB.account.friendCode] }),
      }),
      env,
      dummyCtx
    );
    const lookupStale = (await lookupStaleRes.json()) as {
      statuses: Record<string, boolean>;
    };
    assert.equal(lookupStale.statuses[regB.account.friendCode], false);

    const offlineInviteRes = await worker.fetch!(
      new Request('https://api.elm.local/invites', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regA.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ friendCode: regB.account.friendCode }),
      }),
      env,
      dummyCtx
    );
    assert.equal(offlineInviteRes.status, 409);
    assert.equal(
      ((await offlineInviteRes.json()) as { error: string }).error,
      'TARGET_OFFLINE'
    );

    // 5. Disconnect on close cancels pending invite from sender A
    await goOnline(regB.token);
    const inv3Res = await worker.fetch!(
      new Request('https://api.elm.local/invites', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regA.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ friendCode: regB.account.friendCode }),
      }),
      env,
      dummyCtx
    );
    assert.equal(inv3Res.status, 201);
    const disconnectA = await worker.fetch!(
      new Request('https://api.elm.local/presence/disconnect', {
        method: 'POST',
        headers: { Authorization: `Bearer ${regA.token}` },
      }),
      env,
      dummyCtx
    );
    assert.equal(disconnectA.status, 200);
    const stateBAfterQuit = await getState(regB.token);
    assert.equal(stateBAfterQuit.snapshot.incomingInvites.length, 0);

    // 6. Reverse Invite intent ('invite'): Sender A becomes Host, Acceptor B becomes Guest
    await goOnline(regA.token);
    await goOnline(regB.token);
    const reverseInvRes = await worker.fetch!(
      new Request('https://api.elm.local/invites', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regA.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          friendCode: regB.account.friendCode,
          intent: 'invite',
          hostMediaSelection: {
            screenVideo: true,
            microphoneAudio: false,
            deviceAudio: false,
          },
        }),
      }),
      env,
      dummyCtx
    );
    assert.equal(reverseInvRes.status, 201);
    const reverseInv = (await reverseInvRes.json()) as {
      invite: { inviteId: string; intent: string };
    };
    assert.equal(reverseInv.invite.intent, 'invite');

    const stateBReverse = await getState(regB.token);
    assert.equal(stateBReverse.snapshot.incomingInvites[0]?.intent, 'invite');

    const acceptReverseRes = await worker.fetch!(
      new Request(
        `https://api.elm.local/invites/${reverseInv.invite.inviteId}/respond`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${regB.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'accept' }),
        }
      ),
      env,
      dummyCtx
    );
    assert.equal(acceptReverseRes.status, 200);
    const acceptedReverse = (await acceptReverseRes.json()) as {
      session: {
        sessionId: string;
        hostAccountId: string;
        guestAccountId: string;
      };
    };
    assert.equal(acceptedReverse.session.hostAccountId, regA.account.accountId);
    assert.equal(acceptedReverse.session.guestAccountId, regB.account.accountId);

    // Accepted session must NOT time out after 125s while both peers remain online
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(25_000);
      await goOnline(regA.token);
      await goOnline(regB.token);
    }
    const sessionStillAlive = await getState(regA.token);
    assert.equal(
      sessionStillAlive.snapshot.activeSession?.sessionId,
      acceptedReverse.session.sessionId
    );

    // 7. Force-quit / network loss by sender clears recipient's pending invite after 30s
    await worker.fetch!(
      new Request('https://api.elm.local/sessions/disconnect', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regA.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sessionId: acceptedReverse.session.sessionId }),
      }),
      env,
      dummyCtx
    );
    await goOnline(regA.token);
    await goOnline(regB.token);
    const invFq = (
      await (
        await worker.fetch!(
          new Request('https://api.elm.local/invites', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${regA.token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ friendCode: regB.account.friendCode }),
          }),
          env,
          dummyCtx
        )
      ).json()
    ) as { invite: { inviteId: string } };
    // Simulate A force-quitting (stops polling) while B continues polling past 30s
    t.mock.timers.tick(20_000);
    await goOnline(regB.token);
    t.mock.timers.tick(15_000); // A is 35s stale (> 30s), B is 15s fresh
    const bAfterAFq = await getState(regB.token);
    assert.equal(bAfterAFq.snapshot.incomingInvites.length, 0);
    const lateAccAfterFq = await worker.fetch!(
      new Request(
        `https://api.elm.local/invites/${invFq.invite.inviteId}/respond`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${regB.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'accept' }),
        }
      ),
      env,
      dummyCtx
    );
    assert.equal(lateAccAfterFq.status, 409);
  }
});

test('9. Automatic presence heartbeat, controllable 30s expiry, auth protection, batch lookup validation & rate limiting, and non-resumable reconnect', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const env = createTestEnv();
  const worker = createApiWorker();

  const registerDevice = async (deviceId: string, deviceSecret: string) => {
    const res = await worker.fetch!(
      new Request('https://api.elm.local/devices/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId, deviceSecret }),
      }),
      env,
      dummyCtx
    );
    assert.equal(res.status, 200);
    return (await res.json()) as { token: string; account: AccountProfile };
  };

  const devA = await registerDevice('dev-presence-00000001', 'a'.repeat(40));
  const devB = await registerDevice('dev-presence-00000002', 'b'.repeat(40));

  // 1. Invalid/missing credentials cannot update presence or query lookup
  for (const pathname of ['/presence/connect', '/presence/heartbeat', '/presence/disconnect', '/presence/lookup']) {
    const unauth = await worker.fetch!(
      new Request(`https://api.elm.local${pathname}`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer invalid.forged.token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ friendCodes: [devA.account.friendCode] }),
      }),
      env,
      dummyCtx
    );
    assert.equal(unauth.status, 401, `${pathname} must reject invalid credentials`);
  }

  // 2. Connect A & B -> two independent devices query each other's status
  const connA = await worker.fetch!(
    new Request('https://api.elm.local/presence/connect', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devA.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    }),
    env,
    dummyCtx
  );
  assert.equal(connA.status, 200);
  const connABody = (await connA.json()) as { snapshot: PresenceStateSnapshot; serverTime: string };
  assert.equal(connABody.snapshot.online, true);
  assert.ok(connABody.serverTime);

  const connB = await worker.fetch!(
    new Request('https://api.elm.local/presence/connect', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devB.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    }),
    env,
    dummyCtx
  );
  assert.equal(connB.status, 200);

  const lookupAtA = await worker.fetch!(
    new Request('https://api.elm.local/presence/lookup', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ friendCodes: [devB.account.friendCode, 'INVALID-CODE'] }),
    }),
    env,
    dummyCtx
  );
  assert.equal(lookupAtA.status, 200);
  const lookupAtABody = (await lookupAtA.json()) as { statuses: Record<string, boolean> };
  assert.equal(lookupAtABody.statuses[devB.account.friendCode], true);
  assert.equal('INVALID-CODE' in lookupAtABody.statuses, false);

  // 3. Heartbeat keeps A fresh at 20s while B stalls past 30s (force-quit expiry)
  t.mock.timers.tick(20_000);
  const hbA = await worker.fetch!(
    new Request('https://api.elm.local/presence/heartbeat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devA.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    }),
    env,
    dummyCtx
  );
  assert.equal(hbA.status, 200);
  assert.equal(((await hbA.json()) as { snapshot: PresenceStateSnapshot }).snapshot.online, true);

  t.mock.timers.tick(15_000); // A is 15s fresh; B is 35s stale (> 30s)
  const lookupAfterExpiry = await worker.fetch!(
    new Request('https://api.elm.local/presence/lookup', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ friendCodes: [devB.account.friendCode] }),
    }),
    env,
    dummyCtx
  );
  assert.equal(lookupAfterExpiry.status, 200);
  assert.equal(
    ((await lookupAfterExpiry.json()) as { statuses: Record<string, boolean> }).statuses[devB.account.friendCode],
    false
  );

  // Inviting stale B must return TARGET_OFFLINE
  const inviteStaleB = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ friendCode: devB.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(inviteStaleB.status, 409);
  assert.equal(((await inviteStaleB.json()) as { error: string }).error, 'TARGET_OFFLINE');

  // 4. B recovers via heartbeat -> Online again -> accepts session -> disconnect ends session -> heartbeat never restores ended session
  const hbB = await worker.fetch!(
    new Request('https://api.elm.local/presence/heartbeat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devB.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    }),
    env,
    dummyCtx
  );
  assert.equal(hbB.status, 200);
  assert.equal(((await hbB.json()) as { snapshot: PresenceStateSnapshot }).snapshot.online, true);

  const invRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ friendCode: devB.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(invRes.status, 201);
  const createdInv = ((await invRes.json()) as { invite: InviteSummary }).invite;

  const accRes = await worker.fetch!(
    new Request(`https://api.elm.local/invites/${createdInv.inviteId}/respond`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${devB.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'accept' }),
    }),
    env,
    dummyCtx
  );
  assert.equal(accRes.status, 200);

  // Normal close disconnect from B terminates active session and marks B offline
  const discB = await worker.fetch!(
    new Request('https://api.elm.local/presence/disconnect', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devB.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'app_closed' }),
    }),
    env,
    dummyCtx
  );
  assert.equal(discB.status, 200);

  // Reconnecting presence after restart/recovery must NOT restore the ended session
  const reconnectB = await worker.fetch!(
    new Request('https://api.elm.local/presence/connect', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devB.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    }),
    env,
    dummyCtx
  );
  assert.equal(reconnectB.status, 200);
  const reconnectBBody = (await reconnectB.json()) as { snapshot: PresenceStateSnapshot };
  assert.equal(reconnectBBody.snapshot.online, true);
  assert.equal(reconnectBBody.snapshot.activeSession, null);

  // 5. Batch lookup validation (> 50 codes rejected with 400) and rate limiting (429 after 30 reqs/60s)
  const oversizedCodes = Array.from({ length: 51 }, (_, idx) => `ELM-AAAA-${String(idx + 1000).replace(/0/g, '2').replace(/1/g, '3').slice(0, 4)}`);
  const oversizedRes = await worker.fetch!(
    new Request('https://api.elm.local/presence/lookup', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devB.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ friendCodes: oversizedCodes }),
    }),
    env,
    dummyCtx
  );
  assert.equal(oversizedRes.status, 400);

  for (let i = 0; i < 30; i++) {
    const okRes = await worker.fetch!(
      new Request('https://api.elm.local/presence/lookup', {
        method: 'POST',
        headers: { Authorization: `Bearer ${devB.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ friendCodes: [devA.account.friendCode] }),
      }),
      env,
      dummyCtx
    );
    assert.equal(okRes.status, 200);
  }
  const rateLimited = await worker.fetch!(
    new Request('https://api.elm.local/presence/lookup', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devB.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ friendCodes: [devA.account.friendCode] }),
    }),
    env,
    dummyCtx
  );
  assert.equal(rateLimited.status, 429);
  assert.equal(((await rateLimited.json()) as { error: string }).error, 'RATE_LIMITED');
  assert.ok(Number(rateLimited.headers.get('Retry-After')) >= 1);

  // After 60s window expires, rate limit resets
  t.mock.timers.tick(61_000);
  const afterWindow = await worker.fetch!(
    new Request('https://api.elm.local/presence/lookup', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devB.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ friendCodes: [devA.account.friendCode] }),
    }),
    env,
    dummyCtx
  );
  assert.equal(afterWindow.status, 200);
});

test('10. Multi-viewer sessions (max 4 viewers), targeted signaling, 1:1 vs multi-viewer leave/rejoin, and Host full teardown', async () => {
  const env = createTestEnv();
  const testAuth = new TestDoubleAuthProvider({
    'code-host': { provider: 'github', providerSubject: 'host-multi-1', displayName: 'Host Alpha' },
    'code-v1': { provider: 'github', providerSubject: 'viewer-multi-1', displayName: 'Viewer 1' },
    'code-v2': { provider: 'github', providerSubject: 'viewer-multi-2', displayName: 'Viewer 2' },
    'code-v3': { provider: 'github', providerSubject: 'viewer-multi-3', displayName: 'Viewer 3' },
    'code-v4': { provider: 'github', providerSubject: 'viewer-multi-4', displayName: 'Viewer 4' },
    'code-v5': { provider: 'github', providerSubject: 'viewer-multi-5', displayName: 'Viewer 5' },
  });
  const worker = createApiWorker({ authAdapterFactory: () => testAuth });
  const authHeaders = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  });

  const host = await signInViaBrowserFlow(worker, env, 'code-host');
  const v1 = await signInViaBrowserFlow(worker, env, 'code-v1');
  const v2 = await signInViaBrowserFlow(worker, env, 'code-v2');
  const v3 = await signInViaBrowserFlow(worker, env, 'code-v3');
  const v4 = await signInViaBrowserFlow(worker, env, 'code-v4');
  const v5 = await signInViaBrowserFlow(worker, env, 'code-v5');

  const connectOnline = async (token: string) => {
    const res = await worker.fetch!(
      new Request('https://api.elm.local/presence/connect', {
        method: 'POST',
        headers: authHeaders(token),
      }),
      env,
      dummyCtx
    );
    assert.equal(res.status, 200);
  };
  for (const user of [host, v1, v2, v3, v4, v5]) {
    await connectOnline(user.token);
  }

  const sendInviteAndAccept = async (viewer: typeof v1) => {
    const invRes = await worker.fetch!(
      new Request('https://api.elm.local/invites', {
        method: 'POST',
        headers: authHeaders(viewer.token),
        body: JSON.stringify({ friendCode: host.account.friendCode }),
      }),
      env,
      dummyCtx
    );
    assert.equal(invRes.status, 201);
    const invBody = (await invRes.json()) as { invite: InviteSummary };
    const accRes = await worker.fetch!(
      new Request(`https://api.elm.local/invites/${invBody.invite.inviteId}/respond`, {
        method: 'POST',
        headers: authHeaders(host.token),
        body: JSON.stringify({
          action: 'accept',
          mediaSelection: { screenVideo: true, microphoneAudio: false, deviceAudio: false },
        }),
      }),
      env,
      dummyCtx
    );
    assert.equal(accRes.status, 200);
    return (await accRes.json()) as { session: ApprovedSessionSummary };
  };

  // 1. 1:1 rule: Host + V1 -> V1 disconnects -> entire session ends for BOTH
  const { session: oneToOne } = await sendInviteAndAccept(v1);
  assert.equal(oneToOne.viewers?.length, 1);
  const v1Disconnect = await worker.fetch!(
    new Request('https://api.elm.local/sessions/disconnect', {
      method: 'POST',
      headers: authHeaders(v1.token),
      body: JSON.stringify({ sessionId: oneToOne.sessionId }),
    }),
    env,
    dummyCtx
  );
  assert.equal(v1Disconnect.status, 200);
  const hostStateAfter1to1 = (await (
    await worker.fetch!(
      new Request('https://api.elm.local/presence/state', {
        method: 'GET',
        headers: authHeaders(host.token),
      }),
      env,
      dummyCtx
    )
  ).json()) as { snapshot: PresenceStateSnapshot };
  assert.equal(hostStateAfter1to1.snapshot.activeSession, null);

  // 2. Multi-viewer: Host accepts V1, V2, V3, V4 into the same sessionId with distinct colorSlots 1..4
  const { session: s1 } = await sendInviteAndAccept(v1);
  const { session: s2 } = await sendInviteAndAccept(v2);
  const { session: s3 } = await sendInviteAndAccept(v3);
  const { session: s4 } = await sendInviteAndAccept(v4);
  assert.equal(s2.sessionId, s1.sessionId);
  assert.equal(s3.sessionId, s1.sessionId);
  assert.equal(s4.sessionId, s1.sessionId);
  assert.deepEqual(
    s4.viewers?.map((v) => v.colorSlot),
    [1, 2, 3, 4]
  );

  // 3. 5th viewer is rejected with 409 SESSION_VIEWER_LIMIT_REACHED
  const v5InvRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(v5.token),
      body: JSON.stringify({ friendCode: host.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(v5InvRes.status, 409);
  assert.equal(
    ((await v5InvRes.json()) as { error: string }).error,
    'SESSION_VIEWER_LIMIT_REACHED'
  );

  // 4. Targeted signaling delivers strictly to the intended viewer
  const sigV3Res = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(host.token),
      body: JSON.stringify({
        sessionId: s4.sessionId,
        targetAccountId: v3.account.accountId,
        payload: { type: 'offer', sdp: 'v=0-offer-for-v3', activeTracks: [] },
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(sigV3Res.status, 200);
  const v2Poll = (await (
    await worker.fetch!(
      new Request(`https://api.elm.local/sessions/signals?sessionId=${s4.sessionId}&afterSeq=0`, {
        method: 'GET',
        headers: authHeaders(v2.token),
      }),
      env,
      dummyCtx
    )
  ).json()) as { signals: WebRtcSignalEnvelope[] };
  const v3Poll = (await (
    await worker.fetch!(
      new Request(`https://api.elm.local/sessions/signals?sessionId=${s4.sessionId}&afterSeq=0`, {
        method: 'GET',
        headers: authHeaders(v3.token),
      }),
      env,
      dummyCtx
    )
  ).json()) as { signals: WebRtcSignalEnvelope[] };
  assert.equal(v2Poll.signals.length, 0);
  assert.equal(v3Poll.signals.length, 1);
  assert.equal(v3Poll.signals[0].targetAccountId, v3.account.accountId);

  // 5. Viewer 2 leaves multi-viewer session -> only Viewer 2 leaves; Host + V1/V3/V4 remain; Viewer 2 can rejoin!
  const v2Leave = await worker.fetch!(
    new Request('https://api.elm.local/sessions/disconnect', {
      method: 'POST',
      headers: authHeaders(v2.token),
      body: JSON.stringify({ sessionId: s4.sessionId }),
    }),
    env,
    dummyCtx
  );
  assert.equal(v2Leave.status, 200);
  const hostStateAfterV2Leave = (await (
    await worker.fetch!(
      new Request('https://api.elm.local/presence/state', {
        method: 'GET',
        headers: authHeaders(host.token),
      }),
      env,
      dummyCtx
    )
  ).json()) as { snapshot: PresenceStateSnapshot };
  assert.equal(hostStateAfterV2Leave.snapshot.activeSession?.sessionId, s4.sessionId);
  assert.equal(hostStateAfterV2Leave.snapshot.activeSession?.viewers?.length, 3);

  // Viewer 2 rejoins the still-active session and gets the freed colorSlot 2
  const { session: sRejoin } = await sendInviteAndAccept(v2);
  assert.equal(sRejoin.sessionId, s4.sessionId);
  assert.equal(sRejoin.viewers?.length, 4);
  const rejoinedV2 = sRejoin.viewers?.find((v) => v.accountId === v2.account.accountId);
  assert.equal(rejoinedV2?.colorSlot, 2);

  // 6. Host ends session -> terminates for Host and all 4 viewers; stale signal returns 409 SESSION_ALREADY_ENDED
  const hostEnd = await worker.fetch!(
    new Request('https://api.elm.local/sessions/disconnect', {
      method: 'POST',
      headers: authHeaders(host.token),
      body: JSON.stringify({ sessionId: s4.sessionId }),
    }),
    env,
    dummyCtx
  );
  assert.equal(hostEnd.status, 200);
  for (const viewer of [v1, v2, v3, v4]) {
    const staleSig = await worker.fetch!(
      new Request('https://api.elm.local/sessions/signal', {
        method: 'POST',
        headers: authHeaders(viewer.token),
        body: JSON.stringify({
          sessionId: s4.sessionId,
          payload: { type: 'answer', sdp: 'stale' },
        }),
      }),
      env,
      dummyCtx
    );
    assert.equal(staleSig.status, 409);
    assert.equal(((await staleSig.json()) as { error: string }).error, 'SESSION_ALREADY_ENDED');
  }
});

test('Network Resilience: active-session 60s presence grace, heartbeat presence refresh, and ice-restart-request admission', async () => {
  const env = createTestEnv();
  const testAuth = new TestDoubleAuthProvider({
    'code-res-host': { provider: 'github', providerSubject: 'res-host-1', displayName: 'Resilience Host' },
    'code-res-guest': { provider: 'github', providerSubject: 'res-guest-1', displayName: 'Resilience Guest' },
  });
  const worker = createApiWorker({ authAdapterFactory: () => testAuth });
  const authHeaders = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  });

  const host = await signInViaBrowserFlow(worker, env, 'code-res-host');
  const guest = await signInViaBrowserFlow(worker, env, 'code-res-guest');

  for (const token of [host.token, guest.token]) {
    const connRes = await worker.fetch!(
      new Request('https://api.elm.local/presence/connect', {
        method: 'POST',
        headers: authHeaders(token),
      }),
      env,
      dummyCtx
    );
    assert.equal(connRes.status, 200);
  }

  // Establish active session
  const invRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(guest.token),
      body: JSON.stringify({ friendCode: host.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(invRes.status, 201);
  const { invite } = (await invRes.json()) as { invite: InviteSummary };

  const accRes = await worker.fetch!(
    new Request(`https://api.elm.local/invites/${invite.inviteId}/respond`, {
      method: 'POST',
      headers: authHeaders(host.token),
      body: JSON.stringify({
        action: 'accept',
        mediaSelection: { screenVideo: true, microphoneAudio: false, deviceAudio: false },
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(accRes.status, 200);
  const { session } = (await accRes.json()) as { session: ApprovedSessionSummary };

  // 1. Guest sends ice-restart-request -> admitted (200) and queued for Host
  const restartReqRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(guest.token),
      body: JSON.stringify({
        sessionId: session.sessionId,
        payload: {
          type: 'ice-restart-request',
          reason: 'liveness_recovery',
          requestedAt: new Date().toISOString(),
        },
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(restartReqRes.status, 200);

  const hostPollRes = await worker.fetch!(
    new Request(
      `https://api.elm.local/sessions/signals?sessionId=${session.sessionId}&afterSeq=0`,
      {
        method: 'GET',
        headers: authHeaders(host.token),
      }
    ),
    env,
    dummyCtx
  );
  assert.equal(hostPollRes.status, 200);
  const { signals } = (await hostPollRes.json()) as {
    signals: WebRtcSignalEnvelope[];
  };
  assert.equal(signals.length, 1);
  assert.equal(signals[0].payload.type, 'ice-restart-request');

  // 2. Heartbeat keeps active session alive and refreshes presence
  const hbRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/heartbeat', {
      method: 'POST',
      headers: authHeaders(host.token),
      body: JSON.stringify({ sessionId: session.sessionId }),
    }),
    env,
    dummyCtx
  );
  assert.equal(hbRes.status, 200);

  // 3. Explicit disconnect ends session immediately; subsequent ice-restart-request returns 409 SESSION_ALREADY_ENDED
  const endRes = await worker.fetch!(
    new Request('https://api.elm.local/sessions/disconnect', {
      method: 'POST',
      headers: authHeaders(host.token),
      body: JSON.stringify({ sessionId: session.sessionId }),
    }),
    env,
    dummyCtx
  );
  assert.equal(endRes.status, 200);

  const staleRestart = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(guest.token),
      body: JSON.stringify({
        sessionId: session.sessionId,
        payload: { type: 'ice-restart-request', reason: 'stale' },
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(staleRestart.status, 409);
  assert.equal(
    ((await staleRestart.json()) as { error: string }).error,
    'SESSION_ALREADY_ENDED'
  );
});

test('Phase 1 Hardening: hot-path D1 auth cache eliminates repeated reads while sensitive routes enforce immediate revocation', async () => {
  const env = createTestEnv();
  const testAuth = new TestDoubleAuthProvider({
    'code-cache-u1': { provider: 'github', providerSubject: 'cache-u1', displayName: 'Cache User 1' },
  });
  const worker = createApiWorker({ authAdapterFactory: () => testAuth });
  const authHeaders = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  });

  const user = await signInViaBrowserFlow(worker, env, 'code-cache-u1');

  // Prime hot-path cache with 1st /presence/heartbeat
  const hb1 = await worker.fetch!(
    new Request('https://api.elm.local/presence/heartbeat', {
      method: 'POST',
      headers: authHeaders(user.token),
      body: '{}',
    }),
    env,
    dummyCtx
  );
  assert.equal(hb1.status, 200);

  // Delete account from D1 -> sensitive routes (/auth/me, /invites) MUST reject immediately (401)
  await env.DB.prepare('DELETE FROM accounts WHERE account_id = ?1')
    .bind(user.account.accountId)
    .run();

  const meRes = await worker.fetch!(
    new Request('https://api.elm.local/auth/me', {
      method: 'GET',
      headers: authHeaders(user.token),
    }),
    env,
    dummyCtx
  );
  assert.equal(meRes.status, 401);

  const invRes = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(user.token),
      body: JSON.stringify({ friendCode: 'ELM-0000-0000' }),
    }),
    env,
    dummyCtx
  );
  assert.equal(invRes.status, 401);

  // Hot-path /presence/heartbeat is cached for 60s, then expires and rejects revoked account (401)
  const hbCached = await worker.fetch!(
    new Request('https://api.elm.local/presence/heartbeat', {
      method: 'POST',
      headers: authHeaders(user.token),
      body: '{}',
    }),
    env,
    dummyCtx
  );
  assert.equal(hbCached.status, 200);

  const realDateNow = Date.now;
  Date.now = () => realDateNow() + 61_000;
  try {
    const hbExpired = await worker.fetch!(
      new Request('https://api.elm.local/presence/heartbeat', {
        method: 'POST',
        headers: authHeaders(user.token),
        body: '{}',
      }),
      env,
      dummyCtx
    );
    assert.equal(hbExpired.status, 401);
  } finally {
    Date.now = realDateNow;
  }

  // Device invalidation: mismatched deviceSecret returns 401 DEVICE_SECRET_MISMATCH
  const devId = 'hardening-device-0000000000000001';
  const reg1 = await worker.fetch!(
    new Request('https://api.elm.local/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: devId,
        deviceSecret: 'secret-one-000000000000000000000000',
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(reg1.status, 200);
  const regWrongSecret = await worker.fetch!(
    new Request('https://api.elm.local/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: devId,
        deviceSecret: 'wrong-secret-0000000000000000000000',
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(regWrongSecret.status, 401);
});

test('Phase 2 Hardening: globally consistent rate limiting on /devices/register, /invites, and /sessions/signal', async () => {
  const env = createTestEnv();
  const testAuth = new TestDoubleAuthProvider({
    'code-rl-host': { provider: 'github', providerSubject: 'rl-host', displayName: 'RL Host' },
    'code-rl-v1': { provider: 'github', providerSubject: 'rl-v1', displayName: 'RL V1' },
    'code-rl-v2': { provider: 'github', providerSubject: 'rl-v2', displayName: 'RL V2' },
  });
  const worker = createApiWorker({ authAdapterFactory: () => testAuth });
  const authHeaders = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  });

  // 1. /devices/register rate limit (25/60s per CF-Connecting-IP), other IPs unaffected
  for (let i = 0; i < 25; i++) {
    const r = await worker.fetch!(
      new Request('https://api.elm.local/devices/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.50' },
        body: JSON.stringify({
          deviceId: `rl-device-${String(i).padStart(16, '0')}`,
          deviceSecret: 'rl-secret-00000000000000000000000000',
        }),
      }),
      env,
      dummyCtx
    );
    assert.equal(r.status, 200);
  }
  const blockedReg = await worker.fetch!(
    new Request('https://api.elm.local/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.50' },
      body: JSON.stringify({
        deviceId: 'rl-device-overflow-0000000000000',
        deviceSecret: 'rl-secret-00000000000000000000000000',
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(blockedReg.status, 429);
  assert.ok(Number(blockedReg.headers.get('Retry-After')) >= 1);

  const otherIpReg = await worker.fetch!(
    new Request('https://api.elm.local/devices/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.51' },
      body: JSON.stringify({
        deviceId: 'rl-device-other-ip-0000000000000',
        deviceSecret: 'rl-secret-00000000000000000000000000',
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(otherIpReg.status, 200);

  // 2. /invites rate limit (20/60s per accountId)
  const host = await signInViaBrowserFlow(worker, env, 'code-rl-host');
  const v1 = await signInViaBrowserFlow(worker, env, 'code-rl-v1');
  const v2 = await signInViaBrowserFlow(worker, env, 'code-rl-v2');
  for (const t of [host.token, v1.token, v2.token]) {
    await worker.fetch!(
      new Request('https://api.elm.local/presence/connect', {
        method: 'POST',
        headers: authHeaders(t),
      }),
      env,
      dummyCtx
    );
  }
  for (let i = 0; i < 20; i++) {
    await worker.fetch!(
      new Request('https://api.elm.local/invites', {
        method: 'POST',
        headers: authHeaders(v1.token),
        body: JSON.stringify({ friendCode: host.account.friendCode }),
      }),
      env,
      dummyCtx
    );
  }
  const blockedInv = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(v1.token),
      body: JSON.stringify({ friendCode: host.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(blockedInv.status, 429);

  // V2 is unaffected by V1's invite rate limit
  const v2Inv = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(v2.token),
      body: JSON.stringify({ friendCode: host.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  assert.equal(v2Inv.status, 201);
  const { invite } = (await v2Inv.json()) as { invite: InviteSummary };
  const accRes = await worker.fetch!(
    new Request(`https://api.elm.local/invites/${invite.inviteId}/respond`, {
      method: 'POST',
      headers: authHeaders(host.token),
      body: JSON.stringify({ action: 'accept' }),
    }),
    env,
    dummyCtx
  );
  const { session } = (await accRes.json()) as { session: ApprovedSessionSummary };

  // 3. /sessions/signal rate limit (180/60s per session+account), Host unaffected by V2 flood
  for (let i = 0; i < 180; i++) {
    const s = await worker.fetch!(
      new Request('https://api.elm.local/sessions/signal', {
        method: 'POST',
        headers: authHeaders(v2.token),
        body: JSON.stringify({
          sessionId: session.sessionId,
          payload: { type: 'ice-candidate', candidate: `c${i}` },
        }),
      }),
      env,
      dummyCtx
    );
    assert.equal(s.status, 200);
  }
  const blockedSig = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(v2.token),
      body: JSON.stringify({
        sessionId: session.sessionId,
        payload: { type: 'ice-candidate', candidate: 'overflow' },
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(blockedSig.status, 429);

  const hostSig = await worker.fetch!(
    new Request('https://api.elm.local/sessions/signal', {
      method: 'POST',
      headers: authHeaders(host.token),
      body: JSON.stringify({
        sessionId: session.sessionId,
        payload: { type: 'offer', sdp: 'v=0' },
      }),
    }),
    env,
    dummyCtx
  );
  assert.equal(hostSig.status, 200);
});

test('Phase 2 Hardening: DO Alarm prunes expired invites (>24h) and old terminated sessions (>7d) without touching active sessions', async () => {
  let nowMs = Date.parse('2026-12-01T00:00:00.000Z');
  const sqlite = new DatabaseSync(':memory:');
  const sqlStorage = {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
      if (bindings.length === 0) {
        const trimmed = query.trim();
        if (/^SELECT\b/i.test(trimmed)) {
          return { toArray: () => sqlite.prepare(trimmed).all() as T[] };
        }
        sqlite.exec(query);
        return { toArray: () => [] as T[] };
      }
      const stmt = sqlite.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) {
        return { toArray: () => stmt.all(...(bindings as never[])) as T[] };
      }
      stmt.run(...(bindings as never[]));
      return { toArray: () => [] as T[] };
    },
  };
  let coordinatorInstance: SignalingCoordinator | null = null;
  const doNamespace = {
    idFromName() { return {} as DurableObjectId; },
    get() {
      return {
        fetch(input: RequestInfo | URL, init?: RequestInit) {
          if (!coordinatorInstance) {
            coordinatorInstance = new SignalingCoordinator(
              { storage: { sql: sqlStorage } } as unknown as DurableObjectState,
              {},
              { now: () => nowMs }
            );
          }
          const req = input instanceof Request ? input : new Request(String(input), init);
          return coordinatorInstance.fetch(req);
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
  const env: Env = { ...createTestEnv(), SIGNALING_COORDINATOR: doNamespace };
  const testAuth = new TestDoubleAuthProvider({
    'code-al-h': { provider: 'github', providerSubject: 'al-h', displayName: 'Alarm Host' },
    'code-al-g': { provider: 'github', providerSubject: 'al-g', displayName: 'Alarm Guest' },
  });
  const worker = createApiWorker({ authAdapterFactory: () => testAuth });
  const authHeaders = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  });

  const host = await signInViaBrowserFlow(worker, env, 'code-al-h');
  const guest = await signInViaBrowserFlow(worker, env, 'code-al-g');
  for (const t of [host.token, guest.token]) {
    await worker.fetch!(
      new Request('https://api.elm.local/presence/connect', {
        method: 'POST',
        headers: authHeaders(t),
      }),
      env,
      dummyCtx
    );
  }

  // Create & end Session 1 at Day 0
  const inv1 = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(guest.token),
      body: JSON.stringify({ friendCode: host.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  const { invite: i1 } = (await inv1.json()) as { invite: InviteSummary };
  const acc1 = await worker.fetch!(
    new Request(`https://api.elm.local/invites/${i1.inviteId}/respond`, {
      method: 'POST',
      headers: authHeaders(host.token),
      body: JSON.stringify({ action: 'accept' }),
    }),
    env,
    dummyCtx
  );
  const { session: s1 } = (await acc1.json()) as { session: ApprovedSessionSummary };
  await worker.fetch!(
    new Request('https://api.elm.local/sessions/disconnect', {
      method: 'POST',
      headers: authHeaders(host.token),
      body: JSON.stringify({ sessionId: s1.sessionId }),
    }),
    env,
    dummyCtx
  );

  // Advance 8 days, refresh presence, create Active Session 2
  nowMs += 8 * 24 * 60 * 60 * 1000;
  for (const t of [host.token, guest.token]) {
    await worker.fetch!(
      new Request('https://api.elm.local/presence/connect', {
        method: 'POST',
        headers: authHeaders(t),
      }),
      env,
      dummyCtx
    );
  }
  const inv2 = await worker.fetch!(
    new Request('https://api.elm.local/invites', {
      method: 'POST',
      headers: authHeaders(guest.token),
      body: JSON.stringify({ friendCode: host.account.friendCode }),
    }),
    env,
    dummyCtx
  );
  const { invite: i2 } = (await inv2.json()) as { invite: InviteSummary };
  const acc2 = await worker.fetch!(
    new Request(`https://api.elm.local/invites/${i2.inviteId}/respond`, {
      method: 'POST',
      headers: authHeaders(host.token),
      body: JSON.stringify({ action: 'accept' }),
    }),
    env,
    dummyCtx
  );
  const { session: s2 } = (await acc2.json()) as { session: ApprovedSessionSummary };

  // Invoke DO Alarm directly via coordinator instance
  await coordinatorInstance!.alarm();

  // Old invite i1 (>24h) & terminated session s1 (>7d) were pruned; active session s2 is untouched!
  const remainingInvites = sqlite.prepare('SELECT invite_id FROM invites').all() as Array<{ invite_id: string }>;
  const remainingTerm = sqlite.prepare('SELECT session_id FROM terminated_sessions').all() as Array<{ session_id: string }>;
  const remainingActive = sqlite.prepare('SELECT session_id FROM active_sessions').all() as Array<{ session_id: string }>;
  assert.deepEqual(remainingInvites.map((r) => r.invite_id), [i2.inviteId]);
  assert.equal(remainingTerm.length, 0);
  assert.deepEqual(remainingActive.map((r) => r.session_id), [s2.sessionId]);
});

test('11. Live DO schema upgrade backfills legacy 1:1 active_sessions into active_session_viewers preserving Viewer 1 slot', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const nowIso = new Date().toISOString();

  // Simulate pre-multi-viewer Durable Object SQLite schema (no active_session_viewers table, no new columns)
  sqlite.exec(`
    CREATE TABLE presence_sessions (
      account_id TEXT PRIMARY KEY,
      friend_code TEXT NOT NULL,
      display_name TEXT NOT NULL,
      connected_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE invites (
      invite_id TEXT PRIMARY KEY,
      requester_account_id TEXT NOT NULL,
      requester_friend_code TEXT NOT NULL,
      requester_display_name TEXT NOT NULL,
      target_account_id TEXT NOT NULL,
      target_friend_code TEXT NOT NULL,
      target_display_name TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE TABLE active_sessions (
      session_id TEXT PRIMARY KEY,
      invite_id TEXT NOT NULL UNIQUE,
      host_account_id TEXT NOT NULL UNIQUE,
      host_friend_code TEXT NOT NULL,
      host_display_name TEXT NOT NULL,
      guest_account_id TEXT NOT NULL UNIQUE,
      guest_friend_code TEXT NOT NULL,
      guest_display_name TEXT NOT NULL,
      host_media_selection_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_host_heartbeat_at TEXT NOT NULL,
      last_guest_heartbeat_at TEXT NOT NULL
    );
    CREATE TABLE terminated_sessions (
      session_id TEXT PRIMARY KEY,
      invite_id TEXT NOT NULL,
      host_account_id TEXT NOT NULL,
      guest_account_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      sub_reason TEXT NOT NULL,
      initiated_by_account_id TEXT,
      terminated_at TEXT NOT NULL,
      duplicate_call_count INTEGER NOT NULL DEFAULT 0,
      detection_time_ms INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE session_signals (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      signal_id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      sender_account_id TEXT NOT NULL,
      target_account_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  const hostProfile: AccountProfile = {
    accountId: 'acc-legacy-host',
    provider: 'github',
    displayName: 'Legacy Host',
    friendCode: 'ELM-LGHS-0001',
    createdAt: nowIso,
  };
  const v1Profile: AccountProfile = {
    accountId: 'acc-legacy-v1',
    provider: 'github',
    displayName: 'Legacy Viewer 1',
    friendCode: 'ELM-LGV1-0002',
    createdAt: nowIso,
  };
  const v2Profile: AccountProfile = {
    accountId: 'acc-legacy-v2',
    provider: 'github',
    displayName: 'Legacy Viewer 2',
    friendCode: 'ELM-LGV2-0003',
    createdAt: nowIso,
  };

  for (const p of [hostProfile, v1Profile, v2Profile]) {
    sqlite
      .prepare(
        `INSERT INTO presence_sessions (account_id, friend_code, display_name, connected_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(p.accountId, p.friendCode, p.displayName, nowIso, nowIso);
  }

  sqlite
    .prepare(
      `INSERT INTO active_sessions (
        session_id, invite_id, host_account_id, host_friend_code, host_display_name,
        guest_account_id, guest_friend_code, guest_display_name,
        host_media_selection_json, created_at, last_host_heartbeat_at, last_guest_heartbeat_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      'sess-legacy-1to1',
      'inv-legacy-1',
      hostProfile.accountId,
      hostProfile.friendCode,
      hostProfile.displayName,
      v1Profile.accountId,
      v1Profile.friendCode,
      v1Profile.displayName,
      JSON.stringify({ screenVideo: true, microphoneAudio: false, deviceAudio: false }),
      nowIso,
      nowIso,
      nowIso
    );

  const sqlStorage = {
    exec<T extends Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ) {
      if (bindings.length === 0) {
        const trimmed = query.trim();
        if (/^SELECT\b/i.test(trimmed)) {
          return { toArray: () => sqlite.prepare(trimmed).all() as T[] };
        }
        sqlite.exec(query);
        return { toArray: () => [] as T[] };
      }
      const stmt = sqlite.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) {
        return { toArray: () => stmt.all(...(bindings as never[])) as T[] };
      }
      stmt.run(...(bindings as never[]));
      return { toArray: () => [] as T[] };
    },
  };

  const coordinator = new SignalingCoordinator(
    { storage: { sql: sqlStorage } } as unknown as DurableObjectState,
    {}
  );

  // Trigger schema upgrade via Viewer 2 connecting to the already-active legacy Host
  const v2InviteRes = await coordinator.fetch(
    new Request('https://coordinator.internal/internal/invites/create', {
      method: 'POST',
      body: JSON.stringify({
        requester: v2Profile,
        target: hostProfile,
        intent: 'connect',
      }),
    })
  );
  assert.equal(v2InviteRes.status, 201);
  const { invite: v2Invite } = (await v2InviteRes.json()) as { invite: InviteSummary };

  const acceptRes = await coordinator.fetch(
    new Request('https://coordinator.internal/internal/invites/respond', {
      method: 'POST',
      body: JSON.stringify({
        responder: hostProfile,
        inviteId: v2Invite.inviteId,
        action: 'accept',
      }),
    })
  );
  assert.equal(acceptRes.status, 200);
  const { session } = (await acceptRes.json()) as { session: ApprovedSessionSummary };
  assert.equal(session.sessionId, 'sess-legacy-1to1');
  assert.equal(session.viewers?.length, 2);
  const slot1 = session.viewers?.find((v) => v.accountId === v1Profile.accountId);
  const slot2 = session.viewers?.find((v) => v.accountId === v2Profile.accountId);
  assert.equal(slot1?.colorSlot, 1);
  assert.equal(slot2?.colorSlot, 2);

  // Attempting to Connect to Viewer 1 (non-Host) must be rejected with CANNOT_JOIN_VIEWER_SESSION
  const v3Profile: AccountProfile = {
    accountId: 'acc-legacy-v3',
    provider: 'github',
    displayName: 'Legacy Viewer 3',
    friendCode: 'ELM-LGV3-0004',
    createdAt: nowIso,
  };
  const joinViewerRes = await coordinator.fetch(
    new Request('https://coordinator.internal/internal/invites/create', {
      method: 'POST',
      body: JSON.stringify({
        requester: v3Profile,
        target: v1Profile,
        intent: 'connect',
      }),
    })
  );
  assert.equal(joinViewerRes.status, 409);
  assert.equal(
    ((await joinViewerRes.json()) as { error: string }).error,
    'CANNOT_JOIN_VIEWER_SESSION'
  );
});

test('12. WebSocket targeted signaling forwards targetAccountId and enforces multi-viewer authorization gates', async () => {
  type WsListener = (ev: { data?: unknown }) => void;
  class FakeWs {
    public sent: string[] = [];
    public listeners = new Map<string, WsListener[]>();
    public peer?: FakeWs;
    accept(): void {}
    addEventListener(type: string, fn: WsListener): void {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send(data: string): void {
      this.sent.push(data);
    }
    emitFromClient(data: unknown): void {
      for (const fn of this.listeners.get('message') ?? []) {
        fn({ data: typeof data === 'string' ? data : JSON.stringify(data) });
      }
    }
  }

  const createdServerSockets: FakeWs[] = [];
  const origWebSocketPair = (globalThis as Record<string, unknown>).WebSocketPair;
  (globalThis as Record<string, unknown>).WebSocketPair = class {
    0: FakeWs;
    1: FakeWs;
    constructor() {
      const client = new FakeWs();
      const server = new FakeWs();
      client.peer = server;
      server.peer = client;
      this[0] = client;
      this[1] = server;
      createdServerSockets.push(server);
    }
  };

  try {
    const ns = createSqliteCoordinatorNamespace();
    const stub = ns.get(ns.idFromName('ws-multi-viewer'));
    const nowIso = new Date().toISOString();
    const mk = (id: string, code: string, name: string): AccountProfile => ({
      accountId: id,
      provider: 'github',
      displayName: name,
      friendCode: code,
      createdAt: nowIso,
    });
    const host = mk('ws-host', 'ELM-WSHS-0001', 'WS Host');
    const v1 = mk('ws-v1', 'ELM-WSV1-0002', 'WS Viewer 1');
    const v2 = mk('ws-v2', 'ELM-WSV2-0003', 'WS Viewer 2');
    const outsider = mk('ws-out', 'ELM-WSOT-0004', 'WS Outsider');

    const connectWs = async (account: AccountProfile): Promise<FakeWs> => {
      const idxBefore = createdServerSockets.length;
      const req = new Request('https://coordinator.internal/internal/ws', {
        method: 'GET',
        headers: {
          Upgrade: 'websocket',
          'X-Elm-Account-Json': JSON.stringify(account),
        },
      });
      // Our test stub calls coordinator.fetch; ignore Response(null, {status:101}) in Node by catching status range error
      try {
        await stub.fetch(req);
      } catch {
        // Node's built-in Response rejects status 101; serverSocket is already registered before return
      }
      assert.ok(createdServerSockets.length > idxBefore);
      return createdServerSockets[createdServerSockets.length - 1];
    };

    const hostWs = await connectWs(host);
    const v1Ws = await connectWs(v1);
    const v2Ws = await connectWs(v2);
    const outsiderWs = await connectWs(outsider);

    const joinViewer = async (viewer: AccountProfile): Promise<ApprovedSessionSummary> => {
      const invRes = await stub.fetch(
        new Request('https://coordinator.internal/internal/invites/create', {
          method: 'POST',
          body: JSON.stringify({ requester: viewer, target: host, intent: 'connect' }),
        })
      );
      assert.equal(invRes.status, 201);
      const { invite } = (await invRes.json()) as { invite: InviteSummary };
      const accRes = await stub.fetch(
        new Request('https://coordinator.internal/internal/invites/respond', {
          method: 'POST',
          body: JSON.stringify({ responder: host, inviteId: invite.inviteId, action: 'accept' }),
        })
      );
      assert.equal(accRes.status, 200);
      return ((await accRes.json()) as { session: ApprovedSessionSummary }).session;
    };

    await joinViewer(v1);
    const multiSession = await joinViewer(v2);
    assert.equal(multiSession.viewers?.length, 2);

    // Clear prior presence/invite frames
    hostWs.sent.length = 0;
    v1Ws.sent.length = 0;
    v2Ws.sent.length = 0;
    outsiderWs.sent.length = 0;

    // 1. Targeted WS signal from Host -> Viewer 2 delivers ONLY to Viewer 2
    hostWs.emitFromClient({
      type: 'session:signal',
      sessionId: multiSession.sessionId,
      targetAccountId: v2.accountId,
      payload: { type: 'offer', sdp: 'v=0-ws-for-v2', activeTracks: [] },
    });
    assert.equal(v1Ws.sent.length, 0);
    assert.equal(v2Ws.sent.length, 1);
    const v2Event = JSON.parse(v2Ws.sent[0]) as {
      type: string;
      envelope: WebRtcSignalEnvelope;
    };
    assert.equal(v2Event.type, 'session:signal');
    assert.equal(v2Event.envelope.targetAccountId, v2.accountId);

    // 2. Host omitting targetAccountId in multi-viewer WS signal receives INVALID_SIGNAL_PAYLOAD error
    hostWs.emitFromClient({
      type: 'session:signal',
      sessionId: multiSession.sessionId,
      payload: { type: 'offer', sdp: 'v=0-missing-target', activeTracks: [] },
    });
    assert.equal(hostWs.sent.length, 1);
    assert.equal(
      (JSON.parse(hostWs.sent[0]) as { code: string }).code,
      'INVALID_SIGNAL_PAYLOAD'
    );

    // 3. Host targeting an outsider receives UNAUTHORIZED_SESSION_PARTICIPANT
    hostWs.sent.length = 0;
    hostWs.emitFromClient({
      type: 'session:signal',
      sessionId: multiSession.sessionId,
      targetAccountId: outsider.accountId,
      payload: { type: 'offer', sdp: 'v=0-outsider', activeTracks: [] },
    });
    assert.equal(hostWs.sent.length, 1);
    assert.equal(
      (JSON.parse(hostWs.sent[0]) as { code: string }).code,
      'UNAUTHORIZED_SESSION_PARTICIPANT'
    );

    // 4. Outsider knowing Host's Friend Code cannot signal the approved session
    outsiderWs.emitFromClient({
      type: 'session:signal',
      friendCode: host.friendCode,
      payload: { type: 'offer', sdp: 'v=0-hijack', activeTracks: [] },
    });
    assert.equal(outsiderWs.sent.length, 1);
    assert.equal(
      (JSON.parse(outsiderWs.sent[0]) as { code: string }).code,
      'UNAUTHORIZED_SESSION_PARTICIPANT'
    );
  } finally {
    if (origWebSocketPair === undefined) {
      delete (globalThis as Record<string, unknown>).WebSocketPair;
    } else {
      (globalThis as Record<string, unknown>).WebSocketPair = origWebSocketPair;
    }
  }
});

test('15. Phase 3 WebSocket Hibernation: acceptWebSocket, hibernation wake-up recovery, session:heartbeat, session:sync, and close cleanup', async () => {
  // Build a DO state double implementing Cloudflare's WebSocket Hibernation API
  const backingDb = new DatabaseSync(':memory:');
  const acceptedSockets = new Map<unknown, Set<string>>();

  class HibernatingMockSocket {
    public readyState = 1;
    public sent: string[] = [];
    public closed = false;
    private attachment: unknown = null;
    send(data: string): void {
      this.sent.push(data);
    }
    close(): void {
      this.readyState = 3;
      this.closed = true;
    }
    serializeAttachment(att: unknown): void {
      this.attachment = JSON.parse(JSON.stringify(att));
    }
    deserializeAttachment(): unknown {
      return this.attachment;
    }
  }

  const hibernatingState = {
    storage: {
      sql: {
        exec<T extends Record<string, SqlStorageValue>>(
          query: string,
          ...bindings: SqlStorageValue[]
        ) {
          const trimmed = query.trim();
          const upper = trimmed.toUpperCase();
          if (
            upper.startsWith('SELECT') ||
            upper.startsWith('PRAGMA') ||
            upper.includes('RETURNING')
          ) {
            const stmt = backingDb.prepare(trimmed);
            const rows = stmt.all(
              ...(bindings as Array<string | number | bigint | Uint8Array | null>)
            ) as T[];
            return {
              toArray: () => rows,
            };
          }
          if (bindings.length === 0) {
            backingDb.exec(trimmed);
          } else {
            backingDb
              .prepare(trimmed)
              .run(
                ...(bindings as Array<string | number | bigint | Uint8Array | null>)
              );
          }
          return {
            toArray: () => [] as T[],
          };
        },
      },
    },
    acceptWebSocket(ws: unknown, tags: string[] = []): void {
      acceptedSockets.set(ws, new Set(tags));
    },
    getWebSockets(tag?: string): unknown[] {
      const result: unknown[] = [];
      for (const [ws, tags] of acceptedSockets.entries()) {
        if (!tag || tags.has(tag)) {
          result.push(ws);
        }
      }
      return result;
    },
  } as unknown as DurableObjectState;

  const origWebSocketPair = (globalThis as Record<string, unknown>).WebSocketPair;
  const createdPairs: Array<{
    client: HibernatingMockSocket;
    server: HibernatingMockSocket;
  }> = [];
  (globalThis as Record<string, unknown>).WebSocketPair = class {
    constructor() {
      const client = new HibernatingMockSocket();
      const server = new HibernatingMockSocket();
      createdPairs.push({ client, server });
      return { 0: client, 1: server };
    }
  };

  try {
    let nowMs = 1_700_000_000_000;
    let coordinator = new SignalingCoordinator(hibernatingState, {}, {
      now: () => nowMs,
    });

    const host: AccountProfile = {
      accountId: 'hib-host',
      provider: 'github',
      providerSubject: 'gh-hib-1',
      displayName: 'Hib Host',
      friendCode: 'ELM-HIBH-0001',
      createdAt: new Date(nowMs).toISOString(),
    };
    const guest: AccountProfile = {
      accountId: 'hib-guest',
      provider: 'github',
      providerSubject: 'gh-hib-2',
      displayName: 'Hib Guest',
      friendCode: 'ELM-HIBG-0002',
      createdAt: new Date(nowMs).toISOString(),
    };

    // 1. Upgrade both accounts via Hibernation acceptWebSocket
    const upgradeReq = (acct: AccountProfile) =>
      new Request('https://coordinator.internal/internal/ws', {
        method: 'GET',
        headers: {
          Upgrade: 'websocket',
          'X-Elm-Account-Json': JSON.stringify(acct),
        },
      });
    try {
      await coordinator.fetch(upgradeReq(host));
    } catch {
      // Node's built-in Response rejects status 101; serverSocket is already registered before return
    }
    const hostServerWs = createdPairs[0].server;

    try {
      await coordinator.fetch(upgradeReq(guest));
    } catch {
      // Node's built-in Response rejects status 101; serverSocket is already registered before return
    }
    const guestServerWs = createdPairs[1].server;

    assert.equal(hibernatingState.getWebSockets(`acct:${host.accountId}`).length, 1);
    assert.equal(hibernatingState.getWebSockets(`acct:${guest.accountId}`).length, 1);

    // 2. Create & accept invite so an active session exists
    const invRes = await coordinator.fetch(
      new Request('https://coordinator.internal/internal/invites/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requester: guest, target: host, intent: 'connect' }),
      })
    );
    const invBody = (await invRes.json()) as { invite: { inviteId: string } };
    const accRes = await coordinator.fetch(
      new Request('https://coordinator.internal/internal/invites/respond', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          responder: host,
          inviteId: invBody.invite.inviteId,
          action: 'accept',
        }),
      })
    );
    const accBody = (await accRes.json()) as { session: ApprovedSessionSummary };
    const sessionId = accBody.session.sessionId;

    // 3. Simulate DO hibernation wake-up: construct a brand-new SignalingCoordinator
    // with the same hibernatingState (no in-memory maps preserved!)
    coordinator = new SignalingCoordinator(hibernatingState, {}, {
      now: () => nowMs + 5_000,
    });
    hostServerWs.sent.length = 0;
    guestServerWs.sent.length = 0;

    // 4. Send WS session:signal after wake-up -> delivered to guest via getWebSockets()
    await coordinator.webSocketMessage(
      hostServerWs as unknown as WebSocket,
      JSON.stringify({
        type: 'session:signal',
        sessionId,
        targetAccountId: guest.accountId,
        payload: { type: 'offer', sdp: 'v=0-after-hibernation', activeTracks: [] },
      })
    );
    const guestSignalEvt = guestServerWs.sent
      .map((s) => JSON.parse(s) as { type: string; envelope?: WebRtcSignalEnvelope })
      .find((e) => e.type === 'session:signal');
    assert.ok(guestSignalEvt?.envelope);
    assert.equal(guestSignalEvt.envelope.seq, 1);

    // 5. Missed-event recovery via session:sync (afterSeq: 0)
    guestServerWs.sent.length = 0;
    await coordinator.webSocketMessage(
      guestServerWs as unknown as WebSocket,
      JSON.stringify({ type: 'session:sync', sessionId, afterSeq: 0 })
    );
    const batchEvt = guestServerWs.sent
      .map((s) => JSON.parse(s) as { type: string; signals?: WebRtcSignalEnvelope[] })
      .find((e) => e.type === 'session:signals-batch');
    assert.equal(batchEvt?.signals?.length, 1);
    assert.equal(batchEvt?.signals?.[0]?.seq, 1);

    // 6. Lightweight presence:ping & session:heartbeat over WS
    hostServerWs.sent.length = 0;
    await coordinator.webSocketMessage(
      hostServerWs as unknown as WebSocket,
      JSON.stringify({ type: 'presence:ping', lightweight: true })
    );
    await coordinator.webSocketMessage(
      hostServerWs as unknown as WebSocket,
      JSON.stringify({ type: 'session:heartbeat', sessionId, timestampMs: nowMs + 5_000 })
    );
    const sentTypes = hostServerWs.sent.map((s) => (JSON.parse(s) as { type: string }).type);
    assert.ok(sentTypes.includes('presence:pong'));
    assert.ok(sentTypes.includes('session:heartbeat-ack'));

    // 7. webSocketClose while in active session preserves session (60s grace)
    acceptedSockets.delete(guestServerWs);
    await coordinator.webSocketClose(guestServerWs as unknown as WebSocket, 1006, 'drop', false);
    const stateAfterDropRes = await coordinator.fetch(
      new Request('https://coordinator.internal/internal/presence/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account: host }),
      })
    );
    const stateAfterDrop = (await stateAfterDropRes.json()) as {
      snapshot: PresenceStateSnapshot;
    };
    assert.equal(stateAfterDrop.snapshot.activeSession?.sessionId, sessionId);
  } finally {
    if (origWebSocketPair === undefined) {
      delete (globalThis as Record<string, unknown>).WebSocketPair;
    } else {
      (globalThis as Record<string, unknown>).WebSocketPair = origWebSocketPair;
    }
  }
});



