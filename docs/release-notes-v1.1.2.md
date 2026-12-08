# Vhostra 1.1.2

Vhostra 1.1.2 improves safety when migrating web runtimes to AlmaLinux 10.

## Fixes

- AlmaLinux migration candidates now validate HTTP, phpMyAdmin, and HTTPS using the configured host ports that will be used after promotion. Previously, candidates used temporary ports, so validation did not exercise the final host-port publication path.
- The existing runtime stays protected by the migration backup and rollback flow. A candidate that cannot bind or pass health checks on the configured ports is rejected before database promotion.
- Non-migration server and PHP replacements continue to use separate temporary ports while the working runtime remains available.

## Verification

- The full Ubuntu 24.04 to AlmaLinux 10.3 runtime migration passed in an isolated Docker profile with synthetic database data. The test verified the candidate's configured host-port mappings, OpenLiteSpeed and PHP health, database integrity, final promotion, and retained recovery material.
- An isolated MariaDB migration test passed rollback, retry, logical restore, user/role/grant preservation, and authentication checks. The original synthetic datadir was retained.
- Production build and all 189 automated tests passed.
- The user's active web runtime, database, website files, and persistent data were inspected read-only and were not modified or restarted. The active web runtime remains on Ubuntu 24.04.3; MariaDB is on AlmaLinux 10.3 / MariaDB 11.8.10.

## Security and privacy

- No dependencies, telemetry, analytics, tracking, external services, or additional privacy-related data collection were added.
- Migration backups, database isolation, GPG signature checks, and HTTPS validation remain enabled.

## Existing platform limitations

- The configured host ports in the user's active environment were not exercised because its working containers were left untouched. The migration was verified against isolated configured ports.
- Windows interactive certificate trust installation and removal remain unverified on a Windows desktop. Native OS confirmation remains enabled after Vhostra's explicit consent prompt.
- macOS packages remain ad hoc signed and are not Apple Developer ID signed or notarized.
