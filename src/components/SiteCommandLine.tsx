import { redactProgress } from '../../electron/progress'
import { useEffect, useState } from 'react'
import type { Site } from '../types/domain'

export function SiteCommandLine({ site, onError, onOpenHelp }: { site: Site; onError?: (error: unknown) => void; onOpenHelp?: (query: string) => void }) {
  const [wordpress, setWordpress] = useState(false)
  const [command, setCommand] = useState('')
  const [output, setOutput] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    if (!site.builtIn) void window.vhostra!.siteWordPressDetected(site.id).then(value => { if (active) setWordpress(value) }).catch(() => { if (active) setWordpress(false) })
    return () => { active = false }
  }, [site.id, site.builtIn])

  const run = async () => {
    const input = command.trim()
    if (!input || busy) return
    setBusy(true)
    setOutput('Running in this Site’s document root…')
    try {
      const result = await window.vhostra!.runSiteCommand(site.id, input)
      setOutput(`${result.output || '(no output)'}\n\nExit code: ${result.exitCode}`)
    } catch (error) {
      setOutput(redactProgress(String(error)))
      onError?.(error)
    } finally { setBusy(false) }
  }

  return <section aria-label="Site command line" className="mt-4 rounded-lg border border-[#E5E5E5] p-3">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-medium text-[#0F0F0F]">Site command line</h3><button type="button" aria-label="Help and examples" onClick={() => onOpenHelp?.(wordpress ? 'WP-CLI' : site.framework === 'laravel' ? 'Laravel' : 'PHP CLI')} className="min-h-8 rounded-full border border-[#E5E5E5] px-3 text-xs font-medium hover:bg-[#F2F2F2]">Help and examples</button></div>
    <p className="mt-2 leading-4">Commands run in this Site’s document root as its non-root file owner in a temporary isolated container. {wordpress ? 'WP-CLI, PHP, and Composer use the selected PHP version.' : 'PHP and Composer use the selected PHP version.'}</p>
    <form className="mt-3 flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); void run() }}>
      <input aria-label="Command for this Site" value={command} onChange={event => setCommand(event.target.value)} disabled={busy} placeholder={wordpress ? 'wp core version' : 'php --version'} className="min-w-0 flex-1 rounded-lg border border-[#E5E5E5] bg-transparent px-3 py-2 font-mono text-xs text-current"/>
      <button disabled={busy || !command.trim()} className="h-9 rounded-full border border-[#E5E5E5] px-4 text-sm font-medium disabled:opacity-50">{busy ? 'Running…' : 'Run command'}</button>
    </form>
    {output && <pre aria-live="polite" className="selectable mt-3 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[#F2F2F2] p-3 font-mono text-[11px] leading-4">{output}</pre>}
    <p className="mt-2 text-[11px] leading-4">The temporary runner mounts only this Site, limits CPU, memory and processes, and is removed after each command. Network access is available only after you explicitly run a command. Avoid commands that remove or replace Site files unless you have a backup.</p>
  </section>
}
