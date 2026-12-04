import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { Challenge, Credential } from "mppx";
import { Proof } from "mppx/tempo";
import { MockAgent } from "undici";
import { verifyTypedData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";

import { parseRequestArgs } from "../src/request/args.js";
import {
  isZeroAmountProofChallenge,
  originOwnsRealm,
  validateProofRealm,
} from "../src/request/challenge.js";
import { payAndRetryRequest } from "../src/request/charge.js";
import { runRequest } from "../src/request/run.js";
import { cliBundle } from "./cli-bundle.js";
import { testPrivateKey2, usdc } from "./helpers.js";

const exec = promisify(execFile);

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
  overrides: { amount?: string; id?: string; chainId?: number } = {},
) {
  return Challenge.from({
    id: overrides.id ?? "proof-challenge",
    realm,
    method: "tempo",
    intent: "charge",
    request: {
      amount: overrides.amount ?? "0",
      currency: usdc,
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
    expect(isZeroAmountProofChallenge(paidChargeChallenge("api.example.com", "1"))).toBe(false);
  });

  it("rejects empty --trust-proof-realm values", () => {
    expect(() =>
      parseRequestArgs(["--trust-proof-realm", "", "https://api.example.com"]),
    ).toThrowError(/requires a value|must not be empty/);
  });

  it.each([
    { name: "relayed third-party realm", realm: "target.example", amount: "0" },
    { name: "multi-zero relayed realm", realm: "target.example", amount: "00" },
    { name: "plain HTTP loopback host realm", realm: "127.0.0.1", amount: "0" },
  ])("rejects a zero-amount proof for $name before signing", async ({ realm, amount }) => {
    let requests = 0;
    let authenticated = 0;
    const challenge = proofChallenge(realm, { amount });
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
  });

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
    let targetAuthenticated = 0;
    const target = await startServer((req, res) => {
      targetRequests++;
      if (req.headers.authorization?.startsWith("Payment ")) {
        targetAuthenticated++;
        res.end("paid");
        return;
      }
      res.writeHead(402, { "www-authenticate": Challenge.serialize(challenge) });
      res.end("Payment Required");
    });
    const origin = await startServer((_req, res) => {
      res.writeHead(status, { location: target.url("/paid") });
      res.end();
    });

    const io = { stdout: capture(), stderr: capture() };
    await expect(
      runRequest(["-L", "--private-key", testPrivateKey2, origin.url("/go")], io),
    ).rejects.toMatchObject({
      code: "E_PAYMENT",
      message: expect.stringContaining("--allow-cross-origin-payment"),
    });
    expect(targetRequests).toBe(1);
    expect(targetAuthenticated).toBe(0);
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
});
