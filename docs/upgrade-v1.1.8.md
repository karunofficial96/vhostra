# Vhostra 1.1.8 existing-installation upgrade procedure

Vhostra 1.1.8 is published and installed on the local development machine.
This procedure is guidance for a controlled upgrade of an existing installation;
it does not authorize or perform an upgrade. Obtain installers and checksums
from the official [Vhostra 1.1.8 GitHub release](https://github.com/karunofficial96/vhostra/releases/tag/v1.1.8).
The release assets and checksums are recorded in [the v1.1.8 release notes](release-notes-v1.1.8.md). Windows packages are unsigned; macOS packages are ad hoc
signed and unnotarized. Native runtime acceptance across all operating systems
and architectures is incomplete.

For the proposed Composer and Site CLI maintenance correction, see the
[unpublished 1.1.9 upgrade guide](upgrade-v1.1.9.md). Do not use a candidate
installer before the official 1.1.9 release is approved and published.

### Composer and extension prerequisites

The published 1.1.8 runtime bundles Composer 2.11.3. Composer 2.11.4 fixes
the subsequently published GHSA-9hpw-685q-356f; this bundled tool update is a
Vhostra runtime-image correction and is not available through `composer
self-update` because the Phar is immutable. Do not bypass Composer security
or platform checks while awaiting an updated Vhostra image.

The managed PHP extension catalog supports both `zip` and `mbstring` for
PHP 8.4. Select/install both through Vhostra before running a Laravel Composer
install or update. ZIP supplies Composer's PHP archive extractor; the 1.1.8
image does not include standalone `unzip` or `7z`. The verification-key warning
concerns Composer self-update trust keys in the ephemeral Site CLI home; it
does not invalidate the checksum-verified bundled Phar, and self-update is not
a supported way to upgrade Vhostra's Composer.

Site CLI containers provide a bounded writable `/tmp` for Composer's cache and
temporary extraction files. The 1.1.8 runner's 96 MiB tmpfs can trigger
Composer's less-than-100-MiB warning; this is a runner sizing issue, not host
disk or inode exhaustion.

## Before replacing the application

1. In Vhostra, record the selected PHP version and web server, the enabled and
   disabled optional PHP extensions, and the Redis/Memcached service choices.
   Save a local screenshot or written list. Also record every registered Site's
   name, hostname, document root, framework and database association using
   **Sites** or `vhostra sites list`. Keep this record private because it can
   contain local paths and site names.
2. Inspect the current PHP extension screen and record packages/modules that
   are installed and enabled in the running container, even if they are not in
   the saved extension selection. Before the desired-state correction, the
   extension screen could change only the running container. Vhostra cannot
   reliably distinguish those ad hoc package/INI changes from user intent.
   There is no automatic migration of those container-only choices.
3. With MariaDB healthy, create Vhostra's **Settings → Export Full Backup**.
   Keep the manifest and its private sibling folder together in a restricted,
   encrypted location. The full backup contains sensitive database/account
   backup material. A configuration-only export does not include database
   contents, website files, secrets, or private keys.
4. Independently back up each external Site document root and any files stored
   outside Vhostra-managed storage. Preserve required file ownership and
   permissions. Verify the copies before proceeding.
5. Record the active Vhostra configuration root from **Settings**. For an
   additional cold recovery copy, gracefully stop Vhostra services, verify the
   web runtime and MariaDB are stopped, then copy the configuration root and
   persistent data to a restricted location. Never copy a live MariaDB data
   directory as a substitute for a logical backup. Restart services only
   after the copy is complete and verified.
6. Before any runtime reconciliation, start MariaDB from **Services** and wait
   until its status is healthy. The candidate validation flow requires a
   consistent isolated database snapshot. Vhostra must not start a database
   that the user intentionally left stopped.

## Install and reconcile

1. Obtain the approved Vhostra 1.1.8 installer for the operating system and
   architecture from the official GitHub release. Verify its SHA-256 against
   that release's `SHA256SUMS`. Close the Vhostra application normally; do not
   delete its profile, Sites, Docker resources, or databases.
2. Replace the application using the platform's normal installer procedure.
   Start Vhostra and confirm that the prior settings, Sites, document roots,
   and databases are still present. The update does not require a database
   migration.
3. Start Services with MariaDB healthy. Runtime image reconciliation uses the
   saved desired extension selection and validates the selected web PHP, a
   fresh Site CLI PHP, and runtime health before promotion. If validation
   fails, Vhostra should retain/recover the previous working runtime and saved
   selection; keep the independent backup until verification is complete.
4. Open the PHP extension screen and reselect/install each previously recorded
   optional extension that is still needed, including packages that existed
   only inside the old container. Wait for each candidate reconciliation to
   complete and confirm the inventory reports both web and Site CLI module
   availability. The XML package group supplies DOM, XML, XMLWriter, XMLReader
   and SimpleXML. For Laravel Composer operations, also select `zip` and
   `mbstring`. Do not copy PHP extension binaries between distributions or
   bypass Composer platform checks.
5. Verify the selected PHP version, web server, enabled extension list, and
   MariaDB/optional-service health. Open representative registered Sites and
   check their expected local routes and database connectivity.

## GoMarket PHP 8.4 / OpenLiteSpeed check

For `gomarket.test`, confirm PHP **8.4**, **OpenLiteSpeed**, and the XML
extension group are selected. In the PHP inventory, verify that DOM, XML,
XMLWriter, XMLReader and SimpleXML are enabled in both web PHP and Site CLI.
Then, from the registered GoMarket project root, run:

```sh
vhostra php --version
vhostra php -r 'echo json_encode([extension_loaded("dom"), extension_loaded("xml"), extension_loaded("xmlwriter"), extension_loaded("xmlreader"), extension_loaded("SimpleXML"), extension_loaded("libxml")]);'
vhostra composer check-platform-reqs
vhostra composer check-platform-reqs --no-dev
```

The CLI probe verifies the selected Site CLI runtime. Confirm the web runtime
separately in the Vhostra PHP inventory and through the application in a
browser. Composer platform checks verify the installed dependency set's PHP
and extension requirements; they do not prove framework, security-advisory,
or application compatibility. Do not use `--ignore-platform-reqs`.

## Recovery

- If candidate reconciliation fails, preserve the error details and leave the
  backup intact. Vhostra's candidate recovery is responsible for restoring the
  previous runtime and extension settings; do not manually remove containers,
  images, or volumes.
- If the desktop application itself cannot be used, reinstall the previous
  official Vhostra version without deleting its profile. Do not reset Vhostra.
- Restore configuration or database backups only when needed, through the
  documented restore workflow and after reviewing its target. Avoid restoring
  over newer data without a separate verified backup.
- Never use `docker system prune`, remove managed volumes, or copy a live
  database directory as an improvised rollback.

This procedure has not been executed on the active Vhostra installation.
