# Vhostra 1.1.0

> Windows certificate trust installation and removal have not been manually verified on a Windows desktop. Vhostra keeps Windows' native confirmation enabled after its own explicit consent prompt; the release does not claim that interactive flow is verified.

Vhostra 1.1.0 adds locally trusted HTTPS, certificate renewal, and a site-scoped command line while moving the managed web and database runtime to AlmaLinux 10.

## Improvements

- Added per-installation local certificate authorities and SAN certificates for localhost and configured Site hostnames.
- Added per-Site HTTPS controls, optional HTTP-to-HTTPS redirects, certificate status and expiry, manual renewal, and explicit device trust/removal actions.
- Certificates renew automatically when 30 days or less remain. New certificates are staged and validated before activation; failed renewal retains the working certificate.
- Added Site-specific WP-CLI and Composer commands using the selected PHP runtime, verified document-root ownership, and the selected Site's database network.
- Preserved non-WordPress PHP Sites and verified a disposable Laravel install, migration, database access, and local HTTP route.
- Moved the web/PHP and MariaDB containers to AlmaLinux 10. MariaDB migration uses an isolated candidate datadir, a consistent integrity-checked backup, and an explicit promotion/rollback journal.
- Retained genuine Redis as a supported service using the signed Remi package stream; Redis is not replaced by Valkey.

## Security and privacy

- Host certificate trust requires explicit consent and targets only Vhostra's own CA. macOS current-user login-keychain install, trust status, and removal passed in an isolated test profile. Linux x64 native trust installation and exact-certificate removal passed with a temporary synthetic CA. Windows interactive installation/removal remains unverified; Vhostra does not bypass the operating system's native confirmation, and a failure is surfaced to the user without disabling ordinary HTTP Sites.
- WP-CLI is signature-verified and Composer is checksum-verified during image creation. Site commands run as the verified Site owner, not root.
- Package signature and HTTPS verification remain enabled. No telemetry, analytics, tracking, external crash reporting, or additional privacy-related data collection was introduced.

## Performance

- The Check for Updates Markdown renderer remains lazy-loaded in its own **168.93 kB (51.19 kB gzip)** chunk.
- The startup JavaScript bundle is **321.47 kB (91.81 kB gzip)**, compared with **316.73 kB (90.76 kB gzip)** in 1.0.10. The current increase is 4.74 kB raw (about 1.50%) and 1.05 kB gzip (about 1.16%).
- AlmaLinux DNF uses `fastestmirror=True` and `max_parallel_downloads=10`.

## Compatibility and limitations

- The existing x86-64-v3 CPU requirement remains. Machines below that requirement must keep using their existing runtime; migration preflight refuses unsupported CPUs before replacement.
- Windows trust changes use the current-user Trusted Root store and keep Windows' native confirmation visible after Vhostra's own consent prompt. The Windows trust installation/removal flow has not been manually verified on a desktop. If trust installation fails, Vhostra reports the error; ordinary HTTP Sites remain available and HTTPS can be used with the corresponding browser trust warning.
- macOS packages remain ad hoc signed and are not Apple Developer ID signed or notarized. Gatekeeper may block them; do not disable macOS security protections.
- Native GitHub Actions packaging and architecture verification passed for Windows, macOS, and Linux x64/ARM64, including full-matrix checksum generation and verification. The Ubuntu x64 runner also passed the required x86-64-v3 CPU feature check. No physical launch on Windows or Linux is claimed.
- Vhostra does not include Node.js or a Tailwind build toolchain in its runtime image. Laravel/Tailwind asset compilation requires a separate development toolchain.
