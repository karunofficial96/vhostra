# Vhostra 1.1.8 — PHP extension synchronization

**Prepared for release approval; not published.** Package and lockfile metadata
are set to 1.1.8. GitHub confirms that 1.1.7 was published on 2026-12-09. No
1.1.8 tag or release has been created. Candidate package artifacts were built
and verified by a non-publishing workflow and remain workflow artifacts.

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

- The production build passed; all 217 automated tests passed; `git diff --check` passed.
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
- Non-publishing GitHub Actions run [49156714832](https://github.com/karunofficial96/vhostra/actions/runs/49156714832)
  succeeded for candidate commit `83dbf51b7e38d81625e1253d2bece7e8c182a341`.
  It built and inspected all ten distribution packages. The separate Site CLI
  acceptance run [49159164204](https://github.com/karunofficial96/vhostra/actions/runs/49159164204)
  also succeeded on that commit, exercising PHP 8.4.28, Composer 2.11.3,
  WP-CLI 3.0.1, Laravel/Artisan, and runtime switching with the saved XML
  extension selection. Direct fresh-CLI XML module probes and Composer
  full/production platform checks are supported by the separate 15-combination
  ARM64 matrix; they were not rerun by the Site CLI acceptance job.
- The aggregate verified artifact contained exactly the ten installers below,
  `release-manifest.json`, and `SHA256SUMS`. Each installer was streamed from
  the workflow artifact and its SHA-256 was independently recomputed against
  both manifest/checksum entries. These are installer-member sizes and hashes,
  not the enclosing GitHub artifact ZIP checksum. The enclosing
  `verified-vhostra-release.zip` was 1,181,275,790 bytes with SHA-256
  `619afd467966de9f3bf661ef663a2712b37dc1d5689a4116ea2c202f0ee1e9e2`.

| Verified installer | Bytes | SHA-256 |
| --- | ---: | --- |
| `Vhostra-1.1.8-linux-aarch64.rpm` | 89,127,561 | `c5558c7e3fee2b9a10bd591b4cf378e33373556264e03ff668fc29a5b997a935` |
| `Vhostra-1.1.8-linux-amd64.deb` | 104,691,100 | `49351cf7c945c9f05b6797a487ce008446ee7793be0be790dc554a6e701c0ef4` |
| `Vhostra-1.1.8-linux-arm64.AppImage` | 133,626,348 | `659c179e902c67a76b81db3282b875773818fab3219964fe50793f6d5650ac43` |
| `Vhostra-1.1.8-linux-arm64.deb` | 99,807,340 | `a9ee1eb599041e36f474ccb09d402851cf075f341a38edea0d9d322c4bc6d3b5` |
| `Vhostra-1.1.8-linux-x86_64.AppImage` | 132,471,210 | `dd6818cac07d0550a595e81dfef002d5809df6e8107ab9f0499fecad4a28d2c7` |
| `Vhostra-1.1.8-linux-x86_64.rpm` | 93,910,921 | `c5d1412b32f3e118df5c3e3f146401f656c1ce86c94d456047a700c6744fd2d2` |
| `Vhostra-1.1.8-macos-arm64.dmg` | 137,399,599 | `395a5850741e2e56f29c05c618cacf331cbcb6bca5e5204dbc2f001f603a18c6` |
| `Vhostra-1.1.8-macos-x64.dmg` | 144,521,552 | `8855b498f8c12f4d8c39f5cba62026d58034d473b47e94ae990995bd40cb4e53` |
| `Vhostra-1.1.8-windows-arm64.exe` | 121,451,303 | `71422aa1b470dd384abc15bcb2f6acb218a43ab5cea6dee0b28a258c83daf4e1` |
| `Vhostra-1.1.8-windows-x64.exe` | 127,100,233 | `3f6db090c498be270df46d4d322d54ce624ae1176ced92788105a89a48f7b` |

- The previous Apache localhost health-check failure was not reproduced in the
  later workflow, so its root cause remains unknown. GitHub Actions emitted a
  non-blocking Node 20 action compatibility warning; no workflow dependency
  upgrades were made for it.
- Windows installers are unsigned. macOS packages are ad hoc signed and
  unnotarized. Do not bypass Gatekeeper or other operating-system security
  controls. Packaging and archive inspection do not establish native runtime
  acceptance across all operating systems and architectures; that coverage is
  still incomplete.
- The package inventory and configured packaging allowlist were reviewed for
  unintended development files, local databases, private configuration and
  credentials; none were found in the ten installers.

Native x86_64, macOS and Windows runtime acceptance remain outstanding, as do
the documented PHP 8.1 framework advisory limitations and final release
approval. No merge, tag or publication has occurred. The verified candidate
remains on `fix/compose-group-add-string` at commit
`83dbf51b7e38d81625e1253d2bece7e8c182a341`.
