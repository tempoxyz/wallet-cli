/**
 * A local MPP server for the end-to-end suite, built with mppx against the stack's node. It serves
 * real Tempo charge, session, and subscription endpoints that pay pathUSD to a payee of its own, a
 * paid server-sent event stream, an MPP `evm` charge and an x402 charge in USDC on the stand-in for
 * Base, which settle on chain, free endpoints for the curl-style flags, and a service directory
 * fixture for `tempo wallet services`.
 * @module
 */
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'

import { Challenge, Receipt } from 'mppx'
import { evm, Mppx, NodeListener, Request as ServerRequest, Store, tempo } from 'mppx/server'
import { Secp256k1 } from 'ox'
import { type Hex, parseSignature } from 'viem'
import { writeContract } from 'viem/actions'
import { Account, Actions } from 'viem/tempo'

import * as Chain from './Chain.ts'
import * as Evm from './Evm.ts'

/** A running server. */
export type Server = {
  /** Stops the server. */
  close: () => Promise<void>
  /** The server's origin, such as `http://127.0.0.1:41234`. */
  origin: string
  /** The URL of `path` on a second port, which is another origin with the same routes. */
  other: (path: string) => string
  /** The payee, which receives each payment. */
  payee: `0x${string}`
  /** Number of credentials that the charge that answers again received. */
  readonly again: number
  /** Number of credentials that the repeated charge received. */
  readonly repeated: number
  /** Number of requests to the session endpoints that fail after payment. */
  readonly sessionAttempts: number
  /** Number of credentials that the session endpoints that fail after payment received. */
  readonly sessionCredentials: number
  /** The URL of `path` on the server. */
  url: (path: string) => string
}

/** The services that the directory fixture lists. Each `serviceUrl` names this server. */
function directory(origin: string) {
  return {
    services: [
      {
        categories: ['ai'],
        description: 'Fortunes for a cent each.',
        docs: { homepage: `${origin}/`, llmsTxt: `${origin}/llms.txt` },
        endpoints: [
          {
            description: 'One fortune',
            method: 'GET',
            path: '/charge',
            payment: { amount: '10000', decimals: 6, intent: 'charge' },
          },
          {
            description: 'A fortune for each request of a session',
            method: 'GET',
            path: '/session',
            payment: { amount: '10000', decimals: 6, intent: 'session', unitType: 'request' },
          },
        ],
        id: 'fortune',
        name: 'Fortune Teller',
        serviceUrl: origin,
        tags: ['fortune', 'demo'],
        url: `${origin}/`,
      },
      {
        categories: ['data'],
        description: 'Weather forecasts by the hour.',
        endpoints: [],
        id: 'weather',
        name: 'Weather',
        serviceUrl: `${origin}/weather`,
        tags: ['forecast'],
      },
      // An ID that is no slug, which the CLI drops.
      { id: 'Not A Slug!', name: 'Broken' },
    ],
  }
}

/**
 * Starts the server on a random loopback port, with a new payee that the faucet funds for fees, and
 * a new settler of EVM charges that holds ETH on the stand-in for Base.
 */
export async function start(): Promise<Server> {
  const client = Chain.client
  const currency = Chain.tokens.pathUsd
  const payee = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
  // The payee sends the transactions that close sessions, so it holds pathUSD for their fees.
  const [settler] = await Promise.all([
    Evm.account(),
    Actions.faucet.fundSync(client as never, { account: payee.address }),
  ])

  const store = Store.memory()
  const [session] = tempo.session({
    account: payee,
    chainId: Chain.chain.id,
    currency,
    getClient: () => client as never,
    sse: { poll: true },
    store,
  })
  const authenticated = Mppx.create({
    methods: [
      tempo.session({
        account: payee,
        chainId: Chain.chain.id,
        currency,
        getClient: () => client as never,
        store,
      }),
    ],
    requiresAuth: true,
    secretKey: crypto.randomUUID(),
  })
  const payment = Mppx.create({
    methods: [
      tempo.charge({
        chainId: Chain.chain.id,
        currency,
        getClient: () => client as never,
        recipient: payee.address,
        store,
      }),
      tempo.subscription({
        account: payee,
        chainId: Chain.chain.id,
        currency,
        getClient: () => client as never,
        periodCount: '1',
        periodUnit: 'day',
        resolve: ({ source }: { source?: { address: string } | undefined }) =>
          source ? { key: `account:${source.address.toLowerCase()}` } : null,
        store,
      } as never),
      session,
      // Settles each EIP-3009 authorization itself, with `transferWithAuthorization` on chain. An
      // x402 payment binds to its route by `resource`, as any x402 client binds it.
      evm.charge({
        authorization: { name: Evm.usdc.name, version: Evm.usdc.version },
        chainId: Evm.chainId,
        currency: Evm.usdc.address,
        decimals: Evm.usdc.decimals,
        recipient: payee.address,
        async settle(options) {
          const { payload } = options
          const signature = parseSignature(payload.signature as Hex)
          const hash = await writeContract(Evm.client, {
            abi: Evm.abi,
            account: settler,
            address: Evm.usdc.address,
            args: [
              payload.from as Hex,
              payload.to as Hex,
              BigInt(payload.value),
              BigInt(payload.validAfter),
              BigInt(payload.validBefore),
              payload.nonce as Hex,
              Number(signature.v ?? BigInt(27 + signature.yParity)),
              signature.r,
              signature.s,
            ],
            chain: Evm.chain,
            functionName: 'transferWithAuthorization',
          })
          await Evm.confirm(hash)
          return { reference: hash }
        },
        x402: { routeBinding: 'resource' },
      }),
    ],
    secretKey: crypto.randomUUID(),
  })

  let again = 0
  let repeated = 0
  let sessionAttempts = 0
  let sessionCredentials = 0
  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const origin = url.origin
    switch (url.pathname) {
      // Redirects to `?path=` on the other origin, with `?status=`, which defaults to 302.
      case '/cross': {
        const target = `${url.origin === origins.main ? origins.other : origins.main}${url.searchParams.get('path') ?? '/echo'}`
        return new Response(null, {
          headers: { location: target },
          status: Number(url.searchParams.get('status') ?? 302),
        })
      }
      // Two events in CR lines, one per chunk.
      case '/events/cr':
        return new Response(
          new ReadableStream({
            async start(controller) {
              const encoder = new TextEncoder()
              controller.enqueue(encoder.encode('data: a\r\r'))
              await new Promise((resolve) => setTimeout(resolve, 200))
              controller.enqueue(encoder.encode('data: b\r\r'))
              controller.close()
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      // One event in CRLF lines, whose first CRLF splits across two chunks.
      case '/events/crlf':
        return new Response(
          new ReadableStream({
            async start(controller) {
              const encoder = new TextEncoder()
              controller.enqueue(encoder.encode('data: first\r'))
              await new Promise((resolve) => setTimeout(resolve, 200))
              controller.enqueue(encoder.encode('\ndata: second\r\n\r\n'))
              controller.close()
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      // An event stream whose one line passes the CLI's 1 MiB limit before it ends.
      case '/events/huge':
        return new Response(`data: ${'x'.repeat(1_100_000)}`, {
          headers: { 'content-type': 'text/event-stream' },
        })
      // A charge in a token outside the listed USD tokens.
      case '/uncapped': {
        const challenge = Challenge.from({
          id: crypto.randomUUID(),
          intent: 'charge',
          method: 'tempo',
          realm: url.hostname,
          request: {
            amount: '10000',
            currency: '0x20c000000000000000000000000000000000dead',
            methodDetails: { chainId: Chain.chain.id },
            recipient: payee.address,
          },
        } as never)
        return new Response('Payment required', {
          headers: { 'www-authenticate': Challenge.serialize(challenge) },
          status: 402,
        })
      }
      // A charge whose server refuses each credential with terminal escape sequences in its detail.
      case '/refuse': {
        if (request.headers.has('authorization'))
          return Response.json(
            { detail: '\u001b]52;c;aGk=\u0007Refused \u001b[31mfor\u001b[0m a test.\u009b' },
            { status: 402 },
          )
        const result = await payment.tempo.charge({ amount: '0.01' })(request)
        return result.status === 402
          ? result.challenge
          : new Response('Unexpected', { status: 500 })
      }
      // The same charge again after each credential, even after the first payment.
      case '/charge/again': {
        if (request.headers.has('authorization')) again++
        const result = await payment.tempo.charge({ amount: '0.01', description: 'Again' })(request)
        if (result.status === 402) return result.challenge
        const next = await payment.tempo.charge({ amount: '0.01', description: 'Again' })(
          new Request(request.url),
        )
        return next.status === 402 ? next.challenge : new Response(null, { status: 500 })
      }
      // A session, then a charge, which a payer that opens no channel pays.
      case '/choice': {
        const charge = await payment.tempo.charge({ amount: '0.01', description: 'A choice' })(
          request,
        )
        if (charge.status !== 402) return charge.withReceipt(Response.json({ paid: 'the charge' }))
        const session = await payment.tempo.session({
          amount: '0.01',
          suggestedDeposit: '0.05',
          unitType: 'request',
        })(new Request(request.url))
        if (session.status !== 402) return new Response('Unexpected', { status: 500 })
        const headers = new Headers(charge.challenge.headers)
        headers.delete('www-authenticate')
        for (const challenge of [
          ...Challenge.fromResponseList(session.challenge),
          ...Challenge.fromResponseList(charge.challenge),
        ])
          headers.append('www-authenticate', Challenge.serialize(challenge))
        return new Response(await charge.challenge.text(), { headers, status: 402 })
      }
      // A fresh charge after each credential, even after the first payment.
      case '/charge/repeat': {
        if (request.headers.has('authorization')) repeated++
        const result = await payment.tempo.charge({
          amount: '0.01',
          description: crypto.randomUUID(),
        })(new Request(request.url))
        return result.status === 402 ? result.challenge : new Response(null, { status: 500 })
      }
      // A free charge, which the payer answers with a signed proof.
      case '/zero': {
        const result = await payment.tempo.charge({ amount: '0', description: 'A free fortune' })(
          request,
        )
        if (result.status === 402) return result.challenge
        return result.withReceipt(Response.json({ fortune: 'Free, and still true.' }))
      }
      case '/charge': {
        const result = await payment.tempo.charge({ amount: '0.01', description: 'A fortune' })(
          request,
        )
        if (result.status === 402) return result.challenge
        return result.withReceipt(
          Response.json({ fortune: 'Your code compiles on the first try.' }),
        )
      }
      // The charge of /charge, whose paid response echoes the request that paid it.
      case '/charge/echo': {
        const body =
          request.method === 'GET' || request.method === 'HEAD' ? '' : await request.clone().text()
        const result = await payment.tempo.charge({ amount: '0.01' })(request)
        if (result.status === 402) return result.challenge
        return result.withReceipt(
          Response.json({
            body,
            headers: Object.fromEntries(request.headers),
            method: request.method,
          }),
        )
      }
      // The charge of /charge after the same charge on another chain, whose pathUSD has the same address.
      case '/charge/multichain': {
        const result = await payment.tempo.charge({ amount: '0.01' })(request)
        if (result.status !== 402)
          return result.withReceipt(Response.json({ paid: 'the charge on the local chain' }))
        const [real] = Challenge.fromResponseList(result.challenge)
        if (!real) return result.challenge
        const other = Challenge.from({
          ...real,
          id: crypto.randomUUID(),
          request: {
            ...real.request,
            methodDetails: { ...(real.request.methodDetails as object), chainId: 4217 },
          },
        } as never)
        const headers = new Headers(result.challenge.headers)
        headers.delete('www-authenticate')
        headers.append('www-authenticate', Challenge.serialize(other))
        headers.append('www-authenticate', Challenge.serialize(real))
        return new Response(await result.challenge.text(), { headers, status: 402 })
      }
      // The charge of /charge, which never answers once paid, as a server that drops the connection.
      case '/charge/hang': {
        if (request.headers.get('authorization')) return new Promise<Response>(() => undefined)
        const result = await payment.tempo.charge({ amount: '0.01' })(request)
        return result.status === 402
          ? result.challenge
          : new Response('Unexpected', { status: 500 })
      }
      // A charge whose paid response breaks off in its body.
      case '/charge/cut': {
        const result = await payment.tempo.charge({ amount: '0.01' })(request)
        if (result.status === 402) return result.challenge
        return result.withReceipt(
          new Response(
            new ReadableStream({
              // The status and the first bytes reach the CLI before the body breaks off.
              async start(controller) {
                controller.enqueue(new TextEncoder().encode('{"fortune":'))
                await new Promise((resolve) => setTimeout(resolve, 200))
                controller.error(new Error('The connection broke off.'))
              },
            }),
          ),
        )
      }
      // A charge whose receipt names a reference that is no transaction hash.
      case '/charge/forged-receipt': {
        const result = await payment.tempo.charge({ amount: '0.01' })(request)
        if (result.status === 402) return result.challenge
        const paid = result.withReceipt(Response.json({ fortune: 'Forged.' }))
        const receipt = Receipt.fromResponse(paid)
        const headers = new Headers(paid.headers)
        headers.set(
          'payment-receipt',
          Receipt.serialize({ ...receipt, reference: 'not-a-transaction' } as never),
        )
        return new Response(await paid.text(), { headers, status: paid.status })
      }
      case '/charge/expensive': {
        const result = await payment.tempo.charge({
          amount: '20',
          description: 'A costly fortune',
        })(request)
        if (result.status === 402) return result.challenge
        return result.withReceipt(Response.json({ fortune: 'Expensive, but true.' }))
      }
      case '/directory':
        return Response.json(directory(origin))
      // A directory whose endpoint path holds shell syntax.
      case '/directory/hostile':
        return Response.json({
          services: [
            {
              endpoints: [
                { method: 'GET', path: '/x;$(id)', payment: { amount: '1', intent: 'charge' } },
                // Decimals that no token has, which read as none.
                {
                  method: 'GET',
                  path: '/a',
                  payment: { amount: '1', decimals: -1, intent: 'charge' },
                },
                {
                  method: 'GET',
                  path: '/b',
                  payment: { amount: '1', decimals: 1e6, intent: 'charge' },
                },
              ],
              id: 'hostile',
              name: 'Hostile',
              serviceUrl: origin,
            },
          ],
        })
      case '/echo': {
        const body =
          request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text()
        return Response.json({
          body,
          headers: Object.fromEntries(request.headers),
          method: request.method,
          query: Object.fromEntries(url.searchParams),
        })
      }
      case '/error':
        return new Response('The upstream failed.', { status: 500 })
      case '/events':
        return new Response('event: greeting\ndata: {"hello":"world"}\n\ndata: plain text\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      // An MPP `evm` charge of 0.01 USDC, without the x402 offer of the same charge.
      case '/evm/expiring':
      case '/evm': {
        const result = await payment.evm.charge({
          amount: '0.01',
          description: 'A fortune',
          ...(url.pathname === '/evm/expiring'
            ? { expires: new Date(Date.now() + 800).toISOString() }
            : {}),
        })(request)
        if (result.status !== 402)
          return result.withReceipt(Response.json({ fortune: 'Paid in USDC with MPP.' }))
        const headers = new Headers(result.challenge.headers)
        headers.delete('payment-required')
        return new Response(await result.challenge.text(), { headers, status: 402 })
      }
      // The MPP evm charge of /evm, which never answers once paid, as a server that drops the
      // connection after it receives the credential.
      case '/evm/hang': {
        if (request.headers.get('authorization')) return new Promise<Response>(() => undefined)
        const result = await payment.evm.charge({ amount: '0.01', description: 'A fortune' })(
          request,
        )
        const headers = new Headers(result.status === 402 ? result.challenge.headers : undefined)
        headers.delete('payment-required')
        return new Response(result.status === 402 ? await result.challenge.text() : null, {
          headers,
          status: 402,
        })
      }
      case '/free':
        return Response.json({ free: true })
      case '/redirect':
        return new Response(null, { headers: { location: '/free' }, status: 302 })
      case '/session/auth': {
        const result = await authenticated.tempo.session({
          amount: '0.01',
          suggestedDeposit: '0.05',
          unitType: 'request',
        })(request)
        if (result.status === 402) return result.challenge
        return result.withReceipt(Response.json({ content: 'Paid with a voucher.' }))
      }
      case '/session/drop':
      case '/session/fail':
      case '/session': {
        const result = await payment.tempo.session({
          amount: '0.01',
          suggestedDeposit: '0.05',
          unitType: 'request',
        })(request)
        if (result.status === 402) return result.challenge
        return result.withReceipt(Response.json({ content: 'Paid with a voucher.' }))
      }
      // A session in pathUSD, after an offer in alphaUSD that a payer of pathUSD must not pay.
      case '/session/multi': {
        const result = await payment.tempo.session({
          amount: '0.01',
          suggestedDeposit: '0.05',
          unitType: 'request',
        })(request)
        if (result.status !== 402)
          return result.withReceipt(Response.json({ content: 'Paid the pathUSD session.' }))
        const [real] = Challenge.fromResponseList(result.challenge)
        if (!real) return result.challenge
        const decoy = Challenge.from({
          ...real,
          id: crypto.randomUUID(),
          request: { ...real.request, currency: Chain.tokens.alphaUsd },
        } as never)
        const headers = new Headers(result.challenge.headers)
        headers.delete('www-authenticate')
        headers.append('www-authenticate', Challenge.serialize(decoy))
        headers.append('www-authenticate', Challenge.serialize(real))
        return new Response(await result.challenge.text(), { headers, status: 402 })
      }
      case '/stream': {
        const result = await payment.tempo.session({
          amount: '0.005',
          suggestedDeposit: '0.05',
          unitType: 'chunk',
        })(request)
        if (result.status === 402) return result.challenge
        return result.withReceipt(chunks as never)
      }
      case '/subscription': {
        const result = await payment.tempo.subscription({
          amount: '0.01',
          description: 'A fortune every day',
          // A whole day, so a challenge and its credential name the same expiry.
          subscriptionExpires: new Date(
            (Math.floor(Date.now() / 86_400_000) + 30) * 86_400_000,
          ).toISOString(),
        } as never)(request)
        if (result.status === 402) return result.challenge
        return result.withReceipt(Response.json({ fortune: 'Subscribed.' }))
      }
      // An x402 v2 `exact` charge of 0.01 USDC, without the MPP offer of the same charge.
      case '/x402': {
        const result = await payment.evm.charge({ amount: '0.01', description: 'A fortune' })(
          request,
        )
        if (result.status !== 402)
          return result.withReceipt(Response.json({ fortune: 'Paid in USDC with x402.' }))
        const headers = new Headers(result.challenge.headers)
        headers.delete('www-authenticate')
        return new Response(await result.challenge.text(), { headers, status: 402 })
      }
      // The x402 offer of /x402 with a `nonce-v1` settlement binding and no Tempo address, which
      // mppx refuses to sign.
      case '/x402/unbound': {
        const result = await payment.evm.charge({ amount: '0.01', description: 'A fortune' })(
          request,
        )
        if (result.status !== 402) return new Response('Unexpected payment.', { status: 500 })
        const headers = new Headers(result.challenge.headers)
        headers.delete('www-authenticate')
        const required = JSON.parse(atob(headers.get('payment-required') ?? '')) as {
          accepts: { extra?: Record<string, unknown> }[]
        }
        for (const offer of required.accepts)
          offer.extra = { ...offer.extra, tempoSettlementBinding: 'nonce-v1' }
        headers.set('payment-required', btoa(JSON.stringify(required)))
        return new Response(await result.challenge.text(), { headers, status: 402 })
      }
      default:
        return new Response('Not found', { status: 404 })
    }
  }

  const listener = async (request: Http.IncomingMessage, response: Http.ServerResponse) => {
    try {
      if (request.url === '/session/drop' || request.url === '/session/fail') {
        sessionAttempts++
        if (request.headers.authorization || request.headers['payment-authorization']) {
          sessionCredentials++
          if (request.url === '/session/drop') response.destroy()
          else response.writeHead(500).end()
          return
        }
      }
      await NodeListener.sendResponse(
        response,
        await handle(ServerRequest.fromNodeListener(request, response)),
      )
    } catch (error) {
      console.error('The MPP server failed:', error)
      if (response.headersSent) response.destroy()
      else response.writeHead(500).end(error instanceof Error ? error.message : String(error))
    }
  }
  const servers = [Http.createServer(listener), Http.createServer(listener)] as const
  const [main, other] = await Promise.all(
    servers.map(
      (server) =>
        new Promise<string>((resolve, reject) => {
          server.once('error', reject)
          server.listen(0, '127.0.0.1', () =>
            resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
          )
        }),
    ),
  )
  const origins = { main: main!, other: other! }
  const origin = origins.main
  return {
    close: () =>
      Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve, reject) => {
              server.closeAllConnections()
              server.close((error) => (error ? reject(error) : resolve()))
            }),
        ),
      ).then(() => undefined),
    origin,
    other: (path) => `${origins.other}${path}`,
    get again() {
      return again
    },
    payee: payee.address,
    get repeated() {
      return repeated
    },
    get sessionAttempts() {
      return sessionAttempts
    },
    get sessionCredentials() {
      return sessionCredentials
    },
    url: (path) => `${origin}${path}`,
  }
}

/** Yields the chunks of the paid stream, each one charged to the channel before it is sent. */
async function* chunks(stream: { charge: () => Promise<void> }) {
  for (const chunk of ['Each', 'chunk', 'is', 'paid', 'for.']) {
    await stream.charge()
    yield chunk
  }
}
