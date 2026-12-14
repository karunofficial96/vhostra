# Vhostra 1.1.9 — Composer security and Site CLI reliability

**Prepared candidate; not published.** Version metadata is 1.1.9. Do not use
candidate package files as release downloads. The 1.1.8 release remains the
latest stable release until an approved tagged workflow publishes 1.1.9.

## Changes

- Update the bundled Composer PHAR to 2.11.4, pinned to the official SHA-256
  `564e8ef1c09f08d3e3244b652e61379ee5153a8ea014debce0490ac9f81ec8de`. The
  upstream release fixes high-severity GHSA-9hpw-685q-356f and includes
  additional Composer security and correctness fixes.
- Increase the temporary Site CLI `/tmp` tmpfs limit from 96 MiB to 512 MiB
  to accommodate Composer cache and archive extraction. This is a capacity
  limit, not an eagerly reserved allocation. The mount remains temporary and
  `noexec`, `nosuid`, and `nodev`; Site CLI containers remain non-root,
  read-only except for `/tmp`, bounded to 1 GiB memory, and mounted only to the
  selected Site document root.
- Count PHP modules actually loaded by the web or CLI SAPI as installation
  evidence when RPM package-name inventory is incomplete. Per-SAPI loaded
  state remains separately reported.
- Expand focused compatibility fixtures for Composer 2.11.4, ZIP and
  mbstring, archive extraction, PHPUnit, extension inventory, temporary cache
  capacity and persistence through runtime restart.

`zip` and `mbstring` remain optional managed PHP extensions. Laravel users may
need to select them in Vhostra's PHP extension controls. Composer uses
`ZipArchive` when `ext-zip` is available; standalone `unzip` and `7z` are not
required by this tested path. Vhostra does not support ad hoc Composer
self-update or bypass platform/security checks.

## Verification

- Focused native Linux ARM64/OpenLiteSpeed coverage: PHP 8.1–8.5. Each Site CLI
  reports Composer 2.11.4 and completes package installation/platform checks
  with managed ZIP and mbstring available in both web and CLI PHP.
- PHP 8.4 additionally creates/extracts a ZIP archive, exercises Unicode
  `mbstring`, runs one PHPUnit test with two assertions, checks at least
  100 MiB of Composer cache space, and confirms ZIP/mbstring persist through
  runtime stop/start.
- The original native ARM64 15-combination PHP/web-server matrix remains
  applicable to unchanged server paths and was not repeated for this
  maintenance candidate.
- Native x86_64, macOS and Windows runtime acceptance remains incomplete.
  Candidate distribution packaging is pending the approved non-publishing
  GitHub Actions workflow.

## Upgrade guidance

Review [the 1.1.9 upgrade guide](upgrade-v1.1.9.md). Preserve the prior
Vhostra configuration and database backups, require healthy MariaDB for
runtime reconciliation, and manually reselect any legacy container-only PHP
extensions that should remain enabled.
