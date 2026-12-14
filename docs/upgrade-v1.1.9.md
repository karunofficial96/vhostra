# Vhostra 1.1.9 existing-installation upgrade guide

This guide is for upgrading an existing Vhostra 1.1.8 installation after the
1.1.9 release is approved and published. **Vhostra 1.1.9 is currently an
unpublished candidate.** Wait for the official release and use its published
installer checksums; do not install candidate artifacts.

## Before upgrading

1. Record the selected PHP version, web server, enabled/disabled extensions,
   Redis/Memcached choices, registered Sites, document roots and database
   associations. Keep local paths and Site details private.
2. Confirm MariaDB is healthy. Use Vhostra's full backup export and verify the
   backup files in restricted storage. Back up external Site document roots
   separately; do not copy a live MariaDB data directory.
3. Record extensions currently loaded by web PHP and Site CLI, including
   modules installed only inside the previous runtime image. Such legacy
   container-only selections cannot be reliably inferred or auto-migrated.
4. Verify the official 1.1.9 installer SHA-256 against that release's
   `SHA256SUMS` before opening it. Follow the normal platform installer and
   operating-system security prompts. Do not disable Gatekeeper or other OS
   protections.

## Install and reconcile

1. Close Vhostra normally, install the official 1.1.9 package, and reopen it.
   Confirm that settings, registered Sites, document roots and databases are
   still present before runtime changes.
2. Ensure MariaDB is healthy before changing PHP, web server or extension
   selections. Vhostra validates an isolated candidate before promotion and
   retains rollback safeguards. Do not manually alter runtime container
   packages or remove containers/volumes if validation fails.
3. Reconcile recorded legacy extensions with the PHP extension manager. For
   Laravel Composer work, select `zip` and `mbstring` as needed, and verify
   their availability in web PHP and a fresh Site CLI container. XML remains
   a managed group supplying DOM, XML, XMLWriter, XMLReader and SimpleXML.
4. Run `composer --version`, `composer validate`, and the project's normal
   `composer check-platform-reqs` and `composer check-platform-reqs --no-dev`
   commands from the registered Site root. Composer must report 2.11.4. Do not
   use `--ignore-platform-reqs`, `composer self-update`, or another in-container
   package-install workaround to alter Vhostra's bundled Composer.
5. Verify representative Site pages and database access. Keep backups until
   the runtime, Sites, and extension state are confirmed.

The 512 MiB Site CLI `/tmp` tmpfs is an upper capacity limit, not a reservation.
It is ephemeral; cache and extraction files in that mount disappear with each
short-lived CLI container. Persistent Composer project files remain within the
selected Site document root as expected.

## Recovery

- If candidate runtime validation fails, preserve Vhostra diagnostics and use
  its built-in rollback. Do not delete managed Docker resources manually.
- If the desktop application cannot be used, reinstall the previous official
  Vhostra version without deleting its user profile, Sites, certificates,
  databases or Docker volumes.
- Restore backups only through the documented restore workflow after
  confirming the restore target. Never use `docker system prune` or overwrite
  newer data as an improvised rollback.

Windows installers remain unsigned; macOS packages remain ad hoc signed and
unnotarized. Native runtime acceptance outside Linux ARM64 remains incomplete.
