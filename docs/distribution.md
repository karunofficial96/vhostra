# Vhostra distribution

`package.json` is the version source; `package-lock.json` carries the matching root package version. Vhostra 1.1.8 is the latest published stable release. Version 1.1.9 is prepared for approval and has not been tagged or published. See the [v1.1.8 release notes](release-notes-v1.1.8.md) for published artifact details and the [v1.1.9 candidate notes](release-notes-v1.1.9.md) for the maintenance scope and verification status. The [installation guide](install.md) describes published packages. The [v1.0.9 upgrade test](v1.0.9-upgrade-test.md) remains a historical test procedure for upgrading from v1.0.8.

The manual [Package and release Vhostra](../.github/workflows/package-native.yml) workflow can verify a branch with a blank `tag` and `publish=false`. It builds on native macOS, Windows and Linux x64/ARM64 runners, runs platform packaging checks, merges exactly ten installer artifacts, and generates and verifies `SHA256SUMS` and `release-manifest.json`. A tagged run checks that `v<package-version>` exists and matches the package version. Only a separate tagged run with `publish=true` can invoke the GitHub release job. Normal pushes do not publish anything. For 1.1.9, the blank-tag, non-publishing candidate workflow passed on commit `23174c84f8ae833c1cfa4327073ca6b28a90db3e` ([packaging run](https://github.com/karunofficial96/vhostra/actions/runs/49221579731)); the Site CLI acceptance also passed ([run](https://github.com/karunofficial96/vhostra/actions/runs/49221579867)). The candidate manifest and checksums are recorded in the [1.1.9 notes](release-notes-v1.1.9.md). The release remains unpublished; release approval, a matching tag and a separate publication authorization are still required.

| Package | Native runner | Packaged CLI |
| --- | --- | --- |
| `Vhostra-<version>-windows-x64.exe` | Windows x64 | Installed `vhostra.cmd`; per-user PATH |
| `Vhostra-<version>-windows-arm64.exe` | Windows ARM64 | Same |
| `Vhostra-<version>-macos-arm64.dmg` | macOS Apple Silicon | `Vhostra.app/Contents/Resources/bin/vhostra` |
| `Vhostra-<version>-macos-x64.dmg` | macOS Intel | Same |
| `Vhostra-<version>-linux-x86_64.rpm` | Linux x64 | Package-owned `/usr/bin/vhostra` link |
| `Vhostra-<version>-linux-aarch64.rpm` | Linux ARM64 | Same |
| `Vhostra-<version>-linux-amd64.deb` | Linux x64 | Same |
| `Vhostra-<version>-linux-arm64.deb` | Linux ARM64 | Same |
| `Vhostra-<version>-linux-x86_64.AppImage` | Linux x64 | Optional `~/.local/bin/vhostra` wrapper |
| `Vhostra-<version>-linux-arm64.AppImage` | Linux ARM64 | Same |

Windows NSIS installs per user, edits only the user PATH, records ownership when it adds an entry, and removes only its owned entry on uninstall. Reinstall does not duplicate the entry. `deleteAppDataOnUninstall` is false. A new terminal is needed to inherit the PATH change.

The macOS apps use consistent ad hoc bundle signing, including Electron frameworks. They are not Developer ID signed or notarized; Gatekeeper can still reject downloaded apps. Vhostra's optional **Install CLI** action may request normal macOS approval to create `/usr/local/bin/vhostra`. It does not edit shell profiles. Finder removal cannot run an uninstall hook; use **Remove CLI** before moving the app to Trash if the CLI link was installed.

DEB/RPM packages install desktop integration and an owned `/usr/bin/vhostra` link. Their hooks preserve any unrelated command at that path. The AppImage is portable; its About screen can add a wrapper in `~/.local/bin` only when that directory is already on PATH. Package removal does not delete the Vhostra user profile, Sites, document roots, databases, certificates, backups, or Docker data. Docker remains a separate prerequisite for starting managed services and is never silently installed or pruned by Vhostra.

Windows packages are unsigned and may trigger SmartScreen warnings. CI checks are automated runner tests, not physical-device acceptance. RPM installation on an RPM-based system, native Intel Mac installation, physical Windows/Linux installation, Linux GUI launch and AppImage desktop integration remain separate acceptance items. The [v1.0.7 installer audit](installer-audit-v1.0.7.md) records the defect diagnosis and the verified fix without changing that historical release.
