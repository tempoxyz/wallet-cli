// Decides a device code on the stack's Tempo ID by driving its real device page in Chromium, as a
// user does: the sign-in with an emailed code or a passkey, the account step, the upgrade step of a
// configurable account, the resource scopes, and Approve or Deny. A CDP virtual authenticator stands
// in for Touch ID, so passkey sign-ups, sign-ins, and approvals run without a prompt. Each run records
// a video, and a screenshot of each step, into the caller's directory.
//
//   node test/stack/Device.ts approve <verification_uri_complete | user code> [--email <email>] [--dir <dir>]
//   node test/stack/Device.ts deny <verification_uri_complete | user code> [--email <email>] [--dir <dir>]
import * as Crypto from 'node:crypto'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import * as Util from 'node:util'
import { type BrowserContext, type CDPSession, chromium, type Locator, type Page } from 'playwright'
import * as Apps from './Apps.ts'
import * as TempoId from './TempoId.ts'

/** A user of the stack's Tempo ID. */
export type User = {
  /**
   * The file that keeps the user's passkeys between runs. Tempo ID's database lives as long as the
   * stack, so a new stack signs the user up again. Defaults to a file per user and Tempo ID origin
   * in the system's temporary directory.
   */
  credentials?: string | undefined
  /** The user's email address. The stack's inbox returns its sign-in codes. */
  email: string
  /**
   * The owner of the user's first Tempo Account. `passkey`, the default, creates a passkey on the
   * virtual authenticator at the user's first sign-in to `Apps.wallet`, as wallet.tempo's users
   * hold. On the stack's chain, that account is a root account, which the device page offers to
   * upgrade to a configurable account. `server` creates an
   * account that Tempo ID's own secp256k1 owner signs for, on the stack's chain, before the device
   * page opens. `none` creates no account before the device page, whose Approve of a claim
   * creates the passkey that owns the claimed account.
   */
  owner?: 'none' | 'passkey' | 'server' | undefined
}

/** A deterministic user for manual runs, and the default of the CLI form. */
export const defaultUser = {
  email: 'wallet-cli@example.org',
} as const satisfies User

/**
 * Opens the device page of `userCode` or `verificationUri`, signs `user` in, takes each step that
 * the page shows, and approves or denies the request. Resolves once the page shows the outcome.
 *
 * @throws {Error} If the page shows a refusal, such as an expired code, or no outcome within the
 * timeout. The error names the screenshot of the last state.
 */
export async function approve(options: approve.Options): Promise<approve.ReturnType> {
  const {
    decision = 'approve',
    dir,
    headless = true,
    scopes,
    timeout = 240_000,
    upgrade = true,
    user,
  } = options
  // A payment link shows Pay where the device page shows Approve and Deny.
  const action = (() => {
    if (options.link) return /^Pay\b/
    return decision === 'approve' ? 'Approve' : 'Deny'
  })()
  const url = (() => {
    if (options.link) return options.link
    if (options.verificationUri) return options.verificationUri
    if (options.userCode)
      return `${TempoId.url}/device?code=${encodeURIComponent(options.userCode)}`
    throw new Error('Pass `userCode` or `verificationUri`.')
  })()
  const origin = new URL(url).origin
  const credentials =
    user.credentials ??
    Path.join(
      Os.tmpdir(),
      'tempo-wallet-stack',
      new URL(origin).host.replace(':', '-'),
      `${user.email}.json`,
    )
  const signIn = options.signIn ?? (Fs.existsSync(credentials) ? 'passkey' : 'email')

  Fs.mkdirSync(dir, { recursive: true })
  const browser = await chromium.launch({ headless })
  const context = await browser.newContext({
    recordVideo: { dir, size: { height: 900, width: 1280 } },
    viewport: { height: 900, width: 1280 },
  })
  const page = await context.newPage()
  // A loaded machine, such as one that runs several suites, serves the device page slowly.
  page.setDefaultTimeout(90_000)
  const authenticator = await attach(page, credentials)
  const steps: string[] = []
  let previousCode: string | undefined

  async function shot(name: string) {
    const file = Path.join(dir, `${String(steps.length + 1).padStart(2, '0')}-${name}.png`)
    await page.screenshot({ fullPage: true, path: file })
    steps.push(file)
    return file
  }

  const deadline = Date.now() + timeout

  // Takes each step that `page` shows at `target` until `done` reads an outcome.
  async function drive<outcome>(target: string, done: () => Promise<outcome | undefined>) {
    await page.goto(target)
    let decided = false
    let last = ''
    let acted = 0
    for (;;) {
      if (Date.now() > deadline) {
        const file = await shot('timeout')
        throw new Error(`Tempo ID showed no outcome within ${timeout} ms. See ${file}.`)
      }
      await hydrated(page)
      const outcome = await done()
      if (outcome !== undefined) return outcome
      const state = await read(page, { action })

      if (state === 'refused') {
        const text = await page.getByRole('alert').first().innerText()
        // A refusal can show for a moment while the page reloads the request after a step.
        if (last === 'refused') {
          const file = await shot('refused')
          throw new Error(`Tempo ID refused the request: ${text} See ${file}.`)
        }
        last = state
        await page.waitForTimeout(1_000)
        continue
      }

      if (state === 'busy' || (state === 'decision' && decided)) {
        last = state
        await page.waitForTimeout(250)
        continue
      }
      // The page keeps a step's screen while its request runs, so the same screen waits for its
      // outcome. A refusal on it, such as a failed upgrade, ends the run.
      if (state === last && Date.now() - acted < 10_000) {
        const alert = page.getByRole('alert')
        if (Date.now() - acted > 3_000 && (await visible(alert))) {
          const file = await shot(`${state}-refused`)
          throw new Error(
            `Tempo ID refused the ${state} step: ${await alert.first().innerText()} See ${file}.`,
          )
        }
        await page.waitForTimeout(250)
        continue
      }
      last = state
      acted = Date.now()

      if (state === 'email') {
        if (signIn === 'passkey') {
          await shot('sign-in-passkey')
          await page.getByRole('button', { name: 'Continue with passkey' }).click()
        } else {
          await page.getByLabel('Email').fill(user.email)
          await shot('sign-in-email')
          // The inbox can hold a code of an earlier sign-in, so the next read waits for a new one.
          previousCode = await TempoId.code(user.email)
          await page.getByRole('button', { name: 'Continue with email' }).click()
        }
      } else if (state === 'code') {
        previousCode = await TempoId.nextCode(user.email, previousCode)
        await code(page).fill(previousCode)
        await shot('email-code')
      } else if (state === 'wallet') {
        await shot('create-wallet')
        await page.getByRole('button', { name: 'Create wallet' }).click()
      } else if (state === 'upgrade') {
        await shot('upgrade')
        await page.getByRole('button', { name: upgrade ? 'Continue' : 'Not now' }).click()
      } else if (state === 'account') {
        await shot('choose-account')
        const choices = page.getByRole('list', { name: 'Accounts' }).getByRole('button')
        const choice = options.account
          ? choices.filter({ hasText: options.account.slice(-4) })
          : choices
        await choice.first().click()
      } else if (state === 'decision') {
        if (decision === 'approve' && scopes) await keep(page, scopes)
        await shot(options.link ? 'pay' : decision)
        const button = page.getByRole('button', { exact: true, name: action })
        if (!(await button.isEnabled()))
          throw new Error(
            `The page keeps ${String(action)} disabled, such as for scopes ${JSON.stringify(scopes)} that leave no requested scope checked. See ${steps.at(-1)}.`,
          )
        await button.click()
        decided = true
      }
      // Each action changes the page, so the next read waits for the new state.
      await page.waitForTimeout(500)
    }
  }

  try {
    const owner = user.owner ?? 'passkey'
    if (owner === 'server') await serverAccount(context, { origin, user })
    // `tempo-cli` creates no first account, so a passkey user signs in to wallet.tempo's stand-in
    // first, whose sign-in creates a passkey account for a user who holds none. A returning user only
    // signs in. The app's redirect back to Tempo ID's own page ends the step.
    else if (owner === 'passkey')
      await drive(signUpUrl(origin), async () => {
        const current = new URL(page.url())
        if (
          current.origin === origin &&
          current.pathname === '/' &&
          current.searchParams.has('code')
        )
          return true
        return undefined
      })

    const status = await drive(url, async () => {
      if (options.link && (await visible(page.getByRole('heading', { name: 'Payment sent' }))))
        return 'paid' as const
      if (await visible(page.getByRole('heading', { name: 'Authorization successful' })))
        return 'approved' as const
      if (await visible(page.getByText('Denied. The device was not signed in.')))
        return 'denied' as const
      return undefined
    })
    await shot(status)
    await authenticator.save()
    const video = page.video()
    await context.close()
    const file = Path.join(dir, 'video.webm')
    await video?.saveAs(file)
    await video?.delete()
    return { status, steps, video: file }
  } catch (error) {
    await context.close().catch(() => undefined)
    throw error
  } finally {
    await browser.close()
  }
}

/** The authorization request of `Apps.wallet`, which redirects to Tempo ID's own page. */
function signUpUrl(origin: string) {
  const verifier = Crypto.randomBytes(32).toString('base64url')
  const query = new URLSearchParams({
    client_id: Apps.wallet.clientId,
    code_challenge: Crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    redirect_uri: Apps.wallet.redirectUris[0],
    response_type: 'code',
    scope: 'openid email',
    state: 'stack',
  })
  return `${origin}/oauth2/authorize?${query}`
}

export declare namespace approve {
  type Options = {
    /** The account that the account step chooses, for a user with several. Defaults to the first. */
    account?: `0x${string}` | undefined
    /** Whether the page approves or denies the request. @default "approve" */
    decision?: 'approve' | 'deny' | undefined
    /** The directory that receives a screenshot of each step and `video.webm`. */
    dir: string
    /** Whether Chromium runs without a window. @default true */
    headless?: boolean | undefined
    /** A payment link on Tempo ID's `/pay` page, which the page pays in place of a device code. */
    link?: string | undefined
    /**
     * The requested resource scopes that the user keeps checked. Defaults to every requested scope.
     */
    scopes?: readonly string[] | undefined
    /**
     * How the sign-in page signs the user in. Defaults to `passkey` if the user's passkeys file
     * exists, else `email`.
     */
    signIn?: 'email' | 'passkey' | undefined
    /** Milliseconds until the page must show the outcome. @default 120_000 */
    timeout?: number | undefined
    /** Whether the upgrade step of a root account upgrades it, or takes Not now. @default true */
    upgrade?: boolean | undefined
    /** The user who signs in. */
    user: User
    /** The user code, such as `BCDF-GHJK`, on the stack's Tempo ID. */
    userCode?: string | undefined
    /** The device page with the code, `verification_uri_complete`. Takes precedence. */
    verificationUri?: string | undefined
  }

  type ReturnType = {
    /** The outcome that the page showed. */
    status: 'approved' | 'denied' | 'paid'
    /** The screenshot of each step, in order. */
    steps: readonly string[]
    /** The recording of the browser session. */
    video: string
  }
}

/** The state of the page, in the order that a device sign-in passes through them. */
async function read(page: Page, options: { action: string | RegExp }) {
  if (await visible(code(page))) return 'code'
  if (
    (await visible(page.getByLabel('Email'))) &&
    (await visible(page.getByRole('button', { name: 'Continue with email' })))
  )
    return 'email'
  if (await visible(page.getByRole('button', { name: 'Create wallet' }))) return 'wallet'
  if (await visible(page.getByRole('heading', { name: 'Upgrade your wallet' }))) return 'upgrade'
  if (await visible(page.getByRole('list', { name: 'Accounts' }))) return 'account'
  const decide = page.getByRole('button', { exact: true, name: options.action })
  if ((await visible(decide)) && (await decide.isEnabled())) return 'decision'
  if (await visible(page.getByRole('alert'))) return 'refused'
  return 'busy'
}

/**
 * The sign-in page's field of the emailed code. The device page's read-only slots of the user code
 * share its role and name, so the field is the one that takes input.
 */
function code(page: Page) {
  return page
    .getByRole('textbox', { exact: true, name: 'Code' })
    .and(page.locator('input:not([readonly])'))
}

async function visible(locator: Locator) {
  return locator
    .first()
    .isVisible()
    .catch(() => false)
}

/**
 * Waits until `page` takes input. A Tempo ID page renders `data-hydrated` on its root, which turns
 * `true` once React hydrates it, and the wait lasts until React also reveals each streamed boundary,
 * as tempoxyz/id's `test/Playwright.ts` waits.
 */
async function hydrated(page: Page) {
  await page.waitForLoadState('domcontentloaded')
  if ((await page.locator('html[data-hydrated]').count()) === 0) return
  await page.locator('html[data-hydrated="true"]').waitFor({ state: 'attached' })
  await page
    .waitForFunction(() => document.querySelectorAll('[hidden][id^="S:"]').length === 0)
    .catch(() => undefined)
}

/** Leaves only the requested scopes of `scopes` checked, behind Edit permissions. */
async function keep(page: Page, scopes: readonly string[]) {
  const edit = page.getByRole('button', { name: 'Edit permissions' })
  if (!(await visible(edit))) return
  await edit.click()
  const boxes = page.getByRole('checkbox')
  await boxes.first().waitFor()
  // Each checkbox's accessible name is its scope, as tempoxyz/id's device spec reads it.
  const wanted = await Promise.all(
    scopes.map((name) =>
      page
        .getByRole('checkbox', { exact: true, name })
        .elementHandle({ timeout: 1_000 })
        .catch(() => null),
    ),
  )
  for (const box of await boxes.all()) {
    const keep = await box.evaluate(
      (element, handles) => handles.includes(element),
      wanted.filter((handle) => handle !== null),
    )
    if ((await box.isChecked()) !== keep) await box.click()
  }
}

/**
 * Adds a built-in authenticator to `page` that creates and signs passkeys without a prompt, as
 * tempoxyz/id's `test/Authenticator.ts` does, with the passkeys of `file`. `save` writes the
 * authenticator's passkeys back to `file`.
 */
async function attach(page: Page, file: string) {
  const cdp: CDPSession = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      automaticPresenceSimulation: true,
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      protocol: 'ctap2',
      transport: 'internal',
    },
  })
  const stored = Fs.existsSync(file)
    ? (JSON.parse(Fs.readFileSync(file, 'utf8')) as { credentials: unknown[] }).credentials
    : []
  for (const credential of stored)
    await cdp.send('WebAuthn.addCredential', {
      authenticatorId,
      credential: credential as never,
    })
  return {
    async save() {
      const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId })
      if (credentials.length === 0) return
      Fs.mkdirSync(Path.dirname(file), { recursive: true })
      Fs.writeFileSync(file, JSON.stringify({ credentials }, null, 2))
    },
  }
}

/**
 * Signs `user` in through Tempo ID's API with the cookies of `context`, and creates a first account
 * on the stack's chain that Tempo ID's secp256k1 owner signs for, unless the user holds one.
 */
async function serverAccount(context: BrowserContext, options: { origin: string; user: User }) {
  const { origin, user } = options
  const headers = { origin }
  const previous = await TempoId.code(user.email)
  const sent = await context.request.post(`${origin}/v1/auth/code`, {
    data: { email: user.email },
    headers,
  })
  if (!sent.ok())
    throw new Error(`Sending a code failed with ${sent.status()}: ${await sent.text()}`)
  const verified = await context.request.post(`${origin}/v1/auth/code/verify`, {
    data: {
      account: { chain: TempoId.chainName },
      code: await TempoId.nextCode(user.email, previous),
      email: user.email,
    },
    headers,
  })
  if (!verified.ok())
    throw new Error(`Signing in failed with ${verified.status()}: ${await verified.text()}`)
  const created = await context.request.post(`${origin}/v1/account`, {
    data: { chain: TempoId.chainName },
    headers,
  })
  if (!created.ok())
    throw new Error(`Creating the account failed with ${created.status()}: ${await created.text()}`)
}

if (import.meta.main) {
  const { positionals, values } = Util.parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      email: { type: 'string' },
      headed: { type: 'boolean' },
      owner: { type: 'string' },
      scopes: { type: 'string' },
      'sign-in': { type: 'string' },
    },
  })
  const [decision, target] = positionals
  if ((decision !== 'approve' && decision !== 'deny') || !target)
    throw new Error(
      'Usage: node test/stack/Device.ts approve|deny <verification_uri_complete | user code> [--email <email>] [--owner passkey|server] [--scopes a,b] [--sign-in email|passkey] [--dir <dir>] [--headed]',
    )
  const dir =
    values.dir ?? Path.resolve('.amp', 'device', new Date().toISOString().replaceAll(':', '-'))
  const result = await approve({
    decision,
    dir,
    headless: !values.headed,
    scopes: values.scopes?.split(','),
    signIn: values['sign-in'] as approve.Options['signIn'],
    user: {
      email: values.email ?? defaultUser.email,
      owner: values.owner as User['owner'],
    },
    ...(/^https?:/.test(target) ? { verificationUri: target } : { userCode: target }),
  })
  console.log(JSON.stringify(result, null, 2))
}
