# PHP extension synchronization compatibility matrix

## Scope and environment

This verification exercises Vhostra's disposable managed runtime, using synthetic
Sites and task-scoped Docker projects. It does not restart or edit another
Vhostra installation, persistent website, or database. The tested host was
Linux ARM64 with Docker's normal sandboxing and package-signature checks. Each
matrix process used an isolated temporary configuration root and unique ports;
the containers, networks, and test images were removed after each run.

The original matrix supported the published Vhostra 1.1.8 release. The focused
Composer/runtime maintenance changes are being prepared as Vhostra 1.1.9 and
remain unreleased until approval and workflow verification.

The relevant regression is whether an enabled extension is both available to
the selected web PHP SAPI and loaded by a newly created Site CLI container.
Composer and Artisan were executed from that Site CLI. Extension state is
generated for each PHP distribution; the test does not copy binaries between
LiteSpeed PHP and Remi CLI PHP.

Composer is a PHP application executed under the selected Site CLI runtime.
Composer-version/runtime compatibility, a project's PHP and extension platform
requirements, framework PHP constraints, dependency security advisories, and
application-specific behavior are separate checks. Passing
`composer check-platform-reqs` does not prove every Laravel/third-party
dependency supports that PHP version. No platform or advisory bypass was used.

## Results

| PHP | OpenLiteSpeed | Apache | Nginx | Composer / framework smoke |
| --- | --- | --- | --- | --- |
| 8.1 | Pass | Pass | Pass | Composer install and `check-platform-reqs` (full and `--no-dev`) passed against a synthetic production requirement set containing PHP, DOM, XML and XMLWriter; WP-CLI fixture passed. A compatible Laravel framework smoke was not available: current Composer security advisories block Laravel 10 resolution. No advisory bypass was used. |
| 8.2 | Pass | Pass | Pass | Composer platform checks and Laravel 12 `artisan --version` passed; WP-CLI fixture passed. |
| 8.3 | Pass | Pass | Pass | Prior isolated XML synchronization test passed Composer/XML platform checks. |
| 8.4 | Pass | Pass | Pass | Composer platform checks and Laravel 13 Artisan passed; WP-CLI fixture passed. Extended lifecycle and package checks also passed (see below). |
| 8.5 | Pass | Pass | Pass | Composer platform checks and Laravel 13 Artisan passed; WP-CLI fixture passed. |

For every listed web-server cell, the test queried the served web PHP module
state and ran a fresh Site CLI PHP probe for `dom`, `xml`, `xmlwriter`,
`xmlreader`, `SimpleXML`, and `libxml`; the enabled module states agreed. The
test also verified the runtime reported running after each switch and that
stop/start preserved XML state.

Composer full and production-only (`--no-dev`) platform checks were verified
for each of PHP 8.1–8.5 on native Linux ARM64. These checks establish
PHP/extension platform compatibility for the corresponding test dependency
set only. They do not mean each extension was installed and removed on every
PHP/server pair, nor do they certify framework compatibility or another host
architecture.

PHP 8.4 received the extended lifecycle run: XML package install, removal while
preserving core `libxml`, reinstall, disable, stop/start while disabled,
re-enable, full container recreation, and rollback/recovery after an injected
failure in a disposable candidate image. All passed. The package catalog also
reported and synchronized available `apcu`, `bcmath`, `gd`, `imagick`, `intl`,
`mbstring`, `soap`, and `zip` modules across the web and CLI SAPIs; ZIP was kept
installed for Composer archive extraction. The earlier PHP 8.3 lifecycle
covered XML and APCu. The catalog/install check for APCu, BCMath, GD, Imagick,
Intl, Mbstring, and SOAP also passed on PHP 8.1, 8.2, and 8.5; those seven
packages were available to both PHP distributions and loaded through web PHP
and Site CLI. ZIP was already installed and enabled in both contexts on those
builds.

On PHP 8.4/OpenLiteSpeed, MySQL (`mysqli` + `pdo_mysql`), OPcache, PDO SQLite,
and SQLite3 were loaded in web PHP and Site CLI. The inventory marked MySQL as
required/non-removable. With Redis and Memcached services disabled, their
packages were present in both PHP distributions but the modules were CLI-only;
the inventory identified them as dependency-managed and did not offer removal.
After enabling both isolated optional services, both modules loaded in web PHP
and Site CLI, both services passed health checks, and the inventory marked them
non-removable while in use. This reflects the optional-service lifecycle.
Redis/Memcached service-on behavior was directly exercised on PHP
8.4/OpenLiteSpeed; other PHP versions were checked for their base packages and
module catalogs on runtime creation, but not for a separate optional-service
activation run. The disabled-service inventory had incorrectly called those
packages removable even though the command correctly rejected removal. The
inventory now consistently marks Redis and Memcached dependency-managed and
non-removable regardless of service state; a regression assertion covers both
disabled-service entries.

The original PHP 8.1-to-8.2 chained matrix failure is now explained and
reproduced from its test sequence. After each PHP/server cell, the harness ran
`runtime.stop()` followed by `runtime.start(false)`. That intentionally starts
only the web runtime and leaves MariaDB stopped. The following PHP switch then
entered ordinary candidate validation, whose safety procedure creates and
checks a consistent isolated snapshot of the registered Sites and MariaDB
data. The snapshot operation correctly cannot run against a stopped database.
PHP 8.2 tested independently passed because its initial `runtime.start()` also
started MariaDB.

This is not a PHP extension defect or a database-data failure. It is a runtime
precondition that had an unclear, late error and was not documented by the
matrix harness. Ordinary PHP, web-server and PHP-extension candidate changes
now inspect the actual MariaDB state before creating a recovery tag, backup
directory or candidate project. If MariaDB is intentionally stopped, Vhostra
rejects the change with instructions to start it; it does not start MariaDB or
alter the active runtime, settings or data. `starting`, `unhealthy`, `failed`,
`unavailable` and `not-created` states also block candidate validation with a
state-specific recovery message. The user-facing settings transaction restores
the prior selected version after a rejected request. An explicitly confirmed
AlmaLinux/database migration remains a separate flow that captures and restores
the prior MariaDB running state.

The focused fixture is `test/php-stopped-database-transition-runtime.mjs`.
Synthetic Docker verification exercises PHP 8.1→8.2 while MariaDB is
healthy, verifies web and fresh Site CLI PHP plus XML modules, and checks a
synthetic row across the transition. It then stops MariaDB and verifies the
change is rejected before candidate creation, the database remains stopped,
and the previous runtime continues serving PHP 8.2. It restarts the synthetic
database, injects a candidate extension-validation failure, and verifies extension
selection/runtime rollback and preservation of the synthetic row. State-specific
gating for unhealthy/unavailable states is covered with unit fixtures; no live
unhealthy database was induced.

## Existing-installation upgrade behavior

Before this correction, the extension action installed packages or changed
INI files only inside the current running container; it did not save those
choices in the extension desired-state arrays in Vhostra settings. There is no
automatic discovery/migration of those container-only changes. An image rebuild
uses persisted desired state and may therefore omit an extension that was
installed only in the old container.

Before updating, users should record the PHP version/server and enabled
optional extensions shown by the current runtime, then back up Vhostra settings
and important Site files/databases. After updating, start the runtime, review
the PHP extension screen, and install each still-needed extension there. The
candidate image validates both web and fresh Site CLI modules before it is
promoted. For compatible Sites, run `vhostra composer check-platform-reqs` and
`vhostra composer check-platform-reqs --no-dev`; use
`vhostra php artisan --version` only for Laravel Sites. Check PHP extension
state from the PHP screen and run a harmless Site CLI module probe if needed. This change has no
database migration and does not alter Site roots or MariaDB data. On candidate
failure, the previous runtime and prior saved extension selection are restored.

## Release readiness

The extension synchronization correction has broad native ARM64 runtime and
automated coverage, but this report does not establish native x86_64, macOS or
Windows host-runtime compatibility. The amd64 emulation attempt did not reach a
PHP runtime because the isolated MariaDB image was ARM64 while Compose requested
amd64.

Ordinary runtime candidate changes require MariaDB to be healthy because Vhostra
validates a consistent isolated copy of registered Sites and database data
before replacing the active runtime. A deliberately stopped database is now a
documented precondition failure: Vhostra gives an actionable message before
candidate/recovery artifacts are created and leaves the selected runtime and
database untouched. Focused Docker coverage exercises the healthy 8.1→8.2 path,
the stopped-state rejection, and candidate failure rollback. Runtime changes
while MariaDB is stopped remain intentionally unsupported until MariaDB starts.

Existing-installation behavior is understood: container-only extension
changes are not auto-migrated. This remains a documented manual upgrade step
rather than an automatic data migration; see the 1.1.8 and 1.1.9 upgrade
guidance.

The focused Docker transition fixture and preflight unit test passed after the
correction. The full Vhostra suite now passes 217 tests; the production build
and `git diff --check` pass. A subsequent Site CLI acceptance workflow also
passed for candidate commit `83dbf51b7e38d81625e1253d2bece7e8c182a341`, using
PHP 8.4.28, Composer 2.11.3 and WP-CLI 3.0.1 through the managed Site runner.
It exercised Laravel/Artisan and a runtime switch with the saved XML
extension selection. The direct fresh-CLI XML module probes and Composer
full/production platform checks remain evidenced by the separate 15-combination
ARM64 matrix; that Site CLI workflow did not rerun those specific commands.
These results do not close native x86_64, Windows, or other platform
acceptance.

The earlier `persistent-controls-runtime.mjs` teardown refusal was a canonical
path alias mismatch: the ownership guard compared a realpathed managed root
with a lexically normalized temporary target. On macOS, `/var/folders/...` and
`/private/var/folders/...` can name the same directory. The ownership guard now
canonicalizes the target before checking strict containment, and still rejects
the managed root itself, a final-component symlink, files, and paths whose
canonical location is outside managed storage. Focused unit coverage protects
canonical alias acceptance and outside-path/symlink refusal. The fixture also
had an outdated expectation that a web-server candidate could proceed while
MariaDB was intentionally stopped, and it tried to restart the database after
the reset command had removed its generated Compose configuration. It now
verifies early rejection without starting MariaDB, restores the previous
selection, retries after an explicit healthy start, and regenerates Compose
between sequential synthetic resets. Its final run passed the Keep/Remove
confirmations, stopped-state preflight and healthy retry, and completed with
the original Docker container inventory restored; no test containers, networks
or temporary profiles remained. These were fixture/path canonicalization
issues; no runtime ownership guard was weakened.

## Architecture emulation limitation

An existing Docker probe had confirmed that a pinned AlmaLinux image can execute
under configured `linux/amd64` emulation on this ARM64 host. One Vhostra PHP 8.4
end-to-end emulation attempt stopped before the runtime image was launched:
the temporary MariaDB image built as `linux/arm64`, while Compose requested
`linux/amd64`. Docker reported an image/platform mismatch. This identifies a
limitation in the test harness/runtime image build platform selection, not a
PHP extension failure. The empty, uniquely labeled test network was verified
and removed. No identical retry was made. Native x86_64 and native macOS/Windows
acceptance remain outstanding.

## Conclusion and limitations

On the tested Linux ARM64 runtime, XML and the listed optional extension state
are synchronized between the served web SAPI and fresh Site CLI for PHP 8.1–8.5
and OpenLiteSpeed, Apache, and Nginx. PHP 8.1 Composer platform compatibility
was verified without resolving an insecure Laravel 10 dependency; the framework
smoke on that version is consequently limited to the synthetic Artisan
executable. The version matrix is test evidence, not native-platform
acceptance. Continue to run the relevant platform tests before packaging a
release.

## Composer and CLI maintenance verification for 1.1.9

After the original matrix, the focused 1.1.9 candidate verification ran on
native Linux ARM64 with OpenLiteSpeed for PHP 8.1, 8.2, 8.3, 8.4 and 8.5. All
five fresh Site CLI environments reported Composer 2.11.4, completed Composer
package installation and platform checks, and showed web/Site CLI ZIP and
mbstring module availability from the managed extension selections. This
focused check did not repeat Apache or Nginx configurations.

The PHP 8.4 fixture also created and extracted a real ZIP archive with
`ZipArchive`, verified Unicode case conversion using `mbstring`, ran one
PHPUnit test (two assertions), checked Composer cache capacity and confirmed
selected ZIP/mbstring state after runtime stop/start. Its Site CLI `/tmp` was a
512 MiB tmpfs with `noexec,nosuid,nodev`; the cache check required at least
100 MiB free. The test ran a Composer install in each of the five PHP versions.
For PHP 8.1 this establishes Composer/PHP compatibility only; Laravel 10
resolution remains subject to the documented security-advisory limitation.

The inventory correction now treats a module actually loaded by a SAPI as
installation evidence even when RPM package-name detection omits it. A focused
unit regression test covers APCu and the XML modules. It does not infer a
disabled installed extension from module loading; package inventory remains
the evidence for that state.

This is native ARM64 Docker evidence for OpenLiteSpeed and does not establish
native x86_64, macOS or Windows runtime acceptance. The complete original
15-combination PHP/server matrix was not repeated.

Automated fixture: `test/php-extension-compatibility.mjs`. The focused 1.1.9 matrix passed locally on 2026-12-14. The final candidate also passed the blank-tag package workflow ([run 49221579731](https://github.com/karunofficial96/vhostra/actions/runs/49221579731)) and isolated Site CLI acceptance ([run 49221579867](https://github.com/karunofficial96/vhostra/actions/runs/49221579867)); see the [candidate release notes](release-notes-v1.1.9.md) for artifact hashes and sizes.
