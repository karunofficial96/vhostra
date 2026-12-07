# AlmaLinux MariaDB runtime

Vhostra's independent MariaDB container now uses the pinned AlmaLinux 10.3
minimal multi-architecture image, matching the web/PHP runtime. MariaDB remains
MariaDB and continues to use an internal Docker network, the existing local-only
host port, the existing root secret file and the existing vhostra.cnf.

The official MariaDB RPM repository is pinned to the database's recorded major
and minor series. Package releases are locked in electron/runtime.ts:

| Series | RPM release |
| --- | --- |
| 10.6 | 10.6.28-1.el10 |
| 10.11 | 10.11.20-1.el10 |
| 11.4 | 11.4.14-1.el10 |
| 11.8 | 11.8.10-1.el10 |

The repository serves aarch64 and x86_64 RPMs. Packages are GPG checked,
HTTPS certificate validation stays enabled, and the EL10 MariaDB Community
Server signing key fingerprint is pinned. DNF is configured before package
installation with fastestmirror=True and max_parallel_downloads=10.
MariaDB 10.6 reached upstream end of life in July 2026; Vhostra does not silently
upgrade its datadir to a different series. Availability of a current signed EL10
package for a legacy series is verified by the image build and migration stops
before touching the source data if that package cannot be resolved.

## Existing installation migration

An existing Debian MariaDB image is detected from its image labels. Starting or
restarting MariaDB directly cannot recreate that container against its existing
datadir. The coordinated Vhostra Restart flow asks for explicit consent.

After consent, Vhostra:

1. Retains the original MariaDB image, source Compose configuration, and raw
   data directory.
2. Pauses the website runtime and verifies that enough free storage is
   available for the SQL backup, candidate database, site copies, and recovery
   files.
3. Pauses MariaDB writes and scheduled events, recording their prior runtime
   settings in a mode-0600 freeze journal. It takes a consistent local
   mariadb-dump with a global read lock, verifies the dump with SHA-256, and
   stops the source database before candidate validation. Failed or interrupted
   pre-cutover work restores the source settings and its prior running state.
4. Excludes MariaDB's system schemas from the logical dump. It captures
   user-created accounts and roles with SHOW CREATE USER and SHOW GRANTS,
   then recreates those on the candidate; AlmaLinux's system accounts are
   initialized by its own server. An unavailable authentication plugin or
   incompatible account definition fails candidate validation.
5. Restores into a separate AlmaLinux data directory and candidate network,
   then checks the schema/table inventory, user and grant inventory,
   mariadb-check, and a copied-site web/PHP candidate.
6. Writes a mode-0600 cutover journal, switches the active data-path record,
   starts the new database without a host-published port, verifies it, then
   publishes the existing loopback-only port and resumes the runtime.

Expected downtime includes image build/download, logical backup and restore,
candidate validation, and final cutover. It depends on database and site size;
there is no fixed safe duration. The preflight reserves at least 3.5 times the
reported database size plus site/runtime copies and a 512 MiB margin. This
estimate can be conservative or insufficient for unusually large SQL dumps,
temporary table growth, or filesystem metadata.

The original raw datadir is not mounted into the AlmaLinux image and is not
deleted. The verified SQL dump, source image tag, source Compose file, and old
configuration remain local. Before the journal is committed, a failed or
interrupted cutover restores the old active data path and Compose image. Once
committed, Vhostra does not automatically restore an older snapshot: subsequent
database writes could otherwise be lost. Recovery then requires an operator to
reconcile changes or restore the verified SQL backup deliberately.

Migration state and backups are local to the profile. SQL dump and account
metadata files are mode 0600. No database backup is uploaded.

## Configuration and operations

The existing compatible vhostra.cnf is mounted at
/etc/my.cnf.d/99-vhostra.cnf. The socket remains
/run/mysqld/mysqld.sock; the TCP bridge and Unix socket preserve local
authentication semantics. MariaDB is PID 1's supervised child, receives
container termination signals, and shuts down gracefully. The service stays on
Vhostra's internal network; any user-selected host port remains bound to
127.0.0.1.

Fresh profiles initialize an AlmaLinux MariaDB datadir. Existing versions
10.6, 10.11, 11.4, and 11.8 retain their series; unknown or unsupported metadata
fails closed. Normal web/PHP configuration changes do not rebuild the database
image or migrate its data.

## Verification limits

ARM64 package build and native runtime checks are run on ARM64. The x86_64 image
can be built and package-inspected under emulation, but that does not establish
native x86_64 launch or performance. Run a native x86_64 smoke test before
claiming that architecture fully verified.

Image size, startup, memory, CPU, and query timings depend on host, storage,
Docker and workload. Performance comparisons must use the same CPU, data,
configuration, query mix, and cold/warm-cache conditions. No server tuning is
reduced for image-size or idle-memory targets.
