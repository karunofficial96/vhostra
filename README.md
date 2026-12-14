<p align="center">
  <img src="src/assets/vhostra-logo-light.png" alt="Vhostra" width="420">
</p>

Vhostra (VHost Runtime Applications) is a lightweight, cross-platform graphical local PHP development environment. It is designed around one shared runtime: many local websites use one selected web server, one selected PHP version, and shared supporting services.

**Local development only.** Vhostra runs on your own computer and is not a production hosting control panel. Its runtime and security model are intended for local development, not an Internet-facing server. A Site/vhost configuration export is for local Vhostra configuration; it is not automatically ready for production. If you use one as a starting point on another server, manually review and edit paths, domains, ports, TLS certificates, permissions, logging, security and deployment settings. **Export Database for Production** is a separate SQL database workflow and does not deploy or configure a Site.

## Source and Licensing

Vhostra's source is publicly viewable, but no software license is currently granted for Vhostra itself. Third-party software, fonts, icons, and assets retain their own terms; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

> Development status: Vhostra persists settings and site/neutral-vhost definitions locally, creates a protected localhost welcome page, and manages its dedicated web/PHP runtime and independent persistent MariaDB container. The current desktop UI includes real MariaDB management, phpMyAdmin launching, port checks, hosts-file integration, PHP extension discovery, and runtime lifecycle controls. Portable JSON configuration import/apply and verified configuration-location migration are implemented. Bounded Apache/Nginx/LiteSpeed configuration import, first-run onboarding, and visible-only resource monitoring are implemented. First-run Vhostra JSON backup restoration and protected reset are implemented. Dashboard previews are captured locally and cached. Backups from unrelated formats remain outside the supported workflows.

![Vhostra Dashboard with shared runtime controls and host-backed Sites](docs/images/dashboard.png)

*Dashboard in a fresh profile, before starting services.*

## Features

- Electron desktop application for macOS, Windows, and Linux
- React, TypeScript, Vite, and Tailwind CSS interface
- Responsive, collapsible navigation for Dashboard, Sites, Database, phpMyAdmin, PHP, Services, Resources, Logs, and Settings
- Dashboard and tray backed by the same real Docker-runtime status, with Start, Stop, and Restart actions
- Add, edit, and remove site definitions without changing document-root files
- Native document-root folder selection and secure OS-default browser opening for local site URLs
- Persisted selected web server, PHP version, and Redis/Memcached preferences
- First-run defaults of OpenLiteSpeed and the latest supported PHP policy (currently PHP 8.5)
- Protected, server-neutral `http://localhost/` definition with a static host-side Vhostra welcome page
- System tray/menu-bar entry that keeps Vhostra available after its window closes
- Configuration bundle export, validation preview, and import
- Typed, server-neutral virtual-host model used for portable imports and server configuration generation
- Typed local-first storage layout, configuration ownership, snapshot, and portable bundle models
- Exact-source macOS, Windows, Linux, window, and favicon application icons
- Authoritative branding assets derived directly from `logo/logos.png`
- PHP extension inventory distinguishes requested state, package presence, and effective module availability in both the selected web PHP and fresh Site CLI PHP; managed optional packages are included for both matching PHP distributions
- Zend OPcache preference and `cwebp` support (enabled by default); `cwebp` is supplied by the runtime’s `webp` package and validated in the runtime health check
- Hosts-file mappings for virtual-host hostnames and aliases, using a narrow elevation prompt rather than running the app with permanent administrator privileges
- Three exclusive service startup choices and a separate Launch Vhostra on Login checkbox; fresh profiles default to Run Services When Vhostra Opens

## Architecture summary

Vhostra runs exactly one global web server and exactly one global PHP runtime at a time. Websites are vhosts within that shared environment—not individual stacks. MariaDB and phpMyAdmin are required shared services; Redis and Memcached are optional shared services.

Supported web servers: Apache, Nginx, and OpenLiteSpeed. Only the selected implementation is used.

Supported PHP versions: PHP 8.1, 8.2, 8.3, 8.4, and 8.5.

### First-run environment defaults

New Vhostra profiles select OpenLiteSpeed. PHP uses a `latestSupported` policy: it resolves from the supported PHP-version list rather than embedding a permanent version value; at present that resolves to PHP 8.5. MariaDB and phpMyAdmin remain required shared services. Redis and Memcached remain optional and disabled by default. All of these preferences are persisted when changed.

Vhostra also creates a protected, server-neutral localhost site definition at `http://localhost/`. Its document root is created under Vhostra's host-side data directory and contains a lightweight static Tailwind welcome page with current saved preferences, runtime status, and links to configured sites. When services are running, it is served through the selected web server rather than Electron or Vite.

## Docker runtime and ports

Docker Desktop (or a compatible Docker Engine with the Compose plugin) is required. The desktop app and bundled CLI search PATH and bounded platform installation locations, then perform one bounded daemon check when needed. Start Services checks required host ports before creating the Vhostra-only Compose project.

- `http://localhost:9000` is the Vite development UI only.
- `http://localhost/` is the Vhostra managed local web-server entry point.
- `http://localhost:9080/` is phpMyAdmin. Its image keeps internal port 80; only the host binding is 9080.

Vhostra checks the configured HTTP, phpMyAdmin, and MariaDB ports before startup (defaults 80, 9080, and 3306). Port 443 is optional: when only HTTPS is occupied, Vhostra can continue on HTTP and reports the owner. Required port conflicts are reported together and startup stops without modifying the owner.

### Docker setup

If Docker is missing, Vhostra opens normally and shows a Docker setup state. **Install Docker** opens the official platform guide; Vhostra does not download or install third-party software automatically. Review Docker’s installer and terms there. **Choose Docker** accepts a locally selected executable after validation and stores that path only in the local configuration. **Check Again** runs one bounded check. If Docker is installed but stopped, **Start Docker** launches the installed desktop application where supported and waits for readiness with a finite timeout. On Linux, start the installed Engine/Desktop service using your distribution’s normal mechanism, then select Check Again. Docker failures do not prevent local documentation and settings from opening.

Official guides: [macOS](https://docs.docker.com/desktop/setup/install/mac-install/), [Windows](https://docs.docker.com/desktop/setup/install/windows-install/), and [Linux Engine](https://docs.docker.com/engine/install/). Vhostra never alters another Docker project or globally prunes Docker resources.

## Local-first storage and persistence

Vhostra keeps its application data in Electron's platform-specific `userData` location, under a `vhostra` directory. Website document roots are normal user-selected or user-created host directories, not application-managed container paths. The runtime bind-mounts each document root and only the required Vhostra-managed host locations into disposable containers.

The typed storage layout is platform-aware: Electron provides the platform's application-data root for macOS, Windows, or Linux, and the layout derives Vhostra paths from that input. The code does not assume a macOS-only path. Persistent locations include:

- Vhostra settings; site definitions; and neutral virtual-host definitions
- source, imported, custom, and generated configuration
- Apache, Nginx, OpenLiteSpeed, PHP/php.ini, MariaDB, phpMyAdmin, Redis, and Memcached configuration
- public certificates and separately protected private keys
- MariaDB persistent data, logs, backups/snapshots, and configuration exports
- screenshot cache files associated with site definitions

The implemented store persists settings in `settings.json`, plus one site definition and neutral vhost definition per JSON file. Deleting a site removes only those definition files; it never removes the selected document root. Container removal, replacement, or a later runtime switch must not remove website content, databases, settings, vhost definitions, configuration files, certificates, or persistent logs.

The built-in localhost definition is intentionally protected from normal deletion in the desktop UI and store. Its host-side root and generated welcome-page files remain inspectable.

### Configuration ownership

Vhostra distinguishes three configuration layers:

1. **Vhostra source configuration** — the portable source of truth: settings, sites, and neutral vhosts.
2. **User-editable/custom configuration** — explicit additions owned by the user and never silently overwritten.
3. **Generated runtime configuration** — inspectable Apache/Nginx/OpenLiteSpeed/PHP/service files rendered from source configuration for the selected runtime.

Changing the global server renders a new target-server configuration from the neutral vhost model. Imported directives that cannot be made portable are retained as preserved directives and/or reported with compatible, warning, or unsupported classifications.

## Configuration import, export, and recovery

The architecture defines a portable `vhostra/config-bundle` manifest with schema version `1`. The current Export Configuration action writes an all-configuration JSON bundle containing settings, site definitions, and neutral vhost definitions. Preview Import validates a selected bundle; Import Configuration creates a local backup, adds non-conflicting definitions, refreshes runtime configuration, and requests scoped hosts mappings. Each Site can also export on-demand Apache, Nginx, or OpenLiteSpeed virtual-host configuration generated from its canonical definition for local development. These files are not production-ready; adapting one for another server requires manual review and editing. OpenLiteSpeed exports one portable Vhostra Site JSON file that preserves the hostname, aliases, root and supported settings. Import the file through Sites to recreate one Site. Vhostra generates OpenLiteSpeed listener/domain mapping and virtual-host configuration separately when applying the Site to its runtime. Native OpenLiteSpeed configuration directories remain supported as import sources. Imported directives requiring review remain inactive in incompatible exports.

The Database page can save a local MariaDB SQL dump for deployment elsewhere. Production URL and root directory describe the destination; Vhostra leaves application data unchanged because generic SQL replacement can corrupt serialized or application-specific values. Update those values with the application's supported tools after deployment. Exports do not upload or deploy data.

By default, a portable configuration bundle excludes website content, database contents, passwords/secrets, and private TLS keys. Those require separate, explicit backup/export behavior. Imports create a local recovery snapshot before applying validated site definitions. Migration copies and verifies managed data before switching locations; runtime replacement retains verified configuration and an image lease until promotion/recovery succeeds.

## External browser and screenshots

Clicking a saved site URL, preview, or external-link button opens the validated `http` or `https` URL with the operating system's default browser via Electron's main-process `shell.openExternal` API. Websites are never opened in a Vhostra `BrowserWindow`; the renderer remains isolated with `contextIsolation` enabled and `nodeIntegration` disabled.

Dashboard previews use a screenshot only when a site's definition references a real supported image file in Vhostra's host-side screenshot cache. Otherwise, Vhostra shows a generating or unavailable state. Missing/stale previews are captured locally on Dashboard visibility, with explicit Refresh Preview, a first-screen desktop viewport, compressed host JPEG cache and bounded visual readiness. No screenshot service receives Site URLs or content.

## Tray and application lifecycle

Vhostra creates a platform tray/menu-bar icon and keeps the application available after its primary window is hidden. Settings provides a persisted close-button policy: minimize to the tray (the default), quit while keeping the Vhostra runtime running, or stop only Vhostra-managed services and then quit. Native application-menu Quit, tray Quit and sidebar Quit open **Quit Vhostra?** with **Quit Vhostra and Keep Services Running**, **Quit Vhostra and Stop Services**, and **Cancel**. Keep exits Electron/tray completely; Stop first verifies both web/PHP and MariaDB stopped. Title-bar Close retains its saved policy. The tray shows Open Vhostra only while the window is hidden/minimized; the in-window menubar is removed on Windows/Linux.

Start, Stop, and Restart actions—including individual active-web-server, MariaDB, Redis, and Memcached controls when the runtime supports them—use the same Vhostra-only runtime controller in the Dashboard, Services workspace, tray, and CLI. They operate only against the generated `vhostra` web project and `vhostra-database` MariaDB project and never target unrelated Docker resources.

## Bind mounts

Docker configuration uses explicit host-to-container mount plans. Host paths and container paths are separate typed values. Document roots, generated runtime configuration, persistent database data, certificates, and persistent logs can be mounted according to their purpose and access mode. Containers remain disposable runtime infrastructure; they are never the sole owner of user data.

## Docker isolation and safety principles

The Docker layer uses the dedicated `vhostra` web/PHP Compose project and independent `vhostra-database` project, exact ownership labels/mount checks, and an internal database network. It invokes Compose only against Vhostra's generated project file; it never uses global cleanup or broad Docker stop/remove operations. Website roots, generated configuration, database data, logs, certificates, and service configuration are host bind mounts. A server/PHP change checks a candidate web runtime on temporary ports against the same independent MariaDB container, then promotes only the web/PHP service. It never copies a datadir, stops/restarts the DB, or rebuilds its image for a PHP/frontend change. An intentionally stopped DB stays stopped during a web switch. Legacy recovery never restarts a database-bearing web image alongside the independent DB. Failed promotion restores the verified previous configuration and image. If recovery fails, Vhostra retains recovery files and reports their location.

Security configuration for generated runtimes includes `expose_php=Off` and web-server response version hiding where supported.

## Native configuration import and conversion

Sites → Import existing server configuration previews Apache VirtualHost blocks, Nginx server blocks, self-contained OpenLiteSpeed vhconf files and compatible LiteSpeed Enterprise text configuration. Choose the source server when detection is ambiguous. The desktop chooses individual source configuration files; there is no LiteSpeed installation-directory workflow. The CLI parser can still read a bounded self-contained legacy source tree for conversion; this never selects a runtime configuration directory. It does not read arbitrary external includes, private keys or the old installation's other files.

Import converts explicit hostnames/aliases, absolute document roots, safe index filenames, HTTP/HTTPS intent and supported permalink intent into canonical `virtual-hosts/*.json`. Apache/OLS retain existing site `.htaccess`; Nginx supports the standard PHP front-controller fallback. Custom rewrites, access policies, handlers, listener settings and proprietary directives require review and remain inactive source metadata. Unsupported Enterprise XML/server-global formats are reported as invalid or requiring manual review. This is a limited conversion, not a promise of lossless equivalence. Preview reports Converted, Converted with warnings, Requires review or Invalid; preserved unsupported directives are shown separately. Review access restrictions before accepting warnings.

The original source stays unchanged. Raw native source is retained in local canonical records with mode 0600, with a 4 MiB duplicated original-source budget per import; ordinary state IPC omits raw source bytes; default secret-free exports omit raw source and unclassified preserved directives because they may contain credentials. Default portable exports and automatic import snapshots omit that unclassified source text; the original local canonical records retain it. Ten completed automatic import snapshots are kept. Unknown/failed recovery artifacts are preserved.

Generated native files live in `configuration/generated` and the existing `runtime/{apache,nginx,openlitespeed}` host directories. Generation runs on configuration actions, with no polling parser or filesystem synchronization timer. Switching an existing runtime—including a stopped runtime—validates a candidate, promotes and checks the runtime, restores stopped state when appropriate, and only then removes exact obsolete artifacts carrying the Vhostra ownership marker. Canonical JSON, document roots, databases, Hosts mappings, imported source and unmarked files remain. Rollback restores host-generated copies along with the prior runtime configuration/image.

## First run and resources

Genuine first launch shows welcome, System/Light/Dark appearance, OpenLiteSpeed/Apache/Nginx selection, backend-supported PHP versions (latest by default), optional Redis/Memcached (none by default), and review. Nothing starts until Set Up Vhostra. Setup uses actual runtime operations/progress and records completion only after verified running state; failure preserves choices for retry. Valid existing settings, verified prior runtime state or an existing valid user site bypasses onboarding. Theme, web server, PHP and both independently supported optional caches remain configurable through Settings.

Resources shows Electron CPU and summed process working sets, exact managed runtime container CPU/RAM, categorized local files, managed Docker images/cache and writable layers. Shared memory/image layers are labeled; totals are logical attributed sizes, not exclusive physical disk consumption. External document roots, other Docker projects and Docker Desktop overhead are excluded. Samples run every eight seconds only while visible; requests coalesce and storage scans are bounded/cached for five minutes with explicit refresh. The localhost page has its own browser-local Light/Dark/System choice and icons, with live OS appearance changes.

Vhostra's native main window chooses a fixed size that fits the current display work area at launch. Users cannot drag-resize it; maximize/zoom and fullscreen are disabled through Electron where supported. On Linux, Vhostra reverses native maximize events when delivered, though some window managers may still show the control. Minimize, close, tray and restore behavior remain available. Content scrolls inside the window when needed. See [Electron BrowserWindow](https://www.electronjs.org/docs/latest/api/browser-window).

## CLI commands

The packaged desktop app includes a `vhostra` launcher. On macOS, run `/Applications/Vhostra.app/Contents/Resources/bin/vhostra help` if you installed the app in Applications; use the corresponding bundle path if you put it elsewhere. You may add that `bin` folder to your shell PATH yourself. On Linux the launcher is beside `VhostraDesktop`, and on Windows `vhostra.cmd` is beside `Vhostra.exe`. Vhostra does not change your PATH or shell profile. A source checkout can use `npm run cli -- help` after `npm run build`. All runtime commands share the desktop store/controller and exact managed Compose scope.

```sh
vhostra status [web|apache|nginx|openlitespeed|php|mariadb|phpmyadmin|redis|memcached]
vhostra start|stop|restart [web|apache|nginx|openlitespeed|mariadb|redis|memcached]
vhostra sites list
vhostra sites add /path/site.json
vhostra sites edit SITE_ID /path/site.json
vhostra sites remove SITE_ID
vhostra sites repair [SITE_ID]
vhostra config export|preview|import /path/backup.json
vhostra database list
vhostra database create NAME USER [utf8mb4|utf8|latin1]
vhostra database import|export NAME /path/database.sql
vhostra database repair|delete NAME
vhostra reset
vhostra runtime status|start|stop|restart
vhostra service list
vhostra service web|mariadb|redis|memcached status|start|stop|restart
vhostra web status|start|stop|restart
vhostra mariadb status|start|stop|restart
vhostra php status|versions
vhostra php select 8.4
vhostra php extensions list
vhostra php extension install|remove|enable|disable apcu
vhostra opcache status|enable|disable
vhostra redis status|enable|disable|start|stop|restart
vhostra memcached status|enable|disable|start|stop|restart
vhostra cwebp status|enable|disable
vhostra vhost list
vhostra hosts status|repair [hostname]
vhostra import preview /path/site.conf nginx
vhostra import apply /path/site.conf nginx --accept-warnings
```

Use one alternative per `|` above. Hosts commands verify canonical ownership and use the same scoped administrative mutation path as the desktop. Before protected writes, Vhostra keeps a private local recovery snapshot; it retains ten completed snapshots. The elevated operation verifies the write before removing only its own transient native backup; failed/ambiguous native and local recovery remain available. Exit 0 indicates success, 1 backend/validation failure, 2 invalid import/unresolved mappings or failed/unavailable status target, and 64 invalid command usage. Cache status reports actual Supervisor state as well as saved enablement. A source import with unsupported directives requires preview/review and `--accept-warnings`; imports do not activate source text. Commands dispose temporary listeners/watchers on exit.

## System requirements and prerequisites

- Node.js 20 or newer (development)
- npm 10 or newer (development)
- Docker Desktop or a compatible Docker/Compose installation for runtime management
- macOS, Windows, or a supported Linux distribution

## Installation and development

For published desktop packages, see the [installation guide](docs/install.md) for macOS, Windows and Linux. Download Vhostra from the [official GitHub Releases page](https://github.com/karunofficial96/vhostra/releases). Docker with Compose is a separate prerequisite for starting managed services.

### macOS Security Notice

Vhostra uses ad hoc code signing; it is not signed with an Apple Developer ID certificate or notarized by Apple. Gatekeeper may show an Apple verification warning. That warning alone does not prove the app contains malware. Download only from the [official GitHub Releases page](https://github.com/karunofficial96/vhostra/releases), and verify the download before approving it.

1. Download the macOS DMG for your Mac and [verify its checksum](docs/install.md#macos). Then open the DMG and drag Vhostra to Applications.
2. Try opening Vhostra normally. If macOS blocks it, click **Done** if offered.
3. Open **System Settings → Privacy & Security**, scroll to **Security**, and click **Open Anyway** for Vhostra if available.
4. Authenticate and confirm only if you trust the source and verified the download. [Apple explains this per-app option](https://support.apple.com/guide/mac-help/open-a-mac-app-from-an-unidentified-developer-mh40616/mac). See the [full macOS instructions](docs/install.md#macos-gatekeeper-and-apple-notarization) if the option does not appear or macOS reports damage.

### Run from source

```bash
npm install
npm run dev
```

`npm run dev` starts Vite and opens Electron. For browser-only interface development, use:

```bash
npm run dev:web
```

The Vite development UI binds to `127.0.0.1:9000`; it is separate from Vhostra's real localhost web-server port and phpMyAdmin port 9080.

## Build and validation

```bash
npm run typecheck
npm run build
```

The build compiles the React renderer and Electron main process. The [distribution workflow](.github/workflows/package-native.yml) builds ten platform packages and verifies their checksums and packaged launchers. See the [distribution notes](docs/distribution.md) for the artifact matrix, the [published v1.1.8 release notes](docs/release-notes-v1.1.8.md), and the [prepared v1.1.9 maintenance notes](docs/release-notes-v1.1.9.md). Version 1.1.8 is the latest published release; 1.1.9 is a candidate and has not been tagged or published.

## Project structure

```text
electron/          Electron main-process entry point
  store.ts          Persistent settings, sites, vhosts, bundle, and screenshot-cache store
  preload.ts        Narrow IPC bridge for renderer actions
src/
  assets/          Derived logo, favicon, and application icon assets
  components/      Reusable renderer components (reserved for growth)
  types/           Environment, vhost, desktop bridge, local storage, and portable bundle models
  App.tsx          Application shell and persisted-site/dashboard UI
  welcome/         Static localhost welcome-page source
  styles.css       Tailwind entry point and small global rules
build/             Native app and tray packaging assets
  icon.icns         macOS application icon derived from the source artwork
  icon.ico          Windows application icon derived from the source artwork
  icons/            Linux PNG icon sizes derived from the source artwork
logo/logos.png     Authoritative user-supplied branding source
test/               Persistent-store and URL-safety tests
```

## Current limitations

Automatic Site management requests elevation to create/remove only its own marked hosts-file mappings for sites and aliases. The explicit manual Hosts editor supports reviewed full-file changes. It captures local homepage viewport previews; arbitrary external backups remain unsupported. Native configuration import is limited to the documented convertible text formats; unsupported directives remain inactive and visible. Configuration imports create a local backup, and configuration migration retains the source until destination health checks succeed. A cancelled elevation request during creation/import preserves the new definition and reports missing mappings. An existing Site edit restores its previous canonical/runtime definition if native validation or Hosts elevation fails.

## PHP extensions and cwebp

Vhostra supports PHP 8.1, 8.2, 8.3, 8.4 and 8.5 with OpenLiteSpeed, Apache or Nginx. Native Linux ARM64 verification passed all 15 PHP/web-server combinations. OpenLiteSpeed web requests use LSPHP; Apache and Nginx use PHP-FPM. Site CLI commands use the matching-version Remi PHP distribution. These are separate PHP builds, so extension packages and INI settings must be handled for both rather than sharing binaries.

The PHP screen distinguishes persisted desired state, package presence and effective web/CLI module availability. Composer runs with the Site's selected PHP version. `composer check-platform-reqs` (and `--no-dev`) checks the installed project's declared PHP and extension requirements; this does not guarantee that a particular Laravel release or third-party dependency supports that PHP version, that resolution is free of security advisories, or that the application itself is compatible. Do not bypass platform checks or Composer's security advisories.

Changing an optional extension persists desired enabled/disabled state and reconciles an immutable runtime image. Vhostra builds an isolated candidate and validates package installation, served web PHP modules, fresh Site CLI modules and runtime health before promotion. Failed validation restores the previous runtime and saved settings. If the active image already satisfies the requested state, Vhostra avoids rebuilding. Fresh CLI containers use the same selected runtime image; packages are never installed ad hoc when a command runs.

PHP, web-server and PHP extension changes require MariaDB to be running and healthy while the candidate is built and its isolated Site/database snapshot is checked. If MariaDB is intentionally stopped or unhealthy, Vhostra reports the prerequisite before creating a candidate; it does not start the stopped database or replace the working runtime. Start MariaDB in Services and retry the change. See the [focused transition verification and upgrade guidance](docs/php-extension-compatibility-matrix.md).

XML is handled as one package group providing DOM, XML, XMLWriter, XMLReader and SimpleXML; core `libxml` remains loaded when that group is disabled. Package dependency metadata protects extensions required by the base runtime or another installed package. MySQL driver modules are required and cannot be removed. Redis and Memcached are managed with their optional services: their packages are not removable through the extension screen, and the PHP modules are made available to both SAPIs when the corresponding service is enabled. The inventory identifies effective web and CLI state separately, including cases where a module is not loaded in one SAPI.

The compatibility matrix includes representative extension checks, not a full install/remove lifecycle for every extension on every PHP/server combination. Composer platform checks were exercised on all five supported PHP versions on native Linux ARM64, subject to the documented PHP 8.1 Laravel security-advisory limitation. The 1.1.9 candidate additionally verifies Composer 2.11.4 and ZIP/mbstring package installation across PHP 8.1–8.5 with OpenLiteSpeed. See [the detailed PHP extension matrix](docs/php-extension-compatibility-matrix.md), [Vhostra 1.1.8 upgrade procedure](docs/upgrade-v1.1.8.md), and [1.1.9 upgrade guidance](docs/upgrade-v1.1.9.md). Existing installs need a one-time review: extensions installed only inside a pre-correction running container were not recorded in Vhostra settings and are not automatically migrated. Record the desired extensions before upgrading, then install them from the PHP screen after the new runtime is available so both SAPIs are validated and the selection persists. `cwebp` defaults to enabled and is provided by the runtime image.

## Startup

Settings and Welcome provide three exclusive choices: **Manual**, **Run Services When Vhostra Opens**, and **Run Services on Login**. **Launch Vhostra on Login** is a separate checkbox in Manual and Run Services When Vhostra Opens modes. Run Services on Login clears and disables it, registers Vhostra's per-user login item, and starts enabled services without displaying the main window. Switching away leaves the checkbox unchecked. macOS uses Electron's native login item and its `wasOpenedAtLogin` marker; Windows uses Electron's per-user login registration and a launch argument; Linux uses only Vhostra's XDG autostart entry. AppImage autostart points at the original executable rather than its temporary mount. Automatic startup waits for Docker Engine with bounded retries, skips running services, attempts only missing enabled services, and records failures in the local application log. macOS login-item registration in an unsigned/unnotarized build may fail or may not launch reliably. Existing profile preferences are preserved except an incompatible window-launch selection in Run Services on Login mode. See the [cross-platform startup and shutdown acceptance checklist](docs/startup-acceptance.md).

The CLI also supports `vhostra database users`, `vhostra database user delete USER HOST`, `vhostra database user password USER HOST`, and `vhostra database access grant DATABASE USER HOST`. Account identity always includes the host; passwords are entered privately in a terminal and never shown in output. Deletion requires an explicit typed confirmation.

## Local configuration path and logs

Settings shows Vhostra's active local configuration path and can move it to an
empty destination. Vhostra stops only its own runtime writers, copies its
settings, generated configuration, certificates, logs, backups, and MariaDB
data, verifies the copied settings, atomically switches its local pointer, and
only then removes the prior Vhostra-owned copy. It never moves external site
document roots or unrelated Docker data.

The Logs page reads persistent host-side logs incrementally: it lists a bounded
set of files and loads at most the newest 64 KiB of one selected file into the
renderer. This avoids retaining huge log files in Electron memory.

## Tray component controls

The tray obtains actual Supervisor state for web/PHP and enabled Redis/Memcached,
and Docker health/process state for the independent MariaDB container.
It exposes only meaningful Start, Stop, and Restart actions for those
Vhostra-managed processes. PHP/LSPHP uses the selected package inside the shared runtime: native LSAPI
for OpenLiteSpeed, or its loopback PHP development backend for Apache/Nginx.
Stopping the web service also stops its associated PHP workers.

## Terminal commands

Vhostra also exposes the same local runtime controller through its bundled CLI. Put the package launcher on your PATH, then use `vhostra …`. Packaging includes the launcher but does not modify your PATH or install a system-wide symlink automatically. In a development checkout, use `npm run cli -- …`. The CLI never uses global Docker cleanup and only invokes Vhostra's generated, labeled Compose project.

Normal command output is short text. For example, `vhostra runtime status` lists the runtime and managed services with readable states. Database commands report whether MariaDB is not created, stopped, or unavailable before attempting SQL work. CLI help and status do not open a graphical window.

```bash
vhostra status [web|apache|nginx|openlitespeed|php|mariadb|phpmyadmin|redis|memcached]
vhostra start|stop|restart [web|apache|nginx|openlitespeed|mariadb|redis|memcached]
vhostra sites list
vhostra sites add /path/site.json
vhostra sites edit SITE_ID /path/site.json
vhostra sites remove SITE_ID
vhostra sites repair [SITE_ID]
vhostra config export|preview|import /path/backup.json
vhostra database list
vhostra database create NAME USER [utf8mb4|utf8|latin1]
vhostra database import|export NAME /path/database.sql
vhostra database repair|delete NAME
vhostra reset
vhostra runtime status
vhostra runtime start
vhostra runtime stop
vhostra runtime restart
vhostra service list
vhostra service web restart
vhostra service mariadb restart
vhostra service redis stop
vhostra service redis enable
vhostra service memcached disable

vhostra php extensions list
vhostra php extension enable imagick
vhostra php extension disable imagick
vhostra opcache status
vhostra opcache enable
vhostra cwebp status
vhostra cwebp disable
vhostra redis status
vhostra redis enable
vhostra memcached restart
```

Commands return non-zero for invalid syntax, unavailable Docker, failed health
checks, or failed runtime operations. `VHOSTRA_USER_DATA` may be set only when
the desktop app uses a non-default Electron user-data directory. Hosts-file
updates remain a desktop UI operation because they require a scoped native
administrator prompt; the CLI does not bypass that privilege boundary.

Opt-in runtime acceptance checks use dedicated temporary Docker project, network,
image, configuration, database, and port scopes. They never migrate the live
user-data directory:

```sh
node test/migration-runtime.mjs
node test/servers-runtime.mjs
node test/persistent-runtime.mjs # imports WordPress and creates an isolated Laravel fixture
env -u ELECTRON_RUN_AS_NODE node_modules/.bin/electron test/tray.electron.mjs
```

Build the Electron output before running these checks. The tray harness is a
native macOS check. Runtime checks require Docker and remove their own test
containers and networks when finished. `persistent-runtime.mjs` also downloads
the public WordPress fixture and Composer dependencies into temporary test
directories; it never uses the live Vhostra profile or Site data.

When the configured HTTPS port is available, the managed runtime creates a
per-installation local certificate authority and SAN certificates for localhost
and configured Site names, then serves HTTPS through the selected web server’s
native TLS listener. Private keys stay in Vhostra’s local certificate directory
with restrictive permissions. Certificates renew at runtime startup when 30 days
or less remain; replacements are staged, validated, and activated atomically,
and a failed renewal retains the previous certificate. The Site panel can request
device trust through Vhostra’s explicit confirmation flow and can remove only
Vhostra’s own root. macOS current-user login-keychain install, status verification,
and removal were accepted in an isolated test profile. Windows and Linux native
trust flows still need platform acceptance; browsers with independent certificate
stores may require a separate trust step. An occupied HTTPS port disables only
the TLS listener and reports its owner while HTTP continues.

Apache and Nginx now handle the selected public HTTP listener inside the same
runtime. OpenLiteSpeed uses the selected LSPHP through LSAPI. Apache and Nginx use the matching normal PHP-FPM package over a container-loopback FastCGI listener. Each implementation loads its own selected-version extensions; a module active in one SAPI is not reported as active in another.
Apache applies .htaccess rewrite rules; Nginx uses the generated front-controller
routing and does not execute arbitrary .htaccess directives.

Startup validation covers Linux XDG entry creation/removal and executable quoting,
and macOS/Windows native API settings plus refusal feedback. Native login launch
on Windows/Linux and macOS login approval remain release acceptance checks on
those systems; this development Mac denied login-item registration. Automatic
runtime startup failures appear in a native error dialog.

Linux startup quoting follows the [Desktop Entry specification](https://specifications.freedesktop.org/desktop-entry/latest/exec-variables.html). Native login settings use the matching registration arguments when verifying acceptance, as required by [Electron](https://www.electronjs.org/docs/latest/api/app#appgetloginitemsettingsoptions-macos-windows).


Runtime operation details are available through **Expand runtime details** only
while backend work is active. Docker build/start/stop output, candidate validation,
health stages and configuration migration stages are streamed from real work.
The panel uses bundled Roboto Mono, keeps a bounded live buffer, preserves
scroll-back, and offers Follow latest output. Credentials and private material
are redacted before the desktop bridge; completed output belongs in ordinary
logs rather than a permanent runtime terminal.

Repeated desktop launches hand off to Electron's single session owner, restoring
and focusing its existing window. Port checks recognize the exact labeled
Compose project, runtime service, project directory and published bindings;
Vhostra's own ports are not external startup conflicts.

Automatic Hosts changes preserve unrelated records and formatting, compare the source
again before writing, create a protected adjacent `.vhostra-<id>.bak` recovery
copy, and replace the file atomically. Repair all mappings uses one write.
Renaming verifies new mappings before removing obsolete owned names. Windows
uses a narrowly elevated encoded PowerShell child with verified exit status;
macOS uses osascript and Linux pkexec. Native Windows/Linux prompts and approved
macOS hosts/login acceptance remain platform acceptance checks.

Additional opt-in acceptance scripts (after `npm run build`):

```sh
node test/extensions-runtime.mjs
node test/live-owned-ports.mjs  # read-only current macOS profile check
# Supply an isolated existing temporary directory for these native app harnesses:
env -u ELECTRON_RUN_AS_NODE node_modules/.bin/electron test/session.electron.mjs --session-root=/private/tmp/vhostra-session-test
env -u ELECTRON_RUN_AS_NODE node_modules/.bin/electron test/terminal.electron.mjs
env -u ELECTRON_RUN_AS_NODE node_modules/.bin/electron test/migration-progress.electron.mjs --profile=/private/tmp/vhostra-migration-profile
```

The session/migration harnesses remove only their explicitly supplied test
profiles. Never pass a real user-data directory to them. Full audit evidence is
recorded in `VHOSTRA_FUNCTIONAL_AUDIT.md`.

## Performance and local resource diagnostics

Development uses one shared Electron main/preload compiler watcher. For local,
opt-in resource samples, run `VHOSTRA_RESOURCE_DEBUG=1 npm run dev`.
Normal startup reuses compatible runtime images. Disabled add-ons have no daemon,
and only the selected web server handles HTTP/HTTPS. Measurements, runtime defaults,
cleanup ownership/retention, and acceptance results are in [PERFORMANCE.md](PERFORMANCE.md).

## Host storage and completion phase

Sites is the single workspace for display names, URLs/hostnames, aliases, external host document roots, mapping repair, shared PHP/HTTPS state, rewrite settings, host access/error logs, native configuration and import metadata. Native previews load only on explicit expansion (1 MiB limit); mapping status uses one bulk read. The generated mount path is stored separately from the canonical host document root. External directories are bound directly with missing-source creation disabled, never copied. Filesystem permissions remain those chosen by the user; Vhostra does not recursively chmod or chown user projects.

Every Site has persistent access/error paths under `logs/sites/<canonical-id>/`. Imported old log paths remain source metadata; active generated configs use the managed log mount. PHP errors are routed to the same Site error file. Logs offers application/runtime or individual Site sources, reads the newest 64 KiB on demand, and scopes its bounded file listing to the selected Site. Application/Supervisor logs rotate; OLS uses native rollover. Apache/Nginx use one supervised five-minute logrotate check of generated log paths only (5 MiB threshold, three prior files, copytruncate). Files may exceed the threshold between checks; copytruncate has a small concurrent-write loss window. It scans no site trees and runs no Electron hidden-window timer.

The app theme is saved in host preferences; legacy renderer-only choices migrate once. The localhost page initially inherits that preference, then respects an explicit browser-local Light/Dark/System icon toggle. System follows OS appearance dynamically. No localhost theme dropdown remains.

First-run Welcome offers **Import existing Vhostra backup** or **Set up as new**. Supported backups are version-1 `vhostra/config-bundle` JSON, bounded to 4 MiB / 500 Sites. Preview lists settings, new/equivalent/conflicting Sites and warnings. Restoration never overwrites current/equivalent definitions, imports missing configurations, restores setup preferences only for an unfinished profile and asks only for absent server/PHP/cache choices. Source checksum changes require a new preview. Both cache flags survive restoration; native login integration is deliberately not silently enabled. Database dumps, website contents, secrets and private keys are excluded; restore SQL separately through Database. Setup verifies the real runtime before the thank-you page; **Start using Vhostra** persists final onboarding completion.

Settings → Hosts file separates automatic mapping management from deliberate manual editing. Automatic Site/alias/delete/Repair operations only change UUID-marked Vhostra loopback records and preserve unrelated entries/comments. **Edit complete Hosts file** permits intentional edits to the entire file, including localhost, IPv6, VPN/Docker entries and comments. Read-only inspection needs no elevation.

Manual saving uses **Review changes → Confirm Save with administrator approval**. The review shows a bounded line diff/change summary and warns when existing Vhostra-managed mappings change or disappear. Syntax validation checks IPv4/IPv6 addresses, hostnames, control bytes and the 1 MiB file limit. A ten-minute review token binds the exact source and proposed contents. Vhostra rereads the file before review/save and compares it again inside the narrowly elevated macOS osascript / Linux pkexec / Windows UAC write plan. External changes block saving; Reload preserves the unsaved draft separately so the user can merge it into the current file and review again.

A private recovery snapshot is created before elevation. Writes stage metadata-preserving files, replace atomically and verify the resulting bytes. Cancellation leaves the protected file unchanged. Failed writes recover the original only when the target still equals the attempted bytes; otherwise newer/ambiguous bytes remain untouched and native/private recovery backups are retained, with the recovery path in the error. Administrative passwords never enter the renderer, logs or configuration. After a successful manual save, Site mapping statuses are recalculated and display missing/conflicting names. Vhostra does not silently repair intentional changes; use Sites → Repair when wanted. Rename/alias edits share a GUI/CLI transaction: persist candidate definition, validate/promote runtime, reconcile protected mappings atomically, verify; rollback restores the previous definition on failure. Creation/import can retain a valid definition after declined mapping permission and display Repair.

Settings → **Reset Vhostra** warns to back up databases/configuration first. Keep/Remove/Cancel is followed by a separate **Are you sure you want to reset?** with No / **Yes, Reset Vhostra**. **Keep configurations preserves MariaDB databases/users/roles/grants, credentials, data/configuration, certificates and Site ports/definitions. Remove configurations resets Vhostra-managed database state and definitions after final confirmation.** The backend removes only positively inspected Vhostra containers/networks, the replaceable web runtime and reproducible generated files; database/certificate state is removed only in Remove mode. Configuration backups and diagnostic logs remain. It never recursively removes the Sites directory or an external document root; unsafe legacy overlaps/symlinks cause refusal. Successful reset returns to onboarding. CLI reset repeats both interactive confirmations, accepts no destructive flags, and routes native-login-enabled resets to the graphical app. Inactive web frontends cannot be started through specific service aliases.

Privacy: no analytics, telemetry, tracking IDs, remote logs or crash uploads. Legitimate network activity includes Docker images/packages, PHP extension repositories, explicit user-opened URLs and configured HTTPS update metadata. No Site paths/names, Hosts entries, databases or logs are attached to update checks. Update responses are bounded to 64 KiB, reject credentials/redirects, and use an eight-second timeout. Update checking remains unconfigured unless a release endpoint is supplied.

Configuration import previews support choosing a local host document root for each new Site, including backups or native source paths from a different operating system. Source files remain unchanged. Backup import from Sites adds missing definitions and preserves current settings; first-run restoration can restore settings and theme.

OpenLiteSpeed validation treats a strictly warning-only exit status 1 as reviewable and rejects errors or unknown failure output, matching [upstream configuration-test exit handling](https://github.com/litespeedtech/openlitespeed/blob/master/src/main/lshttpdmain.cpp). Native OLS parser backups use a disposable working copy of host-generated configuration so a stop/start does not write into the read-only source mount.


## Independent persistent MariaDB

`vhostra-mariadb` now uses the same AlmaLinux 10.3 minimal base as web/PHP and
the official MariaDB EL10 RPM repository. Existing Debian-backed profiles
require the explicit isolated logical migration described in
[AlmaLinux MariaDB runtime](docs/almalinux-mariadb.md). The original raw data,
image configuration and verified backup are retained for recovery.

`vhostra-mariadb` uses a purpose-built `vhostra-mariadb:build-…` image based on the official MariaDB image for the datadir's recorded series (new profiles: 11.8). The existing profile's datadir records 11.8.6. Supported recorded series are 10.6, 10.11, 11.4 and 11.8; unknown/missing legacy version metadata is refused for recovery with the original server, rather than reset or implicitly upgraded. The image contains MariaDB, tiny socat bridges and bounded log rotation; it does not duplicate web servers/PHP. Test profiles use their own scoped container/network names.

The existing platform-selected local application-data root remains authoritative:

- `data/mariadb`: direct durable datadir, including users, roles, grants and metadata.
- `runtime/mariadb`: persisted configuration, private credentials, Compose/image metadata.
- `logs/mariadb`: host error logs, 5 MiB threshold with three retained rotations.
- `backups` / explicitly selected SQL destinations: intentional recovery exports.

Web/PHP connects over a Vhostra-owned internal Docker network using the stable `vhostra-mariadb` alias. Its tiny loopback TCP and Unix-socket listeners let ordinary mysqli/PDO/WordPress use `localhost`, `localhost:3306` or `127.0.0.1`. The DB-side TCP-to-socket gateway preserves localhost-account matching without rewriting stored grants. phpMyAdmin keeps its backend-managed local automatic authentication. Database root credentials do not enter renderer state or URLs. Optional external clients retain the existing intentional port setting, bound only to host loopback.

The Site panel includes a Site-scoped command line and contextual offline Help with copyable PHP, Composer, WP-CLI and Laravel examples. The external CLI also supports `vhostra php`, `vhostra composer` and detected-WordPress `vhostra wp`, selected by the terminal's Site directory or `--site`. Each command runs in a disposable resource-limited container with only that Site's document root mounted as its non-root file owner; tools use the selected PHP version. Commands are never run automatically. Network access is available only after explicit submission. The runner is non-interactive and does not persist shell state. Vhostra does not bundle Node.js; Tailwind/Vite assets need a separate Node installation. See the [Site command line guide](docs/site-command-line.md) and [AlmaLinux runtime and framework tooling](docs/almalinux-runtime.md) for usage, verification and platform limitations.

Host persistence is separate from backup. Database Export streams a logical SQL dump (tables, routines, triggers and events) and atomically replaces the chosen file only after success; Import streams from disk and reports success only on command completion. Selected-database exports do not claim to include all server users/roles/grants. Export those administratively for a full server recovery plan. A live copied datadir is not the sole recovery backup. SQL failure messages omit echoed statements/literals; the renderer never loads a dump into memory.

Service controls and CLI `start|stop|restart mariadb` operate the actual independent container. All-service commands include it; web/PHP configuration replacement leaves it alone. Resource metrics show Web/PHP and MariaDB separately, count host data once, and retain visible-only polling and cached storage scans. MariaDB's bounded Docker health check is independent of Electron; no application idle health timer is introduced.

Managed image cleanup retains six recent web/PHP builds and two recent MariaDB builds, preserving all referenced images, recovery leases and unknown tags. Explicit native Quit also works during first-time setup; it always offers keep services, stop services, or Cancel.

### Database account selection and access checks

Database creation now offers existing `User @ Host` accounts or Custom with a real Host field defaulting to localhost. Existing passwords/grants are preserved. Enter a known password for validation, or use Database Access for an explicit password change or grant update. Setup requires the web runtime so Vhostra can verify actual PHP localhost access before success. Database/account inventories refresh immediately after mutations; no database polling runs. Errors have concise messages with expandable sanitized diagnostics. See [database authentication architecture and acceptance](docs/database-access.md).

Site previews use verified named local vhost URLs with a private host-side viewport cache. Missing Hosts mappings show an explicit repair state; previews never write system mappings automatically. See [local Site previews](docs/site-previews.md) for routing, TLS, privacy and acceptance details.

Database Users can also be created directly from the Database tab without creating a database. Vhostra checks the exact User@Host identity first, refreshes the user list after a successful creation, and keeps passwords out of notices. Settings and Services show Runtime Status near the top; explicit Sites and Database operations put final results at the top of their content panes. Help search retains normal command blocks and Copy controls.
