#!/usr/bin/env node
import { Cli, z } from "incur";

import { ctaErrors } from "./cli/incur-compat.js";
import { normalizeIncurArgv, redacted, rerunArgs } from "./request/argv.js";
import type { RequestOptions } from "./request/options.js";
import { executeRequest } from "./request/run.js";
import {
  defaultFunding,
  defaultMaxSlippageBps,
  fundingModes,
  maxMaxSlippageBps,
} from "./request/funding-mode.js";
import { defaultMaxSpend, MaxSpendExceededError } from "./request/spend.js";
import { cliGlobalAlias, cliGlobals } from "./schemas/shared.js";
import { version } from "./shared/constants.js";
import { continuationCommand } from "./shared/next.js";
import { WalletRequiredError } from "./shared/require-wallet.js";
import { configSnapshot } from "./wallet/config.js";

const maxSpendHelp = `Hard cap for cumulative payment spend in payment token units, or in MACH (1 MACH = 1 USD) for a MACH payment (or TEMPO_MAX_SPEND, then the saved max-spend setting; default ${defaultMaxSpend})`;

const fundingHelp = `Acquire a payment token the wallet does not hold: tempo swaps on the Tempo DEX, auto may also fund other chains, off pays only from held tokens (or TEMPO_FUNDING, then the saved funding setting; default ${defaultFunding})`;
const paymentNetworkHelp =
  "Pay on this network when the server offers several: tempo, or an EVM chain such as base (Base Sepolia on testnet) (default: ranked by what the wallet holds)";
const maxFundingSpendHelp =
  "Cap on the source token (USDC.e or OUSD) one cross-chain funding may spend, bridge fee and gas included (default: max spend plus 5% and 0.10)";
const maxSlippageHelp = `Maximum funding slippage in basis points, 0 to ${maxMaxSlippageBps} (default ${defaultMaxSlippageBps})`;

const args = z.object({
  url: z.string().describe("URL to request"),
});

const options = z.object({
  "dry-run": z
    .boolean()
    .optional()
    .describe("Send the request to discover the payment challenge without paying"),
  "max-spend": z.string().optional().describe(maxSpendHelp),
  "payment-intent": z
    .enum(["auto", "session", "charge"])
    .default("auto")
    .describe("Payment intent: auto, session, or charge"),
  mach: z.boolean().optional().describe("Require MACH payments; alias for --payment-token MACH"),
  funding: z.enum(fundingModes).optional().describe(fundingHelp),
  "payment-network": z.string().optional().describe(paymentNetworkHelp),
  "max-funding-spend": z.string().optional().describe(maxFundingSpendHelp),
  "max-slippage-bps": z.coerce.number().optional().describe(maxSlippageHelp),
  "payment-token": z
    .string()
    .optional()
    .describe("Select a payment token by address or symbol (e.g. USDC.e or MACH)"),
  "private-key": z
    .string()
    .optional()
    .describe(
      "Sign payments with an ephemeral private key (or TEMPO_PRIVATE_KEY); structured output reports the signer via --dry-run and --write-meta",
    ),
  silent: z.boolean().optional().describe("Compatibility flag; suppresses non-essential output"),
  verbose: z.boolean().optional().describe("Compatibility flag; increases verbosity"),
  "json-output": z.boolean().optional().describe("Emit structured JSON errors"),
  "toon-output": z.boolean().optional().describe("Compatibility flag for compact output mode"),

  request: z.string().optional().describe("Custom request method"),
  include: z.boolean().optional().describe("Include response headers"),
  output: z.string().optional().describe("Write body to file"),
  head: z.boolean().optional().describe("Shorthand for HEAD request"),
  header: z.array(z.string()).default([]).describe("Add custom header"),
  location: z.boolean().optional().describe("Follow redirects"),
  get: z.boolean().optional().describe("Send data as query parameters with GET"),
  timeout: z.coerce.number().optional().describe("Maximum request time in seconds"),
  "connect-timeout": z.coerce.number().optional().describe("Maximum TCP connect time in seconds"),
  data: z.array(z.string()).default([]).describe("POST data; @file reads from file"),
  json: z.string().optional().describe("Send JSON data"),
  toon: z.string().optional().describe("Send simple TOON data as JSON"),
  retries: z.coerce.number().optional().describe("Number of retries"),
  "retry-backoff": z.coerce.number().optional().describe("Initial retry backoff in milliseconds"),
  "retry-jitter": z.coerce.number().optional().describe("Retry jitter percentage"),
  "retry-http": z.string().optional().describe("Retry on comma-separated HTTP status codes"),
  "retry-after": z.boolean().optional().describe("Respect Retry-After headers"),
  insecure: z
    .boolean()
    .optional()
    .describe("Allow insecure TLS connections (skips certificate verification)"),
  "allow-cross-origin-payment": z
    .boolean()
    .optional()
    .describe("Allow payments after following a cross-origin redirect with -L"),
  "allow-insecure-payment": z
    .boolean()
    .optional()
    .describe("Allow payments when --insecure disables TLS certificate verification"),
  "trust-proof-realm": z
    .array(z.string())
    .default([])
    .describe("Allow signing a zero-amount Tempo proof for this challenge realm"),
  "user-agent": z.string().optional().describe("Override User-Agent"),
  "dump-header": z.string().optional().describe("Write response headers to file"),
  user: z.string().optional().describe("HTTP Basic auth credentials (user:pass)"),
  stream: z.boolean().optional().describe("Stream response body as it arrives"),
  sse: z.boolean().optional().describe("Treat response as Server-Sent Events and pass through"),
  "sse-json": z
    .boolean()
    .optional()
    .describe("Treat response as SSE and output each event as NDJSON"),
  bearer: z.string().optional().describe("Authorization bearer token"),
  "write-meta": z
    .string()
    .optional()
    .describe("Write response metadata JSON, with any payment receipt, to file"),
  proxy: z.string().optional().describe("Use an HTTP/HTTPS proxy"),
  noProxy: z.boolean().optional().describe("Disable all proxy use"),
  "max-redirs": z.coerce.number().optional().describe("Maximum redirects when -L is used"),
  http2: z.boolean().optional().describe("Enable HTTP/2"),
  "http1.1": z.boolean().optional().describe("Force HTTP/1.1 only"),
  referer: z.string().optional().describe("Set the Referer header"),
  compressed: z.boolean().optional().describe("Request a compressed response"),
  "remote-name": z.boolean().optional().describe("Save output to a file named after the URL path"),
  "data-urlencode": z.array(z.string()).default([]).describe("URL-encode a data field"),
  form: z.array(z.string()).default([]).describe("Multipart form field (name=value, name=@file)"),
});

const alias = {
  silent: "s",
  verbose: "v",
  "json-output": "j",
  "toon-output": "t",
  request: "X",
  include: "i",
  output: "o",
  head: "I",
  header: "H",
  location: "L",
  get: "G",
  timeout: "m",
  data: "d",
  insecure: "k",
  "user-agent": "A",
  "dump-header": "D",
  user: "u",
  referer: "e",
  "remote-name": "O",
  form: "F",
};

const optionSpecs = [
  { options, alias },
  { options: cliGlobals, alias: cliGlobalAlias },
];

const cli = Cli.create("tempo request", {
  version,
  description: "Make HTTP requests with automatic MPP payment",
  args,
  options,
  alias,
  globals: cliGlobals,
  globalAlias: cliGlobalAlias,
  // The Tempo launcher manages updates, so skip incur npm update checks.
  update: false,
  usage: [{ args: { url: true } }],
  examples: [
    { args: { url: "https://api.example.com/data" }, description: "Make a GET request" },
    {
      args: { url: "https://api.example.com/v1/chat" },
      options: { request: "POST", json: '{"prompt":"hello"}' },
      description: "POST JSON data",
    },
    {
      args: { url: "https://api.example.com/data" },
      options: { header: ["Accept: text/plain"], output: "out.txt" },
      description: "Set a header and write output to a file",
    },
  ],
  async run({ args, error, formatExplicit, globals, options }) {
    try {
      // Structured output (-j, --format) keeps stderr parseable; --dry-run JSON reports the signer,
      // and --write-meta the signer and payment receipt.
      await executeRequest(
        { ...toRequestOptions(args.url, options), network: globals.network },
        formatExplicit ? { stderr: { write: () => true } } : {},
      );
    } catch (caught) {
      // incur drops the cta of thrown errors, so return these refusals through `error`.
      if (caught instanceof WalletRequiredError) return error(caught.problem);
      if (!(caught instanceof MaxSpendExceededError)) throw caught;
      const rerun = rerunArgs(argv, optionSpecs, ["max-spend", "network"]);
      const command = continuationCommand(
        ["request", ...rerun, "--max-spend", caught.required],
        caught.network,
      );
      const replace = rerun.some((arg) => arg.includes(redacted))
        ? ` with each ${redacted} replaced by its original value`
        : "";
      const commands: { command: string; description?: string }[] = [{ command }];
      let message = `${caught.message}. To allow it, rerun${replace}: ${command}`;
      if (caught.charge) {
        const charge = continuationCommand(
          [
            "request",
            ...rerunArgs(argv, optionSpecs, ["max-spend", "network", "payment-intent"]),
            "--max-spend",
            caught.charge,
            "--payment-intent",
            "charge",
          ],
          caught.network,
        );
        commands.push({ command: charge, description: "one-time charge, not refundable" });
        message += `. The server also offers a one-time charge of ${caught.charge}, which is not refundable: ${charge}`;
      }
      return error({
        code: caught.code,
        message,
        exitCode: caught.exitCode,
        retryable: caught.retryable,
        cta: { commands },
      });
    }
    return undefined;
  },
});

// Returns a thrown CtaError through `c.error`, so it keeps its cta.
cli.use(ctaErrors);
// The request reads the config file once; see `withConfigSnapshot`.
cli.use(configSnapshot);

const argv = process.argv.slice(2);

void main();

export default cli;

async function main() {
  if (argv.includes("--describe")) {
    process.stdout.write(`${JSON.stringify(describeRequestCli())}\n`);
    return;
  }

  const output: string[] = [];
  let exitCode: number | undefined;
  await cli.serve(normalizeIncurArgv(argv, optionSpecs), {
    exit(code) {
      exitCode = code;
    },
    stdout(text) {
      output.push(text);
    },
  });
  if (output.length > 0)
    await writeProcessOutput(
      exitCode === undefined ? process.stdout : process.stderr,
      output.join(""),
    );
  if (exitCode !== undefined) process.exitCode = exitCode;
}

function writeProcessOutput(stream: NodeJS.WriteStream, text: string) {
  return new Promise<void>((resolve, reject) => {
    stream.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

type ParsedOptions = z.infer<typeof options>;

function toRequestOptions(url: string, options: ParsedOptions): RequestOptions {
  return {
    allowCrossOriginPayment: options["allow-cross-origin-payment"],
    allowInsecurePayment: options["allow-insecure-payment"],
    bearer: options.bearer,
    compressed: options.compressed,
    data: options.data,
    dataUrlencode: options["data-urlencode"],
    dumpHeader: options["dump-header"],
    dryRun: options["dry-run"],
    followRedirects: options.location,
    form: options.form,
    get: options.get,
    head: options.head,
    headers: options.header,
    includeHeaders: options.include,
    json: options.json,
    connectTimeout: options["connect-timeout"],
    insecure: options.insecure,
    maxRedirs: options["max-redirs"],
    maxTime: options.timeout,
    method: options.request,
    maxSpend: options["max-spend"],
    mach: options.mach,
    funding: options.funding,
    paymentNetwork: options["payment-network"],
    maxFundingSpend: options["max-funding-spend"],
    maxSlippageBps: options["max-slippage-bps"],
    paymentIntent: options["payment-intent"],
    paymentToken: options["payment-token"],
    noProxy: options.noProxy,
    output: options.output,
    privateKey: options["private-key"],
    proxy: options.proxy,
    referer: options.referer,
    remoteName: options["remote-name"],
    requestHttp1: options["http1.1"],
    requestHttp2: options.http2,
    retries: options.retries,
    retryAfter: options["retry-after"],
    retryBackoffMs: options["retry-backoff"],
    retryHttp: options["retry-http"],
    retryJitter: options["retry-jitter"],
    sse: options.sse,
    sseJson: options["sse-json"],
    stream: options.stream,
    toon: options.toon,
    trustProofRealms: options["trust-proof-realm"],
    url,
    user: options.user,
    userAgent: options["user-agent"],
    writeMeta: options["write-meta"],
  };
}

function describeRequestCli() {
  return {
    name: "tempo request",
    about: "Make HTTP requests with automatic MPP payment",
    args: [
      { name: "url", positional: true, value_name: "URL", help: "URL to request" },
      {
        name: "dry_run",
        long: "--dry-run",
        help: "Send the request to discover the payment challenge without paying",
      },
      {
        name: "max_spend",
        long: "--max-spend",
        value_name: "AMOUNT",
        help: maxSpendHelp,
      },
      {
        name: "payment_intent",
        long: "--payment-intent",
        value_name: "INTENT",
        help: "Payment intent: auto, session, or charge",
      },
      {
        name: "mach",
        long: "--mach",
        help: "Require MACH payments; alias for --payment-token MACH",
      },
      {
        name: "funding",
        long: "--funding",
        value_name: "MODE",
        help: fundingHelp,
      },
      {
        name: "payment_network",
        long: "--payment-network",
        value_name: "NETWORK",
        help: paymentNetworkHelp,
      },
      {
        name: "max_funding_spend",
        long: "--max-funding-spend",
        value_name: "AMOUNT",
        help: maxFundingSpendHelp,
      },
      {
        name: "max_slippage_bps",
        long: "--max-slippage-bps",
        value_name: "BPS",
        help: maxSlippageHelp,
      },
      {
        name: "payment_token",
        long: "--payment-token",
        value_name: "TOKEN",
        help: "Select a payment token by address or symbol (e.g. USDC.e or MACH)",
      },
      {
        name: "private_key",
        long: "--private-key",
        value_name: "HEX",
        help: "Sign payments with an ephemeral private key (or TEMPO_PRIVATE_KEY); structured output reports the signer via --dry-run and --write-meta",
      },
      {
        name: "network",
        short: "-n",
        long: "--network",
        value_name: "NETWORK",
        help: "Network to use",
      },
      { name: "silent", short: "-s", long: "--silent", help: "Suppress non-essential output" },
      { name: "verbose", short: "-v", long: "--verbose", help: "Increase verbosity" },
      {
        name: "json_output",
        short: "-j",
        long: "--json-output",
        help: "Emit structured JSON errors",
      },
      { name: "toon_output", short: "-t", long: "--toon-output", help: "Compact output mode" },
      { name: "offline", long: "--offline", help: "Fail without making network requests" },
      {
        name: "method",
        short: "-X",
        long: "--request",
        value_name: "METHOD",
        help: "Custom request method",
      },
      {
        name: "header",
        short: "-H",
        long: "--header",
        value_name: "HEADER",
        help: "Add custom header",
      },
      { name: "head", short: "-I", help: "Shorthand for HEAD request" },
      { name: "location", short: "-L", long: "--location", help: "Follow redirects" },
      { name: "get", short: "-G", long: "--get", help: "Send data as query parameters" },
      {
        name: "timeout",
        short: "-m",
        long: "--timeout",
        value_name: "SECONDS",
        help: "Maximum request time in seconds",
      },
      {
        name: "connect_timeout",
        long: "--connect-timeout",
        value_name: "SECONDS",
        help: "Maximum TCP connect time in seconds",
      },
      { name: "data", short: "-d", long: "--data", value_name: "DATA", help: "POST data" },
      { name: "json", long: "--json", value_name: "JSON", help: "Send JSON data" },
      { name: "toon", long: "--toon", value_name: "TOON", help: "Send TOON data as JSON" },
      {
        name: "form",
        short: "-F",
        long: "--form",
        value_name: "FIELD",
        help: "Multipart form field",
      },
      {
        name: "data_urlencode",
        long: "--data-urlencode",
        value_name: "DATA",
        help: "URL-encode a data field",
      },
      {
        name: "retries",
        long: "--retries",
        value_name: "N",
        help: "Number of retries",
      },
      {
        name: "retry_backoff",
        long: "--retry-backoff",
        value_name: "MILLIS",
        help: "Initial retry backoff in milliseconds",
      },
      {
        name: "retry_jitter",
        long: "--retry-jitter",
        value_name: "PCT",
        help: "Retry jitter percentage",
      },
      {
        name: "retry_http",
        long: "--retry-http",
        value_name: "CODES",
        help: "Retry on comma-separated HTTP status codes",
      },
      { name: "retry_after", long: "--retry-after", help: "Respect Retry-After headers" },
      {
        name: "insecure",
        short: "-k",
        long: "--insecure",
        help: "Allow insecure TLS connections (skips certificate verification)",
      },
      {
        name: "allow_cross_origin_payment",
        long: "--allow-cross-origin-payment",
        help: "Allow payments after following a cross-origin redirect with -L",
      },
      {
        name: "allow_insecure_payment",
        long: "--allow-insecure-payment",
        help: "Allow payments when --insecure disables TLS certificate verification",
      },
      {
        name: "trust_proof_realm",
        long: "--trust-proof-realm",
        value_name: "REALM",
        help: "Allow signing a zero-amount Tempo proof for this challenge realm",
      },
      {
        name: "user_agent",
        short: "-A",
        long: "--user-agent",
        value_name: "STRING",
        help: "Override User-Agent",
      },
      {
        name: "dump_header",
        short: "-D",
        long: "--dump-header",
        value_name: "FILE",
        help: "Write response headers to file",
      },
      {
        name: "user",
        short: "-u",
        long: "--user",
        value_name: "USER:PASS",
        help: "HTTP Basic auth credentials",
      },
      { name: "stream", long: "--stream", help: "Stream response body" },
      { name: "sse", long: "--sse", help: "Treat response as Server-Sent Events" },
      { name: "sse_json", long: "--sse-json", help: "Output SSE events as NDJSON" },
      { name: "bearer", long: "--bearer", value_name: "TOKEN", help: "Authorization bearer token" },
      {
        name: "write_meta",
        long: "--write-meta",
        value_name: "FILE",
        help: "Write response metadata JSON, with any payment receipt, to file",
      },
      { name: "proxy", long: "--proxy", value_name: "URL", help: "Use an HTTP/HTTPS proxy" },
      { name: "no_proxy", long: "--no-proxy", help: "Disable all proxy use" },
      {
        name: "max_redirs",
        long: "--max-redirs",
        value_name: "N",
        help: "Maximum redirects when -L is used",
      },
      { name: "http2", long: "--http2", help: "Enable HTTP/2" },
      { name: "http1_1", long: "--http1.1", help: "Force HTTP/1.1 only" },
      {
        name: "referer",
        short: "-e",
        long: "--referer",
        value_name: "URL",
        help: "Set the Referer header",
      },
      { name: "compressed", long: "--compressed", help: "Request a compressed response" },
      {
        name: "remote_name",
        short: "-O",
        long: "--remote-name",
        help: "Save output using the URL filename",
      },
      { name: "include", short: "-i", long: "--include", help: "Include response headers" },
      {
        name: "output",
        short: "-o",
        long: "--output",
        value_name: "FILE",
        help: "Write output to file",
      },
    ],
  };
}
