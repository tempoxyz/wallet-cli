/**
 * The output schemas that more than one command returns, such as a login's result, which both
 * `login` and `login status` return.
 * @module
 */
import { z } from 'incur'

/** A spending limit of an access key. */
export const limit = z.object({
  limit: z.string().describe('The amount, in token units'),
  period: z.string().optional().describe('The period after which the limit resets, such as 1d'),
  symbol: z.string().optional().describe("The token's symbol"),
  token: z.string().describe("The token's address"),
})

/** An access key that replaced another of the same name, as `keys refresh` and `keys update` return. */
export const replaced = z.object({
  address: z.string().describe("The new access key's address"),
  expiresAt: z.string().nullable().describe('When the new access key expires'),
  limits: z.array(limit),
  name: z.string(),
  network: z.string(),
  previous: z
    .string()
    .describe("The replaced access key's address. It never signs again from this machine"),
})

/** A login that ended with a session. */
const signedIn = z.object({
  accessKey: z.object({
    address: z.string().describe("The access key's address"),
    expiresAt: z.string().nullable().describe('When the access key expires'),
    limits: z.array(limit).describe('The spending limits that the user approved'),
    name: z.string().describe("The access key's name"),
  }),
  account: z.string().describe('The Tempo Account'),
  chainId: z.number(),
  email: z.string().nullable().describe("The user's email address"),
  network: z.string(),
  status: z
    .enum(['approved', 'existing'])
    .describe('approved for a new login, existing for a session that was already there'),
})

/** A login that waits for its approval in a detached process. */
const pending = z.object({
  expiresAt: z.string().describe('When the device code expires'),
  network: z.string(),
  status: z.literal('pending'),
  userCode: z.string().describe('The code that the user confirms on the device page'),
  verificationUri: z.string().describe('The device page'),
  verificationUriComplete: z.string().describe('The device page with the code filled in'),
})

/** The result of `login` and `login status`. */
export const login = z.union([signedIn, pending])

/** The Tempo Account, which `account` and `account upgrade` return. */
export const account = z.object({
  address: z.string(),
  configurable: z.boolean().describe('Whether the owners and their weights live on chain'),
  network: z.string(),
  owners: z.array(
    z.object({
      address: z.string().describe("The owner key's address"),
      type: z
        .string()
        .describe(
          'Who holds the owner key: privy (a cloud wallet), secp256k1, or webAuthn (a passkey)',
        ),
    }),
  ),
  realm: z.string().describe("The account's realm, such as default"),
  signer: z.string().describe("Who signs the account's key authorizations"),
  threshold: z.number().nullable().describe("The weight that the owners' signatures must reach"),
})

/** A setting's effective value and where it comes from. */
const setting = z.object({
  source: z
    .enum(['config', 'default', 'env', 'flag'])
    .describe(
      'flag for --network, env for an environment variable, config for the config file, default for the built-in value',
    ),
  value: z.string().describe('The value that commands use. An RPC URL shows no credential'),
})

/** The result of `config get`, `config set`, and `config unset`: each setting asked for. */
export const config = z.object({
  funding: setting
    .optional()
    .describe('How `tempo request` pays an EVM offer without the USDC: auto, tempo, or off'),
  'max-spend': setting.optional().describe('The default spending cap of a payment, in token units'),
  network: setting.optional().describe('The default network'),
  'rpc-url': z
    .object({ local: setting, mainnet: setting, testnet: setting })
    .optional()
    .describe("Each network's RPC URL"),
})

/** A transaction that the CLI sent. */
export const transaction = z.object({
  blockNumber: z.string().nullable(),
  hash: z.string(),
  network: z.string(),
  status: z.enum(['success', 'reverted', 'pending']),
  url: z.string().nullable().describe("The transaction's page on the explorer"),
})
