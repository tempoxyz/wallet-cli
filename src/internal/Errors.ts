/**
 * The CLI's error codes, with the exit code and retry flag of each, and the constructors that every
 * command throws. Each error names the fault, then the fix, and carries a CTA when a command fixes
 * it. The codes match the earlier CLI's, so scripts keep working.
 * @module
 */
import { Errors as incur_Errors } from 'incur'

/** Each error code, with its exit code, retry flag, and meaning. */
export const codes = {
  E_HTTP: {
    description: 'The server returned an HTTP error status.',
    exitCode: 3,
    retryable: false,
  },
  E_INSUFFICIENT_FUNDS: { description: 'The balance is too low.', exitCode: 4, retryable: false },
  E_KEY_EXPIRED: { description: 'The access key has expired.', exitCode: 4, retryable: false },
  E_LIMIT_EXCEEDED: {
    description: 'The amount exceeds an access key limit, --max-spend, or a reviewed swap bound.',
    exitCode: 4,
    retryable: false,
  },
  E_LOGIN_DENIED: { description: 'The device code was denied.', exitCode: 4, retryable: false },
  E_LOGIN_EXPIRED: {
    description: 'The device code expired before approval.',
    exitCode: 4,
    retryable: false,
  },
  E_NETWORK: {
    description: 'A network request failed or was refused.',
    exitCode: 3,
    retryable: true,
  },
  E_NOT_AUTHENTICATED: { description: 'No user is logged in.', exitCode: 4, retryable: false },
  E_NOT_FOUND: {
    description: 'A required session, access key, or record was not found.',
    exitCode: 2,
    retryable: false,
  },
  E_PAYMENT: {
    description: 'The payment challenge or settlement was rejected.',
    exitCode: 4,
    retryable: false,
  },
  E_PAYMENT_OUTCOME_UNKNOWN: {
    description: 'A payment or transaction may have completed. Check before you retry.',
    exitCode: 4,
    retryable: false,
  },
  E_POLL_TIMEOUT: {
    description: 'The command stopped waiting before the result arrived.',
    exitCode: 3,
    retryable: true,
  },
  E_RUNTIME: { description: 'An unexpected internal failure.', exitCode: 1, retryable: false },
  E_USAGE: {
    description: 'Invalid arguments, input, or local configuration.',
    exitCode: 2,
    retryable: false,
  },
} as const

/** An error code. */
export type Code = keyof typeof codes

/** A command that fixes an error, as incur renders it. */
export type Cta = incur_Errors.IncurError.CtaBlock['commands'][number]

/** The CLI's error: a code, a message that names the fix, and the commands that fix it. */
export class CliError extends incur_Errors.IncurError {
  override name = 'CliError'

  constructor(options: CliError.Options) {
    const code = codes[options.code]
    super({
      code: options.code,
      ...(options.cta?.length ? { cta: { commands: [...options.cta] } } : {}),
      exitCode: code.exitCode,
      ...(options.hint ? { hint: options.hint } : {}),
      message: options.message,
      retryable: options.retryable ?? code.retryable,
    })
  }
}

export declare namespace CliError {
  type Options = {
    /** The error code. */
    code: Code
    /** The commands that fix the fault. */
    cta?: readonly Cta[] | undefined
    /** A hint beside the message. */
    hint?: string | undefined
    /** The fault, then the fix. */
    message: string
    /** Overrides the code's retry flag. */
    retryable?: boolean | undefined
  }
}

/** Returns an error of `code`. */
export function from(
  code: Code,
  message: string,
  options: Omit<CliError.Options, 'code' | 'message'> = {},
) {
  // A message can quote a server, so it carries no terminal control sequence. It can also quote an
  // RPC error, which names the RPC URL, so each URL loses its credentials. The error keeps no
  // cause, since incur would print the cause's message as it is.
  return new CliError({
    ...options,
    code,
    message: sanitize(message).replace(/https?:\/\/[^\s"'`<>()]*[^\s"'`<>().,:;!?]/g, (url) => {
      // Keep the URL as written unless it holds a credential, since parsing adds a trailing slash.
      const redacted = redact(url)
      return redacted === URL.parse(url)?.toString() ? url : redacted
    }),
  })
}

/**
 * Returns `text` without terminal escape sequences (CSI, OSC, DCS, and others) and without C0 and
 * C1 control characters other than the tab and the line feed. Remote text passes through it before
 * a terminal shows it.
 */
export function sanitize(text: string) {
  return text
    .replace(
      // oxlint-disable-next-line no-control-regex
      /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[PX^_][^\u001b]*(?:\u001b\\)?|\u001b./g,
      '',
    )
    .replace(/[^\P{Cc}\t\n]/gu, '')
}

/** Returns an `E_USAGE` error for invalid input or configuration. */
export function usage(message: string, options: Omit<CliError.Options, 'code' | 'message'> = {}) {
  return from('E_USAGE', message, options)
}

/** Returns the `E_NOT_AUTHENTICATED` error, which points to `login`. */
export function notAuthenticated(message = 'No user is logged in.') {
  return from('E_NOT_AUTHENTICATED', `${message} Run \`tempo wallet login\` to log in.`, {
    cta: [{ command: 'login', description: 'Log in with Tempo ID' }],
  })
}

/** Returns the refusal of an expired access key with the command to replace it. */
export function keyExpired() {
  return from(
    'E_KEY_EXPIRED',
    'The access key expired or was revoked. Run `tempo wallet keys refresh`.',
    {
      cta: [{ command: 'keys refresh', description: 'Approve a new access key' }],
    },
  )
}

/**
 * Returns the CLI error for an error of the SDK, the node, or the network, so each refusal names
 * its fix. Returns a {@link CliError} as it is.
 */
export async function normalize(error: unknown): Promise<CliError> {
  if (error instanceof CliError) return error

  const { Accounts } = await import('accounts/lite')
  if (error instanceof Accounts.SignedOutError) return notAuthenticated('The session ended.')
  if (error instanceof Accounts.AccessKeyRequiredError) return keyExpired()
  if (error instanceof Accounts.RequestError) {
    if (error.code === 'access_denied')
      return from(
        'E_LOGIN_DENIED',
        'The device code was denied. Run the command again for a new code.',
      )
    if (error.code === 'expired_token')
      return from(
        'E_LOGIN_EXPIRED',
        'The device code expired before approval. Run the command again.',
      )
    if (
      error.status === 0 ||
      error.reason === 'upstream_unavailable' ||
      error.reason === 'rate_limited'
    )
      return from('E_NETWORK', error.message, { retryable: true })
    return from('E_USAGE', error.message)
  }

  // A node's error quotes the RPC URL, which can hold a provider's credential.
  const message = (error instanceof Error ? error.message : String(error)).replace(
    /https?:\/\/[^\s"'<>()]+/g,
    redact,
  )
  if (
    error instanceof TypeError &&
    /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(
      `${message} ${String((error as { cause?: unknown }).cause)}`,
    )
  )
    return from('E_NETWORK', `${message}. Check the network connection and the RPC URL.`)
  return from('E_RUNTIME', message)
}

/** Returns `url` with any credential in its user, password, or query replaced by `***`. */
export function redact(url: string) {
  try {
    const parsed = new URL(url)
    if (parsed.username) parsed.username = '***'
    if (parsed.password) parsed.password = '***'
    for (const key of [...parsed.searchParams.keys()]) parsed.searchParams.set(key, '***')
    // A path segment of 20 or more URL-safe characters is an API key in most providers' URLs.
    parsed.pathname = parsed.pathname.replace(/\/[A-Za-z0-9_-]{20,}/g, '/***')
    return parsed.toString()
  } catch {
    return '***'
  }
}
