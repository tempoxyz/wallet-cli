import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { PaymentReceipt } from "../payment/receipt.js";
import { networkError, usageError } from "../shared/errors.js";
import { responseBodyNetworkError } from "./fetch.js";
import { privateKeyFlagWarning, type privateKeySigner } from "./identity.js";
import type { RequestOptions } from "./options.js";

const crByte = 0x0d;
const lfByte = 0x0a;
const maxRetainedSseBufferBytes = 64 * 1024;

/** Maximum UTF-8 byte length of a single SSE line (excluding CR/LF terminators). */
export const maxSseLineBytes = 1024 * 1024;

/** Maximum UTF-8 byte length of accumulated `data:` payload bytes in a single SSE event. */
export const maxSseEventBytes = 4 * 1024 * 1024;

export type SseLimits = {
  maxLineBytes?: number | undefined;
  maxEventBytes?: number | undefined;
};

async function* readResponseBody(
  body: ReadableStream<Uint8Array>,
  method: string,
  signal?: AbortSignal,
) {
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    while (true) {
      const { done, value } = await reader.read().catch(responseBodyNetworkError(method));
      if (done) return;
      yield value;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function writeResponseBody(
  response: Response,
  options: RequestOptions,
  stdout: Pick<NodeJS.WriteStream, "write">,
  method: string,
  sseLimits?: SseLimits,
) {
  const outputPath =
    options.output ?? (options.remoteName ? remoteNamePath(options.url) : undefined);
  const includeHeaders = options.includeHeaders || options.head;
  const headerText = includeHeaders ? responseHeaderText(response) : "";

  if (options.head) {
    await writeOutput(outputPath, headerText, stdout);
    return;
  }

  if (options.sseJson) {
    if (outputPath) {
      try {
        await mkdir(dirname(outputPath), { recursive: true });
      } catch (error) {
        await response.body?.cancel().catch(() => undefined);
        throw error;
      }
      await pipeline(
        (options) => sseToNdjson(response, headerText, options?.signal, sseLimits),
        createWriteStream(outputPath),
      );
    } else if (stdout instanceof Writable) {
      await pipeline(
        (options) => sseToNdjson(response, headerText, options?.signal, sseLimits),
        stdout,
        {
          end: false,
        },
      );
    } else {
      for await (const chunk of sseToNdjson(response, headerText, undefined, sseLimits))
        await write(stdout, chunk);
    }
    return;
  }

  if (options.stream || options.sse) {
    const body = response.body;
    if (!body) return;
    if (outputPath) {
      await mkdir(dirname(outputPath), { recursive: true });
      if (headerText) await writeFile(outputPath, headerText);
      await pipeline(
        ({ signal } = {}) => readResponseBody(body, method, signal),
        createWriteStream(outputPath, { flags: headerText ? "a" : "w" }),
      );
    } else {
      await write(stdout, headerText);
      await pipeline(({ signal } = {}) => readResponseBody(body, method, signal), process.stdout);
    }
    return;
  }

  const body = Buffer.from(await response.arrayBuffer().catch(responseBodyNetworkError(method)));
  await writeOutput(
    outputPath,
    headerText ? Buffer.concat([Buffer.from(headerText), body]) : body,
    stdout,
  );
}

export async function writeOutput(
  path: string | undefined,
  text: string | Uint8Array,
  stdout: Pick<NodeJS.WriteStream, "write">,
) {
  if (!path) {
    await write(stdout, text);
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

export async function writeHeadersFile(path: string, response: Response) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, responseHeaderText(response));
}

export async function writeMetaFile(
  path: string,
  response: Response,
  started: number,
  signer?: ReturnType<typeof privateKeySigner>,
  payment?: PaymentReceipt & { outcome?: "unknown" },
) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    `${JSON.stringify(
      {
        status: response.status,
        url: response.url,
        elapsed_ms: Date.now() - started,
        headers: Object.fromEntries(response.headers.entries()),
        ...(signer
          ? {
              signer: {
                address: signer.account.address.toLowerCase(),
                source: signer.source,
                ...(signer.source === "flag" ? { warning: privateKeyFlagWarning } : {}),
              },
            }
          : {}),
        ...(payment ? { payment } : {}),
      },
      null,
      2,
    )}\n`,
  );
}

function responseHeaderText(response: Response) {
  const lines = [`HTTP ${response.status}`];
  for (const [name, value] of response.headers.entries()) lines.push(`${name}: ${value}`);
  return `${lines.join("\n")}\n\n`;
}

export function remoteNamePath(value: string) {
  const name = basename(new URL(value).pathname);
  if (!name || name === "." || name === ".." || name.includes("/"))
    throw usageError("Could not derive a safe remote filename from URL");
  return name;
}

export async function* sseToNdjson(
  response: Response,
  headerText: string,
  signal?: AbortSignal,
  limits?: SseLimits,
) {
  if (!response.body) {
    if (headerText) yield headerText;
    return;
  }
  const maxLineBytes = limits?.maxLineBytes ?? maxSseLineBytes;
  const maxEventBytes = limits?.maxEventBytes ?? maxSseEventBytes;
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel(signal?.reason).catch(() => undefined);
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  const firstLineDecoder = new TextDecoder();
  const lineDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const utf8Encoder = new TextEncoder();
  let isFirstLine = true;
  let pendingBuffer: Uint8Array | undefined;
  let pendingBytes = 0;
  let skipLeadingLf = false;
  let eventName = "data";
  let eventBuffer: Uint8Array | undefined;
  let eventBytes = 0;
  let hasData = false;
  try {
    if (headerText) yield headerText;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      let offset = 0;
      while (offset < value.byteLength) {
        if (skipLeadingLf) {
          skipLeadingLf = false;
          if (value[offset] === lfByte) {
            offset++;
            continue;
          }
        }
        const remaining = maxLineBytes - pendingBytes;
        const scanEnd = Math.min(value.byteLength, offset + remaining + 1);
        let boundary = -1;
        for (let i = offset; i < scanEnd; i++) {
          const byte = value[i];
          if (byte === crByte || byte === lfByte) {
            boundary = i;
            break;
          }
        }
        if (boundary < 0) {
          const chunkBytes = value.byteLength - offset;
          const nextPendingBytes = pendingBytes + chunkBytes;
          if (nextPendingBytes > maxLineBytes)
            throw networkError(`SSE line exceeded maximum size of ${maxLineBytes} bytes`);
          pendingBuffer = ensureByteCapacity(
            pendingBuffer,
            pendingBytes,
            nextPendingBytes,
            maxLineBytes,
          );
          pendingBuffer.set(value.subarray(offset), pendingBytes);
          pendingBytes = nextPendingBytes;
          break;
        }
        const tail = value.subarray(offset, boundary);
        let lineBytes: Uint8Array;
        if (pendingBytes === 0) {
          lineBytes = tail;
        } else {
          if (tail.byteLength > 0) {
            const totalLineBytes = pendingBytes + tail.byteLength;
            pendingBuffer = ensureByteCapacity(
              pendingBuffer,
              pendingBytes,
              totalLineBytes,
              maxLineBytes,
            );
            pendingBuffer.set(tail, pendingBytes);
            pendingBytes = totalLineBytes;
          }
          lineBytes = pendingBuffer!.subarray(0, pendingBytes);
          pendingBytes = 0;
        }
        skipLeadingLf = value[boundary] === crByte;
        offset = boundary + 1;

        const line = (isFirstLine ? firstLineDecoder : lineDecoder).decode(lineBytes);
        isFirstLine = false;
        if (pendingBuffer && pendingBuffer.byteLength > maxRetainedSseBufferBytes)
          pendingBuffer = undefined;
        if (line === "") {
          if (hasData) {
            const payload =
              eventBytes > 0 && eventBuffer
                ? lineDecoder.decode(eventBuffer.subarray(0, eventBytes))
                : "";
            yield `${JSON.stringify({ event: eventName, data: parseSseData(payload), ts: new Date().toISOString() })}\n`;
          }
          eventName = "data";
          hasData = false;
          eventBytes = 0;
          if (eventBuffer && eventBuffer.byteLength > maxRetainedSseBufferBytes)
            eventBuffer = undefined;
        } else {
          const separator = line.indexOf(":");
          const field = separator < 0 ? line : line.slice(0, separator);
          const raw = separator < 0 ? "" : line.slice(separator + 1);
          const fieldValue = raw.startsWith(" ") ? raw.slice(1) : raw;
          if (field === "event") eventName = fieldValue || "data";
          else if (field === "data") {
            const valueBytes = Buffer.byteLength(fieldValue, "utf8");
            const nextEventBytes = eventBytes + (hasData ? 1 : 0) + valueBytes;
            if (nextEventBytes > maxEventBytes)
              throw networkError(`SSE event exceeded maximum size of ${maxEventBytes} bytes`);
            if (nextEventBytes > 0) {
              eventBuffer = ensureByteCapacity(
                eventBuffer,
                eventBytes,
                nextEventBytes,
                maxEventBytes,
              );
              if (hasData) eventBuffer[eventBytes++] = lfByte;
              if (valueBytes > 0) {
                const { written } = utf8Encoder.encodeInto(
                  fieldValue,
                  eventBuffer.subarray(eventBytes, nextEventBytes),
                );
                eventBytes += written;
              }
            }
            hasData = true;
          }
        }
      }
      // SSE dispatches only events terminated by a blank line.
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    try {
      await reader.cancel().catch(() => undefined);
    } finally {
      reader.releaseLock();
    }
  }
}

function ensureByteCapacity(
  current: Uint8Array | undefined,
  usedBytes: number,
  neededBytes: number,
  maxBytes: number,
) {
  if (current && current.byteLength >= neededBytes) return current;
  const initial = Math.min(maxBytes, 4096);
  const doubled = current ? current.byteLength * 2 : initial;
  const nextSize = Math.min(maxBytes, Math.max(doubled, neededBytes));
  const next = new Uint8Array(nextSize);
  if (current && usedBytes > 0) next.set(current.subarray(0, usedBytes));
  return next;
}

function parseSseData(data: string) {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return data;
  }
}

export function write(stdout: Pick<NodeJS.WriteStream, "write">, text: string | Uint8Array) {
  const stream = stdout as Pick<NodeJS.WriteStream, "write"> & {
    off?: NodeJS.WriteStream["off"];
    once?: NodeJS.WriteStream["once"];
  };
  if (!stream.once || !stream.off) {
    stream.write(text);
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    stream.once?.("error", onError);
    stream.write(text, (error) => {
      if (error) {
        reject(error);
        return;
      }
      stream.off?.("error", onError);
      resolve();
    });
  });
}
