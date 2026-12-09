import * as Crypto from 'node:crypto'
import type * as TestContainers from 'prool/testcontainers'

// The stack's ports, in a range that no common dev server takes: anvil and Tempo's own dev setups
// serve 8545, `wrangler dev` 8787, and tempo.com-exp's stack 9545, 9546, and 8790.
export const ports = {
  evm: 18550,
  layerZeroScan: 18551,
  node: 18545,
  relay: 18552,
  tempoApi: 18546,
  tempoId: 18547,
  tidx: 18549,
} as const

// The Tempo API identifier that a sign-in names as `resource`, which the local Tempo API also takes
// as its own (`TEMPO_ID_RESOURCE`). Nothing requests this URL.
export const tempoApi = {
  resource: 'https://api.tempo.xyz',
} as const

// The CLI's device app, as Tempo ID's `seeds/apps.json` registers it. The `id-dev` image applies no
// seeds, so the stack registers it. It creates no first account, so a user approves its access key
// only with an account from another sign-in, such as {@link wallet}'s.
export const cli = {
  clientId: 'tempo-cli',
  device: true,
  firstAccount: 'none',
  name: 'Tempo CLI',
  redirectUris: [],
} as const

// A web app whose sign-in creates a passkey account, as wallet.tempo does. `Device.ts` signs a new
// user up through it before the user approves a code of {@link cli}.
export const wallet = {
  clientId: 'tempo-wallet-stack',
  firstAccount: 'passkey',
  name: 'Tempo Wallet',
  redirectUris: [`http://localhost:${ports.tempoId}/`],
} as const

// The local Tempo API's console app, whose CLI sign-in trades a Tempo ID token for an API key. Its key
// pair is new on each start of the stack: Tempo ID holds the public half, and the Tempo API signs
// with the private half.
export const consoleApp = (() => {
  const { privateKey, publicKey } = Crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  })
  const jwk = { alg: 'ES256', kid: 'console' }
  return {
    clientId: 'tempo-console-stack',
    privateKey: { ...privateKey.export({ format: 'jwk' }), ...jwk },
    publicKey: { ...publicKey.export({ format: 'jwk' }), ...jwk },
  }
})()

// The apps that the stack's Tempo ID registers, as its container's `ID_DEV_APPS`. `device` and
// `firstAccount: 'none'` are fields of the image that prool's type does not list yet.
export const registrations = [
  cli,
  wallet,
  {
    backendSignIn: true,
    clientId: consoleApp.clientId,
    jwks: { keys: [consoleApp.publicKey] },
    name: 'Tempo Console',
    redirectUris: [`${tempoApi.resource}/v1/auth/tempo-id/callback`],
  },
] as unknown as readonly TestContainers.TempoId.App[]

// The stack's Tempo ID resources, as its container's `ID_DEV_RESOURCES`. `clients` and
// `tempoApiScopes` are fields of the image that prool's type does not list yet.
export const resources = [
  {
    // The device apps that may request every scope.
    clients: [cli.clientId],
    identifier: tempoApi.resource,
    name: 'Tempo API',
    tempoApiScopes: [
      {
        description:
          'Read public chain data: tokens, transactions, transfers, blocks, and receipts.',
        group: 'Chain data',
        name: 'Read chain data',
        scope: 'data:read',
      },
      {
        description: 'Fill and submit transactions through the relay.',
        group: 'Relay',
        name: 'Send transactions through the relay',
        scope: 'rpc-relay:read',
      },
      {
        description: 'Sponsor transaction fees through the relay as the managed fee payer.',
        group: 'Relay',
        name: 'Sponsor transaction fees',
        scope: 'rpc-relay:sponsor',
      },
    ],
  },
] as unknown as readonly TestContainers.TempoId.Resource[]
