# AlmaLinux 10.3 is the verified stable EL10 base. The official manifest is
# multi-architecture; third-party EL10 x86_64 packages require a v3-capable CPU.
FROM almalinux/10-minimal:10.3@sha256:37494fde965664316a6ce8579baec3bd9830ce150278ac1d39a94a06fbd35243

COPY dnf.conf /etc/dnf/dnf.conf

# Use the official AlmaLinux, EPEL, LiteSpeed, and Remi repositories. Verify
# imported repository keys by their published fingerprints and keep GPG/TLS
# verification enabled for all RPM metadata and packages.
RUN microdnf install -y dnf dnf-plugins-core curl ca-certificates gnupg2 rpm \
 && dnf config-manager --dump | grep -E '^(fastestmirror = 1|max_parallel_downloads = 10)$' \
 && curl -fsSL https://rpms.remirepo.net/RPM-GPG-KEY-remi2024 -o /tmp/RPM-GPG-KEY-remi2024 \
 && test "$(gpg --show-keys --with-colons /tmp/RPM-GPG-KEY-remi2024 | awk -F: '$1 == "fpr" { print $10; exit }')" = CF1DF0057CE85DFF5B2F2A37C2FD3B2C2A0948E4 \
 && rpm --import /tmp/RPM-GPG-KEY-remi2024 \
 && curl -fsSL https://rpms.litespeedtech.com/centos/RPM-GPG-KEY-litespeed2025 -o /etc/pki/rpm-gpg/RPM-GPG-KEY-litespeed2025 \
 && test "$(gpg --show-keys --with-colons /etc/pki/rpm-gpg/RPM-GPG-KEY-litespeed2025 | awk -F: '$1 == "fpr" { print $10; exit }')" = 3E892522DB44E1B063D366C5011AA62DEDA1F085 \
 && rpm --import /etc/pki/rpm-gpg/RPM-GPG-KEY-litespeed2025 \
 && dnf install -y https://rpms.remirepo.net/enterprise/remi-release-10.rpm epel-release \
 && printf '[litespeed]\nname=LiteSpeed Technology\nbaseurl=https://rpms.litespeedtech.com/centos/10/$basearch/\nenabled=1\ngpgcheck=1\ngpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-litespeed2025\n\n[litespeed-update]\nname=LiteSpeed Technology updates\nbaseurl=https://rpms.litespeedtech.com/centos/10/update/$basearch/\nenabled=1\ngpgcheck=1\ngpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-litespeed2025\n' > /etc/yum.repos.d/litespeed.repo \
 && dnf config-manager --set-enabled crb \
 && rm -f /tmp/RPM-GPG-KEY-remi2024 \
 && dnf install -y --setopt=install_weak_deps=False \
      ca-certificates openssl curl supervisor logrotate openlitespeed httpd mod_ssl nginx mariadb \
      socat memcached nmap-ncat libatomic libwebp-tools procps-ng tar gzip findutils shadow-utils \
 && dnf module switch-to -y --setopt=install_weak_deps=False redis:remi-8.0/common \
 && dnf install -y --setopt=install_weak_deps=False redis-8.0.6-1.module_redis.8.0.el10.remi \
 && dnf clean all \
 && rm -rf /var/cache/dnf/* /var/cache/libdnf5/* /var/tmp/*

# Pin the latest verified stable framework tools. WP-CLI's release phar is
# checked with its published maintainer signature and pinned signing key;
# Composer's release phar is checked against the official published SHA-256.
RUN set -eu; \
    install -d -m 0755 /usr/local/share/vhostra /usr/local/bin; \
    mkdir -m 0700 /tmp/wp-cli-gnupg; \
    export GNUPGHOME=/tmp/wp-cli-gnupg; \
    curl -fsSL https://raw.githubusercontent.com/wp-cli/builds/gh-pages/wp-cli.pgp -o /tmp/wp-cli.pgp; \
    test "$(gpg --show-keys --with-colons /tmp/wp-cli.pgp | awk -F: '$1 == "fpr" { print $10; exit }')" = 63AF7AA15067C05616FDDD88A3A2E8F226F0BC06; \
    gpg --batch --import /tmp/wp-cli.pgp; \
    curl -fsSL https://github.com/wp-cli/wp-cli/releases/download/v3.0.1/wp-cli-3.0.1.phar -o /tmp/wp-cli.phar; \
    curl -fsSL https://github.com/wp-cli/wp-cli/releases/download/v3.0.1/wp-cli-3.0.1.phar.asc -o /tmp/wp-cli.phar.asc; \
    gpg --batch --verify /tmp/wp-cli.phar.asc /tmp/wp-cli.phar; \
    install -m 0644 /tmp/wp-cli.phar /usr/local/share/vhostra/wp-cli.phar; \
    curl -fsSL https://getcomposer.org/download/2.11.3/composer.phar -o /tmp/composer.phar; \
    echo '04f8b003da4e3a2459056591fbfebd02b4dc3e5adeb158616b90cf55a65113ec  /tmp/composer.phar' | sha256sum -c -; \
    install -m 0644 /tmp/composer.phar /usr/local/share/vhostra/composer.phar; \
    rm -rf /tmp/wp-cli-gnupg /tmp/wp-cli.pgp /tmp/wp-cli.phar /tmp/wp-cli.phar.asc /tmp/composer.phar

# Generated builds select one matching LiteSpeed PHP and Remi FPM version.
ARG LSPHP_VERSION
ARG LSPHP_EXTENSIONS=""
ARG VHOSTRA_CWEBP=true
RUN test -n "$LSPHP_VERSION" && case "$LSPHP_VERSION" in 81|82|83|84|85) ;; *) echo "Unsupported Vhostra PHP version: $LSPHP_VERSION" >&2; exit 64 ;; esac \
 && FPM_PREFIX="php${LSPHP_VERSION}-php" \
 && dnf makecache \
 && dnf install -y --setopt=install_weak_deps=False \
      "lsphp${LSPHP_VERSION}" "lsphp${LSPHP_VERSION}-mysqlnd" \
      "lsphp${LSPHP_VERSION}-pecl-redis" "lsphp${LSPHP_VERSION}-pecl-memcached" \
      "${FPM_PREFIX}-cli" "${FPM_PREFIX}-fpm" "${FPM_PREFIX}-mysqlnd" \
      "${FPM_PREFIX}-pecl-redis6" "${FPM_PREFIX}-pecl-memcached" \
 && extension_packages='' \
 && for extension in $(printf '%s' "$LSPHP_EXTENSIONS" | tr ',' ' '); do \
      case "$extension" in '' ) ;; *[!a-z0-9-]* ) echo "Invalid Vhostra PHP extension: $extension" >&2; exit 66 ;; \
        *) case "$extension" in zip) lsphp_package="lsphp${LSPHP_VERSION}-zip"; fpm_package="${FPM_PREFIX}-pecl-zip" ;; apcu|imagick|imap|memcached|msgpack|redis) lsphp_package="lsphp${LSPHP_VERSION}-pecl-${extension}"; fpm_package="${FPM_PREFIX}-pecl-${extension}" ;; *) lsphp_package="lsphp${LSPHP_VERSION}-${extension}"; fpm_package="${FPM_PREFIX}-${extension}" ;; esac; \
           if [ "$extension" = redis ]; then fpm_package="${FPM_PREFIX}-pecl-redis6"; fi; \
           [ -n "$(dnf repoquery --available --qf '%{name}' "$lsphp_package" 2>/dev/null | head -n 1)" ] && [ -n "$(dnf repoquery --available --qf '%{name}' "$fpm_package" 2>/dev/null | head -n 1)" ] || { echo "Selected extension ${extension} unavailable for both SAPIs" >&2; exit 65; }; \
           extension_packages="$extension_packages $lsphp_package $fpm_package" ;; esac; \
    done \
 && opcache_packages='' \
 && if [ -n "$(dnf repoquery --available --qf '%{name}' "lsphp${LSPHP_VERSION}-opcache" 2>/dev/null | head -n 1)" ]; then opcache_packages="lsphp${LSPHP_VERSION}-opcache"; fi \
 && if [ -n "$(dnf repoquery --available --qf '%{name}' "${FPM_PREFIX}-opcache" 2>/dev/null | head -n 1)" ]; then opcache_packages="$opcache_packages ${FPM_PREFIX}-opcache"; fi \
 && cwebp_package='' \
 && if [ "$VHOSTRA_CWEBP" = true ]; then [ -n "$(dnf repoquery --available --qf '%{name}' libwebp-tools 2>/dev/null | head -n 1)" ] || exit 67; cwebp_package='libwebp-tools'; fi \
 && dnf install -y --setopt=install_weak_deps=False $extension_packages $opcache_packages $cwebp_package \
 && test -x "/usr/local/lsws/lsphp${LSPHP_VERSION}/bin/lsphp" \
 && test -x "/opt/remi/php${LSPHP_VERSION}/root/usr/sbin/php-fpm" \
 && test -x "/opt/remi/php${LSPHP_VERSION}/root/usr/bin/php" \
 && lsphp_catalog="$(dnf repoquery --available --qf '%{name}' "lsphp${LSPHP_VERSION}-*" | sed "s/^lsphp${LSPHP_VERSION}-//;s/^pecl-//" | grep -E '^[a-z0-9][a-z0-9-]*$' | sort -u)" \
 && fpm_catalog="$(dnf repoquery --available --qf '%{name}' "${FPM_PREFIX}-*" | sed "s/^${FPM_PREFIX}-//;s/^pecl-//;s/^redis6$/redis/" | grep -E '^[a-z0-9][a-z0-9-]*$' | sort -u)" \
 && printf '%s\n' "$lsphp_catalog" > /usr/local/share/vhostra-lsphp-catalog \
 && printf '%s\n' "$fpm_catalog" > /usr/local/share/vhostra-fpm-catalog \
 && comm -12 /usr/local/share/vhostra-lsphp-catalog /usr/local/share/vhostra-fpm-catalog > /usr/local/share/vhostra-php-catalog \
 && dnf clean all \
 && rm -rf /var/cache/dnf/* /var/cache/libdnf5/* /var/tmp/*

# Record packages required by other installed RPMs. These must not be offered
# for removal while the base runtime or another selected package depends on them.
RUN set -eu; \
    : > /usr/local/share/vhostra-php-protected; \
    for extension in $(cat /usr/local/share/vhostra-php-catalog); do \
      case "$extension" in \
        zip) lsphp_package="lsphp${LSPHP_VERSION}-zip"; fpm_package="php${LSPHP_VERSION}-php-pecl-zip" ;; \
        apcu|imagick|imap|memcached|msgpack) lsphp_package="lsphp${LSPHP_VERSION}-pecl-${extension}"; fpm_package="php${LSPHP_VERSION}-php-pecl-${extension}" ;; \
        redis) lsphp_package="lsphp${LSPHP_VERSION}-pecl-redis"; fpm_package="php${LSPHP_VERSION}-php-pecl-redis6" ;; \
        *) lsphp_package="lsphp${LSPHP_VERSION}-${extension}"; fpm_package="php${LSPHP_VERSION}-php-${extension}" ;; \
      esac; \
      protected=false; \
      for package in "$lsphp_package" "$fpm_package"; do \
        if rpm -q --quiet "$package"; then \
          dependents="$(rpm -q --whatrequires --qf '%{NAME}\n' "$package" 2>/dev/null | grep -Ev "^${package}$|^no package requires " || true)"; \
          if [ -n "$dependents" ]; then protected=true; break; fi; \
        fi; \
      done; \
      [ "$protected" = false ] || printf '%s\n' "$extension" >> /usr/local/share/vhostra-php-protected; \
    done

# Keep packages installed while baking disabled extension state into the
# immutable image. The fresh Site CLI container does not run the web entrypoint.
COPY php-extension-state.sh /usr/local/lib/vhostra/php-extension-state.sh
ARG LSPHP_DISABLED_EXTENSIONS=""
RUN set -eu; . /usr/local/lib/vhostra/php-extension-state.sh; \
    for extension in $(printf '%s' "$LSPHP_DISABLED_EXTENSIONS" | tr ',' ' '); do \
      case "$extension" in '' ) continue ;; *[!a-z0-9-]* ) echo "Invalid disabled Vhostra PHP extension: $extension" >&2; exit 66 ;; esac; \
      for dir in "/usr/local/lsws/lsphp${LSPHP_VERSION}/etc/php.d" "/etc/opt/remi/php${LSPHP_VERSION}/php.d"; do \
        vhostra_configure_extension_dir "$dir" "$extension" false; \
      done; \
    done

RUN curl -fsSL --retry 3 -o /tmp/phpmyadmin.tar.gz https://files.phpmyadmin.net/phpMyAdmin/5.2.2/phpMyAdmin-5.2.2-all-languages.tar.gz \
 && mkdir -p /usr/share/phpmyadmin \
 && tar -xzf /tmp/phpmyadmin.tar.gz --strip-components=1 -C /usr/share/phpmyadmin \
 && rm -f /tmp/phpmyadmin.tar.gz

COPY phpmyadmin-config.inc.php /usr/share/phpmyadmin/config.inc.php
COPY supervisor.conf /etc/supervisord.d/vhostra.ini
COPY supervisor.conf /usr/local/share/vhostra/supervisor-base.conf
COPY entrypoint.sh /usr/local/bin/vhostra-entrypoint
RUN chmod 0755 /usr/local/bin/vhostra-entrypoint \
 && mkdir -p /usr/local/lsws/conf \
 && cp /usr/local/lsws/conf/httpd_config.conf /usr/local/lsws/conf/httpd_config.vhostra-base.conf \
 && rm -rf /usr/local/lsws/Example/html \
 && ln -s /var/www/html /usr/local/lsws/Example/html

COPY site-cli.sh /usr/local/bin/vhostra-site-cli
RUN chmod 0755 /usr/local/bin/vhostra-site-cli \
 && printf '#!/bin/sh\nset -eu\nexec "/opt/remi/php${VHOSTRA_LSPHP_VERSION:?}/root/usr/bin/php" /usr/local/share/vhostra/wp-cli.phar "$@"\n' > /usr/local/bin/wp \
 && printf '#!/bin/sh\nset -eu\nexec "/opt/remi/php${VHOSTRA_LSPHP_VERSION:?}/root/usr/bin/php" /usr/local/share/vhostra/composer.phar "$@"\n' > /usr/local/bin/composer \
 && printf '#!/bin/sh\nset -eu\nexec "/opt/remi/php${VHOSTRA_LSPHP_VERSION:?}/root/usr/bin/php" "$@"\n' > /usr/local/bin/php \
 && chmod 0755 /usr/local/bin/wp /usr/local/bin/composer /usr/local/bin/php

COPY php-backend.sh /usr/local/bin/vhostra-php-backend
RUN chmod 0755 /usr/local/bin/vhostra-php-backend
COPY web-server.sh /usr/local/bin/vhostra-web-server
RUN chmod 0755 /usr/local/bin/vhostra-web-server
COPY mysql-forward.sh /usr/local/bin/vhostra-mysql-forward
RUN chmod 0755 /usr/local/bin/vhostra-mysql-forward
EXPOSE 8088 8443
ENTRYPOINT ["/usr/local/bin/vhostra-entrypoint"]
