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
