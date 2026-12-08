import * as TestContainers from 'prool/testcontainers'
import { PullPolicy } from 'testcontainers'
import * as Apps from './Apps.ts'
import * as Chain from './Chain.ts'
import * as Images from './Images.ts'

// A running `id-dev` instance, which the stack then starts no container for. It must already hold the
// apps and resources of `Apps.ts`.
export const external = process.env.TEMPO_ID_URL || undefined

export const port = Apps.ports.tempoId

// Tempo ID bakes its origin into every token's issuer and the passkeys' relying party, so clients
// and the browser reach it at this exact origin.
export const url = new URL(external ?? `http://localhost:${port}`).origin

// The chain name that Tempo ID's pages and `CONFIGURABLE_ACCOUNTS` use for the stack's node.
export const chainName = 'local'

/** Returns the latest sign-in code that the inbox holds for `email`, or `undefined` until it arrives. */
export function code(email: string) {
  return TestContainers.TempoId.code({ email, url })
}

/**
 * Waits for a sign-in code to `email` that differs from `previous`. Tempo ID sends the code after it
 * responds, so the first reads can come before the message.
 *
 * @throws {Error} If no new code arrives within 15 seconds.
 */
export async function nextCode(email: string, previous?: string) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const value = await code(email)
    if (value && value !== previous) return value
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`The inbox of ${url} holds no new sign-in code to ${email}.`)
}

export function healthy() {
  return TestContainers.TempoId.healthy(url)
}

// Tempo ID with the apps and resources of `Apps.ts`, or the instance at `TEMPO_ID_URL`. Its accounts
// on the stack's node are configurable (TIP-1107). With a Tempo API, Tempo ID values balances there,
// and its relay sponsors the upgrades of root accounts, which hold no funds yet. Without one, an
// upgrade fails with `upstream_unavailable`.
export function instance(options: instance.Options = {}) {
  return TestContainers.Instance.tempoId({
    apps: Apps.registrations,
    environment: {
      CONFIGURABLE_ACCOUNTS: chainName,
      ...(options.tempoApi
        ? {
            TEMPO_API_URLS: `${chainName}:${Chain.chain.id}=${tempoApiUrl(options.tempoApi)}`,
          }
        : {}),
    },
    image: Images.id,
    port,
    pullPolicy: PullPolicy.defaultPolicy(),
    resources: Apps.resources,
    rpcUrls: { [chainName]: { chainId: Chain.chain.id, url: Chain.rpcUrl } },
    // The migrations take minutes on a loaded machine.
    startupTimeout: 10 * 60_000,
    url: external,
  })
}

export declare namespace instance {
  type Options = {
    /** The stack's Tempo API, whose balances the pages show, and whose relay sponsors upgrades. */
    tempoApi?: { apiKey: string; url: string } | undefined
  }
}

// The Tempo API's URL as the container reaches it, with its key as the user information, which
// Tempo ID sends to the relay.
function tempoApiUrl(options: { apiKey: string; url: string }) {
  const value = new URL(TestContainers.Network.reachable(options.url))
  return `${value.protocol}//${options.apiKey}@${value.host}`
}
