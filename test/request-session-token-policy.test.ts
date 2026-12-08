import { createServer } from "node:http";

import { Challenge, Credential } from "mppx";
import { machineTokenDeployments } from "mppx/tempo";
import { Channel as TempoChannel } from "viem/tempo";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseRequestArgs } from "../src/request/args.js";
import { preparePaymentChallenge, sessionDetails } from "../src/request/challenge.js";
import { runRequest } from "../src/request/run.js";
import { MaxSpendExceededError } from "../src/request/spend.js";
import { moderatoToken, usdcToken } from "../src/shared/constants.js";
import { ousdToken, testPrivateKey, testnetUsdc, unlistedToken, useTempHome } from "./helpers.js";

const { credentialCalls } = vi.hoisted(() => ({
  credentialCalls: [] as { intent: string; currency: string; options: unknown }[],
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
          const challenge = Challenge.fromResponseList(response)[0]!;
          credentialCalls.push({
            intent: challenge.intent,
            currency: String(challenge.request.currency).toLowerCase(),
            options,
          });
          return Credential.serialize({
            challenge,
            payload:
              challenge.intent === "session"
                ? { channelId: `0x${"9".repeat(64)}` }
                : { type: "transaction", signature: "0x76" },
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

const payee = "0x1111111111111111111111111111111111111111";
const mach = machineTokenDeployments[4217].token.toLowerCase();
const eurToken = "0x20c0000000000000000000001621e21f71cf12fb";
const yieldToken = "0x20c000000000000000000000048c8f36df1c9a4a";
const servers: ReturnType<typeof createServer>[] = [];

function sessionOffer(
  currency: string,
  overrides: {
    amount?: string | undefined;
    chainId?: number | undefined;
    feeToken?: string | undefined;
    id?: string | undefined;
    suggestedDeposit?: string | undefined;
  } = {},
) {
  const chainId = overrides.chainId ?? 4217;
  return Challenge.from({
    id: overrides.id ?? `session-${currency.slice(-6)}`,
    realm: "api.example.com",
    method: "tempo",
    intent: "session",
    request: {
      amount: overrides.amount ?? "1000000",
      currency,
      recipient: payee,
      ...(overrides.suggestedDeposit ? { suggestedDeposit: overrides.suggestedDeposit } : {}),
      methodDetails: {
        chainId,
        sessionProtocol: "v2",
        escrowContract: TempoChannel.address,
        ...(overrides.feeToken ? { feeToken: overrides.feeToken } : {}),
      },
    },
  });
}

function chargeOffer(
  currency: string,
  overrides: {
    amount?: string | undefined;
    chainId?: number | undefined;
    id?: string | undefined;
  } = {},
) {
  return Challenge.from({
    id: overrides.id ?? `charge-${currency.slice(-6)}`,
    realm: "api.example.com",
    method: "tempo",
    intent: "charge",
    request: {
      amount: overrides.amount ?? "1000000",
      currency,
      recipient: payee,
      methodDetails: { chainId: overrides.chainId ?? 4217 },
    },
  });
}

function responseFor(offers: Challenge.Challenge[]) {
  return new Response(null, {
    status: 402,
    headers: { "www-authenticate": offers.map(Challenge.serialize).join(", ") },
  });
}

async function startServer(offers: Challenge.Challenge[]) {
  const header = offers.map(Challenge.serialize).join(", ");
  let paidRequests = 0;
  const server = createServer((req, res) => {
    if (!req.headers.authorization) {
      res.writeHead(402, { "www-authenticate": header });
      res.end("Payment Required");
      return;
    }
    paidRequests += 1;
    res.writeHead(200);
    res.end("paid");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No server address");
  return {
    url: `http://127.0.0.1:${address.port}/paid`,
    paidRequests: () => paidRequests,
  };
}

function run(args: string[], url: string) {
  return runRequest([...args, url], {
    stdout: { write: () => true } as unknown as NodeJS.WriteStream,
    stderr: { write: () => true } as unknown as NodeJS.WriteStream,
  });
}

beforeEach(async () => {
  await useTempHome();
  vi.stubEnv("TEMPO_PRIVATE_KEY", testPrivateKey);
  vi.stubEnv("TEMPO_WALLET_NETWORK", "mainnet");
  vi.stubEnv("TEMPO_MAX_SPEND", "");
  vi.stubEnv("TEMPO_DEV_CHAINS", "");
  credentialCalls.length = 0;
});

afterEach(async () => {
  vi.unstubAllEnvs();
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

describe("Tempo v2 session currency allowlist", () => {
  it.each([
    { name: "an unlisted TIP-20 token", currency: unlistedToken },
    { name: "a listed non-USD EUR token", currency: eurToken },
    { name: "a yield-bearing token", currency: yieldToken },
    {
      name: "an unlisted token with zero per-call amount and a suggested deposit",
      currency: unlistedToken,
      amount: "0",
      suggestedDeposit: "5000000",
    },
    {
      name: "an unlisted 18-decimal token whose raw amount exceeds 6-decimal max-spend",
      currency: unlistedToken,
      amount: "1000000000000000000",
    },
    {
      name: "a mainnet USD token advertised on testnet",
      currency: usdcToken,
      chainId: 42431,
      args: ["--network", "testnet"],
    },
    {
      name: "an unlisted token even when explicitly named via --payment-token",
      currency: unlistedToken,
      args: ["--payment-token", unlistedToken],
    },
  ])(
    "rejects $name with E_LIMIT_EXCEEDED before signing or depositing",
    async ({ currency, amount, suggestedDeposit, chainId, args = [] }) => {
      const offer = sessionOffer(currency, { amount, suggestedDeposit, chainId });
      const server = await startServer([offer]);

      for (const intentArgs of [[], ["--payment-intent", "session"]]) {
        const error = await run([...args, ...intentArgs], server.url).catch(
          (caught: unknown) => caught,
        );
        expect(error).toMatchObject({
          code: "E_LIMIT_EXCEEDED",
          exitCode: 4,
          message: expect.stringContaining("--max-spend cannot cap a payment in"),
        });
        expect(error).not.toBeInstanceOf(MaxSpendExceededError);
      }

      expect(credentialCalls).toEqual([]);
      expect(server.paidRequests()).toBe(0);
    },
  );

  it("rejects canonical MACH in sessionDetails when --payment-token selects a non-MACH token", () => {
    const options = parseRequestArgs([
      "--payment-token",
      "USDC.e",
      "--network",
      "mainnet",
      "https://api.example.com",
    ]);
    const offer = sessionOffer(mach, { feeToken: usdcToken });
    let caught: unknown;
    try {
      sessionDetails(offer, options.url, options);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      code: "E_LIMIT_EXCEEDED",
      exitCode: 4,
      message: expect.stringContaining("--max-spend cannot cap a payment in"),
    });
  });

  it("prefers a listed USD session offer over an earlier unlisted or non-USD session offer", async () => {
    const unlisted = sessionOffer(unlistedToken, { id: "unlisted-session" });
    const eur = sessionOffer(eurToken, { id: "eur-session" });
    const listed = sessionOffer(usdcToken, { id: "usdc-session" });

    for (const intent of ["auto", "session"] as const) {
      const options = parseRequestArgs([
        "--payment-intent",
        intent,
        "--network",
        "mainnet",
        "https://api.example.com",
      ]);
      expect(
        preparePaymentChallenge(responseFor([unlisted, eur, listed]), options, options.url)
          .challenge.id,
      ).toBe("usdc-session");
    }

    const server = await startServer([unlisted, eur, listed]);
    await run([], server.url);
    expect(credentialCalls).toHaveLength(1);
    expect(credentialCalls[0]).toMatchObject({
      intent: "session",
      currency: usdcToken.toLowerCase(),
    });
  });

  it("falls back to a listed USD charge under auto intent when the only session offer is unlisted", () => {
    const unlisted = sessionOffer(unlistedToken, { id: "unlisted-session" });
    const charge = chargeOffer(usdcToken, { id: "usdc-charge" });

    const autoOptions = parseRequestArgs(["--network", "mainnet", "https://api.example.com"]);
    expect(
      preparePaymentChallenge(responseFor([unlisted, charge]), autoOptions, autoOptions.url)
        .challenge.id,
    ).toBe("usdc-charge");

    const sessionOptions = parseRequestArgs([
      "--payment-intent",
      "session",
      "--network",
      "mainnet",
      "https://api.example.com",
    ]);
    expect(() =>
      preparePaymentChallenge(responseFor([unlisted, charge]), sessionOptions, sessionOptions.url),
    ).toThrow(
      expect.objectContaining({
        code: "E_LIMIT_EXCEEDED",
        message: expect.stringContaining("--max-spend cannot cap a payment in"),
      }),
    );
  });

  it("prefers a canonical MACH v2 session over an earlier unlisted session offer", () => {
    const unlisted = sessionOffer(unlistedToken, { id: "unlisted-session" });
    const machOffer = sessionOffer(mach, { id: "mach-session", feeToken: usdcToken });
    const options = parseRequestArgs(["--network", "mainnet", "https://api.example.com"]);

    expect(
      preparePaymentChallenge(responseFor([unlisted, machOffer]), options, options.url).challenge
        .id,
    ).toBe("mach-session");
  });

  it.each([
    { name: "mainnet USDC.e", currency: usdcToken, chainId: 4217, args: ["--network", "mainnet"] },
    {
      name: "mainnet pathUSD",
      currency: moderatoToken,
      chainId: 4217,
      args: ["--network", "mainnet"],
    },
    { name: "mainnet OUSD", currency: ousdToken, chainId: 4217, args: ["--network", "mainnet"] },
    {
      name: "testnet pathUSD",
      currency: moderatoToken,
      chainId: 42431,
      args: ["--network", "testnet"],
    },
    {
      name: "testnet USDC.e",
      currency: testnetUsdc,
      chainId: 42431,
      args: ["--network", "testnet"],
    },
    {
      name: "mainnet canonical MACH (default)",
      currency: mach,
      chainId: 4217,
      feeToken: usdcToken,
      args: ["--network", "mainnet"],
    },
    {
      name: "mainnet canonical MACH (--mach --max-spend)",
      currency: mach,
      chainId: 4217,
      feeToken: usdcToken,
      args: ["--network", "mainnet", "--mach", "--max-spend", "5"],
    },
  ])("allows a valid $name v2 session offer", async ({ currency, chainId, feeToken, args }) => {
    const offer = sessionOffer(currency, { chainId, feeToken });
    const server = await startServer([offer]);

    await run(args, server.url);
    expect(credentialCalls).toHaveLength(1);
    expect(credentialCalls[0]).toMatchObject({
      intent: "session",
      currency: currency.toLowerCase(),
    });
  });

  it("respects TEMPO_DEV_CHAINS usdTokens for session offers on the configured chain only", () => {
    vi.stubEnv(
      "TEMPO_DEV_CHAINS",
      JSON.stringify({ tempo: { "42431": { usdTokens: [unlistedToken] } } }),
    );
    const testnetOffer = sessionOffer(unlistedToken, { chainId: 42431 });
    const mainnetOffer = sessionOffer(unlistedToken, { chainId: 4217 });

    const testnetOptions = parseRequestArgs(["--network", "testnet", "https://api.example.com"]);
    expect(
      preparePaymentChallenge(responseFor([testnetOffer]), testnetOptions, testnetOptions.url)
        .challenge.request.currency,
    ).toBe(unlistedToken);

    const mainnetOptions = parseRequestArgs(["--network", "mainnet", "https://api.example.com"]);
    expect(() =>
      preparePaymentChallenge(responseFor([mainnetOffer]), mainnetOptions, mainnetOptions.url),
    ).toThrow(expect.objectContaining({ code: "E_LIMIT_EXCEEDED" }));
  });
});
