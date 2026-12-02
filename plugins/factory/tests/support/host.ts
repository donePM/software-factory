import type { On } from 'claude-code'
import type { Ctx, RunResult } from '../../lib/types.ts'

export type Reply = { argv: string[]; result?: Partial<RunResult> }
type Opts = { files?: Record<string, string>; replies?: Reply[]; root?: string }

function answer(replies: Reply[], argv: readonly string[]): RunResult {
  const hit = replies.find(r => r.argv.every((a, i) => argv[i] === a))
  if (!hit) return { exitCode: 127, stdout: '', stderr: `no reply for ${argv.join(' ')}` }
  return { exitCode: 0, stdout: '', stderr: '', ...hit.result }
}

function listDir(files: Record<string, string>, dir: string): string[] {
  const names = new Set<string>()
  for (const p of Object.keys(files)) {
    if (p.startsWith(`${dir}/`)) names.add(p.slice(dir.length + 1).split('/')[0]!)
  }
  return [...names]
}

export function fakeCtx(opts: Opts = {}): Ctx & { calls: string[][]; files: Record<string, string>; sleeps: number[] } {
  const files = { ...opts.files }
  const calls: string[][] = []
  const sleeps: number[] = []
  const replies = opts.replies ?? []
  return {
    calls,
    files,
    sleeps,
    root: opts.root ?? '/repo',
    now: () => new Date('2026-01-01T00:00:00Z'),
    sleep: async ms => {
      sleeps.push(ms)
    },
    run: async argv => {
      calls.push([...argv])
      return answer(replies, argv)
    },
    fs: {
      read: async p => {
        const t = files[p]
        if (t === undefined) throw new Error(`ENOENT ${p}`)
        return t
      },
      write: async (p, text) => {
        files[p] = text
      },
      // The owner file stands for the lock folder.
      append: async (p, text, lock) => {
        if (lock !== undefined && `${lock.dir}/owner` in files) return false
        files[p] = (files[p] ?? '') + text
        return true
      },
      lock: async (dir, owner) => {
        if (`${dir}/owner` in files) return false
        files[`${dir}/owner`] = `0 ${owner}\n`
        return true
      },
      unlock: async dir => {
        delete files[`${dir}/owner`]
      },
      rename: async (from, to) => {
        const t = files[from]
        if (t === undefined) throw new Error(`ENOENT ${from}`)
        files[to] = t
        delete files[from]
      },
      exists: async p => p in files,
      list: async p => listDir(files, p),
    },
  }
}

export type Registered = { name: string; description: string; isDeferred?: boolean }

export function fakeHost(on: On, opts: Opts = {}): { calls: string[][]; files: Record<string, string>; registered: Registered[] } {
  const ctx = fakeCtx(opts)
  const registered: Registered[] = []
  on('tool.register', async (_$, e) => {
    registered.push(e as Registered)
    return { value: { tool: `mcp__factory__${e.name}` } }
  })
  on('session.root', async () => ({ value: ctx.root }))
  on('session.start', async ($, e) => ({ cwd: e.cwd }))
  // makeCtx appends, locks and renames through sh, as $.fs cannot: the fake runs these scripts on its files.
  on('process.run', async ($, e) => {
    const [cmd, , script = '', , a = '', b = '', c] = e.argv
    if (cmd !== 'sh') return { value: await ctx.run(e.argv) } as never
    let ok = true
    if (script.includes('cat >>')) ok = await ctx.fs.append(a, e.init?.stdin ?? '', c === undefined ? undefined : { dir: b, owner: c })
    else if (script.startsWith('mkdir "$1"')) ok = await ctx.fs.lock(a, b)
    else if (script.startsWith('rm -rf')) await ctx.fs.unlock(a)
    else if (script.startsWith('mv -f')) await ctx.fs.rename(a, b)
    else return { value: await ctx.run(e.argv) } as never
    return { value: { exitCode: ok ? 0 : 75, stdout: '', stderr: '' } } as never
  })
  on('fs.read', async ($, e) => ctx.fs.read(e.path).then(value => ({ value }), () => ({ deny: `ENOENT ${e.path}` })))
  on('fs.write', async ($, e) => {
    await ctx.fs.write(e.path, e.text)
    return { value: undefined }
  })
  on('fs.exists', async ($, e) => ({ value: await ctx.fs.exists(e.path) }))
  on('fs.list', async ($, e) => ({
    value: (await ctx.fs.list(e.path)).map(name => ({ name, kind: 'file' as const, size: 0, mtimeMs: 0, isLink: false })),
  }))
  return { calls: ctx.calls, files: ctx.files, registered }
}
