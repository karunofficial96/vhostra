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
  The non-publishing packaging workflow completed successfully for commit
  `23174c84f8ae833c1cfa4327073ca6b28a90db3e` (run [49221579731](https://github.com/karunofficial96/vhostra/actions/runs/49221579731)); the isolated Site CLI acceptance passed in [run 49221579867](https://github.com/karunofficial96/vhostra/actions/runs/49221579867).

## Upgrade guidance

Review [the 1.1.9 upgrade guide](upgrade-v1.1.9.md). Preserve the prior
Vhostra configuration and database backups, require healthy MariaDB for
runtime reconciliation, and manually reselect any legacy container-only PHP
extensions that should remain enabled.

## Non-publishing candidate artifact verification

The verified artifact came from the workflow above with a blank tag and
`publish=false`. Its `release-manifest.json` and `SHA256SUMS` contained exactly
ten installers. The aggregate artifact was downloaded to an isolated remote
verification sandbox; each installer was streamed through SHA-256 and matched
against both files. These are candidate artifact checksums, not published
release assets. Sizes are bytes.

| Installer | Size | SHA-256 |
| --- | ---: | --- |
| `Vhostra-1.1.9-linux-aarch64.rpm` | 89,145,213 | `e8bb4421d9b6a9b33d30c65f870d0b357e50afecf57dc6d0e873e9c97def4e89` |
| `Vhostra-1.1.9-linux-amd64.deb` | 104,690,796 | `eea669fb87acfbee857ca0d9a8e3bbb028fa1cce76a235ce73f8c30ae43e1341` |
| `Vhostra-1.1.9-linux-arm64.AppImage` | 133,626,280 | `2faa6f5e80d29530b4cebeb2c7411e20416660dd4867407783dfd2f1a46ec7d8` |
| `Vhostra-1.1.9-linux-arm64.deb` | 99,806,880 | `101b385c3511ebde66b10811077af3d58b2507d8b298d9e279bb879b330e95e3` |
| `Vhostra-1.1.9-linux-x86_64.AppImage` | 132,471,179 | `8adbb3add7a76b00dc7fe30cf62c7c8a6ee14bf0033863e59f7bb41c1ccad212` |
| `Vhostra-1.1.9-linux-x86_64.rpm` | 93,919,105 | `26a361fd720c922523b1fd35cf35ad14c9eb042bdf72eda754cc4c887e26fcd8` |
| `Vhostra-1.1.9-macos-arm64.dmg` | 137,399,651 | `c97e35e6ccc488b520a9b8a43dfd27871f2fd5659cb402a4dfc2a87d5e694e58` |
| `Vhostra-1.1.9-macos-x64.dmg` | 144,521,351 | `617159d27b8ea2c7b8361dc064a55e4ac6b4a92bb07f86c4e7c62385002592e5` |
| `Vhostra-1.1.9-windows-arm64.exe` | 121,450,508 | `cbc851a290336c8bbe26e9997948160246f0a093a0a2f60af7332a0bd3e3b6d5` |
| `Vhostra-1.1.9-windows-x64.exe` | 127,099,611 | `061d371bd3fe719da60611673d94b3cff4f99fb7e9644742b27f28bcf0d1a609` |

The first Linux x64 packaging attempt was blocked before package validation
when the hosted Ubuntu runner received HTTP 403 from its preconfigured
Microsoft APT feed during `apt-get update`. A single failed-job rerun succeeded,
including the package build, inspection, CLI smoke test and artifact upload.
No workflow security checks or package validation were skipped.
