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

The MariaDB image and persistent data are not migrated as part of this runtime
change. SSL and WP-CLI remain outside this phase. Repository package versions
will need deliberate review when updating the pinned AlmaLinux or Redis build.

References: [Remi Redis 8.0 EL10 RPM stream](https://blog.remirepo.net/post/2025/07/25/Redis-version-8.0)
and [Redis's AlmaLinux/Rocky 10 build instructions](https://redis.io/docs/latest/operate/oss_and_stack/install/build-stack/almalinux-rocky-10/).
