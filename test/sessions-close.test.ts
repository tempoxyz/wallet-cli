import { createServer } from "node:http";

import { Challenge, Credential } from "mppx";
import { decodeFunctionData, toHex, type Hex } from "viem";
import { Abis as TempoAbis, Account as TempoAccount, Channel as TempoChannel } from "viem/tempo";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createCredential: vi.fn(),
  // The provider holds every wallet it is asked for unless a test says otherwise.
  getAccount: vi.fn(({ address }: { address: string }) => ({ address })),
  getBlockNumber: vi.fn(),
  getLogs: vi.fn(),
  readContract: vi.fn(),
  request: vi.fn(),
}));

vi.mock("viem", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem")>()),
  // The RPC is on the chain each client asks for, so session reads pass the TEMPO_RPC_URL check.
  createPublicClient: vi.fn(({ chain }: { chain: { id: number } }) => ({
    getChainId: async () => chain.id,
    getBlockNumber: () => mocks.getBlockNumber(),
    getLogs: (call: object) => mocks.getLogs({ ...call, chainId: chain.id }),
    readContract: (call: object) => mocks.readContract({ ...call, chainId: chain.id }),
  })),
}));

// A paid request signs its session credential through this stub and sees a funded wallet.
vi.mock("mppx/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("mppx/client")>();
  return {
    ...actual,
    Mppx: {
      ...actual.Mppx,
      create: () => ({
        createCredential: mocks.createCredential,
        transport: {
          setCredential: (init: RequestInit, credential: string) => ({
            ...init,
            headers: { authorization: credential },
          }),
        },
      }),
    },
  };
});

vi.mock("viem/tempo", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem/tempo")>();
  return {
    ...actual,
    Actions: {
      ...actual.Actions,
      token: { ...actual.Actions.token, getBalance: async () => ({ amount: 1_000_000n }) },
    },
  };
});

vi.mock("../src/provider.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/provider.js")>()),
  createProvider: vi.fn(async () => ({ getAccount: mocks.getAccount, request: mocks.request })),
}));

import { runRequest } from "../src/request/run.js";
import {
  closeSessions as closeWithWallet,
  dryRunCloseSessions as dryRunWithWallet,
} from "../src/commands/sessions/close.js";
import { listSessions } from "../src/commands/sessions/list.js";
import { readChannelRecords } from "../src/commands/sessions/records.js";
import {
  deleteSessionRecord,
  readSessionRecordsByOrigin,
  upsertSessionRecord,
} from "../src/payment/session-store.js";
import {
  escrowAbi,
  mainnetEscrow,
  moderatoEscrow,
  precompileChannelsFromBlock,
  usdcToken,
} from "../src/shared/constants.js";
import {
  testAccessKey,
  testWallet,
  testWallet2,
  readyWallet,
  runContext,
  testnetUsdc,
  useTempHome,
  walletState,
  writeWalletState,
} from "./helpers.js";

type CloseInput = Parameters<typeof closeWithWallet>[1] & { network?: string | undefined };

// `sessions close` loads the wallet the way the command does, without requiring a usable key.
// These closes are confirmed; "confirming a close" covers runs without --yes.
const closeSessions = async ({ network, ...options }: CloseInput) =>
  closeWithWallet(await readyWallet(network, false), { yes: true, ...options }, runContext());
const dryRunCloseSessions = async ({ network, ...options }: CloseInput) =>
  dryRunWithWallet(await readyWallet(network, false), options);

const channelId = `0x${"a".repeat(64)}`;
const otherChannelId = `0x${"b".repeat(64)}`;
const activeChannelId = `0x${"d".repeat(64)}`;
const origin = "https://service.example";
const otherOrigin = "https://other.example";
const activeOrigin = "https://active.example";
const zeroAddress = "0x0000000000000000000000000000000000000000";
const now = Date.parse("2026-10-13T12:00:00Z") / 1000;
const mainnet = 4217;
const testnet = 42431;

beforeEach(async () => {
  vi.useFakeTimers({ now: now * 1000, toFake: ["Date"] });
  vi.stubEnv("TEMPO_WALLET_NETWORK", undefined);
  // A zero block height leaves orphaned-channel discovery with nothing to scan.
  mocks.getBlockNumber.mockResolvedValue(0n);
  mocks.getLogs.mockResolvedValue([]);
  await useTempHome();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  mocks.createCredential.mockReset();
  mocks.getBlockNumber.mockReset();
  mocks.getLogs.mockReset();
  mocks.readContract.mockReset();
  mocks.request.mockReset();
});

describe("closing a session from another network", () => {
  const targets = [
    {
      name: "a channel id from the logged-in network",
      chain: testnet,
      network: undefined,
      wallet: mainnet,
      target: channelId,
      message: `No session for ${channelId} on tempo; it is on tempo-moderato. Rerun with 'tempo wallet sessions close ${channelId}{flags} --network testnet'.`,
      // A close sends its transactions on the session's chain, which needs a login there.
      closeMessage: `No session for ${channelId} on tempo; it is on tempo-moderato, where the wallet is not logged in. Run 'tempo wallet login --network testnet', then rerun with 'tempo wallet sessions close ${channelId}{flags} --network testnet'.`,
    },
    {
      name: "a channel id from --network",
      chain: mainnet,
      network: "testnet",
      wallet: mainnet,
      target: channelId,
      message: `No session for ${channelId} on tempo-moderato; it is on tempo. Rerun with 'tempo wallet sessions close ${channelId}{flags} --network mainnet'.`,
    },
    {
      name: "a URL",
      chain: testnet,
      network: "mainnet",
      wallet: testnet,
      target: `${origin}/v1/chat`,
      message: `No session for ${origin}/v1/chat on tempo; it is on tempo-moderato. Rerun with 'tempo wallet sessions close ${origin}/v1/chat{flags} --network testnet'.`,
    },
    {
      name: "a channel id with --finalize",
      chain: testnet,
      network: "mainnet",
      wallet: testnet,
      target: channelId,
      finalize: true,
      message: `No session for ${channelId} on tempo; it is on tempo-moderato. Rerun with 'tempo wallet sessions close ${channelId}{flags} --network testnet'.`,
    },
    {
      name: "a channel id with --cooperative",
      chain: testnet,
      network: "mainnet",
      wallet: testnet,
      target: channelId,
      cooperative: true,
      message: `No session for ${channelId} on tempo; it is on tempo-moderato. Rerun with 'tempo wallet sessions close ${channelId}{flags} --network testnet'.`,
    },
  ];

  it.each(
    targets.flatMap((row) => [
      { ...row, yes: true, confirmation: "with --yes" },
      { ...row, yes: undefined, confirmation: "without --yes" },
    ]),
  )(
    "refuses $name $confirmation before any on-chain call and keeps the record",
    async ({
      chain,
      network,
      wallet,
      target,
      finalize,
      cooperative,
      message,
      closeMessage,
      yes,
    }) => {
      await writeWalletState(stateFor(wallet));
      await saveSession(channelId, chain);

      // The rerun keeps the requested mode, so it performs the same operation on the right network,
      // and carries --yes only when the close was confirmed.
      for (const close of [closeSessions, dryRunCloseSessions]) {
        const flags = [
          ...(finalize ? [" --finalize"] : []),
          ...(cooperative ? [" --cooperative"] : []),
          ...(close === dryRunCloseSessions ? [" --dry-run"] : []),
          ...(yes ? [" --yes"] : []),
        ].join("");
        await expect(close({ cooperative, finalize, network, target, yes })).rejects.toMatchObject({
          code: "E_USAGE",
          exitCode: 2,
          message: (close === closeSessions && closeMessage ? closeMessage : message).replace(
            "{flags}",
            flags,
          ),
        });
      }

      expect(mocks.readContract).not.toHaveBeenCalled();
      expect(mocks.request).not.toHaveBeenCalled();
      expect(await sessionIds(chain)).toEqual([channelId]);
    },
  );

  it("closes only the selected network's sessions for an origin on both networks", async () => {
    await writeWalletState(stateFor(mainnet));
    await saveSession(channelId, mainnet);
    await saveSession(otherChannelId, testnet);
    mockEscrow({ [channelId]: escrowChannel({ finalized: true }) });

    const result = await closeSessions({ network: "mainnet", target: origin });

    expect(result.results).toEqual([{ channel_id: channelId, status: "closed", origin }]);
    expect(chainsRead()).toEqual([mainnet]);
    expect(await sessionIds(testnet)).toEqual([otherChannelId]);
  });
});

describe("closing a channel the escrow no longer holds", () => {
  it.each([
    {
      name: "a finalized escrow channel removes the record",
      escrow: mainnetEscrow,
      onChain: escrowChannel({ finalized: true }),
      summary: { closed: 1, pending: 0, failed: 0 },
      result: { channel_id: channelId, status: "closed", origin },
      kept: [],
    },
    {
      name: "a missing escrow channel keeps the record",
      escrow: mainnetEscrow,
      onChain: escrowChannel({ deposit: 0n, payer: zeroAddress }),
      summary: { closed: 0, pending: 0, failed: 1 },
      result: {
        channel_id: channelId,
        status: "not_found",
        origin,
        error:
          "channel not found on tempo; kept the local session record (if the channel was already closed, 'tempo wallet sessions sync --network mainnet' removes it)",
      },
      kept: [channelId],
    },
    {
      name: "a closed precompile channel removes the record",
      escrow: TempoChannel.address,
      onChain: precompileState(0n),
      closedLog: true,
      summary: { closed: 1, pending: 0, failed: 0 },
      result: { channel_id: channelId, status: "closed", origin },
      kept: [],
    },
    {
      name: "an active zero-deposit precompile channel without ChannelClosed keeps the record",
      escrow: TempoChannel.address,
      onChain: precompileState(0n),
      summary: { closed: 0, pending: 0, failed: 1 },
      result: expect.objectContaining({ channel_id: channelId, status: "not_found" }),
      kept: [channelId],
    },
    {
      name: "a cleared precompile channel whose cooperative close was requested removes the record",
      escrow: TempoChannel.address,
      session: { state: "closing", close_requested_at: now - 100, grace_ready_at: 0 },
      onChain: precompileState(0n),
      summary: { closed: 1, pending: 0, failed: 0 },
      result: { channel_id: channelId, status: "closed", origin },
      kept: [],
    },
    {
      name: "a cleared precompile channel past its grace period removes the record",
      escrow: TempoChannel.address,
      session: { state: "finalizable", close_requested_at: now - 1000, grace_ready_at: now - 100 },
      onChain: precompileState(0n),
      summary: { closed: 1, pending: 0, failed: 0 },
      result: { channel_id: channelId, status: "closed", origin },
      kept: [],
    },
  ])("$name", async ({ escrow, session, onChain, closedLog, summary, result, kept }) => {
    await writeWalletState(stateFor(mainnet));
    await saveSession(channelId, mainnet, { escrow_contract: escrow, ...session });
    mockEscrow({ [channelId]: onChain });
    if (closedLog) mocks.getLogs.mockResolvedValue([channelClosedLog()]);

    const output = await closeSessions({ target: channelId });

    expect(output).toEqual({ ...summary, results: [result] });
    expect(chainsRead()).toEqual([mainnet]);
    expect(mocks.request).not.toHaveBeenCalled();
    expect(await sessionIds(mainnet)).toEqual(kept);
  });

  it("removes a v2 record whose payee closed the channel after its close was requested", async () => {
    await writeWalletState(stateFor(mainnet));
    await saveSession(channelId, mainnet, {
      descriptor_json: JSON.stringify(sessionDescriptor()),
      escrow_contract: TempoChannel.address,
      session_protocol: "v2",
    });
    mockEscrow({ [channelId]: precompileState(10_000n) });
    mocks.request.mockResolvedValue({ transactionHash: `0x${"c".repeat(64)}`, status: "0x1" });

    const requested = await closeSessions({ target: channelId });
    // The payee closes the channel: the precompile clears it, and no ChannelClosed log is found.
    mockEscrow({ [channelId]: precompileState(0n) });
    const rerun = await closeSessions({ target: channelId });

    expect(requested).toMatchObject({ pending: 1, results: [{ status: "pending" }] });
    expect(rerun).toEqual({
      closed: 1,
      pending: 0,
      failed: 0,
      results: [{ channel_id: channelId, status: "closed", origin }],
    });
    expect(mocks.request).toHaveBeenCalledOnce();
    expect(await sessionIds(mainnet)).toEqual([]);
  });

  it("reports an unknown channel id as not found instead of closed", async () => {
    await writeWalletState(stateFor(mainnet));
    mockEscrow({});

    expect(await closeSessions({ target: channelId })).toEqual({
      closed: 0,
      pending: 0,
      failed: 1,
      results: [
        { channel_id: channelId, status: "not_found", error: "channel not found on tempo" },
      ],
    });
  });
});

describe("--finalize", () => {
  it.each([
    { name: "a channel id", options: { target: channelId }, withdrawn: [channelId] },
    { name: "a URL", options: { target: `${origin}/v1/chat` }, withdrawn: [channelId] },
    { name: "no target", options: {}, withdrawn: [channelId, otherChannelId] },
    { name: "--all", options: { all: true }, withdrawn: [channelId, otherChannelId] },
  ])("with $name withdraws only its finalizable channels", async ({ options, withdrawn }) => {
    await writeWalletState(stateFor(mainnet));
    const closing = { state: "closing", close_requested_at: now - 1000, grace_ready_at: now - 100 };
    await saveSession(channelId, mainnet, closing);
    await saveSession(otherChannelId, mainnet, { ...closing, origin: otherOrigin });
    await saveSession(activeChannelId, mainnet, { origin: activeOrigin });
    mockEscrow({
      [channelId]: escrowChannel({ closeRequestedAt: now - 1000 }),
      [otherChannelId]: escrowChannel({ closeRequestedAt: now - 1000 }),
      [activeChannelId]: escrowChannel(),
    });
    mocks.request.mockResolvedValue({ transactionHash: `0x${"c".repeat(64)}`, status: "0x1" });

    const dryRun = await dryRunCloseSessions({ ...options, finalize: true });
    const result = await closeSessions({ ...options, finalize: true });

    expect(dryRun.targets).toEqual(
      withdrawn.map((id) => expect.objectContaining({ channel_id: id, status: "finalizable" })),
    );
    expect(result).toMatchObject({ closed: withdrawn.length, pending: 0, failed: 0 });
    expect(withdrawals()).toEqual(
      withdrawn.map((id) => ({ functionName: "withdraw", args: [id] })),
    );
    expect(await sessionIds(mainnet)).toEqual(
      [channelId, otherChannelId, activeChannelId].filter((id) => !withdrawn.includes(id)),
    );
  });

  it.each([
    {
      name: "reports a channel whose close was never requested without requesting it",
      closeRequestedAt: 0,
      result: {
        channel_id: channelId,
        status: "error",
        origin,
        error: `close not requested; request it with 'tempo wallet sessions close ${channelId} --network mainnet'`,
      },
    },
    {
      name: "reports a channel still in its grace period as pending",
      closeRequestedAt: now - 100,
      result: { channel_id: channelId, status: "pending", origin, remaining_seconds: 800 },
    },
  ])("with a target $name", async ({ closeRequestedAt, result }) => {
    await writeWalletState(stateFor(mainnet));
    await saveSession(channelId, mainnet);
    mockEscrow({ [channelId]: escrowChannel({ closeRequestedAt }) });

    const output = await closeSessions({ finalize: true, target: channelId });

    expect(output.results).toEqual([result]);
    expect(mocks.request).not.toHaveBeenCalled();
    expect(await sessionIds(mainnet)).toEqual([channelId]);
  });
});

describe("close transactions", () => {
  const closing = { state: "closing", close_requested_at: now - 1000, grace_ready_at: now - 100 };
  const txHash = `0x${"c".repeat(64)}`;

  it.each([
    { name: "a close request", onChain: escrowChannel(), session: {} },
    {
      name: "a withdrawal",
      onChain: escrowChannel({ closeRequestedAt: now - 1000 }),
      session: closing,
    },
  ])(
    "refuses $name for a session on a chain the wallet has no access key on",
    async ({ onChain, session }) => {
      await writeWalletState(stateFor(mainnet));
      await saveSession(channelId, testnet, session);
      mockEscrow({ [channelId]: onChain });

      const result = await closeSessions({ network: "testnet", target: channelId });

      expect(result).toEqual({
        closed: 0,
        pending: 0,
        failed: 1,
        results: [
          {
            channel_id: channelId,
            status: "error",
            origin,
            error:
              "wallet has no access key on tempo-moderato; log in with 'tempo wallet login --network testnet', then rerun the close",
          },
        ],
      });
      expect(mocks.request).not.toHaveBeenCalled();
      expect(await readSessionRecordsByOrigin(origin)).toEqual([
        expect.objectContaining({
          channel_id: channelId,
          state: "active",
          close_requested_at: 0,
          ...session,
        }),
      ]);
    },
  );

  it("requests the close for a testnet session while the wallet was last logged in on mainnet", async () => {
    // Logged in on both networks, testnet first: the store's chain is mainnet, and it holds a key
    // for each. The testnet key signs the request, which names the session's chain.
    const key = walletState().accessKeys[0]!;
    await writeWalletState(
      walletState({
        chainId: mainnet,
        accessKeys: [
          { ...key, chainId: mainnet },
          { ...key, chainId: testnet },
        ],
      }),
    );
    await saveSession(channelId, testnet);
    mockEscrow({ [channelId]: escrowChannel() });
    mocks.request.mockResolvedValue({ transactionHash: txHash, status: "0x1" });

    const result = await closeSessions({ network: "testnet", target: channelId });

    expect(result).toMatchObject({ closed: 0, pending: 1, failed: 0 });
    expect(mocks.request).toHaveBeenCalledWith({
      method: "eth_sendTransactionSync",
      params: [expect.objectContaining({ chainId: toHex(testnet), from: testWallet })],
    });
    expect(withdrawals()).toEqual([{ functionName: "requestClose", args: [channelId] }]);
  });

  it.each([
    { functionName: "requestClose", onChain: escrowChannel(), session: {} },
    {
      functionName: "withdraw",
      onChain: escrowChannel({ closeRequestedAt: now - 1000 }),
      session: closing,
    },
  ])("keeps the record when $functionName reverts", async ({ functionName, onChain, session }) => {
    await writeWalletState(stateFor(mainnet));
    await saveSession(channelId, mainnet, session);
    mockEscrow({ [channelId]: onChain });
    mocks.request.mockResolvedValue({ transactionHash: txHash, status: "0x0" });

    const result = await closeSessions({ target: channelId });

    expect(result).toEqual({
      closed: 0,
      pending: 0,
      failed: 1,
      results: [
        {
          channel_id: channelId,
          status: "error",
          origin,
          error: `${functionName} transaction ${txHash} did not succeed (receipt status 0x0); the session record was kept`,
        },
      ],
    });
    // The transaction names the session's chain and the logged-in wallet instead of relying on
    // the provider's.
    expect(mocks.request).toHaveBeenCalledWith({
      method: "eth_sendTransactionSync",
      params: [expect.objectContaining({ chainId: toHex(mainnet), from: testWallet })],
    });
    expect(withdrawals()).toEqual([{ functionName, args: [channelId] }]);
    expect(await readSessionRecordsByOrigin(origin)).toEqual([
      expect.objectContaining({
        channel_id: channelId,
        state: "active",
        close_requested_at: 0,
        ...session,
      }),
    ]);
  });

  it.each([
    { functionName: "requestClose", onChain: escrowChannel(), session: {} },
    {
      functionName: "withdraw",
      onChain: escrowChannel({ closeRequestedAt: now - 1000 }),
      session: closing,
    },
  ])(
    "sends no $functionName once another login replaced the wallet",
    async ({ onChain, session }) => {
      await writeWalletState(stateFor(mainnet));
      await saveSession(channelId, mainnet, session);
      mockEscrow({ [channelId]: onChain });
      mocks.getAccount.mockImplementationOnce(() => {
        throw new Error(`Account "${testWallet}" not found.`);
      });

      const result = await closeSessions({ target: channelId });

      expect(result).toMatchObject({
        failed: 1,
        results: [
          {
            channel_id: channelId,
            status: "error",
            error: `Wallet ${testWallet.toLowerCase()} is no longer logged in, so nothing was sent. Check the login with 'tempo wallet whoami', then retry.`,
          },
        ],
      });
      expect(mocks.getAccount).toHaveBeenCalledWith({ address: testWallet });
      expect(mocks.request).not.toHaveBeenCalled();
      expect(await readSessionRecordsByOrigin(origin)).toEqual([
        expect.objectContaining({ channel_id: channelId, ...session }),
      ]);
    },
  );
});

describe("--cooperative", () => {
  const v2Session = {
    descriptor_json: JSON.stringify(sessionDescriptor()),
    escrow_contract: TempoChannel.address,
    session_protocol: "v2",
  };

  it.each([
    {
      name: "removes a v1 record once the escrow shows the channel finalized",
      v2: false,
      after: escrowChannel({ finalized: true }),
      closedLog: false,
      status: "closed",
    },
    {
      name: "keeps a v1 record while the escrow still shows the channel open",
      v2: false,
      after: escrowChannel(),
      closedLog: false,
      status: "requested",
    },
    {
      name: "removes a v2 record once the precompile logs ChannelClosed",
      v2: true,
      after: precompileState(0n),
      closedLog: true,
      status: "closed",
    },
    {
      name: "keeps a v2 record and its descriptor while the precompile still holds the deposit",
      v2: true,
      after: precompileState(10_000n),
      closedLog: false,
      status: "requested",
    },
    {
      name: "keeps a v2 record and its descriptor when the cleared channel logged no ChannelClosed",
      v2: true,
      after: precompileState(0n),
      closedLog: false,
      status: "requested",
    },
  ])("$name after the server accepts the close", async ({ v2, after, closedLog, status }) => {
    await writeWalletState(stateFor(mainnet));
    await saveSession(channelId, mainnet, {
      challenge_echo: sessionChallenge(),
      ...(v2 ? v2Session : {}),
    });
    let acceptedByServer = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const authorized = Boolean(new Headers(init?.headers).get("Authorization"));
        acceptedByServer ||= authorized;
        return new Response(null, { status: authorized ? 204 : 503 });
      }),
    );
    const before = v2 ? precompileState(10_000n) : escrowChannel();
    mocks.readContract.mockImplementation(async ({ functionName }: { functionName: string }) =>
      functionName === "CLOSE_GRACE_PERIOD" ? 900n : acceptedByServer ? after : before,
    );
    mocks.getLogs.mockImplementation(async ({ address, args }) =>
      acceptedByServer &&
      closedLog &&
      address === TempoChannel.address &&
      args.channelId === channelId
        ? [channelClosedLog()]
        : [],
    );

    const result = await closeSessions({ cooperative: true, target: channelId });
    const [stored] = await readSessionRecordsByOrigin(origin);

    expect(acceptedByServer).toBe(true);
    expect(mocks.request).not.toHaveBeenCalled();
    if (status === "closed") {
      expect(result).toEqual({
        closed: 1,
        pending: 0,
        failed: 0,
        results: [{ channel_id: channelId, status, origin }],
      });
      expect(stored).toBeUndefined();
    } else {
      expect(result).toMatchObject({
        closed: 0,
        pending: 1,
        failed: 0,
        results: [{ channel_id: channelId, status, origin }],
        instruction: expect.stringContaining("its local record was kept"),
        _next: {
          argv: [
            "tempo",
            "wallet",
            "sessions",
            "close",
            channelId,
            "--yes",
            "--network",
            "mainnet",
          ],
          until: ".pending == 0 and .failed == 0",
        },
      });
      expect(stored).toMatchObject({
        channel_id: channelId,
        descriptor_json: v2 ? v2Session.descriptor_json : undefined,
        state: "closing",
        close_requested_at: now,
        grace_ready_at: 0,
      });
    }
  });

  it("signs a v2 close with the P-256 key `tempo wallet login` stores, with descriptor and closeSignature", async () => {
    const p256Key = `0x${"11".repeat(32)}` as Hex;
    const p256Address = TempoAccount.fromP256(p256Key).address;
    const base = walletState().accessKeys[0]!;
    await writeWalletState(
      walletState({
        chainId: mainnet,
        accessKeys: [
          { ...base, address: p256Address, chainId: mainnet, keyType: "p256", privateKey: p256Key },
        ],
      }),
    );
    await saveSession(channelId, mainnet, {
      authorized_signer: p256Address,
      challenge_echo: sessionChallenge(),
      ...v2Session,
    });
    let authorization: string | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        authorization ||= new Headers(init?.headers).get("Authorization") ?? undefined;
        return new Response(null, { status: authorization ? 204 : 503 });
      }),
    );
    mocks.readContract.mockImplementation(async ({ functionName }: { functionName: string }) =>
      functionName === "CLOSE_GRACE_PERIOD" ? 900n : precompileState(10_000n),
    );
    mocks.getLogs.mockResolvedValue([]);

    const result = await closeSessions({ cooperative: true, target: channelId });

    expect(result).toMatchObject({ failed: 0 });
    const credential = Credential.deserialize(authorization!);
    expect(credential.payload).toMatchObject({
      action: "close",
      channelId,
      cumulativeAmount: "2000",
      descriptor: sessionDescriptor(),
      signature: expect.stringMatching(/^0x[0-9a-f]+$/i),
      closeSignature: expect.stringMatching(/^0x[0-9a-f]+$/i),
    });
    const payload = credential.payload as { signature: Hex; closeSignature: Hex };
    expect(payload.closeSignature).not.toBe(payload.signature);
  });

  async function closeThroughRedirect(location: string) {
    await writeWalletState(stateFor(mainnet));
    await saveSession(channelId, mainnet, {
      challenge_echo: JSON.stringify(
        Challenge.from({
          id: "close-test",
          realm: origin,
          method: "tempo",
          intent: "session",
          header: "Payment-Authorization",
          request: { amount: "1000", currency: usdcToken, recipient: testWallet2 },
        }),
      ),
    });
    const sent: { headers: Headers; url: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        sent.push({ headers, url: String(url) });
        if (!headers.get("Payment-Authorization")) return new Response(null, { status: 503 });
        if (String(url) === `${origin}/session`)
          return new Response(null, { status: 307, headers: { location } });
        return new Response(null, { status: 204 });
      }),
    );
    mockEscrow({ [channelId]: escrowChannel() });
    await closeSessions({ cooperative: true, target: channelId }).catch(() => undefined);
    return sent.filter(({ headers }) => headers.get("Payment-Authorization"));
  }

  it("sends the close credential in the field the stored challenge selects, across same-origin redirects", async () => {
    const closes = await closeThroughRedirect(`${origin}/session/`);

    expect(closes.map(({ url }) => url)).toEqual([`${origin}/session`, `${origin}/session/`]);
    expect(
      Credential.deserialize(closes[1]!.headers.get("Payment-Authorization")!).payload,
    ).toMatchObject({ action: "close", channelId });
    expect(closes[1]!.headers.get("Authorization")).toBeNull();
  });

  it("does not forward the close credential to another origin", async () => {
    const closes = await closeThroughRedirect("https://elsewhere.example/session");

    expect(closes.map(({ url }) => url)).toEqual([`${origin}/session`]);
  });

  it("requests the close on-chain when a rerun finds the channel the server accepted still open", async () => {
    await writeWalletState(stateFor(mainnet));
    await saveSession(channelId, mainnet, { challenge_echo: sessionChallenge() });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const authorized = new Headers(init?.headers).get("Authorization");
        return new Response(null, { status: authorized ? 204 : 503 });
      }),
    );
    mockEscrow({ [channelId]: escrowChannel() });
    mocks.request.mockResolvedValue({ transactionHash: `0x${"c".repeat(64)}`, status: "0x1" });

    await closeSessions({ cooperative: true, target: channelId });
    const rerun = await closeSessions({ target: channelId });

    expect(rerun.results).toEqual([
      { channel_id: channelId, status: "pending", origin, remaining_seconds: 900 },
    ]);
    expect(withdrawals()).toEqual([{ functionName: "requestClose", args: [channelId] }]);
    expect(await readSessionRecordsByOrigin(origin)).toEqual([
      expect.objectContaining({
        state: "closing",
        close_requested_at: now,
        grace_ready_at: now + 900,
      }),
    ]);
  });

  it("opens a new channel for a later payment instead of reusing one whose close was requested", async () => {
    await writeWalletState(stateFor(mainnet));
    const challenge = Challenge.from({
      id: "reuse-test",
      realm: "service",
      method: "tempo",
      intent: "session",
      request: {
        amount: "1000",
        currency: usdcToken,
        methodDetails: { chainId: mainnet, sessionProtocol: "v2" },
        recipient: testWallet2,
      },
    });
    const paid: string[] = [];
    const server = createServer((request, response) => {
      const authorization = request.headers.authorization;
      if (authorization) paid.push(authorization);
      else response.setHeader("www-authenticate", Challenge.serialize(challenge));
      response.statusCode = authorization ? 200 : 402;
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing server address");
    const service = `http://127.0.0.1:${address.port}`;
    try {
      await saveSession(channelId, mainnet, {
        ...v2Session,
        origin: service,
        request_url: `${service}/session`,
        challenge_echo: JSON.stringify(challenge),
      });
      // The server accepts the close but the precompile still holds the deposit.
      mockEscrow({ [channelId]: precompileState(10_000n) });
      mocks.createCredential.mockResolvedValue(
        Credential.serialize({ challenge, payload: { channelId: otherChannelId } }),
      );

      const close = await closeSessions({ cooperative: true, target: channelId });
      await runRequest([`${service}/paid`], { stdout: { write: () => true } as never });

      expect(close.results).toEqual([
        { channel_id: channelId, status: "requested", origin: service },
      ]);
      // The payment opened a channel rather than signing a voucher on the one being closed.
      expect(mocks.createCredential).toHaveBeenCalledOnce();
      expect(mocks.createCredential.mock.calls[0]![1]).toEqual({ depositRaw: expect.any(String) });
      expect(paid).toHaveLength(2);
      expect(
        (await readSessionRecordsByOrigin(service)).map(({ channel_id, state }) => ({
          channel_id,
          state,
        })),
      ).toEqual(
        expect.arrayContaining([
          { channel_id: channelId, state: "closing" },
          { channel_id: otherChannelId, state: "active" },
        ]),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("selects the session challenge matching the channel currency and protocol during cooperative close", async () => {
    await writeWalletState(stateFor(mainnet));
    await saveSession(channelId, mainnet, {
      challenge_echo: sessionChallenge(),
      ...v2Session,
    });
    const machSession = Challenge.from({
      id: "mach-session",
      realm: origin,
      method: "tempo",
      intent: "session",
      request: {
        amount: "1000",
        currency: "0x20c000000000000000000000f37de3740adec032",
        recipient: testWallet2,
        methodDetails: { chainId: mainnet, sessionProtocol: "v2", feeToken: usdcToken },
      },
    });
    const usdcSession = Challenge.from({
      id: "usdc-session",
      realm: origin,
      method: "tempo",
      intent: "session",
      request: {
        amount: "1000",
        currency: usdcToken,
        recipient: testWallet2,
        methodDetails: { chainId: mainnet, sessionProtocol: "v2" },
      },
    });
    let acceptPayment: string | null = null;
    let closeCredential: string | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const auth = headers.get("Authorization");
        if (!auth) {
          acceptPayment = headers.get("accept-payment");
          return new Response(null, {
            status: 402,
            headers: {
              "www-authenticate": [machSession, usdcSession].map(Challenge.serialize).join(", "),
            },
          });
        }
        closeCredential = auth;
        return new Response(null, { status: 204 });
      }),
    );
    mocks.readContract.mockImplementation(async ({ functionName }: { functionName: string }) =>
      functionName === "CLOSE_GRACE_PERIOD"
        ? 900n
        : precompileState(closeCredential ? 0n : 10_000n),
    );
    mocks.getLogs.mockImplementation(async () => (closeCredential ? [channelClosedLog()] : []));

    const result = await closeSessions({ cooperative: true, target: channelId });

    expect(acceptPayment).toBe("tempo/session");
    expect(result).toMatchObject({ closed: 1, failed: 0 });
    expect(Credential.deserialize(closeCredential!).challenge.id).toBe("usdc-session");
  });

  it("retries cooperative close once with a fresh challenge when the stored challenge returns 402", async () => {
    await writeWalletState(stateFor(mainnet));
    await saveSession(channelId, mainnet, {
      challenge_echo: sessionChallenge(),
      ...v2Session,
    });
    const fresh = Challenge.from({
      id: "fresh-close-challenge",
      realm: origin,
      method: "tempo",
      intent: "session",
      request: {
        amount: "1000",
        currency: usdcToken,
        recipient: testWallet2,
        methodDetails: { chainId: mainnet, sessionProtocol: "v2" },
      },
    });
    const sentChallengeIds: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("Authorization");
        if (!auth) return new Response(null, { status: 503 });
        const id = Credential.deserialize(auth).challenge.id;
        sentChallengeIds.push(id);
        if (id !== fresh.id)
          return new Response(null, {
            status: 402,
            headers: { "www-authenticate": Challenge.serialize(fresh) },
          });
        return new Response(null, { status: 204 });
      }),
    );
    mocks.readContract.mockImplementation(async ({ functionName }: { functionName: string }) =>
      functionName === "CLOSE_GRACE_PERIOD"
        ? 900n
        : precompileState(sentChallengeIds.includes(fresh.id) ? 0n : 10_000n),
    );
    mocks.getLogs.mockImplementation(async () =>
      sentChallengeIds.includes(fresh.id) ? [channelClosedLog()] : [],
    );

    const result = await closeSessions({ cooperative: true, target: channelId });

    expect(result).toMatchObject({ closed: 1, failed: 0 });
    expect(sentChallengeIds).toEqual(["close-test", "fresh-close-challenge"]);
  });

  it("retries cooperative close with a fresh challenge even when the 402 lists the submitted challenge first", async () => {
    await writeWalletState(stateFor(mainnet));
    await saveSession(channelId, mainnet, {
      challenge_echo: sessionChallenge(),
      ...v2Session,
    });
    const stale = Challenge.from({
      id: "close-test",
      realm: origin,
      method: "tempo",
      intent: "session",
      request: {
        amount: "1000",
        currency: usdcToken,
        recipient: testWallet2,
        methodDetails: { chainId: mainnet, sessionProtocol: "v2" },
      },
    });
    const fresh = Challenge.from({
      id: "fresh-second-challenge",
      realm: origin,
      method: "tempo",
      intent: "session",
      request: {
        amount: "1000",
        currency: usdcToken,
        recipient: testWallet2,
        methodDetails: { chainId: mainnet, sessionProtocol: "v2" },
      },
    });
    const sentChallengeIds: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("Authorization");
        if (!auth) return new Response(null, { status: 503 });
        const id = Credential.deserialize(auth).challenge.id;
        sentChallengeIds.push(id);
        if (id !== fresh.id)
          return new Response(null, {
            status: 402,
            headers: {
              "www-authenticate": [stale, fresh].map(Challenge.serialize).join(", "),
            },
          });
        return new Response(null, { status: 204 });
      }),
    );
    mocks.readContract.mockImplementation(async ({ functionName }: { functionName: string }) =>
      functionName === "CLOSE_GRACE_PERIOD"
        ? 900n
        : precompileState(sentChallengeIds.includes(fresh.id) ? 0n : 10_000n),
    );
    mocks.getLogs.mockImplementation(async () =>
      sentChallengeIds.includes(fresh.id) ? [channelClosedLog()] : [],
    );

    const result = await closeSessions({ cooperative: true, target: channelId });

    expect(result).toMatchObject({ closed: 1, failed: 0 });
    expect(sentChallengeIds).toEqual(["close-test", "fresh-second-challenge"]);
  });

  it("keeps a closing channel record instead of deleting it when a later request opens a new channel", async () => {
    await writeWalletState(stateFor(mainnet));
    const challenge = Challenge.from({
      id: "closing-on-chain-test",
      realm: "service",
      method: "tempo",
      intent: "session",
      request: {
        amount: "1000",
        currency: usdcToken,
        methodDetails: { chainId: mainnet, sessionProtocol: "v2" },
        recipient: testWallet2,
      },
    });
    const server = createServer((request, response) => {
      if (request.headers.authorization) {
        response.statusCode = 200;
        response.end();
        return;
      }
      response.writeHead(402, { "www-authenticate": Challenge.serialize(challenge) });
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing server address");
    const service = `http://127.0.0.1:${address.port}`;
    try {
      await saveSession(channelId, mainnet, {
        ...v2Session,
        origin: service,
        request_url: `${service}/session`,
        challenge_echo: JSON.stringify(challenge),
      });
      // The channel's close was requested on-chain, while its local record still says active.
      mockEscrow({ [channelId]: precompileState(10_000n, now - 60) });
      mocks.createCredential.mockResolvedValue(
        Credential.serialize({ challenge, payload: { channelId: otherChannelId } }),
      );

      await runRequest([`${service}/paid`], { stdout: { write: () => true } as never });

      const stored = await readSessionRecordsByOrigin(service);
      expect(stored).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            channel_id: channelId,
            state: "closing",
            close_requested_at: now - 60,
            grace_ready_at: now - 60 + 900,
            descriptor_json: v2Session.descriptor_json,
          }),
          expect.objectContaining({ channel_id: otherChannelId, state: "active" }),
        ]),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("marks a past-grace closing channel finalizable without requiring a separate sync", async () => {
    await writeWalletState(stateFor(mainnet));
    const challenge = Challenge.from({
      id: "closing-past-grace-test",
      realm: "service",
      method: "tempo",
      intent: "session",
      request: {
        amount: "1000",
        currency: usdcToken,
        methodDetails: { chainId: mainnet, sessionProtocol: "v2" },
        recipient: testWallet2,
      },
    });
    const server = createServer((request, response) => {
      if (request.headers.authorization) {
        response.statusCode = 200;
        response.end();
        return;
      }
      response.writeHead(402, { "www-authenticate": Challenge.serialize(challenge) });
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing server address");
    const service = `http://127.0.0.1:${address.port}`;
    try {
      await saveSession(channelId, mainnet, {
        ...v2Session,
        origin: service,
        request_url: `${service}/session`,
        challenge_echo: JSON.stringify(challenge),
      });
      mockEscrow({ [channelId]: precompileState(10_000n, now - 1_000) });
      mocks.createCredential.mockResolvedValue(
        Credential.serialize({ challenge, payload: { channelId: otherChannelId } }),
      );

      await runRequest([`${service}/paid`], { stdout: { write: () => true } as never });

      const listed = await listSessions({ network: "mainnet" });
      expect(listed.sessions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            channel_id: channelId,
            status: "finalizable",
          }),
        ]),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("pending close instructions", () => {
  it.each([
    {
      name: "offer the cooperative close for a session with its server",
      sessions: [{ id: channelId, origin, escrow: mainnetEscrow }],
      target: channelId,
      cooperative: `To close it now through its server instead, run 'tempo wallet sessions close ${channelId} --cooperative --yes --network mainnet'.`,
    },
    {
      name: "offer the cooperative close for several sessions with their server",
      sessions: [
        { id: channelId, origin, escrow: mainnetEscrow },
        { id: otherChannelId, origin, escrow: mainnetEscrow },
      ],
      target: origin,
      cooperative: "To close one now through its server instead, add --cooperative to its command.",
    },
    {
      name: "omit the cooperative close for a discovered channel without a server",
      sessions: [{ id: channelId, origin: "", escrow: mainnetEscrow }],
      target: channelId,
      cooperative: undefined,
    },
    {
      name: "omit the cooperative close for a v2 session, which servers refuse once a close is requested",
      sessions: [{ id: channelId, origin, escrow: TempoChannel.address }],
      target: channelId,
      cooperative: undefined,
    },
  ])("$name", async ({ sessions, target, cooperative }) => {
    await writeWalletState(stateFor(mainnet));
    for (const session of sessions)
      await saveSession(session.id, mainnet, {
        origin: session.origin,
        request_url: session.origin && `${session.origin}/session`,
        escrow_contract: session.escrow,
        descriptor_json: JSON.stringify(sessionDescriptor()),
      });
    mockEscrow(
      Object.fromEntries(
        sessions.map((session) => [
          session.id,
          session.escrow === TempoChannel.address
            ? precompileState(10_000n, now - 100)
            : escrowChannel({ closeRequestedAt: now - 100 }),
        ]),
      ),
    );

    const result = await closeSessions({ target });

    expect(result).toMatchObject({
      pending: sessions.length,
      instruction: cooperative
        ? expect.stringContaining(cooperative)
        : expect.not.stringContaining("--cooperative"),
    });
    expect(result).not.toHaveProperty(["_next", "argv"], expect.arrayContaining(["--cooperative"]));
  });
});

describe("orphaned channel discovery", () => {
  it.each([{ all: true }, { orphaned: true }])(
    "keeps a stored session it finds again on-chain with %j",
    async (options) => {
      // The listing skips this origin, so discovery does not see that the session is stored.
      const hidden = "http://127.0.0.1";
      await writeWalletState(stateFor(mainnet));
      await saveSession(channelId, mainnet, { origin: hidden, request_url: `${hidden}/session` });
      mocks.getBlockNumber.mockResolvedValue(20n);
      mocks.getLogs.mockResolvedValue([
        { args: { channelId } },
        { args: { channelId: otherChannelId } },
      ]);
      mockEscrow({ [channelId]: escrowChannel(), [otherChannelId]: escrowChannel() });

      const { sessions } = await listSessions({ ...options, network: "mainnet" });

      // The channel that was not stored is recorded as orphaned; the stored one is untouched.
      expect(sessions).toEqual([
        expect.objectContaining({ channel_id: otherChannelId, status: "orphaned" }),
      ]);
      expect(await readSessionRecordsByOrigin(hidden)).toEqual([
        expect.objectContaining({
          channel_id: channelId,
          payee: testWallet2.toLowerCase(),
          request_url: `${hidden}/session`,
        }),
      ]);
    },
  );
});

describe("precompile channels opened by another client", () => {
  const from = precompileChannelsFromBlock[mainnet]!;
  const zeroDepositChannelId = `0x${"e".repeat(64)}`;
  const opened = [
    precompileOpenedLog(channelId, from + 10n),
    precompileOpenedLog(zeroDepositChannelId, from + 110_000n),
  ];

  beforeEach(async () => {
    await writeWalletState(stateFor(mainnet));
    // The scan ends 10 blocks below the head, so it reads three log ranges from `from`.
    mocks.getBlockNumber.mockResolvedValue(from + 120_010n);
    mocks.getLogs.mockImplementation(
      async (call: { address: string; fromBlock: bigint; toBlock: bigint }) =>
        call.address === TempoChannel.address
          ? opened.filter(
              (log) => log.blockNumber >= call.fromBlock && log.blockNumber <= call.toBlock,
            )
          : [],
    );
    mockPrecompile({ [channelId]: precompileState(10_000n) });
  });

  it("lists a channel with a deposit as orphaned from its ChannelOpened log, in chunked ranges", async () => {
    const { sessions } = await listSessions({ orphaned: true, network: "mainnet" });

    expect(sessions).toEqual([
      expect.objectContaining({ channel_id: channelId, status: "orphaned", deposit: "0.01" }),
    ]);
    expect(precompileLogRanges()).toEqual([
      [from, from + 49_999n],
      [from + 50_000n, from + 99_999n],
      [from + 100_000n, from + 120_000n],
    ]);
    expect(
      mocks.getLogs.mock.calls
        .map(([call]) => call as { address: string; args: unknown })
        .filter((call) => call.address === TempoChannel.address)
        .map((call) => call.args),
    ).toEqual(Array(3).fill({ payer: testWallet }));
    const [record] = await readChannelRecords();
    expect(record).toMatchObject({
      channel_id: channelId,
      escrow_contract: TempoChannel.address.toLowerCase(),
      payer: testWallet.toLowerCase(),
      session_protocol: "v2",
      state: "orphaned",
    });
    expect(lowercased(JSON.parse(record!.descriptor_json!))).toEqual(
      lowercased(sessionDescriptor()),
    );
  });

  it("resumes the next scan after the last block a completed scan covered", async () => {
    await listSessions({ orphaned: true, network: "mainnet" });
    mocks.getLogs.mockClear();
    mocks.getBlockNumber.mockResolvedValue(from + 120_110n);

    await listSessions({ orphaned: true, network: "mainnet" });

    expect(precompileLogRanges()).toEqual([[from + 120_001n, from + 120_100n]]);
  });

  it("rescans from the start once a session record on the precompile is deleted", async () => {
    await listSessions({ orphaned: true, network: "mainnet" });
    await deleteSessionRecord(channelId);
    mocks.getLogs.mockClear();

    const { sessions } = await listSessions({ orphaned: true, network: "mainnet" });

    expect(sessions).toEqual([expect.objectContaining({ channel_id: channelId })]);
    expect(precompileLogRanges()[0]).toEqual([from, from + 49_999n]);
  });

  it.each([
    {
      functionName: "requestClose",
      closeRequestedAt: 0,
      summary: { closed: 0, pending: 1, failed: 0 },
      result: { channel_id: channelId, status: "pending", remaining_seconds: 900 },
      kept: [expect.objectContaining({ channel_id: channelId, state: "closing" })],
    },
    {
      functionName: "withdraw",
      closeRequestedAt: now - 1000,
      summary: { closed: 1, pending: 0, failed: 0 },
      result: { channel_id: channelId, status: "closed" },
      kept: [],
    },
  ])(
    "sends $functionName for a channel id with no local record through its descriptor",
    async ({ functionName, closeRequestedAt, summary, result, kept }) => {
      mockPrecompile({ [channelId]: precompileState(10_000n, closeRequestedAt) });
      mocks.request.mockResolvedValue({ transactionHash: `0x${"c".repeat(64)}`, status: "0x1" });

      const output = await closeSessions({ target: channelId });

      expect(output).toMatchObject({ ...summary, results: [result] });
      const [{ params }] = mocks.request.mock.calls[0] as [
        { params: [{ calls: [{ to: string; data: Hex }] }] },
      ];
      expect(params[0].calls[0].to).toBe(TempoChannel.address);
      const decoded = decodeFunctionData({
        abi: TempoAbis.tip20ChannelReserve,
        data: params[0].calls[0].data,
      });
      expect(decoded.functionName).toBe(functionName);
      expect(lowercased(decoded.args[0] as object)).toEqual(lowercased(sessionDescriptor()));
      expect(await readChannelRecords()).toEqual(kept);
    },
  );

  it("reports a channel id the payer has no open precompile channel for as not found", async () => {
    const result = await closeSessions({ target: zeroDepositChannelId });

    expect(result).toMatchObject({
      failed: 1,
      results: [{ channel_id: zeroDepositChannelId, status: "not_found" }],
    });
    expect(mocks.request).not.toHaveBeenCalled();
  });
});

describe("confirming a close", () => {
  const closing = { state: "closing", close_requested_at: now - 1000, grace_ready_at: now - 100 };
  const closeOutcome =
    "Each close is requested on-chain; its unspent deposit returns to the wallet once withdrawn after the grace period.";
  const entry = (id: string, origin: string, deposit = "0.01 USDC.e", network = "mainnet") => [
    `  - channel: ${id}`,
    `    origin:  ${origin}`,
    `    network: ${network} (chain ${network === "testnet" ? testnet : mainnet})`,
    `    deposit: ${deposit}`,
  ];

  // Each scope closes the stored sessions it lists; `command` is what confirms it.
  const scopes: {
    name: string;
    chain?: number;
    network?: string;
    options: CloseInput;
    sessions: [string, Partial<Parameters<typeof upsertSessionRecord>[0]>][];
    command: string;
    prompt: string[];
  }[] = [
    {
      name: "a channel id",
      options: { target: channelId },
      sessions: [[channelId, {}]],
      command: `tempo wallet sessions close ${channelId} --yes --network mainnet`,
      prompt: [
        "Close 1 session:",
        ...entry(channelId, origin),
        closeOutcome,
        "Close this session? This cannot be undone.",
      ],
    },
    {
      name: "a channel id without a local record",
      options: { target: channelId },
      sessions: [],
      command: `tempo wallet sessions close ${channelId} --yes --network mainnet`,
      prompt: [
        "Close 1 session:",
        ...entry(channelId, "none", "unknown (no local record)"),
        closeOutcome,
        "Close this session? This cannot be undone.",
      ],
    },
    {
      name: "a channel id on testnet",
      chain: testnet,
      network: "testnet",
      options: { target: channelId },
      sessions: [[channelId, { token: testnetUsdc }]],
      command: `tempo wallet sessions close ${channelId} --yes --network testnet`,
      prompt: [
        "Close 1 session:",
        ...entry(channelId, origin, "0.01 USDC.e", "testnet"),
        closeOutcome,
        "Close this session? This cannot be undone.",
      ],
    },
    {
      // The confirmed command repeats the reviewed scope rather than a snapshot of its channels.
      name: "an origin with several sessions",
      options: { target: origin },
      sessions: [
        [channelId, { last_used_at: 2 }],
        [otherChannelId, {}],
      ],
      command: `tempo wallet sessions close ${origin} --yes --network mainnet`,
      prompt: [
        "Close 2 sessions:",
        ...entry(channelId, origin),
        ...entry(otherChannelId, origin),
        closeOutcome,
        "Close these sessions? This cannot be undone.",
      ],
    },
    {
      name: "--all",
      options: { all: true },
      sessions: [
        [channelId, { last_used_at: 2 }],
        [otherChannelId, { origin: otherOrigin }],
      ],
      command: "tempo wallet sessions close --all --yes --network mainnet",
      prompt: [
        "Close 2 sessions:",
        ...entry(channelId, origin),
        ...entry(otherChannelId, otherOrigin),
        closeOutcome,
        "Close these sessions? This cannot be undone.",
      ],
    },
    {
      name: "--orphaned",
      options: { orphaned: true },
      sessions: [[channelId, { state: "orphaned", origin: "", request_url: "" }]],
      command: "tempo wallet sessions close --orphaned --yes --network mainnet",
      prompt: [
        "Close 1 session:",
        ...entry(channelId, "none"),
        closeOutcome,
        "Close this session? This cannot be undone.",
      ],
    },
    {
      name: "--finalize",
      options: { finalize: true },
      sessions: [[channelId, closing]],
      command: "tempo wallet sessions close --finalize --yes --network mainnet",
      prompt: [
        "Withdraw 1 session:",
        ...entry(channelId, origin),
        "Each withdrawal returns the channel's unspent deposit to the wallet.",
        "Withdraw this session? This cannot be undone.",
      ],
    },
    {
      name: "--cooperative",
      options: { cooperative: true, target: origin },
      sessions: [[channelId, {}]],
      command: `tempo wallet sessions close ${origin} --cooperative --yes --network mainnet`,
      prompt: [
        "Close 1 session through its server:",
        ...entry(channelId, origin),
        "The session's server closes the channel now, and its unspent deposit returns to the wallet.",
        "Close this session? This cannot be undone.",
      ],
    },
  ];

  async function setUp({ chain = mainnet, sessions }: (typeof scopes)[number]) {
    await writeWalletState(stateFor(chain));
    for (const [id, overrides] of sessions) await saveSession(id, chain, overrides);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it.each(scopes)(
    "refuses an agent run without --yes for $name with its dry run's command, sending nothing",
    async (scope) => {
      const fetch = await setUp(scope);
      const confirm = vi.fn();
      const context = runContext(true);
      const wallet = await readyWallet(scope.network, false);

      const dryRun = await dryRunWithWallet(wallet, scope.options);
      const result = await closeWithWallet(wallet, scope.options, context, { confirm });

      expect(dryRun).toMatchObject({ _next: { command: scope.command } });
      expect(result).toEqual({
        code: "E_USAGE",
        message: `Closing a session cannot be undone, so it needs confirmation. Review the sessions with --dry-run, then run '${scope.command}'.`,
        exitCode: 2,
        retryable: false,
        cta: { commands: [{ command: scope.command }] },
      });
      expect(context.error).toHaveBeenCalledOnce();
      expect(confirm).not.toHaveBeenCalled();
      expect(mocks.request).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(await sessionIds(scope.chain ?? mainnet)).toEqual(
        scope.sessions.map(([id]) => id).sort(),
      );
    },
  );

  it.each(scopes)(
    "lists each session for $name at the prompt and sends nothing when declined",
    async (scope) => {
      const fetch = await setUp(scope);
      const confirm = vi.fn(async () => false);
      const context = runContext(false);

      const result = await closeWithWallet(
        await readyWallet(scope.network, false),
        scope.options,
        context,
        { confirm },
      ).catch((error: unknown) => error);

      expect(confirm.mock.calls).toEqual([[scope.prompt.join("\n")]]);
      expect(result).toMatchObject({
        code: "E_USAGE",
        exitCode: 2,
        message: "Sessions not closed: not confirmed at the prompt",
      });
      expect(context.error).not.toHaveBeenCalled();
      expect(mocks.request).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(await sessionIds(scope.chain ?? mainnet)).toEqual(
        scope.sessions.map(([id]) => id).sort(),
      );
    },
  );

  it.each([
    { name: "an agent run with --yes closes without a prompt", agent: true, yes: true },
    { name: "an interactive run confirmed at the prompt closes", agent: false, answer: true },
    { name: "an interactive run with --yes closes without a prompt", agent: false, yes: true },
    {
      name: "an interactive run declined at the prompt sends nothing",
      agent: false,
      answer: false,
    },
  ])("$name", async ({ agent, yes, answer }) => {
    await writeWalletState(stateFor(mainnet));
    await saveSession(channelId, mainnet);
    mockEscrow({ [channelId]: escrowChannel() });
    mocks.request.mockResolvedValue({ transactionHash: `0x${"c".repeat(64)}`, status: "0x1" });
    const confirm = vi.fn(async () => answer ?? false);
    const context = runContext(agent);

    const result = await closeWithWallet(
      await readyWallet(undefined, false),
      { target: channelId, yes },
      context,
      { confirm },
    ).catch((error: unknown) => error);

    expect(confirm).toHaveBeenCalledTimes(answer === undefined ? 0 : 1);
    expect(context.error).not.toHaveBeenCalled();
    if (answer === false) {
      expect(result).toMatchObject({
        code: "E_USAGE",
        message: "Sessions not closed: not confirmed at the prompt",
      });
      expect(withdrawals()).toEqual([]);
    } else {
      expect(result).toMatchObject({
        pending: 1,
        results: [{ channel_id: channelId, status: "pending" }],
      });
      expect(withdrawals()).toEqual([{ functionName: "requestClose", args: [channelId] }]);
    }
  });

  it.each([
    {
      name: "an origin without a session",
      options: { target: otherOrigin },
      sessions: [],
      summary: {
        closed: 0,
        pending: 0,
        failed: 1,
        results: [
          { channel_id: "", status: "error", origin: otherOrigin, error: "no active session" },
        ],
      },
    },
    {
      name: "--all without sessions",
      options: { all: true },
      sessions: [],
      summary: { closed: 0, pending: 0, failed: 0, results: [] },
    },
    {
      name: "--finalize without a finalizable session",
      options: { finalize: true },
      sessions: [channelId],
      summary: { closed: 0, pending: 0, failed: 0, results: [] },
    },
  ])(
    "runs $name without asking or refusing, as there is nothing to close",
    async ({ options, sessions, summary }) => {
      await writeWalletState(stateFor(mainnet));
      for (const id of sessions) await saveSession(id, mainnet);
      const wallet = await readyWallet(undefined, false);

      for (const agent of [true, false]) {
        const confirm = vi.fn();
        const context = runContext(agent);

        expect(await closeWithWallet(wallet, options, context, { confirm })).toEqual(summary);
        expect(confirm).not.toHaveBeenCalled();
        expect(context.error).not.toHaveBeenCalled();
      }
      expect(await dryRunWithWallet(wallet, options)).not.toHaveProperty("_next");
      expect(mocks.request).not.toHaveBeenCalled();
    },
  );
});

function stateFor(chain: number) {
  const key = walletState().accessKeys[0]!;
  return walletState({ chainId: chain, accessKeys: [{ ...key, chainId: chain }] });
}

async function saveSession(
  id: string,
  chain: number,
  overrides: Partial<Parameters<typeof upsertSessionRecord>[0]> = {},
) {
  await upsertSessionRecord({
    accepted_cumulative: 2_000n,
    authorized_signer: testAccessKey,
    chain_id: chain,
    challenge_echo: "{}",
    channel_id: id,
    close_requested_at: 0,
    created_at: 1,
    cumulative_amount: 2_000n,
    deposit: 10_000n,
    escrow_contract: chain === testnet ? moderatoEscrow : mainnetEscrow,
    grace_ready_at: 0,
    last_used_at: 1,
    network: chain === testnet ? "tempo-moderato" : "tempo",
    origin,
    payee: testWallet2,
    payer: testWallet,
    request_url: `${origin}/session`,
    salt: `0x${"0".repeat(64)}`,
    server_spent: 2_000n,
    session_protocol: "v1",
    state: "active",
    token: usdcToken,
    ...overrides,
  });
}

/** Local session ids on `chain`, read without touching the chain. */
async function sessionIds(chain: number) {
  const { sessions } = await listSessions({ network: chain === testnet ? "testnet" : "mainnet" });
  return sessions.map((session) => session.channel_id).sort();
}

function escrowChannel(
  options: {
    finalized?: boolean;
    closeRequestedAt?: number;
    deposit?: bigint;
    payer?: string;
  } = {},
) {
  return [
    options.finalized ?? false,
    BigInt(options.closeRequestedAt ?? 0),
    options.payer ?? testWallet,
    testWallet2,
    usdcToken,
    testAccessKey,
    options.deposit ?? 10_000n,
    2_000n,
  ];
}

/** The precompile's `getChannelState`, which clears a closed channel to a zero deposit. */
function precompileState(deposit: bigint, closeRequestedAt = 0) {
  return { settled: deposit === 0n ? 0n : 2_000n, deposit, closeRequestedAt };
}

function channelClosedLog() {
  return { address: TempoChannel.address, args: { channelId }, eventName: "ChannelClosed" };
}

function sessionDescriptor() {
  return {
    authorizedSigner: testAccessKey,
    expiringNonceHash: `0x${"3".repeat(64)}`,
    operator: zeroAddress,
    payee: testWallet2,
    payer: testWallet,
    salt: `0x${"4".repeat(64)}`,
    token: usdcToken,
  };
}

function sessionChallenge() {
  return JSON.stringify(
    Challenge.from({
      id: "close-test",
      realm: origin,
      method: "tempo",
      intent: "session",
      request: { amount: "1000", currency: usdcToken, recipient: testWallet2 },
    }),
  );
}

/** Escrow reads with a 900s grace period; channels not listed read as never opened. */
function mockEscrow(channels: Record<string, unknown>) {
  mocks.readContract.mockImplementation(
    async ({ functionName, args }: { functionName: string; args: [string] }) => {
      if (functionName === "CLOSE_GRACE_PERIOD") return 900n;
      return channels[args[0]] ?? escrowChannel({ deposit: 0n, payer: zeroAddress });
    },
  );
}

function chainsRead() {
  return [
    ...new Set(
      mocks.readContract.mock.calls.map(([call]) => (call as { chainId: number }).chainId),
    ),
  ];
}

function withdrawals() {
  return mocks.request.mock.calls.map(([{ params }]) => {
    const [request] = params as [{ calls: [{ data: Hex }] }];
    const { functionName, args } = decodeFunctionData({
      abi: escrowAbi,
      data: request.calls[0].data,
    });
    return { functionName, args };
  });
}

/** A ChannelOpened log of the precompile, for the descriptor `sessionDescriptor` returns. */
function precompileOpenedLog(id: string, blockNumber: bigint) {
  return {
    address: TempoChannel.address,
    args: { ...sessionDescriptor(), channelId: id, deposit: 10_000n },
    blockNumber,
    eventName: "ChannelOpened",
  };
}

/** Precompile reads with a 900s grace period; channels not listed read as cleared. */
function mockPrecompile(channels: Record<string, unknown>) {
  mocks.readContract.mockImplementation(
    async ({ functionName, args }: { functionName: string; args: [string | string[]] }) => {
      if (functionName === "CLOSE_GRACE_PERIOD") return 900n;
      const state = (id: string) => channels[id] ?? precompileState(0n);
      if (functionName === "getChannelStatesBatch") return (args[0] as string[]).map(state);
      if (functionName === "getChannelState") return state(args[0] as string);
      return escrowChannel({ deposit: 0n, payer: zeroAddress });
    },
  );
}

/** The block ranges of each ChannelOpened log query on the precompile, in order. */
function precompileLogRanges() {
  return mocks.getLogs.mock.calls
    .map(([call]) => call as { address: string; fromBlock: bigint; toBlock: bigint })
    .filter((call) => call.address === TempoChannel.address)
    .map((call) => [call.fromBlock, call.toBlock]);
}

/** `value` with every string field lowercased, to compare addresses whatever their checksum case. */
function lowercased(value: object) {
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key,
      typeof field === "string" ? field.toLowerCase() : field,
    ]),
  );
}
