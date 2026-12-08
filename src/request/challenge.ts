import { tempoUsdTokens } from "../shared/chains.js";
import { Challenge, Constants } from "mppx";
import { Types as X402 } from "mppx/x402";
import { machineTokenDeployments } from "mppx/tempo";
import { isAddress } from "viem";
import { Channel as TempoChannel } from "viem/tempo";

import { caip2 } from "../payment/funding.js";
import { requirement } from "../payment/requirement.js";
import { originFromUrl } from "../payment/session-store.js";
import { paymentError, usageError, walletError } from "../shared/errors.js";
import { escrowContract, networkName, networks } from "../shared/network.js";
import { escapeInvisible, getRecord, stringValue } from "../shared/utils.js";
import { requestNetwork } from "./identity.js";
import {
  isExplicitNonMachPaymentToken,
  isMachPaymentToken,
  type MachService,
  machNotAcceptedError,
  machService,
} from "./mach.js";
import type { RequestOptions } from "./options.js";
import { enforceMaxSpend } from "./spend.js";

/**
 * Whether a challenge selects a field a Payment credential may go in: `Authorization` (the
 * default) or `Payment-Authorization`, matched case-insensitively. Any other field, such as
 * `Content-Type`, would let a server overwrite a request header with the credential. mppx parses
 * no challenge that names a field other than `Payment-Authorization`, so a 402 that names
 * `Authorization` is skipped before it gets here.
 */
export function hasSupportedCredentialHeader(challenge: Challenge.Challenge) {
  const header = challenge.header?.toLowerCase();
  return (
    header === undefined ||
    header === Constants.Headers.authorization.toLowerCase() ||
    header === Constants.Headers.paymentAuthorization.toLowerCase()
  );
}

/**
 * Whether a challenge is a canonical zero-amount Tempo proof (`amount: "0"`), which the
 * requirement parser accepts as a zero-amount charge.
 */
export function isCanonicalZeroAmountProof(challenge: Challenge.Challenge) {
  return (
    challenge.method === "tempo" &&
    challenge.intent === "charge" &&
    (challenge.request as Record<string, unknown>).amount === "0"
  );
}

/**
 * Whether a challenge is a zero-amount Tempo charge, which mppx authorizes with an EIP-712
 * `Proof(account, challengeId, realm)` rather than a token transfer.
 */
export function isZeroAmountProofChallenge(challenge: Challenge.Challenge) {
  if (challenge.method !== "tempo" || challenge.intent !== "charge") return false;
  const amount = (challenge.request as Record<string, unknown>).amount;
  if (typeof amount !== "string" || amount.trim() === "") return false;
  try {
    return BigInt(amount) === 0n;
  } catch {
    return false;
  }
}

function isAscii(value: string) {
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) >= 0x80) return false;
  }
  return true;
}

/**
 * Whether `requestUrl` is an HTTPS URL on the default port whose ASCII hostname matches `realm`
 * (ASCII case-insensitively). Both sides must be ASCII so internationalized names match only in
 * punycode (`xn--`) form and distinct Unicode labels never fold onto each other.
 */
export function originOwnsRealm(requestUrl: string, realm: string) {
  if (!realm || !isAscii(realm)) return false;
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || (url.port !== "" && url.port !== "443")) return false;
  const host = url.hostname;
  return Boolean(host) && isAscii(host) && host.toLowerCase() === realm.toLowerCase();
}

/** Whether `realm` is owned by `requestUrl` or explicitly trusted via `--trust-proof-realm`. */
export function isTrustedProofRealm(
  realm: string,
  requestUrl: string,
  options: Pick<RequestOptions, "trustProofRealms">,
) {
  return originOwnsRealm(requestUrl, realm) || Boolean(options.trustProofRealms?.includes(realm));
}

const SAFE_BARE_REALM = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/**
 * Ensures a zero-amount Tempo proof is only signed for a realm owned by `requestUrl` or
 * explicitly trusted with `--trust-proof-realm`.
 */
export function validateProofRealm(
  challenge: Challenge.Challenge,
  requestUrl: string,
  options: Pick<RequestOptions, "trustProofRealms">,
) {
  if (!isZeroAmountProofChallenge(challenge)) return;
  if (isTrustedProofRealm(challenge.realm, requestUrl, options)) return;
  let origin: string;
  try {
    origin = new URL(requestUrl).origin;
  } catch {
    origin = requestUrl;
  }
  const displayRealm = escapeInvisible(challenge.realm);
  const overrideHint = SAFE_BARE_REALM.test(challenge.realm)
    ? `pass --trust-proof-realm ${challenge.realm}`
    : "pass --trust-proof-realm with the exact realm";
  throw paymentError(
    `Refusing to sign a zero-amount Tempo proof for realm ${JSON.stringify(displayRealm)} from ${escapeInvisible(origin)}; ${overrideHint} to allow it for this request`,
  );
}

function hasInvalidOrExpiredExpiry(challenge: Challenge.Challenge) {
  return Boolean(
    challenge.expires &&
    (!Number.isFinite(Date.parse(challenge.expires)) ||
      Date.parse(challenge.expires) <= Date.now()),
  );
}

function isUsableTrustedProof(
  challenge: Challenge.Challenge,
  expectedChain: number,
  requestUrl: string,
  options: Pick<RequestOptions, "trustProofRealms" | "paymentToken">,
) {
  const request = challenge.request as Record<string, unknown>;
  const currency = stringValue(request.currency);
  const details = getRecord(request.methodDetails);
  if (
    !(
      isCanonicalZeroAmountProof(challenge) &&
      isTrustedProofRealm(challenge.realm, requestUrl, options) &&
      !hasInvalidOrExpiredExpiry(challenge) &&
      isAddress(currency) &&
      !isMachPaymentToken(currency) &&
      !(
        isMachPaymentToken(options.paymentToken) &&
        (details.machineTokenEnabled !== true ||
          (Array.isArray(details.splits) && details.splits.length > 0))
      )
    )
  ) {
    return false;
  }
  const normalized =
    details.chainId === undefined
      ? {
          ...challenge,
          request: {
            ...challenge.request,
            methodDetails: { ...details, chainId: expectedChain },
          },
        }
      : challenge;
  try {
    const parsed = requirement(normalized);
    return (
      parsed.protocol === "mpp" && parsed.amount === 0n && parsed.network === caip2(expectedChain)
    );
  } catch {
    return false;
  }
}

function selectTempoChargeOffer(
  charges: Challenge.Challenge[],
  expectedChain: number,
  requestUrl: string,
  options: Pick<RequestOptions, "trustProofRealms" | "paymentToken">,
  listed = new Set(tempoUsdTokens(expectedChain).map((token) => token.toLowerCase())),
) {
  const firstListed = charges.find(
    (offer) =>
      offer.intent === "charge" &&
      (isCanonicalZeroAmountProof(offer) ||
        (!isZeroAmountProofChallenge(offer) &&
          listed.has(stringValue(offer.request.currency).toLowerCase()))),
  );
  const listedCharge =
    firstListed &&
    isCanonicalZeroAmountProof(firstListed) &&
    !isTrustedProofRealm(firstListed.realm, requestUrl, options)
      ? (charges.find((offer) => isUsableTrustedProof(offer, expectedChain, requestUrl, options)) ??
        firstListed)
      : firstListed;
  return { listedCharge, charge: listedCharge ?? charges[0] };
}

/**
 * Pass exactly the validated offer to mppx. Observation hooks cannot reject payment. `service`
 * names the service, and how to retry it, when it does not accept MACH; the request URL's host
 * unless given.
 */
export function preparePaymentChallenge(
  response: Response,
  options: RequestOptions,
  requestUrl: string,
  service = machService(options, requestUrl),
) {
  const selected = selectPaymentTokenResponse(response, options.paymentToken, service);
  const header = selected.headers.get("www-authenticate");
  const error = paymentChallengeError(header);
  if (error) throw error;
  let challenges: Challenge.Challenge[];
  try {
    challenges = Challenge.deserializeList(header!);
  } catch {
    throw paymentError("Malformed payment challenge");
  }
  // mppx already skips offers that select a credential field other than Payment-Authorization, as
  // the spec requires, so this filter only guards against one it would still parse.
  challenges = challenges.filter(hasSupportedCredentialHeader);
  if (challenges.length === 0) {
    const skipped = Challenge.countUnsupportedCredentialHeaders(header);
    throw paymentError(
      skipped > 0
        ? Challenge.withSkippedChallenges("Server offered no supported payment challenge", skipped)
        : "Malformed payment challenge",
    );
  }
  const expectedChain = requestNetwork(options).chainId;
  const networkChallenges = challenges.filter(
    (offer) => paymentChallengeChainId(offer, options) === expectedChain,
  );
  // Prefer offers on the selected network before applying intent preference.
  // Keep mismatched offers when none match so the network diagnostic remains explicit.
  if (networkChallenges.length > 0) challenges = networkChallenges;
  const charges = challenges.filter(
    (offer) =>
      offer.method === "tempo" &&
      // Funding policy reads an offer with a synthesized x402 id as an x402 requirement (its
      // `asset`), while the Tempo signer pays its `currency`: a native offer may not wear one.
      !offer.id.startsWith(X402.syntheticChallengeIdPrefix) &&
      (offer.intent === "charge" ||
        (options.paymentIntent === "auto" && offer.intent === "subscription")),
  );
  // --max-spend prices only the USD tokens the CLI lists, so a charge in another token is refused.
  // Prefer the first one-time charge it can pay: in a listed token, or a zero-amount proof, which
  // moves nothing. When a zero-amount proof is chosen first and its realm is not owned or trusted,
  // prefer a later usable canonical zero-amount proof whose realm is trusted rather than refusing
  // or falling back to a paid charge. Only when there is none does the first offer, charge or
  // subscription, stand, so a recurring subscription never wins over a payable one-time charge,
  // and a refusal still names the token.
  const listed = new Set(tempoUsdTokens(expectedChain).map((token) => token.toLowerCase()));
  const { listedCharge, charge } = selectTempoChargeOffer(
    charges,
    expectedChain,
    requestUrl,
    options,
    listed,
  );
  // In auto intent, `--mach` asks for a one-time charge, so a MACH session is used only when the
  // server offers no machine-enabled charge.
  const sessions =
    options.paymentIntent === "session" ||
    (options.paymentIntent === "auto" && !(isMachPaymentToken(options.paymentToken) && charge))
      ? challenges.filter(isV2SessionChallenge)
      : [];
  // Sessions lock deposits under the same USD token allowlist (plus canonical native v2 MACH when
  // allowed): prefer an offer in an allowed token, yield to a listed charge under auto intent when
  // no session token is allowed, and otherwise keep the first session so the refusal names its token.
  const allowedSession = sessions.find((offer) =>
    isAllowedSessionToken(offer, expectedChain, options, listed),
  );
  const session =
    allowedSession ??
    (options.paymentIntent === "session" || !listedCharge ? sessions[0] : undefined);
  const challenge = session ?? charge;
  if (!challenge || (options.paymentIntent === "session" && !session))
    throw paymentError("Server did not offer a compatible payment intent");
  const details = getRecord(challenge.request.methodDetails);
  const offeredChain = paymentChallengeChainId(challenge, options);
  if (offeredChain !== expectedChain)
    throw paymentError(
      `Payment network mismatch: expected chain ${expectedChain}, received ${escapeInvisible(String(offeredChain))}`,
    );
  if (challenge.intent === "subscription" && options.maxSpend !== undefined)
    throw paymentError(
      "--max-spend cannot enforce cumulative spending for recurring subscriptions; choose a charge or session offer",
    );
  if (hasInvalidOrExpiredExpiry(challenge))
    throw paymentError("Payment challenge is expired or has an invalid expiry");
  const rawAmount = (challenge.request as Record<string, unknown>).amount;
  if (typeof rawAmount !== "string" || !/^\d+$/.test(rawAmount))
    throw paymentError("Payment challenge is missing a valid amount");
  validatePaymentAddresses(challenge);
  const deployment = machineTokenDeployments[expectedChain as keyof typeof machineTokenDeployments];
  if (
    isMachPaymentToken(stringValue(challenge.request.currency)) &&
    !(
      isMachSession(challenge) &&
      stringValue(challenge.request.currency).toLowerCase() === deployment?.token.toLowerCase()
    )
  )
    throw paymentError(
      "MACH must use a native v2 session or a machine-enabled settlement-currency charge; it cannot be advertised as a charge currency",
    );
  if (isMachPaymentToken(options.paymentToken)) {
    if (options.maxSpend === undefined && !options.dryRun)
      throw usageError("MACH payments require --max-spend (or TEMPO_MAX_SPEND)");
    if (
      !isMachSession(challenge) &&
      (challenge.intent !== "charge" || details.machineTokenEnabled !== true)
    )
      throw machNotAcceptedError(service);
    if (challenge.intent === "charge" && Array.isArray(details.splits) && details.splits.length > 0)
      throw paymentError("MACH settlement does not support split charge offers");
  }
  if (challenge.intent === "session") sessionDetails(challenge, requestUrl, options);
  enforceMaxSpend(challenge, options);
  const headers = new Headers(selected.headers);
  headers.set("www-authenticate", Challenge.serialize(challenge));
  return { challenge, response: new Response(null, { status: selected.status, headers }) };
}

export function sessionDetails(
  challenge: Challenge.Challenge,
  requestUrl: string,
  options: RequestOptions,
) {
  const request = challenge.request as Record<string, unknown>;
  const methodDetails = getRecord(request.methodDetails);
  const resolvedChainId =
    typeof methodDetails.chainId === "number"
      ? methodDetails.chainId
      : requestNetwork(options).chainId;
  const amount = bigintField(request.amount, "amount");
  const token = stringValue(request.currency).toLowerCase();
  const payee = stringValue(request.recipient).toLowerCase();
  const sessionProtocol = stringValue(methodDetails.sessionProtocol) || "v1";
  const feeToken = stringValue(methodDetails.feeToken).toLowerCase() || undefined;
  if (!token) throw paymentError("Session challenge is missing currency");
  if (!payee) throw paymentError("Session challenge is missing recipient");
  if (feeToken && (!isAddress(feeToken) || isMachPaymentToken(feeToken)))
    throw paymentError(
      "Session challenge must name a valid fee token; MACH cannot pay transaction fees",
    );
  if (isMachPaymentToken(token) && !feeToken)
    throw paymentError("MACH sessions require an advertised fee token for transaction fees");
  if (sessionProtocol !== "v1" && sessionProtocol !== "v2")
    throw paymentError(`Unsupported Tempo session protocol: ${escapeInvisible(sessionProtocol)}`);

  const expectedEscrow =
    sessionProtocol === "v2" ? TempoChannel.address : escrowContract(resolvedChainId);
  for (const advertisedEscrow of [methodDetails.escrowContract, methodDetails.escrow]) {
    const address = stringValue(advertisedEscrow);
    if (address && address.toLowerCase() !== expectedEscrow.toLowerCase())
      throw paymentError(
        `Unsupported Tempo session escrow: expected ${expectedEscrow}, received ${escapeInvisible(address)}`,
      );
  }
  if (!isAllowedSessionToken(challenge, resolvedChainId, options)) {
    const network =
      networks.find((candidate) => candidate.chainId === resolvedChainId)?.name ??
      networkName(resolvedChainId);
    throw walletError({
      code: "E_LIMIT_EXCEEDED",
      message: `--max-spend cannot cap a payment in ${escapeInvisible(token)} on ${network}: it is not a USD token the CLI lists, so it was not paid`,
    });
  }

  return {
    amount,
    chainId: resolvedChainId,
    escrowContract: expectedEscrow.toLowerCase(),
    feePayer: Boolean(methodDetails.feePayer),
    feeToken,
    origin: originFromUrl(requestUrl),
    payee,
    requestUrl,
    sessionProtocol,
    suggestedDeposit:
      typeof request.suggestedDeposit === "string" && /^\d+$/.test(request.suggestedDeposit)
        ? BigInt(request.suggestedDeposit)
        : undefined,
    token,
  };
}

export type SessionDetails = ReturnType<typeof sessionDetails>;

/** TIP-1095 allows MACH to settle directly to the payee through the native channel contract. */
export function isMachSession(challenge: Challenge.Challenge) {
  return (
    challenge.method === "tempo" &&
    challenge.intent === "session" &&
    getRecord(challenge.request.methodDetails).sessionProtocol === "v2" &&
    isMachPaymentToken(stringValue(challenge.request.currency))
  );
}

function isV2SessionChallenge(challenge: Challenge.Challenge) {
  return (
    challenge.method === "tempo" &&
    challenge.intent === "session" &&
    Constants.getMethodDetail(
      challenge.request.methodDetails,
      Constants.MethodDetailKeys.sessionProtocol,
    ) === Constants.SessionProtocols.v2
  );
}

function isAllowedSessionToken(
  challenge: Challenge.Challenge,
  chainId: number,
  options: RequestOptions,
  listed = new Set(tempoUsdTokens(chainId).map((token) => token.toLowerCase())),
) {
  const token = stringValue(challenge.request.currency).toLowerCase();
  if (!token) return false;
  if (listed.has(token)) return true;
  if (isExplicitNonMachPaymentToken(options.paymentToken)) return false;
  const deployment = machineTokenDeployments[chainId as keyof typeof machineTokenDeployments];
  return (
    deployment !== undefined && isMachSession(challenge) && token === deployment.token.toLowerCase()
  );
}

export function sessionChallengeFromHeader(header: string | null) {
  if (!header) return undefined;
  try {
    return Challenge.deserializeList(header).find(isV2SessionChallenge);
  } catch {
    return undefined;
  }
}

export function chargeChallengeFromHeader(
  header: string | null,
  sessionChallenge: Challenge.Challenge,
  options: RequestOptions,
  requestUrl = options.url,
) {
  if (!header) return undefined;
  try {
    const sessionRequest = sessionChallenge.request as Record<string, unknown>;
    const sessionMethodDetails = getRecord(sessionRequest.methodDetails);
    const sessionChainId = normalizedChallengeChainId(sessionMethodDetails, options);
    const sessionCurrency = stringValue(sessionRequest.currency).toLowerCase();
    const sessionRecipient = stringValue(sessionRequest.recipient).toLowerCase();
    const expectedChain = requestNetwork(options).chainId;
    const rawChallenges = Challenge.deserializeList(header);

    // Mirror the charge selector used by `--payment-intent charge` so fallback advice only names
    // an offer that the advised retry will actually accept.
    let retryChallenges = rawChallenges.filter(hasSupportedCredentialHeader);
    if (options.paymentToken) {
      const token = options.paymentToken;
      retryChallenges = retryChallenges.filter((challenge) => {
        if (challenge.method !== "tempo") return false;
        const request = challenge.request as Record<string, unknown>;
        if (isMachPaymentToken(token))
          return (
            isMachSession(challenge) ||
            (challenge.intent === "charge" &&
              getRecord(request.methodDetails).machineTokenEnabled === true)
          );
        return stringValue(request.currency).toLowerCase() === token.toLowerCase();
      });
    }
    const networkChallenges = retryChallenges.filter(
      (offer) => paymentChallengeChainId(offer, options) === expectedChain,
    );
    if (networkChallenges.length > 0) retryChallenges = networkChallenges;
    const retryCharges = retryChallenges.filter(
      (offer) =>
        offer.method === "tempo" &&
        !offer.id.startsWith(X402.syntheticChallengeIdPrefix) &&
        offer.intent === "charge",
    );
    const { charge: retrySelected } = selectTempoChargeOffer(
      retryCharges,
      expectedChain,
      requestUrl,
      options,
    );
    if (retrySelected && isZeroAmountProofChallenge(retrySelected)) {
      if (!isUsableTrustedProof(retrySelected, expectedChain, requestUrl, options))
        return undefined;
      const request = retrySelected.request as Record<string, unknown>;
      const methodDetails = getRecord(request.methodDetails);
      const recipient = stringValue(request.recipient).toLowerCase();
      return normalizedChallengeChainId(methodDetails, options) === sessionChainId &&
        stringValue(request.currency).toLowerCase() === sessionCurrency &&
        (!recipient || recipient === sessionRecipient)
        ? retrySelected
        : undefined;
    }

    return rawChallenges
      .filter((challenge) => {
        if (challenge.method !== "tempo" || challenge.intent !== "charge") return false;
        // Recommend only charges the paid retry would accept.
        if (!hasSupportedCredentialHeader(challenge)) return false;
        if (isZeroAmountProofChallenge(challenge)) return false;
        const request = challenge.request as Record<string, unknown>;
        const methodDetails = getRecord(request.methodDetails);
        return (
          normalizedChallengeChainId(methodDetails, options) === sessionChainId &&
          stringValue(request.currency).toLowerCase() === sessionCurrency &&
          stringValue(request.recipient).toLowerCase() === sessionRecipient
        );
      })
      .sort((left, right) => {
        const leftAmount = challengeAmount(left);
        const rightAmount = challengeAmount(right);
        return leftAmount < rightAmount ? -1 : leftAmount > rightAmount ? 1 : 0;
      })[0];
  } catch {
    return undefined;
  }
}

export function normalizedChallengeChainId(
  methodDetails: Record<string, unknown>,
  options: RequestOptions,
) {
  return typeof methodDetails.chainId === "number"
    ? methodDetails.chainId
    : requestNetwork(options).chainId;
}

function paymentChallengeChainId(challenge: Challenge.Challenge, options: RequestOptions) {
  return (
    getRecord(challenge.request.methodDetails).chainId ??
    (challenge.intent === "subscription" ? 42431 : requestNetwork(options).chainId)
  );
}

export function challengeAmount(challenge: Challenge.Challenge) {
  const amount = (challenge.request as Record<string, unknown>).amount;
  if (typeof amount === "string" && /^\d+$/.test(amount)) return BigInt(amount);
  throw paymentError("Charge challenge is missing amount");
}

function bigintField(value: unknown, name: string) {
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  throw paymentError(`Session challenge is missing ${name}`);
}

function offeredTempoCurrencies(header: string | null) {
  if (!header) return [];
  try {
    return [
      ...new Set(
        Challenge.deserializeList(header).flatMap((challenge) => {
          if (challenge.method !== "tempo") return [];
          const request = challenge.request as Record<string, unknown>;
          const currency = stringValue(request.currency).toLowerCase();
          return currency ? [currency] : [];
        }),
      ),
    ];
  } catch {
    return [];
  }
}

export function tempoPaymentChallengeResponse(response: Response) {
  if (!response.headers.has("www-authenticate") || !response.headers.has("payment-required"))
    return response;

  const headers = new Headers(response.headers);
  headers.delete("payment-required");
  return new Response(null, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/**
 * `service` names the service when it offers neither a native MACH session nor a machine-enabled
 * charge for MACH.
 */
export function selectPaymentTokenResponse(
  response: Response,
  token: string | undefined,
  service: MachService = { host: "The service", retry: "Retry without --mach." },
) {
  if (!token) return response;
  const header = response.headers.get("www-authenticate");
  if (!header) return response;

  let challenges: Challenge.Challenge[];
  try {
    challenges = Challenge.deserializeList(header).filter((challenge) => {
      if (challenge.method !== "tempo") return false;
      const request = challenge.request as Record<string, unknown>;
      if (isMachPaymentToken(token))
        return (
          isMachSession(challenge) ||
          (challenge.intent === "charge" &&
            getRecord(request.methodDetails).machineTokenEnabled === true)
        );
      return stringValue(request.currency).toLowerCase() === token.toLowerCase();
    });
  } catch {
    return response;
  }

  if (challenges.length === 0) {
    if (isMachPaymentToken(token)) throw machNotAcceptedError(service);
    const available = offeredTempoCurrencies(header).map(escapeInvisible);
    throw paymentError(
      `Server did not offer payment token ${token}.${available.length > 0 ? ` Available tokens: ${available.join(", ")}.` : ""}`,
    );
  }

  const headers = new Headers(response.headers);
  headers.set(
    "www-authenticate",
    challenges.map((challenge) => Challenge.serialize(challenge)).join(", "),
  );
  return new Response(null, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function paymentChallengeError(header: string | null) {
  if (!header)
    return paymentError("Payment required but response is missing WWW-Authenticate header");
  if (!/(^|,)\s*Payment\s/i.test(header))
    return paymentError("Unsupported or malformed payment challenge in WWW-Authenticate header");
  if (!/method="?tempo"?/i.test(header))
    return paymentError("Unsupported payment method in WWW-Authenticate header");
  return undefined;
}

function validatePaymentAddresses(challenge: Challenge.Challenge) {
  const request = challenge.request as Record<string, unknown>;
  if (!isAddress(stringValue(request.currency)))
    throw paymentError("Payment challenge is missing a valid currency address");
  const isProof = isCanonicalZeroAmountProof(challenge);
  if (!isProof && !isAddress(stringValue(request.recipient)))
    throw paymentError("Payment challenge is missing a valid recipient address");
}
