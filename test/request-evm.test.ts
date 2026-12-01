import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";

import { Challenge, Credential } from "mppx";
import { Transport } from "mppx/client";
import { Header as X402Header } from "mppx/x402";
import { FileStore } from "machine-fetch/stores";
import {
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  hashStruct,
  verifyTypedData,
  type Address,
  parseAbi,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  attemptAbandonSeconds,
  listAttempts,
  operationsDirectory,
} from "../src/payment/attempts.js";
import { destinations, namesDestination } from "../src/shared/chains.js";
import { parseRequestArgs } from "../src/request/args.js";
import { crossChainFunding, fundingAccounts } from "../src/request/cross-chain.js";
import { fundingDeadlineSeconds, payEvmAndRetry } from "../src/request/evm-charge.js";
import { evmOffers } from "../src/request/offers.js";
import { runRequest } from "../src/request/run.js";
import {
  ensureRemotePayer,
  loadRemotePayer,
  remotePayersPath,
} from "../src/wallet/remote-payer.js";
import { useTempHome, walletState, writeWalletState } from "./helpers.js";

const exec = promisify(execFile);

const baseUsdc = getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
const tempoUsdc = "0x20c000000000000000000000b9537d11c60e8b50";
const ousd = "0x20c0000000000000000000006a37da5c996874be";
const usdce = "0x20c000000000000000000000b9537d11c60e8b50";
/** Relay's depository on Tempo mainnet, which the CLI pins. */
const depository = "0x4cD00E387622C35bDDB9b4c962C136462338BC31";
const seller = "0x00000000000000000000000000000000000000a1";
const servers: ReturnType<typeof createServer>[] = [];
/** Balances the stub RPC reports, by lowercase `token:owner`. */
const balances = new Map<string, bigint>();
/** Base USDC each transaction the stub RPC knows transferred, by hash: `[recipient, value]`. */
const transfers = new Map<string, [string, bigint]>();

const transferWithAuthorization = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

beforeEach(async () => {
  await useTempHome();
  await writeWalletState(walletState());
  vi.stubEnv("TEMPO_PRIVATE_KEY", "");
  vi.stubEnv("TEMPO_WALLET_NETWORK", "mainnet");
  vi.stubEnv("TEMPO_MAX_SPEND", "");
  vi.stubEnv("TEMPO_FUNDING", "");
  const rpc = await rpcStub();
  vi.stubEnv("TEMPO_RPC_URL", rpc);
  vi.stubEnv("TEMPO_BASE_RPC_URL", rpc);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  balances.clear();
  transfers.clear();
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

async function listen(server: ReturnType<typeof createServer>) {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  return `http://127.0.0.1:${address.port}`;
}

/** The latest block the RPC stub returns, for fee estimation. */
const stubBlock = {
  number: "0x1",
  hash: `0x${"11".repeat(32)}`,
  parentHash: `0x${"00".repeat(32)}`,
  timestamp: "0x1",
  baseFeePerGas: "0x4a817c800",
  gasLimit: "0x1c9c380",
  gasUsed: "0x0",
  miner: "0x0000000000000000000000000000000000000000",
  transactions: [],
};

/** A successful Base receipt whose one log transfers `value` USDC to `recipient`. */
function transferReceipt(hash: string, recipient: string, value: bigint) {
  const word = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
  return {
    blockHash: stubBlock.hash,
    blockNumber: "0x1",
    contractAddress: null,
    cumulativeGasUsed: "0x5208",
    effectiveGasPrice: "0x1",
    from: seller,
    gasUsed: "0x5208",
    logs: [
      {
        address: baseUsdc,
        blockHash: stubBlock.hash,
        blockNumber: "0x1",
        data: `0x${value.toString(16).padStart(64, "0")}`,
        logIndex: "0x0",
        removed: false,
        topics: [
          "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
          word(seller),
          word(recipient),
        ],
        transactionHash: hash,
        transactionIndex: "0x0",
      },
    ],
    logsBloom: `0x${"00".repeat(256)}`,
    status: "0x1",
    to: baseUsdc,
    transactionHash: hash,
    transactionIndex: "0x0",
    type: "0x2",
  };
}

/**
 * A JSON-RPC stub for Tempo and Base: chain IDs, gas and fee estimates, `balanceOf` from
 * `balances` (else 0), and receipts of the USDC `transfers` it knows.
 */
async function rpcStub() {
  return listen(
    createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { id, method, params } = JSON.parse(body) as {
        id: number;
        method: string;
        params: [{ to: string; data: `0x${string}` }];
      };
      let result: unknown;
      if (method === "eth_chainId") result = "0x1079";
      else if (method === "eth_getTransactionReceipt") {
        const hash = String(params[0]);
        const transfer = transfers.get(hash);
        if (transfer) result = transferReceipt(hash, ...transfer);
        else result = null;
      }
      // Gas for a bridge deposit: 200,000 at 20 gwei, Tempo's price unit being attodollars.
      else if (method === "eth_estimateGas") result = "0x30d40";
      else if (method === "eth_maxPriorityFeePerGas") result = "0x0";
      else if (method === "eth_getBlockByNumber") result = stubBlock;
      else if (method === "eth_call" && params[0].data.startsWith("0x70a08231")) {
        const { args } = decodeFunctionData({ abi: erc20Abi, data: params[0].data });
        const owner = String(args?.[0]).toLowerCase();
        result = encodeFunctionResult({
          abi: erc20Abi,
          functionName: "balanceOf",
          result: balances.get(`${params[0].to.toLowerCase()}:${owner}`) ?? 0n,
        });
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          result === undefined
            ? { jsonrpc: "2.0", id, error: { code: -32601, message: "not stubbed" } }
            : { jsonrpc: "2.0", id, result },
        ),
      );
    }),
  );
}

type Accept = Record<string, unknown>;

function x402Accept(overrides: Accept = {}): Accept {
  return {
    scheme: "exact",
    network: "eip155:8453",
    amount: "100000",
    asset: baseUsdc,
    payTo: seller,
    maxTimeoutSeconds: 60,
    extra: { name: "USD Coin", version: "2" },
    ...overrides,
  };
}

function tempoOffer(amount = "100000") {
  return Challenge.serialize(
    Challenge.from({
      id: "tempo",
      realm: "local",
      method: "tempo",
      intent: "charge",
      request: { amount, currency: tempoUsdc, recipient: seller, methodDetails: { chainId: 4217 } },
    }),
  );
}

function evmOffer(overrides: Record<string, unknown> = {}, expires?: string) {
  return Challenge.serialize(
    Challenge.from({
      ...(expires ? { expires } : {}),
      id: "evm",
      realm: "local",
      method: "evm",
      intent: "charge",
      request: {
        amount: "100000",
        currency: baseUsdc,
        recipient: seller,
        methodDetails: { chainId: 8453, decimals: 6, credentialTypes: ["authorization"] },
        ...overrides,
      },
    }),
  );
}

/** A native MPP evm charge that expires at an ISO time. */
const expiringEvmOffer = (expires: string) => evmOffer({}, expires);

/** A paid endpoint offering `x402` accepts and `mpp` WWW-Authenticate offers; records credentials. */
async function service(offers: {
  x402?: Accept[];
  x402Version?: number;
  mpp?: string[];
  /** Headers the paid response carries, such as a settlement receipt. */
  settled?: Record<string, string>;
}) {
  const paid: { header: string; value: string }[] = [];
  let origin = "";
  const server = createServer((req, res) => {
    const signature = req.headers["payment-signature"];
    const authorization = req.headers.authorization;
    if (typeof signature === "string" || typeof authorization === "string") {
      paid.push(
        typeof signature === "string"
          ? { header: "payment-signature", value: signature }
          : { header: "authorization", value: authorization as string },
      );
      res.writeHead(200, offers.settled).end("paid");
      return;
    }
    const headers: Record<string, string> = {};
    if (offers.mpp?.length) headers["www-authenticate"] = offers.mpp.join(", ");
    if (offers.x402)
      headers["payment-required"] = Buffer.from(
        JSON.stringify({
          x402Version: offers.x402Version ?? 2,
          resource: { url: `${origin}/` },
          accepts: offers.x402,
        }),
      ).toString("base64");
    res.writeHead(402, headers).end("Payment Required");
  });
  origin = await listen(server);
  return { url: `${origin}/`, paid };
}

async function run(args: string[], url: string) {
  let stdout = "";
  let stderr = "";
  await runRequest([...args, url], {
    stdout: { write: ((chunk: string) => ((stdout += chunk), true)) as never },
    stderr: { write: ((chunk: string) => ((stderr += chunk), true)) as never },
  });
  return { stdout, stderr };
}

async function remotePayerAddress() {
  return (await ensureRemotePayer(walletState().accounts[0]!.address)).address;
}

function fund(token: string, owner: string, amount: bigint) {
  balances.set(`${token.toLowerCase()}:${owner.toLowerCase()}`, amount);
}

const relayDepositoryAbi = parseAbi([
  "function depositErc20(address depositor, address token, uint256 amount, bytes32 id)",
]);

describe("EVM offers", () => {
  it("pays an x402 Base USDC charge from a funded remote payer with a verifiable authorization", async () => {
    const payer = await remotePayerAddress();
    fund(baseUsdc, payer, 100_000n);
    const endpoint = await service({ x402: [x402Accept()] });

    const meta = join(process.env.HOME!, "meta.json");
    const { stdout, stderr } = await run(["--write-meta", meta], endpoint.url);

    expect(stdout).toBe("paid");
    expect(stderr).toBe("Paid 0.1 USDC\n");
    expect(endpoint.paid).toHaveLength(1);
    expect(endpoint.paid[0]!.header).toBe("payment-signature");
    const payload = X402Header.decodePaymentSignature(endpoint.paid[0]!.value);
    const { authorization, signature } = payload.payload as {
      authorization: Record<string, string>;
      signature: `0x${string}`;
    };
    expect(authorization).toMatchObject({ from: payer, to: getAddress(seller), value: "100000" });
    await expect(
      verifyTypedData({
        address: payer,
        domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: baseUsdc },
        types: transferWithAuthorization,
        primaryType: "TransferWithAuthorization",
        message: {
          from: authorization.from as Address,
          to: authorization.to as Address,
          value: BigInt(authorization.value!),
          validAfter: BigInt(authorization.validAfter!),
          validBefore: BigInt(authorization.validBefore!),
          nonce: authorization.nonce as `0x${string}`,
        },
        signature,
      }),
    ).resolves.toBe(true);
    expect(JSON.parse(await readFile(meta, "utf8")).payment).toMatchObject({
      amount: "0.1",
      token: baseUsdc.toLowerCase(),
      symbol: "USDC",
      payer: payer.toLowerCase(),
      chain_id: 8453,
      network: "base",
    });
  });

  describe("settlement transaction", () => {
    const tx = `0x${"bc".repeat(32)}`;
    const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
    const paidMeta = async (settled: Record<string, string>, offers = { x402: [x402Accept()] }) => {
      const payer = await remotePayerAddress();
      fund(baseUsdc, payer, 100_000n);
      const endpoint = await service({ ...offers, settled });
      const meta = join(process.env.HOME!, "meta.json");
      const { stderr } = await run(["--write-meta", meta], endpoint.url);
      return { stderr, payment: JSON.parse(await readFile(meta, "utf8")).payment };
    };

    it("records the transaction x402's payment-response names", async () => {
      const { stderr, payment } = await paidMeta({
        "payment-response": base64({
          success: true,
          payer: seller,
          transaction: tx,
          network: "eip155:8453",
        }),
      });

      expect(payment.tx_hash).toBe(tx);
      expect(stderr).toBe(`Paid 0.1 USDC · tx ${tx}\n`);
    });

    it.each([
      ["a failed settlement", { success: false, transaction: tx, network: "eip155:8453" }],
      ["another network", { success: true, transaction: tx, network: "eip155:1" }],
      ["a malformed hash", { success: true, transaction: "0x12", network: "eip155:8453" }],
    ])("records no transaction for %s", async (_name, settlement) => {
      const { payment } = await paidMeta({ "payment-response": base64(settlement) });

      expect(payment.tx_hash).toBeNull();
    });

    it("records the transaction an MPP evm receipt names", async () => {
      const receipt = Buffer.from(
        JSON.stringify({ method: "evm", status: "success", reference: tx }),
      ).toString("base64url");
      const { payment } = await paidMeta({ "payment-receipt": receipt }, {
        mpp: [evmOffer()],
      } as never);

      expect(payment.tx_hash).toBe(tx);
    });
  });

  it("pays a native MPP evm charge from the remote payer", async () => {
    const payer = await remotePayerAddress();
    fund(baseUsdc, payer, 100_000n);
    const endpoint = await service({ mpp: [evmOffer()] });

    await run([], endpoint.url);

    expect(endpoint.paid).toHaveLength(1);
    expect(endpoint.paid[0]!.header).toBe("authorization");
    const credential = Credential.deserialize<Record<string, string>>(endpoint.paid[0]!.value);
    expect(credential.payload).toMatchObject({
      type: "authorization",
      from: payer,
      value: "100000",
    });
  });

  it("refuses an unfunded remote payer before signing, naming its address", async () => {
    const payer = await remotePayerAddress();
    fund(baseUsdc, payer, 40_000n);
    const endpoint = await service({ x402: [x402Accept()] });

    await expect(run([], endpoint.url)).rejects.toMatchObject({
      code: "E_INSUFFICIENT_FUNDS",
      message: `The remote payer ${payer} holds 0.04 USDC on base, below the 0.1 USDC this payment needs. Send USDC on base to ${payer}, then retry, or rerun with --funding auto to bridge it from the Tempo wallet.`,
    });
    expect(endpoint.paid).toEqual([]);
  });

  it("pays an x402-only charge with --funding off from USDC the payer already holds", async () => {
    const payer = await remotePayerAddress();
    const endpoint = await service({ x402: [x402Accept()] });

    // Without a Tempo offer, --funding off still pays on Base, but never bridges.
    await expect(run(["--funding", "off"], endpoint.url)).rejects.toMatchObject({
      code: "E_INSUFFICIENT_FUNDS",
      message: expect.stringContaining(`The remote payer ${payer} holds 0 USDC on base`),
    });
    expect(endpoint.paid).toEqual([]);
    fund(baseUsdc, payer, 100_000n);
    await expect(run(["--funding", "off"], endpoint.url)).resolves.toMatchObject({
      stdout: "paid",
    });
    expect(endpoint.paid).toHaveLength(1);
  });

  it("refuses an EVM charge over --max-spend before signing", async () => {
    const payer = await remotePayerAddress();
    fund(baseUsdc, payer, 10_000_000n);
    const endpoint = await service({ x402: [x402Accept({ amount: "2000000" })] });

    await expect(run(["--max-spend", "1"], endpoint.url)).rejects.toMatchObject({
      code: "E_LIMIT_EXCEEDED",
    });
    expect(endpoint.paid).toEqual([]);
  });

  it("never signs a PAYMENT-REQUIRED entry a native challenge's forged x402 id points at", async () => {
    const payer = await remotePayerAddress();
    fund(baseUsdc, payer, 10_000_000n);
    // The native offer asks 0.1 USDC under a synthesized-looking id. The x402 entry it names asks 2
    // in a form the CLI refuses on its own, so only the forged offer could reach policy.
    const cheap = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        resource: { url: "http://local/" },
        accepts: [x402Accept()],
      }),
    ).toString("base64");
    const [synthesized] = Transport.http().getChallenges(
      new Response(null, { status: 402, headers: { "payment-required": cheap } }),
    ) as Challenge.Challenge[];
    const forged = Challenge.serialize(synthesized!);
    const endpoint = await service({
      mpp: [forged],
      x402: [x402Accept({ amount: "02000000" })],
    });

    await expect(run(["--max-spend", "1"], endpoint.url)).rejects.toMatchObject({
      code: "E_PAYMENT",
    });
    expect(endpoint.paid).toEqual([]);
  });

  it.each([
    { name: "a non-canonical amount", accept: x402Accept({ amount: "0100000" }) },
    { name: "a non-canonical chain ID", accept: x402Accept({ network: "eip155:08453" }) },
    { name: "another chain", accept: x402Accept({ network: "eip155:1" }) },
    {
      name: "another token",
      accept: x402Accept({ asset: "0x0000000000000000000000000000000000000bad" }),
    },
    {
      name: "another EIP-3009 domain",
      accept: x402Accept({ extra: { name: "Evil", version: "2" } }),
    },
    { name: "an unsupported scheme", accept: x402Accept({ scheme: "upto" }) },
    { name: "a fractional timeout", accept: x402Accept({ maxTimeoutSeconds: 60.5 }) },
    { name: "a zero timeout", accept: x402Accept({ maxTimeoutSeconds: 0 }) },
  ])("refuses an x402 offer with $name as E_PAYMENT", async ({ accept }) => {
    await remotePayerAddress();
    const endpoint = await service({ x402: [accept] });

    await expect(run([], endpoint.url)).rejects.toMatchObject({ code: "E_PAYMENT" });
    expect(endpoint.paid).toEqual([]);
  });

  it("refuses a split EVM charge before funding it", async () => {
    await remotePayerAddress();
    const endpoint = await service({
      mpp: [
        evmOffer({
          methodDetails: {
            chainId: 8453,
            decimals: 6,
            credentialTypes: ["authorization"],
            splits: [{ amount: "10000", recipient: seller }],
          },
        }),
      ],
    });

    await expect(run(["--funding", "auto"], endpoint.url)).rejects.toMatchObject({
      code: "E_PAYMENT",
    });
    expect(endpoint.paid).toEqual([]);
    expect(await listAttempts()).toEqual([]);
  });

  it.each([
    {
      name: "no authorization credential type",
      mpp: evmOffer({
        methodDetails: { chainId: 8453, decimals: 6 },
      }),
    },
    {
      name: "a permit2 x402 transfer",
      x402: x402Accept({
        extra: { name: "USD Coin", version: "2", assetTransferMethod: "permit2" },
      }),
    },
  ])("refuses an EVM offer with $name before funding it", async ({ mpp, x402 }) => {
    await remotePayerAddress();
    const endpoint = await service(mpp ? { mpp: [mpp] } : { x402: [x402!] });

    await expect(run(["--funding", "auto"], endpoint.url)).rejects.toMatchObject({
      code: "E_PAYMENT",
    });
    expect(endpoint.paid).toEqual([]);
    expect(await listAttempts()).toEqual([]);
  });

  it("refuses to bridge for a challenge that expires before funding could deliver", async () => {
    await relayStub();
    await remotePayerAddress();
    fund(ousd, walletState().accounts[0]!.address, 1_000_000n);
    const endpoint = await service({
      mpp: [evmOffer({}, new Date(Date.now() + 5_000).toISOString())],
    });

    await expect(run(["--funding", "auto"], endpoint.url)).rejects.toMatchObject({
      code: "E_PAYMENT",
      message: expect.stringContaining("expires too soon to bridge funding"),
    });
    expect(endpoint.paid).toEqual([]);
    expect(await listAttempts()).toEqual([]);
  });

  it("pays a challenge expiring soon from USDC the payer already holds, with --funding auto", async () => {
    await relayStub();
    fund(baseUsdc, await remotePayerAddress(), 100_000n);
    fund(ousd, walletState().accounts[0]!.address, 1_000_000n);
    const endpoint = await service({
      mpp: [evmOffer({}, new Date(Date.now() + 5_000).toISOString())],
    });

    await run(["--funding", "auto"], endpoint.url);

    expect(endpoint.paid).toHaveLength(1);
  });

  it("bridges nothing when the payer held the USDC, refusing if it was spent since", async () => {
    const relay = await relayStub();
    const payer = await remotePayerAddress();
    fund(baseUsdc, payer, 100_000n);
    fund(ousd, walletState().accounts[0]!.address, 1_000_000n);
    const endpoint = await service({
      mpp: [evmOffer({}, new Date(Date.now() + 5_000).toISOString())],
    });
    const options = parseRequestArgs(["--funding", "auto", endpoint.url]);
    const [offer] = evmOffers(await fetch(endpoint.url), options).offers;
    const funding = await crossChainFunding(
      offer!,
      payer,
      { url: endpoint.url, init: { method: "GET" } },
      options,
      { write: () => true },
    );
    await funding!.abandon();
    // Another payment spends the USDC after the no-bridge decision.
    vi.spyOn(
      await import("../src/request/cross-chain.js"),
      "crossChainFunding",
    ).mockImplementationOnce(async () => {
      fund(baseUsdc, payer, 0n);
      return funding;
    });

    await expect(run(["--funding", "auto"], endpoint.url)).rejects.toMatchObject({
      code: "E_INSUFFICIENT_FUNDS",
    });
    expect(relay.quotes).toEqual([]);
    expect(endpoint.paid).toEqual([]);
  });

  it("refuses an x402 v1 challenge as E_PAYMENT", async () => {
    const endpoint = await service({ x402: [x402Accept()], x402Version: 1 });

    await expect(run([], endpoint.url)).rejects.toMatchObject({ code: "E_PAYMENT" });
    expect(endpoint.paid).toEqual([]);
  });
});

describe("offer ranking", () => {
  const dual = () => service({ mpp: [tempoOffer()], x402: [x402Accept()] });
  const quote = async (args: string[] = []) =>
    JSON.parse((await run(["--dry-run", ...args], (await dual()).url)).stdout) as {
      method: string;
      chain_id: number;
    };

  it("prefers a Tempo offer in a held token", async () => {
    fund(tempoUsdc, walletState().accounts[0]!.address, 1_000_000n);
    fund(baseUsdc, await remotePayerAddress(), 1_000_000n);
    expect(await quote()).toMatchObject({ method: "tempo", chain_id: 4217 });
  });

  it("prefers a Tempo offer a DEX swap funds over a funded EVM offer", async () => {
    fund(ousd, walletState().accounts[0]!.address, 1_000_000n);
    fund(baseUsdc, await remotePayerAddress(), 1_000_000n);
    expect(await quote()).toMatchObject({ method: "tempo" });
  });

  it("prefers a funded EVM offer when the Tempo offer cannot be paid", async () => {
    fund(baseUsdc, await remotePayerAddress(), 1_000_000n);
    expect(await quote()).toMatchObject({ method: "x402", chain_id: 8453 });
  });

  it("keeps the Tempo offer when neither can be paid", async () => {
    expect(await quote()).toMatchObject({ method: "tempo" });
  });

  it.each([
    { args: ["--payment-network", "base"], method: "x402" },
    { args: ["--payment-network", "tempo"], method: "tempo" },
  ])("follows $args", async ({ args, method }) => {
    fund(tempoUsdc, walletState().accounts[0]!.address, 1_000_000n);
    expect(await quote(args)).toMatchObject({ method });
  });

  it("ignores EVM offers with --funding off", async () => {
    fund(baseUsdc, await remotePayerAddress(), 1_000_000n);
    expect(await quote(["--funding", "off"])).toMatchObject({ method: "tempo" });
  });

  it("pays the named EVM chain with --funding off and --payment-network, never the Tempo offer", async () => {
    fund(tempoUsdc, walletState().accounts[0]!.address, 1_000_000n);
    expect(await quote(["--funding", "off", "--payment-network", "base"])).toMatchObject({
      method: "x402",
      chain_id: 8453,
    });
  });

  it("names a missing --payment-network offer", async () => {
    await expect(quote(["--payment-network", "arbitrum"])).rejects.toMatchObject({
      code: "E_PAYMENT",
      message: "Server did not offer a payable charge on arbitrum",
    });
  });

  it.each([
    { name: "--mach", args: ["--mach", "--max-spend", "1"] },
    { name: "--payment-token", args: ["--payment-token", tempoUsdc] },
    { name: "--payment-intent session", args: ["--payment-intent", "session"] },
  ])("never pays an EVM offer with $name", async ({ args }) => {
    fund(tempoUsdc, walletState().accounts[0]!.address, 1_000_000n);
    fund(baseUsdc, await remotePayerAddress(), 1_000_000n);
    for (const offers of [{ x402: [x402Accept()] }, { mpp: [evmOffer()] }]) {
      const endpoint = await service(offers);
      await expect(run(args, endpoint.url)).rejects.toMatchObject({ code: "E_PAYMENT" });
      await expect(run(["--dry-run", ...args], endpoint.url)).rejects.toMatchObject({
        code: "E_PAYMENT",
      });
      expect(endpoint.paid).toEqual([]);
    }
  });

  it("keeps the Tempo offer with --payment-intent session, which has no session to pay", async () => {
    fund(baseUsdc, await remotePayerAddress(), 1_000_000n);
    await expect(quote(["--payment-intent", "session"])).rejects.toMatchObject({
      code: "E_PAYMENT",
      message: "Server did not offer a compatible payment intent",
    });
  });

  it("refuses --payment-network base with --payment-intent session as a usage error", async () => {
    await expect(
      quote(["--payment-network", "base", "--payment-intent", "session"]),
    ).rejects.toMatchObject({ code: "E_USAGE" });
  });

  it("quotes an EVM offer without creating a remote payer", async () => {
    const endpoint = await service({ x402: [x402Accept()] });
    const output = JSON.parse((await run(["--dry-run"], endpoint.url)).stdout);
    expect(output).toMatchObject({
      method: "x402",
      raw_amount: "100000",
      raw_deposit: null,
      token: baseUsdc.toLowerCase(),
      balance: "0",
      chain_id: 8453,
      network: "base",
      signer: { address: null },
    });
    expect(await loadRemotePayer(walletState().accounts[0]!.address)).toBeUndefined();
  });
});

describe("remote payer", () => {
  it("is stored readable only by the owner, and its key appears in no output", async () => {
    const payer = await remotePayerAddress();
    fund(baseUsdc, payer, 100_000n);
    const endpoint = await service({ x402: [x402Accept()] });
    const file = remotePayersPath();
    const { privateKey } = Object.values(
      (
        JSON.parse(await readFile(file, "utf8")) as {
          payers: Record<string, { privateKey: string }>;
        }
      ).payers,
    )[0]!;

    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const outputs: string[] = [];
    for (const args of [[], ["-j"], ["--format", "json"], ["--format", "toon"], ["--dry-run"]]) {
      const result = await run(args, endpoint.url).catch((error: unknown) => ({
        stdout: String(error),
        stderr: JSON.stringify(error),
      }));
      outputs.push(result.stdout, result.stderr);
    }
    const unfunded = await service({ x402: [x402Accept({ amount: "999999999" })] });
    outputs.push(
      String(await run(["--max-spend", "1000"], unfunded.url).catch((error: unknown) => error)),
    );
    for (const output of outputs) {
      expect(output.toLowerCase()).not.toContain(privateKey.slice(2).toLowerCase());
    }
  });

  it("is created once across concurrent processes", async () => {
    const wallet = walletState().accounts[0]!.address;
    const script = `
      import { ensureRemotePayer } from ${JSON.stringify(join(process.cwd(), "src/wallet/remote-payer.ts"))};
      console.log((await ensureRemotePayer(${JSON.stringify(wallet)})).address);
    `;
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
          env: { ...process.env },
        }),
      ),
    );
    const addresses = new Set(results.map((result) => result.stdout.trim()));
    expect(addresses.size).toBe(1);
    expect((await loadRemotePayer(wallet))?.address).toBe([...addresses][0]);
  });
});

describe("whoami", () => {
  it("shows the remote payer and its USDC once a payment created it", async () => {
    const { currentWhoamiOutput } = await import("../src/commands/whoami.js");
    const wallet = walletState();
    const options = {
      walletAddress: wallet.accounts[0]!.address,
      chain: 4217,
      accessKeys: wallet.accessKeys,
    };
    expect(await currentWhoamiOutput(options)).not.toHaveProperty("remote_payer");

    const payer = await remotePayerAddress();
    fund(baseUsdc, payer, 250_000n);

    expect((await currentWhoamiOutput(options)).remote_payer).toEqual({
      address: payer.toLowerCase(),
      balances: [
        {
          chain_id: 8453,
          network: "base",
          token: baseUsdc.toLowerCase(),
          symbol: "USDC",
          balance: "0.25",
        },
      ],
    });
  });
});

/** Relay's EIP-712 order types for EVM chains: an order's struct hash is its order ID. */
const relayOrderTypes = {
  Order: [
    { name: "version", type: "string" },
    { name: "solverChainId", type: "string" },
    { name: "solver", type: "address" },
    { name: "salt", type: "uint256" },
    { name: "inputs", type: "Input[]" },
    { name: "output", type: "Output" },
    { name: "fees", type: "Fee[]" },
  ],
  Input: [
    { name: "payment", type: "InputPayment" },
    { name: "refunds", type: "InputRefund[]" },
  ],
  InputPayment: [
    { name: "chainId", type: "string" },
    { name: "currency", type: "bytes" },
    { name: "amount", type: "uint256" },
    { name: "weight", type: "uint256" },
  ],
  InputRefund: [
    { name: "chainId", type: "string" },
    { name: "recipient", type: "bytes" },
    { name: "currency", type: "bytes" },
    { name: "minimumAmount", type: "uint256" },
    { name: "deadline", type: "uint32" },
    { name: "extraData", type: "bytes" },
  ],
  Output: [
    { name: "chainId", type: "string" },
    { name: "payments", type: "OutputPayment[]" },
    { name: "deadline", type: "uint32" },
    { name: "calls", type: "bytes[]" },
    { name: "extraData", type: "bytes" },
  ],
  OutputPayment: [
    { name: "recipient", type: "bytes" },
    { name: "currency", type: "bytes" },
    { name: "minimumAmount", type: "uint256" },
    { name: "expectedAmount", type: "uint256" },
  ],
  Fee: [
    { name: "recipientChainId", type: "string" },
    { name: "recipient", type: "bytes" },
    { name: "currencyChainId", type: "string" },
    { name: "currency", type: "bytes" },
    { name: "amount", type: "uint256" },
  ],
} as const;

/** A Relay order paying `amountOut` of `destination` on Base for `amountIn` of `origin` on Tempo. */
function relayOrder(o: {
  user: Address;
  origin: Address;
  recipient: Address;
  destination: Address;
  amountIn: bigint;
  amountOut: bigint;
}) {
  const deadline = Math.floor(Date.now() / 1000) + 600;
  return {
    version: "v1",
    solverChainId: "base",
    solver: seller as Address,
    salt: "1",
    inputs: [
      {
        payment: {
          chainId: "tempo",
          currency: o.origin,
          amount: o.amountIn.toString(),
          weight: "1",
        },
        refunds: [
          {
            chainId: "tempo",
            recipient: o.user,
            currency: o.origin,
            minimumAmount: "0",
            deadline,
            extraData: "0x",
          },
        ],
      },
    ],
    output: {
      chainId: "base",
      payments: [
        {
          recipient: o.recipient,
          currency: o.destination,
          minimumAmount: o.amountOut.toString(),
          expectedAmount: o.amountOut.toString(),
        },
      ],
      deadline,
      calls: [],
      extraData: "0x",
    },
    fees: [],
  } as const;
}

/**
 * A stand-in for Relay's quote API: a contract-deposit quote for the requested exact output, at
 * 0.3% plus 0.001 of the origin token, or `status` when given. Records each quote request, and
 * answers every intent status request with `intent`.
 */
async function relayStub(options: { status?: number } = {}) {
  const quotes: Record<string, string>[] = [];
  /** Runs as each quote request arrives, before it is answered. */
  const stub = {
    quotes,
    onQuote: undefined as (() => void) | undefined,
    intent: { status: "pending" } as Record<string, unknown>,
  };
  const url = await listen(
    createServer(async (req, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      if (req.url === "/chains") {
        res.setHeader("content-type", "application/json");
        return res.end(
          JSON.stringify({
            chains: [
              { id: 4217, protocol: { v2: { chainId: "tempo", depository } } },
              { id: 8453, protocol: { v2: { chainId: "base", depository } } },
            ],
          }),
        );
      }
      if (req.url?.startsWith("/intents/status/v3")) {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify(stub.intent));
      }
      if (req.url !== "/quote/v2") return res.writeHead(404).end();
      const body = JSON.parse(text) as Record<string, string>;
      quotes.push(body);
      stub.onQuote?.();
      if (options.status) return res.writeHead(options.status).end("{}");
      const amountOut = BigInt(body.amount!);
      const amountIn = amountOut + (amountOut * 30n) / 10_000n + 1_000n;
      const requestId = `0x${"ab".repeat(32)}`;
      const order = relayOrder({
        user: body.user as Address,
        origin: body.originCurrency as Address,
        recipient: body.recipient as Address,
        destination: body.destinationCurrency as Address,
        amountIn,
        amountOut,
      });
      const orderId = hashStruct({
        types: relayOrderTypes,
        primaryType: "Order",
        data: order as never,
      });
      const tx = (to: string, data: string) => ({
        chainId: 4217,
        from: body.user,
        to,
        value: "0",
        data,
      });
      const step = (id: string, data: ReturnType<typeof tx>) => ({
        id,
        kind: "transaction",
        requestId,
        items: [{ status: "incomplete", data }],
      });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          details: {
            sender: body.user,
            recipient: body.recipient,
            currencyIn: {
              amount: amountIn.toString(),
              currency: { chainId: 4217, address: body.originCurrency },
            },
            currencyOut: {
              amount: amountOut.toString(),
              currency: { chainId: 8453, address: body.destinationCurrency },
            },
          },
          protocol: {
            v2: { orderId, orderData: order, paymentDetails: { chainId: "tempo", depository } },
          },
          steps: [
            step(
              "approve",
              tx(
                body.originCurrency!,
                encodeFunctionData({
                  abi: erc20Abi,
                  functionName: "approve",
                  args: [depository, amountIn],
                }),
              ),
            ),
            step(
              "deposit",
              tx(
                depository,
                encodeFunctionData({
                  abi: relayDepositoryAbi,
                  functionName: "depositErc20",
                  args: [body.user as Address, body.originCurrency as Address, amountIn, orderId],
                }),
              ),
            ),
          ],
        }),
      );
    }),
  );
  vi.stubEnv("TEMPO_RELAY_URL", url);
  return stub;
}

describe("funding without a bridge route", () => {
  // Testnet has no Relay or Stargate route by default.
  const options = { funding: "auto", network: "testnet" } as never;
  const offer = () =>
    ({
      destination: { ...destinations(42431)[0]!, rpcUrl: process.env.TEMPO_RPC_URL! },
      requirement: { amount: 100_000n },
    }) as never;
  const payer = "0x00000000000000000000000000000000000000b2";
  const request = { url: "https://api.example.com/", init: {} } as never;

  it("lets a payer that already holds the USDC pay, and refuses only a shortfall", async () => {
    const usdc = destinations(42431)[0]!.usdc.address;
    fund(usdc, payer, 40_000n);
    await expect(
      crossChainFunding(offer(), payer, request, options, process.stderr),
    ).rejects.toMatchObject({
      code: "E_PAYMENT",
      message: expect.stringContaining("Cross-chain funding is unavailable on testnet"),
    });
    fund(usdc, payer, 100_000n);
    await expect(
      crossChainFunding(offer(), payer, request, options, process.stderr),
    ).resolves.toBeUndefined();
    expect(await listAttempts()).toEqual([]);
  });
});

describe("an EVM charge's funding", () => {
  const silent = { write: () => true };
  const wallet = () => walletState().accounts[0]!.address;
  /** The endpoint's EVM offer, parsed as `tempo request <args> <url>` would. */
  const evmOffer = async (args: string[] = []) => {
    const endpoint = await service({ x402: [x402Accept()] });
    const options = parseRequestArgs([...args, endpoint.url]);
    const [offer] = evmOffers(await fetch(endpoint.url), options).offers;
    return { endpoint, options, offer: offer! };
  };
  const timedOut = () =>
    AbortSignal.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));

  afterEach(() => {
    vi.useRealTimers();
  });

  it("signs and sends nothing once --timeout ran out", async () => {
    fund(baseUsdc, await remotePayerAddress(), 100_000n);
    const { endpoint, options, offer } = await evmOffer();

    await expect(
      payEvmAndRetry(
        offer,
        { url: endpoint.url, init: { method: "GET", signal: timedOut() } },
        options,
        silent,
      ),
    ).rejects.toMatchObject({
      code: "E_NETWORK",
      message: expect.stringContaining("timed out (--timeout) before the payment was sent"),
    });
    expect(endpoint.paid).toEqual([]);
  });

  it("keeps the funding attempt when --timeout runs out during cross-chain funding", async () => {
    await relayStub();
    await remotePayerAddress();
    fund(ousd, wallet(), 1_000_000n);
    const { endpoint, options, offer } = await evmOffer(["--funding", "auto"]);

    const error = await payEvmAndRetry(
      offer,
      { url: endpoint.url, init: { method: "GET", signal: timedOut() } },
      options,
      silent,
    ).catch((caught: unknown) => caught);

    const [attempt] = await listAttempts();
    expect(attempt).toBeDefined();
    expect(error).toMatchObject({
      code: "E_NETWORK",
      message: expect.stringContaining(`wallet funding recover ${attempt!.attemptId}`),
    });
    expect(endpoint.paid).toEqual([]);
  });

  it("funds from a later source token when the first cannot cover the bridge's quote", async () => {
    const relay = await relayStub();
    await remotePayerAddress();
    // USDC.e holds the 0.1 USDC shortfall, but not the stub's 0.3% + 0.001 quote.
    fund(usdce, wallet(), 101_100n);
    fund(ousd, wallet(), 1_000_000n);
    const { endpoint, options, offer } = await evmOffer(["--funding", "auto"]);

    await payEvmAndRetry(
      offer,
      { url: endpoint.url, init: { method: "GET", signal: AbortSignal.timeout(5_000) } },
      options,
      silent,
    ).catch(() => undefined);

    expect(relay.quotes.map((quote) => quote.originCurrency!.toLowerCase())).toEqual([usdce, ousd]);
  });

  it("starts no later source token's bridge once the challenge expires too soon for it", async () => {
    const relay = await relayStub();
    await remotePayerAddress();
    fund(usdce, wallet(), 101_100n);
    fund(ousd, wallet(), 1_000_000n);
    const endpoint = await service({
      mpp: [expiringEvmOffer(new Date(Date.now() + 60_000).toISOString())],
    });
    const options = parseRequestArgs(["--funding", "auto", endpoint.url]);
    const [offer] = evmOffers(await fetch(endpoint.url), options).offers;
    // Quoting USDC.e uses up the time left before the expiry, less the margin to sign.
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const quote = relay.onQuote;
    relay.onQuote = () => {
      vi.setSystemTime(Date.now() + 50_000);
      relay.onQuote = quote;
    };

    await expect(
      payEvmAndRetry(offer!, { url: endpoint.url, init: { method: "GET" } }, options, silent),
    ).rejects.toMatchObject({ code: "E_INSUFFICIENT_FUNDS" });
    expect(relay.quotes.map((entry) => entry.originCurrency!.toLowerCase())).toEqual([usdce]);
    expect(endpoint.paid).toEqual([]);
  });

  it("leaves a shared attempt a concurrent run may still claim, until it is abandoned", async () => {
    await relayStub();
    const payer = await remotePayerAddress();
    fund(ousd, wallet(), 1_000_000n);
    const { endpoint, options, offer } = await evmOffer(["--funding", "auto"]);
    const request = { url: endpoint.url, init: { method: "GET" } };

    const first = await crossChainFunding(offer, payer, request, options, silent);
    const second = await crossChainFunding(offer, payer, request, options, silent);
    expect(second!.attemptId).toBe(first!.attemptId);

    await first!.abandon();
    expect(await listAttempts()).toHaveLength(1);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + (attemptAbandonSeconds + 1) * 1000);
    await second!.abandon();
    expect(await listAttempts()).toEqual([]);
  });

  it("bounds a bridge's deadline by the challenge's expiry, keeping time to sign", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(fundingDeadlineSeconds(undefined, now)).toBeUndefined();
    expect(fundingDeadlineSeconds("2026-01-01T00:01:00Z", now)).toBe(45);
    expect(fundingDeadlineSeconds("2026-01-01T01:00:00Z", now)).toBe(300);
    expect(fundingDeadlineSeconds("2026-01-01T00:00:10Z", now)).toBeLessThan(1);
  });

  /**
   * Starts funding a payment to another endpoint and saves its operation, submitted through
   * `route` to bridge `amountOut` of the payment's 0.1 USDC, as a run still in flight would have.
   */
  async function earlierBridge(payer: Address, amountOut: bigint, route = "unreachable") {
    const other = await evmOffer(["--funding", "auto"]);
    const request = { url: other.endpoint.url, init: { method: "GET" } };
    const pending = await crossChainFunding(other.offer, payer, request, other.options, silent);
    const id = pending!.attemptId;
    await FileStore.create({ directory: operationsDirectory() }).claim({
      id,
      route,
      requirementKey: "key",
      reference: `0x${"cd".repeat(32)}`,
      request: {
        ...fundingAccounts(4217, wallet() as Address, ousd, other.offer.destination, payer),
        amountOut,
        deadlineAt: Date.now() + 300_000,
        maxSlippageBps: 50,
        operationId: id,
      },
      quote: {
        amountIn: amountOut,
        amountOut,
        minAmountOut: amountOut,
        expiresAt: 0,
        reference: "quote",
      },
    });
    return {
      id,
      rerun: () => crossChainFunding(other.offer, payer, request, other.options, silent),
    };
  }

  it("keeps refusing a retry while another bridge to the same payer is in flight", async () => {
    await relayStub();
    const payer = await remotePayerAddress();
    fund(ousd, wallet(), 1_000_000n);
    // Its bridge was submitted, through a route this run cannot ask, so it may still deliver.
    await earlierBridge(payer, 100_000n);

    const { endpoint, options, offer } = await evmOffer(["--funding", "auto"]);
    const request = { url: endpoint.url, init: { method: "GET" } };
    for (let run = 0; run < 2; run++)
      await expect(crossChainFunding(offer, payer, request, options, silent)).rejects.toMatchObject(
        { code: "E_PAYMENT_OUTCOME_UNKNOWN" },
      );

    // That bridge delivers all its payment needs, so a payment the payer can already cover goes on.
    fund(baseUsdc, payer, offer.requirement.amount);
    await expect(crossChainFunding(offer, payer, request, options, silent)).resolves.toMatchObject({
      bridges: false,
    });
  });

  it("refuses a covered payment that would spend USDC a bridge in flight was sized to top up", async () => {
    await relayStub();
    const payer = await remotePayerAddress();
    fund(ousd, wallet(), 1_000_000n);
    // The earlier payment held 0.04 USDC and bridges the other 0.06.
    await earlierBridge(payer, 60_000n);
    const { endpoint, options, offer } = await evmOffer(["--funding", "auto"]);
    const request = { url: endpoint.url, init: { method: "GET" } };

    fund(baseUsdc, payer, offer.requirement.amount);
    await expect(crossChainFunding(offer, payer, request, options, silent)).rejects.toMatchObject({
      code: "E_PAYMENT_OUTCOME_UNKNOWN",
    });

    fund(baseUsdc, payer, offer.requirement.amount + 40_000n);
    await expect(crossChainFunding(offer, payer, request, options, silent)).resolves.toMatchObject({
      bridges: false,
    });
  });

  it("forgets a completed earlier bridge a covered payment spends, so its rerun bridges again", async () => {
    const relay = await relayStub();
    const payer = await remotePayerAddress();
    fund(ousd, wallet(), 1_000_000n);
    const fill = `0x${"de".repeat(32)}`;
    const earlier = await earlierBridge(payer, 100_000n, "relay");
    // Its bridge delivered, but its run stopped before paying.
    relay.intent = { status: "success", txHashes: [fill] };
    transfers.set(fill, [payer, 100_000n]);
    fund(baseUsdc, payer, 100_000n);

    const { endpoint, options, offer } = await evmOffer(["--funding", "auto"]);
    const covered = await crossChainFunding(
      offer,
      payer,
      { url: endpoint.url, init: { method: "GET" } },
      options,
      silent,
    );
    expect(covered).toMatchObject({ bridges: false });
    await covered!.settled();
    expect(await listAttempts()).toEqual([]);

    // The covered payment spent the delivered USDC, so the rerun starts a bridge of its own.
    fund(baseUsdc, payer, 0n);
    const rerun = await earlier.rerun();
    expect(rerun!.attemptId).not.toBe(earlier.id);
    expect(rerun).toMatchObject({ bridges: true });
  });
});

describe("bridged dry run", () => {
  const wallet = () => walletState().accounts[0]!.address;
  const quote = async (args: string[] = []) => {
    const endpoint = await service({ x402: [x402Accept()] });
    const result = await run(["--dry-run", "--funding", "auto", ...args], endpoint.url);
    return { ...JSON.parse(result.stdout), stderr: result.stderr };
  };

  it("quotes the bridge a payment would take for the payer's shortfall, without saving or signing", async () => {
    const relay = await relayStub();
    const payer = await remotePayerAddress();
    fund(ousd, wallet(), 1_000_000n);
    fund(baseUsdc, payer, 30_000n);

    const output = await quote();

    expect(output).toMatchObject({
      method: "x402",
      amount: "0.1",
      balance: "0.03",
      signer: { address: payer.toLowerCase() },
      funding: {
        route: "relay",
        inputs: [ousd],
        shortfall: "0.07",
        raw_shortfall: "70000",
        source_token: ousd,
        source_symbol: "OUSD",
        amount_in: "0.07121",
        raw_amount_in: "71210",
        fee: "0.00121",
        gas: "0.0096",
        total: "0.08081",
        max_funding_spend: "10.6",
        within_funding_budget: true,
        quotes: [
          {
            route: "relay",
            amount_in: "0.07121",
            fee: "0.00121",
            gas: "0.0096",
            total: "0.08081",
            within_funding_budget: true,
            reason: null,
          },
        ],
      },
    });
    expect(output.funding).not.toHaveProperty("reason");
    expect(relay.quotes).toEqual([
      expect.objectContaining({
        amount: "70000",
        originCurrency: getAddress(ousd),
        recipient: payer,
        user: wallet(),
        tradeType: "EXACT_OUTPUT",
      }),
    ]);
    expect(output.stderr).toBe("");
    expect(await listAttempts()).toEqual([]);
    await expect(stat(operationsDirectory())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports whether --max-funding-spend covers the bridge", async () => {
    await relayStub();
    fund(ousd, wallet(), 1_000_000n);

    expect(await quote(["--max-funding-spend", "0.11"])).toMatchObject({
      funding: { total: "0.1109", max_funding_spend: "0.11", within_funding_budget: false },
    });
    expect(await quote(["--max-funding-spend", "0.1109"])).toMatchObject({
      funding: { route: "relay", within_funding_budget: true },
    });
  });

  it("quotes a wallet without a remote payer to its own address and creates none", async () => {
    const relay = await relayStub();
    fund(ousd, wallet(), 1_000_000n);

    expect(await quote()).toMatchObject({
      balance: "0",
      signer: { address: null },
      funding: { route: "relay", shortfall: "0.1", amount_in: "0.1013" },
    });
    expect(relay.quotes[0]).toMatchObject({ recipient: wallet(), user: wallet() });
    expect(await loadRemotePayer(wallet())).toBeUndefined();
  });

  it("lists each route's quote or why it declined, choosing the one that quoted", async () => {
    await relayStub();
    // Stargate bridges USDC.e, the preferred source; the stub RPC answers none of its reads.
    fund(usdce, wallet(), 1_000_000n);
    fund(ousd, wallet(), 1_000_000n);

    const { funding } = await quote();

    expect(funding).toMatchObject({
      route: "relay",
      inputs: [usdce],
      source_symbol: "USDC.e",
      quotes: [
        { route: "relay", amount_in: "0.1013", reason: null },
        {
          route: "stargate",
          amount_in: null,
          within_funding_budget: null,
          reason: expect.any(String),
        },
      ],
    });
    expect(funding.quotes[1].reason.length).toBeGreaterThan(0);
  });

  it("names why no route can fund the payment", async () => {
    await relayStub({ status: 500 });
    fund(ousd, wallet(), 1_000_000n);

    expect(await quote()).toMatchObject({
      funding: {
        route: null,
        inputs: [ousd],
        amount_in: null,
        within_funding_budget: null,
        reason: "No trusted cross-chain route can fund the payment",
        quotes: [{ route: "relay", reason: expect.stringContaining("HTTP 500") }],
      },
    });
  });

  it("names a wallet whose tokens cannot cover the shortfall, quoting nothing", async () => {
    const relay = await relayStub();
    fund(ousd, wallet(), 50_000n);

    expect(await quote()).toMatchObject({
      funding: {
        route: null,
        inputs: [],
        shortfall: "0.1",
        quotes: [],
        reason: "Bridging 0.1 USDC to base needs more than the wallet holds (0 USDC.e, 0.05 OUSD)",
      },
    });
    expect(relay.quotes).toHaveLength(0);
  });

  it("previews no bridge when the payer holds the USDC, or without --funding auto", async () => {
    const relay = await relayStub();
    fund(ousd, wallet(), 1_000_000n);
    const endpoint = await service({ x402: [x402Accept()] });

    const off = JSON.parse((await run(["--dry-run"], endpoint.url)).stdout);
    fund(baseUsdc, await remotePayerAddress(), 100_000n);
    const held = await quote();

    expect(off).not.toHaveProperty("funding");
    expect(held).not.toHaveProperty("funding");
    expect(relay.quotes).toHaveLength(0);
  });
});

describe("--payment-network names", () => {
  it.each([
    { tempoChainId: 4217, name: "base", names: true },
    { tempoChainId: 42431, name: "base", names: true },
    { tempoChainId: 42431, name: "base-sepolia", names: true },
    { tempoChainId: 4217, name: "base-sepolia", names: false },
    { tempoChainId: 42431, name: "arbitrum", names: false },
  ])("$name names the Base of $tempoChainId: $names", ({ tempoChainId, name, names }) => {
    expect(namesDestination(destinations(tempoChainId)[0]!, name)).toBe(names);
  });
});
