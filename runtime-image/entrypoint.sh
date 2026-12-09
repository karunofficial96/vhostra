#!/bin/sh
set -eu

LSPHP_BIN="/usr/local/lsws/lsphp${VHOSTRA_LSPHP_VERSION:?}/bin/lsphp"
test -x "$LSPHP_BIN" || { echo "Vhostra build error: requested LSPHP runtime is unavailable" >&2; exit 64; }

# On POSIX hosts, Docker-created files otherwise become root-owned to the
# desktop user. Use the host user's numeric primary group for managed logs.
# Windows Docker Desktop uses group 0 inside its Linux VM; ownership remapping
# is disabled there because NTFS ownership is managed by Windows ACLs.
if [ -n "${VHOSTRA_HOST_UID:-}" ] || [ -n "${VHOSTRA_HOST_GID:-}" ]; then
  case "${VHOSTRA_HOST_UID:-}:${VHOSTRA_HOST_GID:-}" in *[!0-9:]*|:*) echo 'Invalid Vhostra host ownership identity.' >&2; exit 68 ;; esac
  [ -n "${VHOSTRA_HOST_UID:-}" ] && [ -n "${VHOSTRA_HOST_GID:-}" ] || { echo 'Incomplete Vhostra host ownership identity.' >&2; exit 68; }
  if getent group vhostra-host >/dev/null 2>&1; then
    groupmod -o -g "$VHOSTRA_HOST_GID" vhostra-host
  else
    groupadd -o -g "$VHOSTRA_HOST_GID" vhostra-host
  fi
  for account in nobody apache nginx; do
    if id "$account" >/dev/null 2>&1; then usermod -a -G vhostra-host "$account"; fi
  done
  if [ -d /var/log/vhostra/sites ]; then
    chgrp "$VHOSTRA_HOST_GID" /var/log/vhostra /var/log/vhostra/sites
    chmod 0770 /var/log/vhostra /var/log/vhostra/sites
    for directory in /var/log/vhostra/sites/*; do
      [ -d "$directory" ] && [ ! -L "$directory" ] || continue
      name=${directory##*/}
      # UUIDs identify external Sites; this one fixed ID is Vhostra's built-in
      # localhost vhost, whose access log is also opened by the desktop host.
      case "$name" in ????????-????-????-????-????????????|vhostra-localhost-vhost) ;; *) continue ;; esac
      chgrp "$VHOSTRA_HOST_GID" "$directory"
      chmod 2770 "$directory"
      for logfile in "$directory/access.log" "$directory/error.log"; do
        if [ -f "$logfile" ] && [ ! -L "$logfile" ]; then
          chgrp "$VHOSTRA_HOST_GID" "$logfile"
          chmod 0660 "$logfile"
        fi
      done
    done
  fi
fi

# The stock OLS config hardcodes the repository's default LSPHP release in its
# extProcessor path. Retarget that path and the compatibility link before OLS
# starts so requests always run the user-selected PHP package.
ln -sfn "$LSPHP_BIN" /usr/local/lsws/fcgi-bin/lsphp8

# Apply the generated, server-neutral Vhostra virtual hosts to the stock OLS
# configuration at container start. The pristine image config is restored first
# so a restart cannot accumulate duplicate listener mappings or vhost blocks.
cp /usr/local/lsws/conf/httpd_config.vhostra-base.conf /usr/local/lsws/conf/httpd_config.conf
if [ -n "${VHOSTRA_HOST_GID:-}" ]; then
  # OpenLiteSpeed explicitly chowns its access/error logs to the configured
  # worker group. Keep that group aligned with the private host-share group.
  sed -Ei 's/^([[:space:]]*group[[:space:]]+)nobody([[:space:]]*)$/\1vhostra-host\2/' /usr/local/lsws/conf/httpd_config.conf
  grep -Eq '^[[:space:]]*group[[:space:]]+vhostra-host[[:space:]]*$' /usr/local/lsws/conf/httpd_config.conf || { echo 'Vhostra build error: OpenLiteSpeed host log group was not configured' >&2; exit 65; }
fi
sed -Ei 's|(path[[:space:]]+\$SERVER_ROOT/lsphp)[0-9]+(/bin/lsphp)|\1'"$VHOSTRA_LSPHP_VERSION"'\2|' /usr/local/lsws/conf/httpd_config.conf
grep -Eq "^[[:space:]]*path[[:space:]]+\\\$SERVER_ROOT/lsphp${VHOSTRA_LSPHP_VERSION}/bin/lsphp$" /usr/local/lsws/conf/httpd_config.conf || { echo "Vhostra build error: OpenLiteSpeed did not select LSPHP ${VHOSTRA_LSPHP_VERSION}" >&2; exit 65; }
cp /usr/local/share/vhostra/supervisor-base.conf /etc/supervisord.d/vhostra.ini
# OLS creates sibling .conf0 backups while reloading/restarting. The generated
# host mount stays read-only and authoritative; only this disposable working
# copy can be modified by native OLS tooling. No document-root tree is copied.
mkdir -p /usr/local/lsws/conf/vhostra-sites
for source in /etc/vhostra/openlitespeed/sites/*.conf; do
  if [ -f "$source" ]; then cp "$source" /usr/local/lsws/conf/vhostra-sites/; fi
done

if [ -s /etc/vhostra/openlitespeed/vhostra-vhosts.conf ]; then
  sed -i '/^    secure[[:space:]]\+0/r /etc/vhostra/openlitespeed/vhostra-maps.conf' /usr/local/lsws/conf/httpd_config.conf
  cat /etc/vhostra/openlitespeed/vhostra-vhosts.conf >> /usr/local/lsws/conf/httpd_config.conf
fi

# The upstream Docker demo owns unused :80/:443 listeners and a second
# localhost vhost which eagerly starts another PHP process group. Vhostra's
# protected Example vhost (:8088) and native TLS listener remain authoritative.
awk '
  /^listener HTTP \{|^listener HTTPS \{|^vhTemplate docker \{/ { skip=1; depth=0 }
  skip { line=$0; depth+=gsub(/\{/, "{", line); line=$0; depth-=gsub(/\}/, "}", line); if(depth==0) skip=0; next }
  { print }
' /usr/local/lsws/conf/httpd_config.conf > /usr/local/lsws/conf/httpd_config.conf.new
mv /usr/local/lsws/conf/httpd_config.conf.new /usr/local/lsws/conf/httpd_config.conf

# Conservative local worker counts, rather than one OLS worker per VM CPU.
sed -Ei 's/PHP_LSAPI_CHILDREN=10/PHP_LSAPI_CHILDREN=4/; s/LSAPI_AVOID_FORK=200M/LSAPI_AVOID_FORK=0/; /^extProcessor lsphp\{/,/^\}/ s/maxConns[[:space:]]+10/maxConns 4/; s/logLevel[[:space:]]+DEBUG/logLevel INFO/; s/keepDays[[:space:]]+30/keepDays 7/; s/compressArchive[[:space:]]+0/compressArchive 1/' /usr/local/lsws/conf/httpd_config.conf
printf '\nhttpdWorkers 1\n' >> /usr/local/lsws/conf/httpd_config.conf
sed -i 's|errorlog logs/error.log|errorlog /var/log/vhostra/openlitespeed-error.log|; s|accessLog logs/access.log|accessLog /var/log/vhostra/openlitespeed-access.log|' /usr/local/lsws/conf/httpd_config.conf
sed -i '/errorlog \/var\/log\/vhostra\/openlitespeed-error.log {/a\        keepDays 7\n        compressArchive 1' /usr/local/lsws/conf/httpd_config.conf
sed -i '/PHP_LSAPI_CHILDREN=4/a\    env LSAPI_MAX_IDLE_CHILDREN=1\n    env LSAPI_MAX_IDLE=30' /usr/local/lsws/conf/httpd_config.conf

# Disabled services have no placeholder processes. Supervisor still exposes
# their stopped state for explicit service controls.
for service in redis memcached; do
  eval 'enabled=${VHOSTRA_'"$(printf '%s' "$service" | tr 'a-z' 'A-Z')"':-false}'
  if [ "$enabled" = true ]; then sed -i "/\[program:$service\]/,/^$/s/autostart=false/autostart=true/" /etc/supervisord.d/vhostra.ini; fi
done
if [ "${VHOSTRA_WEB_SERVER:-openlitespeed}" != openlitespeed ]; then
  sed -i '/\[program:php-backend\]/,/^$/s/autostart=false/autostart=true/' /etc/supervisord.d/vhostra.ini
  sed -i '/\[program:site-log-maintenance\]/,/^$/s/autostart=false/autostart=true/' /etc/supervisord.d/vhostra.ini
fi

# Keep PHP's implementation details out of HTTP responses for every selected
# LSPHP package. The version selector is always two digits (81 through 85).
OPCACHE_ENABLED=1
[ "${VHOSTRA_OPCACHE:-true}" = true ] || OPCACHE_ENABLED=0
PHP_INI="/usr/local/lsws/lsphp${VHOSTRA_LSPHP_VERSION}/etc/php.ini"
sed -i '/; Vhostra PHP policy begin/,/; Vhostra PHP policy end/d' "$PHP_INI"
{
  printf '\n; Vhostra PHP policy begin\nexpose_php=Off\nopcache.enable=%s\nopcache.memory_consumption=64\nupload_max_filesize=64M\npost_max_size=65M\nmysqli.default_socket=/run/mysqld/mysqld.sock\npdo_mysql.default_socket=/run/mysqld/mysqld.sock\n' "$OPCACHE_ENABLED"
  cat /etc/vhostra/php/vhostra.ini
  printf '; Vhostra PHP policy end\n'
} >> "$PHP_INI"

# LiteSpeed scans php.d directly. Remove legacy duplicate directives and toggle
# the exact package INI so disabled modules stay unloaded.
sed -i '/; Vhostra OPcache module$/d' "$PHP_INI"
configure_extension() {
  extension="$1"; enabled="$2"
  dir="/usr/local/lsws/lsphp${VHOSTRA_LSPHP_VERSION}/etc/php.d"
  source="$(find "$dir" -maxdepth 1 -type f -name "*${extension}.ini" -print -quit)"
  disabled="$(find "$dir" -maxdepth 1 -type f -name "*${extension}.ini.disabled" -print -quit)"
  sed -i "/; Vhostra extension ${extension}$/d" "$PHP_INI"
  if [ "$enabled" = true ]; then
    if [ -n "$disabled" ]; then mv "$disabled" "${disabled%.disabled}";
    elif [ -z "$source" ]; then echo "Vhostra build error: selected LSPHP extension ${extension} is unavailable" >&2; exit 65; fi
  elif [ -n "$source" ]; then mv "$source" "$source.disabled";
  fi
}
# Apply the persisted selection to every optional package included by the image,
# not just the Redis/Memcached dependency extensions. Disabled selections are
# installed for portability but deliberately left unloaded.
extensions="${VHOSTRA_PHP_EXTENSIONS:-},${VHOSTRA_PHP_DISABLED_EXTENSIONS:-},redis,memcached"
for extension in $(printf '%s' "$extensions" | tr ',' '\n' | sort -u); do
  [ -n "$extension" ] || continue
  enabled=false
  case ",${VHOSTRA_PHP_EXTENSIONS:-}," in *",${extension},"*) enabled=true;; esac
  [ "$extension" = redis ] && [ "${VHOSTRA_REDIS:-false}" = true ] && enabled=true
  [ "$extension" = memcached ] && [ "${VHOSTRA_MEMCACHED:-false}" = true ] && enabled=true
  case ",${VHOSTRA_PHP_DISABLED_EXTENSIONS:-}," in *",${extension},"*) enabled=false;; esac
  configure_extension "$extension" "$enabled"
  # Remi PHP-FPM has a separate php.d scan directory; toggle it independently.
  fpm_dir="/etc/opt/remi/php${VHOSTRA_LSPHP_VERSION}/php.d"
  fpm_source="$(find "$fpm_dir" -maxdepth 1 -type f -name "*${extension}*.ini" -print -quit)"
  fpm_disabled="$(find "$fpm_dir" -maxdepth 1 -type f -name "*${extension}*.ini.disabled" -print -quit)"
  if [ "$enabled" = true ]; then
    if [ -n "$fpm_disabled" ]; then mv "$fpm_disabled" "${fpm_disabled%.disabled}"; fi
  elif [ -n "$fpm_source" ]; then
    mv "$fpm_source" "$fpm_source.disabled"
  fi
done

# Remi's package scan file is loaded after php.ini and sets opcache.enable=1.
# Keep the persisted Vhostra preference authoritative in both PHP SAPIs.
for ini_dir in "/usr/local/lsws/lsphp${VHOSTRA_LSPHP_VERSION}/etc/php.d" "/etc/opt/remi/php${VHOSTRA_LSPHP_VERSION}/php.d"; do
  for ini_file in "$ini_dir"/*opcache*.ini; do
    [ -f "$ini_file" ] || continue
    sed -Ei "s/^[[:space:]]*opcache\.enable[[:space:]]*=.*/opcache.enable=${OPCACHE_ENABLED}/" "$ini_file"
    sed -Ei "s/^[[:space:]]*opcache\.enable_cli[[:space:]]*=.*/opcache.enable_cli=${OPCACHE_ENABLED}/" "$ini_file"
  done
done

FPM_INI="/etc/opt/remi/php${VHOSTRA_LSPHP_VERSION}/php.ini"
sed -i '/; Vhostra PHP policy begin/,/; Vhostra PHP policy end/d' "$FPM_INI"
{
  printf '\n; Vhostra PHP policy begin\nexpose_php=Off\nopcache.enable=%s\nopcache.memory_consumption=64\nupload_max_filesize=64M\npost_max_size=65M\n' "$OPCACHE_ENABLED"
  cat /etc/vhostra/php/vhostra.ini
  printf '; Vhostra PHP policy end\n'
} >> "$FPM_INI"
rm -f "/etc/opt/remi/php${VHOSTRA_LSPHP_VERSION}/php-fpm.d/www.conf"
cat > "/etc/opt/remi/php${VHOSTRA_LSPHP_VERSION}/php-fpm.d/vhostra.conf" <<'FPM_POOL'
[vhostra]
user = nobody
group = nobody
listen = 127.0.0.1:8089
listen.allowed_clients = 127.0.0.1
pm = ondemand
pm.max_children = 2
pm.process_idle_timeout = 30s
pm.max_requests = 500
clear_env = no
security.limit_extensions = .php
php_admin_flag[log_errors] = on
FPM_POOL
if [ -n "${VHOSTRA_HOST_GID:-}" ]; then
  sed -i 's/^group = nobody$/group = vhostra-host/' "/etc/opt/remi/php${VHOSTRA_LSPHP_VERSION}/php-fpm.d/vhostra.conf"
fi

# The built-in vhost is the same one used by the mounted Vhostra localhost
# page. Keep WordPress-style `.htaccess` permalinks available by default.
cp /etc/vhostra/openlitespeed/localhost.conf /usr/local/lsws/conf/vhosts/Example/vhconf.conf
sed -Ei '/^rewrite[[:space:]]*\{/,/^\}/ s/^[[:space:]]*enable[[:space:]]+0[[:space:]]*$/  enable 1\n  autoLoadHtaccess 1/' /usr/local/lsws/conf/vhosts/Example/vhconf.conf

if [ "${VHOSTRA_HTTPS:-false}" = true ]; then
  cert_root=/etc/vhostra/certificates
  mkdir -p "$cert_root/public" "$cert_root/private" "$cert_root/versions" "$cert_root/ca-versions"
  chmod 0700 /etc/vhostra/certificates/private
  names="${VHOSTRA_TLS_NAMES:?}"
  ca_key="$cert_root/private/ca.key"
  ca_cert="$cert_root/public/ca.pem"
  current_ca="$cert_root/current-ca"
  verify_ca_pair() {
    key="$1"; certificate="$2"; allow_expired="${3:-false}"
    valid=false
    openssl x509 -in "$certificate" -noout >/dev/null 2>&1 &&
      { [ "$allow_expired" = true ] || openssl x509 -in "$certificate" -checkend 86400 -noout >/dev/null 2>&1; } &&
      openssl x509 -in "$certificate" -noout -ext basicConstraints | grep -q 'CA:TRUE' &&
      openssl pkey -in "$key" -pubout > "$key.pub" 2>/dev/null &&
      openssl x509 -in "$certificate" -pubkey -noout > "$certificate.pub" 2>/dev/null &&
      cmp -s "$key.pub" "$certificate.pub" && valid=true
    rm -f "$key.pub" "$certificate.pub"
    [ "$valid" = true ]
  }
  verify_tls_pair() {
    key="$1"; certificate="$2"
    openssl pkey -in "$key" -pubout > "$key.pub" 2>/dev/null &&
      openssl x509 -in "$certificate" -pubkey -noout > "$certificate.pub" 2>/dev/null &&
      cmp -s "$key.pub" "$certificate.pub"
  }
  ca_fingerprint() { openssl x509 -in "$1" -noout -fingerprint -sha256 | sed 's/.*=//;s/://g' | tr 'A-F' 'a-f'; }
  ca_trust_fingerprint() { openssl x509 -in "$1" -noout -fingerprint -sha1 | sed 's/.*=//;s/://g' | tr 'a-f' 'A-F'; }
  activate_ca() {
    stage="$1"; expected="$2"
    target="$cert_root/ca-versions/ca-$expected"
    if [ -e "$target" ]; then rm -rf "$stage"; else mv "$stage" "$target"; fi
    ln -s "ca-versions/ca-$expected" "$cert_root/current-ca.new-$$"
    mv -Tf "$cert_root/current-ca.new-$$" "$current_ca"
    ln -sfn ../current-ca/ca.key "$ca_key"
    ln -sfn ../current-ca/ca.pem "$ca_cert"
  }
  rotating_ca=false
  [ -e "$cert_root/rotate-ca-now" ] && rotating_ca=true

  # Migrate the original fixed CA files to a versioned identity once. The
  # stable paths remain symlinks for existing configuration and trust code.
  if [ ! -L "$current_ca" ] && { [ -e "$ca_key" ] || [ -e "$ca_cert" ]; }; then
    verify_ca_pair "$ca_key" "$ca_cert" "$rotating_ca" || { echo 'Vhostra certificate authority is incomplete or invalid; manual recovery is required.' >&2; exit 66; }
    legacy_fp="$(ca_fingerprint "$ca_cert")"
    legacy_dir="$cert_root/ca-versions/ca-$legacy_fp"
    mkdir -m 0700 "$legacy_dir"
    mv "$ca_key" "$legacy_dir/ca.key"
    mv "$ca_cert" "$legacy_dir/ca.pem"
    chmod 0600 "$legacy_dir/ca.key"
    chmod 0644 "$legacy_dir/ca.pem"
    ln -s "ca-versions/ca-$legacy_fp" "$current_ca"
    ln -s ../current-ca/ca.key "$ca_key"
    ln -s ../current-ca/ca.pem "$ca_cert"
  fi

  if [ ! -e "$current_ca" ]; then
    umask 077
    ca_stage="$cert_root/ca-versions/.new-$$"
    mkdir -m 0700 "$ca_stage"
    if ! openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -subj "/CN=Vhostra Local Development CA" \
      -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
      -addext 'keyUsage=critical,keyCertSign,cRLSign' \
      -keyout "$ca_stage/ca.key" -out "$ca_stage/ca.pem" || ! verify_ca_pair "$ca_stage/ca.key" "$ca_stage/ca.pem"; then
      rm -rf "$ca_stage"; echo 'Vhostra certificate authority generation failed.' >&2; exit 66
    fi
    chmod 0600 "$ca_stage/ca.key"
    chmod 0644 "$ca_stage/ca.pem"
    activate_ca "$ca_stage" "$(ca_fingerprint "$ca_stage/ca.pem")"
    umask 022
  fi

  test -s "$ca_key" && test -s "$ca_cert" && verify_ca_pair "$ca_key" "$ca_cert" "$rotating_ca" || { echo 'Vhostra certificate authority is incomplete or invalid; manual recovery is required.' >&2; exit 66; }
  if [ -e "$cert_root/rotate-ca-now" ]; then
    requested="$(cat "$cert_root/rotate-ca-now" 2>/dev/null || true)"
    active="$(ca_fingerprint "$ca_cert")"
    # A matching fingerprint means a prior start completed the atomic switch
    # before it was interrupted while cleaning up the request marker.
    if [ "$requested" = "$active" ]; then
      rm -f "$cert_root/rotate-ca-now"
    else
      umask 077
      ca_stage="$cert_root/ca-versions/.new-$$"
      mkdir -m 0700 "$ca_stage"
      if ! openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -subj "/CN=Vhostra Local Development CA" \
        -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
        -addext 'keyUsage=critical,keyCertSign,cRLSign' \
        -keyout "$ca_stage/ca.key" -out "$ca_stage/ca.pem" || ! verify_ca_pair "$ca_stage/ca.key" "$ca_stage/ca.pem"; then
        rm -rf "$ca_stage"; echo 'Vhostra certificate authority rotation failed; the existing authority remains active.' >&2; exit 66
      fi
      chmod 0600 "$ca_stage/ca.key"
      chmod 0644 "$ca_stage/ca.pem"
      next="$(ca_fingerprint "$ca_stage/ca.pem")"
      leaf_stage="$cert_root/versions/.rotate-$$"
      mkdir -m 0700 "$leaf_stage"
      if ! openssl req -new -newkey rsa:2048 -nodes -subj /CN=localhost -addext "subjectAltName=$names" \
        -keyout "$leaf_stage/server.key" -out "$leaf_stage/server.csr"; then
        rm -rf "$ca_stage" "$leaf_stage"; echo 'Vhostra server certificate staging failed; the existing authority remains active.' >&2; exit 67
      fi
      cat > "$leaf_stage/server.ext" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=$names
EOF
      if ! openssl x509 -req -in "$leaf_stage/server.csr" -CA "$ca_stage/ca.pem" -CAkey "$ca_stage/ca.key" \
        -CAserial "$ca_stage/ca.srl" -CAcreateserial -days 90 -sha256 -extfile "$leaf_stage/server.ext" -out "$leaf_stage/server.pem" \
        || ! openssl verify -CAfile "$ca_stage/ca.pem" "$leaf_stage/server.pem" >/dev/null \
        || ! openssl x509 -checkend 2592000 -noout -in "$leaf_stage/server.pem" >/dev/null \
        || ! verify_tls_pair "$leaf_stage/server.key" "$leaf_stage/server.pem"; then
        rm -rf "$ca_stage" "$leaf_stage"; echo 'Vhostra server certificate validation failed; the existing authority remains active.' >&2; exit 67
      fi
      prior="$(ca_trust_fingerprint "$ca_cert")"
      cp "$ca_cert" "$cert_root/public/previous-ca-$prior.pem.new"
      chmod 0644 "$cert_root/public/previous-ca-$prior.pem.new"
      mv -f "$cert_root/public/previous-ca-$prior.pem.new" "$cert_root/public/previous-ca-$prior.pem"
      printf '%s' "$next" > "$cert_root/rotate-ca-now.new"
      mv -f "$cert_root/rotate-ca-now.new" "$cert_root/rotate-ca-now"
      activate_ca "$ca_stage" "$next"
      version="$(date +%s)-$$"
      mv "$leaf_stage" "$cert_root/versions/$version"
      ln -s "versions/$version" "$cert_root/current.new-$$"
      mv -Tf "$cert_root/current.new-$$" "$cert_root/current"
      ln -sfn ../current/server.pem "$cert_root/public/localhost.pem"
      ln -sfn ../current/server.key "$cert_root/private/localhost.key"
      printf '%s' "$names" > "$cert_root/public/names.txt.new"
      mv -f "$cert_root/public/names.txt.new" "$cert_root/public/names.txt"
      rm -f "$cert_root/current/server.csr" "$cert_root/current/server.ext" "$cert_root/current/server.key.pub" "$cert_root/current/server.pem.pub"
      rm -f "$cert_root/rotate-ca-now"
      umask 022
    fi
  fi
  saved="$(cat "$cert_root/public/names.txt" 2>/dev/null || true)"
  current="$cert_root/current"
  if [ "$saved" != "$names" ] || [ -e "$cert_root/renew-now" ] || [ ! -s "$current/server.pem" ] || ! openssl x509 -checkend 2592000 -noout -in "$current/server.pem" >/dev/null 2>&1 || ! openssl verify -CAfile "$ca_cert" "$current/server.pem" >/dev/null 2>&1 || ! verify_tls_pair "$current/server.key" "$current/server.pem"; then
    umask 077
    stage="$cert_root/versions/.new-$$"
    if mkdir "$stage" && openssl req -new -newkey rsa:2048 -nodes -subj /CN=localhost -addext "subjectAltName=$names" \
      -keyout "$stage/server.key" -out "$stage/server.csr"; then
      cat > "$stage/server.ext" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=$names
EOF
    fi
    if [ -s "$stage/server.csr" ] && openssl x509 -req -in "$stage/server.csr" -CA "$ca_cert" -CAkey "$ca_key" \
      -CAserial "$cert_root/private/ca.srl" -CAcreateserial \
      -days 90 -sha256 -extfile "$stage/server.ext" -out "$stage/server.pem" \
      && openssl verify -CAfile "$ca_cert" "$stage/server.pem" >/dev/null \
      && openssl x509 -checkend 2592000 -noout -in "$stage/server.pem" >/dev/null \
      && verify_tls_pair "$stage/server.key" "$stage/server.pem"; then
      version="$(date +%s)-$$"
      if mv "$stage" "$cert_root/versions/$version" && ln -s "versions/$version" "$cert_root/current.new-$$" && mv -Tf "$cert_root/current.new-$$" "$current"; then
        ln -sfn ../current/server.pem "$cert_root/public/localhost.pem"
        ln -sfn ../current/server.key "$cert_root/private/localhost.key"
        printf '%s' "$names" > "$cert_root/public/names.txt.new"
        mv -f "$cert_root/public/names.txt.new" "$cert_root/public/names.txt"
        rm -f "$cert_root/renew-now" "$cert_root/current/server.csr" "$cert_root/current/server.ext" "$cert_root/current/server.key.pub" "$cert_root/current/server.pem.pub"
      fi
    else
      rm -rf "$stage"
      if [ -s "$current/server.pem" ] && openssl x509 -checkend 1 -noout -in "$current/server.pem" >/dev/null 2>&1 && openssl verify -CAfile "$ca_cert" "$current/server.pem" >/dev/null 2>&1 && verify_tls_pair "$current/server.key" "$current/server.pem"; then
        echo 'Vhostra certificate renewal failed; retaining the previous verified certificate for retry.' >&2
      else
        echo 'Vhostra certificate renewal failed and no valid previous certificate is available.' >&2
        exit 67
      fi
    fi
    umask 022
  fi
fi

# CA and leaf material remains private (original 0600/0700 modes), while the
# host owner can inspect or remove its own managed certificate directory.
if [ "${VHOSTRA_REMAP_HOST_OWNERSHIP:-false}" = true ] && [ -n "${VHOSTRA_HOST_UID:-}" ] && [ -n "${VHOSTRA_HOST_GID:-}" ] && [ -d /etc/vhostra/certificates ]; then
  chown -R "$VHOSTRA_HOST_UID:$VHOSTRA_HOST_GID" /etc/vhostra/certificates
fi

if [ "${VHOSTRA_HTTPS:-false}" = true ] && [ "${VHOSTRA_WEB_SERVER:-openlitespeed}" = openlitespeed ]; then
  cat >> /usr/local/lsws/conf/httpd_config.conf <<'TLS'
listener VhostraTLS {
  address *:8443
  secure 1
  keyFile /etc/vhostra/certificates/current/server.key
  certFile /etc/vhostra/certificates/current/server.pem
  map Example *
TLS
  cat /etc/vhostra/openlitespeed/vhostra-tls-maps.conf >> /usr/local/lsws/conf/httpd_config.conf
  printf '}\n' >> /usr/local/lsws/conf/httpd_config.conf
fi

# Preserve the stock protected context's authentication policy while providing
# its empty managed directory for strict native configuration validation.
mkdir -p /var/log/vhostra /run/mysqld /var/www/html/protected
mkdir -p /var/lib/redis
if getent passwd redis >/dev/null && grep -Eq '^[[:space:]]*user[[:space:]]+redis([[:space:]]|$)' /etc/redis/vhostra.conf; then
  chown -R redis:redis /var/lib/redis
fi
ln -sfn /run/mysqld/mysqld.sock /tmp/mysql.sock
# This is a Vhostra-managed built-in document root. OLS deliberately rejects
# symlinks which leave its vhost root, so seed the immutable bundled source on
# first use instead of exposing it through a cross-root link. It remains in the
# same supervised runtime and survives container replacement on the host.
if [ -L /var/www/html/phpmyadmin ]; then rm /var/www/html/phpmyadmin; fi
if [ ! -f /var/www/html/phpmyadmin/index.php ]; then cp -a /usr/share/phpmyadmin /var/www/html/phpmyadmin; fi
# phpMyAdmin is seeded by the disposable runtime into Vhostra's built-in
# localhost root. Keep this managed directory host-owned for normal updates
# and cleanup; external Site document roots are never traversed here.
if [ -n "${VHOSTRA_HOST_UID:-}" ] && [ -n "${VHOSTRA_HOST_GID:-}" ]; then
  chown -R "$VHOSTRA_HOST_UID:$VHOSTRA_HOST_GID" /var/www/html/phpmyadmin
fi
# Configuration is Vhostra-owned runtime state, not user content. Render the
# config-auth secret only into PHP source (never an HTTP response or a client
# script) and refresh it on every disposable-container start.
sed "s/__VHOSTRA_PMA_PASSWORD__/${VHOSTRA_PMA_PASSWORD:?}/g" /usr/share/phpmyadmin/config.inc.php > /var/www/html/phpmyadmin/config.inc.php
chmod 0644 /var/www/html/phpmyadmin/config.inc.php
# Public Vhostra-owned files must be readable by the selected frontend worker.
chmod -R a+rX /var/www/html
# Validate generated native syntax before any managed web/database process starts.
/usr/local/bin/vhostra-web-server --validate
exec /usr/bin/supervisord -c /etc/supervisord.conf
