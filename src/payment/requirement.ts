import { Policy, type Payment } from "machine-fetch";
import type { Challenge } from "mppx";
import { Types as X402 } from "mppx/x402";

/**
 * Converts an mppx challenge to machine-fetch's payment requirement, as `MppxFetch.requirement`
 * did before machine-fetch 0.6 moved its mppx adapter onto mppx's own `funders` option. The CLI
 * signs with its own mppx client, so it builds the requirement itself and plans and funds it with
 * machine-fetch's protocol-neutral `Payment` API.
 */

/**
 * mppx marks each challenge it translates from an x402 response with this global symbol. A
 * challenge's ID is chosen by the server, so only this mark tells a translated challenge from a
 * native one.
 */
const x402Challenge = Symbol.for("mppx.x402.challenge");

/** mppx's machine token (MACH), at this address on Tempo mainnet and Moderato. */
const machineToken = "0x20c000000000000000000000f37de3740adec032";

/** Native methods that mppx signs on `methodDetails.chainId`, or else on a chain of its own. */
const chainMethods: ReadonlySet<string> = new Set(["tempo", "evm"]);

/**
 * The requirement for `challenge`. A challenge mppx translated from x402 is read as x402; any
 * other is read as the native challenge mppx signs. Throws `Policy.InvalidPaymentError` for a
 * challenge that cannot be evaluated.
 */
export function requirement(challenge: Challenge.Challenge): Payment.Requirement {
  if ((challenge as unknown as Record<symbol, unknown>)[x402Challenge] === true)
    return x402Requirement(challenge);
  const request = challenge.request;
  const methodDetails = recordField(request, "methodDetails");
  const asset = stringField(request, "currency") ?? stringField(request, "asset");
  if (!asset) throw invalid("Mppx payment challenge has no asset");
  const recipient = stringField(request, "recipient") ?? stringField(request, "payTo");
  const decimals = numberField(request, "decimals") ?? numberField(methodDetails ?? {}, "decimals");
  const currency =
    stringField(request, "currencyCode") ??
    (challenge.method === "stripe" ? stringField(request, "currency")?.toUpperCase() : undefined);
  const amount = atomicAmount(request.amount ?? request.maxAmountRequired);
  return Object.freeze({
    protocol: "mpp",
    method: challenge.method,
    intent: challenge.intent,
    network: nativeNetwork(challenge.method, request, methodDetails),
    asset,
    amount,
    ...(recipient ? { recipient } : {}),
    resource: challenge.realm,
    ...(decimals !== undefined ? { decimals } : {}),
    ...(currency ? { currency } : {}),
    // mppx may pay a machine-enabled Tempo charge by swapping MACH, in an amount it cannot bound
    // before signing, so every funding-spend cap must refuse it.
    ...(challenge.method === "tempo" &&
    challenge.intent === "charge" &&
    amount > 0n &&
    methodDetails?.machineTokenEnabled === true &&
    asset.toLowerCase() !== machineToken
      ? { unboundedFunding: true }
      : {}),
    metadata: { challengeMeta: challenge.meta, request },
  });
}

/** An mppx-translated x402 v2 challenge, read from its payment requirements. */
function x402Requirement(challenge: Challenge.Challenge): Payment.Requirement {
  const parsed = X402.PaymentRequirementsSchema.safeParse(challenge.request);
  if (!parsed.success) throw invalid("Invalid Mppx x402 payment challenge", parsed.error);
  const { amount, asset, extra, network, payTo, scheme } = parsed.data;
  const resource = stringField(recordField(challenge.request, "resource") ?? {}, "url");
  return Object.freeze({
    protocol: "x402",
    method: scheme,
    intent: scheme === "exact" ? "charge" : `x402:${scheme}`,
    network: canonicalNetwork(network),
    asset,
    amount: atomicAmount(amount),
    recipient: payTo,
    resource: resource ?? challenge.realm,
    metadata: { extra, x402Version: 2 },
  });
}

/**
 * The network a native method signs on. A method may name it several ways, and they must agree,
 * or policy and funders would see a different network than the one paid. mppx's `tempo` and
 * `evm` methods sign on `methodDetails.chainId` alone, so such a challenge must name it.
 */
function nativeNetwork(
  method: string,
  request: Readonly<Record<string, unknown>>,
  methodDetails: Readonly<Record<string, unknown>> | undefined,
) {
  const signed = chainNetwork(methodDetails?.chainId);
  const named = [stringField(request, "network"), chainNetwork(request.chainId), signed].filter(
    (network) => network !== undefined,
  );
  if (chainMethods.has(method) && signed === undefined)
    throw invalid(`Mppx ${method} payment challenge names no methodDetails.chainId`);
  const networkId = methodDetails?.networkId;
  const fallback =
    typeof networkId === "string" && networkId.length > 0
      ? `${method}:${networkId}`
      : `mpp:${method}`;
  const [network = fallback] = named;
  if (named.some((other) => other !== network))
    throw invalid("Mppx payment challenge names conflicting networks");
  return canonicalNetwork(network);
}

function chainNetwork(chainId: unknown) {
  if (chainId === undefined) return undefined;
  if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || chainId <= 0)
    throw invalid("Payment chain ID must be a positive safe integer");
  return `eip155:${chainId}`;
}

/** Only the canonical decimal spelling, so one amount cannot be written two ways. */
function atomicAmount(value: unknown) {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value))
    throw invalid("Payment amount must be a canonical non-negative integer string");
  return BigInt(value);
}

/** Rejects an EVM network whose chain ID is not canonical, such as `eip155:01`. */
function canonicalNetwork(network: string) {
  if (network.startsWith("eip155:") && !/^eip155:[1-9]\d*$/.test(network))
    throw invalid("Payment network must be a canonical eip155:<chainId>");
  return network;
}

function invalid(message: string, cause?: unknown) {
  return new Policy.InvalidPaymentError(message, { cause });
}

function stringField(value: Readonly<Record<string, unknown>>, key: string) {
  const field = value[key];
  return typeof field === "string" ? field : undefined;
}

function numberField(value: Readonly<Record<string, unknown>>, key: string) {
  const field = value[key];
  return typeof field === "number" ? field : undefined;
}

function recordField(value: Readonly<Record<string, unknown>>, key: string) {
  const field = value[key];
  return typeof field === "object" && field !== null && !Array.isArray(field)
    ? (field as Readonly<Record<string, unknown>>)
    : undefined;
}
