const revealTargets = 'form, [role="dialog"], [role="alert"], [role="status"], [data-reveal-target], details[open]'

function scrollIfNeeded(target: HTMLElement) {
  const pane = target.closest<HTMLElement>('.overflow-auto, [data-scroll-pane]')
  const bounds = (pane ?? document.documentElement).getBoundingClientRect()
  const rect = target.getBoundingClientRect()
  const margin = 16
  const top = pane ? bounds.top : 0
  const bottom = pane ? bounds.bottom : window.innerHeight
  if (rect.top >= top + margin && rect.bottom <= bottom - margin) return
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (pane) {
    pane.scrollTo({ top: Math.max(0, pane.scrollTop + rect.top - top - margin), behavior: reduceMotion ? 'instant' : 'smooth' })
  } else {
    window.scrollTo({ top: Math.max(0, window.scrollY + rect.top - margin), behavior: reduceMotion ? 'instant' : 'smooth' })
  }
}

/** Scrolls a newly rendered destination into view without moving when it is
 * already visible, using the same reduced-motion and fixed-header-aware rules. */
export function revealContentIntoView(target: HTMLElement) {
  if (target.isConnected) scrollIfNeeded(target)
}

/** Reaches newly revealed UI after a direct user action, never during idle refreshes. */
export function installInteractionReveal(root: HTMLElement) {
  let generation = 0
  let openForms = new Map<HTMLFormElement, { trigger: HTMLElement; pane: HTMLElement | null; scrollTop: number }>()

  const observeAction = (event: Event) => {
    const trigger = event.target instanceof Element ? event.target.closest<HTMLElement>('button, a, summary, input, select, textarea, [role="button"], [role="tab"]') : null
    if (!trigger || !root.contains(trigger) || trigger.matches(':disabled, [aria-disabled="true"]')) return
    const action = ++generation
    const previousPane = trigger.closest<HTMLElement>('.overflow-auto, [data-scroll-pane]')
    const previousScrollTop = previousPane?.scrollTop ?? window.scrollY
    const observer = new MutationObserver(records => {
      if (action !== generation || !trigger.isConnected) { observer.disconnect(); return }
      const added: Element[] = []
      for (const record of records) {
        for (const node of record.addedNodes) if (node instanceof Element) added.push(node)
        if (record.type === 'characterData' && record.target.parentElement) {
          const message = record.target.parentElement.closest<HTMLElement>('[role="alert"], [role="status"]')
          if (message) added.push(message)
        }
        if (record.type === 'attributes' && record.target instanceof HTMLDetailsElement && record.target.open) added.push(record.target)
      }
      const candidates = new Set<HTMLElement>()
      for (const element of added) {
        if (element instanceof HTMLElement && element.matches(revealTargets)) candidates.add(element)
        element.querySelectorAll<HTMLElement>(revealTargets).forEach(item => candidates.add(item))
      }
      for (const candidate of candidates) {
        if (!candidate.isConnected || candidate.getAttribute('aria-live') === 'off') continue
        if (candidate instanceof HTMLFormElement && !openForms.has(candidate)) {
          const pane = candidate.closest<HTMLElement>('.overflow-auto, [data-scroll-pane]')
          openForms.set(candidate, { trigger, pane, scrollTop: previousScrollTop })
          const focusTarget = candidate.querySelector<HTMLElement>('input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled), [tabindex="0"]')
          focusTarget?.focus({ preventScroll: true })
        } else if (candidate.matches('[role="dialog"]')) {
          candidate.querySelector<HTMLElement>('[autofocus], input:not(:disabled), button:not(:disabled), [tabindex="0"]')?.focus({ preventScroll: true })
        } else if (candidate.matches('[role="alert"]')) {
          candidate.tabIndex = -1
          candidate.focus({ preventScroll: true })
        } else if (candidate instanceof HTMLDetailsElement) {
          const summary = candidate.querySelector<HTMLElement>('summary')
          if (summary && document.activeElement !== summary) summary.focus({ preventScroll: true })
        }
        scrollIfNeeded(candidate)
      }
    })
    observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['open', 'aria-expanded'] })
    window.setTimeout(() => observer.disconnect(), 1600)
  }
  const observeKeyboard = (event: Event) => {
    if ((event as KeyboardEvent).key === 'Enter' || (event as KeyboardEvent).key === ' ') observeAction(event)
  }

  root.addEventListener('click', observeAction, true)
  root.addEventListener('keydown', observeKeyboard, true)
  const cleanupForms = new MutationObserver(() => {
    for (const [form, previous] of openForms) {
      if (form.isConnected) continue
      openForms.delete(form)
      if (!previous.trigger.isConnected) continue
      if (previous.pane?.isConnected) previous.pane.scrollTo({ top: previous.scrollTop, behavior: 'instant' })
      else window.scrollTo({ top: previous.scrollTop, behavior: 'instant' })
      previous.trigger.focus({ preventScroll: true })
    }
  })
  cleanupForms.observe(root, { childList: true, subtree: true })
  return () => { root.removeEventListener('click', observeAction, true); root.removeEventListener('keydown', observeKeyboard, true); cleanupForms.disconnect() }
}
