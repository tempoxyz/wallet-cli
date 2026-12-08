/**
 * The user's Tempo Account as Tempo ID reports it: its owner keys, who holds each, and whether it
 * is a configurable account. Upgrades an account to a configurable one in place, so it keeps its
 * address.
 * @module
 */
import * as Errors from './Errors.ts'
import type * as TempoId from './TempoId.ts'

/** The Tempo Account, as the CLI shows it. */
export type Account = {
  /** The account's address. */
  address: string
  /** Whether the account is configurable: its owners and their weights live on chain. */
  configurable: boolean
  /** The owner keys, each with who holds it. */
  owners: { address: string; type: string }[]
  /** Who signs the account's key authorizations: `privy` (a cloud wallet), `secp256k1`, or `webAuthn` (a passkey). */
  signer: string
  /** The weight that the owners' signatures must reach. Absent for an account that is not configurable. */
  threshold: number | null
  /** The account's realm. */
  realm: string
}

/** The account that the SDK returns. */
type TempoAccount = NonNullable<Awaited<ReturnType<TempoId.Instance['account']['get']>>>

/**
 * Reads the account of the session from Tempo ID.
 *
 * @throws {Errors.CliError} With `E_NOT_AUTHENTICATED` without a session, and the mapped error of
 *   each refusal of Tempo ID.
 */
export async function get(accounts: TempoId.Instance): Promise<Account> {
  const account = await accounts.account.get().catch(async (error: unknown) => {
    throw await normalize(error)
  })
  if (!account) throw Errors.notAuthenticated('Tempo ID returned no Tempo Account for the session.')
  return from(account)
}

/**
 * Upgrades the account of the session to a configurable account, which keeps its address.
 *
 * @throws {Errors.CliError} With `E_USAGE` when Tempo ID refuses the upgrade, such as for an
 *   account that is configurable already or a chain without configurable accounts.
 */
export async function upgrade(accounts: TempoId.Instance): Promise<Account> {
  const account = await accounts.account.upgrade().catch(async (error: unknown) => {
    throw await normalize(error)
  })
  return from(account)
}

/** Returns the CLI's account of the SDK's. */
function from(account: TempoAccount): Account {
  const config = account.config as { threshold?: bigint | number } | undefined
  return {
    address: account.address,
    configurable: config !== undefined,
    owners: account.keys.map((key) => ({ address: key.address, type: key.type })),
    realm: account.realm.id,
    signer: account.owner,
    threshold: config?.threshold === undefined ? null : Number(config.threshold),
  }
}

/** Maps a refusal of an account read or upgrade to its CLI error, with its fix. */
async function normalize(error: unknown) {
  const { Accounts } = await import('accounts/lite')
  if (!(error instanceof Accounts.RequestError)) return Errors.normalize(error)
  const reasons: Partial<Record<string, string>> = {
    configurable_accounts_disabled:
      'The accounts of this chain are not configurable, so the account cannot upgrade.',
    foreign_account: 'The Tempo Account is not yours in the realms of tempo-cli.',
    origin_required:
      'Tempo ID upgrades an account only from a page of an app, not from the CLI. Upgrade it on Tempo ID in a browser.',
    owner_exists:
      'The Tempo Account is configurable already. Run `tempo wallet account` to see its owners.',
    session_required:
      'Tempo ID upgrades an account only in a browser that holds your Tempo ID session. Upgrade it on Tempo ID in a browser.',
    webauthn_required:
      'The upgrade needs the passkey of the account, which signs only on a Tempo ID page in a browser.',
  }
  const message = error.reason ? reasons[error.reason] : undefined
  if (message) return Errors.usage(message, { cause: error })
  return Errors.normalize(error)
}
