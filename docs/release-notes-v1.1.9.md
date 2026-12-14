# Vhostra 1.1.9 — Composer security and Site CLI reliability

Vhostra 1.1.9 is a security and maintenance release focused on Composer and
Site CLI reliability.

## Changes

- Update the bundled Composer PHAR to 2.11.4, pinned to the official SHA-256
  `564e8ef1c09f08d3e3244b652e61379ee5153a8ea014debce0490ac9f81ec8de`. This
  fixes high-severity GHSA-9hpw-685q-356f and includes additional Composer
  security and correctness fixes.
- Increase the temporary Site CLI `/tmp` tmpfs limit from 96 MiB to 512 MiB
  for Composer cache and archive extraction. This is a capacity limit, not an
  eagerly reserved allocation. The mount remains temporary and
  `noexec`, `nosuid`, and `nodev`; Site CLI containers remain non-root,
  read-only except for `/tmp`, bounded to 1 GiB memory, and mounted only to the
  selected Site document root.
- Improve PHP extension inventory by using modules actually loaded by the web
  or CLI SAPI as installation evidence when RPM package-name inventory is
  incomplete. Per-SAPI loaded state remains separately reported.
- Expand compatibility coverage for Composer 2.11.4, ZIP and mbstring, archive
  extraction, PHPUnit, extension inventory, temporary cache capacity, and
  persistence through runtime restart.

`zip` and `mbstring` are optional managed PHP extensions and may need to be
enabled through Vhostra's PHP extension manager. Composer uses `ZipArchive`
when `ext-zip` is enabled; standalone `unzip` and `7z` are not required by the
verified path. Do not use an ad hoc Composer self-update or bypass Composer
platform and security checks.

## Verification

- Focused native Linux ARM64/OpenLiteSpeed coverage passed for PHP 8.1–8.5.
  Each Site CLI reported Composer 2.11.4, completed package installation and
  platform checks, and had managed ZIP and mbstring available in both web and
  CLI PHP.
- PHP 8.4 additionally created and extracted a ZIP archive, exercised Unicode
  `mbstring`, ran one PHPUnit test with two assertions, checked Composer cache
  capacity, and confirmed ZIP/mbstring persisted through runtime stop/start.
- The earlier native ARM64 15-combination PHP/web-server matrix remains
  applicable to unchanged server paths and was not repeated for this release.
- The release workflow builds and validates all ten distribution packages.
  The published release includes `SHA256SUMS` and
  `release-manifest.json`; use those release assets to verify downloaded
  installers.

## Compatibility and known limitations

Composer compatibility is distinct from framework compatibility. PHP 8.1
Composer execution was verified, but Laravel 10 dependency resolution remains
subject to the documented security-advisory limitation. Native x86_64, macOS,
and Windows runtime acceptance remains incomplete; packaging success does not
establish native runtime acceptance. Windows installers are unsigned. macOS
packages are ad hoc signed and unnotarized; retain normal operating-system
security checks.

## Upgrade guidance

Follow [the Vhostra 1.1.9 upgrade guide](upgrade-v1.1.9.md). Preserve the prior
Vhostra configuration and database backups, require healthy MariaDB for
runtime reconciliation, and manually reselect any legacy container-only PHP
extensions that should remain enabled.
