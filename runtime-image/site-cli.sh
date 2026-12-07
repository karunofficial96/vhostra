#!/bin/sh
set -eu

# This short-lived container has only the selected Site bind-mounted. Keep its
# localhost database behavior compatible with WordPress's existing DB_HOST.
mkdir -p "${HOME:-/tmp/home}"
php_ini_dir="/etc/opt/remi/php${VHOSTRA_LSPHP_VERSION:?}/php.d"
cli_ini_dir=/tmp/vhostra-php.d
mkdir -p "$cli_ini_dir"
printf 'mysqli.default_socket=/tmp/mysql.sock\npdo_mysql.default_socket=/tmp/mysql.sock\nmemory_limit=512M\n' > "$cli_ini_dir/vhostra-local-db.ini"
export PHP_INI_SCAN_DIR="$php_ini_dir:$cli_ini_dir"
/usr/bin/socat TCP4-LISTEN:3306,bind=127.0.0.1,reuseaddr,fork TCP4:vhostra-mariadb:3306 >/dev/null 2>&1 &
/usr/bin/socat UNIX-LISTEN:/tmp/mysql.sock,unlink-early,mode=0666,fork TCP4:vhostra-mariadb:3306 >/dev/null 2>&1 &
sleep 0.15
exec "$@"
