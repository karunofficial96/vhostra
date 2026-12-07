import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

function externalUrl(value: string | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null
  } catch { return null }
}

export function ReleaseNotes({ notes, openSite }: { notes: string; openSite: (url: string) => void }) {
  if (!notes.trim()) return null

  return <div className="release-notes selectable mt-3 rounded-lg border border-[var(--v-border)] p-4 text-sm leading-6">
    <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
      a: ({ href, children }) => {
        const url = externalUrl(href)
        return url ? <button type="button" className="release-notes-link" onClick={() => openSite(url)}>{children}</button> : <span>{children}</span>
      },
      img: ({ src, alt }) => {
        const url = externalUrl(src)
        // Never fetch images from release notes; offer an explicit, validated link instead.
        return url ? <button type="button" className="release-notes-link" onClick={() => openSite(url)}>View image: {alt || 'Release image'}</button> : null
      },
      table: ({ children }) => <div className="release-notes-table-scroll"><table>{children}</table></div>,
    }}>{notes}</ReactMarkdown>
  </div>
}
