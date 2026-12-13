# Vhostra 1.1.7 — Docker Compose Compatibility Fix

**Published:** 2026-12-09. This release is available at [GitHub Releases](https://github.com/karunofficial96/vhostra/releases/tag/v1.1.7).

Vhostra 1.1.7 fixes a Docker Compose compatibility issue that could prevent the runtime from starting on macOS when the host supplementary group ID was emitted as a YAML number.

## Stability and compatibility

- Serialize supplementary group IDs as strings in generated runtime Compose files, preserving the detected host group ID and existing file ownership strategy.
- Regenerate the managed runtime configuration when Services are next started or applied. Existing AlmaLinux profiles do not need another database migration.
- Report invalid Docker Compose configuration separately from an unavailable Docker daemon, with guidance to regenerate Vhostra's managed configuration.
- Keep MariaDB Compose configuration and existing website, database, certificate, and file permission protections unchanged.

## Published verification

- The production build and all 210 automated tests passed.
- Reproduced the original macOS host GID 20 decoding error and validated generated runtime and MariaDB Compose files with `docker compose config --quiet` for macOS, Linux, and Windows host identity settings.
- Docker-backed runtime checks exercised OpenLiteSpeed, Apache, Nginx, MariaDB, Redis, and Memcached, including service start, stop, restart, health, and routing.
- Docker-backed external PHP, Composer, and WP-CLI acceptance was run separately; see the verification workflow linked with this release.
- The release workflow verified installers and SHA-256 checksums for Windows, macOS, and Linux on x64 and ARM64.

## Downloads

Choose the installer for your operating system and processor architecture from the Assets section below. Verify the downloaded installer against `SHA256SUMS` from this release.

macOS packages remain ad hoc signed and are not notarized. Windows packages remain unsigned.
