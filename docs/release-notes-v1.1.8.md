# Vhostra 1.1.8 — PHP extension synchronization

**Prepared for release approval; not published.** Package and lockfile metadata
are set to 1.1.8. GitHub confirms that 1.1.7 was published on 2026-12-09. No
1.1.8 tag, package artifacts, or release have been created.

## PHP extension synchronization

- Persist extension install, enable, disable and removal intent, and reconcile
  it into an immutable runtime image.
- Validate both served web PHP and fresh Site CLI module state before promotion;
  recover the previous runtime and saved selection when candidate validation
  fails.
- Manage the matching LSPHP/PHP-FPM and Remi CLI packages and INI files
  separately. Fresh Site CLI containers use the same extension state as the
  selected web runtime.
- Treat DOM, XML, XMLWriter, XMLReader and SimpleXML as one XML package group
  while preserving core `libxml`. Protect packages required by the runtime or
  another installed RPM.
- Keep Redis and Memcached packages service-managed and non-removable; report
  installed and effectively loaded modules accurately in both PHP contexts.

## Runtime transition and MariaDB safeguards

- Require MariaDB to be healthy before ordinary PHP, web-server or extension
  candidate changes, because candidate verification snapshots registered Site
  and database data into an isolated project.
- If MariaDB is stopped, unhealthy, unavailable or not created, reject before
  creating recovery/candidate artifacts. Give an actionable message, do not
  start an intentionally stopped service, and leave the previous runtime,
  saved configuration and database data intact.
- Keep the explicitly confirmed AlmaLinux migration path separate; it records
  and restores whether the source MariaDB was running.

## Compatibility and upgrades

- Linux ARM64 Docker-backed verification passed all 15 combinations of PHP
  8.1–8.5 and OpenLiteSpeed, Apache and Nginx. See the [compatibility
  matrix](php-extension-compatibility-matrix.md) for representative extension
  coverage, Composer caveats and native-platform gaps.
- Previously installed container-only extension choices are not reliably
  attributable to user intent and are not auto-migrated. Users must record
  needed extensions before upgrading, then reselect them in the PHP screen and
  verify web and Site CLI availability afterward.
- Composer runtime support, PHP extension/platform requirements, framework
  compatibility, security advisories and application compatibility remain
  separate checks. PHP 8.1 Laravel 10 resolution was blocked by active Composer
  security advisories; no advisory or platform bypass was used.
- Native x86_64, macOS and Windows runtime verification remains outstanding.
  The previous amd64-emulation check stopped before PHP startup because the
  isolated MariaDB image was ARM64.

## Verification status

- The production build passed; all 216 automated tests passed; `git diff --check` passed.
- A disposable Docker integration passed the PHP 8.1→8.2 healthy transition,
  web/fresh-Site-CLI XML parity, and synthetic MariaDB data preservation.
- The same integration confirmed stopped MariaDB is left stopped and the PHP
  change fails before any recovery backup, candidate container, or candidate
  network is created; the existing runtime stays available.
- An injected extension-candidate validation failure restored the previous
  extension selection and verified PHP 8.2 runtime, preserving the synthetic
  MariaDB row. Unit fixtures cover unhealthy/unavailable preflight messages;
  no live unhealthy database was induced.
- The persistent-controls Docker acceptance passed after fixing canonical
  `/var` versus `/private/var` target comparison and updating the fixture's
  stopped-database preflight expectation. The strict containment and symlink
  guards remain in force. Its Keep/Remove reset sequence completed, and its
  exact Docker container inventory and temporary-profile cleanup checks passed.
- The previously completed 15-combination native ARM64 matrix remains valid;
  the full matrix was not repeated for this targeted correction.

Native x86_64, macOS and Windows host acceptance remain outstanding, as do the
documented PHP 8.1 framework advisory limitations and final release approval.
