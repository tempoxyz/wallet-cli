import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { Challenge, Credential } from "mppx";
import { Proof, machineTokenDeployments } from "mppx/tempo";
import { MockAgent } from "undici";
import { verifyTypedData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { transferMach } from "../src/commands/transfer/mach.js";
import { parseRequestArgs } from "../src/request/args.js";
import {
  chargeChallengeFromHeader,
  isCanonicalZeroAmountProof,
  isZeroAmountProofChallenge,
  originOwnsRealm,
  preparePaymentChallenge,
  validateProofRealm,
} from "../src/request/challenge.js";
import { chargeFallbackError, payAndRetryRequest } from "../src/request/charge.js";
import { runRequest } from "../src/request/run.js";
import { selectPayment } from "../src/request/select.js";
import { cliBundle } from "./cli-bundle.js";
import { testPrivateKey2, usdc } from "./helpers.js";

const exec = promisify(execFile);

let rpcServer: ReturnType<typeof createServer> | undefined;

beforeAll(async () => {
  const zeroWord = `0x${"0".repeat(64)}`;
  const answer = (payload: { id?: unknown; method?: string; params?: unknown[] }) => {
    if (payload.method === "eth_chainId") {
      return { jsonrpc: "2.0", id: payload.id, result: "0x1079" };
    }
    const call = payload.params?.[0] as { data?: string } | undefined;
    if (payload.method === "eth_call" && call?.data?.startsWith("0x70a08231")) {
      return { jsonrpc: "2.0", id: payload.id, result: zeroWord };
    }
    return {
      jsonrpc: "2.0",
      id: payload.id,
      error: { code: -32601, message: "Unsupported test RPC method" },
    };
  };
  rpcServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      const parsed = JSON.parse(body || "{}") as
        | { id?: unknown; method?: string; params?: unknown[] }
        | Array<{ id?: unknown; method?: string; params?: unknown[] }>;
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
    });
  });
  await new Promise<void>((resolve) => rpcServer!.listen(0, "127.0.0.1", resolve));
  const address = rpcServer.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP test RPC address");
  vi.stubEnv("TEMPO_RPC_URL", `http://127.0.0.1:${address.port}`);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (!rpcServer) return;
  await new Promise<void>((resolve) => {
    rpcServer!.closeAllConnections();
    rpcServer!.close(() => resolve());
  });
  rpcServer = undefined;
});

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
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

function proofChallenge(
  realm: string,
  overrides: {
    amount?: string;
    id?: string;
    chainId?: number;
    recipient?: string | undefined;
  } = {},
) {
  return Challenge.from({
    id: overrides.id ?? "proof-challenge",
    realm,
    method: "tempo",
    intent: "charge",
    request: {
      amount: overrides.amount ?? "0",
      currency: usdc,
      ...(overrides.recipient ? { recipient: overrides.recipient } : {}),
      methodDetails: { chainId: overrides.chainId ?? 4217 },
    },
  });
}

function paidChargeChallenge(realm: string, amount = "1000") {
  return Challenge.from({
    id: "paid-charge",
    realm,
    method: "tempo",
    intent: "charge",
    request: {
      amount,
      currency: usdc,
      recipient: "0x0000000000000000000000000000000000000001",
      methodDetails: { chainId: 4217 },
    },
  });
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
) {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP test server address");
  const origin = `http://127.0.0.1:${address.port}`;
  return { origin, url: (path = "/") => `${origin}${path}` };
}

function capture() {
  let out = "";
  return {
    write(chunk: string | Uint8Array) {
      out += chunk.toString();
      return true;
    },
    text: () => out,
  };
}

describe("zero-amount Tempo proof realm ownership", () => {
  it.each([
    ["https://api.example.com/v1", "api.example.com", true],
    ["https://api.example.com:443/v1", "api.example.com", true],
    ["https://API.EXAMPLE.COM/v1", "api.example.com", true],
    ["https://api.example.com/v1", "API.EXAMPLE.COM", true],
    ["https://xn--bcher-kva.example/v1", "xn--bcher-kva.example", true],
    ["http://api.example.com/v1", "api.example.com", false],
    ["http://127.0.0.1:8787/v1", "127.0.0.1", false],
    ["https://api.example.com:8443/v1", "api.example.com", false],
    ["https://relay.example/v1", "api.example.com", false],
    ["https://sub.api.example.com/v1", "api.example.com", false],
    ["https://api.example.com./v1", "api.example.com", false],
    ["https://api.example.com/v1", "", false],
    ["https://api.example.com/v1", "https://api.example.com", false],
    ["https://api.example.com/v1", "api.example.com:443", false],
    ["https://xn--bcher-kva.example/v1", "bücher.example", false],
    ["https://xn--4xa.example/v1", "ς.example", false],
    ["not-a-url", "api.example.com", false],
  ])("originOwnsRealm(%s, %s) === %s", (url, realm, expected) => {
    expect(originOwnsRealm(url, realm)).toBe(expected);
  });

  it("recognizes multi-digit zero amounts as proof challenges", () => {
    expect(isZeroAmountProofChallenge(proofChallenge("api.example.com", { amount: "0" }))).toBe(
      true,
    );
    expect(isZeroAmountProofChallenge(proofChallenge("api.example.com", { amount: "00" }))).toBe(
      true,
    );
    expect(isZeroAmountProofChallenge(proofChallenge("api.example.com", { amount: "0x0" }))).toBe(
      true,
    );
    expect(isZeroAmountProofChallenge(proofChallenge("api.example.com", { amount: " 0 " }))).toBe(
      true,
    );
    expect(isZeroAmountProofChallenge(paidChargeChallenge("api.example.com", "1"))).toBe(false);
    expect(isZeroAmountProofChallenge(proofChallenge("api.example.com", { amount: "" }))).toBe(
      false,
    );
    expect(isCanonicalZeroAmountProof(proofChallenge("api.example.com", { amount: "0" }))).toBe(
      true,
    );
    expect(isCanonicalZeroAmountProof(proofChallenge("api.example.com", { amount: "00" }))).toBe(
      false,
    );
    expect(isCanonicalZeroAmountProof(proofChallenge("api.example.com", { amount: "0x0" }))).toBe(
      false,
    );
  });

  it("rejects empty --trust-proof-realm values", () => {
    expect(() =>
      parseRequestArgs(["--trust-proof-realm", "", "https://api.example.com"]),
    ).toThrowError(/requires a value|must not be empty/);
  });

  it.each([
    { name: "relayed third-party realm", realm: "target.example", amount: "0" },
    {
      name: "multi-zero relayed realm",
      realm: "target.example",
      amount: "00",
      recipient: "0x0000000000000000000000000000000000000001",
    },
    { name: "plain HTTP loopback host realm", realm: "127.0.0.1", amount: "0" },
  ])(
    "rejects a zero-amount proof for $name before signing",
    async ({ realm, amount, recipient }) => {
      let requests = 0;
      let authenticated = 0;
      const challenge = proofChallenge(realm, { amount, recipient });
      const server = await startServer((req, res) => {
        requests++;
        if (req.headers.authorization?.startsWith("Payment ")) {
          authenticated++;
          res.end("ok");
          return;
        }
        res.writeHead(402, { "www-authenticate": Challenge.serialize(challenge) });
        res.end("Payment Required");
      });

      const io = { stdout: capture(), stderr: capture() };
      await expect(
        runRequest(["--private-key", testPrivateKey2, "--max-spend", "0", server.url()], io),
      ).rejects.toMatchObject({
        code: "E_PAYMENT",
        message: expect.stringContaining("--trust-proof-realm"),
      });
      expect(requests).toBe(1);
      expect(authenticated).toBe(0);
      expect(io.stderr.text()).toBe("");

      // Direct payAndRetryRequest callers enforce the same realm rule before signing.
      const directResponse = new Response("Payment Required", {
        status: 402,
        headers: { "www-authenticate": Challenge.serialize(challenge) },
      });
      const directOptions = parseRequestArgs([
        "--private-key",
        testPrivateKey2,
        "--max-spend",
        "0",
        server.url(),
      ]);
      await expect(
        payAndRetryRequest(
          directResponse,
          { init: { method: "GET", headers: new Headers() }, url: server.url() },
          directOptions,
          capture(),
        ),
      ).rejects.toMatchObject({ code: "E_PAYMENT" });
      expect(authenticated).toBe(0);
    },
  );

  it("escapes control characters in refused proof realm error messages", () => {
    let caught: unknown;
    try {
      validateProofRealm(proofChallenge("bad\x1b]0;realm"), "https://other.example/resource", {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "E_PAYMENT" });
    expect((caught as Error).message).not.toContain("\x1b");
    expect((caught as Error).message).toContain("\\u001b");
    expect((caught as Error).message).toContain(
      "pass --trust-proof-realm with the exact realm to allow it for this request",
    );
    expect((caught as Error).message).not.toContain("--trust-proof-realm 'bad");

    let zwjCaught: unknown;
    try {
      validateProofRealm(
        proofChallenge("issuer\u200d.example"),
        "https://other.example/resource",
        {},
      );
    } catch (error) {
      zwjCaught = error;
    }
    expect(zwjCaught).toMatchObject({ code: "E_PAYMENT" });
    expect((zwjCaught as Error).message).toContain("\\u200d");
    expect((zwjCaught as Error).message).toContain(
      "pass --trust-proof-realm with the exact realm to allow it for this request",
    );

    let printableCaught: unknown;
    try {
      validateProofRealm(proofChallenge("target.example"), "https://other.example/resource", {});
    } catch (error) {
      printableCaught = error;
    }
    expect(printableCaught).toMatchObject({ code: "E_PAYMENT" });
    expect((printableCaught as Error).message).toContain(
      "pass --trust-proof-realm target.example to allow it for this request",
    );

    // Non-ASCII quotes, whitespace, shell punctuation, and leading dashes omit the bare snippet.
    for (const realm of [
      "demo’; Write-Output MARKER; #",
      "realm with spaces",
      "--leading-dash",
      "@splat.example",
    ]) {
      let unsafeCaught: unknown;
      try {
        validateProofRealm(proofChallenge(realm), "https://other.example/resource", {});
      } catch (error) {
        unsafeCaught = error;
      }
      expect(unsafeCaught).toMatchObject({ code: "E_PAYMENT" });
      const message = (unsafeCaught as Error).message;
      expect(message).toContain(
        "pass --trust-proof-realm with the exact realm to allow it for this request",
      );
      expect(message).not.toContain(`--trust-proof-realm ${realm}`);
      expect(message).not.toContain("--trust-proof-realm '");
    }
  });

  it.each(["0", "00"])("refuses amount %s instead of paying on EVM", async (amount) => {
    const evmChallenge = Challenge.from({
      id: "evm-charge",
      realm: "other.example",
      method: "evm",
      intent: "charge",
      request: {
        amount: "100000",
        currency: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        recipient: "0x00000000000000000000000000000000000000a1",
        methodDetails: { chainId: 8453 },
      },
    });
    const header = [proofChallenge("target.example", { amount }), evmChallenge]
      .map(Challenge.serialize)
      .join(", ");

    let requests = 0;
    let paidAttempts = 0;
    const server = await startServer((req, res) => {
      requests++;
      if (req.headers.authorization?.startsWith("Payment ")) {
        paidAttempts++;
        res.end("paid");
        return;
      }
      res.writeHead(402, { "www-authenticate": header });
      res.end("Payment Required");
    });

    const response = new Response("Payment Required", {
      status: 402,
      headers: { "www-authenticate": header },
    });
    const options = parseRequestArgs(["--funding", "auto", server.url()]);
    expect(await selectPayment(response, options, server.url())).toEqual({ kind: "tempo" });

    const io = { stdout: capture(), stderr: capture() };
    await expect(
      runRequest(["--funding", "auto", "--private-key", testPrivateKey2, server.url()], io),
    ).rejects.toMatchObject({
      code: "E_PAYMENT",
      message: expect.stringContaining("--trust-proof-realm"),
    });
    expect(requests).toBe(1);
    expect(paidAttempts).toBe(0);
  });

  it("selects a canonical zero-amount proof ahead of a non-canonical all-zero offer", async () => {
    const nonCanonical = proofChallenge("target.example", { id: "non-canonical", amount: "00" });
    const canonical = proofChallenge("target.example", { id: "canonical", amount: "0" });
    const header = [nonCanonical, paidChargeChallenge("target.example"), canonical]
      .map(Challenge.serialize)
      .join(", ");

    const response = new Response("Payment Required", {
      status: 402,
      headers: { "www-authenticate": header },
    });
    const options = parseRequestArgs([
      "--trust-proof-realm",
      "target.example",
      "https://relay.example/resource",
    ]);
    const prepared = preparePaymentChallenge(response, options, "https://relay.example/resource");
    expect(prepared.challenge.id).toBe("canonical");

    let receivedCredential: string | undefined;
    const server = await startServer((req, res) => {
      if (req.headers.authorization?.startsWith("Payment ")) {
        receivedCredential = req.headers.authorization;
        res.end("canonical ok");
        return;
      }
      res.writeHead(402, { "www-authenticate": header });
      res.end("Payment Required");
    });
    const io = { stdout: capture(), stderr: capture() };
    await runRequest(
      [
        "--private-key",
        testPrivateKey2,
        "--max-spend",
        "0",
        "--trust-proof-realm",
        "target.example",
        server.url(),
      ],
      io,
    );
    expect(io.stdout.text()).toBe("canonical ok");
    expect(receivedCredential).toBeDefined();
    expect(Credential.deserialize(receivedCredential!).challenge.id).toBe("canonical");
  });

  it("refuses a non-canonical zero-amount offer instead of selecting a later paid charge", async () => {
    const header = [proofChallenge("local", { amount: "00" }), paidChargeChallenge("local")]
      .map(Challenge.serialize)
      .join(", ");
    let requests = 0;
    const server = await startServer((_req, res) => {
      requests++;
      res.writeHead(402, { "www-authenticate": header });
      res.end();
    });
    const io = { stdout: capture(), stderr: capture() };
    await expect(
      runRequest(
        [
          "--private-key",
          testPrivateKey2,
          "--max-spend",
          "1",
          "--trust-proof-realm",
          "local",
          server.url(),
        ],
        io,
      ),
    ).rejects.toMatchObject({
      code: "E_PAYMENT",
      message: expect.stringContaining(
        "Payment amount must be a canonical non-negative integer string",
      ),
    });
    expect(requests).toBe(1);
    expect(io.stderr.text()).toBe("");
  });

  it("prefers an owned or trusted zero-amount proof over an earlier foreign-realm proof without falling back to paid offers", async () => {
    const foreign = proofChallenge("other.example", { id: "foreign-proof" });
    const owned = proofChallenge("api.example.com", { id: "owned-proof" });
    const paid = paidChargeChallenge("api.example.com", "15000");
    const url = "https://api.example.com/resource";
    const options = parseRequestArgs([url]);

    // [foreign proof, owned proof] -> selects owned proof without opt-in.
    const ownedFirst = preparePaymentChallenge(
      new Response("Payment Required", {
        status: 402,
        headers: { "www-authenticate": [foreign, owned].map(Challenge.serialize).join(", ") },
      }),
      options,
      url,
    );
    expect(ownedFirst.challenge.id).toBe("owned-proof");
    expect(() => validateProofRealm(ownedFirst.challenge, url, options)).not.toThrow();

    // [foreign proof, paid charge, owned proof] -> selects owned proof instead of paying.
    const ownedOverPaid = preparePaymentChallenge(
      new Response("Payment Required", {
        status: 402,
        headers: {
          "www-authenticate": [foreign, paid, owned].map(Challenge.serialize).join(", "),
        },
      }),
      options,
      url,
    );
    expect(ownedOverPaid.challenge.id).toBe("owned-proof");

    // [foreign proof, paid charge] -> keeps foreign proof so validateProofRealm refuses instead of paying.
    const foreignOverPaid = preparePaymentChallenge(
      new Response("Payment Required", {
        status: 402,
        headers: { "www-authenticate": [foreign, paid].map(Challenge.serialize).join(", ") },
      }),
      options,
      url,
    );
    expect(foreignOverPaid.challenge.id).toBe("foreign-proof");
    expect(() => validateProofRealm(foreignOverPaid.challenge, url, options)).toThrow(
      /--trust-proof-realm/,
    );

    // End-to-end: [foreign proof A, trusted proof B] signs B when --trust-proof-realm B is passed.
    const trusted = proofChallenge("trusted.example", { id: "trusted-proof" });
    const header = [foreign, trusted].map(Challenge.serialize).join(", ");
    let receivedCredential: string | undefined;
    const server = await startServer((req, res) => {
      if (req.headers.authorization?.startsWith("Payment ")) {
        receivedCredential = req.headers.authorization;
        res.end("trusted ok");
        return;
      }
      res.writeHead(402, { "www-authenticate": header });
      res.end("Payment Required");
    });
    const io = { stdout: capture(), stderr: capture() };
    await runRequest(
      [
        "--private-key",
        testPrivateKey2,
        "--max-spend",
        "0",
        "--trust-proof-realm",
        "trusted.example",
        server.url(),
      ],
      io,
    );
    expect(io.stdout.text()).toBe("trusted ok");
    expect(receivedCredential).toBeDefined();
    expect(Credential.deserialize(receivedCredential!).challenge.id).toBe("trusted-proof");
  });

  it("does not promote an expired trusted proof over a foreign-realm proof when paired with EVM", async () => {
    const foreign = proofChallenge("other.example", { id: "foreign-proof" });
    const expiredOwned = Challenge.from({
      id: "expired-owned-proof",
      realm: "api.example.com",
      method: "tempo",
      intent: "charge",
      expires: "2020-01-01T00:00:00.000Z",
      request: {
        amount: "0",
        currency: usdc,
        methodDetails: { chainId: 4217 },
      },
    });
    const validOwned = proofChallenge("api.example.com", { id: "valid-owned-proof" });
    const evmChallenge = Challenge.from({
      id: "evm-charge",
      realm: "api.example.com",
      method: "evm",
      intent: "charge",
      request: {
        amount: "100000",
        currency: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        recipient: "0x00000000000000000000000000000000000000a1",
        methodDetails: { chainId: 8453 },
      },
    });
    const url = "https://api.example.com/resource";
    const options = parseRequestArgs(["--funding", "auto", url]);

    // [foreign proof, expired owned proof, EVM] keeps Tempo selected so the realm refusal fires.
    const expiredHeader = [foreign, expiredOwned, evmChallenge].map(Challenge.serialize).join(", ");
    const expiredResponse = new Response("Payment Required", {
      status: 402,
      headers: { "www-authenticate": expiredHeader },
    });
    expect(preparePaymentChallenge(expiredResponse, options, url).challenge.id).toBe(
      "foreign-proof",
    );
    expect(await selectPayment(expiredResponse, options, url)).toEqual({ kind: "tempo" });

    // [foreign proof, expired owned proof, valid owned proof] skips expired and selects valid.
    const withValid = preparePaymentChallenge(
      new Response("Payment Required", {
        status: 402,
        headers: {
          "www-authenticate": [foreign, expiredOwned, validOwned]
            .map(Challenge.serialize)
            .join(", "),
        },
      }),
      options,
      url,
    );
    expect(withValid.challenge.id).toBe("valid-owned-proof");
  });

  it("rejects zero-amount proof challenges in MACH transfer", async () => {
    const machProof = Challenge.from({
      id: "mach-proof",
      realm: "target.example",
      method: "tempo",
      intent: "charge",
      request: {
        amount: "0",
        currency: usdc,
        methodDetails: { chainId: 4217, machineTokenEnabled: true },
      },
    });
    await expect(
      transferMach({
        options: {
          network: "mainnet",
          "max-spend": "1",
          "mpp-challenge": Challenge.serialize(machProof),
        },
      }),
    ).rejects.toMatchObject({
      code: "E_PAYMENT",
      message: expect.stringContaining("zero-amount proof"),
    });
  });

  it("skips untrusted or non-canonical zero-amount proofs in session fallback advice", () => {
    const recipient = "0x0000000000000000000000000000000000000001";
    const session = Challenge.from({
      id: "session-offer",
      realm: "api.example.com",
      method: "tempo",
      intent: "session",
      request: {
        amount: "1000",
        currency: usdc,
        recipient,
        methodDetails: { chainId: 4217, sessionProtocol: "v2" },
      },
    });
    const untrustedProof = Challenge.from({
      id: "untrusted-proof",
      realm: "other.example",
      method: "tempo",
      intent: "charge",
      request: {
        amount: "0",
        currency: usdc,
        recipient,
        methodDetails: { chainId: 4217 },
      },
    });
    const nonCanonicalProof = Challenge.from({
      id: "non-canonical-proof",
      realm: "api.example.com",
      method: "tempo",
      intent: "charge",
      request: {
        amount: "00",
        currency: usdc,
        recipient,
        methodDetails: { chainId: 4217 },
      },
    });
    const trustedProof = Challenge.from({
      id: "trusted-proof",
      realm: "api.example.com",
      method: "tempo",
      intent: "charge",
      request: {
        amount: "0",
        currency: usdc,
        recipient,
        methodDetails: { chainId: 4217 },
      },
    });
    const paidCharge = paidChargeChallenge("api.example.com", "15000");
    const options = parseRequestArgs(["https://api.example.com/v1"]);

    // A charge retry would refuse either proof rather than selecting the later paid charge.
    for (const proof of [untrustedProof, nonCanonicalProof]) {
      const blockedHeader = [session, proof, paidCharge].map(Challenge.serialize).join(", ");
      expect(
        chargeChallengeFromHeader(blockedHeader, session, options, "https://api.example.com/v1"),
      ).toBeUndefined();
      expect(
        chargeFallbackError(
          blockedHeader,
          session,
          options,
          new Error("session failed"),
          "https://api.example.com/v1",
        ),
      ).toBeUndefined();
    }

    // A payable paid charge that precedes a proof remains the selected offer.
    for (const offers of [
      [session, paidCharge, untrustedProof],
      [session, paidCharge, nonCanonicalProof],
      [session, paidCharge, trustedProof],
    ]) {
      const fallbackHeader = offers.map(Challenge.serialize).join(", ");
      expect(
        chargeChallengeFromHeader(fallbackHeader, session, options, "https://api.example.com/v1")
          ?.id,
      ).toBe("paid-charge");
      expect(
        chargeFallbackError(
          fallbackHeader,
          session,
          options,
          new Error("session failed"),
          "https://api.example.com/v1",
        )?.message,
      ).toContain("--max-spend 0.015 --payment-intent charge");
    }

    // When a foreign proof precedes a paid charge and a later owned proof exists, retry promotes
    // the owned proof, so fallback advice selects the owned proof.
    const promotedHeader = [session, untrustedProof, paidCharge, trustedProof]
      .map(Challenge.serialize)
      .join(", ");
    expect(
      chargeChallengeFromHeader(promotedHeader, session, options, "https://api.example.com/v1")?.id,
    ).toBe("trusted-proof");

    // When only an untrusted zero proof is present, no charge fallback is recommended.
    const untrustedOnly = [session, untrustedProof].map(Challenge.serialize).join(", ");
    expect(
      chargeFallbackError(
        untrustedOnly,
        session,
        options,
        new Error("session failed"),
        "https://api.example.com/v1",
      ),
    ).toBeUndefined();

    // A canonical zero proof owned by the request origin or explicitly trusted is allowed.
    const ownedHeader = [session, trustedProof, paidCharge].map(Challenge.serialize).join(", ");
    expect(
      chargeChallengeFromHeader(ownedHeader, session, options, "https://api.example.com/v1")?.id,
    ).toBe("trusted-proof");
    const trustedOptions = parseRequestArgs([
      "--trust-proof-realm",
      "other.example",
      "https://api.example.com/v1",
    ]);
    expect(
      chargeChallengeFromHeader(
        untrustedOnly,
        session,
        trustedOptions,
        "https://api.example.com/v1",
      )?.id,
    ).toBe("untrusted-proof");
  });

  it("skips owned zero-amount proofs with conflicting requirement networks and promotes ones that omit methodDetails.chainId", () => {
    const session = Challenge.from({
      id: "session-offer",
      realm: "api.example.com",
      method: "tempo",
      intent: "session",
      request: {
        amount: "1000",
        currency: usdc,
        recipient: "0x0000000000000000000000000000000000000001",
        methodDetails: { chainId: 4217 },
      },
    });
    const foreignProof = proofChallenge("other.example", { id: "foreign-proof" });
    const conflictingNetworkProof = Challenge.from({
      id: "conflicting-network-proof",
      realm: "api.example.com",
      method: "tempo",
      intent: "charge",
      request: {
        amount: "0",
        currency: usdc,
        network: "eip155:8453",
        methodDetails: { chainId: 4217 },
      },
    });
    const omittedChainIdConflictingNetworkProof = Challenge.from({
      id: "omitted-chain-id-conflicting-network-proof",
      realm: "api.example.com",
      method: "tempo",
      intent: "charge",
      request: {
        amount: "0",
        currency: usdc,
        network: "eip155:8453",
        methodDetails: {},
      },
    });
    const omittedChainIdProof = Challenge.from({
      id: "omitted-chain-id-proof",
      realm: "api.example.com",
      method: "tempo",
      intent: "charge",
      request: {
        amount: "0",
        currency: usdc,
        methodDetails: {},
      },
    });
    const validOwnedProof = proofChallenge("api.example.com", { id: "valid-owned-proof" });
    const options = parseRequestArgs(["https://api.example.com/v1"]);

    // Skips conflicting owned proofs and promotes a valid owned proof that omits methodDetails.chainId.
    const promotedOmittedChainId = preparePaymentChallenge(
      new Response(null, {
        status: 402,
        headers: {
          "www-authenticate": [
            foreignProof,
            conflictingNetworkProof,
            omittedChainIdConflictingNetworkProof,
            omittedChainIdProof,
          ]
            .map(Challenge.serialize)
            .join(", "),
        },
      }),
      options,
      "https://api.example.com/v1",
    );
    expect(promotedOmittedChainId.challenge.id).toBe("omitted-chain-id-proof");

    // Skips conflicting owned proofs and promotes the explicit-chainId owned proof.
    const promoted = preparePaymentChallenge(
      new Response(null, {
        status: 402,
        headers: {
          "www-authenticate": [
            foreignProof,
            conflictingNetworkProof,
            omittedChainIdConflictingNetworkProof,
            validOwnedProof,
          ]
            .map(Challenge.serialize)
            .join(", "),
        },
      }),
      options,
      "https://api.example.com/v1",
    );
    expect(promoted.challenge.id).toBe("valid-owned-proof");

    // Without a valid owned proof, keeps the initial foreign proof so realm validation refuses it.
    const keptForeign = preparePaymentChallenge(
      new Response(null, {
        status: 402,
        headers: {
          "www-authenticate": [
            foreignProof,
            conflictingNetworkProof,
            omittedChainIdConflictingNetworkProof,
          ]
            .map(Challenge.serialize)
            .join(", "),
        },
      }),
      options,
      "https://api.example.com/v1",
    );
    expect(keptForeign.challenge.id).toBe("foreign-proof");

    // Session fallback promotes valid owned proofs (including omitted chainId) and omits advice when only invalid owned proofs exist.
    const fallbackOmittedHeader = [
      session,
      foreignProof,
      conflictingNetworkProof,
      omittedChainIdConflictingNetworkProof,
      omittedChainIdProof,
    ]
      .map(Challenge.serialize)
      .join(", ");
    expect(
      chargeChallengeFromHeader(
        fallbackOmittedHeader,
        session,
        options,
        "https://api.example.com/v1",
      )?.id,
    ).toBe("omitted-chain-id-proof");

    const fallbackPromotedHeader = [
      session,
      foreignProof,
      conflictingNetworkProof,
      omittedChainIdConflictingNetworkProof,
      validOwnedProof,
    ]
      .map(Challenge.serialize)
      .join(", ");
    expect(
      chargeChallengeFromHeader(
        fallbackPromotedHeader,
        session,
        options,
        "https://api.example.com/v1",
      )?.id,
    ).toBe("valid-owned-proof");

    for (const invalidOffers of [
      [session, foreignProof, conflictingNetworkProof],
      [session, conflictingNetworkProof],
      [session, omittedChainIdConflictingNetworkProof],
    ]) {
      const header = invalidOffers.map(Challenge.serialize).join(", ");
      expect(
        chargeChallengeFromHeader(header, session, options, "https://api.example.com/v1"),
      ).toBeUndefined();
      expect(
        chargeFallbackError(
          header,
          session,
          options,
          new Error("session failed"),
          "https://api.example.com/v1",
        ),
      ).toBeUndefined();
    }
  });

  it("keeps the proof-realm refusal when paired with an unfunded MACH session", async () => {
    const machSession = Challenge.from({
      id: "mach-session",
      realm: "target.example",
      method: "tempo",
      intent: "session",
      request: {
        amount: "1000",
        currency: machineTokenDeployments[4217].token,
        recipient: "0x0000000000000000000000000000000000000001",
        methodDetails: {
          chainId: 4217,
          sessionProtocol: "v2",
          feeToken: usdc,
        },
      },
    });
    const header = [machSession, proofChallenge("target.example")]
      .map(Challenge.serialize)
      .join(", ");
    const server = await startServer((_req, res) => {
      res.writeHead(402, { "www-authenticate": header });
      res.end("Payment Required");
    });

    await expect(
      runRequest(["--private-key", testPrivateKey2, server.url()], {
        stdout: capture(),
        stderr: capture(),
      }),
    ).rejects.toMatchObject({
      code: "E_PAYMENT",
      message: expect.stringContaining("--trust-proof-realm"),
    });
  });

  it("enforces proof realm and cross-origin redirect flags through the request CLI entrypoint", async () => {
    const challenge = proofChallenge("target.example");
    const target = await startServer((req, res) => {
      if (req.headers.authorization?.startsWith("Payment ")) {
        res.end("cli ok");
        return;
      }
      res.writeHead(402, { "www-authenticate": Challenge.serialize(challenge) });
      res.end("Payment Required");
    });
    const origin = await startServer((_req, res) => {
      res.writeHead(302, { location: target.url("/paid") });
      res.end();
    });
    const cli = async (...argv: string[]) => {
      try {
        return {
          ...(await exec(process.execPath, [cliBundle("request"), ...argv], {
            env: {
              ...process.env,
              TEMPO_WALLET_NETWORK: "mainnet",
              TEMPO_PRIVATE_KEY: testPrivateKey2,
            },
          })),
          code: 0,
        };
      } catch (error) {
        return error as { stdout: string; stderr: string; code: number };
      }
    };

    const refusedRedirect = await cli("-L", origin.url("/go"));
    expect(refusedRedirect.code).toBe(4);
    expect(`${refusedRedirect.stdout}${refusedRedirect.stderr}`).toContain(
      "--allow-cross-origin-payment",
    );

    const refusedRealm = await cli("-L", "--allow-cross-origin-payment", origin.url("/go"));
    expect(refusedRealm.code).toBe(4);
    expect(`${refusedRealm.stdout}${refusedRealm.stderr}`).toContain("--trust-proof-realm");

    const allowed = await cli(
      "-L",
      "--allow-cross-origin-payment",
      "--trust-proof-realm",
      "target.example",
      origin.url("/go"),
    );
    expect(allowed.code).toBe(0);
    expect(allowed.stdout).toBe("cli ok");
  });

  it("allows an explicitly trusted delegate realm and still rejects other realms", async () => {
    const account = privateKeyToAccount(testPrivateKey2);
    let receivedCredential: string | undefined;
    const challenge = proofChallenge("target.example", { id: "delegate-proof" });
    const server = await startServer((req, res) => {
      if (req.headers.authorization?.startsWith("Payment ")) {
        receivedCredential = req.headers.authorization;
        res.end("ok");
        return;
      }
      res.writeHead(402, { "www-authenticate": Challenge.serialize(challenge) });
      res.end("Payment Required");
    });

    // Trusting a different realm still refuses target.example.
    await expect(
      runRequest(
        ["--private-key", testPrivateKey2, "--trust-proof-realm", "other.example", server.url()],
        { stdout: capture(), stderr: capture() },
      ),
    ).rejects.toMatchObject({ code: "E_PAYMENT" });
    expect(receivedCredential).toBeUndefined();

    // Explicitly trusting target.example allows signing for that exact realm.
    const io = { stdout: capture(), stderr: capture() };
    await runRequest(
      [
        "--private-key",
        testPrivateKey2,
        "--max-spend",
        "0",
        "--trust-proof-realm",
        "target.example",
        server.url(),
      ],
      io,
    );
    expect(io.stdout.text()).toBe("ok");
    expect(receivedCredential).toBeDefined();
    const deserialized = Credential.deserialize<{ signature: Hex; type: string }>(
      receivedCredential!,
    );
    expect(deserialized.payload.type).toBe("proof");
    const valid = await verifyTypedData({
      address: account.address,
      ...Proof.typedData({
        account: account.address,
        chainId: 4217,
        challengeId: "delegate-proof",
        realm: "target.example",
      }),
      signature: deserialized.payload.signature,
    });
    expect(valid).toBe(true);
  });

  it.each([
    {
      url: "https://api.example.com/resource",
      realm: "api.example.com",
      origin: "https://api.example.com",
    },
    {
      url: "https://api.example.com:443/resource",
      realm: "API.EXAMPLE.COM",
      origin: "https://api.example.com",
    },
  ])(
    "signs a zero-amount proof without opt-in when $url owns realm $realm",
    async ({ url, realm, origin }) => {
      const account = privateKeyToAccount(testPrivateKey2);
      const challenge = proofChallenge(realm, { id: "same-service-proof" });
      const mockAgent = new MockAgent();
      mockAgent.disableNetConnect();
      let receivedAuth: string | undefined;
      mockAgent
        .get(origin)
        .intercept({ method: "GET", path: "/resource" })
        .reply((opts) => {
          const headers = opts.headers as Record<string, string> | string[];
          if (Array.isArray(headers)) {
            for (let index = 0; index < headers.length; index += 2) {
              if (headers[index]?.toLowerCase() === "authorization") {
                receivedAuth = headers[index + 1];
              }
            }
          } else {
            receivedAuth = headers.authorization ?? headers.Authorization;
          }
          return { statusCode: 200, data: "verified" };
        });
      try {
        const challengeResponse = new Response("Payment Required", {
          status: 402,
          headers: { "www-authenticate": Challenge.serialize(challenge) },
        });
        const options = parseRequestArgs([
          "--private-key",
          testPrivateKey2,
          "--max-spend",
          "0",
          url,
        ]);
        const response = await payAndRetryRequest(
          challengeResponse,
          { init: { dispatcher: mockAgent, headers: new Headers(), method: "GET" }, url },
          options,
          capture(),
        );
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("verified");
        expect(receivedAuth).toBeDefined();
        const deserialized = Credential.deserialize<{ signature: Hex; type: string }>(
          receivedAuth!,
        );
        expect(deserialized.payload.type).toBe("proof");
        const valid = await verifyTypedData({
          address: account.address,
          ...Proof.typedData({
            account: account.address,
            chainId: 4217,
            challengeId: "same-service-proof",
            realm,
          }),
          signature: deserialized.payload.signature,
        });
        expect(valid).toBe(true);
      } finally {
        await mockAgent.close();
      }
    },
  );

  it.each([
    { url: "https://relay.example/resource", realm: "api.example.com" },
    { url: "https://api.example.com:8443/resource", realm: "api.example.com" },
    { url: "http://api.example.com/resource", realm: "api.example.com" },
  ])("rejects a zero-amount proof for $realm from $url without opt-in", async ({ url, realm }) => {
    const challenge = proofChallenge(realm);
    const challengeResponse = new Response("Payment Required", {
      status: 402,
      headers: { "www-authenticate": Challenge.serialize(challenge) },
    });
    const options = parseRequestArgs(["--private-key", testPrivateKey2, "--max-spend", "0", url]);
    await expect(
      payAndRetryRequest(
        challengeResponse,
        { init: { headers: new Headers(), method: "GET" }, url },
        options,
        capture(),
      ),
    ).rejects.toMatchObject({ code: "E_PAYMENT" });
  });
});

describe("pre-payment cross-origin redirect handling", () => {
  it.each([
    {
      name: "302 -> 402 paid charge",
      status: 302,
      challenge: paidChargeChallenge("other.example"),
    },
    {
      name: "307 -> 402 zero-amount proof",
      status: 307,
      challenge: proofChallenge("other.example"),
    },
  ])("refuses to pay after a cross-origin $name by default", async ({ status, challenge }) => {
    let targetRequests = 0;
    const targetAuthorization: (string | undefined)[] = [];
    const target = await startServer((req, res) => {
      targetRequests++;
      targetAuthorization.push(req.headers.authorization);
      res.writeHead(402, { "www-authenticate": Challenge.serialize(challenge) });
      res.end("Payment Required");
    });
    const origin = await startServer((_req, res) => {
      res.writeHead(status, { location: target.url("/paid?invoice=test") });
      res.end();
    });

    const io = { stdout: capture(), stderr: capture() };
    await expect(
      runRequest(
        ["-L", "--bearer", "loopback-token", "--private-key", testPrivateKey2, origin.url("/go")],
        io,
      ),
    ).rejects.toMatchObject({
      code: "E_PAYMENT",
      message: `Refusing to pay after a cross-origin redirect from ${origin.origin} to ${target.origin}; verify the redirect before retrying with --allow-cross-origin-payment`,
    });
    expect(targetRequests).toBe(1);
    expect(targetAuthorization).toEqual([undefined]);
    expect(io.stderr.text()).toBe("");
  });

  it("still allows --dry-run to inspect a 402 after a cross-origin redirect without paying", async () => {
    let targetAuthenticated = 0;
    const challenge = proofChallenge("other.example");
    const target = await startServer((req, res) => {
      if (req.headers.authorization?.startsWith("Payment ")) {
        targetAuthenticated++;
        res.end("paid");
        return;
      }
      res.writeHead(402, { "www-authenticate": Challenge.serialize(challenge) });
      res.end("Payment Required");
    });
    const origin = await startServer((_req, res) => {
      res.writeHead(302, { location: target.url("/paid") });
      res.end();
    });

    const io = { stdout: capture(), stderr: capture() };
    await runRequest(["-L", "--dry-run", "--private-key", testPrivateKey2, origin.url("/go")], io);
    expect(JSON.parse(io.stdout.text())).toMatchObject({
      payment_required: true,
      amount: "0",
    });
    expect(targetAuthenticated).toBe(0);
  });

  it("allows paying a 402 after a same-origin redirect", async () => {
    const seen: { url: string | undefined; authenticated: boolean }[] = [];
    const challenge = proofChallenge("local");
    const server = await startServer((req, res) => {
      seen.push({
        url: req.url,
        authenticated: Boolean(req.headers.authorization?.startsWith("Payment ")),
      });
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/paid" });
        res.end();
        return;
      }
      if (req.headers.authorization?.startsWith("Payment ")) {
        res.end("same-origin ok");
        return;
      }
      res.writeHead(402, { "www-authenticate": Challenge.serialize(challenge) });
      res.end("Payment Required");
    });

    const io = { stdout: capture(), stderr: capture() };
    await runRequest(
      [
        "-L",
        "--private-key",
        testPrivateKey2,
        "--trust-proof-realm",
        "local",
        server.url("/redirect"),
      ],
      io,
    );
    expect(io.stdout.text()).toBe("same-origin ok");
    expect(seen).toEqual([
      { url: "/redirect", authenticated: false },
      { url: "/paid", authenticated: false },
      { url: "/paid", authenticated: true },
    ]);
  });

  it("allows paying after a cross-origin redirect with --allow-cross-origin-payment while blocking post-payment cross-origin redirects", async () => {
    let thirdOriginRequests = 0;
    const third = await startServer((_req, res) => {
      thirdOriginRequests++;
      res.end("third");
    });
    const challenge = proofChallenge("target-realm");
    const target = await startServer((req, res) => {
      if (req.headers.authorization?.startsWith("Payment ")) {
        if (req.url === "/redirect-after-pay") {
          res.writeHead(302, { location: third.url("/other") });
          res.end();
          return;
        }
        res.end("cross-origin allowed");
        return;
      }
      res.writeHead(402, { "www-authenticate": Challenge.serialize(challenge) });
      res.end("Payment Required");
    });
    const origin = await startServer((req, res) => {
      res.writeHead(302, { location: target.url(req.url ?? "/paid") });
      res.end();
    });

    // Explicit opt-in succeeds for the redirected origin.
    const io = { stdout: capture(), stderr: capture() };
    await runRequest(
      [
        "-L",
        "--allow-cross-origin-payment",
        "--trust-proof-realm",
        "target-realm",
        "--private-key",
        testPrivateKey2,
        origin.url("/paid"),
      ],
      io,
    );
    expect(io.stdout.text()).toBe("cross-origin allowed");

    // Post-payment cross-origin redirect is still blocked by fetchPaidRequest.
    await expect(
      runRequest(
        [
          "-L",
          "--allow-cross-origin-payment",
          "--trust-proof-realm",
          "target-realm",
          "--private-key",
          testPrivateKey2,
          origin.url("/redirect-after-pay"),
        ],
        { stdout: capture(), stderr: capture() },
      ),
    ).rejects.toMatchObject({ code: "E_PAYMENT_OUTCOME_UNKNOWN" });
    expect(thirdOriginRequests).toBe(0);
  });

  it("refuses to pay after a cross-origin redirect round trip back to the requested origin", async () => {
    let authenticated = 0;
    const challenge = proofChallenge("roundtrip-realm");
    let hopOrigin = "";
    const origin = await startServer((req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: `${hopOrigin}/bounce` });
        res.end();
        return;
      }
      if (req.headers.authorization?.startsWith("Payment ")) {
        authenticated++;
        res.end("roundtrip ok");
        return;
      }
      res.writeHead(402, { "www-authenticate": Challenge.serialize(challenge) });
      res.end("Payment Required");
    });
    const hop = await startServer((_req, res) => {
      res.writeHead(302, { location: origin.url("/paid") });
      res.end();
    });
    hopOrigin = hop.origin;

    await expect(
      runRequest(["-L", "--private-key", testPrivateKey2, origin.url("/start")], {
        stdout: capture(),
        stderr: capture(),
      }),
    ).rejects.toMatchObject({
      code: "E_PAYMENT",
      message: expect.stringContaining(`via ${hop.origin}`),
    });
    expect(authenticated).toBe(0);

    const io = { stdout: capture(), stderr: capture() };
    await runRequest(
      [
        "-L",
        "--allow-cross-origin-payment",
        "--trust-proof-realm",
        "roundtrip-realm",
        "--private-key",
        testPrivateKey2,
        origin.url("/start"),
      ],
      io,
    );
    expect(io.stdout.text()).toBe("roundtrip ok");
    expect(authenticated).toBe(1);
  });
});
