# Vhostra 1.1.6 — Site Command Line and Help

Vhostra 1.1.6 makes PHP, Composer and WP-CLI tools available for registered Sites through the existing isolated command runner. It also improves Help and contextual guidance for common PHP and framework workflows.

## Site command line

- Added external `vhostra php`, `vhostra composer` and detected-WordPress `vhostra wp` commands.
- Automatically selects the deepest registered Site containing the current terminal directory, or accepts an explicit `--site` hostname, name or ID.
- Runs commands with the PHP version selected in Vhostra, as the verified non-root owner of the Site files.
- Uses a temporary, resource-limited container that mounts only the selected Site document root and is cleaned up after completion or cancellation.
- Captures command output and returns the command's exit code. Commands are non-interactive and may modify Site files or its configured database; review commands and keep backups before changes.

Examples:

```sh
cd /path/to/my-site
vhostra php --version
vhostra composer install --no-interaction
vhostra wp core version
vhostra php --site example.test --version
```

For Laravel, run Artisan from the project root containing `artisan`. Vhostra uses that root for the command while the web server can continue serving the `public/` directory:

```sh
vhostra php artisan route:list
vhostra php artisan migrate --pretend
```

## Help and usability

- Added local, searchable Help for PHP, Composer, WP-CLI, Laravel and Artisan, command restrictions, project and document roots, database access and troubleshooting.
- Added contextual command examples for WordPress, Laravel and general PHP Sites, with copy controls.
- Improved navigation, scrolling and keyboard focus when Help is opened from a Site.
- Help content and search run locally; examples are never executed automatically.

## Stability, security and privacy

- Preserved the existing command isolation, non-root execution and scoped Site mount.
- Commands are one line and limited to 4,096 characters; no interactive TTY or persistent shell session is provided.
- Node.js and npm are not included in the runner. Use a separate Node installation for Tailwind CSS, Vite and other Node-based tools.
- No telemetry, analytics, tracking or additional privacy-related data collection was introduced.

## Verification

- The production build and complete automated test suite passed (208 tests).
- Electron GUI acceptance verified Help search, copy controls, contextual Site navigation, scroll behavior, keyboard focus and light/dark layouts.
- Isolated Docker-backed acceptance verified actual PHP, Composer, WP-CLI and Laravel Artisan execution, including Site selection and cleanup.
- The release workflow verified Windows, macOS and Linux packages for x64 and ARM64 and checked the published asset manifest and SHA-256 checksums.

## Known limitations

- macOS packages are ad hoc signed and are not notarized; Windows packages are unsigned.
- Eleven moderate advisories remain in development and packaging tooling.
- Interactive commands, TTY workflows, persistent shell state, Node.js and npm are outside the Site command runner.
- Commands with write access can change Site files or databases. Review and back up project data before running migrations, dependency changes or updates.

## Downloads

Choose the installer for your operating system and processor architecture from the Assets section below. Verify the download against `SHA256SUMS` from this release.
