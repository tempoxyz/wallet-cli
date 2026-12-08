/**
 * A local MPP server for the end-to-end suite, built with mppx against the stack's node. It serves
 * real Tempo charge, session, and subscription endpoints that pay pathUSD to a payee of its own, a
 * paid server-sent event stream, offers that the CLI refuses (x402 and MPP `evm`), free endpoints
 * for the curl-style flags, and a service directory fixture for `tempo wallet services`.
 * @module
 */
import * as Http from 'node:http'
import type { AddressInfo } from 'node:net'

import { Challenge, Receipt } from 'mppx'
import { Mppx, NodeListener, Request as ServerRequest, Store, tempo } from 'mppx/server'
import { Secp256k1 } from 'ox'
import { Account, Actions } from 'viem/tempo'

import * as Chain from './Chain.ts'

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

/** Starts the server on a random loopback port, with a new payee that the faucet funds for fees. */
export async function start(): Promise<Server> {
  const client = Chain.client
  const currency = Chain.tokens.pathUsd
  const payee = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
  // The payee sends the transactions that close sessions, so it holds pathUSD for their fees.
  await Actions.faucet.fundSync(client as never, { account: payee.address })

  const store = Store.memory()
  const [session] = tempo.session({
    account: payee,
    chainId: Chain.chain.id,
    currency,
    getClient: () => client as never,
    sse: { poll: true },
    store,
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
    ],
    secretKey: crypto.randomUUID(),
  })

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
      case '/evm': {
        const challenge = Challenge.from({
          id: crypto.randomUUID(),
          intent: 'charge',
          method: 'evm',
          realm: url.hostname,
          request: {
            amount: '10000',
            chainId: 84532,
            currency: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
            decimals: 6,
          },
        } as never)
        return new Response('Payment required', {
          headers: { 'www-authenticate': Challenge.serialize(challenge) },
          status: 402,
        })
      }
      case '/free':
        return Response.json({ free: true })
      case '/redirect':
        return new Response(null, { headers: { location: '/free' }, status: 302 })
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
      case '/x402':
        return new Response(JSON.stringify({ x402Version: 2 }), {
          headers: {
            'content-type': 'application/json',
            'payment-required': Buffer.from(
              JSON.stringify({
                accepts: [{ amount: '10000', network: 'eip155:84532', scheme: 'exact' }],
                x402Version: 2,
              }),
            ).toString('base64'),
          },
          status: 402,
        })
      default:
        return new Response('Not found', { status: 404 })
    }
  }

  const listener = async (request: Http.IncomingMessage, response: Http.ServerResponse) => {
    try {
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
    payee: payee.address,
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
