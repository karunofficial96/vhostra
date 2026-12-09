# Vhostra 1.1.5 engineering audit record

This record tracks verified work for the in-progress 1.1.5 release. It does not claim platform or runtime coverage that has not run in this cycle.

## Confirmed defects and fixes

| Finding | Severity | Resolution |
| --- | --- | --- |
| Site log files were forced to mode `0666`, exposing writable logs to every local account. Native Linux CI also failed when the unprivileged host process chmod'd container-owned logs. | High | Host creation now requests `0660`; the Linux container assigns the host primary group to managed log paths and grants web/PHP worker accounts supplementary membership. Container normalization is restricted to UUID Site log directories and regular access/error log files. |
| Linux Docker-created CA and MariaDB files could not be removed by the unprivileged host process. | High | Pass a numeric host identity on POSIX hosts (Linux/macOS) and use the container's root group fallback for Windows Docker Desktop, whose ownership is governed by Windows ACLs. The runtime returns certificate ownership to the POSIX host while preserving generated key/directory modes. Cleanup uses a no-network temporary container and only an exact in-profile directory after its writer is stopped and ownership labels are validated. |
| General Reset enumerated retained MariaDB migration generations as deletion targets. | High | Reset now removes only the active MariaDB data path; a regression test proves a synthetic retained generation survives. |
| The managed phpMyAdmin account retained global `GRANT OPTION` across provisioning. | Moderate | Provisioning explicitly revokes `GRANT OPTION` before applying the account's existing global administration grants. The account remains a local development database administrator; internal-schema isolation is not provided by MariaDB's additive grants and remains a documented security limitation. |
| Windows command spawning used vulnerable `cross-spawn` 7.0.6; Vite was locked to 6.4.3; Electron was locked to 44.4.5. | High | The lockfile now resolves cross-spawn 7.1.2, Vite 6.4.6 and Electron 44.12.2. A tar override resolves 8.1.5 to remove a high severity advisory. The production build and tests passed with the refreshed lockfile. |
| `npm run lint` referenced ESLint, which is not a project dependency and has no project configuration. | Low | `lint` now invokes the configured TypeScript typecheck; no linter dependency was added. |

## Security and privacy

- `npm audit` for the locked development dependency tree reported 11 moderate advisories, all in build/package tooling (`@electron/asar`, `electron-builder` and transitive `glob`, `minimatch`, `rimraf`, `temp`). Their available audit fixes require major-version package changes. `npm audit --omit=dev` reported zero production dependency advisories. No high or critical advisory remained in the lockfile audit after the compatible updates and tar override.
- Electron context isolation, renderer sandboxing, preload bridge, IPC validators, external URL handling, local-only service binds, backup validation, credential redaction, and update checksum/signature paths remain covered by existing repository tests and implementation. A fresh independent security penetration test was not performed in this cycle.
- No telemetry, analytics, tracking, diagnostics upload, external crash reporting, or privacy-related data collection was added. Existing network use remains for update checks and user-requested runtime/package downloads.
- CA private key mode remains `0600`; CA version directories remain `0700`. No website document-root ownership or permissions are changed by the Linux ownership repair.
- phpMyAdmin still has broad local database administration rights, including access to internal schemas; removing `GRANT OPTION` prevents onward delegation but does not provide an explicit deny mechanism for MariaDB system schemas. This is an acknowledged limitation requiring a separate isolation design before claiming system-schema protection.

## Verification completed in this cycle

- `npm ci --ignore-scripts` installed the lockfile and reported 11 moderate development-tool advisories.
- Production build passed using Vite 6.4.6.
- Full `npm test` passed 205/205 after the permission and Reset regression assertions were added. A subsequent focused build and 32 store/MariaDB/GUI-harness tests passed after exact mount validation was added to cleanup.
- Focused store, MariaDB layout/ownership source assertions, GUI harness and `npm run lint`/TypeScript checks passed after the last targeted build.
- Prior application-wide scrolling/focus changes remain in the working tree and were Electron GUI-verified in the preceding development cycle. Linux native permission assertions have been added to the isolated Electron acceptance harness but have not yet run on a native Linux host.
- The latest failed Linux GUI workflow exposed the `EPERM`/`EACCES` cases above. The fix is awaiting a fresh targeted GitHub Actions run.

## Not verified yet

- Native Linux Docker ownership, log writes by each server/PHP worker, MariaDB recovery cleanup, certificate cleanup, runtime migration and rollback after this patch. These await the targeted Linux Electron GUI workflow.
- macOS/Windows GUI acceptance with Electron 44.12.2, actual installations on Windows/Linux, and the six-platform installer matrix.
- A full new pass through every app screen/workflow, every PHP version/extension combination, WordPress plugins/media/Redis object cache, Laravel application workflows, and all runtime failure modes.
- Comparable before/after CPU, memory, image disk, container start and runtime replacement measurements. The production renderer output from this build is recorded in the build log; no performance change is claimed.
- 1.1.5 publication, checksums, update discovery and physical install verification.
