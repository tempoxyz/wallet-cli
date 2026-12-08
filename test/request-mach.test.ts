import { createServer } from "node:http";
import { Errors } from "incur";
import { Challenge, Credential } from "mppx";
import { machineTokenDeployments } from "mppx/tempo";
import {
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  ExecutionRevertedError,
  InternalRpcError,
  InvalidInputRpcError,
  LimitExceededRpcError,
  parseAbi,
  TimeoutError,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  call,
  prepareTransactionRequest,
  readContract,
  sendTransactionSync,
  signTransaction,
} from "viem/actions";
import { Abis, Actions } from "viem/tempo";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseRequestArgs } from "../src/request/args.js";
import { preparePaymentChallenge } from "../src/request/challenge.js";
import { runRequest } from "../src/request/run.js";
import { transferMach } from "../src/commands/transfer/mach.js";
import { moderatoToken, usdcToken } from "../src/shared/constants.js";
import { CtaError } from "../src/cli/incur-compat.js";
import {
  testAccessKey,
  ousdToken,
  unlistedToken,
  useTempHome,
  walletState,
  writeWalletState,
} from "./helpers.js";

vi.mock("viem/actions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem/actions")>();
  return {
    ...actual,
    readContract: vi.fn(),
    call: vi.fn(),
    prepareTransactionRequest: vi.fn(),
    signTransaction: vi.fn(),
    sendTransactionSync: vi.fn(),
  };
});
vi.mock("viem/tempo", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem/tempo")>();
  return {
    ...actual,
    Actions: {
      ...actual.Actions,
      token: {
        ...actual.Actions.token,
        getBalance: Object.assign(
          vi.fn().mockResolvedValue({ amount: 1_000_000n }),
          actual.Actions.token.getBalance,
        ),
        getMetadata: vi.fn(),
      },
      fee: { ...actual.Actions.fee, getUserToken: vi.fn().mockResolvedValue(undefined) },
    },
  };
});

const deployment = machineTokenDeployments[4217];
const notAccepted = (host: string, retry = "Retry without --payment-token MACH.") =>
  `${host} doesn't accept MACH. ${retry}`;
const transferRetry =
  "Pay it without MACH through 'tempo request <url>' to the service's URL, without --mach.";
const recipient = "0x1111111111111111111111111111111111111111";
const hash = `0x${"a".repeat(64)}`;
const servers: ReturnType<typeof createServer>[] = [];

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("Unexpected external request in MACH test");
    }),
  );
  vi.stubEnv("TEMPO_PRIVATE_KEY", `0x${"1".repeat(64)}`);
  vi.stubEnv("TEMPO_MAX_SPEND", "");
  vi.stubEnv("TEMPO_WALLET_NETWORK", "mainnet");
  vi.mocked(readContract).mockResolvedValue(1_000_000n);
  vi.mocked(call).mockResolvedValue({ data: "0x" });
  vi.mocked(prepareTransactionRequest).mockImplementation(
    async (_client, parameters) => ({ ...parameters, gas: 10_000n }) as never,
  );
  vi.mocked(signTransaction).mockResolvedValue("0x021234");
  vi.mocked(sendTransactionSync).mockResolvedValue({ transactionHash: hash } as never);
  // An unlisted token's metadata is read on chain; these tests have no RPC.
  vi.mocked(Actions.token.getMetadata).mockRejectedValue(new Error("no RPC in MACH tests"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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

function offer(
  requestOverrides: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
) {
  return Challenge.from({
    id: "mach-offer",
    realm: "local",
    method: "tempo",
    intent: "charge",
    request: {
      amount: "15000",
      currency: usdcToken,
      recipient,
      methodDetails: { chainId: 4217, machineTokenEnabled: true },
      ...requestOverrides,
    },
    ...overrides,
  });
}
function validate(challenges = [offer()], flags: string[] = []) {
  const options = parseRequestArgs([
    "--payment-token",
    "MACH",
    "--max-spend",
    "0.015",
    ...flags,
    "https://example.com",
  ]);
  return preparePaymentChallenge(
    new Response(null, {
      status: 402,
      headers: {
        "www-authenticate": challenges
          .map((challenge) => Challenge.serialize(challenge))
          .join(", "),
        "payment-required": "untrusted-alternative",
      },
    }),
    options,
    options.url,
  );
}
async function server(challenges = [offer()], sessionByDefault = false) {
  const paid: string[] = [];
  const service = createServer((request, response) => {
    if (request.headers.authorization) {
      paid.push(request.headers.authorization);
      response.end("paid");
    } else {
      const offered =
        sessionByDefault && request.headers["accept-payment"] !== "tempo/charge"
          ? [offer({}, { intent: "session" })]
          : challenges;
      response.writeHead(402, {
        "www-authenticate": offered.map((challenge) => Challenge.serialize(challenge)).join(", "),
        "payment-required": "untrusted-alternative",
      });
      response.end("payment required");
    }
  });
  servers.push(service);
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const address = service.address();
  if (!address || typeof address === "string") throw new Error("Expected address");
  return { paid, url: `http://127.0.0.1:${address.port}` };
}

it.each(["mach", "MACH", deployment.token])("accepts explicit MACH selection %s", (token) => {
  const options = parseRequestArgs(["--payment-token", token, "https://example.com"]);
  expect(options.paymentToken).toBe(token.toLowerCase() === "mach" ? "MACH" : token.toLowerCase());
});
it("accepts the concise MACH flag and rejects conflicting selectors", () => {
  expect(parseRequestArgs(["--mach", "https://example.com"]).paymentToken).toBe("MACH");
  for (const flags of [
    ["--mach", "--payment-token", usdcToken],
    ["--payment-token", usdcToken, "--mach"],
  ])
    expect(() => parseRequestArgs([...flags, "https://example.com"])).toThrow("conflicts");
});
it.each([
  ["--mach", "--payment-intent", "charge"],
  ["--mach"],
  ["--payment-token", "MACH"],
  ["--payment-token", deployment.token],
])("negotiates a MACH charge from a session-default server with %j", async (...flags) => {
  const selected = offer();
  const service = await server([selected], true);
  const chunks: string[] = [];
  await runRequest([...flags, "--max-spend", "0.015", service.url], {
    stdout: {
      write(chunk) {
        chunks.push(String(chunk));
        return true;
      },
    },
  });
  expect(chunks.join("")).toBe("paid");
  expect(service.paid).toHaveLength(1);
  expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(selected);
});
it("requires a budget before explicit MACH payment, but allows inspection", () => {
  const options = parseRequestArgs(["--mach", "https://example.com"]);
  const response = new Response(null, {
    status: 402,
    headers: { "www-authenticate": Challenge.serialize(offer()) },
  });
  expect(() => preparePaymentChallenge(response, options, options.url)).toThrow(
    "require --max-spend",
  );
  expect(() =>
    preparePaymentChallenge(response, { ...options, dryRun: true }, options.url),
  ).not.toThrow();
  expect(signTransaction).not.toHaveBeenCalled();
});
it("accepts MACH session selection", () => {
  expect(
    parseRequestArgs(["--mach", "--payment-intent", "session", "https://example.com"]),
  ).toMatchObject({ paymentToken: "MACH", paymentIntent: "session" });
});
it("selects one exact capped MACH-enabled settlement offer without changing its signed request", () => {
  const selected = offer();
  const { challenge, response } = validate([
    offer({}, { intent: "session", id: "session" }),
    selected,
    offer({ amount: "999999" }, { id: "expensive" }),
  ]);
  expect(challenge).toEqual(selected);
  expect(Challenge.deserializeList(response.headers.get("www-authenticate")!)).toEqual([selected]);
  expect(challenge.request.currency).toBe(usdcToken);
});
it.each([
  ["cap", { amount: "15001" }, {}, "max spend exceeded"],
  ["malformed amount", { amount: "-1" }, {}, "valid amount"],
  [
    "chain",
    { methodDetails: { chainId: 42431, machineTokenEnabled: true } },
    {},
    "network mismatch",
  ],
  ["recipient", { recipient: "invalid" }, {}, "valid recipient"],
  ["direct MACH", { currency: deployment.token }, {}, "cannot be advertised"],
  ["expired", {}, { expires: "2000-01-01T00:00:00Z" }, "expired"],
  [
    "split",
    {
      methodDetails: {
        chainId: 4217,
        machineTokenEnabled: true,
        splits: [{ amount: "1", recipient }],
      },
    },
    {},
    "split charge",
  ],
  ["disabled MACH", { methodDetails: { chainId: 4217 } }, {}, notAccepted("example.com")],
] as const)("rejects %s before signing", (_name, request, fields, error) => {
  expect(() => validate([offer(request, fields)])).toThrow(error);
  expect(prepareTransactionRequest).not.toHaveBeenCalled();
  expect(sendTransactionSync).not.toHaveBeenCalled();
});
it("runs the actual SDK MACH route and sends only the validated credential", async () => {
  const selected = offer();
  const service = await server([selected, offer({ amount: "999999" }, { id: "expensive" })]);
  const chunks: string[] = [];
  await runRequest(["--mach", "--max-spend", "0.015", service.url], {
    stdout: {
      write(chunk) {
        chunks.push(String(chunk));
        return true;
      },
    },
  });
  expect(chunks.join("")).toBe("paid");
  expect(service.paid).toHaveLength(1);
  expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(selected);
  const parameters = vi.mocked(prepareTransactionRequest).mock.calls[0]![1] as unknown as {
    calls: { to: string; data: `0x${string}` }[];
  };
  const calls = parameters.calls!;
  expect(calls.map((item) => item.to)).toEqual([deployment.token, deployment.swap]);
  expect(decodeFunctionData({ abi: Abis.tip20, data: calls[0]!.data! })).toMatchObject({
    functionName: "approve",
    args: [deployment.swap, 15000n],
  });
  const swap = decodeFunctionData({
    abi: parseAbi([
      "function swapTo(address inputToken,uint256 amount,address targetToken,address recipient,bytes32 memo)",
    ]),
    data: calls[1]!.data!,
  });
  expect(swap.args.slice(0, 4)).toEqual([
    deployment.token,
    15000n,
    expect.stringMatching(new RegExp(`^${usdcToken}$`, "i")),
    recipient,
  ]);
  expect(signTransaction).toHaveBeenCalledOnce();
  expect(sendTransactionSync).not.toHaveBeenCalled();
});

it("pays a charge's server memo on its transfer instead of the attribution memo", async () => {
  const memo = `0x${"ab".repeat(32)}` as const;
  const selected = offer({ methodDetails: { chainId: 4217, memo } });
  const service = await server([selected]);

  await runRequest(["--max-spend", "0.015", service.url], { stdout: { write: () => true } });

  expect(service.paid).toHaveLength(1);
  const parameters = vi.mocked(prepareTransactionRequest).mock.calls[0]![1] as unknown as {
    calls: { to: string; data: `0x${string}` }[];
  };
  expect(parameters.calls).toHaveLength(1);
  expect(decodeFunctionData({ abi: Abis.tip20, data: parameters.calls[0]!.data })).toMatchObject({
    functionName: "transferWithMemo",
    args: [recipient, 15000n, memo],
  });
});

describe("a MACH route that does not simulate for the first offer's currency", () => {
  const swapAbi = parseAbi([
    "function swapTo(address inputToken,uint256 amount,address targetToken,address recipient,bytes32 memo)",
  ]);
  /** Fails every route simulation that swaps MACH into one of `dry`, as an empty DEX book does. */
  /** Books for `dry` that cannot fill a swap of more than `depth` (none by default). */
  function emptyBooks(...dry: string[]) {
    thinBooks(0n, ...dry);
  }
  function thinBooks(depth: bigint, ...dry: string[]) {
    vi.mocked(call).mockImplementation(async (_client, parameters) => {
      const calls = (parameters as { calls?: { data: `0x${string}` }[] }).calls;
      const swap = calls?.[1] && decodeFunctionData({ abi: swapAbi, data: calls[1].data });
      const target = String(swap?.args[2] ?? "").toLowerCase();
      const amount = BigInt(swap?.args[1] ?? 0n);
      if (dry.some((token) => token.toLowerCase() === target) && amount > depth)
        throw new Error("InsufficientLiquidity()");
      return { data: "0x" };
    });
  }
  /** The currency each simulated MACH route swapped into, in order. */
  function simulatedTargets() {
    return vi.mocked(call).mock.calls.map(([, parameters]) => {
      const data = (parameters as { calls: { data: `0x${string}` }[] }).calls[1]!.data;
      return String(decodeFunctionData({ abi: swapAbi, data }).args[2]).toLowerCase();
    });
  }
  const first = offer({ currency: ousdToken }, { id: "first" });
  const second = offer({}, { id: "second" });

  it("pays the next machine-enabled offer in another currency", async () => {
    emptyBooks(ousdToken);
    const service = await server([first, second]);

    await runRequest(["--mach", "--max-spend", "0.015", service.url], {
      stdout: { write: () => true },
    });

    expect(service.paid).toHaveLength(1);
    expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(second);
    expect(signTransaction).toHaveBeenCalledOnce();
  });

  it("skips an offer in a currency whose route already failed at that amount", async () => {
    emptyBooks(ousdToken);
    const sameCurrency = offer({ currency: ousdToken }, { id: "same" });
    const service = await server([first, sameCurrency, second]);

    await runRequest(["--mach", "--max-spend", "0.015", service.url], {
      stdout: { write: () => true },
    });

    expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(second);
    // The first offer's route is simulated by the SDK and re-checked once; the same-currency
    // offer is never simulated.
    expect(simulatedTargets().filter((target) => target === ousdToken.toLowerCase())).toHaveLength(
      2,
    );
  });

  it("tries a cheaper offer in a currency whose route failed at a larger amount", async () => {
    thinBooks(14_000n, ousdToken);
    const cheaper = offer({ currency: ousdToken, amount: "14000" }, { id: "cheaper" });
    const service = await server([first, cheaper, second]);

    await runRequest(["--mach", "--max-spend", "0.015", service.url], {
      stdout: { write: () => true },
    });

    expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(cheaper);
  });

  it.each([
    ["a larger amount", { amount: "15001" }],
    ["another recipient", { recipient: "0x2222222222222222222222222222222222222222" }],
  ])("does not fall through to an offer for %s than the first", async (_name, request) => {
    emptyBooks(ousdToken);
    const service = await server([first, offer(request, { id: "other" })]);

    const error = await runRequest(["--mach", "--max-spend", "0.02", service.url]).catch(
      (value: unknown) => value,
    );

    expect(error).toMatchObject({ message: expect.stringContaining("could not be simulated") });
    expect(service.paid).toEqual([]);
  });

  it("skips a push-only offer for a later one the CLI can pay", async () => {
    emptyBooks(ousdToken);
    const pushOnly = offer(
      {
        currency: moderatoToken,
        methodDetails: { chainId: 4217, machineTokenEnabled: true, supportedModes: ["push"] },
      },
      { id: "push-only" },
    );
    const service = await server([first, pushOnly, second]);

    await runRequest(["--mach", "--max-spend", "0.015", service.url], {
      stdout: { write: () => true },
    });

    expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(second);
  });

  it("reports the first offer's failure, without signing, when no route simulates", async () => {
    emptyBooks(ousdToken, usdcToken);
    const cheaper = offer({ amount: "14000" }, { id: "cheaper" });
    const service = await server([first, cheaper]);

    const error = await runRequest(["--mach", "--max-spend", "0.015", service.url]).catch(
      (value: unknown) => value,
    );

    // The second offer was tried, but the error is the first offer's, for its 0.015 MACH.
    expect(simulatedTargets()).toContain(usdcToken.toLowerCase());
    expect(error).toMatchObject({
      code: "E_PAYMENT",
      message: expect.stringContaining("swap route for 0.015 MACH could not be simulated"),
    });
    expect(service.paid).toEqual([]);
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it("tries at most three offers", async () => {
    // Every listed USD token's book is dry; the cheaper OUSD offer would be a fourth try.
    const currencies = [ousdToken, moderatoToken, usdcToken];
    emptyBooks(...currencies);
    const offers = [
      ...currencies.map((currency, index) => offer({ currency }, { id: `dry-${index}` })),
      offer({ currency: ousdToken, amount: "14000" }, { id: "cheaper" }),
    ];
    const service = await server(offers);

    const error = await runRequest(["--mach", "--max-spend", "0.015", service.url]).catch(
      (value: unknown) => value,
    );

    expect(error).toMatchObject({ message: expect.stringContaining("could not be simulated") });
    expect(service.paid).toEqual([]);
    const routes = vi.mocked(call).mock.calls.map(([, parameters]) => {
      const data = (parameters as { calls: { data: `0x${string}` }[] }).calls[1]!.data;
      const { args } = decodeFunctionData({ abi: swapAbi, data });
      return `${String(args[2]).toLowerCase()}:${args[1]}`;
    });
    expect(new Set(routes)).toEqual(
      new Set(currencies.map((currency) => `${currency.toLowerCase()}:15000`)),
    );
  });

  it("pays a listed-token machine-enabled charge listed after an unlisted one", async () => {
    const unlisted = offer({ currency: unlistedToken }, { id: "unlisted" });
    const service = await server([unlisted, second]);

    await runRequest(["--mach", "--max-spend", "0.015", service.url], {
      stdout: { write: () => true },
    });

    expect(service.paid).toHaveLength(1);
    expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(second);
  });

  it("skips an offer in a token the spend cap cannot price", async () => {
    emptyBooks(ousdToken);
    const unlisted = offer({ currency: unlistedToken }, { id: "unlisted" });
    const service = await server([first, unlisted, second]);

    await runRequest(["--mach", "--max-spend", "0.015", service.url], {
      stdout: { write: () => true },
    });

    expect(service.paid).toHaveLength(1);
    expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(second);
    expect(simulatedTargets()).not.toContain(unlistedToken.toLowerCase());
  });

  it("keeps the first offer when its route simulates on the re-check", async () => {
    vi.mocked(call).mockRejectedValueOnce(new Error("swapper reverted"));
    const service = await server([first, second]);

    const error = await runRequest(["--mach", "--max-spend", "0.015", service.url]).catch(
      (value: unknown) => value,
    );

    expect(error).toMatchObject({ code: "E_PAYMENT", retryable: true });
    expect(service.paid).toEqual([]);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("reports a later offer's transient failure as retryable", async () => {
    vi.mocked(call).mockImplementation(async (_client, parameters) => {
      const data = (parameters as { calls: { data: `0x${string}` }[] }).calls[1]!.data;
      const target = String(decodeFunctionData({ abi: swapAbi, data }).args[2]).toLowerCase();
      if (target === ousdToken.toLowerCase()) throw new Error("InsufficientLiquidity()");
      throw new TimeoutError({ body: {}, url: "https://rpc.example" });
    });
    const service = await server([first, second]);

    const error = await runRequest(["--mach", "--max-spend", "0.015", service.url]).catch(
      (value: unknown) => value,
    );

    expect(error).toMatchObject({
      code: "E_PAYMENT",
      retryable: true,
      message: expect.stringContaining("Try again shortly."),
    });
    expect(service.paid).toEqual([]);
  });

  it("does not try another offer when the MACH balance is short", async () => {
    vi.mocked(readContract).mockResolvedValue(10_000n);
    emptyBooks(ousdToken);
    const service = await server([first, second]);

    const error = await runRequest(["--mach", "--max-spend", "0.015", service.url]).catch(
      (value: unknown) => value,
    );

    expect(error).toMatchObject({ code: "E_INSUFFICIENT_FUNDS" });
    expect(service.paid).toEqual([]);
    // One offer's reads (the SDK's and the CLI's): the shortfall stops the search there.
    const balanceReads = vi
      .mocked(readContract)
      .mock.calls.filter(([, parameters]) => parameters.functionName === "balanceOf");
    expect(balanceReads).toHaveLength(2);
  });
});

const payer = privateKeyToAccount(`0x${"1".repeat(64)}`).address.toLowerCase();
const noFallback = "No stablecoin fallback was authorized.";
const fundMach = `tempo wallet fund --mach --address ${payer} --network mainnet`;
const raiseMachLimit = `tempo wallet keys update ${testAccessKey} --token ${deployment.token.toLowerCase()} --limit 0.015 --network mainnet`;
const storedKey = walletState().accessKeys[0]!;

type MachRouteFailure = {
  cause: string;
  network?: "testnet";
  /** Pays with the logged-in wallet's access key, changed by these fields, not TEMPO_PRIVATE_KEY. */
  stored?: Partial<typeof storedKey>;
  /** The MACH balance read, or its failure. */
  balance?: bigint | Error;
  /** The swapper's merchantSupported read for the recipient, or its failure. */
  merchant?: false | Error;
  /** The route simulation's failure; `once` fails only the SDK's attempt, not the re-check. */
  simulation?: { error: Error; once?: true };
  /** Decided from the stored key, without an RPC read. */
  offline?: true;
  error: Record<string, unknown>;
  cta?: string;
};

const machLimit = { limits: [{ token: deployment.token, limit: "15000#__bigint" }] };
const scopeRefusal = (contract: "token" | "swapper", address: string) =>
  `MACH settlement is unavailable: the access key's call scopes do not allow its call to the MACH ${contract} (${address.toLowerCase()}), and 'tempo wallet keys update' cannot change call scopes; the wallet owner must authorize a key that may make that call. ${noFallback}`;
const unsimulated = (causes: string, retry = "") =>
  `MACH settlement is unavailable: the MACH swap route for 0.015 MACH could not be simulated. Possible causes: ${causes}.${retry} ${noFallback}`;

// Each cause of an unavailable MACH route, and the error and `cta` it reports.
const machRouteFailures: MachRouteFailure[] = [
  {
    cause: "an access key whose MACH limit is below the charge",
    stored: { limits: [{ token: deployment.token, limit: "1000#__bigint" }] },
    offline: true,
    error: {
      code: "E_LIMIT_EXCEEDED",
      exitCode: 4,
      retryable: false,
      message: `The access key cannot spend 0.015 MACH. Ask the wallet owner to run '${raiseMachLimit}', then retry.`,
    },
    cta: raiseMachLimit,
  },
  {
    cause: "exact access-key limits that leave MACH out",
    stored: { permissionSemantics: 1 },
    offline: true,
    error: {
      code: "E_LIMIT_EXCEEDED",
      message: expect.stringContaining("cannot spend 0.015 MACH"),
    },
    cta: raiseMachLimit,
  },
  {
    cause: "exact call scopes that leave the swapper out",
    stored: { ...machLimit, permissionSemantics: 1, scopes: [{ address: deployment.token }] },
    offline: true,
    error: {
      code: "E_PAYMENT",
      exitCode: 4,
      retryable: false,
      message: scopeRefusal("swapper", deployment.swap),
    },
  },
  {
    cause: "exact call scopes that allow another MACH token selector",
    stored: {
      ...machLimit,
      permissionSemantics: 1,
      scopes: [{ address: deployment.token, selector: "0xa9059cbb" }, { address: deployment.swap }],
    },
    offline: true,
    error: { code: "E_PAYMENT", message: scopeRefusal("token", deployment.token) },
  },
  {
    cause: "a MACH balance below the charge",
    balance: 10_000n,
    error: {
      code: "E_INSUFFICIENT_FUNDS",
      exitCode: 4,
      retryable: false,
      message: `The MACH balance 0.01 is below the 0.015 MACH this charge needs. Buy MACH with '${fundMach}', then retry. ${noFallback}`,
    },
    cta: fundMach,
  },
  {
    cause: "a testnet MACH balance below the charge",
    network: "testnet",
    balance: 0n,
    error: {
      code: "E_INSUFFICIENT_FUNDS",
      message: `The MACH balance 0 is below the 0.015 MACH this charge needs. MACH can be bought on mainnet only. ${noFallback}`,
    },
  },
  {
    cause: "a route simulation that reverts",
    simulation: { error: new Error("swapper reverted") },
    error: {
      code: "E_PAYMENT",
      exitCode: 4,
      retryable: false,
      message: unsimulated("insufficient swapper liquidity or a transient RPC error"),
    },
  },
  {
    cause: "a route simulation that reverts for an access key",
    stored: machLimit,
    simulation: { error: new Error("swapper reverted") },
    error: {
      code: "E_PAYMENT",
      retryable: false,
      message: unsimulated(
        "insufficient swapper liquidity, the access key's call scopes, or a transient RPC error",
      ),
    },
  },
  {
    cause: "a route simulation that times out",
    simulation: { error: new TimeoutError({ body: {}, url: "https://rpc.example" }) },
    error: {
      code: "E_PAYMENT",
      retryable: true,
      message: unsimulated(
        "insufficient swapper liquidity or a transient RPC error",
        " Try again shortly.",
      ),
    },
  },
  {
    cause: "a route simulation the node refuses as overloaded",
    simulation: {
      error: new Error("call failed", {
        cause: new LimitExceededRpcError(new Error("rate limited")),
      }),
    },
    error: { code: "E_PAYMENT", retryable: true, message: expect.stringContaining("Try again") },
  },
  {
    cause: "a route simulation that fails inside the node",
    simulation: {
      error: new Error("call failed", { cause: new InternalRpcError(new Error("internal")) }),
    },
    error: { code: "E_PAYMENT", retryable: true, message: expect.stringContaining("Try again") },
  },
  {
    cause: "a route simulation that reverts with an internal error code",
    simulation: {
      error: new Error("call failed", {
        cause: new ExecutionRevertedError({
          cause: new InternalRpcError(new Error("execution reverted")),
        }),
      }),
    },
    error: {
      code: "E_PAYMENT",
      retryable: false,
      message: expect.not.stringContaining("Try again"),
    },
  },
  {
    cause: "a route simulation that fails only once",
    simulation: { error: new Error("swapper reverted"), once: true },
    error: { code: "E_PAYMENT", retryable: true, message: expect.stringContaining("Try again") },
  },
  {
    cause: "a recipient the MACH swapper does not support",
    merchant: false,
    simulation: { error: new Error("swapper reverted") },
    error: {
      code: "E_PAYMENT",
      exitCode: 4,
      retryable: false,
      message: expect.stringContaining(" doesn't accept MACH. "),
    },
  },
  {
    cause: "a MerchantNotSupported revert when the allowlist cannot be read",
    merchant: new Error("rpc down"),
    simulation: {
      error: new Error("call reverted", {
        cause: Object.assign(new Error("execution reverted"), {
          data: `0xfc1faa65${recipient.slice(2).padStart(64, "0")}`,
        }),
      }),
    },
    error: {
      code: "E_PAYMENT",
      retryable: false,
      message: expect.stringContaining(" doesn't accept MACH. "),
    },
  },
  {
    cause: "a MerchantNotSupported revert, not a shortfall, when the allowlist cannot be read",
    merchant: new Error("rpc down"),
    balance: 0n,
    simulation: {
      error: new Error("call reverted", {
        cause: Object.assign(new Error("execution reverted"), {
          data: `0xfc1faa65${recipient.slice(2).padStart(64, "0")}`,
        }),
      }),
    },
    error: {
      code: "E_PAYMENT",
      retryable: false,
      message: expect.stringContaining(" doesn't accept MACH. "),
    },
  },
  {
    cause: "a MACH balance that cannot be read",
    balance: new Error("rpc down"),
    error: {
      code: "E_NETWORK",
      exitCode: 3,
      retryable: true,
      message: `MACH settlement is unavailable: the MACH balance could not be read. Check RPC connectivity (TEMPO_RPC_URL). ${noFallback}`,
    },
  },
];

describe.each([
  {
    via: "tempo request --mach",
    pay: async (network: string) => {
      const testnet = network === "testnet";
      const service = await server([
        offer({
          ...(testnet ? { currency: moderatoToken } : {}),
          methodDetails: { chainId: testnet ? 42431 : 4217, machineTokenEnabled: true },
        }),
      ]);
      const error = await runRequest(["-n", network, "--mach", "--max-spend", "0.015", service.url])
        .then(() => undefined)
        .catch((value: unknown) => value);
      expect(service.paid).toEqual([]);
      return error;
    },
  },
  {
    via: "tempo wallet transfer --mach",
    pay: async (network: string) => {
      const testnet = network === "testnet";
      const challenge = offer({
        ...(testnet ? { currency: moderatoToken } : {}),
        methodDetails: { chainId: testnet ? 42431 : 4217, machineTokenEnabled: true },
      });
      return transferMach({
        options: { network, "mpp-challenge": Challenge.serialize(challenge), "max-spend": "0.015" },
      }).catch((value: unknown) => value);
    },
  },
])("an unavailable MACH route through $via", ({ pay }) => {
  it.each(machRouteFailures)(
    "reports $cause without signing",
    async ({
      network = "mainnet",
      stored,
      balance,
      merchant,
      simulation,
      offline,
      error: expected,
      cta,
    }) => {
      if (stored) {
        await useTempHome();
        await writeWalletState(walletState({ accessKeys: [{ ...storedKey, ...stored }] }));
        vi.stubEnv("TEMPO_PRIVATE_KEY", "");
      }
      if (typeof balance === "bigint") vi.mocked(readContract).mockResolvedValue(balance);
      else if (balance) vi.mocked(readContract).mockRejectedValue(balance);
      if (merchant !== undefined)
        vi.mocked(readContract).mockImplementation(async (_client, parameters) => {
          if (parameters.functionName !== "merchantSupported")
            return typeof balance === "bigint" ? balance : 1_000_000n;
          if (merchant instanceof Error) throw merchant;
          return merchant;
        });
      if (simulation?.once) vi.mocked(call).mockRejectedValueOnce(simulation.error);
      else if (simulation) vi.mocked(call).mockRejectedValue(simulation.error);

      const error = await pay(network);

      expect(error).toBeInstanceOf(Errors.IncurError);
      expect(error).toMatchObject(expected);
      expect((error as Partial<CtaError>).payload?.cta).toEqual(
        cta ? { commands: [{ command: cta }] } : undefined,
      );
      if (offline) {
        expect(readContract).not.toHaveBeenCalled();
        expect(call).not.toHaveBeenCalled();
      }
      expect(prepareTransactionRequest).not.toHaveBeenCalled();
      expect(signTransaction).not.toHaveBeenCalled();
      expect(sendTransactionSync).not.toHaveBeenCalled();
    },
  );
});

it.each([
  { name: "a MACH limit that covers the charge", stored: machLimit },
  {
    name: "exact call scopes that allow the route",
    stored: {
      ...machLimit,
      permissionSemantics: 1 as const,
      scopes: [{ address: deployment.token, selector: "0x095ea7b3" }, { address: deployment.swap }],
    },
  },
])("pays MACH with an access key that has $name", async ({ stored }) => {
  await useTempHome();
  await writeWalletState(walletState({ accessKeys: [{ ...storedKey, ...stored }] }));
  vi.stubEnv("TEMPO_PRIVATE_KEY", "");
  const service = await server();

  await runRequest(["--mach", "--max-spend", "0.015", service.url], {
    stdout: { write: () => true },
  });

  expect(service.paid).toHaveLength(1);
  expect(signTransaction).toHaveBeenCalledOnce();
});

// The SDK refuses a credential the key's limit cannot cover; the cta raises the limit of the
// token the signed calls debit, which is MACH whenever the SDK took the MACH route, to the charge
// in that token's decimals.
it.each([
  {
    route: "the direct transfer",
    request: { methodDetails: { chainId: 4217 } },
    token: usdcToken,
    label: "USDC.e",
    limit: "0.015",
  },
  {
    route: "the MACH route",
    request: { methodDetails: { chainId: 4217, machineTokenEnabled: true } },
    token: deployment.token.toLowerCase(),
    label: "MACH",
    limit: "0.015",
  },
])(
  "names the token $route debits when the access key's limit refuses a charge",
  async ({ request, token, label, limit }) => {
    await useTempHome();
    await writeWalletState(walletState());
    vi.stubEnv("TEMPO_PRIVATE_KEY", "");
    vi.mocked(prepareTransactionRequest).mockRejectedValue(
      new Error("Execution reverted: SpendingLimitExceeded()"),
    );
    const service = await server([offer(request)]);

    const error = await runRequest(["--max-spend", "0.015", service.url]).catch(
      (value: unknown) => value,
    );

    const command = `tempo wallet keys update ${testAccessKey} --token ${token} --limit ${limit} --network mainnet`;
    expect(error).toMatchObject({
      code: "E_LIMIT_EXCEEDED",
      exitCode: 4,
      message: `The access key cannot spend ${limit} ${label}. Ask the wallet owner to run '${command}', then retry.`,
      payload: { cta: { commands: [{ command }] } },
    });
    expect(service.paid).toEqual([]);
  },
);

// Without an access key there is no limit to raise, the SDK picks the fee token without exposing
// it, and an unreadable token has no known decimals, so none of these refusals names a keys update.
it.each([
  { name: "no access key pays", key: false, message: "SpendingLimitExceeded()" },
  {
    name: "the fee token's limit refuses it",
    key: true,
    message: "Fee token spending limit exceeded",
  },
  {
    name: "the fee token's limit refuses it (error name)",
    key: true,
    message: "FeeTokenSpendingLimitExceeded()",
  },
])("reports a spending-limit refusal without a cta when $name", async ({ key, message }) => {
  if (key) {
    await useTempHome();
    await writeWalletState(walletState());
    vi.stubEnv("TEMPO_PRIVATE_KEY", "");
  }
  vi.mocked(prepareTransactionRequest).mockRejectedValue(new Error(message));
  const service = await server([offer({ methodDetails: { chainId: 4217 } })]);

  const error = await runRequest(["--max-spend", "0.015", service.url]).catch(
    (value: unknown) => value,
  );

  expect(error).toMatchObject({ code: "E_PAYMENT", message });
  expect(error).not.toBeInstanceOf(CtaError);
  expect(service.paid).toEqual([]);
});

// --max-spend caps only the USD tokens the CLI lists, whose decimals it knows; a charge in any
// other token is refused before anything is signed, however small.
it("refuses a charge in a token --max-spend cannot cap before signing", async () => {
  await useTempHome();
  await writeWalletState(walletState());
  vi.stubEnv("TEMPO_PRIVATE_KEY", "");
  const service = await server([
    offer({ currency: unlistedToken, amount: "1", methodDetails: { chainId: 4217 } }),
  ]);

  const error = await runRequest(["--max-spend", "0.015", service.url]).catch(
    (value: unknown) => value,
  );

  expect(error).toMatchObject({
    code: "E_LIMIT_EXCEEDED",
    exitCode: 4,
    message: `--max-spend cannot cap a payment in ${unlistedToken} on mainnet: it is not a USD token the CLI lists, so it was not paid`,
  });
  expect(prepareTransactionRequest).not.toHaveBeenCalled();
  expect(service.paid).toEqual([]);
});
it("uses MACH automatically for an ordinary machine-enabled charge", async () => {
  const service = await server();
  await runRequest(["--max-spend", "0.015", service.url], {
    stdout: {
      write() {
        return true;
      },
    },
  });
  expect(
    sdkCalls(vi.mocked(prepareTransactionRequest).mock.calls[0]![1]).map((item) => item.to),
  ).toEqual([deployment.token, deployment.swap]);
});

it.each([
  ["USDC.e", usdcToken],
  [usdcToken, usdcToken],
])(
  "settles in the requested token when --payment-token %s is explicit on a machine-enabled charge",
  async (flagToken, expectedToken) => {
    const first = offer({ currency: ousdToken }, { id: "ousd" });
    const second = offer({ currency: expectedToken }, { id: "usdce" });
    const service = await server([first, second]);
    let stderr = "";

    await runRequest(["--payment-token", flagToken, "--max-spend", "0.015", service.url], {
      stdout: { write: () => true },
      stderr: { write: ((chunk: string) => ((stderr += chunk), true)) as never },
    });

    expect(service.paid).toHaveLength(1);
    expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(second);
    expect(
      sdkCalls(vi.mocked(prepareTransactionRequest).mock.calls[0]![1]).map((item) =>
        item.to.toLowerCase(),
      ),
    ).toEqual([expectedToken.toLowerCase()]);
    expect(stderr).toContain("USDC.e");
    expect(stderr).not.toContain("MACH");
  },
);

it("falls back to the next machine-enabled offer in auto mode when only MACH covers the charge and the first book is dry", async () => {
  const swapAbi = parseAbi([
    "function swapTo(address inputToken,uint256 amount,address targetToken,address recipient,bytes32 memo)",
  ]);
  const merchantSupportedAbi = parseAbi([
    "function merchantSupported(address merchant) view returns (bool)",
  ]);
  const rpc = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body) as {
      id: number;
      method: string;
      params?: [{ to?: string; data?: `0x${string}` }];
    };
    let result: unknown = "0x1079";
    if (method === "eth_call") {
      const to = params?.[0]?.to?.toLowerCase();
      if (to === deployment.swap.toLowerCase())
        result = encodeFunctionResult({
          abi: merchantSupportedAbi,
          functionName: "merchantSupported",
          result: true,
        });
      else
        result = encodeFunctionResult({
          abi: erc20Abi,
          functionName: "balanceOf",
          result: to === deployment.token.toLowerCase() ? 1_000_000n : 0n,
        });
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  servers.push(rpc);
  await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
  const rpcAddr = rpc.address();
  if (!rpcAddr || typeof rpcAddr === "string") throw new Error("Expected rpc address");
  const rpcUrl = `http://127.0.0.1:${rpcAddr.port}`;
  vi.unstubAllGlobals();
  vi.stubEnv("TEMPO_RPC_URL", rpcUrl);
  vi.mocked(readContract).mockImplementation(async (_client, parameters) => {
    if (parameters.functionName === "merchantSupported") return true;
    const address = String(parameters.address).toLowerCase();
    return address === deployment.token.toLowerCase() ? 1_000_000n : 0n;
  });
  vi.mocked(call).mockImplementation(async (_client, parameters) => {
    const calls = (parameters as { calls?: { data: `0x${string}` }[] }).calls;
    const swap = calls?.[1] && decodeFunctionData({ abi: swapAbi, data: calls[1].data });
    const target = String(swap?.args[2] ?? "").toLowerCase();
    if (target === ousdToken.toLowerCase())
      throw new ExecutionRevertedError({ message: "execution reverted: InsufficientLiquidity()" });
    return { data: "0x" };
  });
  const first = offer({ currency: ousdToken }, { id: "first" });
  const second = offer({ currency: usdcToken }, { id: "second" });
  const service = await server([first, second]);

  await runRequest(["--max-spend", "0.015", service.url], {
    stdout: { write: () => true },
  });

  expect(service.paid).toHaveLength(1);
  expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(second);
  expect(
    sdkCalls(vi.mocked(prepareTransactionRequest).mock.calls[0]![1]).map((item) => item.to),
  ).toEqual([deployment.token, deployment.swap]);
});

it("falls back to the next machine-enabled offer in auto mode with --funding off when only MACH covers the charge and the first book is dry", async () => {
  const swapAbi = parseAbi([
    "function swapTo(address inputToken,uint256 amount,address targetToken,address recipient,bytes32 memo)",
  ]);
  const merchantSupportedAbi = parseAbi([
    "function merchantSupported(address merchant) view returns (bool)",
  ]);
  const rpc = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body) as {
      id: number;
      method: string;
      params?: [{ to?: string; data?: `0x${string}` }];
    };
    let result: unknown = "0x1079";
    if (method === "eth_call") {
      const to = params?.[0]?.to?.toLowerCase();
      if (to === deployment.swap.toLowerCase())
        result = encodeFunctionResult({
          abi: merchantSupportedAbi,
          functionName: "merchantSupported",
          result: true,
        });
      else
        result = encodeFunctionResult({
          abi: erc20Abi,
          functionName: "balanceOf",
          result: to === deployment.token.toLowerCase() ? 1_000_000n : 0n,
        });
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  servers.push(rpc);
  await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
  const rpcAddr = rpc.address();
  if (!rpcAddr || typeof rpcAddr === "string") throw new Error("Expected rpc address");
  vi.unstubAllGlobals();
  vi.stubEnv("TEMPO_RPC_URL", `http://127.0.0.1:${rpcAddr.port}`);
  vi.mocked(readContract).mockImplementation(async (_client, parameters) => {
    if (parameters.functionName === "merchantSupported") return true;
    const address = String(parameters.address).toLowerCase();
    return address === deployment.token.toLowerCase() ? 1_000_000n : 0n;
  });
  vi.mocked(call).mockImplementation(async (_client, parameters) => {
    const calls = (parameters as { calls?: { data: `0x${string}` }[] }).calls;
    const swap = calls?.[1] && decodeFunctionData({ abi: swapAbi, data: calls[1].data });
    const target = String(swap?.args[2] ?? "").toLowerCase();
    if (target === ousdToken.toLowerCase())
      throw new ExecutionRevertedError({ message: "execution reverted: InsufficientLiquidity()" });
    return { data: "0x" };
  });
  vi.mocked(prepareTransactionRequest).mockImplementation(async (_client, parameters) => {
    const targets = sdkCalls(parameters).map((item) => item.to.toLowerCase());
    if (targets.includes(ousdToken.toLowerCase()))
      throw new Error("transfer amount exceeds balance");
    return { ...parameters, gas: 10_000n } as never;
  });
  const first = offer({ currency: ousdToken }, { id: "first-no-funding" });
  const second = offer({ currency: usdcToken }, { id: "second-no-funding" });
  const service = await server([first, second]);

  await runRequest(["--funding", "off", "--max-spend", "0.015", service.url], {
    stdout: { write: () => true },
  });

  expect(service.paid).toHaveLength(1);
  expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(second);
  expect(
    sdkCalls(vi.mocked(prepareTransactionRequest).mock.calls.at(-1)![1]).map((item) => item.to),
  ).toEqual([deployment.token, deployment.swap]);
});

it("keeps MACH in auto mode when route simulation fails with a non-revert RPC error", async () => {
  const merchantSupportedAbi = parseAbi([
    "function merchantSupported(address merchant) view returns (bool)",
  ]);
  const rpc = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body) as {
      id: number;
      method: string;
      params?: [{ to?: string; data?: `0x${string}` }];
    };
    let result: unknown = "0x1079";
    if (method === "eth_call") {
      const to = params?.[0]?.to?.toLowerCase();
      if (to === deployment.swap.toLowerCase())
        result = encodeFunctionResult({
          abi: merchantSupportedAbi,
          functionName: "merchantSupported",
          result: true,
        });
      else
        result = encodeFunctionResult({
          abi: erc20Abi,
          functionName: "balanceOf",
          result: to === deployment.token.toLowerCase() ? 1_000_000n : 0n,
        });
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  servers.push(rpc);
  await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
  const rpcAddr = rpc.address();
  if (!rpcAddr || typeof rpcAddr === "string") throw new Error("Expected rpc address");
  vi.unstubAllGlobals();
  vi.stubEnv("TEMPO_RPC_URL", `http://127.0.0.1:${rpcAddr.port}`);
  vi.mocked(readContract).mockImplementation(async (_client, parameters) => {
    if (parameters.functionName === "merchantSupported") return true;
    const address = String(parameters.address).toLowerCase();
    return address === deployment.token.toLowerCase() ? 1_000_000n : 0n;
  });
  vi.mocked(call).mockRejectedValueOnce(new InvalidInputRpcError(new Error("unavailable")));
  const selected = offer({ currency: usdcToken }, { id: "inconclusive-rpc" });
  const service = await server([selected]);

  await runRequest(["--max-spend", "0.015", service.url], {
    stdout: { write: () => true },
  });

  expect(service.paid).toHaveLength(1);
  expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(selected);
  expect(
    sdkCalls(vi.mocked(prepareTransactionRequest).mock.calls[0]![1]).map((item) => item.to),
  ).toEqual([deployment.token, deployment.swap]);
});

it.each([{ flags: [] }, { flags: ["--mach"] }])(
  "routes testnet MACH settlement through Moderato $flags",
  async ({ flags }) => {
    vi.stubEnv("TEMPO_RPC_URL", undefined);
    const testnetDeployment = machineTokenDeployments[42431];
    const selected = offer({
      currency: moderatoToken,
      methodDetails: { chainId: 42431, machineTokenEnabled: true },
    });
    const service = await server([offer(), selected]);
    await runRequest(["-n", "testnet", ...flags, "--max-spend", "0.015", service.url], {
      stdout: { write: () => true },
    });
    const [client, parameters] = vi.mocked(prepareTransactionRequest).mock.calls[0]!;
    expect(client.chain?.id).toBe(42431);
    expect(client.transport.url).toBe("https://rpc.moderato.tempo.xyz");
    expect(sdkCalls(parameters).map((item) => item.to)).toEqual([
      testnetDeployment.token,
      testnetDeployment.swap,
    ]);
    expect(service.paid).toHaveLength(1);
    expect(Credential.deserialize(service.paid[0]!).challenge).toEqual(selected);
  },
);

describe("transferMach", () => {
  it.each([
    { payer: "TEMPO_PRIVATE_KEY", privateKey: `0x${"1".repeat(64)}`, chain: 4217 },
    { payer: "the logged-in wallet", privateKey: "", chain: 42431 },
  ])("selects chain $chain on a testnet login when $payer pays", async ({ privateKey, chain }) => {
    await useTempHome();
    await writeWalletState(walletState({ chainId: 42431 }));
    vi.stubEnv("TEMPO_WALLET_NETWORK", undefined);
    vi.stubEnv("TEMPO_PRIVATE_KEY", privateKey);
    const challenge = offer({
      currency: chain === 42431 ? moderatoToken : usdcToken,
      methodDetails: { chainId: chain, machineTokenEnabled: true },
    });

    const result = await transferMach({
      options: { "dry-run": true, "mpp-challenge": Challenge.serialize(challenge) },
    });

    expect(result).toMatchObject({ status: "dry_run", chain_id: chain });
  });
  it("inspects a standalone challenge without a budget or wallet access", async () => {
    const result = await transferMach({
      options: { "dry-run": true, "mpp-challenge": Challenge.serialize(offer()) },
    });
    expect(result).toMatchObject({ status: "dry_run", raw_amount: "15000", token: "MACH" });
    expect(readContract).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
    expect(sendTransactionSync).not.toHaveBeenCalled();
  });
  it("supports sub-cent MACH amounts in dry-run without signing", async () => {
    const result = await transferMach({
      options: {
        "dry-run": true,
        "mpp-challenge": Challenge.serialize(offer()),
        "max-spend": "0.015",
      },
    });
    expect(result).toMatchObject({
      status: "dry_run",
      amount: "0.015",
      raw_amount: "15000",
      token: "MACH",
      settlement_currency: usdcToken,
    });
    expect(readContract).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
  });
  it.each([{ to: recipient }, { data: "0x1234" }])(
    "rejects unsupported direct transfer flags",
    async (flags) => {
      await expect(transferMach({ options: { ...flags, "dry-run": true } })).rejects.toThrow(
        "does not support direct calldata",
      );
    },
  );
  it("requires an explicit cap for standalone challenge settlement", async () => {
    await expect(
      transferMach({ options: { "mpp-challenge": Challenge.serialize(offer()) } }),
    ).rejects.toThrow("requires --max-spend");
  });
  it("caps the payment at --max-spend instead of rounding it", async () => {
    const options = { "dry-run": true, "mpp-challenge": Challenge.serialize(offer()) };
    await expect(transferMach({ options: { ...options, "max-spend": "0.01" } })).rejects.toThrow(
      "max spend exceeded",
    );
    expect(await transferMach({ options: { ...options, "max-spend": "0.02" } })).toMatchObject({
      raw_amount: "15000",
      max_spend: "0.02",
    });
  });
  it("settles using the actual SDK in push mode and returns the receipt hash", async () => {
    const result = await transferMach({
      options: { "mpp-challenge": Challenge.serialize(offer()), "max-spend": "0.015" },
    });
    expect(result).toMatchObject({
      status: "success",
      tx_hash: hash,
      token: "MACH",
      raw_amount: "15000",
    });
    expect(
      sdkCalls(vi.mocked(sendTransactionSync).mock.calls[0]![1]).map((item) => item.to),
    ).toEqual([deployment.token, deployment.swap]);
    expect(sendTransactionSync).toHaveBeenCalledOnce();
  });
  it("reports an uncertain settlement once without retry or leaked error details", async () => {
    vi.mocked(sendTransactionSync).mockRejectedValue(new Error("sensitive-provider-payload"));
    await expect(
      transferMach({
        options: { "mpp-challenge": Challenge.serialize(offer()), "max-spend": "0.015" },
      }),
    ).rejects.toMatchObject({ code: "E_PAYMENT_OUTCOME_UNKNOWN" });
    expect(sendTransactionSync).toHaveBeenCalledOnce();
  });
  it("shows an untrusted challenge ID with visible escapes after an uncertain settlement", async () => {
    vi.mocked(sendTransactionSync).mockRejectedValue(new Error("timeout"));
    await expect(
      transferMach({
        options: {
          // mppx serializes no character above U+00FF, so a soft hyphen is the invisible one.
          "mpp-challenge": Challenge.serialize(offer({}, { id: "mach\u009d\u00ad-offer" })),
          "max-spend": "0.015",
        },
      }),
    ).rejects.toMatchObject({
      code: "E_PAYMENT_OUTCOME_UNKNOWN",
      message:
        'MACH settlement did not return a confirmed result. Check challenge "mach\\u009d\\u00ad-offer" with the provider before retrying.',
    });
  });
});

function sdkCalls(parameters: unknown) {
  return (parameters as { calls: { to: string; data: `0x${string}` }[] }).calls;
}

it.each([
  ["a session-only offer", [offer({}, { intent: "session" })]],
  ["a charge without MACH", [offer({ methodDetails: { chainId: 4217 } })]],
])("names the host that does not accept MACH for %s", (_name, challenges) => {
  expect(() => validate(challenges)).toThrow(notAccepted("example.com"));
  expect(signTransaction).not.toHaveBeenCalled();
});
it("names the realm of a captured challenge that does not accept MACH", async () => {
  const error = await transferMach({
    options: {
      network: "mainnet",
      "mpp-challenge": Challenge.serialize(
        offer({ methodDetails: { chainId: 4217 } }, { realm: "api.example.com" }),
      ),
      "max-spend": "0.015",
    },
  }).catch((value: unknown) => value);
  expect(error).toMatchObject({
    code: "E_PAYMENT",
    message: notAccepted("api.example.com", transferRetry),
  });
});

it.each([
  [["--mach"], "Retry without --mach."],
  [["--payment-token", "MACH"], "Retry without --payment-token MACH."],
])("tells %j how to retry a service whose recipient MACH cannot pay", async (flags, retry) => {
  vi.mocked(readContract).mockImplementation(async (_client, parameters) =>
    parameters.functionName === "merchantSupported" ? false : 1_000_000n,
  );
  vi.mocked(call).mockRejectedValue(new Error("swapper reverted"));
  const service = await server();
  const error = await runRequest([...flags, "--max-spend", "0.015", service.url]).catch(
    (value: unknown) => value,
  );
  expect(error).toMatchObject({
    code: "E_PAYMENT",
    message: notAccepted(new URL(service.url).host, retry),
  });
  expect(service.paid).toEqual([]);
});
it("names the realm of the captured charge MACH cannot pay, not of another offer", async () => {
  vi.mocked(readContract).mockImplementation(async (_client, parameters) =>
    parameters.functionName === "merchantSupported" ? false : 1_000_000n,
  );
  vi.mocked(call).mockRejectedValue(new Error("swapper reverted"));
  const header = [
    offer({}, { intent: "session", realm: "other.example.com" }),
    offer({}, { realm: "api.example.com" }),
  ]
    .map((challenge) => Challenge.serialize(challenge))
    .join(", ");
  const error = await transferMach({
    options: { network: "mainnet", "mpp-challenge": header, "max-spend": "0.015" },
  }).catch((value: unknown) => value);
  expect(error).toMatchObject({ message: notAccepted("api.example.com", transferRetry) });
  expect(signTransaction).not.toHaveBeenCalled();
});
