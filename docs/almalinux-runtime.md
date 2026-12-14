# AlmaLinux 10 runtime migration

Vhostra's managed application runtime uses the pinned AlmaLinux 10.3 minimal
multi-architecture image in `runtime-image/Dockerfile`. DNF is configured with
`fastestmirror=True`, `max_parallel_downloads=10`, and package signature checks
enabled. AlmaLinux, EPEL/CRB and LiteSpeed repositories use HTTPS and signature
verification. Remi's Enterprise Linux 10 repository supplies genuine Redis
through its `redis:remi-8.0` module stream. Vhostra currently pins Redis
`8.0.6-1.module_redis.8.0.el10.remi`; weak dependencies are disabled, and Redis
is not replaced by Valkey.

Redis RPMs are available for ARM64 and x86_64. The x86_64 package contains
x86-64-v3 instructions, so the application checks host CPU flags before
building/replacing an x86_64 runtime and rejects x86-64-v2-only hosts. It does
not silently fall back to source builds or another Redis implementation.

Migration from the previous runtime requires explicit confirmation. Vhostra
keeps a recovery image and local, permission-restricted MariaDB logical backup.
It validates a restore in a candidate project with its own database network,
data directory and ports before runtime promotion. Site document roots are
copied into the candidate. Candidate validation cannot attach to the production
MariaDB network or data directory. Recovery material remains local after a
successful migration for user review/removal. Redis configuration and its
known configured persistence directory are copied into host-backed storage;
unsupported external ACL/include files or ambiguous/relative persistence paths
cause migration to stop before promotion.

The independent MariaDB image also uses AlmaLinux 10.3 and has a separate,
explicit isolated logical migration. See [AlmaLinux MariaDB runtime](almalinux-mariadb.md)
for backup, restore, cutover, recovery and supported series details. The old
raw data directory and local recovery material are retained; old and new
MariaDB processes never share a writable data directory.

## PHP extension image state

Optional PHP extensions are desired-state inputs to the runtime image, not
mutations applied only to a running container. Vhostra installs the matching
package for the selected web PHP distribution and Remi CLI distribution during
image construction. The entrypoint enables or disables each package's own INI
files in both trees; binaries are never copied between distributions. The
selected extension list participates in the image identity, so a fresh Site
CLI container receives the same package and module state without installing
anything at command time.

The PHP UI reports saved intent, package presence and effective web/CLI module
availability separately. Candidate runtime validation checks the selected web
PHP response and invokes PHP through the Site CLI wrapper before promotion.
Install, enable, disable and removal use the existing recovery transaction;
validation failure restores the prior configuration and runtime. A saved
selection is reevaluated when PHP/server settings change, during runtime
recreation and when an application upgrade regenerates the image. Before this
desired-state correction, extension actions installed packages or changed INI
files only in the running container; they did not persist the selection in
Vhostra settings. Those container-only changes are not automatically migrated
and may disappear when a new immutable image is built. Existing users should
record the enabled optional extensions before upgrading, then select/install
the ones still needed in the PHP screen after the update. The saved selection
is then reconciled and validated against both web PHP and a fresh Site CLI.
Package repositories and binary availability remain platform specific; images are built for the host architecture, and an unavailable
matching package causes safe candidate failure rather than a cross-SAPI binary
substitution. The build records reverse RPM dependencies for the optional
extension catalog; the UI and command layer reject removal while an installed
runtime or another installed package requires that RPM. Such packages may
still be disabled when their module INIs are independently toggleable. XML
tracks DOM, XML, XMLWriter, XMLReader and SimpleXML as a group while leaving
the core `libxml` module enabled. Candidate validation temporarily copies the registered Site
roots and a logical database snapshot using the established recovery flow, so
allow additional local disk space and validation time.

Ordinary PHP, web-server, and PHP extension candidate changes also validate a
consistent isolated database snapshot. MariaDB must be healthy for those
changes. If it is intentionally stopped, Vhostra fails before candidate or
recovery artifacts are created and leaves the database stopped and the current
runtime available; start MariaDB in Services before retrying. An unhealthy,
unavailable, or not-yet-created database produces an actionable preflight
message. This ordinary-change preflight is separate from the confirmed
AlmaLinux migration transaction, which records and restores the source
database's original running state.

The [PHP extension compatibility matrix](php-extension-compatibility-matrix.md)
records isolated Linux ARM64 checks for PHP 8.1–8.5 across OpenLiteSpeed,
Apache, and Nginx, including web-SAPI/fresh-Site-CLI XML parity and PHP 8.4's
extension lifecycle. It documents the PHP 8.1 Laravel advisory limitation and
an incomplete amd64-emulation attempt; neither is represented as a pass.

## Local HTTPS status

The current development implementation creates a per-installation local CA
and a 90-day SAN certificate for configured local Site hostnames. Private keys
are stored under Vhostra's local certificate directory with restrictive file
permissions. HTTPS can be enabled per Site and is generated for OpenLiteSpeed,
Apache and Nginx. At runtime start, certificates are checked and renewed when
they have 30 days or less remaining; new certificates are staged and validated
before an atomic active-certificate switch. Failed renewal retains the prior
certificate. The Site panel exposes certificate status, renewal, explicit local
CA rotation, and native device trust actions on macOS, Windows and Linux. CA
rotation requires confirmation, stages and validates a new CA, atomically
switches the versioned CA identity, renews the server certificate, and retains
the prior public root so only that root can be removed from the device trust
store. If the prior root was trusted, Vhostra requests its removal and
installation of the new root after rotation; a platform authorization prompt
may appear. CA rotation is user initiated rather than a background process.

Development verification passed for HTTPS, PHP, permalink routing, manual
renewal, and optional HTTP-to-HTTPS redirects in isolated containers for all
three web servers. Redirects use each Site's canonical hostname and configured
HTTPS port, preserve paths and queries, and are only generated for a Site with
HTTPS enabled and a valid certificate. On macOS, the Vhostra consent flow added
an isolated test CA to the current-user login keychain, confirmed its exact
fingerprint as trusted, then removed that same root and confirmed it was absent.
Windows and Linux native trust installation/removal still need platform
acceptance. Browsers with independent certificate stores may need a separate
browser-specific trust step. Do not interpret this as a release-ready
cross-platform trust workflow. Never bypass certificate validation or remove
operating-system protections to make a local certificate appear trusted.

## Framework tooling status

The 1.1.9 candidate runtime includes selectable PHP CLI packages, Composer 2.11.4 and WP-CLI
3.0.1. Composer is pinned to the official SHA-256 published for its PHAR;
WP-CLI is verified against its release signature and pinned maintainer-key
fingerprint. `wp`, `composer` and PHP use the Site's selected PHP version.
The Site command line runs only after explicit user submission in a short-lived,
resource-limited container mounted to that Site's document root and running as
its non-root file owner. WordPress detection checks local core files only. The
runner can reach the configured MariaDB network and normal network egress for
explicit Composer or WP-CLI commands; Vhostra does not run package or Site
commands automatically. Commands can modify the selected Site, so keep a
separate backup before destructive work. The runner does not mount other Site
roots. Isolated integration verification exercised signed WP-CLI commands,
Composer, MariaDB access, PHP/server switching, a Laravel install/migration and
route serving. Windows file-owner mapping and the full command workflow still
need native platform acceptance testing.

Laravel Sites can use an existing project root, selected PHP CLI, Composer,
database connection, configured rewrites and local HTTPS. When Vhostra finds
the Laravel `artisan`, `vendor/autoload.php` and `public/index.php` markers, it
mounts the project root and serves its `public/` directory while keeping the
command line at the project root. A command runner is not a persistent
interactive PTY: each submitted command gets a new temporary container.
Application-specific HTTPS proxy handling, framework-specific deployment
tasks and unverified PHP extension requirements remain the Site owner's
responsibility. Vhostra does not bundle Node/npm; Tailwind or Vite asset
compilation must use a separate Node installation, and Vhostra can serve the
resulting static build output.

Repository package versions need deliberate review when updating the pinned
AlmaLinux, MariaDB or Redis builds.

References: [Remi Redis 8.0 EL10 RPM stream](https://blog.remirepo.net/post/2025/07/25/Redis-version-8.0)
and [Redis's AlmaLinux/Rocky 10 build instructions](https://redis.io/docs/latest/operate/oss_and_stack/install/build-stack/almalinux-rocky-10/).
