# Vhostra 1.1.4

Vhostra 1.1.4 fixes Add Site for local domains entered without a URL protocol.

## Fixes

- Normalize a domain such as `testsite.test` to `http://testsite.test/` before it crosses the renderer, IPC, and site-creation boundaries.
- Keep the same normalized URL for duplicate checks, site metadata, virtual-host configuration, hosts-file mapping, and website display.
- Validate invalid URLs before checking the document root or creating site files.
- Roll back a newly written site definition if the follow-up localhost welcome-page update fails. If runtime configuration cannot be applied, the saved site remains available for **Repair Site**.
- Preserve explicit HTTP and HTTPS behavior and the existing certificate trust workflow.

## Recovery

The 1.1.3 failure could save a site definition before throwing `Invalid URL`. Vhostra does not remove that definition or any user files automatically. If the failed attempt is already listed under **Sites**, use **Repair Site** after upgrading to retry its local mapping and runtime configuration. Review the document root and site details before making further changes.

## Compatibility, security, and privacy

- Existing site files, databases, configuration, and update behavior are unchanged. No document-root files are copied or deleted by Add Site.
- No dependencies, telemetry, analytics, tracking, external services, or additional privacy-related data collection were added.
- HTTPS continues to use the existing SSL configuration and trust flow. This release does not add localhost SSL support.
- macOS packages remain ad hoc signed and are not Developer ID signed or notarized. Windows packages remain unsigned. Automated packaging checks do not constitute physical-device installation or GUI launch verification.
- Existing AlmaLinux migration and platform verification limitations remain applicable; this release does not claim further migration testing.
