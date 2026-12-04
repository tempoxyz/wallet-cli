import { Errors } from "incur";
import { Challenge, Credential, PaymentRequest } from "mppx";
import { Mppx, session as tempoSession } from "mppx/client";
import { Session as TempoSession } from "mppx/tempo";
import { parseUnits, zeroAddress, type Address, type Hex } from "viem";
import { Actions, Channel as TempoChannel } from "viem/tempo";

import { getOnChainChannel, readGracePeriod, readOnChainChannel } from "../payment/channel.js";
import { paymentReceipt, receiptTxHash } from "../payment/receipt.js";
import { requireSessionDescriptor } from "../payment/session-descriptor.js";
import {
  deleteSessionRecord,
  findReusableSessions,
  markSessionClosing,
  markSessionInvalidated,
  type PersistedSessionRecord,
  preserveSessionCumulative,
  upsertSessionRecord,
} from "../payment/session-store.js";
import { paymentError, paymentOutcomeUnknownError } from "../shared/errors.js";
import { createTempoPublicClient, networkName } from "../shared/network.js";
import { continuationCommand } from "../shared/next.js";
import { getRecord, nowSeconds, sanitizeText, stringValue } from "../shared/utils.js";
import {
  isMachSession,
  preparePaymentChallenge,
  sessionDetails,
  type SessionDetails,
  tempoPaymentChallengeResponse,
} from "./challenge.js";
import { cloneRequestInit, type FetchPlan } from "./fetch.js";
import {
  type PaymentIdentity,
  requestNetwork,
  resolvePaymentIdentity,
  storedAccessKeyLimit,
} from "./identity.js";
import type { RequestOptions } from "./options.js";
import { fetchPaidRequest, paidResponseFailures, paymentReceipts } from "./paid.js";
import { persistSessionReceipt, sessionShortfall, tryTopUpAndRetry } from "./session-topup.js";
import {
  assertWithinMaxSpend,
  formatTokenAmount,
  MaxSpendExceededError,
  spendCap,
} from "./spend.js";

// Dry-run reads only inform the quote, so a stalled RPC must not hold it up.
export const dryRunRpc = { timeout: 3_000, retryCount: 0 };

/**
 * Prefer a payable native MACH session before signing. Use the same deposit/reuse plan as the
 * payment and quote, including already-funded channels. Explicit token choices stay strict;
 * failed reads or insufficient MACH leave a compatible stablecoin offer available.
 */
export async function preferMachSession(response: Response, options: RequestOptions, url: string) {
  if (options.paymentToken || options.paymentIntent === "charge") return response;
  let offers: Challenge.Challenge[];
  try {
    offers = Challenge.fromResponseList(response);
  } catch {
    return response;
  }
  if (!offers.some(isMachSession)) return response;
  let selected: ReturnType<typeof preparePaymentChallenge> | undefined;
  try {
    selected = preparePaymentChallenge(
      response,
      {
        ...options,
        paymentToken: "MACH",
        paymentIntent: "session",
        dryRun: true,
      },
      url,
    );
    const details = sessionDetails(selected.challenge, url, options);
    const identity = await resolvePaymentIdentity(options);
    const plan = await planSessionPayment(details, identity, options, { dryRun: true });
    assertWithinMaxSpend(plan.signedCumulative, options);
    if (plan.depositRaw === 0n) return selected.response;
    if (await canFundSessionDeposit(identity, details, plan.depositRaw)) {
      const balance = await Actions.token.getBalance(
        createTempoPublicClient(details.chainId, dryRunRpc) as never,
        {
          account: identity.address,
          token: details.token as `0x${string}`,
        },
      );
      if (balance.amount >= plan.depositRaw) return selected.response;
    }
  } catch (error) {
    // A MACH session over the spending cap is refused by the payment, not traded for another offer.
    if (selected && error instanceof MaxSpendExceededError) return selected.response;
    // Preference is advisory. The normal path still validates and reports the selected offer.
  }
  const headers = new Headers(response.headers);
  headers.set(
    "www-authenticate",
    offers
      .filter(
        (offer) =>
          !isMachSession(offer) && (offer.intent === "session" || offer.intent === "charge"),
      )
      .map(Challenge.serialize)
      .join(", "),
  );
  try {
    return preparePaymentChallenge(
      new Response(null, { status: response.status, headers }),
      options,
      url,
    ).response;
  } catch {
    // Preserve the original diagnostic when no compatible alternative is advertised.
    return response;
  }
}

/** Published keys use their live allowance; an unpublished authorization has its initial limit. */
async function canFundSessionDeposit(
  identity: PaymentIdentity,
  details: SessionDetails,
  amount: bigint,
) {
  if (!("key" in identity)) return true;
  const client = createTempoPublicClient(details.chainId, dryRunRpc);
  const parameters = { account: identity.address, accessKey: identity.signerAddress };
  const metadata = await Actions.accessKey.getMetadata(client, parameters);
  if (metadata.isRevoked) return false;
  if (metadata.address === zeroAddress) {
    if (!identity.key.keyAuthorization) return false;
    const limit = storedAccessKeyLimit(identity.key, details.token);
    return limit === null || limit >= amount;
  }
  if (
    metadata.address.toLowerCase() !== identity.signerAddress.toLowerCase() ||
    (metadata.expiry !== 0n && metadata.expiry <= BigInt(nowSeconds()))
  )
    return false;
  if (metadata.spendPolicy === "unlimited") return true;
  const { remaining } = await Actions.accessKey.getRemainingLimit(client, {
    ...parameters,
    token: details.token as `0x${string}`,
  });
  return remaining >= amount;
}

export async function paySessionAndRetryRequest(
  paymentRequiredResponse: Response,
  request: FetchPlan,
  options: RequestOptions,
  challenge: Challenge.Challenge,
) {
  try {
    const details = sessionDetails(challenge, request.url, options);
    const identity = await resolvePaymentIdentity(options);
    const { reusable, depositRaw, signedCumulative } = await planSessionPayment(
      details,
      identity,
      options,
    );
    const challengeResponse = tempoPaymentChallengeResponse(paymentRequiredResponse);
    const payment = Mppx.create({
      methods: [
        tempoSession({
          ...identity.methodOptions,
          getClient: identity.getClient,
          maxDeposit: spendCap(options),
        }),
      ],
      polyfill: false,
    });

    let credential: string;
    let record: PersistedSessionRecord | undefined;

    if (reusable) {
      assertWithinMaxSpend(signedCumulative, options);
      const challengeEcho = challengeEchoJson(challenge);
      await preserveSessionCumulative(reusable.channel_id, signedCumulative, challengeEcho);
      credential = await payment.createCredential(challengeResponse, {
        action: "voucher",
        channelId: reusable.channel_id as `0x${string}`,
        cumulativeAmountRaw: signedCumulative.toString(),
        ...(reusable.descriptor_json ? { descriptor: requireSessionDescriptor(reusable) } : {}),
      });
      record = { ...reusable, challenge_echo: challengeEcho };
    } else {
      await assertSufficientSessionBalance(identity.address, details, depositRaw);
      assertWithinMaxSpend(signedCumulative, options);
      credential = await payment.createCredential(challengeResponse, {
        depositRaw: depositRaw.toString(),
      });
      record = sessionRecordFromOpenCredential({
        challenge,
        credential,
        depositRaw,
        details,
        identity,
        signedCumulative,
      });
      await upsertSessionRecord(record);
    }

    const paidInit = payment.transport.setCredential(cloneRequestInit(request.init), credential, {
      challenge,
    });
    const expectedReceipt = reusable
      ? {
          challengeId: challenge.id,
          channelId: reusable.channel_id,
          signedCumulative,
        }
      : undefined;
    const response = await fetchPaidRequest(
      { init: paidInit, url: request.url },
      options,
      credential,
    );
    if (reusable && response.status === 402) {
      const recovered = await tryTopUpAndRetry({
        challenge,
        credential,
        details,
        identity,
        onRetryResponse: (retriedResponse) =>
          reconcileSessionInvalidation({
            expectedReceipt,
            requestOptions: options,
            response: retriedResponse,
            reusable,
          }),
        onTopUpResponse: (topUpResponse) =>
          reconcileSessionInvalidation({
            requestOptions: options,
            response: topUpResponse,
            reusable,
          }),
        options,
        payment,
        paymentRequiredResponse,
        record,
        request,
        response,
        signedCumulative,
      });
      if (recovered) return recovered;
    }
    if (reusable) {
      await reconcileSessionInvalidation({
        expectedReceipt,
        requestOptions: options,
        response,
        reusable,
      });
    }
    try {
      await persistSessionReceipt(response, record.channel_id, signedCumulative);
    } catch {
      paidResponseFailures.add(response);
    }
    paymentReceipts.set(
      response,
      paymentReceipt({
        intent: challenge.intent,
        amount: details.amount,
        token: details.token,
        network: requestNetwork(options),
        payer: identity.address,
        txHash: receiptTxHash(response, record.channel_id),
        session: {
          channelId: record.channel_id,
          deposit: record.deposit,
          cumulative: signedCumulative,
          reused: reusable !== undefined,
        },
      }),
    );
    return response;
  } catch (error) {
    if (error instanceof Errors.IncurError) throw error;
    throw paymentError(sanitizeText(error instanceof Error ? error.message : String(error)));
  }
}

async function reconcileSessionInvalidation(options: {
  expectedReceipt?: SessionReceiptExpectation | undefined;
  requestOptions: RequestOptions;
  response: Response;
  reusable: PersistedSessionRecord;
}) {
  if (!(await isSessionInvalidationResponse(options.response, options.expectedReceipt))) return;

  const network = requestNetwork(options.requestOptions);
  const onChain = await getOnChainChannel({
    channelId: options.reusable.channel_id as Hex,
    escrowContract: options.reusable.escrow_contract as Address,
    network,
  }).catch(() => undefined);
  const listCommand = continuationCommand(["wallet", "sessions", "list"], network);
  if (onChain?.finalized) {
    const removed = await deleteSessionRecord(options.reusable.channel_id)
      .then(() => true)
      .catch(() => false);
    throw paymentOutcomeUnknownError(
      `Server returned HTTP ${options.response.status} for session channel ${options.reusable.channel_id} after the voucher was sent. The channel is closed on-chain${removed ? ", so its local record was removed" : ", but its local record could not be removed"}; check '${listCommand}' before retrying.`,
    );
  }
  const invalidated = await markSessionInvalidated(options.reusable.channel_id)
    .then(() => true)
    .catch(() => false);
  let markedClosing = false;
  if (onChain && onChain.closeRequestedAt !== 0n && onChain.deposit > onChain.settled) {
    const gracePeriod = await readGracePeriod({
      escrowContract: options.reusable.escrow_contract as Address,
      network,
    }).catch(() => undefined);
    if (gracePeriod !== undefined) {
      const closeRequestedAt = Number(onChain.closeRequestedAt);
      markedClosing = await markSessionClosing(
        options.reusable.channel_id,
        closeRequestedAt,
        closeRequestedAt + gracePeriod,
      )
        .then(() => true)
        .catch(() => false);
    }
  }
  const closeCommand = continuationCommand(
    ["wallet", "sessions", "close", options.reusable.channel_id],
    network,
  );
  const nonReusable = invalidated || markedClosing;
  throw paymentOutcomeUnknownError(
    `Server returned HTTP ${options.response.status} for session channel ${options.reusable.channel_id} after the voucher was sent, but the channel is not confirmed closed on-chain; its local record was kept${nonReusable ? " and marked non-reusable" : ", but could not be marked non-reusable"}. Run '${closeCommand}' to close and withdraw it, or check '${listCommand}' before retrying.`,
  );
}

type SessionPayer = Pick<PaymentIdentity, "address" | "signerAddress">;

type SessionPlanOptions = {
  /** Decide as a payment does, but keep stale records for the payment to delete and bound RPC reads. */
  dryRun?: boolean | undefined;
};

/**
 * How a session payment proceeds, shared by payments and dry runs: a voucher on a reusable stored
 * channel, or a new channel locking `depositRaw`. On reuse, `depositRaw` is the top-up the
 * payment sends if the server rejects a voucher beyond the on-chain deposit. `signedCumulative`
 * is the voucher amount the spending cap bounds.
 */
export async function planSessionPayment(
  details: SessionDetails,
  identity: SessionPayer,
  options: RequestOptions,
  plan: SessionPlanOptions = {},
) {
  const reusable = await reusableSessionRecord(details, identity, options, plan);
  if (reusable) {
    const signedCumulative =
      maxBigInt(reusable.cumulative_amount, reusable.accepted_cumulative, reusable.server_spent) +
      details.amount;
    return {
      reusable,
      depositRaw: sessionShortfall(reusable, signedCumulative),
      signedCumulative,
    };
  }
  return {
    reusable: undefined,
    depositRaw: sessionDepositRaw(details, options),
    signedCumulative: details.amount,
  };
}

async function reusableSessionRecord(
  details: SessionDetails,
  identity: SessionPayer,
  options: RequestOptions,
  plan: SessionPlanOptions,
): Promise<PersistedSessionRecord | undefined> {
  const discard = async (record: PersistedSessionRecord) => {
    if (!plan.dryRun) await deleteSessionRecord(record.channel_id);
  };
  const records = await findReusableSessions({
    authorizedSigner: identity.signerAddress,
    chainId: details.chainId,
    escrowContract: details.escrowContract,
    origin: details.origin,
    payee: details.payee,
    payer: identity.address,
    token: details.token,
  });
  for (const record of records) {
    // A v2 record without its descriptor can never sign a voucher; try the next one.
    if (
      record.escrow_contract.toLowerCase() === TempoChannel.address.toLowerCase() &&
      !record.descriptor_json
    ) {
      await discard(record);
      continue;
    }

    const onChain = await readOnChainChannel(record, plan.dryRun ? dryRunRpc : {});
    if (
      !onChain ||
      onChain.closeRequestedAt !== 0n ||
      onChain.deposit <= onChain.settled ||
      onChain.payer.toLowerCase() !== identity.address.toLowerCase() ||
      onChain.payee.toLowerCase() !== details.payee ||
      onChain.token.toLowerCase() !== details.token ||
      onChain.authorizedSigner.toLowerCase() !== identity.signerAddress.toLowerCase()
    ) {
      // Keep a closing channel that still holds refundable deposit so it remains withdrawable.
      if (onChain && onChain.closeRequestedAt !== 0n && onChain.deposit > onChain.settled) {
        if (!plan.dryRun) {
          const gracePeriod = await readGracePeriod({
            escrowContract: record.escrow_contract as Address,
            network: requestNetwork(options),
          });
          const closeRequestedAt = Number(onChain.closeRequestedAt);
          await markSessionClosing(
            record.channel_id,
            closeRequestedAt,
            closeRequestedAt + gracePeriod,
          );
        }
      } else {
        await discard(record);
      }
      continue;
    }
    // The stored deposit can lag the chain, e.g. when a top-up landed but its record update failed.
    return { ...record, deposit: onChain.deposit };
  }
  return undefined;
}

export type SessionReceiptExpectation = {
  challengeId: string;
  channelId: string;
  signedCumulative: bigint;
};

function acknowledgesSessionVoucher(
  response: Response,
  expected: SessionReceiptExpectation | undefined,
) {
  if (!expected) return false;
  const header = response.headers.get("payment-receipt")?.trim();
  if (!header) return false;
  try {
    const receipt = TempoSession.Precompile.Receipt.deserializeSessionReceipt(header);
    if (
      receipt.method !== "tempo" ||
      receipt.intent !== "session" ||
      receipt.status !== "success"
    ) {
      return false;
    }
    if (receipt.channelId.toLowerCase() !== expected.channelId.toLowerCase()) return false;
    if (receipt.challengeId !== expected.challengeId) return false;
    const acceptedCumulative = BigInt(receipt.acceptedCumulative);
    const serverSpent = BigInt(receipt.spent);
    return (
      serverSpent >= 0n &&
      serverSpent <= acceptedCumulative &&
      acceptedCumulative === expected.signedCumulative
    );
  } catch {
    return false;
  }
}

export async function isSessionInvalidationResponse(
  response: Response,
  expectedReceipt?: SessionReceiptExpectation,
) {
  if (response.status !== 404 && response.status !== 410) return false;
  if (acknowledgesSessionVoucher(response, expectedReceipt)) return false;

  const authenticate = response.headers.get("www-authenticate")?.toLowerCase() ?? "";
  if (authenticate.includes("mpp") || authenticate.includes("payment")) return true;

  const body = await response
    .clone()
    .text()
    .catch(() => "");
  const text = body.toLowerCase();
  return (
    (text.includes("session") || text.includes("channel")) &&
    (text.includes("not found") ||
      text.includes("invalid") ||
      text.includes("expired") ||
      text.includes("closed"))
  );
}

/**
 * The deposit a new session locks: the server's suggestion, else an explicit cap, else the
 * per-call amount. Opening needs only a deposit that covers the per-call amount, so a deposit
 * above the spending cap is lowered to the cap.
 */
function sessionDepositRaw(details: SessionDetails, options: RequestOptions) {
  const maxSpend = parseUnits(spendCap(options), 6);
  const suggested =
    details.suggestedDeposit !== undefined
      ? maxBigInt(details.suggestedDeposit, details.amount)
      : undefined;
  const preferred = suggested ?? (options.maxSpend === undefined ? details.amount : maxSpend);
  const deposit = preferred > maxSpend ? maxSpend : preferred;
  if (deposit < details.amount) throw paymentError("Session payment exceeds --max-spend");
  return deposit;
}

async function assertSufficientSessionBalance(
  payer: string,
  details: SessionDetails,
  depositRaw: bigint,
) {
  const client = createTempoPublicClient(details.chainId);
  const balance = (
    await Actions.token.getBalance(client as never, {
      account: payer as `0x${string}`,
      token: details.token as `0x${string}`,
    })
  ).amount;
  if (balance >= depositRaw) return;
  throw paymentError(
    `Insufficient balance for session deposit: available=${formatTokenAmount(balance)} required=${formatTokenAmount(depositRaw)}`,
  );
}

function sessionRecordFromOpenCredential(options: {
  challenge: Challenge.Challenge;
  credential: string;
  depositRaw: bigint;
  details: SessionDetails;
  identity: PaymentIdentity;
  signedCumulative: bigint;
}): PersistedSessionRecord {
  const parsed = Credential.deserialize<Record<string, unknown>>(options.credential);
  const payload = getRecord(parsed.payload);
  const channelId = stringValue(payload.channelId).toLowerCase();
  if (!channelId) throw paymentError("Session open credential did not include channelId");
  const now = nowSeconds();
  return {
    accepted_cumulative: 0n,
    authorized_signer: stringValue(
      payload.authorizedSigner || options.identity.signerAddress,
    ).toLowerCase(),
    chain_id: options.details.chainId,
    challenge_echo: challengeEchoJson(options.challenge),
    channel_id: channelId,
    close_requested_at: 0,
    created_at: now,
    cumulative_amount: options.signedCumulative,
    deposit: options.depositRaw,
    descriptor_json: payload.descriptor ? JSON.stringify(payload.descriptor) : undefined,
    escrow_contract: options.details.escrowContract,
    grace_ready_at: 0,
    last_used_at: now,
    network: networkName(options.details.chainId),
    origin: options.details.origin,
    payee: options.details.payee,
    payer: options.identity.address.toLowerCase(),
    request_url: options.details.requestUrl,
    salt: "0x00",
    server_spent: 0n,
    session_protocol: sessionProtocol(options.challenge) ?? (payload.descriptor ? "v2" : "v1"),
    state: "active",
    token: options.details.token,
  };
}

function sessionProtocol(challenge: Challenge.Challenge) {
  const request = challenge.request as Record<string, unknown>;
  const methodDetails = getRecord(request.methodDetails);
  return stringValue(methodDetails.sessionProtocol) || undefined;
}

function challengeEchoJson(challenge: Challenge.Challenge) {
  return JSON.stringify({
    id: challenge.id,
    realm: challenge.realm,
    method: challenge.method,
    intent: challenge.intent,
    request: PaymentRequest.serialize(challenge.request),
    ...(challenge.expires ? { expires: challenge.expires } : {}),
    ...(challenge.digest ? { digest: challenge.digest } : {}),
    ...(challenge.opaque ? { opaque: challenge.opaque } : {}),
    ...(challenge.header ? { header: challenge.header } : {}),
  });
}

function maxBigInt(...values: bigint[]) {
  return values.reduce((max, value) => (value > max ? value : max), 0n);
}
