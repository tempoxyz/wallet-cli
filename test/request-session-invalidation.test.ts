import { createServer } from "node:http";

import { Challenge, Credential, Receipt } from "mppx";
import { Session as TempoSession } from "mppx/tempo";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Channel as TempoChannel } from "viem/tempo";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { getOnChainChannel, readGracePeriod, readOnChainChannel } from "../src/payment/channel.js";
import {
  markSessionInvalidated,
  readSessionRecordsByOrigin,
  upsertSessionRecord,
} from "../src/payment/session-store.js";
import { runRequest } from "../src/request/run.js";
import { isSessionInvalidationResponse } from "../src/request/session.js";
import { usdcToken } from "../src/shared/constants.js";
import { testPrivateKey, useTempHome } from "./helpers.js";

const { credentialOptions } = vi.hoisted(() => ({
  credentialOptions: [] as unknown[],
}));

vi.mock("mppx/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("mppx/client")>();
  return {
    ...actual,
    Mppx: {
      ...actual.Mppx,
      create: () => ({
        onChallengeReceived: () => undefined,
        createCredential: async (response: Response, options?: unknown) => {
          credentialOptions.push(options);
          const record = (options ?? {}) as Record<string, unknown>;
          return Credential.serialize({
            challenge: Challenge.fromResponseList(response)[0]!,
            payload: {
              action: record.action ?? "open",
              channelId: record.channelId ?? newChannelId,
            },
          });
        },
        transport: {
          setCredential: (init: RequestInit, credential: string) => {
            const headers = new Headers(init.headers);
            headers.set("authorization", credential);
            return { ...init, headers };
          },
        },
      }),
    },
  };
});

vi.mock("viem/actions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem/actions")>();
  return {
    ...actual,
    prepareTransactionRequest: async (_client: unknown, parameters: object) => ({
      ...parameters,
      gas: 1n,
    }),
    signTransaction: async () => "0x76",
  };
});

vi.mock("viem/tempo", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem/tempo")>();
  return {
    ...actual,
    Actions: {
      ...actual.Actions,
      token: { ...actual.Actions.token, getBalance: async () => ({ amount: 1_000_000_000n }) },
    },
  };
});

vi.mock("../src/payment/channel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/payment/channel.js")>()),
  getOnChainChannel: vi.fn(),
  readGracePeriod: vi.fn(),
  readOnChainChannel: vi.fn(),
}));

vi.mock("../src/payment/session-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/payment/session-store.js")>();
  return {
    ...actual,
    markSessionInvalidated: vi.fn(actual.markSessionInvalidated),
  };
});

const primaryChannelId = `0x${"1".repeat(64)}`;
const secondaryChannelId = `0x${"2".repeat(64)}`;
const newChannelId = `0x${"3".repeat(64)}`;
const payer = privateKeyToAccount(testPrivateKey).address.toLowerCase();
const payee = "0x0000000000000000000000000000000000000001";
const servers: ReturnType<typeof createServer>[] = [];

beforeEach(async () => {
  await useTempHome();
  vi.stubEnv("TEMPO_PRIVATE_KEY", testPrivateKey);
  vi.stubEnv("TEMPO_WALLET_NETWORK", "mainnet");
  vi.stubEnv("TEMPO_MAX_SPEND", "");
  vi.stubEnv("TEMPO_RPC_URL", undefined);
  credentialOptions.length = 0;
  vi.mocked(readGracePeriod).mockResolvedValue(900);
  vi.mocked(readOnChainChannel).mockResolvedValue({
    authorizedSigner: payer,
    closeRequestedAt: 0n,
    deposit: 10_000_000n,
    payee,
    payer,
    settled: 0n,
    token: usdcToken,
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

function descriptorFor(salt: string) {
  return JSON.stringify({
    authorizedSigner: payer,
    expiringNonceHash: `0x${"a".repeat(64)}`,
    operator: "0x0000000000000000000000000000000000000000",
    payee,
    payer,
    salt,
    token: usdcToken,
  });
}

async function seedChannels(origin: string, deposit = 10_000_000n) {
  const base = {
    accepted_cumulative: 1_000_000n,
    authorized_signer: payer,
    chain_id: 4217,
    challenge_echo: "{}",
    close_requested_at: 0,
    created_at: 1,
    cumulative_amount: 1_000_000n,
    deposit,
    escrow_contract: TempoChannel.address.toLowerCase(),
    grace_ready_at: 0,
    network: "tempo",
    origin,
    payee,
    payer,
    request_url: `${origin}/paid`,
    server_spent: 1_000_000n,
    session_protocol: "v2",
    state: "active",
    token: usdcToken,
  };
  await upsertSessionRecord({
    ...base,
    channel_id: secondaryChannelId,
    descriptor_json: descriptorFor(`0x${"2".repeat(64)}`),
    last_used_at: 10,
    salt: `0x${"2".repeat(64)}`,
  });
  await upsertSessionRecord({
    ...base,
    channel_id: primaryChannelId,
    descriptor_json: descriptorFor(`0x${"1".repeat(64)}`),
    last_used_at: 20,
    salt: `0x${"1".repeat(64)}`,
  });
}

async function startServer(
  paidResponse:
    | {
        status: number;
        headers?: Record<string, string>;
        body: string;
      }
    | ((
        authorization: string,
        attempt: number,
      ) => {
        status: number;
        headers?: Record<string, string>;
        body: string;
      }),
) {
  const paidHeaders: string[] = [];
  let totalRequests = 0;
  const offer = Challenge.serialize(
    Challenge.from({
      id: "session-invalidation",
      realm: "local",
      method: "tempo",
      intent: "session",
      request: {
        amount: "1000000",
        currency: usdcToken,
        recipient: payee,
        methodDetails: { chainId: 4217, sessionProtocol: "v2" },
      },
    }),
  );
  const server = createServer((req, res) => {
    totalRequests += 1;
    if (!req.headers.authorization) {
      res.writeHead(402, { "www-authenticate": offer });
      res.end("Payment Required");
      return;
    }
    paidHeaders.push(req.headers.authorization);
    const reply =
      typeof paidResponse === "function"
        ? paidResponse(req.headers.authorization, paidHeaders.length)
        : paidResponse;
    res.writeHead(reply.status, reply.headers);
    res.end(reply.body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No server address");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    paidHeaders,
    totalRequests: () => totalRequests,
  };
}

function run(url: string) {
  return runRequest([url], {
    stdout: { write: () => true } as unknown as NodeJS.WriteStream,
    stderr: { write: () => true } as unknown as NodeJS.WriteStream,
  });
}

it.each([
  {
    name: "HTTP 404 with Payment WWW-Authenticate header",
    status: 404,
    headers: { "www-authenticate": "Payment method=tempo" },
    body: "not found",
  },
  {
    name: "HTTP 410 with channel closed body",
    status: 410,
    headers: { "content-type": "text/plain" },
    body: "session channel closed",
  },
])(
  "preserves local records and does not re-pay on $name when the channel is still open on-chain",
  async ({ status, headers, body }) => {
    const server = await startServer({ status, headers, body });
    await seedChannels(server.origin);
    vi.mocked(getOnChainChannel).mockResolvedValue({
      closeRequestedAt: 0n,
      deposit: 10_000_000n,
      finalized: false,
      settled: 0n,
      token: usdcToken as `0x${string}`,
    });

    await expect(run(`${server.origin}/paid`)).rejects.toMatchObject({
      code: "E_PAYMENT_OUTCOME_UNKNOWN",
      exitCode: 4,
      retryable: false,
      message: expect.stringContaining("not confirmed closed on-chain"),
    });

    expect(getOnChainChannel).toHaveBeenCalledTimes(1);
    expect(getOnChainChannel).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: primaryChannelId }),
    );
    expect(credentialOptions).toEqual([
      expect.objectContaining({
        action: "voucher",
        channelId: primaryChannelId,
        cumulativeAmountRaw: "2000000",
      }),
    ]);
    expect(server.paidHeaders).toHaveLength(1);
    expect(server.totalRequests()).toBe(2);

    const records = await readSessionRecordsByOrigin(server.origin);
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          channel_id: primaryChannelId,
          cumulative_amount: 2_000_000n,
          descriptor_json: descriptorFor(`0x${"1".repeat(64)}`),
          invalidated_at: expect.any(Number),
          state: "active",
        }),
        expect.objectContaining({
          channel_id: secondaryChannelId,
          cumulative_amount: 1_000_000n,
          descriptor_json: descriptorFor(`0x${"2".repeat(64)}`),
          invalidated_at: 0,
          state: "active",
        }),
      ]),
    );
    expect(records).toHaveLength(2);
    expect(
      records.find((record) => record.channel_id === primaryChannelId)?.invalidated_at,
    ).toBeGreaterThan(0);
  },
);

it("skips a rejected open channel on a later explicit request and succeeds with a healthy sibling", async () => {
  const server = await startServer((_authorization, attempt) => {
    if (attempt === 1) {
      return {
        status: 410,
        headers: { "content-type": "text/plain" },
        body: "session channel expired",
      };
    }
    return {
      status: 200,
      headers: {
        "content-type": "application/json",
        "payment-receipt": TempoSession.Precompile.Receipt.serializeSessionReceipt(
          TempoSession.Precompile.Receipt.createSessionReceipt({
            challengeId: "session-invalidation",
            channelId: secondaryChannelId as Hex,
            acceptedCumulative: 2_000_000n,
            spent: 2_000_000n,
          }),
        ),
      },
      body: JSON.stringify({ ok: true }),
    };
  });
  await seedChannels(server.origin);
  vi.mocked(getOnChainChannel).mockResolvedValue({
    closeRequestedAt: 0n,
    deposit: 10_000_000n,
    finalized: false,
    settled: 0n,
    token: usdcToken as `0x${string}`,
  });

  await expect(run(`${server.origin}/paid`)).rejects.toMatchObject({
    code: "E_PAYMENT_OUTCOME_UNKNOWN",
    exitCode: 4,
    message: expect.stringContaining(`wallet sessions close ${primaryChannelId}`),
  });

  // First request did not auto-retry; only the rejected primary channel was signed once.
  expect(credentialOptions).toHaveLength(1);
  expect(server.paidHeaders).toHaveLength(1);

  // A subsequent explicit request skips the invalidated primary channel and uses the healthy sibling.
  await expect(run(`${server.origin}/paid`)).resolves.toBeUndefined();
  expect(credentialOptions).toEqual([
    expect.objectContaining({
      action: "voucher",
      channelId: primaryChannelId,
      cumulativeAmountRaw: "2000000",
    }),
    expect.objectContaining({
      action: "voucher",
      channelId: secondaryChannelId,
      cumulativeAmountRaw: "2000000",
    }),
  ]);

  const records = await readSessionRecordsByOrigin(server.origin);
  expect(records.find((record) => record.channel_id === primaryChannelId)).toMatchObject({
    cumulative_amount: 2_000_000n,
    descriptor_json: descriptorFor(`0x${"1".repeat(64)}`),
    state: "active",
  });
  expect(
    records.find((record) => record.channel_id === primaryChannelId)?.invalidated_at,
  ).toBeGreaterThan(0);
  expect(records.find((record) => record.channel_id === secondaryChannelId)).toMatchObject({
    accepted_cumulative: 2_000_000n,
    cumulative_amount: 2_000_000n,
    invalidated_at: 0,
    server_spent: 2_000_000n,
    state: "active",
  });
});

it("marks the channel closing without deleting it or re-paying when closeRequestedAt is set on-chain", async () => {
  const server = await startServer({
    status: 410,
    body: "session channel expired",
  });
  await seedChannels(server.origin);
  vi.mocked(getOnChainChannel).mockResolvedValue({
    closeRequestedAt: 5_000n,
    deposit: 10_000_000n,
    finalized: false,
    settled: 1_000_000n,
    token: usdcToken as `0x${string}`,
  });

  await expect(run(`${server.origin}/paid`)).rejects.toMatchObject({
    code: "E_PAYMENT_OUTCOME_UNKNOWN",
    exitCode: 4,
  });

  expect(credentialOptions).toHaveLength(1);
  expect(server.paidHeaders).toHaveLength(1);
  const primary = (await readSessionRecordsByOrigin(server.origin)).find(
    (record) => record.channel_id === primaryChannelId,
  );
  expect(primary).toMatchObject({
    channel_id: primaryChannelId,
    close_requested_at: 5_000,
    descriptor_json: descriptorFor(`0x${"1".repeat(64)}`),
    grace_ready_at: 5_900,
    state: "closing",
  });
});

it.each(["rpc error", "null"] as const)(
  "preserves the local record without re-paying when on-chain verification returns %s",
  async (mode) => {
    const server = await startServer({
      status: 404,
      body: "session channel not found",
    });
    await seedChannels(server.origin);
    if (mode === "rpc error")
      vi.mocked(getOnChainChannel).mockRejectedValue(new Error("RPC unavailable"));
    else vi.mocked(getOnChainChannel).mockResolvedValue(null);

    await expect(run(`${server.origin}/paid`)).rejects.toMatchObject({
      code: "E_PAYMENT_OUTCOME_UNKNOWN",
      exitCode: 4,
    });

    expect(credentialOptions).toHaveLength(1);
    expect(server.paidHeaders).toHaveLength(1);
    const records = await readSessionRecordsByOrigin(server.origin);
    expect(records.map((record) => record.channel_id).sort()).toEqual([
      primaryChannelId,
      secondaryChannelId,
    ]);
    expect(records.find((record) => record.channel_id === primaryChannelId)?.descriptor_json).toBe(
      descriptorFor(`0x${"1".repeat(64)}`),
    );
    expect(
      records.find((record) => record.channel_id === primaryChannelId)?.invalidated_at,
    ).toBeGreaterThan(0);
  },
);

it("removes only the finalized local record and still does not auto-repay when confirmed closed on-chain", async () => {
  const server = await startServer({
    status: 410,
    headers: { "www-authenticate": "Payment method=tempo" },
    body: "channel closed",
  });
  await seedChannels(server.origin);
  vi.mocked(getOnChainChannel).mockResolvedValue({
    closeRequestedAt: 0n,
    deposit: 0n,
    finalized: true,
    settled: 2_000_000n,
    token: usdcToken as `0x${string}`,
  });

  await expect(run(`${server.origin}/paid`)).rejects.toMatchObject({
    code: "E_PAYMENT_OUTCOME_UNKNOWN",
    exitCode: 4,
    retryable: false,
    message: expect.stringContaining("closed on-chain, so its local record was removed"),
  });

  expect(getOnChainChannel).toHaveBeenCalledTimes(1);
  expect(credentialOptions).toHaveLength(1);
  expect(server.paidHeaders).toHaveLength(1);
  expect(server.totalRequests()).toBe(2);

  const records = await readSessionRecordsByOrigin(server.origin);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    channel_id: secondaryChannelId,
    state: "active",
  });
});

it("keeps the record and surfaces E_HTTP for an ordinary upstream 404 without checking invalidation", async () => {
  const server = await startServer({
    status: 404,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ error: { message: "model not found" } }),
  });
  await seedChannels(server.origin);

  await expect(run(`${server.origin}/paid`)).rejects.toMatchObject({
    code: "E_HTTP",
  });

  expect(getOnChainChannel).not.toHaveBeenCalled();
  expect(credentialOptions).toHaveLength(1);
  expect(await readSessionRecordsByOrigin(server.origin)).toHaveLength(2);
});

it("honors Payment-Receipt on upstream 404/410 responses even when the body mentions channel not found", async () => {
  const receipt = TempoSession.Precompile.Receipt.serializeSessionReceipt(
    TempoSession.Precompile.Receipt.createSessionReceipt({
      challengeId: "session-invalidation",
      channelId: primaryChannelId as Hex,
      acceptedCumulative: 2_000_000n,
      spent: 2_000_000n,
    }),
  );
  await expect(
    isSessionInvalidationResponse(
      new Response(JSON.stringify({ error: "channel not found" }), {
        status: 404,
        headers: {
          "content-type": "application/json",
          "payment-receipt": receipt,
        },
      }),
      {
        challengeId: "session-invalidation",
        channelId: primaryChannelId,
        signedCumulative: 2_000_000n,
      },
    ),
  ).resolves.toBe(false);

  const server = await startServer({
    status: 404,
    headers: {
      "content-type": "application/json",
      "payment-receipt": receipt,
    },
    body: JSON.stringify({ error: "channel not found" }),
  });
  await seedChannels(server.origin);

  await expect(run(`${server.origin}/paid`)).rejects.toMatchObject({
    code: "E_HTTP",
  });

  expect(getOnChainChannel).not.toHaveBeenCalled();
  expect(credentialOptions).toHaveLength(1);
  const primary = (await readSessionRecordsByOrigin(server.origin)).find(
    (record) => record.channel_id === primaryChannelId,
  );
  expect(primary).toMatchObject({
    accepted_cumulative: 2_000_000n,
    cumulative_amount: 2_000_000n,
    invalidated_at: 0,
    server_spent: 2_000_000n,
    state: "active",
  });
});

it.each([
  {
    name: "a malformed Payment-Receipt header",
    receipt: "not-a-valid-receipt",
  },
  {
    name: "a non-session charge receipt",
    receipt: Receipt.serialize({
      method: "tempo",
      reference: `0x${"9".repeat(64)}`,
      status: "success",
      timestamp: "2026-01-01T00:00:00.000Z",
    }),
  },
  {
    name: "a session receipt for a different channel",
    receipt: TempoSession.Precompile.Receipt.serializeSessionReceipt(
      TempoSession.Precompile.Receipt.createSessionReceipt({
        challengeId: "session-invalidation",
        channelId: secondaryChannelId as Hex,
        acceptedCumulative: 2_000_000n,
        spent: 2_000_000n,
      }),
    ),
  },
  {
    name: "a session receipt for a different challenge",
    receipt: TempoSession.Precompile.Receipt.serializeSessionReceipt(
      TempoSession.Precompile.Receipt.createSessionReceipt({
        challengeId: "other-challenge",
        channelId: primaryChannelId as Hex,
        acceptedCumulative: 2_000_000n,
        spent: 2_000_000n,
      }),
    ),
  },
  {
    name: "a stale session receipt for an earlier cumulative amount",
    receipt: TempoSession.Precompile.Receipt.serializeSessionReceipt(
      TempoSession.Precompile.Receipt.createSessionReceipt({
        challengeId: "session-invalidation",
        channelId: primaryChannelId as Hex,
        acceptedCumulative: 1_000_000n,
        spent: 1_000_000n,
      }),
    ),
  },
  {
    name: "a session receipt whose spent exceeds acceptedCumulative",
    receipt: TempoSession.Precompile.Receipt.serializeSessionReceipt(
      TempoSession.Precompile.Receipt.createSessionReceipt({
        challengeId: "session-invalidation",
        channelId: primaryChannelId as Hex,
        acceptedCumulative: 2_000_000n,
        spent: 3_000_000n,
      }),
    ),
  },
])("still invalidates the open channel on 410 when $name is attached", async ({ receipt }) => {
  const server = await startServer({
    status: 410,
    headers: {
      "content-type": "text/plain",
      "payment-receipt": receipt,
    },
    body: "session channel expired",
  });
  await seedChannels(server.origin);
  vi.mocked(getOnChainChannel).mockResolvedValue({
    closeRequestedAt: 0n,
    deposit: 10_000_000n,
    finalized: false,
    settled: 0n,
    token: usdcToken as `0x${string}`,
  });

  await expect(run(`${server.origin}/paid`)).rejects.toMatchObject({
    code: "E_PAYMENT_OUTCOME_UNKNOWN",
    exitCode: 4,
    message: expect.stringContaining("marked non-reusable"),
  });

  expect(getOnChainChannel).toHaveBeenCalledTimes(1);
  const primary = (await readSessionRecordsByOrigin(server.origin)).find(
    (record) => record.channel_id === primaryChannelId,
  );
  expect(primary?.descriptor_json).toBe(descriptorFor(`0x${"1".repeat(64)}`));
  expect(primary?.invalidated_at).toBeGreaterThan(0);
});

it("reports when marking a rejected open channel non-reusable fails", async () => {
  const server = await startServer({
    status: 410,
    headers: { "content-type": "text/plain" },
    body: "session channel expired",
  });
  await seedChannels(server.origin);
  vi.mocked(getOnChainChannel).mockResolvedValue({
    closeRequestedAt: 0n,
    deposit: 10_000_000n,
    finalized: false,
    settled: 0n,
    token: usdcToken as `0x${string}`,
  });
  vi.mocked(markSessionInvalidated).mockRejectedValueOnce(new Error("database is locked"));

  await expect(run(`${server.origin}/paid`)).rejects.toMatchObject({
    code: "E_PAYMENT_OUTCOME_UNKNOWN",
    exitCode: 4,
    message: expect.stringContaining("could not be marked non-reusable"),
  });

  const primary = (await readSessionRecordsByOrigin(server.origin)).find(
    (record) => record.channel_id === primaryChannelId,
  );
  expect(primary).toMatchObject({
    channel_id: primaryChannelId,
    descriptor_json: descriptorFor(`0x${"1".repeat(64)}`),
    invalidated_at: 0,
    state: "active",
  });
});

it("marks an open channel non-reusable when a session top-up returns 410", async () => {
  const server = await startServer((_authorization, attempt) => {
    if (attempt === 1) {
      return {
        status: 402,
        headers: { "content-type": "application/problem+json" },
        body: JSON.stringify({ title: "Insufficient deposit", requiredTopUp: "1000000" }),
      };
    }
    return {
      status: 410,
      headers: { "content-type": "text/plain" },
      body: "session channel expired",
    };
  });
  await seedChannels(server.origin, 5_000_000n);
  vi.mocked(readOnChainChannel).mockResolvedValue({
    authorizedSigner: payer,
    closeRequestedAt: 0n,
    deposit: 5_000_000n,
    payee,
    payer,
    settled: 0n,
    token: usdcToken,
  });
  vi.mocked(getOnChainChannel).mockResolvedValue({
    closeRequestedAt: 0n,
    deposit: 5_000_000n,
    finalized: false,
    settled: 0n,
    token: usdcToken as `0x${string}`,
  });

  await expect(run(`${server.origin}/paid`)).rejects.toMatchObject({
    code: "E_PAYMENT_OUTCOME_UNKNOWN",
    exitCode: 4,
    message: expect.stringContaining(`wallet sessions close ${primaryChannelId}`),
  });

  expect(server.paidHeaders).toHaveLength(2);
  expect(getOnChainChannel).toHaveBeenCalledTimes(1);
  const primary = (await readSessionRecordsByOrigin(server.origin)).find(
    (record) => record.channel_id === primaryChannelId,
  );
  expect(primary?.descriptor_json).toBe(descriptorFor(`0x${"1".repeat(64)}`));
  expect(primary?.invalidated_at).toBeGreaterThan(0);
});

it("removes a finalized channel when a session top-up returns 404", async () => {
  const server = await startServer((_authorization, attempt) => {
    if (attempt === 1) {
      return {
        status: 402,
        headers: { "content-type": "application/problem+json" },
        body: JSON.stringify({ title: "Insufficient deposit", requiredTopUp: "1000000" }),
      };
    }
    return {
      status: 404,
      headers: { "content-type": "text/plain" },
      body: "channel not found",
    };
  });
  await seedChannels(server.origin, 5_000_000n);
  vi.mocked(readOnChainChannel).mockResolvedValue({
    authorizedSigner: payer,
    closeRequestedAt: 0n,
    deposit: 5_000_000n,
    payee,
    payer,
    settled: 0n,
    token: usdcToken,
  });
  vi.mocked(getOnChainChannel).mockResolvedValue({
    closeRequestedAt: 100n,
    deposit: 0n,
    finalized: true,
    settled: 0n,
    token: usdcToken as `0x${string}`,
  });

  await expect(run(`${server.origin}/paid`)).rejects.toMatchObject({
    code: "E_PAYMENT_OUTCOME_UNKNOWN",
    exitCode: 4,
    message: expect.stringContaining("closed on-chain"),
  });

  expect(server.paidHeaders).toHaveLength(2);
  const remaining = await readSessionRecordsByOrigin(server.origin);
  expect(remaining.map((record) => record.channel_id)).toEqual([secondaryChannelId]);
});

it("marks an open channel non-reusable when a retried voucher after top-up returns 410", async () => {
  const staleTopUpReceipt = TempoSession.Precompile.Receipt.serializeSessionReceipt(
    TempoSession.Precompile.Receipt.createSessionReceipt({
      challengeId: "session-invalidation",
      channelId: primaryChannelId as Hex,
      acceptedCumulative: 1_000_000n,
      spent: 1_000_000n,
    }),
  );
  const server = await startServer((authorization, attempt) => {
    const credential = Credential.deserialize(authorization);
    const payload = credential.payload as { channelId?: string };
    if (payload.channelId === secondaryChannelId) {
      return {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: "paid via secondary",
      };
    }
    if (attempt === 1) {
      return {
        status: 402,
        headers: { "content-type": "application/problem+json" },
        body: JSON.stringify({ title: "Insufficient deposit", requiredTopUp: "1000000" }),
      };
    }
    if (attempt === 2) {
      return {
        status: 200,
        headers: {
          "content-type": "application/json",
          "payment-receipt": staleTopUpReceipt,
        },
        body: "{}",
      };
    }
    return {
      status: 410,
      headers: {
        "content-type": "text/plain",
        "payment-receipt": staleTopUpReceipt,
      },
      body: "session channel expired",
    };
  });
  await seedChannels(server.origin, 5_000_000n);
  vi.mocked(readOnChainChannel).mockResolvedValue({
    authorizedSigner: payer,
    closeRequestedAt: 0n,
    deposit: 5_000_000n,
    payee,
    payer,
    settled: 0n,
    token: usdcToken,
  });
  vi.mocked(getOnChainChannel).mockResolvedValue({
    closeRequestedAt: 0n,
    deposit: 6_000_000n,
    finalized: false,
    settled: 0n,
    token: usdcToken as `0x${string}`,
  });

  await expect(run(`${server.origin}/paid`)).rejects.toMatchObject({
    code: "E_PAYMENT_OUTCOME_UNKNOWN",
    exitCode: 4,
    message: expect.stringContaining("marked non-reusable"),
  });

  expect(server.paidHeaders).toHaveLength(3);
  expect(getOnChainChannel).toHaveBeenCalledTimes(1);
  const primary = (await readSessionRecordsByOrigin(server.origin)).find(
    (record) => record.channel_id === primaryChannelId,
  );
  expect(primary?.deposit).toBe(6_000_000n);
  expect(primary?.descriptor_json).toBe(descriptorFor(`0x${"1".repeat(64)}`));
  expect(primary?.invalidated_at).toBeGreaterThan(0);

  await expect(run(`${server.origin}/paid`)).resolves.toBeUndefined();
  expect(credentialOptions.at(-1)).toMatchObject({
    action: "voucher",
    channelId: secondaryChannelId,
    cumulativeAmountRaw: "2000000",
  });
});

it("returns an upstream 404 after top-up when a valid matching session receipt is attached", async () => {
  const receiptHeader = TempoSession.Precompile.Receipt.serializeSessionReceipt(
    TempoSession.Precompile.Receipt.createSessionReceipt({
      challengeId: "session-invalidation",
      channelId: primaryChannelId as Hex,
      acceptedCumulative: 2_000_000n,
      spent: 2_000_000n,
    }),
  );
  const server = await startServer((_authorization, attempt) => {
    if (attempt === 1) {
      return {
        status: 402,
        headers: { "content-type": "application/problem+json" },
        body: JSON.stringify({ title: "Insufficient deposit", requiredTopUp: "1000000" }),
      };
    }
    if (attempt === 2) {
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: "{}",
      };
    }
    return {
      status: 404,
      headers: {
        "content-type": "text/plain",
        "payment-receipt": receiptHeader,
      },
      body: "channel resource not found",
    };
  });
  await seedChannels(server.origin, 5_000_000n);
  vi.mocked(readOnChainChannel).mockResolvedValue({
    authorizedSigner: payer,
    closeRequestedAt: 0n,
    deposit: 5_000_000n,
    payee,
    payer,
    settled: 0n,
    token: usdcToken,
  });

  const chunks: string[] = [];
  await expect(
    runRequest([`${server.origin}/paid`], {
      stdout: {
        write: (chunk: string | Uint8Array) => {
          chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
          return true;
        },
      } as unknown as NodeJS.WriteStream,
      stderr: { write: () => true } as unknown as NodeJS.WriteStream,
    }),
  ).rejects.toMatchObject({
    code: "E_HTTP",
    message: "HTTP 404",
  });
  expect(chunks.join("")).toBe("channel resource not found");
  expect(getOnChainChannel).not.toHaveBeenCalled();
  const primary = (await readSessionRecordsByOrigin(server.origin)).find(
    (record) => record.channel_id === primaryChannelId,
  );
  expect(primary?.invalidated_at).toBe(0);
  expect(primary?.accepted_cumulative).toBe(2_000_000n);
  expect(primary?.deposit).toBe(6_000_000n);
});
