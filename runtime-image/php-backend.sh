#!/bin/sh
set -eu
version="${VHOSTRA_LSPHP_VERSION:?}"
# Apache and Nginx speak FastCGI to the matching Remi PHP-FPM package.
# OpenLiteSpeed runs the same PHP release through its separate LSPHP package.
exec "/opt/remi/php${version}/root/usr/sbin/php-fpm" --nodaemonize --fpm-config "/etc/opt/remi/php${version}/php-fpm.conf"
