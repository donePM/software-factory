import { loadConfig } from './config.ts'
import { FactoryError, must } from './exec.ts'
import { repoFromUrl } from './github.ts'
import type { Ctx } from './types.ts'

// A GitHub App for the factory, created with the manifest flow of GitHub.
// The private key goes only to the macOS keychain: never to a file, never into an argument.
export const KEYCHAIN_SERVICE = 'factory-github-app'

export type AppResult =
  | { step: 'open'; page: string; next: string }
  | { step: 'stored'; id: number; slug: string; url: string; installUrl: string; keychain: { service: string; account: string } }

type Conversion = { id: number; slug: string; client_id: string; pem: string; html_url: string; owner: { login: string } }

// shortcut: no webhook and no events, the factory polls; upgrade when the factory reacts to GitHub events.
export function appManifest(repo: string): Record<string, unknown> {
  const owner = repo.split('/')[0]!
  return {
    name: `factory-${owner}`.slice(0, 34),
    url: `https://github.com/${repo}`,
    // GitHub opens this page with ?code=<code>; the operator copies the code from the address bar.
    redirect_url: `https://github.com/${repo}`,
    public: false,
    default_permissions: { contents: 'write', issues: 'write', pull_requests: 'write', workflows: 'write', metadata: 'read', checks: 'read', statuses: 'read' },
    default_events: [],
  }
}

const escape = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function page(action: string, manifest: Record<string, unknown>): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Create the factory GitHub App</title></head>
<body onload="document.forms[0].submit()">
<form action="${escape(action)}" method="post">
<input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest))}">
<button type="submit">Create the GitHub App</button>
</form>
</body></html>
`
}

// The code alone, or the redirect URL with ?code=.
function codeOf(input: string): string {
  const m = /[?&]code=([^&#]+)/.exec(input)
  const code = (m ? m[1]! : input).trim()
  if (!/^[A-Za-z0-9_-]+$/.test(code)) {
    throw new FactoryError('bad-input', 'code must be the code value from the address bar', 'Copy the text after code= up to the next & from the address bar of the browser.')
  }
  return code
}

async function needKeychain(ctx: Ctx): Promise<void> {
  const r = await ctx.run(['security', 'list-keychains'])
  if (r.exitCode !== 0) {
    throw new FactoryError('no-keychain', 'no macOS keychain: the security command does not work', 'Run /factory:setup bot on a Mac. The factory keeps the key of the app only in the macOS keychain.')
  }
}

export async function appCreate(ctx: Ctx, input: { code?: string }): Promise<AppResult> {
  const repo = repoFromUrl((await loadConfig(ctx)).tracker.url)
  if (input.code === undefined) {
    await needKeychain(ctx)
    const owner = repo.split('/')[0]!
    const type = (await must(ctx, ['gh', 'api', `repos/${repo}`, '--jq', '.owner.type'])).trim()
    const action = type === 'Organization' ? `https://github.com/organizations/${owner}/settings/apps/new` : 'https://github.com/settings/apps/new'
    const path = `${ctx.root}/.factory/app/manifest.html`
    await ctx.fs.write(path, page(action, appManifest(repo)))
    // The page can also be opened by hand.
    await ctx.run(['open', path])
    return {
      step: 'open',
      page: path,
      next: 'In the browser, click "Create GitHub App". GitHub then opens the repo page. Copy the code value from the address bar and call app_create with it within 1 hour.',
    }
  }
  const code = codeOf(input.code)
  // The code is good for one conversion only: check the keychain before the key comes.
  await needKeychain(ctx)
  const app = JSON.parse(await must(ctx, ['gh', 'api', '-X', 'POST', `app-manifests/${code}/conversions`])) as Conversion
  const account = app.owner.login
  const secret = btoa(JSON.stringify({ id: app.id, slug: app.slug, clientId: app.client_id, pem: app.pem }))
  // security -i reads the command from stdin, so the key is not in the process list. Base64 has no spaces or quotes.
  const r = await ctx.run(['security', '-i'], { stdin: `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -l "factory GitHub App" -w ${secret}\n` })
  if (r.exitCode !== 0) {
    throw new FactoryError('keychain', `the keychain refused the key of the app ${app.slug}: ${r.stderr.trim()}`, `Delete the app at ${app.html_url}/advanced. Then run /factory:setup bot again.`)
  }
  return {
    step: 'stored', id: app.id, slug: app.slug, url: app.html_url,
    installUrl: `https://github.com/apps/${app.slug}/installations/new`, keychain: { service: KEYCHAIN_SERVICE, account },
  }
}
