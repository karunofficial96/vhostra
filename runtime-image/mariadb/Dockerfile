# Keep the MariaDB release series recorded in the existing datadir. The image
# is pinned to the same AlmaLinux release and manifest as the PHP runtime.
ARG MARIADB_SERIES=11.8
ARG MARIADB_PACKAGE_VERSION=11.8.10-1.el10
FROM almalinux/10-minimal:10.3@sha256:37494fde965664316a6ce8579baec3bd9830ce150278ac1d39a94a06fbd35243
ARG MARIADB_SERIES
ARG MARIADB_PACKAGE_VERSION

COPY dnf.conf /etc/dnf/dnf.conf

RUN microdnf install -y dnf dnf-plugins-core curl ca-certificates gnupg2 rpm \
 && dnf config-manager --dump | grep -E '^(fastestmirror = 1|max_parallel_downloads = 10)$' \
 && curl -fsSL https://supplychain.mariadb.com/MariaDB-Server-GPG-KEY -o /tmp/RPM-GPG-KEY-MariaDB \
 && key_fingerprint="$(gpg --show-keys --with-colons /tmp/RPM-GPG-KEY-MariaDB | awk -F: '$1 == "fpr" { print $10; exit }')" \
 && test "$key_fingerprint" = 177F4010FE56CA3336300305F1656F24C74CD1D8 \
 && rpm --import /tmp/RPM-GPG-KEY-MariaDB \
 && printf '[mariadb]\nname=MariaDB Official Repository\nbaseurl=https://archive.mariadb.org/mariadb-%s/yum/rhel/10/$basearch\nenabled=1\ngpgcheck=1\nrepo_gpgcheck=0\ngpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-MariaDB\nsslverify=1\n' "${MARIADB_PACKAGE_VERSION%%-*}" > /etc/yum.repos.d/MariaDB.repo \
 && install -m 0644 /tmp/RPM-GPG-KEY-MariaDB /etc/pki/rpm-gpg/RPM-GPG-KEY-MariaDB \
 && dnf install -y --setopt=install_weak_deps=False \
      "MariaDB-server-${MARIADB_PACKAGE_VERSION}" \
      "MariaDB-client-${MARIADB_PACKAGE_VERSION}" \
      "MariaDB-common-${MARIADB_PACKAGE_VERSION}" \
      "MariaDB-shared-${MARIADB_PACKAGE_VERSION}" \
      socat logrotate procps-ng \
 && dnf clean all \
 && dnf --setopt=protected_packages= remove -y dnf dnf-data dnf-plugins-core python3-dnf python3-dnf-plugins-core python3-rpm gnupg2 \
 && rm -f /etc/dnf/dnf.conf /etc/dnf/dnf.conf.rpmsave \
 && rm -rf /var/cache/dnf/* /var/cache/libdnf5/* /var/cache/yum/* /var/tmp/* /tmp/RPM-GPG-KEY-MariaDB \
 && find /var/lib/mysql -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +

COPY entrypoint.sh /usr/local/bin/vhostra-mariadb
COPY logrotate.conf /etc/vhostra-logrotate.conf
COPY zz-vhostra-client.cnf /etc/my.cnf.d/zz-vhostra-client.cnf
RUN chmod 0755 /usr/local/bin/vhostra-mariadb
LABEL com.vhostra.database-os="almalinux10"
USER root
ENTRYPOINT ["/usr/local/bin/vhostra-mariadb"]
