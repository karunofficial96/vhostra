# Vhostra 1.0.10

This release improves readability of release notes in **About → Check for Updates**.

## Improvements

- Release notes now render GitHub-style Markdown, including headings, paragraphs, lists, tables, hyperlinks, blockquotes and code blocks.
- Long notes scroll within their own pane, keeping the rest of the About screen usable.
- Release-note typography and colours follow Vhostra's light and dark themes.

## Performance

- The Markdown renderer is lazy-loaded when release notes are shown.
- The initial JavaScript bundle is **316.73 kB (90.76 kB gzip)**, about **0.47% larger** than the previous 315.26 kB baseline. The deferred Markdown chunk is 168.93 kB (51.19 kB gzip).

## Security and privacy

- Raw HTML in notes is not rendered. Links with unsafe URL protocols are inert, and external images are never loaded automatically.
- No telemetry, analytics, tracking, external services or additional privacy-related data collection were introduced.
- Update checking, version comparison and the existing download flow are preserved.

## Compatibility and verification

- This release retains Vhostra's existing platform support and application functionality.
- The macOS application is ad hoc signed. It is **not Apple Developer ID signed or notarized**, so Gatekeeper may block it. Do not disable macOS security protections to open it.
- The automated release workflow packages and verifies the supported platform and architecture matrix. This does not establish that the GUI was physically launched on every platform. The new release was not independently verified through Vhostra's live update check before publication.
