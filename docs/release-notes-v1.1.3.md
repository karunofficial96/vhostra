# Vhostra 1.1.3

Vhostra 1.1.3 makes adding local websites simpler while preserving explicit HTTP and HTTPS configuration.

## Improvements

- Add Site accepts local domains such as `example.test` without requiring a URL protocol. Vhostra uses HTTP by default.
- Explicit HTTP and HTTPS URLs remain supported. HTTPS continues to use the existing SSL configuration and certificate trust workflow.
- Domain names are trimmed, normalized, and validated before saving. Duplicate domains are detected consistently across protocol and letter-case differences.
- Configuration import matching now uses the normalized hostname and document root, so URL formatting differences do not prevent a site from being matched.
- The Add Site input placeholder now shows `example.test`.

## Compatibility, security, and privacy

- Existing site configuration, update behavior, and SSL security protections are preserved. This release does not add localhost SSL support.
- No dependencies, telemetry, analytics, tracking, external services, or additional privacy-related data collection were added.
- macOS packages remain ad hoc signed and are not Developer ID signed or notarized. Windows packages remain unsigned. Automated packaging checks do not constitute physical-device installation or GUI launch verification.
- The AlmaLinux migration and platform verification limitations documented for Vhostra 1.1.2 remain applicable; this release does not claim additional migration testing.
