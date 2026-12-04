import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Writable } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { parseRequestArgs } from "../src/request/args.js";
import {
  maxSseEventBytes,
  maxSseLineBytes,
  sseToNdjson,
  writeResponseBody,
  type SseLimits,
} from "../src/request/output.js";
import { runRequest } from "../src/request/run.js";
import { useTempHome } from "./helpers.js";

const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const instance = createServer(handler);
  await new Promise<void>((resolve) => instance.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) => {
        instance.closeAllConnections();
        instance.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = instance.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  return `http://127.0.0.1:${address.port}`;
}

function capture() {
  let text = "";
  return {
    write(chunk: string | Uint8Array) {
      text += Buffer.from(chunk).toString();
      return true;
    },
    text: () => text,
  };
}

function chunkedResponse(chunks: (string | Uint8Array)[]) {
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls >= chunks.length) {
        controller.close();
        return;
      }
      const next = chunks[pulls++]!;
      controller.enqueue(typeof next === "string" ? Buffer.from(next) : next);
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, { headers: { "content-type": "text/event-stream" } }),
    pulls: () => pulls,
    cancelled: () => cancelled,
  };
}

async function collectSse(response: Response, limits?: SseLimits) {
  const lines: string[] = [];
  for await (const chunk of sseToNdjson(response, "", undefined, limits)) lines.push(chunk);
  return lines.map((line) => JSON.parse(line) as { event: string; data: unknown; ts: string });
}

describe("SSE JSON buffering limits", () => {
  it("documents 1 MiB line and 4 MiB event default limits", () => {
    expect(maxSseLineBytes).toBe(1024 * 1024);
    expect(maxSseEventBytes).toBe(4 * 1024 * 1024);
  });

  it("parses normal events, custom event names, comments, BOM, and ignores unfinished trailing lines", async () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const { response } = chunkedResponse([
      Buffer.concat([bom, Buffer.from(': keep-alive\nevent: update\ndata: {"ok":true}\n\n')]),
      "data: line 1\ndata:  line 2\n\n",
      "data: trailing-without-blank-line",
    ]);
    const events = await collectSse(response);
    expect(events).toMatchObject([
      { event: "update", data: { ok: true } },
      { event: "data", data: "line 1\n line 2" },
    ]);
  });

  it("resets per-event byte accounting on blank lines so sequential events may exceed maxEventBytes cumulatively", async () => {
    const { response } = chunkedResponse([
      "data: 12345678\n\n",
      "data: abcdefgh\n\n",
      "data: ijklmnop\n\n",
    ]);
    const events = await collectSse(response, { maxLineBytes: 32, maxEventBytes: 8 });
    expect(events.map((event) => event.data)).toEqual([12345678, "abcdefgh", "ijklmnop"]);
  });

  it("handles chunk-split CR/LF boundaries at the exact line limit and across empty chunks", async () => {
    const { response } = chunkedResponse([
      "data: 12\r",
      new Uint8Array(0),
      "\n\r",
      "\ndata: 34\r",
      "\r",
    ]);
    const events = await collectSse(response, { maxLineBytes: 8, maxEventBytes: 16 });
    expect(events.map((event) => event.data)).toEqual([12, 34]);
  });

  it("preserves multibyte UTF-8 text split across chunks and measures limits in UTF-8 bytes", async () => {
    // "é" (2 bytes), "€" (3 bytes), "😀" (4 bytes) = 9 bytes; "data: " is 6 bytes -> 15 bytes total.
    const payload = Buffer.from("data: é€😀\n\n");
    const byteByByte = Array.from(payload, (byte) => new Uint8Array([byte]));
    const exact = chunkedResponse(byteByByte);
    const events = await collectSse(exact.response, { maxLineBytes: 15, maxEventBytes: 9 });
    expect(events).toMatchObject([{ event: "data", data: "é€😀" }]);

    const overLine = chunkedResponse(byteByByte);
    await expect(
      collectSse(overLine.response, { maxLineBytes: 14, maxEventBytes: 9 }),
    ).rejects.toMatchObject({
      code: "E_NETWORK",
      exitCode: 3,
      retryable: false,
      message: "SSE line exceeded maximum size of 14 bytes",
    });
    expect(overLine.cancelled()).toBe(true);

    const overEvent = chunkedResponse(byteByByte);
    await expect(
      collectSse(overEvent.response, { maxLineBytes: 15, maxEventBytes: 8 }),
    ).rejects.toMatchObject({
      code: "E_NETWORK",
      exitCode: 3,
      retryable: false,
      message: "SSE event exceeded maximum size of 8 bytes",
    });
    expect(overEvent.cancelled()).toBe(true);
  });

  it("accepts a line at maxLineBytes and rejects maxLineBytes + 1 without reading more chunks", async () => {
    const exact = chunkedResponse(["data: ", "a".repeat(10), "\n\n"]);
    const events = await collectSse(exact.response, { maxLineBytes: 16, maxEventBytes: 32 });
    expect(events).toMatchObject([{ event: "data", data: "a".repeat(10) }]);

    // Stream has 5 chunks with no newlines; chunk 2 crosses maxLineBytes (16), so chunks 3-5 must never be pulled.
    const oversized = chunkedResponse([
      "data: 1234",
      "5678901",
      "never-read-1",
      "never-read-2",
      "never-read-3",
    ]);
    await expect(
      collectSse(oversized.response, { maxLineBytes: 16, maxEventBytes: 32 }),
    ).rejects.toMatchObject({
      code: "E_NETWORK",
      exitCode: 3,
      retryable: false,
      message: "SSE line exceeded maximum size of 16 bytes",
    });
    expect(oversized.cancelled()).toBe(true);
    expect(oversized.pulls()).toBe(2);
  });

  it("rejects a single oversized delimiter-free chunk immediately and cancels the reader", async () => {
    const oversized = chunkedResponse([Buffer.alloc(128, 0x61), "never-read"]);
    await expect(
      collectSse(oversized.response, { maxLineBytes: 32, maxEventBytes: 64 }),
    ).rejects.toMatchObject({
      code: "E_NETWORK",
      exitCode: 3,
      retryable: false,
      message: "SSE line exceeded maximum size of 32 bytes",
    });
    expect(oversized.cancelled()).toBe(true);
    expect(oversized.pulls()).toBe(1);
  });

  it("accepts a multi-line event at maxEventBytes and rejects maxEventBytes + 1 without reading more chunks", async () => {
    // Two lines of 4 bytes each plus one joining "\n" = 9 bytes.
    const exact = chunkedResponse(["data: abcd\n", "data: efgh\n", "\n"]);
    const events = await collectSse(exact.response, { maxLineBytes: 32, maxEventBytes: 9 });
    expect(events).toMatchObject([{ event: "data", data: "abcd\nefgh" }]);

    // Third line pushes accumulated bytes to 9 + 1 + 1 = 11 > 9; subsequent chunks must not be pulled.
    const oversized = chunkedResponse([
      "data: abcd\n",
      "data: efgh\n",
      "data: x\n",
      "data: never-read\n",
      "\n",
    ]);
    await expect(
      collectSse(oversized.response, { maxLineBytes: 32, maxEventBytes: 9 }),
    ).rejects.toMatchObject({
      code: "E_NETWORK",
      exitCode: 3,
      retryable: false,
      message: "SSE event exceeded maximum size of 9 bytes",
    });
    expect(oversized.cancelled()).toBe(true);
    expect(oversized.pulls()).toBe(3);
  });

  it("bounds many empty data: lines without a terminating blank line", async () => {
    // 10 empty data: lines produce 9 joining "\n" bytes; an 11th pushes to 10 > 9.
    const lines = Array.from({ length: 20 }, () => "data:\n");
    const oversized = chunkedResponse(lines);
    await expect(
      collectSse(oversized.response, { maxLineBytes: 32, maxEventBytes: 9 }),
    ).rejects.toMatchObject({
      code: "E_NETWORK",
      exitCode: 3,
      retryable: false,
      message: "SSE event exceeded maximum size of 9 bytes",
    });
    expect(oversized.cancelled()).toBe(true);
    expect(oversized.pulls()).toBe(11);
  });

  it("preserves empty data: lines, leading blank lines in multi-line events, and inline BOM characters", async () => {
    const { response } = chunkedResponse([
      "data:\n\n",
      "data:\ndata:\n\n",
      "data:\ndata:\ndata: hi\n\n",
      "data: \ufeffkept\n\n",
    ]);
    const events = await collectSse(response, { maxLineBytes: 64, maxEventBytes: 64 });
    expect(events.map((event) => event.data)).toEqual(["", "\n", "\n\nhi", "\ufeffkept"]);
  });

  it("buffers lines arriving one byte per chunk without retaining per-chunk wrappers", async () => {
    // Line length: "data: " (6) + 8186 bytes = 8192 bytes, split into 1-byte chunks across multiple buffer growths.
    const payload = "a".repeat(8186);
    const raw = Buffer.from(`data: ${payload}\n\n`);
    const oneByteChunks = Array.from(raw, (byte) => new Uint8Array([byte]));
    const exact = chunkedResponse(oneByteChunks);
    const events = await collectSse(exact.response, { maxLineBytes: 8192, maxEventBytes: 8192 });
    expect(events).toMatchObject([{ event: "data", data: payload }]);

    const overRaw = Buffer.from(`data: ${payload}z\n\n`);
    const overChunks = Array.from(overRaw, (byte) => new Uint8Array([byte]));
    const oversized = chunkedResponse(overChunks);
    await expect(
      collectSse(oversized.response, { maxLineBytes: 8192, maxEventBytes: 8192 }),
    ).rejects.toMatchObject({
      code: "E_NETWORK",
      exitCode: 3,
      retryable: false,
      message: "SSE line exceeded maximum size of 8192 bytes",
    });
    expect(oversized.cancelled()).toBe(true);
    expect(oversized.pulls()).toBe(8193);
  });

  it("enforces default 1 MiB line and 4 MiB event limits through writeResponseBody", async () => {
    const options = parseRequestArgs(["--sse-json", "http://127.0.0.1/stream"]);

    const overLine = chunkedResponse([Buffer.alloc(maxSseLineBytes + 1, 0x61), "never-read"]);
    await expect(
      writeResponseBody(overLine.response, options, capture(), "GET"),
    ).rejects.toMatchObject({
      code: "E_NETWORK",
      exitCode: 3,
      retryable: false,
      message: `SSE line exceeded maximum size of ${maxSseLineBytes} bytes`,
    });
    expect(overLine.cancelled()).toBe(true);
    expect(overLine.pulls()).toBe(1);

    // 64 KiB payload lines: 64 lines -> 64 * 65536 + 63 > 4 MiB.
    const dataLine = `data: ${"x".repeat(65_536)}\n`;
    const overEvent = chunkedResponse(Array.from({ length: 80 }, () => dataLine));
    await expect(
      writeResponseBody(overEvent.response, options, capture(), "GET"),
    ).rejects.toMatchObject({
      code: "E_NETWORK",
      exitCode: 3,
      retryable: false,
      message: `SSE event exceeded maximum size of ${maxSseEventBytes} bytes`,
    });
    expect(overEvent.cancelled()).toBe(true);
    expect(overEvent.pulls()).toBe(64);
  });

  it("cancels the upstream HTTP stream on an oversized delimiter-free SSE line", async () => {
    let upstreamClosed = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    const url = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.on("close", () => {
        upstreamClosed = true;
        if (timer) clearInterval(timer);
      });
      let sent = 0;
      timer = setInterval(() => {
        if (res.destroyed || sent > 40) {
          if (timer) clearInterval(timer);
          return;
        }
        sent++;
        res.write(chunk);
      }, 1);
    });

    const stdout = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    await expect(runRequest(["--sse-json", url], { stdout })).rejects.toMatchObject({
      code: "E_NETWORK",
      exitCode: 3,
      retryable: false,
      message: `SSE line exceeded maximum size of ${maxSseLineBytes} bytes`,
    });
    await expect.poll(() => upstreamClosed).toBe(true);
  });

  it("cancels the upstream HTTP stream when writing to -o and an accumulated SSE event exceeds 4 MiB", async () => {
    const home = await useTempHome();
    const outputPath = join(home, "events.jsonl");
    let upstreamClosed = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const lineChunk = `data: ${"b".repeat(64 * 1024)}\n`;
    const url = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.on("close", () => {
        upstreamClosed = true;
        if (timer) clearInterval(timer);
      });
      let sent = 0;
      timer = setInterval(() => {
        if (res.destroyed || sent > 100) {
          if (timer) clearInterval(timer);
          return;
        }
        sent++;
        res.write(lineChunk);
      }, 1);
    });

    await expect(runRequest(["--sse-json", "-o", outputPath, url])).rejects.toMatchObject({
      code: "E_NETWORK",
      exitCode: 3,
      retryable: false,
      message: `SSE event exceeded maximum size of ${maxSseEventBytes} bytes`,
    });
    await expect.poll(() => upstreamClosed).toBe(true);
  });
});
