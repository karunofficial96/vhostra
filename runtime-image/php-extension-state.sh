#!/bin/sh

# Shared by immutable-image preparation and the web entrypoint so LSPHP and
# Remi PHP toggle the same package-owned INI files. XML is a package group;
# libxml is a PHP core module and deliberately remains loaded when XML is off.
vhostra_extension_ini_matches() {
  extension="$1"
  ini_name="$2"
  case "$extension" in
    xml)
      case "$ini_name" in
        dom.ini|*-dom.ini|xml.ini|*-xml.ini|xmlwriter.ini|*-xmlwriter.ini|xmlreader.ini|*-xmlreader.ini|simplexml.ini|*-simplexml.ini) return 0 ;;
      esac
      ;;
    *)
      case "$ini_name" in
        "${extension}.ini"|*"-${extension}.ini") return 0 ;;
      esac
      ;;
  esac
  return 1
}

vhostra_configure_extension_dir() {
  dir="$1"
  extension="$2"
  enabled="$3"
  found=false

  for file in "$dir"/*.ini "$dir"/*.ini.disabled; do
    [ -f "$file" ] || continue
    ini_name=${file##*/}
    case "$ini_name" in *.ini.disabled) ini_name=${ini_name%.disabled} ;; esac
    vhostra_extension_ini_matches "$extension" "$ini_name" || continue
    found=true

    case "$file" in
      *.ini.disabled)
        if [ "$enabled" = true ]; then mv "$file" "${file%.disabled}"; fi
        ;;
      *.ini)
        if [ "$enabled" != true ]; then mv "$file" "$file.disabled"; fi
        ;;
    esac
  done

  [ "$found" = true ] || {
    echo "Vhostra build error: selected PHP extension ${extension} is unavailable in ${dir}" >&2
    return 65
  }
}
