# Site command line

Vhostra provides a small command runner for commands that belong to one registered Site. It is available in **Sites → Site details → Site command line**, and through the installed `vhostra` command. It reuses Vhostra's existing Site runner; it is not a general-purpose terminal.

## Run a command in the app

1. Start Vhostra's services if your command needs MariaDB.
2. Open **Sites** and find the Site.
3. Enter one command, such as `php --version`, then select **Run command**.
4. Read the captured output and exit code. Exit code `0` means success. A non-zero code is reported by the command and may need investigation.

The runner never runs examples automatically. It starts a temporary, resource-limited, non-root container for each submitted command. Only the selected Site's registered document root is mounted read/write. The container is removed after completion or cancellation. Output is bounded and commands have a time limit. `Ctrl+C` cancels an external CLI command and triggers runner cleanup.

## Use the external CLI

Open a terminal in a registered Site folder and use `vhostra`. Automatic selection detects the deepest registered Site root containing the current directory, including nested folders. You can select a Site explicitly by hostname, name or ID:

```sh
cd /path/to/my-site
vhostra php --version
vhostra composer --version
vhostra wp --info
vhostra php --site example.test --version
```

The `wp` command is accepted only when Vhostra detects WordPress core files in that Site's registered root. `php` and `composer` are available for registered Sites. Existing `vhostra php status`, `versions`, `select` and extension-management commands continue to manage Vhostra's selected PHP runtime.

## PHP extension synchronization

The selected PHP extension configuration is the desired state used to build Vhostra's immutable runtime image. An enabled optional extension is installed for both the selected web implementation and the matching Remi PHP CLI; a disabled extension remains installed but its INI module is disabled in both. XML is one package and must provide `dom`, `xml`, `xmlwriter`, `xmlreader`, and `SimpleXML` in both contexts.

Install, enable, disable, and remove operations persist intent as a single runtime operation. Vhostra builds and starts an isolated candidate, checks the selected web PHP modules, then probes PHP through the same `/usr/local/bin/vhostra-site-cli` entrypoint and Remi INI scan directory used by fresh Site CLI containers. It promotes only after both sides and runtime health pass. On failure, the prior runtime is recovered and saved extension settings are restored. A request that already matches both contexts returns without rebuilding.

The extension inventory reports requested state, package presence, web PHP availability, Site CLI availability, removability, and pending or failed reconciliation separately. It does not claim full availability when either applicable runtime is missing the module. Reverse RPM dependency checks prevent removal of a package required by the base runtime or another installed package; the PHP screen omits its Remove action and the command layer also rejects it. Site commands (`php`, `composer`, `wp`, or framework commands such as `php artisan`) use the immutable selected image and never install extension packages on invocation. Changing PHP version or web server regenerates the correct distribution-specific package set from saved intent; no LSPHP extension binary is copied into Remi PHP or vice versa. Runtime recreation and application upgrades use the same saved settings when regenerating the image.

Composer itself runs under the Site's selected PHP runtime. Its version, the runtime's PHP version, installed PHP extensions, the project's declared platform requirements, and the dependency framework's compatibility are separate concerns. `composer check-platform-reqs` checks PHP and extension requirements for the installed dependency set; `composer check-platform-reqs --no-dev` checks production requirements. A successful command does not establish that every Laravel version or third-party package supports that PHP version, that dependency resolution has no security advisories, or that application behavior is compatible. Vhostra does not bypass Composer platform checks or security advisories. During the PHP 8.1 matrix test, Laravel 10 dependency resolution was blocked by current security advisories; a safe synthetic platform fixture was used instead.

Native Linux ARM64 runtime checks passed for PHP 8.1, 8.2, 8.3, 8.4 and 8.5 with OpenLiteSpeed, Apache and Nginx. The detailed results and unverified platforms are in the [PHP extension compatibility matrix](php-extension-compatibility-matrix.md).

The non-publishing Site CLI acceptance workflow passed on candidate commit
`83dbf51b7e38d81625e1253d2bece7e8c182a341` (run
[49159164204](https://github.com/karunofficial96/vhostra/actions/runs/49159164204)).
It exercised PHP 8.4.28, Composer 2.11.3, WP-CLI 3.0.1, Laravel/Artisan, and
PHP/web/combined runtime switches with an existing XML extension selection.
The separate 15-combination matrix is the evidence for explicit fresh Site CLI
XML module probes and Composer `check-platform-reqs` with and without dev
requirements; those exact checks were not part of this acceptance job.

The updated 1.1.9 candidate Site CLI acceptance passed on commit
`23174c84f8ae833c1cfa4327073ca6b28a90db3e` ([workflow run
49221579867](https://github.com/karunofficial96/vhostra/actions/runs/49221579867)).
The packaging workflow also passed on that commit with a blank tag and
`publish=false` (run
[49221579731](https://github.com/karunofficial96/vhostra/actions/runs/49221579731));
all ten installer artifacts and their checksums are recorded in the
[1.1.9 candidate release notes](release-notes-v1.1.9.md).

The 1.1.9 maintenance candidate was additionally tested in disposable native
Linux ARM64 OpenLiteSpeed runtimes for PHP 8.1–8.5. Each Site CLI reported
Composer 2.11.4, completed a Composer package installation using ZIP archives,
and passed platform checks. The PHP 8.4 fixture also verified ZIP extraction,
real Unicode `mbstring` behavior, PHPUnit execution, at least 100 MiB available
for Composer cache, and selected ZIP/mbstring persistence after a runtime
restart. It ran with a 512 MiB bounded `/tmp` tmpfs mounted `noexec`, `nosuid`
and `nodev`. This is focused OpenLiteSpeed coverage, not another 15-combination
matrix. PHP 8.1 Composer execution is verified independently of Laravel
framework support; the existing PHP 8.1 Laravel 10 security-advisory limitation
still applies.

### Existing installation upgrade

Follow the [Vhostra 1.1.8 upgrade procedure](upgrade-v1.1.8.md) or, after release, the [1.1.9 upgrade guide](upgrade-v1.1.9.md). For Laravel Composer work, `zip` and `mbstring` are optional managed PHP extensions and may need to be selected; neither Composer platform requirements nor security checks should be bypassed. Existing installs must manually reconcile optional extensions that were installed only inside the old runtime container; Vhostra cannot reliably infer which such package changes reflected user intent. PHP/server/extension candidate changes require healthy MariaDB and fail before candidate creation when it is stopped or unavailable. See the [compatibility matrix](php-extension-compatibility-matrix.md) for actual lifecycle evidence and platform gaps.

Candidate validation uses Vhostra's existing isolated runtime recovery workflow, including temporary copies/snapshots; allow additional disk space and time for a change. Runtime package availability may differ by architecture or repository. If a requested extension is not available for both selected PHP distributions on the current platform, validation fails safely and the existing runtime remains active. See [AlmaLinux runtime](almalinux-runtime.md) for the supported package base and platform notes.

The package provides PATH integration through its existing platform installer. On macOS, install the command from **About → Command-line tool**. Linux packages install the launcher with the package; AppImage users can install its wrapper from About (the user's `~/.local/bin` must already be on `PATH`). Windows installers add the installed command directory to the current user's `PATH`; open a new terminal after installation. In a source checkout, build first and run `npm run cli -- <arguments>`.

## PHP CLI

PHP runs with the version selected in Vhostra Settings. These examples inspect PHP or validate syntax:

```sh
vhostra php -v
vhostra php -l index.php
vhostra php -r 'echo PHP_VERSION, PHP_EOL;'
```

`php -r` executes the supplied PHP code. It can access files and databases available to the Site owner, so treat custom code as a write-capable command.

## Composer

Composer reads a project's `composer.json` and manages PHP dependencies. Run it from the Site project directory:

```sh
vhostra composer --version
vhostra composer show
vhostra composer install --no-interaction
```

`show` inspects installed packages. `install` can download dependencies and write `vendor/` and `composer.lock`; it modifies Site files and may use network access. Review package scripts before running Composer on an unfamiliar project.

Official documentation: [Composer](https://getcomposer.org/doc/).

## WordPress and WP-CLI

WP-CLI is enabled only for a detected WordPress Site. `wp --info`, `core version`, `plugin list` and `theme list` inspect the local installation. Examples that update plugins, change options, import SQL or run search-and-replace can modify Site files or its database:

```sh
vhostra wp --info
vhostra wp core version
vhostra wp plugin list
vhostra wp theme list
vhostra wp plugin update --all
```

The update example changes plugin files. Keep a backup first. The normal `wp` commands work from a nested project directory because the current directory is selected inside the Site mount; WP-CLI's own project discovery still applies.

Official documentation: [WordPress developer documentation](https://developer.wordpress.org/cli/commands/).

## Laravel and Artisan

For Laravel, the registered Site root is the project root containing `artisan`, `composer.json` and typically `public/`. The web server uses `public/` as its document root; PHP and Composer commands run from the project root. The external `php artisan` command automatically starts at the project root when the marker file exists:

```sh
vhostra php artisan --version
vhostra php artisan route:list
vhostra php artisan migrate --pretend
vhostra php artisan migrate
vhostra composer install --no-interaction
```

`route:list` inspects routes. `migrate --pretend` previews migrations where supported. `migrate` changes the configured database and should be run only after a backup and configuration check.

Official documentation: [Laravel Artisan](https://laravel.com/docs/artisan).

## Project and document roots

Each command is scoped to the registered Site document root, mounted into the temporary container at `/workspace`. The app starts at that root. The external CLI selects a Site from the terminal's current working directory. For nested Sites it selects the most specific registered root. Use `--site <hostname|name|id>` if the terminal is outside every Site root. It will reject using an explicit parent Site when the current directory belongs to a more-specific registered child Site.

For Laravel, the project root and document root are different: the project contains `artisan`, while the web server's public document root is `public/`. Vhostra detects this layout when its Laravel markers are present. For WordPress, WP-CLI requires detectable core files at the registered Site root.

## Database access

The temporary runner joins Vhostra's existing MariaDB network and provides the configured local connection bridge. MariaDB must be running. Use the database name, account, password and host configured by the application. A command can change database content if it performs migrations, imports, updates or custom SQL. Vhostra does not execute migrations or example commands automatically.

## Supported commands and restrictions

- The app runner accepts one shell command line, up to 4,096 characters. The external CLI exposes `php`, `composer` and detected-Site `wp` arguments through that runner.
- External commands require a registered non-built-in Site. Use `--site` to select it explicitly.
- Commands run as the Site's verified non-root file owner and have CPU, memory and process limits. The Site mount is writable so project tools can work.
- Each command uses a fresh, temporary container. Container `/tmp`, shell variables and process state do not persist between commands.
- The runner captures stdout/stderr and exit status, but it has no interactive TTY, shell session, password prompt or stdin workflow. Keep commands on one line; use non-interactive flags when the tool supports them.
- Commands can change Site files or the configured database. Only run commands you understand and back up important data first.
- Composer or WP-CLI may use network access after explicit submission. PHP code may also make network requests.
- Node.js and npm are not included. Install Node separately and run Node-based tools such as Tailwind CSS and Vite outside Vhostra's temporary Site command runner. Vhostra can serve generated static files from the Site.

## Troubleshooting

**No registered Site contains the terminal directory:** `cd` into a registered document root or pass `--site example.test`. Check **Sites** for the exact Site name and root.

**The Site selector is ambiguous:** select by Site ID, or change to the project folder belonging to the intended Site.

**WP-CLI says WordPress is not detected:** Vhostra checks for `wp-load.php` and `wp-includes/version.php` in the registered root. Select the actual WordPress core root in Sites if that is where the installation lives.

**A command asks for input or hangs:** this runner is non-interactive. Use a documented non-interactive option, or perform that workflow with an interactive tool outside the temporary runner.

**Database connection refused:** start MariaDB, then check the application's connection host, database, user and password. Review the command output and Vhostra Logs without sharing secrets.

**Composer reports missing extensions or package errors:** check the output, selected PHP version and project dependency requirements. The CLI uses the same selected PHP version as the web runtime.

**Permission denied:** the container runs as the verified Site owner. Check the host folder's ownership/ACL and permissions. Vhostra does not elevate command privileges.

**Need Node, npm, Tailwind or Vite:** install Node separately and use its own terminal tooling. Those executables are not available in this runner.

## Official references

- [PHP command-line usage](https://www.php.net/manual/en/features.commandline.php)
- [Composer documentation](https://getcomposer.org/doc/)
- [WP-CLI commands](https://developer.wordpress.org/cli/commands/)
- [Laravel Artisan](https://laravel.com/docs/artisan)
