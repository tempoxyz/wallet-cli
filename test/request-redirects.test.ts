import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runRequest } from "../src/request/run.js";
import { useTempHome } from "./helpers.js";

type RecordedRequest = {
  body: string;
  headers: IncomingMessage["headers"];
  method: string | undefined;
  url: string | undefined;
};

const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
) {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  const origin = `http://127.0.0.1:${address.port}`;
  return { origin, url: (path: string) => `${origin}${path}` };
}

async function recordRequest(req: IncomingMessage): Promise<RecordedRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return {
    body: Buffer.concat(chunks).toString("utf8"),
    headers: req.headers,
    method: req.method,
    url: req.url,
  };
}

function captureStdout() {
  let text = "";
  return {
    write(chunk: string | Uint8Array) {
      text += Buffer.from(chunk).toString("utf8");
      return true;
    },
    text: () => text,
  };
}

describe("request redirects", () => {
  it.each([307, 308])(
    "strips custom and credential headers on cross-origin %i redirects while keeping safe negotiation headers",
    async (status) => {
      let seenOther: RecordedRequest | undefined;
      const other = await startServer(async (req, res) => {
        seenOther = await recordRequest(req);
        res.end("other");
      });
      const origin = await startServer((_req, res) => {
        res.writeHead(status, { location: other.url("/target") });
        res.end();
      });
      const stdout = captureStdout();

      await runRequest(
        [
          "-L",
          "--bearer",
          "bearer-token",
          "--payment-intent",
          "charge",
          "-A",
          "custom-agent/1.0",
          "-e",
          "https://referrer.example/private?k=1",
          "-H",
          "X-Api-Key: api-key-value",
          "-H",
          "X-Custom-Header: custom-value",
          "-H",
          "Cookie: session=abc",
          "-H",
          "Proxy-Authorization: Basic cHJveHk=",
          "-H",
          "Payment-Authorization: Payment token",
          "-H",
          "Accept: application/json",
          "-H",
          "Accept-Language: en-US",
          "-H",
          "Range: bytes=0-3",
          origin.url("/redirect"),
        ],
        { stdout },
      );

      expect(stdout.text()).toBe("other");
      expect(seenOther?.method).toBe("GET");
      expect(seenOther?.headers.authorization).toBeUndefined();
      expect(seenOther?.headers.cookie).toBeUndefined();
      expect(seenOther?.headers["proxy-authorization"]).toBeUndefined();
      expect(seenOther?.headers["payment-authorization"]).toBeUndefined();
      expect(seenOther?.headers["x-api-key"]).toBeUndefined();
      expect(seenOther?.headers["x-custom-header"]).toBeUndefined();
      expect(seenOther?.headers.referer).toBeUndefined();
      expect(seenOther?.headers.accept).toBe("application/json");
      expect(seenOther?.headers["accept-language"]).toBe("en-US");
      expect(seenOther?.headers["accept-payment"]).toBe("tempo/charge");
      expect(seenOther?.headers.range).toBe("bytes=0-3");
      expect(seenOther?.headers["user-agent"]).toBe("custom-agent/1.0");
    },
  );

  it("preserves Range and If-Range on cross-origin 302 GET redirects", async () => {
    let seenOther: RecordedRequest | undefined;
    const other = await startServer(async (req, res) => {
      seenOther = await recordRequest(req);
      res.writeHead(206, { "content-range": "bytes 0-3/10" });
      res.end("part");
    });
    const origin = await startServer((_req, res) => {
      res.writeHead(302, { location: other.url("/object") });
      res.end();
    });
    const stdout = captureStdout();

    await runRequest(
      [
        "-L",
        "-H",
        "Range: bytes=0-3",
        "-H",
        'If-Range: "etag-v1"',
        "-H",
        "X-Api-Key: k",
        origin.url("/dl"),
      ],
      { stdout },
    );

    expect(stdout.text()).toBe("part");
    expect(seenOther?.headers.range).toBe("bytes=0-3");
    expect(seenOther?.headers["if-range"]).toBe('"etag-v1"');
    expect(seenOther?.headers["x-api-key"]).toBeUndefined();
  });

  it.each([
    { status: 307, method: "DELETE" },
    { status: 308, method: "DELETE" },
    { status: 307, method: "PUT" },
    { status: 308, method: "PATCH" },
  ])(
    "refuses cross-origin $status redirects for bodyless $method requests without contacting the target origin",
    async ({ status, method }) => {
      let otherHits = 0;
      const other = await startServer((_req, res) => {
        otherHits += 1;
        res.end("other");
      });
      const origin = await startServer((_req, res) => {
        res.writeHead(status, { location: other.url("/resource") });
        res.end();
      });

      await expect(
        runRequest(["-L", "-X", method, "-H", 'If-Match: "v1"', origin.url("/resource")], {
          stdout: captureStdout(),
        }),
      ).rejects.toMatchObject({
        code: "E_NETWORK",
        exitCode: 3,
        retryable: false,
        message: expect.stringContaining(
          `Refusing to forward ${method} request across origins on HTTP ${status} redirect to ${other.origin}`,
        ),
      });

      expect(otherHits).toBe(0);
    },
  );

  it("preserves method and precondition headers on same-origin 307 DELETE redirects", async () => {
    let seenTarget: RecordedRequest | undefined;
    const origin = await startServer(async (req, res) => {
      if (req.url === "/old") {
        res.writeHead(307, { location: "/new" });
        res.end();
        return;
      }
      seenTarget = await recordRequest(req);
      res.end("deleted");
    });
    const stdout = captureStdout();

    await runRequest(["-L", "-X", "DELETE", "-H", 'If-Match: "v1"', origin.url("/old")], {
      stdout,
    });

    expect(stdout.text()).toBe("deleted");
    expect(seenTarget?.method).toBe("DELETE");
    expect(seenTarget?.headers["if-match"]).toBe('"v1"');
  });

  it.each([
    { status: 307, mode: "file" as const },
    { status: 308, mode: "file" as const },
    { status: 307, mode: "json" as const },
    { status: 308, mode: "form" as const },
  ])(
    "refuses cross-origin $status redirects with a $mode request body without contacting the target origin",
    async ({ status, mode }) => {
      const home = await useTempHome();
      const payloadPath = join(home, "payload.txt");
      await writeFile(payloadPath, "local-file-body");

      let originHits = 0;
      let otherHits = 0;
      const other = await startServer((_req, res) => {
        otherHits += 1;
        res.end("other");
      });
      const origin = await startServer(async (req, res) => {
        originHits += 1;
        await recordRequest(req);
        res.writeHead(status, { location: other.url("/collect") });
        res.end();
      });

      const bodyArgs =
        mode === "file"
          ? ["-d", `@${payloadPath}`]
          : mode === "json"
            ? ["--json", '{"secret":"payload"}']
            : ["-F", `upload=@${payloadPath}`];

      await expect(
        runRequest(
          [
            "-L",
            "--retries",
            "2",
            "--retry-backoff",
            "0",
            "-H",
            "X-Api-Key: api-key-value",
            ...bodyArgs,
            origin.url("/submit"),
          ],
          { stdout: captureStdout() },
        ),
      ).rejects.toMatchObject({
        code: "E_NETWORK",
        exitCode: 3,
        retryable: false,
        message: expect.stringContaining(`HTTP ${status} redirect to ${other.origin}`),
      });

      expect(originHits).toBe(1);
      expect(otherHits).toBe(0);
    },
  );

  it.each([307, 308])(
    "preserves custom headers, standard credentials, method, and file body on same-origin %i redirects",
    async (status) => {
      const home = await useTempHome();
      const payloadPath = join(home, "payload.txt");
      await writeFile(payloadPath, "same-origin-file-body");

      let seenTarget: RecordedRequest | undefined;
      const origin = await startServer(async (req, res) => {
        if (req.url === "/redirect") {
          await recordRequest(req);
          res.writeHead(status, { location: "/target" });
          res.end();
          return;
        }
        seenTarget = await recordRequest(req);
        res.end("same-origin-ok");
      });
      const stdout = captureStdout();

      await runRequest(
        [
          "-L",
          "--bearer",
          "bearer-token",
          "-H",
          "X-Api-Key: api-key-value",
          "-H",
          "Cookie: session=abc",
          "-H",
          "Proxy-Authorization: Basic cHJveHk=",
          "-d",
          `@${payloadPath}`,
          origin.url("/redirect"),
        ],
        { stdout },
      );

      expect(stdout.text()).toBe("same-origin-ok");
      expect(seenTarget?.method).toBe("POST");
      expect(seenTarget?.body).toBe("same-origin-file-body");
      expect(seenTarget?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
      expect(seenTarget?.headers.authorization).toBe("Bearer bearer-token");
      expect(seenTarget?.headers["x-api-key"]).toBe("api-key-value");
      expect(seenTarget?.headers.cookie).toBe("session=abc");
      expect(seenTarget?.headers["proxy-authorization"]).toBe("Basic cHJveHk=");
    },
  );

  it.each([301, 302, 303])(
    "converts cross-origin %i POST redirects to bodyless GET without custom or credential headers",
    async (status) => {
      const home = await useTempHome();
      const payloadPath = join(home, "payload.txt");
      await writeFile(payloadPath, "post-file-body");

      let seenOther: RecordedRequest | undefined;
      const other = await startServer(async (req, res) => {
        seenOther = await recordRequest(req);
        res.end("redirected-get");
      });
      const origin = await startServer(async (req, res) => {
        await recordRequest(req);
        res.writeHead(status, { location: other.url("/target") });
        res.end();
      });
      const stdout = captureStdout();

      await runRequest(
        [
          "-L",
          "--bearer",
          "bearer-token",
          "-H",
          "X-Api-Key: api-key-value",
          "-H",
          "Cookie: session=abc",
          "-H",
          "Proxy-Authorization: Basic cHJveHk=",
          "-d",
          `@${payloadPath}`,
          origin.url("/redirect"),
        ],
        { stdout },
      );

      expect(stdout.text()).toBe("redirected-get");
      expect(seenOther?.method).toBe("GET");
      expect(seenOther?.body).toBe("");
      expect(seenOther?.headers["content-type"]).toBeUndefined();
      expect(seenOther?.headers.authorization).toBeUndefined();
      expect(seenOther?.headers["x-api-key"]).toBeUndefined();
      expect(seenOther?.headers.cookie).toBeUndefined();
      expect(seenOther?.headers["proxy-authorization"]).toBeUndefined();
    },
  );

  it("enforces cross-origin boundaries after an initial same-origin hop", async () => {
    let seenHop2: RecordedRequest | undefined;
    let otherHits = 0;
    const other = await startServer((_req, res) => {
      otherHits += 1;
      res.end("other");
    });
    const origin = await startServer(async (req, res) => {
      if (req.url === "/hop1") {
        await recordRequest(req);
        res.writeHead(307, { location: "/hop2" });
        res.end();
        return;
      }
      seenHop2 = await recordRequest(req);
      res.writeHead(307, { location: other.url("/final") });
      res.end();
    });

    await expect(
      runRequest(
        ["-L", "-H", "X-Api-Key: api-key-value", "--json", '{"ok":true}', origin.url("/hop1")],
        { stdout: captureStdout() },
      ),
    ).rejects.toMatchObject({ code: "E_NETWORK", retryable: false });

    expect(seenHop2?.headers["x-api-key"]).toBe("api-key-value");
    expect(seenHop2?.body).toBe('{"ok":true}');
    expect(otherHits).toBe(0);
  });

  it("refuses redirects to non-HTTP(S) URL schemes", async () => {
    const origin = await startServer((_req, res) => {
      res.writeHead(302, { location: "file:///etc/hosts" });
      res.end();
    });

    await expect(
      runRequest(["-L", origin.url("/redirect")], { stdout: captureStdout() }),
    ).rejects.toMatchObject({
      code: "E_NETWORK",
      retryable: false,
      message: expect.stringContaining("unsupported URL scheme: file"),
    });
  });
});
