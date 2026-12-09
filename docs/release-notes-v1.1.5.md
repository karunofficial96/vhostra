# Vhostra 1.1.5

Vhostra 1.1.5 is a maintenance release focused on application-wide interaction behavior, safer Linux Docker permissions, and recovery reliability.

## Changes

- Bring newly opened forms, dialogs, validation feedback, status messages and expanded sections into view when needed, with keyboard focus and reduced-motion support.
- Restore the previous content position and focus when closing or saving the Edit Site form.
- Restrict managed Site logs to owner/group access and share them with Linux web/PHP workers through a supplementary group.
- Keep local CA keys private while allowing the host user to manage the Vhostra-owned certificate directory.
- Make Linux cleanup ownership repair target only stopped, verified Vhostra runtime data.
- Preserve retained MariaDB migration generations during Reset.
- Revoke `GRANT OPTION` from phpMyAdmin's managed account when provisioning it.
- Update Vite, Electron and Windows process-spawning dependencies; replace the stale ESLint command with the repository's TypeScript typecheck.

## Verification status

This file is release preparation until GitHub Actions finishes the targeted Linux GUI/runtime check and all six packaging targets. Platform installation, signing and notarization claims remain subject to the published workflow and package evidence.
