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

## Local HTTPS status

The current development implementation creates a per-installation local CA
and a 90-day SAN certificate for configured local Site hostnames. Private keys
are stored under Vhostra's local certificate directory with restrictive file
permissions. HTTPS can be enabled per Site and is generated for OpenLiteSpeed,
Apache and Nginx. At runtime start, certificates are checked and renewed when
they have 30 days or less remaining; new certificates are staged and validated
before an atomic active-certificate switch. Failed renewal retains the prior
certificate. The Site panel exposes certificate status, renewal, and explicit
native device trust actions on macOS, Windows and Linux.

Development verification passed for HTTPS, PHP, permalink routing and manual
renewal in isolated containers for all three web servers. The native trust
store mutation and post-mutation status check still require platform acceptance
on macOS, Windows and Linux. Browsers with independent certificate stores may
need a separate browser-specific trust step. Root CA rotation, optional HTTP to
HTTPS redirection, and the WP-CLI site terminal are not implemented yet. Do not
interpret this development work as completion of those features or as a
release-ready SSL workflow. Never bypass certificate validation or remove
operating-system protections to make a local certificate appear trusted.

## Framework tooling status

The runtime includes selectable PHP CLI packages along with the PHP web
handlers, and supports custom document roots and the configured front-controller
rewrite behavior for non-WordPress Sites. Composer and WP-CLI are not currently
installed in the runtime, and Vhostra does not provide a per-Site terminal.
Laravel applications can be served from an existing project root, but creating
or managing a Laravel dependency tree from within Vhostra is not yet supported.
Do not run a host Composer installation against a container-only PHP runtime
without checking platform and extension compatibility first.

Repository package versions need deliberate review when updating the pinned
AlmaLinux, MariaDB or Redis builds.

References: [Remi Redis 8.0 EL10 RPM stream](https://blog.remirepo.net/post/2025/07/25/Redis-version-8.0)
and [Redis's AlmaLinux/Rocky 10 build instructions](https://redis.io/docs/latest/operate/oss_and_stack/install/build-stack/almalinux-rocky-10/).
