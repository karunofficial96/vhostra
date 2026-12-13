import { legacyOlsRouteMatches } from './routing-proof.js';
import { runtimeDocumentRoot } from "./store.js";
import { generatedMarker, cleanObsoleteGenerated, cleanObsoleteRuntime, restoreGenerated } from "./generated-config.js";
import { mapDiagnosticPaths } from './errors.js';
import { redactProgress } from "./progress.js";
import { createHash, randomBytes } from "node:crypto";
import {
    createReadStream,
    createWriteStream,
    existsSync,
    readFileSync,
    watch,
    type FSWatcher,
} from "node:fs";
import { promises as fs } from "node:fs";
import { pipeline } from "node:stream/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { checkDocker, dockerMessage as prerequisiteMessage, resolveDockerExecutable, type DockerCheck } from './docker-prerequisite.js';
import type { AppState, PhpVersion, StoreLayout, WebServer } from "./store.js";
import { siteCommandOwner, validateSiteCommand } from './site-command.js';

export type RuntimeState =
    | "unavailable"
    | "not-created"
    | "stopped"
    | "starting"
    | "stopping"
    | "running"
    | "error";
export interface RuntimeSnapshot {
    state: RuntimeState;
    message: string;
    services: string[];
    updatedAt: string;
    serviceRevision?: number;
    serviceTransitions?: Partial<Record<ManagedServiceStatus['id'], 'starting' | 'stopping' | 'restarting'>>;
    replacementPhase?: 'restoring';
    progress?: { id: number; lines: string[]; total: number };
}
export interface ManagedServiceStatus {
    id: "web" | "mariadb" | "redis" | "memcached";
    label: string;
    enabled: boolean;
    state:
        | "running"
        | "stopped"
        | "not-created"
        | "starting"
        | "stopping"
        | "restarting"
        | "failed"
        | "unhealthy"
        | "disabled"
        | "unavailable";
}

export function classifyMariaDbContainer(state: {
    Status: string; Running: boolean; OOMKilled?: boolean; Error?: string; ExitCode?: number;
    StartedAt?: string; Health?: { Status: string };
}, readyStartedAt?: string): ManagedServiceStatus['state'] {
    if (state.Status === 'restarting' || state.Status === 'created') return 'starting';
    if (!state.Running) {
        // Docker Desktop can stop all containers with 255 during daemon shutdown.
        const daemonShutdown = state.ExitCode === 255 && state.Health?.Status === 'healthy' && !state.Error && !state.OOMKilled;
        return state.OOMKilled || state.Error || (state.ExitCode && ![137, 143].includes(state.ExitCode) && !daemonShutdown) ? 'failed' : 'stopped';
    }
    if (state.Health?.Status === 'unhealthy') return 'unhealthy';
    if (state.Health?.Status === 'healthy' || readyStartedAt && readyStartedAt === state.StartedAt) return 'running';
    return 'starting';
}

/**
 * A normal runtime candidate includes a consistent, isolated MariaDB snapshot.
 * Do not start an intentionally stopped database or begin replacement work when
 * that prerequisite cannot be established.
 */
export function candidateDatabaseBlockReason(status: ManagedServiceStatus["state"]): string | null {
    if (status === "running") return null;
    if (status === "stopped")
        return "MariaDB is stopped. Candidate validation for a PHP, web-server, or PHP extension change requires a consistent database snapshot. Start MariaDB in Services and retry; no runtime replacement was attempted.";
    return `MariaDB is ${status}. Candidate validation for a PHP, web-server, or PHP extension change requires a healthy database. Restore MariaDB to a healthy state and retry; no runtime replacement was attempted.`;
}

/** Resolve a reset-owned directory against the canonical managed root. Comparing
 * a realpath root to a merely normalized target falsely rejects macOS paths
 * whose /var spelling resolves to /private/var. Resolve both sides while
 * retaining strict descendant, symlink, and directory checks. */
export async function resolveManagedOwnershipDirectory(rootPath: string, targetPath: string): Promise<string | null> {
    const root = await fs.realpath(rootPath);
    const resolved = path.resolve(targetPath);
    const details = await fs.lstat(resolved).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    });
    if (details && (details.isSymbolicLink() || !details.isDirectory()))
        throw new Error("Ownership repair refused an unexpected managed path.");
    const canonical = details
        ? await fs.realpath(resolved)
        : path.join(await fs.realpath(path.dirname(resolved)), path.basename(resolved));
    const relative = path.relative(root, canonical);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
        throw new Error("Ownership repair refused a path outside Vhostra storage.");
    return details ? canonical : null;
}

let progressSequence = Date.now();
const actionLabel = (action: string) => ({ start: "Starting", stop: "Stopping", restart: "Restarting", install: "Installing", enable: "Enabling", disable: "Disabling", remove: "Removing" }[action] ?? action);
const projectName = "vhostra";
const managedLabel = "com.vhostra.managed=true";
const almaLinuxImage = "almalinux/10-minimal:10.3@sha256:37494fde965664316a6ce8579baec3bd9830ce150278ac1d39a94a06fbd35243";
const requiredHostPorts = (state: AppState) => [
    state.settings.ports.http,
    state.settings.ports.phpMyAdmin,
    state.settings.ports.mariadb,
];
const q = (value: string | number | boolean) => JSON.stringify(value);
type RuntimeHostIdentity = { uid: number; gid: number; remap: boolean };
const currentRuntimeHostIdentity = (): RuntimeHostIdentity =>
    typeof process.getuid === "function" && typeof process.getgid === "function"
        ? { uid: process.getuid(), gid: process.getgid(), remap: true }
        : { uid: 0, gid: 0, remap: false };

/** Only ever operates the generated, labeled Vhostra Compose project. */
export class DockerRuntimeController {
    private snapshot: RuntimeSnapshot = {
        state: "not-created",
        message: "Docker runtime has not been created.",
        services: [],
        updatedAt: new Date().toISOString(),
    };
    private progress: { id: number; lines: string[]; total: number } | undefined;
    private hiddenProgressMaterial = false;
    private progressNotification: ReturnType<typeof setTimeout> | undefined;
    private secrets = new Set<string>();
    private listeners = new Set<() => void>();
    private operation: Promise<void> | null = null;
    private refreshOperation: Promise<RuntimeSnapshot> | null = null;
    private welcomeWrites: Promise<void> = Promise.resolve();
    private httpsWarning = "";
    private disposed = false;
    private mariaDbStartFailed = false;
    private databaseReadyStartedAt: string | undefined;
    private startingServices = new Set<ManagedServiceStatus['id']>();
    private stoppingServices = new Set<ManagedServiceStatus['id']>();
    private restartingServices = new Set<ManagedServiceStatus['id']>();
    private failedServices = new Set<ManagedServiceStatus['id']>();
    private fullRestart = false;
    private serviceRevision = 0;
    private counters = { dockerCalls: 0, composeCalls: 0, refreshes: 0, builds: 0, operations: 0 };
    private dockerCheck: DockerCheck = { state: 'missing' };
    private dockerCommand() {
        const command = resolveDockerExecutable(this.layout.root);
        if (!command) throw new Error(prerequisiteMessage({ state: 'missing' }));
        return command;
    }
    prerequisite() { return this.dockerCheck; }
    async checkPrerequisite() { this.dockerCheck = await checkDocker(this.layout.root); return this.dockerCheck; }
    private imageName = "";
    private forceCandidateValidation = false;
    private apacheValidationCaptured = false;
    private htaccessWatchers = new Map<string, FSWatcher>();
    private htaccessRoots = new Map<string, string>();
    private htaccessGeneration = 0;
    private htaccessDebounce: ReturnType<typeof setTimeout> | null = null;

    constructor(
        private readonly layout: StoreLayout,
        private readonly getState: () => Promise<AppState>,
        private readonly updateWelcome?: (message: string) => Promise<void>,
        private readonly scope = projectName,
        private readonly databaseOwner?: DockerRuntimeController,
        private readonly databaseSeries?: string,
        private readonly confirmAlmaMigration?: () => Promise<boolean>,
    ) {
        if (!/^[a-z0-9][a-z0-9_-]*$/.test(scope))
            throw new Error("Invalid Vhostra runtime project scope.");
    }

    subscribe(listener: () => void) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    siteUrlAvailability() { return { running: this.snapshot.state === "running" && !this.snapshot.progress, https: !this.httpsWarning }; }
    current() {
        return this.snapshot;
    }
    diagnostics() {
        return { ...this.counters, operationActive: Boolean(this.operation), progressLines: this.progress?.lines.length ?? 0,
            htaccessWatchers: this.htaccessWatchers.size, state: this.snapshot.state };
    }
    /** On-demand legacy OLS proof from disposable native working copies, never Site content.
     * No restart, regeneration, Hosts mutation or document-root read is needed. */
    async verifyLegacyPreviewRoute(url: string, id: string) {
        const state = await this.getState();
        const host = state.virtualHosts.find(host => host.id === id);
        const target = new URL(url);
        if (!host || state.settings.selectedWebServer !== 'openlitespeed' ||
            ![host.hostname, ...host.aliases].includes(target.hostname) ||
            !await this.vhostraOwnsPort(Number(target.port || (target.protocol === 'https:' ? 443 : 80)))) return false;
        const file = host.builtIn === 'localhost' ? '/usr/local/lsws/conf/vhosts/Example/vhconf.conf' : `/usr/local/lsws/conf/vhostra-sites/${host.id}.conf`;
        const [main, config] = await Promise.all([
            this.compose(['exec', '-T', 'runtime', 'head', '-c', '1048576', '/usr/local/lsws/conf/httpd_config.conf']),
            this.compose(['exec', '-T', 'runtime', 'head', '-c', '65536', file]),
        ]);
        const expected = openLiteSpeedSiteConfig(host.builtIn ? { ...host, indexFiles: ['index.html'] } : host, runtimeDocumentRoot(host));
        return legacyOlsRouteMatches(main, config, expected, host, target);
    }

    /** Runs one explicitly submitted shell command in a disposable, non-root
     * container with exactly one Site mounted. It joins only this Vhostra
     * runtime network and its private MariaDB network; it never uses the
     * long-running runtime container, which has every Site mounted. */
    async runSiteCommand(siteId: string, input: unknown, options: { signal?: AbortSignal } = {}) {
        const command = validateSiteCommand(input);
        if (!/^[a-f0-9-]{36}$/i.test(siteId)) throw new Error('Choose a valid Site before opening its command line.');
        const state = await this.getState();
        const site = state.sites.find(item => item.id === siteId);
        if (!site || site.builtIn) throw new Error('The selected Site does not have an isolated document root.');
        const root = await fs.realpath(site.documentRoot);
        const owner = await siteCommandOwner(root);
        if (owner.uid === 0) throw new Error('The Site is owned by root. Vhostra will not run its command line as root.');
        if (!existsSync(this.composeFile)) throw new Error('Start Vhostra Services before using the Site command line.');
        const prerequisite = await this.checkPrerequisite();
        if (prerequisite.state !== 'ready') throw new Error(prerequisiteMessage(prerequisite));

        const compose = await fs.readFile(this.composeFile, 'utf8');
        const image = compose.match(/^\s{4}image:\s*["']?(vhostra-runtime:build-[a-f0-9]{24})["']?\s*$/m)?.[1];
        if (!image) throw new Error('The active Vhostra runtime image could not be identified safely.');
        const inspected = JSON.parse(await this.docker(['image', 'inspect', image])) as Array<{ Config?: { Labels?: Record<string, string> } }>;
        if (inspected[0]?.Config?.Labels?.['com.vhostra.managed'] !== 'true' || inspected[0]?.Config?.Labels?.['com.vhostra.purpose'] !== 'runtime-image')
            throw new Error('The selected Docker image is not a verified Vhostra runtime image.');

        const name = `vhostra-cli-${randomBytes(8).toString('hex')}`;
        const php = state.settings.selectedPhpVersion.replace('.', '');
        const run = await this.docker([
            'run', '--detach', '--rm', '--name', name,
            '--network', `${this.scope}-network`,
            '--mount', `type=bind,source=${root},target=/workspace`,
            '--workdir', '/workspace', '--user', `${owner.uid}:${owner.gid}`,
            '--env', `VHOSTRA_LSPHP_VERSION=${php}`,
            '--env', 'HOME=/tmp/home',
            '--label', managedLabel, '--label', 'com.vhostra.purpose=site-cli',
            '--cpus', '2', '--memory', '1g', '--pids-limit', '128',
            '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL',
            '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=96m',
            '--entrypoint', '/usr/local/bin/vhostra-site-cli', image, '/bin/sh', '-c', 'while :; do sleep 60; done',
        ]);
        if (!run.trim()) throw new Error('The isolated Site command container could not start.');
        try {
            await this.docker(['network', 'connect', this.databaseNetwork, name]);
            const result = await executeCapture(this.dockerCommand(), [
                'exec', '-i', '--env', `PHP_INI_SCAN_DIR=/etc/opt/remi/php${php}/php.d:/tmp/vhostra-php.d`,
                '--user', `${owner.uid}:${owner.gid}`, '--workdir', '/workspace', name,
                '/bin/bash', '-lc', command,
            ], 10 * 60_000, 96 * 1024, options.signal);
            const stdout = redactProgress(result.stdout);
            const stderr = redactProgress(result.stderr);
            return { exitCode: result.exitCode, stdout, stderr, output: [stdout, stderr].filter(Boolean).join('\n').trim() };
        } finally {
            await this.docker(['rm', '-f', name]).catch(() => undefined);
        }
    }

    async resourceUsage() {
        if (!existsSync(this.composeFile) && !existsSync(path.join(this.databaseRoot, "compose.yml"))) return null;
        const ids = (await this.docker(["ps", "--filter", `label=${managedLabel}`, "--filter", `label=com.docker.compose.project=${this.scope}`,
            "--filter", "label=com.docker.compose.service=runtime", "--quiet"])).trim().split(/\s+/).filter(Boolean);
        ids.push(...await this.databaseContainerIds());
        if (!ids.length) return null;
        return parseJsonLines(await this.docker(["stats", "--no-stream", "--format", "{{json .}}", ...ids]));
    }
    private resourceStorageCache: { measuredAt: number; value: { imageBytes: number; writableLayerBytes: number; note: string } } | null = null;
    async resourceStorage() {
        if (!existsSync(this.composeFile) && !existsSync(path.join(this.databaseRoot, "compose.yml"))) return null;
        if (this.resourceStorageCache && Date.now() - this.resourceStorageCache.measuredAt < 300000) return this.resourceStorageCache.value;
        const ids = (await this.docker(["ps", "--all", "--filter", `label=${managedLabel}`, "--filter", `label=com.docker.compose.project=${this.scope}`, "--filter", "label=com.docker.compose.service=runtime", "--quiet"])).trim().split(/\s+/).filter(Boolean);
        ids.push(...await this.databaseContainerIds(true));
        if (!ids.length) return null;
        const containers = JSON.parse(await this.docker(["inspect", "--size", ...ids]));
        const cachedIds = (await this.docker(["image", "ls", "--filter", "label=com.vhostra.managed=true", "--quiet", "--no-trunc"])).trim().split(/\s+/).filter(Boolean);
        const imageIds = [...new Set<string>([...containers.map((item: { Image: string }) => item.Image), ...cachedIds])];
        const images = JSON.parse(await this.docker(["image", "inspect", ...imageIds]));
        const value = { imageBytes: images.filter((item: { Config?: { Labels?: Record<string, string> } }) => item.Config?.Labels?.['com.vhostra.managed'] === 'true' && ['runtime-image', 'mariadb-image'].includes(item.Config.Labels['com.vhostra.purpose'])).reduce((sum: number, item: { Size: number }) => sum + item.Size, 0),
            writableLayerBytes: containers.reduce((sum: number, item: { SizeRw?: number }) => sum + (item.SizeRw ?? 0), 0), note: 'Exact current Vhostra project writable layers and positively labeled managed images/cache across Vhostra profiles, deduplicated by image ID. Image sizes include shared layers; volumes are host bind mounts counted in local storage. Docker Desktop and other projects are excluded.' };
        this.resourceStorageCache = { measuredAt: Date.now(), value }; return value;
    }
    async refresh() {
        if (this.refreshOperation) return this.refreshOperation;
        const result = this.refreshInternal();
        this.refreshOperation = result;
        try { return await result; }
        finally { if (this.refreshOperation === result) this.refreshOperation = null; }
    }
    async pauseBackgroundWork() {
        this.clearHtaccessWatchers();
        await this.refreshOperation;
        await this.operation;
        await this.welcomeWrites;
        this.clearHtaccessWatchers();
    }
    private async refreshInternal() {
        this.counters.refreshes++;
        try {
            const docker = await this.checkPrerequisite();
            if (docker.state !== 'ready') throw new Error(prerequisiteMessage(docker));
            await this.checkOptionalHttpsPort(true);
            if (!existsSync(this.composeFile))
                return this.set({
                    state: "not-created",
                    message:
                        "Docker is available. Start Services to create the Vhostra runtime.",
                    services: [],
                });
            const output = await this.compose(
                ["ps", "--format", "json"],
                false,
            );
            const rows = parseJsonLines(output);
            const services = rows
                .map((row: { Service?: string }) => row.Service)
                .filter((value): value is string => Boolean(value));
            const running =
                rows.length > 0 &&
                rows.some(
                    (row: { Service?: string; State?: string }) => row.Service === "runtime" && row.State === "running",
                );
            const state: RuntimeState = running ? "running" : "stopped";
            const snapshot = this.set({
                state,
                message: running
                    ? "Vhostra services are running."
                    : "Vhostra runtime is stopped.",
                services,
            });
            void this.reconcileHtaccessWatchers(running);
            return snapshot;
        } catch (error) {
            if (this.dockerCheck.state !== 'ready') return this.set({
                state: "unavailable",
                message: prerequisiteMessage(this.dockerCheck),
                services: [],
            });
            const failure = runtimeStatusFailure(error);
            return this.set({ ...failure, services: [] });
        }
    }
    async start(includeDatabase = true) {
        // A stopped installed profile still needs explicit consent and backup
        // before replacing a legacy runtime with the AlmaLinux image.
        if (includeDatabase && existsSync(this.composeFile) &&
            (await this.checkPrerequisite()).state === "ready") {
            await this.prepareDatabase(await this.getState());
            if (await this.needsAlmaMigration() || await this.databaseNeedsAlmaMigration())
                return this.restart(false);
        }
        return this.runExclusive(
            "starting",
            "Preparing Vhostra runtime…",
            async () => {
                if (includeDatabase) this.markStarting('mariadb');
                this.set({
                    state: "starting",
                    message: "Checking Docker…",
                    services: [],
                });
                await this.requireDocker();
                const state = await this.getState();
                this.set({
                    state: "starting",
                    message: "Checking configured service ports…",
                    services: [],
                });
                await this.ensurePortsAvailable(requiredHostPorts(state), true);
                await this.checkOptionalHttpsPort(true);
                this.set({
                    state: "starting",
                    message: "Preparing persistent runtime configuration…",
                    services: [],
                });
                await this.generate(state);
                if (includeDatabase) await this.startDatabase();
                this.markStarting('web');
                await this.compose(["config", "--quiet"]);
                this.set({
                    state: "starting",
                    message:
                        "Preparing a compatible Vhostra runtime image and container…",
                    services: ["runtime"],
                });
                // Never use Compose orphan removal during startup: candidate/replacement
                // promotion must retain the prior Vhostra runtime until it has been proven
                // healthy, and unrelated Compose projects are never in scope.
                await this.upCompatibleImage();
                this.set({
                    state: "starting",
                    message: "Configuring secure local phpMyAdmin access…",
                    services: ["runtime"],
                });
                await this.provisionPhpMyAdmin();
                this.set({
                    state: "starting",
                    message:
                        "Checking the selected web server, PHP, MariaDB, and phpMyAdmin…",
                    services: ["runtime"],
                });
                await this.healthCheck(state.settings.selectedWebServer);
                await this.cleanGenerated(state).catch(error => console.error("Generated cleanup deferred:", error.message));
                await fs.writeFile(
                    path.join(this.runtimeRoot, "healthy-state.json"),
                    JSON.stringify(state),
                    { mode: 0o600 },
                );
                this.finishStarting(['web', 'redis', 'memcached']);
                await this.refresh();
                await this.cleanupImages().catch(error => console.error("Vhostra image cache cleanup deferred:", error.message));
            },
        );
    }
    /** Removes only exact inspected resources, never Compose projects by name alone. */
    async resetRuntime(keepSites = false) {
        return this.runExclusive("stopping", "Removing Vhostra runtime for reset…", async () => {
            this.clearHtaccessWatchers(); await this.welcomeWrites; await this.requireDocker();
            const ids = (await this.docker(["ps", "--all", "--filter", `label=com.docker.compose.project=${this.scope}`, "--quiet"])).trim().split(/\s+/).filter(Boolean);
            let runtimeImage: string | undefined;
            if (ids.length) {
                if (ids.length !== 1) throw new Error("Reset refused: multiple runtime containers could own the same managed configuration.");
                const containers = JSON.parse(await this.docker(["inspect", ...ids]));
                for (const container of containers) {
                    const labels = container.Config?.Labels ?? {};
                    if (labels["com.vhostra.managed"] !== "true" || labels["com.docker.compose.service"] !== "runtime" || !labels["com.docker.compose.project.working_dir"] || path.resolve(labels["com.docker.compose.project.working_dir"]) !== path.resolve(this.runtimeRoot)) throw new Error("Reset refused: project contains resources without exact Vhostra ownership.");
                    runtimeImage = container.Image;
                }
                if (!keepSites && typeof process.getuid === "function" && runtimeImage) {
                    const certificateMount = containers[0].Mounts?.find((mount: { Destination?: string }) => mount.Destination === "/etc/vhostra/certificates");
                    if (certificateMount && path.resolve(certificateMount.Source) === path.resolve(this.layout.certificates.directory))
                        await this.reassignManagedDirectory(runtimeImage, this.layout.certificates.directory);
                }
                await this.docker(["rm", "--force", ...ids]);
            } else if (!keepSites && typeof process.getuid === "function"
                && await fs.lstat(this.layout.certificates.directory).catch(() => null)) {
                runtimeImage = await this.managedImageFromCompose(this.composeFile, "runtime-image");
                await this.reassignManagedDirectory(runtimeImage, this.layout.certificates.directory);
            }
            if (!keepSites) {
                if (typeof process.getuid === "function") {
                    const databaseIds = await this.databaseContainerIds(true);
                    if (databaseIds.length) {
                        if (databaseIds.length !== 1) throw new Error("Reset refused: multiple MariaDB containers could own the same data directory.");
                        const [database] = JSON.parse(await this.docker(["inspect", databaseIds[0]]));
                        const labels = database.Config?.Labels ?? {};
                        if (labels["com.vhostra.managed"] !== "true" || labels["com.docker.compose.service"] !== "mariadb" || labels["com.docker.compose.project"] !== this.databaseScope)
                            throw new Error("Reset refused: MariaDB data ownership could not be verified.");
                        const dataMount = database.Mounts?.find((mount: { Destination?: string }) => mount.Destination === "/var/lib/mysql");
                        if (!dataMount || path.resolve(dataMount.Source) !== path.resolve(this.databaseDataPath))
                            throw new Error("Reset refused: MariaDB data mount does not match the selected managed data directory.");
                        await this.databaseCompose(["stop", "mariadb"]);
                        await this.reassignManagedDirectory(database.Image, this.databaseDataPath);
                        await this.reassignManagedDirectory(database.Image, path.join(this.layout.logs, "mariadb"));
                    } else {
                        const dataPath = this.databaseDataPath;
                        if (await fs.lstat(dataPath).catch(() => null)) {
                            const all = (await this.docker(["ps", "--all", "--quiet"])).trim().split(/\s+/).filter(Boolean);
                            if (all.length) for (const row of JSON.parse(await this.docker(["inspect", ...all]))) {
                                if (row.Mounts?.some((mount: { Source: string; Destination: string }) => mount.Destination === "/var/lib/mysql" && path.resolve(mount.Source) === path.resolve(dataPath)))
                                    throw new Error("Reset refused: an unverified container still mounts the managed MariaDB data directory.");
                            }
                            const databaseImage = await this.managedImageFromCompose(path.join(this.databaseRoot, "compose.yml"), "mariadb-image");
                            await this.reassignManagedDirectory(databaseImage, dataPath);
                            await this.reassignManagedDirectory(databaseImage, path.join(this.layout.logs, "mariadb"));
                        }
                    }
                }
                await this.removeDatabase();
            }
            const networks = (await this.docker(["network", "ls", "--filter", `label=com.docker.compose.project=${this.scope}`, "--quiet"])).trim().split(/\s+/).filter(Boolean);
            if (networks.length) {
                const inspected = JSON.parse(await this.docker(["network", "inspect", ...networks]));
                for (const network of inspected) if (network.Labels?.["com.vhostra.managed"] === "true" && network.Name === `${this.scope}-network` && !Object.keys(network.Containers ?? {}).length) await this.docker(["network", "rm", network.Id]);
            }
        });
    }
    async runtimeStatuses() {
        if (!this.operation) await this.refresh();
        const rows: Array<{ id: string; label: string; enabled: boolean; state: string }> = await this.listManagedServices();
        const { settings } = await this.getState();
        const frontend = rows.find(row => row.id === "web")?.state;
        const available = this.current().state === "running" && frontend === "running";
        const inactiveState = this.current().state === "unavailable" ? "unavailable" : this.current().state === "error" ? "failed" : frontend ?? "stopped";
        const [php, pma] = available ? await Promise.all([
            requestLocalHttp(settings.ports.http, "/vhostra-health.php", 2000),
            requestLocalHttp(settings.ports.phpMyAdmin, "/phpmyadmin/index.php", 2000),
        ]) : ["", ""];
        rows.push({ id: "php", label: `${settings.selectedWebServer === "openlitespeed" ? "LSPHP" : "PHP-FPM"} ${settings.selectedPhpVersion}`, enabled: true, state: available ? (php.includes(`${settings.selectedWebServer === "openlitespeed" ? "vhostra-lsphp" : "vhostra-php-fpm"}:${settings.selectedPhpVersion}`) ? "running" : "failed") : inactiveState });
        const databaseRunning = rows.find(row => row.id === "mariadb")?.state === "running";
        rows.push({ id: "phpmyadmin", label: "phpMyAdmin", enabled: true, state: available && databaseRunning ? (/^HTTP\/\d(?:\.\d)? 200/.test(pma) ? "running" : "failed") : databaseRunning ? inactiveState : rows.find(row => row.id === "mariadb")?.state ?? "stopped" });
        return rows;
    }
    async stop() {
        return this.runExclusive(
            "stopping",
            "Stopping Vhostra services…",
            async () => {
                for (const id of ['web', 'redis', 'memcached', 'mariadb'] as const) this.markStopping(id);
                await this.requireDocker();
                if (existsSync(this.composeFile)) await this.compose(["stop", "runtime"]);
                for (const id of ['web', 'redis', 'memcached'] as const) this.clearStopping(id);
                await this.databaseCompose(["stop"]);
                this.clearStopping('mariadb');
                await this.refresh();
            },
        );
    }
    async restartAll() {
        if (!existsSync(this.composeFile)) return this.start();
        if (this.operation) throw new Error('A Vhostra service operation is already in progress.');
        this.fullRestart = true;
        this.set({ state: 'starting', message: 'Restarting Vhostra services…', services: this.snapshot.services });
        this.markRestarting('web');
        try {
            const state = await this.getState();
            await this.prepareDatabase(state);
            const databaseMigration = await this.databaseNeedsAlmaMigration();
            if (state.settings.optionalServices.redis) this.markRestarting('redis');
            if (state.settings.optionalServices.memcached) this.markRestarting('memcached');
            if (!databaseMigration) await this.controlManagedService("mariadb", "restart");
            return await this.restart();
        }
        finally {
            this.fullRestart = false;
            for (const id of ['web', 'redis', 'memcached'] as const) this.clearRestarting(id);
        }
    }
    async restart(preserveStopped = false, operationLockHeld = false, sourceWasRunning = this.snapshot.state === "running") {
        const requestedFromRunning = sourceWasRunning;
        const restoreStopped = preserveStopped && !requestedFromRunning;
        const restartTask = async () => {
                this.markRestarting('web');
                this.set({
                    state: "stopping",
                    message:
                        "Checking Docker and configured ports before runtime replacement…",
                    services: this.snapshot.services,
                });
                await this.requireDocker();
                const state = await this.getState();
                let previous: AppState | null = null;
                try { previous = JSON.parse(await fs.readFile(path.join(this.runtimeRoot, "healthy-state.json"), "utf8")) as AppState; }
                catch { /* legacy profile has no verified prior state */ }
                const previousImage = (await this.compose(["images", "--quiet", "runtime"])).trim().split("\n")[0];
                const runtimeMigration = Boolean(previousImage && !(await this.isAlmaRuntimeImage(previousImage)));
                let sourceRuntimeWasRunning = requestedFromRunning;
                if (runtimeMigration) {
                    if (!previous) throw new Error("The installed runtime has no verified configuration snapshot. Create a Vhostra recovery backup before migrating it to AlmaLinux.");
                    const runningRuntimeIds = (await this.compose(["ps", "--quiet", "runtime"], true)).trim().split(/\s+/).filter(Boolean);
                    if (runningRuntimeIds.length > 1) throw new Error("Vhostra found multiple running runtime containers and stopped the migration before changing the existing environment.");
                    sourceRuntimeWasRunning = runningRuntimeIds.length === 1;
                    if (process.arch === "x64") await this.requireX86V3();
                }
                if (state.settings.optionalServices.redis && !this.startingServices.has('redis') && !this.stoppingServices.has('redis')) this.markRestarting('redis');
                if (state.settings.optionalServices.memcached && !this.startingServices.has('memcached') && !this.stoppingServices.has('memcached')) this.markRestarting('memcached');
                await this.prepareDatabase(state);
                const databaseMigration = await this.databaseNeedsAlmaMigration();
                if (databaseMigration && (!previous || !previousImage))
                    throw new Error("MariaDB migration requires Vhostra's verified prior runtime snapshot and retained original database image. No database data was changed.");
                const candidateSettingsChanged = Boolean(previous && previousImage && (
                    this.forceCandidateValidation || runtimeMigration || databaseMigration ||
                    previous.settings.selectedWebServer !== state.settings.selectedWebServer ||
                    previous.settings.selectedPhpVersion !== state.settings.selectedPhpVersion ||
                    JSON.stringify([...previous.settings.php.extensions].sort()) !== JSON.stringify([...state.settings.php.extensions].sort()) ||
                    JSON.stringify([...(previous.settings.php.disabledExtensions ?? [])].sort()) !== JSON.stringify([...(state.settings.php.disabledExtensions ?? [])].sort())
                ));
                // Ordinary PHP/server/extension changes validate a full isolated
                // database snapshot. Inspect the real Compose service state before
                // creating recovery artifacts or a candidate, and never silently
                // start an intentionally stopped MariaDB to satisfy that check.
                // The explicitly confirmed OS/database migration flow handles its
                // source database separately and restores its prior running state.
                if (candidateSettingsChanged && !runtimeMigration && !databaseMigration) {
                    const blocked = candidateDatabaseBlockReason(await this.databaseStatus());
                    if (blocked) throw new Error(blocked);
                }
                if (runtimeMigration || databaseMigration) {
                    if (!this.confirmAlmaMigration || !(await this.confirmAlmaMigration()))
                        throw new Error("AlmaLinux migration was canceled. The installed runtime, MariaDB container, and database files were left unchanged.");
                    if (!runtimeMigration) {
                        const runningRuntimeIds = (await this.compose(["ps", "--quiet", "runtime"], true)).trim().split(/\s+/).filter(Boolean);
                        if (runningRuntimeIds.length > 1) throw new Error("Vhostra found multiple running runtime containers and stopped before database migration.");
                        sourceRuntimeWasRunning = runningRuntimeIds.length === 1;
                    }
                }
                let databaseWasRunning = true;
                if (databaseMigration) {
                    const sourceIds = await this.databaseContainerIds(true);
                    if (sourceIds.length !== 1) throw new Error("MariaDB migration requires exactly one retained source database container.");
                    const [sourceRow] = JSON.parse(await this.docker(["inspect", sourceIds[0]]));
                    databaseWasRunning = Boolean(sourceRow.State?.Running);
                    if (!databaseWasRunning) {
                        await this.docker(["start", sourceIds[0]]);
                        await this.waitForDatabase();
                    }
                }
                if (!(await this.databaseContainerIds(true)).length) await this.startDatabase();
                await this.ensurePortsAvailable(requiredHostPorts(state), true);
                await this.checkOptionalHttpsPort(true);
                let sourceRuntimeStopped = false;
                let redisDataDirectory: string | null = null;
                if (runtimeMigration || databaseMigration) await this.checkMigrationDiskSpace(state);
                const recoveryTag = `vhostra-runtime:recovery-${randomBytes(8).toString("hex")}`;
                const backup = await fs.mkdtemp(
                    path.join(this.layout.backups, "runtime-recovery-"),
                );
                await fs.writeFile(path.join(backup, "recovery.json"), JSON.stringify({ owner: "vhostra", state: "active", image: previousImage,
                    recoveryTag, createdAt: new Date().toISOString(), source: this.runtimeRoot, migration: runtimeMigration ? "almalinux-10" : undefined }), { mode: 0o600 });
                if (previousImage) await this.docker(["tag", previousImage, recoveryTag]);
                    const candidateScope = `${this.scope}-candidate-${randomBytes(4).toString("hex")}`;
                let candidate: DockerRuntimeController | null = null;
                let candidateLineCount = 0;
                let recoveredOrPromoted = false;
                let candidateRemoved = true;
                let promotionStarted = false;
                let migrationCompleted = false;
                let candidateDatabaseDataPath: string | null = null;
                let candidateDatabaseLogsPath: string | null = null;
                try {
                    if (runtimeMigration || databaseMigration) {
                        if (sourceRuntimeWasRunning) {
                            sourceRuntimeStopped = true;
                            await this.compose(["stop", "runtime"]);
                        }
                        if (runtimeMigration && previous) redisDataDirectory = await this.preserveRedisDataForMigration();
                    }
                    await fs.cp(
                        this.runtimeRoot,
                        path.join(backup, "runtime"),
                        { recursive: true, verbatimSymlinks: true, filter: source => path.resolve(source) !== path.resolve(this.layout.runtime.mariaDb) },
                    );
                    await fs.cp(this.layout.configuration.generated, path.join(backup, "generated"), { recursive: true, verbatimSymlinks: true });
                if (candidateSettingsChanged) {
                        this.set({
                            state: "starting",
                            message:
                                "Verifying a candidate runtime before replacing the working services…",
                            services: ["runtime"],
                        });
                        const candidateLayout: StoreLayout = {
                            ...this.layout,
                            sites: path.join(backup, "candidate-sites"),
                            certificates: {
                                directory: path.join(
                                    backup,
                                    "candidate-certificates",
                                ),
                                public: path.join(
                                    backup,
                                    "candidate-certificates/public",
                                ),
                                private: path.join(
                                    backup,
                                    "candidate-certificates/private",
                                ),
                            },
                            runtime: Object.fromEntries(
                                Object.keys(this.layout.runtime).map((key) => [
                                    key,
                                    path.join(backup, "candidate", key),
                                ]),
                            ) as unknown as StoreLayout["runtime"],
                            persistentData: {
                                ...this.layout.persistentData,
                                mariaDb: databaseMigration
                                    ? (candidateDatabaseDataPath = path.join(this.layout.root, "data", `mariadb-alma10-${randomBytes(8).toString("hex")}`))
                                    : path.join(backup, "candidate-database-data"),
                            },
                            configuration: {
                                ...this.layout.configuration,
                                generated: path.join(
                                    backup,
                                    "candidate-generated",
                                ),
                            },
                            logs: path.join(backup, "candidate-logs"),
                        };
                        candidateDatabaseLogsPath = path.join(candidateLayout.logs, "mariadb");
                        for (const key of ["apache", "nginx", "openLiteSpeed", "php", "redis", "memcached"] as const)
                            await fs.cp(this.layout.runtime[key], candidateLayout.runtime[key], { recursive: true, force: true });
                        if (redisDataDirectory && redisDataDirectory !== "/var/lib/redis")
                            await this.remapRedisDataDirectory(path.join(candidateLayout.runtime.redis, "redis.conf"));
                        await fs.cp(this.layout.sites, candidateLayout.sites, { recursive: true, dereference: true, preserveTimestamps: true });
                        const candidateSites = await Promise.all(state.sites.map(async site => {
                            const root = site.builtIn
                                ? path.join(candidateLayout.sites, path.relative(this.layout.sites, site.documentRoot))
                                : path.join(backup, "candidate-external-sites", site.vhostId);
                            if (!site.builtIn) await fs.cp(await fs.realpath(site.documentRoot), root, { recursive: true, dereference: true, preserveTimestamps: true });
                            return { ...site, documentRoot: root, ...(site.configuration ? { configuration: { ...site.configuration, documentRoot: root } } : {}) };
                        }));
                        const databaseMetadata = await this.backupDatabaseMetadata();
                        const expectedDatabaseList = await this.databaseNamesForRecovery();
                        const expectedTableList = await this.databaseTablesForRecovery();
                        const databaseDump = path.join(backup, "candidate-database.sql");
                        if (databaseMigration) await this.freezeDatabaseForMigration(databaseWasRunning);
                        const databaseIntegrity = await this.createConsistentDatabaseDump(databaseDump);
                        const databaseAccounts = await this.backupAccounts();
                        await fs.writeFile(path.join(backup, "candidate-database.integrity.json"), JSON.stringify({ ...databaseMetadata, ...databaseIntegrity, accounts: databaseAccounts }), { mode: 0o600 });
                        if (await sha256File(databaseDump) !== databaseIntegrity.sha256)
                            throw new Error("Local MariaDB recovery backup integrity check failed.");
                        if (databaseMigration) {
                            await this.databaseCompose(["stop", "mariadb"]);
                        }
                        await fs.mkdir(candidateLayout.runtime.mariaDb, { recursive: true, mode: 0o700 });
                        for (const file of ["secrets.env", "root-password", "vhostra.cnf"]) {
                            const source = path.join(this.databaseRoot, file);
                            await fs.copyFile(source, path.join(candidateLayout.runtime.mariaDb, file));
                            await fs.chmod(path.join(candidateLayout.runtime.mariaDb, file), file === "vhostra.cnf" ? 0o600 : 0o600);
                        }
                        // During an OS migration the source runtime is already
                        // stopped, so validate the candidate on the exact host
                        // ports that will be used after promotion. This catches
                        // Docker Desktop/host port publication differences
                        // before a migrated database is promoted. Ordinary
                        // server/PHP switches keep isolated temporary ports so
                        // the working runtime can stay online during validation.
                        const migrationCandidate = runtimeMigration || databaseMigration;
                        const http = migrationCandidate ? state.settings.ports.http : await this.findAvailablePort(30000);
                        const phpMyAdmin = migrationCandidate ? state.settings.ports.phpMyAdmin : await this.findAvailablePort(http);
                        const mariadb =
                            await this.findAvailablePort(phpMyAdmin);
                        const https = migrationCandidate ? state.settings.ports.https : await this.findAvailablePort(mariadb);
                        const candidateState: AppState = {
                            ...state,
                            sites: candidateSites,
                            virtualHosts: state.virtualHosts.map(host => {
                                const site = candidateSites.find(entry => entry.vhostId === host.id);
                                if (!site) throw new Error(`Candidate copy is missing the site for ${host.hostname}.`);
                                return { ...host, documentRoot: site.documentRoot };
                            }),
                            settings: {
                                ...state.settings,
                                ports: {
                                    ...state.settings.ports,
                                    http,
                                    phpMyAdmin,
                                    mariadb,
                                    https,
                                },
                            },
                        };
                        candidateRemoved = false;
                        candidate = new DockerRuntimeController(
                            candidateLayout,
                            async () => candidateState,
                            undefined,
                            candidateScope,
                            undefined,
                            databaseMetadata.version.match(/^(\d+\.\d+)\./)?.[1],
                        );
                        candidate.httpsWarning = this.httpsWarning;
                        if (candidate.databaseNetwork === this.databaseNetwork)
                            throw new Error("Candidate MariaDB network was not isolated from the working database.");
                        candidate.subscribe(() => {
                            const next = candidate!.current().progress;
                            if (next) {
                                const lines = next.lines;
                                const seen = candidateLineCount;
                                candidateLineCount = next.total;
                                for (const line of lines.slice(Math.max(0, lines.length - (next.total - seen)))) this.appendProgress(`Candidate: ${line}`);
                            }
                        });
                        await candidate.generate(candidateState);
                        await candidate.prepareDatabase(candidateState, false);
                        await candidate.startDatabase();
                        await executeWithInput(candidate.dockerCommand(), candidate.databaseComposeArguments(["exec", "-T", "mariadb", "mariadb", "-uroot"]), databaseDump);
                        await candidate.restoreBackupAccounts(databaseAccounts, false);
                        const candidateAccounts = await candidate.backupAccounts();
                        if (JSON.stringify(databaseAccounts) !== JSON.stringify(candidateAccounts))
                            throw new Error("Restored candidate MariaDB users, roles, or grants do not match the source inventory.");
                        const actualDatabaseList = await candidate.databaseNamesForRecovery();
                        const actualTableList = await candidate.databaseTablesForRecovery();
                        if (JSON.stringify(expectedDatabaseList) !== JSON.stringify(actualDatabaseList) || JSON.stringify(expectedTableList) !== JSON.stringify(actualTableList))
                            throw new Error("Restored candidate database inventory does not match the source recovery backup.");
                        await candidate.databaseCompose(["exec", "-T", "mariadb", "mariadb-check", "--check", "--all-databases"]);
                        await candidate.start(false);
                        await candidate.verifySiteCliExtensions(candidateState);
                        await candidate.compose(["stop", "runtime"]);
                        await candidate.compose(["down"]);
                        await candidate.databaseCompose(["down"]);
                        candidateRemoved = true;
                    }
                    if (databaseMigration) {
                        if (!candidateDatabaseDataPath) throw new Error("AlmaLinux MariaDB candidate data directory was not recorded.");
                        await this.promoteAlmaDatabase(state, candidateDatabaseDataPath, backup, databaseWasRunning);
                        migrationCompleted = true;
                        await this.prepareDatabase(state, true);
                        await this.databaseCompose(["up", "--detach", "--no-build", "--pull", "never", "mariadb"]);
                        await this.waitForDatabase();
                        if (restoreStopped && !databaseWasRunning) await this.databaseCompose(["stop", "mariadb"]);
                    }
                    this.set({
                        state: "starting",
                        message: "Promoting verified runtime configuration…",
                        services: ["runtime"],
                    });
                    promotionStarted = true;
                    this.markStarting('web');
                    if (state.settings.optionalServices.redis) this.markStarting('redis');
                    if (state.settings.optionalServices.memcached) this.markStarting('memcached');
                    if (runtimeMigration && redisDataDirectory && redisDataDirectory !== "/var/lib/redis")
                        await this.remapRedisDataDirectory(path.join(this.layout.runtime.redis, "redis.conf"));
                    await this.generate(state);
                    await this.compose(["config", "--quiet"]);
                    await this.upCompatibleImage(true);
                    await this.provisionPhpMyAdmin();
                    await this.healthCheck(state.settings.selectedWebServer);
                    await fs.writeFile(
                        path.join(this.runtimeRoot, "healthy-state.json"),
                        JSON.stringify(state),
                        { mode: 0o600 },
                    );
                    migrationCompleted = migrationCompleted || runtimeMigration || databaseMigration;
                    if (restoreStopped) await this.compose(["stop", "runtime"]);
                    await this.cleanGenerated(state).catch(error => console.error("Generated cleanup deferred:", error.message));
                    this.finishStarting(['web', 'redis', 'memcached']);
                    for (const id of ['redis', 'memcached'] as const) if (!state.settings.optionalServices[id] && this.stoppingServices.delete(id)) this.serviceRevision++;
                    await this.refresh();
                    recoveredOrPromoted = true;
                } catch (error) {
                    this.set({ state: "starting", replacementPhase: "restoring", message: "Recovering runtime replacement; rolling back to verified configuration…", services: ["runtime"] });
                    if (databaseMigration && !databaseWasRunning && !migrationCompleted)
                        await this.databaseCompose(["stop", "mariadb"], true).catch(() => undefined);
                    this.appendProgress(`Replacement failed: ${error instanceof Error ? error.message : String(error)}`);
                    if (candidate) {
                        const output = await candidate.compose(["logs", "--no-color", "--tail", "60", "runtime"]).catch(() => "Candidate logs unavailable.");
                        for (const line of output.split(/\r?\n/)) this.appendProgress(`Candidate failure: ${line}`);
                        await candidate.captureCandidateFailureDiagnostics(state.settings.selectedWebServer).catch(() => {
                            this.appendProgress("Candidate runtime inspection was unavailable before cleanup.");
                        });
                        // The GUI acceptance harness subscribes to these snapshots
                        // so failure evidence is retained before the candidate is
                        // removed, even when the operation exits before the normal
                        // progress notification timer fires.
                        this.listeners.forEach((listener) => listener());
                    }
                    if (candidate)
                        await candidate
                            .compose(["down"])
                            .then(async () => { await candidate!.databaseCompose(["down"]); candidateRemoved = true; })
                            .catch(() => { candidateRemoved = false; });
                    if (databaseMigration && existsSync(path.join(this.databaseRoot, "migration-freeze.json"))) {
                        await this.restoreDatabaseMigrationFreeze();
                    }
                    if (!promotionStarted && previous) {
                        if (sourceRuntimeStopped) {
                            try {
                                await this.compose(["start", "runtime"]);
                                await this.healthCheck(previous.settings.selectedWebServer, previous);
                            } catch (recoveryError) {
                                throw new Error(`Candidate validation failed before promotion. The prior runtime could not be restarted; recovery files are retained at ${backup}. ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`);
                            }
                        }
                        recoveredOrPromoted = true;
                        const priorRuntimeState = sourceRuntimeStopped ? "was restarted and passed its health check" : sourceRuntimeWasRunning ? "was left running" : "was left stopped";
                        throw new Error(`Candidate validation failed before promotion. The previous runtime ${priorRuntimeState}. ${error instanceof Error ? error.message : String(error)}`);
                    }
                    if (previous) {
                        try {
                            await this.compose(["stop", "runtime"]).catch(() => undefined);
                            await fs.cp(
                                path.join(backup, "runtime"),
                                this.runtimeRoot,
                                { recursive: true, force: true, filter: source => path.basename(source) !== path.basename(this.layout.runtime.mariaDb) },
                            );
                            await restoreGenerated(this.layout.configuration.generated, path.join(backup, "generated"));
                            // A pre-separation Compose/image can contain a second
                            // MariaDB server/datadir mount. Never restart it during
                            // recovery after the independent DB owns that data.
                            const restoredCompose = await fs.readFile(this.composeFile, "utf8");
                            if (restoredCompose.includes("/var/lib/mysql")) {
                                await this.generate(previous);
                                await this.upCompatibleImage(true);
                            } else await this.compose(["up", "--detach", "--no-build", "--no-deps", "runtime"]);
                            await this.provisionPhpMyAdmin();
                            await this.healthCheck(
                                previous.settings.selectedWebServer,
                                previous,
                            );
                            if (restoreStopped) await this.compose(["stop", "runtime"]);
                            recoveredOrPromoted = true;
                        } catch (recoveryError) {
                            throw new Error(`Runtime replacement failed: ${error instanceof Error ? error.message : String(error)}. Runtime replacement and recovery failed. Recovery files were retained at ${backup}. ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`);
                        }
                        throw new Error(
                            `Runtime replacement rolled back to the verified previous configuration. ${error instanceof Error ? error.message : String(error)}`,
                        );
                    }
                    throw error;
                } finally {
                    candidate?.dispose();
                    if (recoveredOrPromoted && candidateRemoved) {
                        try {
                            if (typeof process.getuid === "function" && candidate) {
                                if (candidateDatabaseLogsPath) await candidate.reassignManagedDirectory(candidate.imageName, candidateDatabaseLogsPath);
                                if (!databaseMigration) await candidate.reassignManagedDirectory(candidate.imageName, path.join(backup, "candidate-database-data"));
                            }
                            if ((runtimeMigration || databaseMigration) && migrationCompleted) {
                                if (!databaseMigration) await fs.rm(path.join(backup, "candidate-database-data"), { recursive: true, force: true });
                                await fs.writeFile(path.join(backup, "recovery.json"), JSON.stringify({ owner: "vhostra", state: "verified-awaiting-user-removal", image: previousImage,
                                    recoveryTag, createdAt: new Date().toISOString(), source: this.runtimeRoot, migration: "almalinux-10", databaseBackup: "candidate-database.sql", originalDatabaseData: this.layout.persistentData.mariaDb }), { mode: 0o600 });
                                console.info(`Verified AlmaLinux migration recovery files retained at ${backup}; previous image retained as ${recoveryTag}.`);
                            } else if (databaseMigration) {
                                if (!runtimeMigration && previousImage) await this.docker(["image", "rm", recoveryTag]);
                                await fs.writeFile(path.join(backup, "recovery.json"), JSON.stringify({ owner: "vhostra", state: "candidate-validation-failed", image: previousImage,
                                    createdAt: new Date().toISOString(), source: this.runtimeRoot, migration: "almalinux-10-mariadb", databaseBackup: "candidate-database.sql", originalDatabaseData: this.layout.persistentData.mariaDb }), { mode: 0o600 });
                                console.info(`Failed AlmaLinux MariaDB candidate backup retained at ${backup}; the existing database remains active.`);
                            } else {
                                if (previousImage) await this.docker(["image", "rm", recoveryTag]);
                                await fs.rm(backup, { recursive: true, force: true });
                            }
                        } catch (error) {
                            console.error(`Vhostra recovery cleanup deferred at ${backup}: ${error instanceof Error ? error.message : String(error)}`);
                        }
                        if (!runtimeMigration && !databaseMigration) await this.cleanupImages().catch(error => console.error("Vhostra image cache cleanup deferred:", error instanceof Error ? error.message : String(error)));
                    }
                    else
                        console.error(`Vhostra retained runtime recovery files at ${backup}; recovery or candidate removal was incomplete.`);
                }
        };
        return operationLockHeld ? restartTask() : this.runExclusive("stopping", "Restarting Vhostra services…", restartTask);
    }
    async applyConfiguration() {
        const before = this.snapshot.state;
        if (before === "running") return this.restart();
        // A stopped runtime must remain stopped while settings or generated
        // server files change. In particular, do not start MariaDB merely to
        // validate a configuration edit from the stopped Services screen.
        if (before === "stopped") {
            const state = await this.getState();
            await this.generate(state);
            await this.cleanGenerated(state);
            return this.refresh();
        }
        if (existsSync(this.composeFile) && existsSync(path.join(this.runtimeRoot, "healthy-state.json"))) return this.restart(true);
        await this.generate(await this.getState());
        return this.refresh();
    }
    async checkPort(port: number) {
        validatePort(port);
        if (!(await isPortOccupied(port)))
            return { port, available: true, owner: null as string | null };
        if (await this.vhostraOwnsPort(port))
            return { port, available: false, owner: "Vhostra" };
        return { port, available: false, owner: await describePort(port, resolveDockerExecutable(this.layout.root) ?? 'docker') };
    }
    async findAvailablePort(start: number) {
        validatePort(start);
        for (let port = Math.max(1025, start + 1); port <= 65535; port += 1)
            if (!(await isPortOccupied(port))) return port;
        throw new Error("No available TCP port was found.");
    }
    async reloadWebServer() {
        return this.runExclusive(
            "starting",
            "Reloading OpenLiteSpeed rewrite configuration…",
            async () => {
                await this.requireDocker();
                const state = await this.getState();
                if (state.settings.selectedWebServer !== "openlitespeed")
                    throw new Error(
                        "A graceful reload is currently available for the OpenLiteSpeed runtime only.",
                    );
                await this.compose([
                    "exec",
                    "-T",
                    "runtime",
                    "/usr/local/lsws/bin/lswsctrl",
                    "reload",
                ]);
                await this.healthCheck("openlitespeed");
                await this.refresh();
            },
        );
    }
    async listDatabases() {
        await this.requireDocker();
        const output = await this.databaseCompose([
            "exec",
            "-T",
            "mariadb",
            "mariadb",
            "-uroot",
            "-N",
            "-e",
            "SHOW DATABASES",
        ]);
        return output
            .split("\n")
            .map((name) => name.trim())
            .filter(
                (name) =>
                    name &&
                    ![
                        "information_schema",
                        "mysql",
                        "performance_schema",
                        "sys",
                    ].includes(name),
            );
    }
    async listManagedServices(): Promise<ManagedServiceStatus[]> {
        const state = await this.getState();
        const actualDatabaseState = this.restartingServices.has('mariadb') ? 'restarting' : this.stoppingServices.has('mariadb') ? 'stopping' : this.startingServices.has('mariadb') ? 'starting' : await this.databaseStatus();
        if (actualDatabaseState === 'running') { this.failedServices.delete('mariadb'); this.mariaDbStartFailed = false; }
        const databaseState = ['unavailable', 'running', 'restarting', 'stopping'].includes(actualDatabaseState) ? actualDatabaseState
            : this.failedServices.has('mariadb') || this.mariaDbStartFailed && ['stopped', 'starting'].includes(actualDatabaseState) ? 'failed' : actualDatabaseState;
        if (this.snapshot.state !== "running")
            return [
                {
                    id: "web",
                    label:
                        state.settings.selectedWebServer === "openlitespeed"
                            ? "OpenLiteSpeed"
                            : state.settings.selectedWebServer === "apache"
                              ? "Apache"
                              : "Nginx",
                    enabled: true,
                    state: this.restartingServices.has('web') ? 'restarting' : this.stoppingServices.has('web') ? 'stopping' : this.startingServices.has('web') ? 'starting' : this.failedServices.has('web') ? 'failed' :
                        this.snapshot.state === "unavailable"
                            ? "unavailable"
                            : this.snapshot.state === "not-created"
                            ? "not-created"
                            : "stopped",
                },
                {
                    id: "mariadb",
                    label: "MariaDB",
                    enabled: true,
                    state: databaseState,
                },
                {
                    id: "redis",
                    label: "Redis",
                    enabled: state.settings.optionalServices.redis,
                    state: this.restartingServices.has('redis') ? 'restarting' : this.stoppingServices.has('redis') ? 'stopping' : this.startingServices.has('redis') ? 'starting' : state.settings.optionalServices.redis
                        ? this.failedServices.has('redis') ? 'failed' : this.snapshot.state === 'not-created' ? 'not-created' : "stopped"
                        : "disabled",
                },
                {
                    id: "memcached",
                    label: "Memcached",
                    enabled: state.settings.optionalServices.memcached,
                    state: this.restartingServices.has('memcached') ? 'restarting' : this.stoppingServices.has('memcached') ? 'stopping' : this.startingServices.has('memcached') ? 'starting' : state.settings.optionalServices.memcached
                        ? this.failedServices.has('memcached') ? 'failed' : this.snapshot.state === 'not-created' ? 'not-created' : "stopped"
                        : "disabled",
                },
            ];
        const output = await this.compose(
            ["exec", "-T", "runtime", "supervisorctl", "status"],
            true,
        );
        const rows = new Map(
            output
                .split("\n")
                .filter(Boolean)
                .map((line) => {
                    const [name, status] = line.trim().split(/\s+/, 2);
                    return [name, status];
                }),
        );
        const supervisorState = (
            name: string,
        ): ManagedServiceStatus["state"] => {
            const value = rows.get(name) ?? "";
            if (value === "RUNNING") return "running";
            if (value === "STARTING") return "starting";
            if (value === "STOPPED") return "stopped";
            if (value === "EXITED" || value === "FATAL" || value === "BACKOFF") return "failed";
            // An absent optional process or a runtime being deliberately stopped
            // is not evidence of a failed start.
            if (!value || value === "UNKNOWN") return "stopped";
            return "failed";
        };
        return [
            {
                id: "web",
                label:
                    state.settings.selectedWebServer === "openlitespeed"
                        ? "OpenLiteSpeed"
                        : state.settings.selectedWebServer === "apache"
                          ? "Apache"
                          : "Nginx",
                enabled: true,
                state: this.restartingServices.has('web') ? 'restarting' : this.stoppingServices.has('web') ? 'stopping' : this.startingServices.has('web') ? 'starting' : this.failedServices.has('web') ? 'failed' : supervisorState("web"),
            },
            {
                id: "mariadb",
                label: "MariaDB",
                enabled: true,
                state: databaseState,
            },
            {
                id: "redis",
                label: "Redis",
                enabled: state.settings.optionalServices.redis,
                state: this.restartingServices.has('redis') ? 'restarting' : this.stoppingServices.has('redis') ? 'stopping' : this.startingServices.has('redis') ? 'starting' : state.settings.optionalServices.redis
                    ? this.failedServices.has('redis') ? 'failed' : supervisorState("redis")
                    : "disabled",
            },
            {
                id: "memcached",
                label: "Memcached",
                enabled: state.settings.optionalServices.memcached,
                state: this.restartingServices.has('memcached') ? 'restarting' : this.stoppingServices.has('memcached') ? 'stopping' : this.startingServices.has('memcached') ? 'starting' : state.settings.optionalServices.memcached
                    ? this.failedServices.has('memcached') ? 'failed' : supervisorState("memcached")
                    : "disabled",
            },
        ];
    }
    beginOptionalServiceChange(id: 'redis' | 'memcached', enabled: boolean) {
        if (enabled) this.markStarting(id); else this.markStopping(id);
    }
    endOptionalServiceChange(id: 'redis' | 'memcached') {
        this.clearStarting(id); this.clearStopping(id); this.clearRestarting(id);
    }
    async controlManagedService(
        id: ManagedServiceStatus["id"],
        action: "start" | "stop" | "restart",
    ) {
        const state = await this.getState();
        if (id === "mariadb") return this.runExclusive(action === "stop" ? "stopping" : "starting", `${actionLabel(action)} MariaDB…`, async () => {
            if (action === 'start') this.markStarting('mariadb'); else if (action === 'stop') this.markStopping('mariadb'); else this.markRestarting('mariadb');
            try {
                await this.requireDocker();
                if (action === "stop") await this.databaseCompose(["stop", "mariadb"]);
                else {
                    await this.prepareDatabase(state);
                    if (action === "restart" && await this.databaseNeedsAlmaMigration())
                        throw new Error("MariaDB requires the confirmed, isolated AlmaLinux migration. Use Vhostra's Restart action to coordinate the database and web runtime safely.");
                    if (action === "restart") { await this.databaseCompose(["stop", "mariadb"]); this.clearStopping('mariadb'); this.markStarting('mariadb'); }
                    await this.startDatabase();
                }
                this.clearStarting('mariadb'); this.clearStopping('mariadb'); this.clearRestarting('mariadb'); this.failedServices.delete('mariadb'); this.mariaDbStartFailed = false;
                if (!this.fullRestart) await this.refresh(); return this.listManagedServices();
            } catch (error) { this.failedServices.add('mariadb'); this.mariaDbStartFailed = true; throw error; }
        });
        const name = id === "web" ? "web" : id;
        if (
            (id === "redis" && !state.settings.optionalServices.redis) ||
            (id === "memcached" && !state.settings.optionalServices.memcached)
        )
            throw new Error(
                `${id === "redis" ? "Redis" : "Memcached"} is disabled in Vhostra Settings.`,
            );
        // Check the container before runExclusive changes the public snapshot to a
        // transitional state. Otherwise every individual action observes its own
        // “starting” state and is incorrectly rejected.
        await this.refresh();
        if (this.snapshot.state !== "running")
            throw new Error(
                "Start the Vhostra runtime before controlling an individual service.",
            );
        return this.runExclusive(
            action === "stop" ? "stopping" : "starting",
            `${actionLabel(action)} ${id === "web" ? "the active web server" : id}…`,
            async () => {
                await this.requireDocker();
                if (action === 'start') this.markStarting(id); else if (action === 'stop') this.markStopping(id); else this.markRestarting(id);
                await this.compose([
                    "exec",
                    "-T",
                    "runtime",
                    "supervisorctl",
                    action,
                    name,
                    ...(id === "web" && state.settings.selectedWebServer !== "openlitespeed" ? ["php-backend"] : []),
                ]);
                if (id === "web" && action === "stop" && state.settings.selectedWebServer === "openlitespeed")
                    await this.compose(["exec", "-T", "runtime", "/bin/sh", "-lc", "pkill -x lsphp || true"]);
                if (id === "web" && action !== "stop")
                    await this.healthCheck(state.settings.selectedWebServer);
                if (id === "redis" && action !== "stop")
                    await this.compose([
                        "exec",
                        "-T",
                        "runtime",
                        "redis-cli", "-p", String(state.settings.ports.redis),
                        "PING",
                    ]);
                if (id === "memcached" && action !== "stop")
                    await this.compose([
                        "exec",
                        "-T",
                        "runtime",
                        "/bin/sh",
                        "-lc",
                        `printf 'version\\r\\n' | nc -w 3 127.0.0.1 ${state.settings.ports.memcached} | grep -q '^VERSION'`,
                    ]);
                this.finishStarting([id]);
                await this.refresh();
                this.clearStopping(id); this.clearRestarting(id); this.failedServices.delete(id);
                return this.listManagedServices();
            },
        );
    }
    dispose() {
        this.disposed = true;
        clearTimeout(this.progressNotification); this.progressNotification = undefined;
        this.clearHtaccessWatchers();
        this.listeners.clear();
    }
    async listPhpExtensions() {
        const state = await this.getState();
        const selected = new Set(state.settings.php.extensions);
        const required = new Set(["mysqli", "pdo-mysql", "mysql"]);
        const disabled = new Set(state.settings.php.disabledExtensions ?? []);
        const configured = new Set(["opcache", "redis", "memcached", ...selected, ...disabled]);
        if (this.snapshot.state !== "running")
            return [...configured].sort().map((id) => ({
                id, label: extensionLabel(id), required: required.has(id),
                enabled: id === "opcache" ? state.settings.php.opcacheEnabled : selected.has(id) || (id === "redis" && state.settings.optionalServices.redis) || (id === "memcached" && state.settings.optionalServices.memcached),
                installed: false, requested: selected.has(id) || disabled.has(id), removable: !required.has(id), webInstalled: false, cliInstalled: false,
                webEnabled: false, cliEnabled: false, pending: true, failed: false,
                category: required.has(id) ? "required" : "selected",
                status: "Selected — start the runtime to inspect web and Site CLI extension availability.",
            }));
        const [raw, extensionFlags, available, webPackages, cliModules, protectedPackages] = await Promise.all([
            requestLocalHttp(state.settings.ports.http, "/vhostra-extension-state.php"),
            requestLocalHttp(state.settings.ports.http, "/vhostra-extensions.php"),
            this.availablePhpPackages().catch((): string[] => []),
            this.installedPhpPackages().catch(() => []),
            this.probeSiteCliExtensions(this.imageName, state.settings.selectedPhpVersion.replace(".", "")).catch((): string[] => []),
            this.compose(["exec", "-T", "runtime", "cat", "/usr/local/share/vhostra-php-protected"], true).catch(() => ""),
        ]);
        const webLoaded = new Set((parseHttpJson<string[]>(raw) ?? []).map(normalizeExtensionId));
        const cliLoaded = new Set(cliModules.map(normalizeExtensionId));
        const webInstalledSet = new Set(webPackages);
        const cliInstalledSet = new Set(await this.installedCliPhpPackages().catch(() => []));
        const protectedPackageSet = new Set(protectedPackages.split("\n").map(value => normalizeExtensionId(value)).filter(Boolean));
        const all = new Set([...available, ...webLoaded, ...cliLoaded].map(normalizeExtensionId).filter(Boolean));
        for (const id of configured) all.add(id);
        for (const id of required) all.add(id);
        const modulePresent = (modules: Set<string>, id: string) => extensionModuleNames(id).every(name => modules.has(normalizeExtensionId(name)));
        return [...all].sort((a, b) => extensionLabel(a).localeCompare(extensionLabel(b))).map((id) => {
            const webEnabled = id === "opcache" ? webLoaded.has("opcache") && extensionFlags.includes("opcache:1") : id === "mysql" ? webLoaded.has("mysqli") && webLoaded.has("pdo-mysql") : modulePresent(webLoaded, id);
            const cliEnabled = id === "opcache" ? cliLoaded.has("opcache") : id === "mysql" ? cliLoaded.has("mysqli") && cliLoaded.has("pdo-mysql") : modulePresent(cliLoaded, id);
            const dependency = (id === "redis" && state.settings.optionalServices.redis) || (id === "memcached" && state.settings.optionalServices.memcached);
            const dependencyManaged = id === "redis" || id === "memcached";
            const isRequired = required.has(id);
            const webInstalled = webInstalledSet.has(id) || webEnabled && !available.includes(id);
            const cliInstalled = cliInstalledSet.has(id) || cliEnabled && !available.includes(id);
            const installed = webInstalled && cliInstalled;
            const requested = selected.has(id) || disabled.has(id);
            const requestedEnabled = id === "opcache" ? state.settings.php.opcacheEnabled : selected.has(id) || (id === "redis" && state.settings.optionalServices.redis) || (id === "memcached" && state.settings.optionalServices.memcached);
            const enabled = webEnabled && cliEnabled;
            const removable = !isRequired && !dependencyManaged && !protectedPackageSet.has(id);
            const supported = available.includes(id) || webEnabled || cliEnabled || isRequired || dependency || id === "opcache";
            const pending = requested && (!webInstalled || !cliInstalled || requestedEnabled && (!webEnabled || !cliEnabled) || !requestedEnabled && (webEnabled || cliEnabled));
            const failed = this.extensionReconciliationFailures.has(id);
            const category = isRequired ? "required" : dependency || id === "redis" || id === "memcached" ? "dependency-managed" : !supported ? "unsupported" : webEnabled && cliEnabled && !webInstalled ? "core" : installed && enabled && webEnabled && cliEnabled ? "installed-enabled" : installed ? "installed-disabled" : "available";
            const mismatch = webEnabled && !cliEnabled ? "web PHP has it loaded; Site CLI does not" : cliEnabled && !webEnabled ? "Site CLI has it loaded; web PHP does not" : !webInstalled || !cliInstalled ? "package is missing from one or both PHP runtimes" : "web and Site CLI state differs from the saved selection";
            const status = failed ? `Reconciliation failed — ${this.extensionReconciliationFailures.get(id)}` : pending ? `Pending reconciliation — ${mismatch}` : isRequired ? "Required by Vhostra" : dependency || id === "redis" || id === "memcached" ? `Managed with the matching service in Services — ${webEnabled && cliEnabled ? "enabled in web and Site CLI PHP" : "not fully available"}` : !supported ? "Unsupported or unavailable for the selected PHP version" : webEnabled && cliEnabled ? `Available in web PHP and Site CLI${removable ? "" : "; package is required by the runtime or another installed package"}` : webEnabled ? `Loaded by web PHP; unavailable to Site CLI${removable ? "" : "; package is required by the runtime or another installed package"}` : cliEnabled ? `Loaded by Site CLI; unavailable to web PHP${removable ? "" : "; package is required by the runtime or another installed package"}` : installed ? "Installed in web PHP and Site CLI but disabled" : `Available to install${removable ? "" : "; package cannot be removed while required by the runtime"}`;
            return { id, label: extensionLabel(id), required: isRequired, removable, enabled, installed, requested, webInstalled, cliInstalled, webEnabled, cliEnabled, pending, failed, category, status };
        });
    }

    private extensionReconciliationFailures = new Map<string, string>();

    /** Change persisted intent, build/validate the immutable replacement, and roll back intent if validation fails. */
    async managePhpExtension(id: string, action: "install" | "enable" | "disable" | "remove", persistSettings?: (settings: AppState["settings"]) => Promise<unknown>) {
        const extension = normalizeExtensionId(id);
        if (!/^[a-z0-9][a-z0-9-]*$/.test(extension)) throw new Error("Invalid PHP extension identifier.");
        if (["mysqli", "pdo-mysql", "pdo_mysql", "mysql", "opcache", "redis", "memcached"].includes(extension))
            throw new Error(`${extensionLabel(extension)} is required or dependency-managed and cannot be changed here.`);
        if (this.snapshot.state !== "running") throw new Error("Start the Vhostra runtime before changing PHP extensions.");
        if (!persistSettings) throw new Error("PHP extension changes require the settings store to persist desired runtime state.");
        const available = new Set(await this.availablePhpPackages());
        if (!available.has(extension)) throw new Error(`${extensionLabel(extension)} is not an installable extension package for both selected PHP implementations.`);
        if (action === "remove") {
            const protectedPackages = await this.compose(["exec", "-T", "runtime", "cat", "/usr/local/share/vhostra-php-protected"], true).catch(() => "");
            if (new Set(protectedPackages.split("\n").map(value => normalizeExtensionId(value))).has(extension))
                throw new Error(`${extensionLabel(extension)} cannot be removed because an installed runtime package depends on it. Disable it to unload supported PHP module files, or remove its dependent package first.`);
        }
        return this.runExclusive("starting", `${actionLabel(action)} PHP extension ${extensionLabel(extension)}…`, async () => {
            const before = await this.getState();
            const wasEnabled = before.settings.php.extensions.includes(extension);
            const wasDisabled = (before.settings.php.disabledExtensions ?? []).includes(extension);
            const installedInImage = wasEnabled || wasDisabled;
            if (action === "enable" && !installedInImage) throw new Error(`${extensionLabel(extension)} is not installed. Choose Install first.`);
            if (action === "disable" && !wasEnabled) throw new Error(`${extensionLabel(extension)} is not enabled.`);
            if (action === "remove" && !installedInImage) return this.listPhpExtensions();
            const extensions = new Set(before.settings.php.extensions);
            const disabledExtensions = new Set(before.settings.php.disabledExtensions ?? []);
            if (action === "install" || action === "enable") { extensions.add(extension); disabledExtensions.delete(extension); }
            else if (action === "disable") { extensions.delete(extension); disabledExtensions.add(extension); }
            else { extensions.delete(extension); disabledExtensions.delete(extension); }
            const nextSettings = { ...before.settings, php: { ...before.settings.php, extensions: [...extensions].sort(), disabledExtensions: [...disabledExtensions].sort() } };
            const unchanged = JSON.stringify(nextSettings.php.extensions) === JSON.stringify([...before.settings.php.extensions].sort()) && JSON.stringify(nextSettings.php.disabledExtensions) === JSON.stringify([...(before.settings.php.disabledExtensions ?? [])].sort());
            if (unchanged) {
                const current = await this.listPhpExtensions();
                const item = current.find(entry => entry.id === extension);
                const satisfied = Boolean(item && !item.pending && (action === "remove" ? !item.webInstalled && !item.cliInstalled : action === "disable" ? !item.webEnabled && !item.cliEnabled : item.webInstalled && item.cliInstalled && item.webEnabled && item.cliEnabled));
                if (satisfied) return current;
            }
            if (!existsSync(path.join(this.runtimeRoot, "healthy-state.json"))) throw new Error("A verified runtime snapshot is required before changing PHP extensions. No settings or runtime files were changed.");
            await persistSettings(nextSettings);
            try {
                this.forceCandidateValidation = true;
                try { await this.restart(false, true, true); }
                finally { this.forceCandidateValidation = false; }
                this.extensionReconciliationFailures.delete(extension);
                const inventory = await this.listPhpExtensions();
                const item = inventory.find(entry => entry.id === extension);
                if (!item || item.pending || (action === "remove" ? item.webInstalled || item.cliInstalled : action === "disable" ? item.webEnabled || item.cliEnabled : !item.webInstalled || !item.cliInstalled || !item.webEnabled || !item.cliEnabled))
                    throw new Error(`${extensionLabel(extension)} did not reach the requested web and Site CLI state (web package: ${item?.webInstalled ? "installed" : "missing"}; CLI package: ${item?.cliInstalled ? "installed" : "missing"}; web module: ${item?.webEnabled ? "loaded" : "unavailable"}; CLI module: ${item?.cliEnabled ? "loaded" : "unavailable"}; pending: ${item?.pending ?? true}).`);
                return inventory;
            } catch (error) {
                await persistSettings(before.settings);
                this.extensionReconciliationFailures.set(extension, error instanceof Error ? error.message : String(error));
                throw error;
            }
        });
    }

    private async verifySiteCliExtensions(state: AppState) {
        const modules = new Set((await this.probeSiteCliExtensions(this.imageName, state.settings.selectedPhpVersion.replace(".", ""))).map(normalizeExtensionId));
        for (const extension of state.settings.php.extensions)
            if (!extensionModuleNames(extension).every(name => modules.has(normalizeExtensionId(name))))
                throw new Error(`The selected PHP extension “${extension}” is not available through the fresh Site CLI container.`);
        for (const extension of state.settings.php.disabledExtensions ?? [])
            if (extensionModuleNames(extension).some(name => modules.has(normalizeExtensionId(name))))
                throw new Error(`The disabled PHP extension “${extension}” is still loaded by the fresh Site CLI container.`);
    }

    private async probeSiteCliExtensions(image: string, php: string): Promise<string[]> {
        if (!image || !/^vhostra-runtime:build-[a-f0-9]{24}$/.test(image)) throw new Error("A verified Vhostra runtime image is unavailable for the Site CLI probe.");
        const script = "echo json_encode(get_loaded_extensions());";
        const output = await this.docker(["run", "--rm", "--network", "none", "--cpus", "1", "--memory", "256m", "--pids-limit", "32", "--security-opt", "no-new-privileges", "--cap-drop", "ALL", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m", "--env", `VHOSTRA_LSPHP_VERSION=${php}`, "--env", "HOME=/tmp/home", "--entrypoint", "/usr/local/bin/vhostra-site-cli", image, "php", "-r", script]);
        let modules: string[];
        try { modules = JSON.parse(output.trim()) as string[]; }
        catch { throw new Error("Site CLI did not return a valid PHP module inventory."); }
        if (!Array.isArray(modules) || modules.some(module => typeof module !== "string")) throw new Error("Site CLI did not return a valid PHP module inventory.");
        return modules;
    }

    private async installedCliPhpPackages() {
        const state = await this.getState();
        const php = state.settings.selectedPhpVersion.replace(".", "");
        const prefix = `php${php}-php-`;
        const output = await this.compose(["exec", "-T", "runtime", "/bin/sh", "-lc", `rpm -qa --qf '%{NAME}\n' | sed -n 's/^${prefix}//p;s/^${prefix}pecl-//p;s/^${prefix}pecl-redis6$/redis/p' | sed 's/^pecl-//;s/^redis6$/redis/' | sort -u`], true);
        return output.split("\n").map(value => value.trim()).filter(value => /^[a-z0-9][a-z0-9-]*$/.test(value));
    }
    async getCwebpStatus() {
        const enabled = (await this.getState()).settings.php.cwebpEnabled;
        if (this.snapshot.state !== "running")
            return { enabled, installed: false };
        const version = await this.compose(
            [
                "exec",
                "-T",
                "runtime",
                "/bin/sh",
                "-lc",
                "command -v cwebp >/dev/null && cwebp -version",
            ],
            true,
        );
        return {
            enabled,
            installed: Boolean(version.trim()),
            ...(version.trim()
                ? { version: version.trim().split("\n")[0] }
                : {}),
        };
    }
    async configureCwebp(enabled: boolean) {
        if (this.snapshot.state !== "running")
            throw new Error("Start the Vhostra runtime before changing cwebp.");
        return this.runExclusive(
            "starting",
            `${enabled ? "Installing" : "Removing"} cwebp…`,
            async () => {
                await this.compose([
                    "exec",
                    "-T",
                    "runtime",
                    "/bin/sh",
                    "-lc",
                    enabled
                        ? "dnf install -y --setopt=install_weak_deps=False libwebp-tools && dnf clean all"
                        : "dnf remove -y --setopt=clean_requirements_on_remove=False libwebp-tools && dnf clean all",
                ]);
                const output = await this.compose(
                    [
                        "exec",
                        "-T",
                        "runtime",
                        "/bin/sh",
                        "-lc",
                        "command -v cwebp >/dev/null && cwebp -version",
                    ],
                    true,
                );
                const status = {
                    enabled,
                    installed: Boolean(output.trim()),
                    ...(output.trim()
                        ? { version: output.trim().split("\n")[0] }
                        : {}),
                };
                if (enabled && !status.installed)
                    throw new Error(
                        "cwebp installation could not be verified.",
                    );
                if (!enabled && status.installed)
                    throw new Error("cwebp removal could not be verified.");
                await this.refresh();
                return status;
            },
        );
    }
    private async accountSql(statement: string) {
        return this.databaseCompose(['exec', '-T', 'mariadb', 'mariadb', '-uroot', '-N', '--raw', '-e', `SET SESSION sql_mode=REPLACE(@@sql_mode,'NO_BACKSLASH_ESCAPES',''); ${statement}`]);
    }
    async listDatabaseUsers() {
        // Never read authentication hashes for renderer account inventory.
        const rows = await this.accountSql("SELECT HEX(User), HEX(Host) FROM mysql.user WHERE is_role='N' AND User NOT IN ('','root','mysql','mariadb.sys','mysql.sys','mysql.session','mysql.infoschema','vhostra_pma','vhostra_phpmyadmin') ORDER BY User,Host");
        const grants = await this.accountSql("SELECT HEX(GRANTEE), HEX(TABLE_SCHEMA), PRIVILEGE_TYPE FROM information_schema.SCHEMA_PRIVILEGES ORDER BY GRANTEE,TABLE_SCHEMA,PRIVILEGE_TYPE");
        const globals = await this.accountSql("SELECT HEX(GRANTEE), PRIVILEGE_TYPE FROM information_schema.USER_PRIVILEGES WHERE PRIVILEGE_TYPE <> 'USAGE' ORDER BY GRANTEE,PRIVILEGE_TYPE");
        const roles = await this.accountSql("SELECT HEX(User), HEX(Host), HEX(Role) FROM mysql.roles_mapping ORDER BY User,Host,Role");
        const access = new Map<string, Array<{ database: string; privilege: string }>>();
        const globalPrivileges = new Map<string, string[]>();
        const assignedRoles = new Map<string, string[]>();
        for (const line of grants.trim().split('\n').filter(Boolean)) {
            const [who, database, privilege] = line.split('\t'); const identity = Buffer.from(who,'hex').toString();
            const entries = access.get(identity) ?? []; entries.push({database:Buffer.from(database,'hex').toString().replace(/\\([_%])/g,'$1'),privilege}); access.set(identity,entries);
        }
        for (const line of globals.trim().split('\n').filter(Boolean)) {
            const [who, privilege] = line.split('\t'); const identity = Buffer.from(who,'hex').toString();
            const entries = globalPrivileges.get(identity) ?? []; entries.push(privilege); globalPrivileges.set(identity,entries);
        }
        for (const line of roles.trim().split('\n').filter(Boolean)) {
            const [username,host,role] = line.split('\t').map(value=>Buffer.from(value,'hex').toString()); const identity = `'${username}'@'${host}'`;
            const entries = assignedRoles.get(identity) ?? []; entries.push(role); assignedRoles.set(identity,entries);
        }
        return rows.trim().split('\n').filter(Boolean).map(line => {
            const [username, host] = line.split('\t').map(value=>Buffer.from(value,'hex').toString()); const identity = `'${username}'@'${host}'`;
            return { username, host, access: access.get(identity) ?? [], globalPrivileges: globalPrivileges.get(identity) ?? [], roles: assignedRoles.get(identity) ?? [] };
        });
    }

    private databaseAccount(username: string, host = 'localhost') {
        if (typeof username !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(username)) throw new Error('Enter a valid database username using letters, digits, dots, hyphens, or underscores.');
        if (['root','mysql','mariadb.sys','mysql.sys','mysql.session','mysql.infoschema','vhostra_pma','vhostra_phpmyadmin'].includes(username)) throw new Error('This database account is reserved for an internal service.');
        if (!validDatabaseHost(host)) throw new Error('Enter a valid database user host.');
        return `${sqlLiteral(username)}@${sqlLiteral(host)}`;
    }
    private async databaseAccountExists(username: string, host: string) {
        return (await this.accountSql(`SELECT COUNT(*) FROM mysql.user WHERE BINARY User=${sqlLiteral(username)} AND BINARY Host=${sqlLiteral(host)} AND is_role='N'`)).trim() === '1';
    }
    async createDatabaseUser(input: { username: string; host: string; password: string }) {
        const host = typeof input.host === 'string' ? input.host.toLowerCase() : input.host;
        const identity = this.databaseAccount(input.username, host);
        if (await this.databaseAccountExists(input.username, host)) throw new Error(`Database user already exists. ${input.username}@${host} was not changed.`);
        if (typeof input.password !== 'string' || input.password.length < 12) throw new Error('The database password must contain at least 12 characters.');
        let created = false;
        try {
            await this.accountSql(`CREATE USER ${identity} IDENTIFIED BY ${sqlLiteral(input.password)}`);
            created = true;
            if (!await this.databaseAccountExists(input.username, host)) throw new Error('MariaDB did not confirm the new account.');
            return { message: `Database user ${input.username}@${host} created successfully.` };
        } catch (error) {
            const recovery = created ? await this.accountSql(`DROP USER ${identity}`).then(() => '', () => 'The new account needs review.') : '';
            throw new Error(redactProgress(`${error instanceof Error ? error.message : String(error)} ${recovery}`, [input.password]));
        }
    }
    async changeDatabaseUserPassword(input: { username: string; host: string; password: string }) {
        const identity = this.databaseAccount(input.username, input.host);
        if (!await this.databaseAccountExists(input.username, input.host)) throw new Error('This database user no longer exists. Refresh the list.');
        if (typeof input.password !== 'string' || input.password.length < 12) throw new Error('The new password must contain at least 12 characters.');
        try { await this.accountSql(`ALTER USER ${identity} IDENTIFIED BY ${sqlLiteral(input.password)}`); }
        catch (error) { throw new Error(redactProgress(error instanceof Error ? error.message : String(error), [input.password])); }
        return { message: 'Database user password changed successfully.' };
    }
    async deleteDatabaseUser(input: { username: string; host: string }) {
        const identity = this.databaseAccount(input.username, input.host);
        if (!await this.databaseAccountExists(input.username, input.host)) throw new Error('This database user no longer exists. Refresh the list.');
        const account = (await this.listDatabaseUsers()).find(row => row.username === input.username && row.host === input.host);
        if (!account || account.globalPrivileges.length || account.roles.length) throw new Error('This account has global privileges or roles and cannot be deleted from Vhostra. Review it in MariaDB.');
        await this.accountSql(`DROP USER ${identity}`);
        return { message: 'Database user deleted successfully.' };
    }
    /** Credentials travel only over stdin; no files, argv, environment or stored plaintext. */
    async checkDatabaseAccess(input: { username: string; host: string; password: string; database?: string; verifyWrites?: boolean }) {
        input = { ...input, host: typeof input.host === 'string' ? input.host.toLowerCase() : input.host };
        this.databaseAccount(input.username, input.host);
        if (typeof input.password !== 'string') throw new Error('Enter the database password to verify access.');
        if (input.database) sqlIdentifier(input.database, 'database name');
        if ((await this.refresh()).state !== 'running') throw new Error('Start the web runtime to check database access through PHP localhost.');
        const state = await this.getState();
        const php = state.settings.selectedPhpVersion.replace('.', '');
        const payload = Buffer.from(JSON.stringify(input)).toString('base64');
        const script = `<?php
$c=json_decode(base64_decode('${payload}'),true);
try { mysqli_report(MYSQLI_REPORT_ERROR|MYSQLI_REPORT_STRICT);
 foreach (['mysqli','pdo'] as $driver) { foreach (['localhost','127.0.0.1'] as $host) {
  if ($driver==='mysqli') { $db=new mysqli($host,$c['username'],$c['password'],$c['database']??'',3306); $query=fn($s)=>$db->query($s); $identity=$query('SELECT CURRENT_USER()')->fetch_row()[0]; }
  else { $db=new PDO('mysql:host='.$host.';port=3306'.(empty($c['database'])?'':';dbname='.$c['database']),$c['username'],$c['password'],[PDO::ATTR_ERRMODE=>PDO::ERRMODE_EXCEPTION]); $query=fn($s)=>$db->query($s); $identity=$query('SELECT CURRENT_USER()')->fetchColumn(); }
  if ($identity!==$c['username'].'@'.$c['host']) { echo json_encode(['error'=>'Account mismatch','identity'=>$identity]); exit; }
  if (!empty($c['verifyWrites'])) { $table='vhostra_access_'.bin2hex(random_bytes(8));
   $query('CREATE TEMPORARY TABLE '.$table.' (id INT PRIMARY KEY, value INT)'); $query('INSERT INTO '.$table.' VALUES (1,1)'); $query('UPDATE '.$table.' SET value=2'); $query('SELECT * FROM '.$table); $query('ALTER TABLE '.$table.' ADD COLUMN extra INT'); $query('CREATE INDEX probe_index ON '.$table.'(value)'); $query('DELETE FROM '.$table); $query('DROP TEMPORARY TABLE '.$table);
  }
 }} echo json_encode(['ok'=>true,'identity'=>$identity]);
} catch (Throwable $e) { echo json_encode(['error'=>'Database connection rejected','code'=>$e instanceof PDOException ? ($e->errorInfo[1]??$e->getCode()) : $e->getCode(),'message'=>$e->getMessage()]); }
`;
        const selectedPhp = state.settings.selectedWebServer === 'openlitespeed'
            ? `/usr/local/lsws/lsphp${php}/bin/lsphp`
            : `/usr/bin/php${php}`;
        const output = await executePrivateInput(this.dockerCommand(), this.composeArguments(['exec','-T','runtime', selectedPhp, '-q', '/dev/stdin']), script);
        let result: { ok?: boolean; error?: string; code?: number | string; message?: string; identity?: string };
        try { result = JSON.parse(output.trim()); } catch { throw new Error('PHP could not complete the database access check. Check that mysqli and PDO MySQL are enabled.'); }
        const technical = result.message ? ` Technical message: ${redactProgress(result.message, [input.password])}` : '';
        if (!result.ok && result.error !== 'Account mismatch' && Number(result.code) === 0) throw new Error(`PHP could not complete the database access check.${technical}`);
        if (!result.ok) throw new Error(`Vhostra could not connect to the database. ${result.error === 'Account mismatch' ? `The localhost connection matched ${result.identity}, rather than the selected ${input.username}@${input.host}.` : `MariaDB rejected the username, password, host, or permissions (error ${result.code ?? 'unknown'}).`} Database user: ${input.username}; Requested host: ${input.host}${input.database ? `; Database: ${input.database}` : ''}.${technical}`);
        return { message: 'Database access verified successfully.', identity: result.identity! };
    }
    async createDatabase(input: { name: string; charset: string; username: string; password: string; host?: string; existingUser?: boolean }) {
        const name = sqlIdentifier(input.name, 'database name');
        if (input.host !== undefined && typeof input.host !== 'string') throw new Error('Enter a valid database user host.');
        const host = typeof input.host === 'string' ? input.host.toLowerCase() : 'localhost';
        const identity = this.databaseAccount(input.username, host);
        const exists = await this.databaseAccountExists(input.username, host);
        if (input.existingUser && !exists) throw new Error('This database user no longer exists. Refresh the database users and select again.');
        if (!input.existingUser && exists) throw new Error(`Database user already exists. "${input.username}" already exists for host "${host}". Select this user from the Database User list instead. Database user: ${input.username}; Requested host: ${host}.`);
        if (!['utf8mb4','utf8','latin1'].includes(input.charset)) throw new Error('Unsupported MariaDB character set.');
        if ((await this.listDatabases()).includes(name)) throw new Error(`Database already exists. Database: ${name}.`);
        if (typeof input.password !== 'string' || (!input.existingUser && input.password.length < 12)) throw new Error('Database passwords must contain at least 12 characters.');
        // Before any mutation, require the real application path. Existing credentials
        // are verified without resetting the selected account or touching its grants.
        if ((await this.refresh()).state !== 'running') throw new Error('Start the web runtime to verify database setup through PHP localhost.');
        const priorPrivileges = exists ? await this.directDatabasePrivileges(name, identity) : [];
        const addedPrivileges = applicationPrivileges.split(', ').filter(privilege=>!priorPrivileges.includes(privilege));
        let createdUser = false; let createdDatabase = false;
        try {
            if (exists) await this.checkDatabaseAccess({ username: input.username, host, password: input.password });
            if (!exists) { await this.accountSql(`CREATE USER ${identity} IDENTIFIED BY ${sqlLiteral(input.password)}`); createdUser = true; }
            await this.checkDatabaseAccess({ username: input.username, host, password: input.password });
            await this.accountSql(`CREATE DATABASE \`${name}\` CHARACTER SET ${input.charset}`); createdDatabase = true;
            await this.grantDatabaseAccess(name, identity);
            await this.checkDatabaseAccess({ username: input.username, host, password: input.password, database: name, verifyWrites: true });
            return { name, username: input.username, host: 'localhost', accountHost: host, port: 3306, charset: input.charset, message: 'Database created successfully.' };
        } catch (error) {
            const recovery: string[] = [];
            // Only resources created by this attempt may be removed. Existing account
            // grants on other databases and its password are never reset.
            if (createdDatabase) {
                if (exists && addedPrivileges.length) await this.accountSql(`REVOKE ${addedPrivileges.join(', ')} ON ${grantDatabaseName(name)}.* FROM ${identity}`).catch(() => recovery.push('New database access needs review.'));
                await this.accountSql(`DROP DATABASE \`${name}\``).catch(() => recovery.push(`New database ${name} needs review.`));
            }
            if (createdUser) await this.accountSql(`DROP USER ${identity}`).catch(() => recovery.push(`New account ${input.username}@${host} needs review.`));
            throw new Error(redactProgress(`${error instanceof Error ? error.message : String(error)} Database: ${name}. ${recovery.join(' ')}`, [input.password]));
        }
    }
    private async grantDatabaseAccess(database: string, identity: string) {
        await this.accountSql(`GRANT ${applicationPrivileges} ON ${grantDatabaseName(database)}.* TO ${identity}`);
    }
    async updateDatabaseAccess(input: { database: string; username: string; host: string; password: string; resetPassword?: boolean }) {
        input = { ...input, host: typeof input.host === 'string' ? input.host.toLowerCase() : input.host };
        const name = sqlIdentifier(input.database, 'database name'); const identity = this.databaseAccount(input.username, input.host);
        if (!(await this.listDatabases()).includes(name)) throw new Error(`Database does not exist. Database: ${name}.`);
        if (!await this.databaseAccountExists(input.username, input.host)) throw new Error('This database user no longer exists.');
        if (typeof input.password !== 'string') throw new Error('Enter the database password to verify access.');
        if (input.resetPassword && input.password.length < 12) throw new Error('Database passwords must contain at least 12 characters.');
        if ((await this.refresh()).state !== 'running') throw new Error('Start the web runtime to verify database access through PHP localhost.');
        const priorPrivileges = await this.directDatabasePrivileges(name, identity);
        const addedPrivileges = applicationPrivileges.split(', ').filter(privilege=>!priorPrivileges.includes(privilege));
        // Only an explicit reset reads the private authentication metadata, which
        // stays backend-only and allows restoring it if connectivity fails.
        const originalAuthentication = input.resetPassword ? accountCreationStatement(await this.accountSql(`SHOW CREATE USER ${identity}`)).replace(/^CREATE USER /i,'ALTER USER ') : '';
        let passwordChanged = false; let granted = false;
        try {
            if (input.resetPassword) { await this.accountSql(`ALTER USER ${identity} IDENTIFIED BY ${sqlLiteral(input.password)}`); passwordChanged = true; }
            await this.checkDatabaseAccess({ ...input, database: undefined });
            await this.grantDatabaseAccess(name, identity); granted = true;
            await this.checkDatabaseAccess({ ...input, database: name, verifyWrites: true });
            return { message: 'Database access updated successfully.' };
        } catch (error) {
            const recovery: string[] = [];
            if (granted && addedPrivileges.length) await this.accountSql(`REVOKE ${addedPrivileges.join(', ')} ON ${grantDatabaseName(name)}.* FROM ${identity}`).catch(()=>recovery.push('Database grants need review.'));
            if (passwordChanged) await this.accountSql(originalAuthentication).catch(()=>recovery.push('The password changed and could not be restored; check this account.'));
            throw new Error(redactProgress(`${error instanceof Error ? error.message : String(error)} Database: ${name}. ${recovery.join(' ')}`, [input.password]));
        }
    }
    private async directDatabasePrivileges(name: string, identity: string) {
        const grantName = name.replace(/[_%]/g, value => '\\' + value);
        return (await this.accountSql(`SELECT PRIVILEGE_TYPE FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE=${sqlLiteral(identity)} AND TABLE_SCHEMA=${sqlLiteral(grantName)}`)).trim().split('\n').filter(Boolean);
    }

    /** Backend-only backup primitives. Account authentication never crosses IPC. */
    async backupCacheState() {
        const result: Record<'redis' | 'memcached', string | null> = { redis: null, memcached: null };
        for (const service of ['redis', 'memcached'] as const) {
            const file = path.join(this.layout.runtime[service], `${service}.conf`);
            try { if ((await fs.lstat(file)).isSymbolicLink() || (await fs.stat(file)).size > 64 * 1024) throw new Error('Invalid cache configuration.'); result[service] = await fs.readFile(file, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
        return result;
    }
    async restoreBackupCacheState(state: Partial<Record<'redis' | 'memcached', string | null>>) {
        for (const service of ['redis', 'memcached'] as const) {
            if (state[service] === undefined) continue;
            const file = path.join(this.layout.runtime[service], `${service}.conf`);
            if (state[service] === null) { await fs.rm(file, { force: true }); continue; }
            if (Buffer.byteLength(state[service]!) > 64 * 1024) throw new Error('Cache configuration exceeds 64 KiB.');
            await fs.mkdir(path.dirname(file), { recursive: true }); const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
            try { await fs.writeFile(temporary, state[service]!, { mode: 0o600 }); await fs.rename(temporary, file); } finally { await fs.rm(temporary, { force: true }); }
        }
    }
    async backupDatabaseMetadata() {
        const version = (await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-N", "-e", "SELECT VERSION()"])).trim();
        const plugins = (await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-N", "-e", "SELECT PLUGIN_NAME FROM information_schema.PLUGINS WHERE PLUGIN_STATUS='ACTIVE' AND PLUGIN_TYPE='AUTHENTICATION'"])).trim().split("\n");
        return { version, plugins };
    }
    async backupAccounts() {
        const rows = await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-N", "--raw", "-e", "SELECT HEX(User), HEX(Host), is_role FROM mysql.user ORDER BY is_role DESC, User, Host"]);
        const accounts: Array<{ user: string; host: string; role: boolean; create: string; grants: string[] }> = [];
        for (const line of rows.trim().split("\n").filter(Boolean)) {
            const [userHex, hostHex, isRole] = line.split("\t");
            const user = Buffer.from(userHex, "hex").toString(); const host = Buffer.from(hostHex, "hex").toString();
            if (["root", "mysql", "mariadb.sys", "vhostra_phpmyadmin", "vhostra_pma"].includes(user) || !user) continue;
            const role = isRole === "Y";
            const builtInPublicRole = role && user.toUpperCase() === "PUBLIC";
            const identity = role ? sqlLiteral(user) : `${sqlLiteral(user)}@${sqlLiteral(host)}`;
            // MariaDB's PUBLIC role is built in and cannot be recreated. Its
            // grants are still included and reapplied to the candidate server.
            const create = builtInPublicRole ? "" : role ? `CREATE ROLE ${sqlLiteral(user)}` : accountCreationStatement(await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-N", "--raw", "-e", `SHOW CREATE USER ${identity}`]));
            const grants = (await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-N", "--raw", "-e", `SHOW GRANTS FOR ${identity}`])).trim().split("\n").filter(Boolean).sort();
            accounts.push({ user, host, role, create, grants });
        }
        return accounts;
    }
    async restoreBackupAccounts(accounts: Awaited<ReturnType<DockerRuntimeController["backupAccounts"]>>, replace: boolean) {
        // All selected identities are established before inter-account role grants.
        for (const account of accounts) {
            if (["root", "mysql", "mariadb.sys", "vhostra_phpmyadmin", "vhostra_pma"].includes(account.user) || !account.user) throw new Error("Protected database accounts cannot be replaced by a backup.");
            if (account.role && account.user.toUpperCase() === "PUBLIC") continue;
            const identity = account.role ? sqlLiteral(account.user) : `${sqlLiteral(account.user)}@${sqlLiteral(account.host)}`;
            const drop = replace ? `DROP ${account.role ? 'ROLE' : 'USER'} IF EXISTS ${identity};` : '';
            await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-e", `${drop} ${account.create};`]);
        }
        await this.reapplyBackupGrants(accounts);
    }
    async reapplyBackupGrants(accounts: Awaited<ReturnType<DockerRuntimeController["backupAccounts"]>>) {
        for (const account of accounts) for (const grant of account.grants) await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-e", `${grant};`]);
    }
    async removeBackupAccounts(accounts: Awaited<ReturnType<DockerRuntimeController["backupAccounts"]>>) {
        for (const account of accounts) {
            if (["root", "mysql", "mariadb.sys", "vhostra_phpmyadmin", "vhostra_pma"].includes(account.user) || !account.user) throw new Error("Protected database account.");
            if (account.role && account.user.toUpperCase() === "PUBLIC") continue;
            const identity = account.role ? sqlLiteral(account.user) : `${sqlLiteral(account.user)}@${sqlLiteral(account.host)}`;
            await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-e", `DROP ${account.role ? 'ROLE' : 'USER'} IF EXISTS ${identity}`]);
        }
    }
    async prepareBackupDatabase(name: string, replace = false) {
        const database = sqlIdentifier(name, "database name");
        if (["mysql", "sys", "information_schema", "performance_schema"].includes(database)) throw new Error("System databases are not restorable Site data.");
        await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-e", `${replace ? `DROP DATABASE IF EXISTS \`${database}\`;` : ''} CREATE DATABASE \`${database}\``]);
    }
    async databaseBackupStatus() { await this.requireDocker(); if (!(await this.databaseContainerIds(true)).length && !existsSync(path.join(this.databaseLayout.persistentData.mariaDb, "mysql"))) return "absent" as const; return this.databaseStatus(); }
    async phpMyAdminUrl(database?: string) {
        const state = await this.getState();
        if (this.snapshot.state !== "running")
            throw new Error(
                "Start the Vhostra runtime before opening phpMyAdmin.",
            );
        const query = database
            ? `?db=${encodeURIComponent(sqlIdentifier(database, "database name"))}`
            : "";
        return `http://localhost:${state.settings.ports.phpMyAdmin}/phpmyadmin/index.php${query}`;
    }
    async importDatabase(name: string, source: string) {
        const database = sqlIdentifier(name, "database name");
        if (path.extname(source).toLowerCase() !== ".sql")
            throw new Error("Choose an uncompressed .sql database dump.");
        await fs.access(source);
        return this.runDatabaseOperation(`Importing ${database}…`, async () => {
            await executeWithInput(
                this.dockerCommand(),
                this.databaseComposeArguments([
                    "exec",
                    "-T",
                    "mariadb",
                    "mariadb",
                    "-uroot",
                    database,
                ]),
                source,
            );
            return {
                database,
                message: `Imported ${path.basename(source)} into ${database}.`,
            };
        });
    }
    async exportDatabase(name: string, destination: string) {
        const database = sqlIdentifier(name, "database name");
        if (path.extname(destination).toLowerCase() !== ".sql")
            throw new Error("Database exports must use a .sql filename.");
        return this.runDatabaseOperation(`Exporting ${database}…`, async () => {
            const temporary = `${destination}.vhostra-${randomBytes(8).toString("hex")}.tmp`;
            try { await executeWithOutput(
                this.dockerCommand(),
                this.databaseComposeArguments([
                    "exec",
                    "-T",
                    "mariadb",
                    "mariadb-dump",
                    "-uroot",
                    "--single-transaction",
                    "--skip-comments",
                    "--skip-dump-date",
                    "--hex-blob",
                    "--databases",
                    "--routines",
                    "--events",
                    database,
                ]),
                temporary,
            );
            await fs.rename(temporary, destination);
            } finally { await fs.rm(temporary, { force: true }); }
            return {
                database,
                message: `Exported ${database} to ${path.basename(destination)}.`,
            };
        });
    }
    /** Generates one Site from its canonical definition without touching active files. */
    exportSiteConfiguration(host: AppState['virtualHosts'][number], server: 'apache' | 'nginx' | 'openlitespeed') {
        const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(host.id) || !Array.isArray(host.aliases) || [host.hostname, ...host.aliases].some(name => typeof name !== 'string' || !hostname.test(name)) || !path.isAbsolute(host.documentRoot) || /[\r\n\0]/.test(host.documentRoot) || host.indexFiles && (!Array.isArray(host.indexFiles) || host.indexFiles.some(index => !/^[a-z0-9_.-]+$/i.test(index)))) throw new Error('Invalid canonical Site configuration; repair it before export.');
        const container = runtimeDocumentRoot(host);
        const mounts = [{ host, container }];
        const warning = host.source?.status === 'Requires review' || host.preservedDirectives?.length
            ? '# Requires review: unsupported imported source directives are preserved in Vhostra metadata and are not applied here.\n'
            : '';
        if (server === 'apache') {
            const config = apacheConfig(mounts, false, 443, true);
            const secure = host.https.enabled ? apacheConfig(mounts.filter(({ host: item }) => item.https.enabled), true, 443, true) : '';
            return generatedMarker + warning + config + secure;
        }
        if (server === 'nginx') return generatedMarker + warning + nginxConfig(mounts, host.https.enabled, 443, true);
        const files = this.exportOpenLiteSpeedFiles(host);
        return `${generatedMarker}${warning}# httpd_config.conf\n${files.main}\n# vhosts/${host.id}/vhconf.conf\n${files.vhost}`;
    }
    /** A native OpenLiteSpeed export has a listener map and a separate vhconf. */
    exportOpenLiteSpeedFiles(host: AppState['virtualHosts'][number]) {
        const container = runtimeDocumentRoot(host);
        const mounts = [{ host, container }];
        const maps = openLiteSpeedConfig(mounts);
        const mapping = maps.split('\n').filter(Boolean).map(line => `  ${line}`).join('\n');
        const http = `listener VhostraHTTP {\n  address *:8088\n  secure 0\n${mapping}\n}\n`;
        const tlsMapping = openLiteSpeedConfig(mounts.filter(({ host }) => host.https.enabled)).split('\n').filter(Boolean).map(line => `  ${line}`).join('\n');
        const tls = host.https.enabled ? `listener VhostraTLS {\n  address *:8443\n  secure 1\n  keyFile /etc/vhostra/certificates/current/server.key\n  certFile /etc/vhostra/certificates/current/server.pem\n${tlsMapping}\n}\n` : '';
        const main = `${generatedMarker}# Add these listener and virtualHost blocks to the OpenLiteSpeed server configuration.\n${http}${tls}${openLiteSpeedVirtualHosts(mounts).replace(`/usr/local/lsws/conf/vhostra-sites/${host.id}.conf`, `$SERVER_ROOT/conf/vhosts/${host.id}/vhconf.conf`)}`;
        return { main, vhost: generatedMarker + openLiteSpeedSiteConfig(host, container, true, 443) };
    }
    async repairDatabase(name: string) {
        const database = sqlIdentifier(name, "database name");
        return this.runDatabaseOperation(
            `Checking ${database} tables…`,
            async () => {
                const rows = (
                    await this.databaseCompose([
                        "exec",
                        "-T",
                        "mariadb",
                        "mariadb",
                        "-uroot",
                        "-N",
                        "-e",
                        `SELECT TABLE_NAME, COALESCE(ENGINE, '') FROM information_schema.TABLES WHERE TABLE_SCHEMA=${sqlLiteral(database)} AND TABLE_TYPE='BASE TABLE'`,
                    ])
                )
                    .split("\n")
                    .filter(Boolean)
                    .map((line) => line.split("\t"));
                const results: string[] = [];
                for (const [table, engine] of rows) {
                    if (engine === "MyISAM" || engine === "Aria") {
                        await this.databaseCompose([
                            "exec",
                            "-T",
                            "mariadb",
                            "mariadb",
                            "-uroot",
                            "-e",
                            `REPAIR TABLE \`${database}\`.\`${table}\``,
                        ]);
                        results.push(`${table}: repaired (${engine})`);
                    } else {
                        await this.databaseCompose([
                            "exec",
                            "-T",
                            "mariadb",
                            "mariadb",
                            "-uroot",
                            "-e",
                            `CHECK TABLE \`${database}\`.\`${table}\``,
                        ]);
                        results.push(
                            `${table}: checked (${engine || "unknown engine"}; no table repair attempted)`,
                        );
                    }
                }
                return {
                    database,
                    message: results.length
                        ? results.join("; ")
                        : "No base tables to check.",
                };
            },
        );
    }
    async deleteDatabase(name: string) {
        const database = sqlIdentifier(name, "database name");
        return this.runDatabaseOperation(`Deleting ${database}…`, async () => {
            await this.databaseCompose([
                "exec",
                "-T",
                "mariadb",
                "mariadb",
                "-uroot",
                "-e",
                `DROP DATABASE \`${database}\``,
            ]);
            return {
                database,
                message: `Deleted ${database}. Database users were not changed.`,
            };
        });
    }

    private get runtimeRoot() {
        return path.dirname(this.layout.runtime.apache);
    }
    private get composeFile() {
        return path.join(this.runtimeRoot, "compose.yml");
    }
    private get environmentFile() {
        return path.join(this.runtimeRoot, ".env");
    }
    private appendProgress(text: string, notify = true) {
        if (!this.progress) return;
        const safeLines: string[] = [];
        for (const line of text.split(/\r?\n/)) {
            if (/-----BEGIN [^-]*(?:PRIVATE KEY|CERTIFICATE)-----/.test(line)) this.hiddenProgressMaterial = true;
            if (this.hiddenProgressMaterial) {
                if (/-----END [^-]+-----/.test(line)) this.hiddenProgressMaterial = false;
                continue;
            }
            safeLines.push(line);
        }
        const lines = redactProgress(safeLines.join("\n"), this.secrets).split(/\r?\n/).filter(line => line.trim());
        this.progress.total += lines.length;
        this.progress.lines = [...this.progress.lines, ...lines.map(line => line.slice(0, 2000))].slice(-300);
        this.snapshot = { ...this.snapshot, progress: { ...this.progress, lines: [...this.progress.lines] } };
        if (notify && !this.progressNotification) this.progressNotification = setTimeout(() => {
            this.progressNotification = undefined;
            if (this.progress && !this.disposed) this.listeners.forEach(listener => listener());
        }, 50);
    }
    private set(next: Omit<RuntimeSnapshot, "updatedAt">) {
        const message = this.httpsWarning && !next.message.includes('HTTPS is unavailable:')
            ? `${next.message} HTTPS is unavailable: ${this.httpsWarning}`
            : next.message;
        this.appendProgress(message, false);
        clearTimeout(this.progressNotification); this.progressNotification = undefined;
        const previousMessage = this.snapshot.message;
        this.snapshot = {
            ...next,
            serviceRevision: this.serviceRevision,
            serviceTransitions: this.transitionStates(),
            progress: this.progress ? { ...this.progress, lines: [...this.progress.lines] } : undefined,
            message: redactProgress(message, this.secrets),
            updatedAt: new Date().toISOString(),
        };
        const welcomeMessage = this.snapshot.message;
        if (welcomeMessage !== previousMessage) this.welcomeWrites = this.welcomeWrites.then(async () => { await this.updateWelcome?.(welcomeMessage); })
            .catch(error => { console.error("Vhostra welcome update failed:", redactProgress(error instanceof Error ? error.message : String(error), this.secrets)); });
        this.listeners.forEach((listener) => listener());
        return this.snapshot;
    }
    private transitionStates(): RuntimeSnapshot['serviceTransitions'] {
        const states: RuntimeSnapshot['serviceTransitions'] = {};
        for (const id of this.startingServices) states[id] = 'starting';
        for (const id of this.stoppingServices) states[id] = 'stopping';
        for (const id of this.restartingServices) states[id] = 'restarting';
        return states;
    }
    private markStarting(id: ManagedServiceStatus['id']) {
        this.stoppingServices.delete(id);
        this.restartingServices.delete(id);
        this.failedServices.delete(id);
        this.startingServices.add(id);
        this.serviceRevision++;
        this.snapshot = { ...this.snapshot, serviceRevision: this.serviceRevision, serviceTransitions: this.transitionStates() };
        this.listeners.forEach(listener => listener());
    }
    private clearStarting(id: ManagedServiceStatus['id']) {
        if (!this.startingServices.delete(id)) return;
        this.serviceRevision++;
        this.snapshot = { ...this.snapshot, serviceRevision: this.serviceRevision, serviceTransitions: this.transitionStates() };
        this.listeners.forEach(listener => listener());
    }
    private finishStarting(ids: ManagedServiceStatus['id'][]) {
        let changed = false;
        for (const id of ids) changed = this.startingServices.delete(id) || changed;
        if (changed) this.serviceRevision++;
    }
    private markStopping(id: ManagedServiceStatus['id']) {
        this.startingServices.delete(id);
        this.restartingServices.delete(id);
        this.failedServices.delete(id);
        this.stoppingServices.add(id);
        this.serviceRevision++;
        this.snapshot = { ...this.snapshot, serviceRevision: this.serviceRevision, serviceTransitions: this.transitionStates() };
        this.listeners.forEach(listener => listener());
    }
    private clearStopping(id: ManagedServiceStatus['id']) {
        if (!this.stoppingServices.delete(id)) return;
        this.serviceRevision++;
        this.snapshot = { ...this.snapshot, serviceRevision: this.serviceRevision, serviceTransitions: this.transitionStates() };
        this.listeners.forEach(listener => listener());
    }
    private markRestarting(id: ManagedServiceStatus['id']) {
        this.startingServices.delete(id); this.stoppingServices.delete(id); this.failedServices.delete(id);
        this.restartingServices.add(id); this.serviceRevision++;
        this.snapshot = { ...this.snapshot, serviceRevision: this.serviceRevision, serviceTransitions: this.transitionStates() };
        this.listeners.forEach(listener => listener());
    }
    private clearRestarting(id: ManagedServiceStatus['id']) {
        if (!this.restartingServices.delete(id)) return;
        this.serviceRevision++; this.snapshot = { ...this.snapshot, serviceRevision: this.serviceRevision, serviceTransitions: this.transitionStates() };
        this.listeners.forEach(listener => listener());
    }
    private async runExclusive<T>(
        state: RuntimeState,
        message: string,
        task: () => Promise<T>,
    ): Promise<T> {
        if (this.operation)
            throw new Error(
                "A Vhostra service operation is already in progress.",
            );
        this.counters.operations++;
        this.hiddenProgressMaterial = false;
        this.progress = { id: ++progressSequence, lines: [], total: 0 };
        this.set({ state, message, services: this.snapshot.services });
        const result = Promise.resolve().then(async () => {
            const secretFiles = [this.environmentFile];
            if (this.databaseRoot) secretFiles.push(path.join(this.databaseRoot, 'secrets.env'));
            for (const file of secretFiles) {
                try {
                    const environment = await fs.readFile(file, "utf8");
                    for (const line of environment.split(/\r?\n/)) {
                        const match = line.match(/^[^#=]*(?:PASSWORD|SECRET|TOKEN|KEY)[^=]*=(.*)$/i);
                        if (match) this.secrets.add(match[1].replace(/^['"]|['"]$/g, ""));
                    }
                } catch { /* first start has no credentials yet */ }
            }
            return task();
        }).catch(async (error) => {
            for (const id of [...this.startingServices, ...this.stoppingServices, ...this.restartingServices]) this.failedServices.add(id);
            const current = await this.getState().catch(()=>null);
            const mappings: Array<[string,string]> = [['/etc/vhostra/nginx',this.layout.runtime.nginx],['/etc/vhostra/apache',this.layout.runtime.apache],['/etc/vhostra/php',this.layout.runtime.php],['/etc/vhostra/openlitespeed',this.layout.runtime.openLiteSpeed],['/usr/local/lsws/conf/vhostra-sites',this.layout.runtime.openLiteSpeed], ...(current?.sites ?? []).filter(site=>!site.builtIn).map(site=>[`/var/www/vhostra/${site.vhostId}`,site.documentRoot] as [string,string])];
            const message = mapDiagnosticPaths(redactProgress(error instanceof Error ? error.message : String(error), this.secrets),mappings);
            this.set({
                state: "error",
                message,
                services: [],
            });
            throw new Error(message);
        });
        this.operation = result
            .then(
                () => undefined,
                () => undefined,
            )
            .finally(() => {
                this.operation = null;
                if (this.startingServices.size || this.stoppingServices.size || this.restartingServices.size && !this.fullRestart) {
                    this.startingServices.clear();
                    this.stoppingServices.clear();
                    if (!this.fullRestart) this.restartingServices.clear();
                    this.serviceRevision++;
                    this.snapshot = { ...this.snapshot, serviceRevision: this.serviceRevision, serviceTransitions: this.transitionStates() };
                }
                clearTimeout(this.progressNotification); this.progressNotification = undefined;
                this.progress = undefined;
                this.snapshot = { ...this.snapshot, progress: undefined };
                this.listeners.forEach(listener => listener());
            });
        return result;
    }
    /** Delete only unused, labeled build-cache images. Never containers/volumes/data.
     * Recovery tags lease old images until the corresponding transaction succeeds. */
    async cleanupImages() {
        const ids = (await this.docker(["image", "ls", "--filter", `label=${managedLabel}`,
            "--quiet", "--no-trunc"])).trim().split(/\s+/).filter(Boolean);
        if (!ids.length) return;
        const images = JSON.parse(await this.docker(["image", "inspect", ...new Set(ids)])) as Array<{
            Id: string; Created: string; RepoTags?: string[]; Config?: { Labels?: Record<string, string> };
        }>;
        const containers = (await this.docker(["ps", "--all", "--quiet"])).trim().split(/\s+/).filter(Boolean);
        const used = new Set<string>(containers.length ? JSON.parse(await this.docker(["inspect", ...containers])).map((row: { Image: string }) => row.Image) : []);
        const sorted = images.sort((a, b) => b.Created.localeCompare(a.Created));
        const retained = new Map<string, number>();
        for (const image of sorted) {
            const purpose = image.Config?.Labels?.["com.vhostra.purpose"];
            if (!purpose || !["runtime-image", "mariadb-image"].includes(purpose)) continue;
            const count = retained.get(purpose) ?? 0;
            retained.set(purpose, count + 1);
            if (count < (purpose === "runtime-image" ? 6 : 2)) continue;
            const tags = image.RepoTags ?? [];
            if (used.has(image.Id) || image.Config?.Labels?.["com.vhostra.managed"] !== "true"
                || !tags.length
                || tags.some(tag => !(purpose === "runtime-image" ? /^vhostra-runtime:build-[a-f0-9]{24}$/ : /^vhostra-mariadb:build-[a-f0-9]{24}$/).test(tag)) || tags.includes(this.imageName)) continue;
            // No force; Docker refuses images that acquire container references.
            await this.docker(["image", "rm", ...tags]);
        }
    }
    private async upCompatibleImage(forceRecreate = false) {
        if (process.arch === "x64") await this.requireX86V3();
        for (const site of (await this.getState()).sites.filter(site => !site.builtIn)) {
            if (!(await fs.stat(site.documentRoot).catch(() => null))?.isDirectory()) throw new Error(`Site “${site.name}” needs an existing host document root. Edit its directory in Sites before starting Services.`);
        }
        // Tags encode the complete build inputs, independent of candidate/test scope.
        const exists = await this.docker(["image", "ls", "--quiet", "--filter", `reference=${this.imageName}`]);
        let compatible = false;
        if (exists.trim()) {
            const images = JSON.parse(await this.docker(["image", "inspect", this.imageName]));
            const labels = images[0]?.Config?.Labels;
            compatible = labels?.["com.vhostra.managed"] === "true" && labels["com.vhostra.purpose"] === "runtime-image";
            if (!compatible) throw new Error("The compatible runtime tag is owned by an unrecognized image; refusing to overwrite it.");
        }
        if (!compatible) { this.counters.builds++; await this.compose(["build", "runtime"]); }
        if (this.snapshot.state !== 'running' || forceRecreate) {
            const state = await this.getState();
            this.markStarting('web');
            if (state.settings.optionalServices.redis) this.markStarting('redis');
            if (state.settings.optionalServices.memcached) this.markStarting('memcached');
        }
        await this.compose(["up", "--detach", "--no-build", "--pull", "never", ...(forceRecreate ? ["--force-recreate"] : []), "--no-deps", "runtime"]);
    }
    private async isAlmaRuntimeImage(image: string) {
        const rows = JSON.parse(await this.docker(["image", "inspect", image]));
        return rows[0]?.Config?.Labels?.["com.vhostra.runtime.base"] === "almalinux-10.3";
    }
    private async needsAlmaMigration() {
        if (!existsSync(this.composeFile)) return false;
        const image = (await this.compose(["images", "--quiet", "runtime"], true)).trim().split("\n")[0];
        return !image || !(await this.isAlmaRuntimeImage(image));
    }
    private async requireX86V3() {
        const output = await this.docker([
            "run", "--rm", "--platform", "linux/amd64", "--entrypoint", "/bin/sh", almaLinuxImage,
            "-lc", "awk '/^flags[[:space:]]*:/ { for (i=3;i<=NF;i++) f[$i]=1; exit } END { for (x in f) print x }' /proc/cpuinfo",
        ]);
        const flags = new Set(output.toLowerCase().split(/\s+/));
        const required = ["avx", "avx2", "bmi1", "bmi2", "fma", "lzcnt", "movbe", "popcnt", "sse4_1", "sse4_2"];
        const missing = required.filter(flag => flag === "lzcnt" ? !flags.has("lzcnt") && !flags.has("abm") : !flags.has(flag));
        if (missing.length)
            throw new Error(`This x86-64 CPU does not provide the x86-64-v3 features required by the AlmaLinux 10 LiteSpeed/Remi package set (${missing.join(", ")}). The existing runtime was left unchanged.`);
    }
    private async requireDocker() {
        const check = await this.checkPrerequisite();
        if (check.state !== "ready") throw new Error(prerequisiteMessage(check));
        this.appendProgress("✓ Docker runtime available");
    }
    private async generate(state: AppState, hostIdentity = currentRuntimeHostIdentity()) {
        const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
        const names = new Set<string>();
        for (const host of state.virtualHosts) {
            if (!/^(?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|vhostra-localhost-vhost)$/i.test(host.id) || !Array.isArray(host.aliases)
                || [host.hostname, ...host.aliases].some(name => typeof name !== 'string' || !hostname.test(name))
                || !path.isAbsolute(host.documentRoot) || /[\r\n\0]/.test(host.documentRoot)
                || (host.indexFiles && (!Array.isArray(host.indexFiles) || !host.indexFiles.length || host.indexFiles.length > 16 || host.indexFiles.some(index => typeof index !== 'string' || !/^[a-z0-9_.-]+$/i.test(index))))) throw new Error('Invalid canonical virtual-host fields; repair the definition before generating native configuration.');
            for (const name of [host.hostname, ...host.aliases]) { if (names.has(name.toLowerCase())) throw new Error(`Canonical hostname collision: ${name}`); names.add(name.toLowerCase()); }
            const site = state.sites.find(site => site.vhostId === host.id);
            if (!site || site.documentRoot !== host.documentRoot) throw new Error(`Canonical site and virtual-host roots disagree for ${host.hostname}.`);
        }
        this.resourceStorageCache = null;
        await fs.mkdir(this.runtimeRoot, { recursive: true });
        await Promise.all(
            [
                this.layout.runtime.apache,
                this.layout.runtime.nginx,
                this.layout.runtime.openLiteSpeed,
                this.layout.runtime.php,
                this.layout.runtime.mariaDb,
                this.layout.runtime.phpMyAdmin,
                this.layout.runtime.redis,
                this.layout.runtime.memcached,
                this.layout.logs,
            ].map((directory) => fs.mkdir(directory, { recursive: true })),
        );
        await this.ensureEnvironment();
        await this.prepareDatabase(state);
        await Promise.all([
            fs.writeFile(
                path.join(
                    this.layout.sites,
                    "localhost",
                    "public",
                    "vhostra-health.php",
                ),
                '<?php echo (PHP_SAPI === "litespeed" ? "vhostra-lsphp:" : "vhostra-php-fpm:") . PHP_VERSION;\n',
                { mode: 0o600 },
            ),
            fs.writeFile(
                path.join(
                    this.layout.sites,
                    "localhost",
                    "public",
                    "vhostra-extensions.php",
                ),
                '<?php foreach (["mysqli", "pdo_mysql", "redis", "memcached"] as $extension) { echo $extension . ":" . (extension_loaded($extension) ? "1" : "0") . "\\n"; } echo "opcache:" . ((function_exists("opcache_get_status") && ini_get("opcache.enable")) ? "1" : "0") . "\\n";\n',
                { mode: 0o600 },
            ),
            fs.writeFile(
                path.join(this.layout.sites, "localhost", "public", "vhostra-cache-health.php"),
                `<?php
foreach (['localhost', '127.0.0.1'] as $host) {
  if (${state.settings.optionalServices.redis ? 'true' : 'false'}) { try { $r = new Redis(); if ($r->connect($host, ${state.settings.ports.redis}, 2) && $r->ping()) echo "redis:$host:ok\\n"; $r->close(); } catch (Throwable $e) {} }
  if (${state.settings.optionalServices.memcached ? 'true' : 'false'}) { try { $m = new Memcached(); $m->setOption(Memcached::OPT_CONNECT_TIMEOUT, 2000); $m->addServer($host, ${state.settings.ports.memcached}); $v = $m->getVersion(); if ($v && !in_array('255.255.255', $v, true)) echo "memcached:$host:ok\\n"; $m->quit(); } catch (Throwable $e) {} }
}
`, { mode: 0o600 },
            ),
            fs.writeFile(
                path.join(
                    this.layout.sites,
                    "localhost",
                    "public",
                    "vhostra-extension-state.php",
                ),
                '<?php header("Content-Type: application/json"); echo json_encode(get_loaded_extensions());\n',
                { mode: 0o600 },
            ),
        ]);
        const mounts = state.virtualHosts.map((host) => ({
            host,
            container: runtimeDocumentRoot(host),
        }));
        for (const { host } of mounts) {
            const directory = path.join(this.layout.logs, "sites", host.id);
            await fs.mkdir(directory, { recursive: true });
            // Logs are host-owned, but shared with the container's PHP/web workers.
            // Group access is configured in the Linux runtime; never expose them to
            // every local user with world-writable permissions.
            await fs.chmod(directory, 0o770);
            for (const name of ["access.log", "error.log"]) {
                const file = path.join(directory, name);
                const handle = await fs.open(file, "a", 0o660); await handle.close();
                // Do not chmod a pre-existing file here: it may be owned by the
                // runtime container and the unprivileged host process cannot safely
                // change its mode. The container normalizes only managed Site logs.
            }
        }
        await Promise.all([
            fs.writeFile(
                path.join(this.layout.runtime.php, "vhostra.ini"),
                "expose_php=Off\nlog_errors=On\nerror_log=/dev/stderr\nmysqli.default_socket=/run/mysqld/mysqld.sock\npdo_mysql.default_socket=/run/mysqld/mysqld.sock\n",
                { mode: 0o600 },
            ),
            fs.writeFile(
                path.join(this.layout.runtime.phpMyAdmin, "README.txt"),
                "phpMyAdmin is configured by the generated Vhostra Compose project.\n",
                { mode: 0o600 },
            ),
            writeIfMissing(
                path.join(this.layout.runtime.redis, "redis.conf"),
                "bind 127.0.0.1\nprotected-mode yes\nappendonly no\nsave \"\"\nmaxmemory 64mb\nmaxmemory-policy allkeys-lru\n",
                { mode: 0o600 },
            ),
            writeIfMissing(
                path.join(this.layout.runtime.memcached, "memcached.conf"),
                "-u nobody\n-l 127.0.0.1\n-m 32\n-c 128\n-t 1\n",
                { mode: 0o600 },
            ),
        ]);
        const redisFile = path.join(this.layout.runtime.redis, "redis.conf");
        const memcachedFile = path.join(this.layout.runtime.memcached, "memcached.conf");
        const redisSource = await fs.readFile(redisFile, "utf8");
        const redisPort = `port ${state.settings.ports.redis}`;
        const redisConfigured = /^port\s+\d+.*$/m.test(redisSource) ? redisSource.replace(/^port\s+\d+.*$/gm, redisPort) : `${redisSource}\n${redisPort}\n`;
        if (redisConfigured !== redisSource) await fs.writeFile(redisFile, redisConfigured, { mode: 0o600 });
        const memcachedSource = await fs.readFile(memcachedFile, "utf8");
        // Older generated profiles contained only memory/port flags. Memcached
        // refuses to start as root without -u, so repair missing safe defaults
        // while retaining the profile's existing local configuration/comments.
        const memcachedDefaults = `${/(?:^|\s)-u\s+\S+/.test(memcachedSource) ? '' : '-u nobody\n'}${/(?:^|\s)-l\s+\S+/.test(memcachedSource) ? '' : '-l 127.0.0.1\n'}${memcachedSource}`;
        const memcachedPort = `-p ${state.settings.ports.memcached}`;
        const memcachedConfigured = /(?:^|\s)-p\s+\d+/.test(memcachedDefaults) ? memcachedDefaults.replace(/(^|\s)-p\s+\d+/g, `$1${memcachedPort}`) : `${memcachedDefaults}\n${memcachedPort}\n`;
        if (memcachedConfigured !== memcachedSource) await fs.writeFile(memcachedFile, memcachedConfigured, { mode: 0o600 });
        await fs.rm(path.join(this.layout.runtime.php, "roots.json"), { force: true }); // Obsolete CLI-development-server router map.
        await fs.writeFile(path.join(this.layout.runtime.php, "site-logrotate.conf"),
            mounts.flatMap(({ host }) => ["access", "error"].map(kind => `/var/log/vhostra/sites/${host.id}/${kind}.log`)).join(" ") + " {\n  size 5M\n  rotate 3\n  copytruncate\n  missingok\n  notifempty\n  su root root\n}\n", { mode: 0o644 });
        await this.writeServerConfiguration(
            state.settings.selectedWebServer,
            state.settings.selectedPhpVersion,
            mounts,
            state.settings.ports.https,
        );
        await fs.cp(
            existsSync(fileURLToPath(new URL("../runtime-image/", import.meta.url)))
                ? fileURLToPath(new URL("../runtime-image/", import.meta.url))
                : path.join(process.resourcesPath, "runtime-image"),
            path.join(this.runtimeRoot, "image"),
            { recursive: true, force: true },
        );
        const hash = createHash("sha256");
        const imageRoot = path.join(this.runtimeRoot, "image");
        const hashFiles = async (directory: string): Promise<void> => {
            for (const entry of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
                const file = path.join(directory, entry.name);
                if (entry.isDirectory()) await hashFiles(file);
                else if (entry.isFile()) { hash.update(path.relative(imageRoot, file)); hash.update(await fs.readFile(file)); }
            }
        };
        await hashFiles(imageRoot);
        hash.update(JSON.stringify([state.settings.selectedPhpVersion,
            [...new Set(state.settings.php.extensions)].sort(),
            [...new Set(state.settings.php.disabledExtensions ?? [])].sort(), state.settings.php.cwebpEnabled]));
        this.imageName = `vhostra-runtime:build-${hash.digest("hex").slice(0, 24)}`;
        await fs.writeFile(
            this.composeFile,
            singleRuntimeComposeYaml(
                state,
                this.layout,
                this.scope,
                !this.httpsWarning,
                this.imageName,
                this.databaseNetwork,
                hostIdentity,
            ),
            { mode: 0o600 },
        );
    }
    async redactLocalLog(value: string) {
        // Reading a log must not initialize credentials or start services.
        try {
            const file = path.join(this.databaseLayout.runtime.mariaDb, "secrets.env");
            if ((await fs.stat(file)).size <= 64 * 1024) {
                for (const line of (await fs.readFile(file, "utf8")).split(/\r?\n/)) {
                    const match = line.match(/^[^#=]*(?:PASSWORD|SECRET|TOKEN|KEY)[^=]*=(.+)$/i);
                    if (match) this.secrets.add(match[1]);
                }
            }
        } catch { /* no managed credentials yet */ }
        return redactProgress(value, this.secrets);
    }
    private async ensureEnvironment() {
        await fs.mkdir(this.databaseLayout.runtime.mariaDb, { recursive: true });
        let contents = "";
        try {
            contents = await fs.readFile(path.join(this.databaseLayout.runtime.mariaDb, "secrets.env"), "utf8");
        } catch {
            try { contents = await fs.readFile(this.databaseOwner?.environmentFile ?? this.environmentFile, "utf8"); } catch { /* first use */ }
        }
        const missing = (name: string) =>
            !new RegExp(`^${name}=`, "m").test(contents);
        if (missing("MARIADB_ROOT_PASSWORD"))
            contents += `MARIADB_ROOT_PASSWORD=${randomBytes(24).toString("base64url")}\n`;
        if (missing("VHOSTRA_PMA_BLOWFISH_SECRET"))
            contents += `VHOSTRA_PMA_BLOWFISH_SECRET=${randomBytes(32).toString("base64url")}\n`;
        if (missing("VHOSTRA_PMA_PASSWORD"))
            contents += `VHOSTRA_PMA_PASSWORD=${randomBytes(32).toString("base64url")}\n`;
        for (const line of contents.split(/\r?\n/)) {
            const match = line.match(/^[^#=]*(?:PASSWORD|SECRET|TOKEN|KEY)[^=]*=(.*)$/i);
            if (match) this.secrets.add(match[1]);
        }
        await writeIfMissing(path.join(this.databaseLayout.runtime.mariaDb, "secrets.env"), contents, { mode: 0o600 });
        await fs.writeFile(this.environmentFile, contents.split(/\r?\n/).filter(line => line.startsWith("VHOSTRA_PMA_")).join("\n") + "\n", { mode: 0o600 });
    }
    private async provisionPhpMyAdmin() {
        if (["stopped", "not-created"].includes(await this.databaseStatus())) return;
        const contents = await fs.readFile(this.environmentFile, "utf8");
        const password = contents
            .match(/^VHOSTRA_PMA_PASSWORD=(.+)$/m)?.[1]
            ?.trim();
        if (!password)
            throw new Error(
                "Vhostra could not prepare secure phpMyAdmin credentials.",
            );
        const marker = path.join(this.databaseRoot, "pma-provisioned");
        const identity = createHash("sha256").update(password).digest("hex");
        if (await fs.readFile(marker, "utf8").catch(() => "") === identity) return;
        const secret = sqlLiteral(password);
        const statement = `CREATE USER IF NOT EXISTS 'vhostra_pma'@'localhost' IDENTIFIED BY ${secret}; CREATE USER IF NOT EXISTS 'vhostra_pma'@'%' IDENTIFIED BY ${secret}; ALTER USER 'vhostra_pma'@'localhost' IDENTIFIED BY ${secret}; ALTER USER 'vhostra_pma'@'%' IDENTIFIED BY ${secret}; REVOKE GRANT OPTION ON *.* FROM 'vhostra_pma'@'localhost'; REVOKE GRANT OPTION ON *.* FROM 'vhostra_pma'@'%'; GRANT ALL PRIVILEGES ON *.* TO 'vhostra_pma'@'localhost'; GRANT ALL PRIVILEGES ON *.* TO 'vhostra_pma'@'%'; FLUSH PRIVILEGES;`;
        let lastError: unknown;
        for (let attempt = 0; attempt < 20; attempt += 1) {
            try {
                await this.databaseCompose([
                    "exec",
                    "-T",
                    "mariadb",
                    "mariadb",
                    "-uroot",
                    "-e",
                    statement,
                ]);
                await fs.writeFile(marker, identity, { mode: 0o600 });
                return;
            } catch (error) {
                lastError = error;
                await wait(1_000);
            }
        }
        throw lastError instanceof Error
            ? lastError
            : new Error("MariaDB did not become ready for phpMyAdmin.");
    }
    private async runDatabaseOperation<T>(
        message: string,
        action: () => Promise<T>,
    ) {
        return this.runExclusive("starting", message, async () => {
            await this.requireDocker();
            const result = await action();
            await this.refresh();
            return result;
        });
    }
    private async cleanGenerated(state: AppState) {
        await cleanObsoleteGenerated(this.layout.configuration.generated, state.settings.selectedWebServer);
        await cleanObsoleteRuntime(this.layout, state.settings.selectedWebServer, state.virtualHosts.map(host => host.id));
    }
    private async writeServerConfiguration(
        server: WebServer,
        phpVersion: PhpVersion,
        mounts: Array<{
            host: AppState["virtualHosts"][number];
            container: string;
        }>,
        httpsPort: number,
    ) {
        const generated = this.layout.configuration.generated;
        await fs.mkdir(generated, { recursive: true });
        const local = mounts.find(({ host }) => host.builtIn === "localhost");
        if (local) await fs.writeFile(path.join(this.layout.runtime.openLiteSpeed, "localhost.conf"),
            generatedMarker + openLiteSpeedSiteConfig({ ...local.host, indexFiles: ["index.html"] }, local.container, !this.httpsWarning, httpsPort), { mode: 0o600 });
        {
            // Always generate the PHP backend's host routing, regardless of frontend.
            const managedMounts = mounts.filter(
                ({ host }) => host.builtIn !== "localhost",
            );
            await fs.mkdir(
                path.join(this.layout.runtime.openLiteSpeed, "sites"),
                { recursive: true },
            );
            await Promise.all([
                fs.writeFile(
                    path.join(
                        this.layout.runtime.openLiteSpeed,
                        "vhostra-maps.conf",
                    ),
                    generatedMarker + openLiteSpeedConfig(managedMounts),
                    { mode: 0o600 },
                ),
                fs.writeFile(
                    path.join(
                        this.layout.runtime.openLiteSpeed,
                        "vhostra-vhosts.conf",
                    ),
                    generatedMarker + openLiteSpeedVirtualHosts(managedMounts),
                    { mode: 0o600 },
                ),
                ...managedMounts.map(({ host, container }) =>
                    fs.writeFile(
                        path.join(
                            this.layout.runtime.openLiteSpeed,
                            "sites",
                            `${host.id}.conf`,
                        ),
                        generatedMarker + openLiteSpeedSiteConfig(host, container, !this.httpsWarning, httpsPort),
                        { mode: 0o600 },
                    ),
                ),
            ]);
        }
        if (server === "apache") {
            let config = apacheConfig(mounts, false, httpsPort, !this.httpsWarning);
            if (!this.httpsWarning) config += apacheConfig(mounts.filter(({ host }) => host.https.enabled), true, httpsPort, true);
            await Promise.all([
                fs.writeFile(
                    path.join(this.layout.runtime.apache, "vhostra.conf"),
                    generatedMarker + config,
                    { mode: 0o600 },
                ),
                fs.writeFile(
                    path.join(generated, "apache-vhosts.conf"),
                    generatedMarker + config,
                    { mode: 0o600 },
                ),
            ]);
        } else if (server === "nginx") {
            const config = nginxConfig(mounts, !this.httpsWarning, httpsPort, true);
            await Promise.all([
                fs.writeFile(
                    path.join(this.layout.runtime.nginx, "default.conf"),
                    generatedMarker + config,
                    { mode: 0o600 },
                ),
                fs.writeFile(
                    path.join(generated, "nginx-vhosts.conf"),
                    generatedMarker + config,
                    { mode: 0o600 },
                ),
            ]);
        } else {
            // The stock Example vhost remains the protected localhost vhost. Only
            // user-created portable definitions are injected as additional OLS vhosts.
            const managedMounts = mounts.filter(
                ({ host }) => host.builtIn !== "localhost",
            );
            const main = openLiteSpeedConfig(managedMounts);
            const tlsMaps = openLiteSpeedConfig(managedMounts.filter(({ host }) => host.https.enabled));
            const virtualHosts = openLiteSpeedVirtualHosts(managedMounts);
            await fs.mkdir(
                path.join(this.layout.runtime.openLiteSpeed, "sites"),
                { recursive: true },
            );
            await Promise.all([
                fs.writeFile(
                    path.join(
                        this.layout.runtime.openLiteSpeed,
                        "vhostra-maps.conf",
                    ),
                    generatedMarker + main,
                    { mode: 0o600 },
                ),
                fs.writeFile(path.join(this.layout.runtime.openLiteSpeed, "vhostra-tls-maps.conf"), generatedMarker + tlsMaps, { mode: 0o600 }),
                fs.writeFile(
                    path.join(
                        this.layout.runtime.openLiteSpeed,
                        "vhostra-vhosts.conf",
                    ),
                    generatedMarker + virtualHosts,
                    { mode: 0o600 },
                ),
                ...managedMounts.map(({ host, container }) =>
                    fs.writeFile(
                        path.join(
                            this.layout.runtime.openLiteSpeed,
                            "sites",
                            `${host.id}.conf`,
                        ),
                        generatedMarker + openLiteSpeedSiteConfig(host, container, !this.httpsWarning, httpsPort),
                        { mode: 0o600 },
                    ),
                ),
                fs.writeFile(
                    path.join(generated, "openlitespeed-vhosts.conf"),
                    generatedMarker + `${main}\n${virtualHosts}\n${managedMounts.map(({ host, container }) => `# ${host.hostname} (${host.id})\n${openLiteSpeedSiteConfig(host, container, !this.httpsWarning, httpsPort)}`).join("\n")}`,
                    { mode: 0o600 },
                ),
            ]);
        }
        // Keeps the PHP policy explicit in generated config metadata without exposing it over HTTP.
        await fs.writeFile(
            path.join(generated, "runtime-selection.json"),
            JSON.stringify(
                { owner: "vhostra", schemaVersion: 1, server, phpVersion, generatedAt: new Date().toISOString() },
                null,
                2,
            ),
            { mode: 0o600 },
        );
    }
    private async ensurePortsAvailable(
        ports: number[],
        allowProjectPorts = false,
    ) {
        this.httpsWarning = '';
        const conflicts = await this.portConflicts(ports, allowProjectPorts);
        if (conflicts.length)
            throw new Error(
                `Vhostra cannot start because required ports are already in use.\n${conflicts.join("\n")}\nVhostra did not stop or modify the owner. Choose available ports in Settings or close the owning application.`,
            );
    }
    private async checkOptionalHttpsPort(allowProjectPorts = false) {
        const state = await this.getState();
        const conflicts = await this.portConflicts(
            [state.settings.ports.https],
            allowProjectPorts,
        );
        this.httpsWarning = conflicts.length
            ? `${conflicts.join("; ")}. HTTPS is disabled while this port is in use. Vhostra did not modify the owner.`
            : "";
    }
    private async portConflicts(ports: number[], allowProjectPorts: boolean) {
        const conflicts: string[] = [];
        for (const port of ports) {
            const occupied = await isPortOccupied(port);
            if (!occupied) { this.appendProgress(`✓ localhost:${port} available`); continue; }
            const ownedByVhostra =
                allowProjectPorts && (await this.vhostraOwnsPort(port));
            if (!ownedByVhostra) conflicts.push(await describePort(port, resolveDockerExecutable(this.layout.root) ?? 'docker'));
            else this.appendProgress(`✓ localhost:${port} belongs to the current managed runtime`);
        }
        return conflicts;
    }
    private async vhostraOwnsPort(port: number) {
        try {
            if (await this.databaseOwnsPort(port)) return true;
            const ids = (await this.docker(["ps", "--filter", `label=${managedLabel}`,
                "--filter", `label=com.docker.compose.project=${this.scope}`, "--quiet"]))
                .trim().split(/\s+/).filter(Boolean);
            if (!ids.length) return false;
            const containers = JSON.parse(await this.docker(["inspect", ...ids]));
            return containers.some((container: { Config?: { Labels?: Record<string, string> }; NetworkSettings?: { Ports?: Record<string, Array<{ HostIp: string; HostPort: string }> | null> } }) => {
                const labels = container.Config?.Labels;
                return labels?.["com.vhostra.managed"] === "true"
                    && labels["com.docker.compose.project"] === this.scope
                    && labels["com.docker.compose.service"] === "runtime"
                    && Boolean(labels["com.docker.compose.project.working_dir"])
                    && (process.platform === "win32"
                        ? path.resolve(labels["com.docker.compose.project.working_dir"]).toLowerCase() === path.resolve(this.runtimeRoot).toLowerCase()
                        : path.resolve(labels["com.docker.compose.project.working_dir"]) === path.resolve(this.runtimeRoot))
                    && Object.values(container.NetworkSettings?.Ports ?? {}).some(bindings =>
                        bindings?.some(binding => Number(binding.HostPort) === port
                            && ["127.0.0.1", "0.0.0.0", "::", "::1", ""].includes(binding.HostIp)));
            });
        } catch { return false; }
    }
    private async healthCheck(server: WebServer, verifiedState?: AppState) {
        const state = verifiedState ?? (await this.getState());
        const ready = async (port: number, requestPath = "/") => {
            const startedAt = Date.now();
            let lastResponse = "no response";
            for (let attempt = 0; attempt < 20; attempt += 1) {
                const response = await requestLocalHttp(port, requestPath);
                if (/^HTTP\/\d(?:\.\d)? 200(?:\s|$)/.test(response)) return response;
                const status = response.match(/^HTTP\/\d(?:\.\d)?\s+\d{3}(?:\s+[^\r\n]*)?/i)?.[0];
                lastResponse = status ?? (response ? "non-HTTP response" : "connection failed");
                await wait(1_000);
            }
            this.appendProgress(`Health probe failed: server=${server}; path=${requestPath}; port=${port}; attempts=20; elapsed=${Date.now() - startedAt}ms; last=${lastResponse}`);
            return "";
        };
        const ports = state.settings.ports;
        this.appendProgress(`Checking ${server} HTTP health…`);
        if (!(await ready(ports.http)))
        {
            if (server === "apache") await this.captureApacheConfigurationCheck();
            throw new Error(
                `The ${server} runtime did not pass its localhost health check.`,
            );
        }
        this.appendProgress(`✓ ${server} HTTP healthy`);
        this.appendProgress("Checking selected PHP runtime…");
        const php = await ready(ports.http, "/vhostra-health.php");
        if (!php.includes(`${server === "openlitespeed" ? "vhostra-lsphp" : "vhostra-php-fpm"}:${state.settings.selectedPhpVersion}`))
            throw new Error(
                `The ${server} frontend did not invoke selected PHP ${state.settings.selectedPhpVersion}. Health response: ${php.slice(0, 300)}`,
            );
        if (!["stopped", "not-created"].includes(await this.databaseStatus())) await this.databaseCompose([
            "exec",
            "-T",
            "mariadb",
            "mariadb",
            "-uroot",
            "-e",
            "SELECT 1",
        ]);
        this.appendProgress("✓ Selected PHP and MariaDB healthy");
        this.appendProgress("Checking PHP extensions and optional services…");
        const extensionHealth = await ready(
            ports.http,
            "/vhostra-extensions.php",
        );
        const expectExtension = (extension: string, enabled: boolean) => {
            if (enabled && !extensionHealth.includes(`${extension}:1`))
                throw new Error(
                    `The required PHP extension “${extension}” is not enabled in the selected PHP runtime.`,
                );
        };
        expectExtension("mysqli", true);
        expectExtension("pdo_mysql", true);
        expectExtension("opcache", state.settings.php.opcacheEnabled);
        if (!state.settings.php.opcacheEnabled && extensionHealth.includes("opcache:1")) throw new Error("OPcache remains enabled despite the saved disabled preference.");
        expectExtension(
            "redis",
            state.settings.optionalServices.redis ||
                state.settings.php.extensions.includes("redis"),
        );
        expectExtension(
            "memcached",
            state.settings.optionalServices.memcached ||
                state.settings.php.extensions.includes("memcached"),
        );
        const modules = new Set(
            parseHttpJson<string[]>(
                await ready(ports.http, "/vhostra-extension-state.php"),
            )?.map(normalizeExtensionId) ?? [],
        );
        for (const extension of state.settings.php.extensions)
            if (!extensionModuleNames(extension).every(name => modules.has(normalizeExtensionId(name))))
                throw new Error(`The selected PHP extension “${extension}” is not fully enabled in the replacement web runtime.`);
        for (const extension of state.settings.php.disabledExtensions ?? [])
            if (extensionModuleNames(extension).some(name => modules.has(normalizeExtensionId(name)))) throw new Error(`The disabled PHP extension “${extension}” is still loaded in the replacement runtime.`);
        // Exercise the selected frontend's PHP extensions, not only daemon tools.
        const cacheHealth = await ready(ports.http, "/vhostra-cache-health.php");
        for (const service of ["redis", "memcached"] as const) {
            if (state.settings.optionalServices[service] && !cacheHealth.includes(`${service}:localhost:ok`) )
                throw new Error(`${service} failed its PHP localhost connectivity check.`);
            if (state.settings.optionalServices[service] && !cacheHealth.includes(`${service}:127.0.0.1:ok`))
                throw new Error(`${service} failed its PHP loopback connectivity check.`);
        }
        if (state.settings.optionalServices.redis)
            await this.compose(["exec", "-T", "runtime", "redis-cli", "-p", String(state.settings.ports.redis), "PING"]);
        if (state.settings.optionalServices.memcached)
            await this.compose([
                "exec",
                "-T",
                "runtime",
                "/bin/sh",
                "-lc",
                `printf 'version\\r\\n' | nc -w 3 127.0.0.1 ${state.settings.ports.memcached} | grep -q '^VERSION'`,
            ]);
        this.appendProgress("✓ Required extensions and optional services healthy");
        this.appendProgress("Checking phpMyAdmin HTTP health…");
        if (!["stopped", "not-created"].includes(await this.databaseStatus()) && !(await ready(ports.phpMyAdmin, "/phpmyadmin/index.php")))
            throw new Error(
                "phpMyAdmin did not pass its shared-runtime health check.",
            );
        this.appendProgress("✓ phpMyAdmin healthy");
        if (state.settings.php.cwebpEnabled) {
            const output = await this.compose([
                "exec",
                "-T",
                "runtime",
                "/bin/sh",
                "-lc",
                "command -v cwebp >/dev/null && cwebp -version",
            ]);
            if (!output.trim())
                throw new Error(
                    "The requested cwebp binary is unavailable in the Vhostra runtime.",
                );
        }
    }

    /** Capture only allow-listed state for this disposable Compose project. */
    private async captureCandidateFailureDiagnostics(server: WebServer) {
        const ids = (await this.compose(["ps", "--all", "--quiet"], true)).trim().split(/\s+/).filter(Boolean);
        if (!ids.length) {
            this.appendProgress("Candidate container status: no containers remained before cleanup.");
            return;
        }
        const rows = JSON.parse(await this.docker(["inspect", ...ids])) as Array<{
            Id?: string; Name?: string; Image?: string; Config?: { Image?: string; Labels?: Record<string, string> };
            State?: { Status?: string; ExitCode?: number; OOMKilled?: boolean; Error?: string; StartedAt?: string; FinishedAt?: string; Health?: { Status?: string; Log?: Array<{ Start?: string; End?: string; ExitCode?: number }> } };
            NetworkSettings?: { Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> };
        }>;
        for (const row of rows) {
            if (row.Config?.Labels?.["com.docker.compose.project"] !== this.scope) continue;
            const state = row.State;
            const health = state?.Health;
            const healthChecks = health?.Log?.slice(-3).map(check => ({ start: check.Start, end: check.End, exitCode: check.ExitCode }));
            const ports = Object.fromEntries(Object.entries(row.NetworkSettings?.Ports ?? {}).map(([containerPort, bindings]) => [
                containerPort,
                (bindings ?? []).map(binding => ({ hostIp: binding.HostIp, hostPort: binding.HostPort })),
            ]));
            let architecture = "unavailable";
            if (row.Image) {
                try {
                    const imageRows = JSON.parse(await this.docker(["image", "inspect", row.Image])) as Array<{ Os?: string; Architecture?: string }>;
                    architecture = `${imageRows[0]?.Os ?? "unknown"}/${imageRows[0]?.Architecture ?? "unknown"}`;
                } catch { /* Image inspection is best-effort diagnostic evidence. */ }
            }
            this.appendProgress(`Candidate container: ${JSON.stringify({
                name: row.Name?.replace(/^\//, ""), image: row.Config?.Image, architecture,
                status: state?.Status, exitCode: state?.ExitCode, oomKilled: state?.OOMKilled,
                error: state?.Error ? safeRuntimeDiagnostic(state.Error, this.secrets) : undefined,
                startedAt: state?.StartedAt, finishedAt: state?.FinishedAt,
                health: health?.Status, healthChecks, ports,
            })}`);
            if (server === "apache" && !this.apacheValidationCaptured && row.Config?.Labels?.["com.docker.compose.service"] === "runtime" && state?.Status === "running")
                await this.captureApacheConfigurationCheck();
        }
        const databaseIds = (await this.databaseCompose(["ps", "--all", "--quiet"], true)).trim().split(/\s+/).filter(Boolean);
        if (databaseIds.length) {
            const databaseRows = JSON.parse(await this.docker(["inspect", ...databaseIds])) as Array<{
                Name?: string; Config?: { Labels?: Record<string, string> }; State?: { Status?: string; ExitCode?: number; OOMKilled?: boolean; StartedAt?: string; FinishedAt?: string; Health?: { Status?: string } };
            }>;
            for (const row of databaseRows) if (row.Config?.Labels?.["com.docker.compose.project"] === `${this.scope}-database`)
                this.appendProgress(`Candidate database state: ${JSON.stringify({ name: row.Name?.replace(/^\//, ""), status: row.State?.Status, exitCode: row.State?.ExitCode, oomKilled: row.State?.OOMKilled, startedAt: row.State?.StartedAt, finishedAt: row.State?.FinishedAt, health: row.State?.Health?.Status })}`);
        }
    }

    private async captureApacheConfigurationCheck() {
        this.apacheValidationCaptured = true;
        const script = "if command -v apachectl >/dev/null 2>&1; then apachectl -t 2>&1; rc=$?; elif command -v httpd >/dev/null 2>&1; then httpd -t 2>&1; rc=$?; else echo 'Apache validation executable unavailable'; rc=127; fi; printf '\\nVHOSTRA_APACHE_VALIDATION_EXIT=%s\\n' \"$rc\"; exit 0";
        const output = await this.compose(["exec", "-T", "runtime", "/bin/sh", "-lc", script], true).catch(() => "Apache configuration validation could not run in the candidate container.");
        const safe = safeRuntimeDiagnostic(output, this.secrets).split(/\r?\n/).filter(Boolean).slice(-8).join(" | ").slice(0, 1200);
        this.appendProgress(`Apache configuration validation: ${safe || "no validation output"}`);
    }
    private async availablePhpPackages() {
        const state = await this.getState();
        // Only offer package names present for both SAPIs. A selection must
        // remain installable when the user switches among all three frontends.
        const output = await this.compose([
            "exec",
            "-T",
            "runtime",
            "/bin/sh",
            "-lc",
            "comm -12 /usr/local/share/vhostra-php-catalog /usr/local/share/vhostra-fpm-catalog",
        ]);
        return output
            .split("\n")
            .map((value) => value.trim())
            .filter((value) => /^[a-z0-9][a-z0-9-]*$/.test(value));
    }
    private async installedPhpPackages() {
        const state = await this.getState();
        const php = state.settings.selectedPhpVersion.replace(".", "");
        const prefix = state.settings.selectedWebServer === 'openlitespeed' ? `lsphp${php}` : `php${php}-php`;
        const output = await this.compose(
            [
                "exec",
                "-T",
                "runtime",
                "/bin/sh",
                "-lc",
                `rpm -qa --qf '%{NAME}\\n' | sed -n 's/^${prefix}-//p' | sed 's/^pecl-//;s/^redis6$/redis/' | sort -u`,
            ],
            true,
        );
        return output
            .split("\n")
            .map((value) => value.trim())
            .filter((value) => /^[a-z0-9][a-z0-9-]*$/.test(value));
    }
    private async configureRuntimePhpExtension(
        php: string,
        extension: string,
        enabled: boolean,
    ) {
        const state = await this.getState();
        if (state.settings.selectedWebServer !== 'openlitespeed') {
            const dir = `/etc/opt/remi/php${php}/php.d`;
            await this.compose(['exec', '-T', 'runtime', '/bin/sh', '-lc', `dir=${dir}; source=$(find "$dir" -maxdepth 1 -type f -name '*${extension}*.ini' -print -quit); disabled=$(find "$dir" -maxdepth 1 -type f -name '*${extension}*.ini.disabled' -print -quit); if [ ${enabled ? "true" : "false"} = true ]; then if [ -n "$disabled" ]; then mv "$disabled" "${"${disabled%.disabled}"}"; elif [ -z "$source" ]; then exit 65; fi; else if [ -n "$source" ]; then mv "$source" "$source.disabled"; elif [ -z "$disabled" ]; then exit 65; fi; fi`]);
            return;
        }
        // LiteSpeed scans mods-available directly. Toggle the exact package INI
        // atomically so a disabled extension cannot stay loaded through that scan.
        const command = `ini=/usr/local/lsws/lsphp${php}/etc/php.ini; sed -i '/; Vhostra extension ${extension}$/d' "$ini"; dir=/usr/local/lsws/lsphp${php}/etc/php.d; source=$(find "$dir" -maxdepth 1 -type f -name '*${extension}*.ini' -print -quit); disabled=$(find "$dir" -maxdepth 1 -type f -name '*${extension}*.ini.disabled' -print -quit); if [ ${enabled ? "true" : "false"} = true ]; then if [ -n "$disabled" ]; then mv "$disabled" "${"${disabled%.disabled}"}"; elif [ -z "$source" ]; then exit 65; fi; else if [ -n "$source" ]; then mv "$source" "$source.disabled"; elif [ -z "$disabled" ]; then exit 65; fi; fi`;
        await this.compose([
            "exec",
            "-T",
            "runtime",
            "/bin/sh",
            "-lc",
            command,
        ]);
    }
    private async reconcileHtaccessWatchers(running: boolean) {
        const state = await this.getState();
        if (this.disposed) return;
        if (!running || state.settings.selectedWebServer !== "openlitespeed") {
            this.clearHtaccessWatchers();
            return;
        }
        const desired = new Map(
            state.virtualHosts
                .filter((host) => host.rewriteEnabled !== false)
                .map((host) => [host.id, host.documentRoot]),
        );
        for (const [id, watcher] of this.htaccessWatchers)
            if (!desired.has(id) || desired.get(id) !== this.htaccessRoots.get(id)) {
                watcher.close();
                this.htaccessWatchers.delete(id);
                this.htaccessRoots.delete(id);
            }
        for (const [id, root] of desired) {
            if (this.htaccessWatchers.has(id)) continue;
            try {
                const watcher = watch(
                    root,
                    { persistent: false },
                    (_event, filename) => {
                        if (String(filename) !== ".htaccess" || this.disposed) return;
                        const generation = ++this.htaccessGeneration;
                        if (this.htaccessDebounce)
                            clearTimeout(this.htaccessDebounce);
                        this.htaccessDebounce = setTimeout(() => {
                            this.htaccessDebounce = null;
                            void (async () => {
                                await this.operation;
                                if (this.disposed || generation !== this.htaccessGeneration || !this.htaccessWatchers.size) return;
                                await this.reloadWebServer();
                            })().catch((error) =>
                                this.set({
                                    state: "error",
                                    message: `OpenLiteSpeed could not reload after a .htaccess change: ${error instanceof Error ? error.message : String(error)}`,
                                    services: ["runtime"],
                                }),
                            );
                        }, 600);
                    },
                );
                watcher.on("error", (error) =>
                    this.set({
                        state: "error",
                        message: `Vhostra could not watch ${root}/.htaccess: ${error.message}`,
                        services: ["runtime"],
                    }),
                );
                this.htaccessWatchers.set(id, watcher);
                this.htaccessRoots.set(id, root);
            } catch (error) {
                this.set({
                    state: "error",
                    message: `Vhostra could not watch ${root}/.htaccess: ${error instanceof Error ? error.message : String(error)}`,
                    services: ["runtime"],
                });
            }
        }
    }
    private clearHtaccessWatchers() {
        for (const watcher of this.htaccessWatchers.values()) watcher.close();
        this.htaccessWatchers.clear();
        this.htaccessRoots.clear();
        this.htaccessGeneration++;
        if (this.htaccessDebounce) clearTimeout(this.htaccessDebounce);
        this.htaccessDebounce = null;
    }
    private get databaseLayout(): StoreLayout { return this.databaseOwner?.databaseLayout ?? this.layout; }
    private get databaseScope(): string { return this.databaseOwner?.databaseScope ?? `${this.scope}-database`; }
    private get databaseNetwork(): string { return `${this.databaseScope}-network`; }
    private get databaseRoot(): string { return this.databaseLayout.runtime.mariaDb; }
    private get databaseDataPath(): string {
        const marker = path.join(this.databaseRoot, "active-data.json");
        if (!existsSync(marker)) return this.databaseLayout.persistentData.mariaDb;
        try {
            const record = JSON.parse(readFileSync(marker, "utf8")) as { relativePath?: unknown };
            if (typeof record.relativePath !== "string" || path.isAbsolute(record.relativePath)) throw new Error();
            const resolved = path.resolve(this.databaseLayout.root, record.relativePath);
            if (!resolved.startsWith(path.resolve(path.dirname(this.databaseLayout.persistentData.mariaDb)) + path.sep)) throw new Error();
            return resolved;
        } catch { throw new Error("Vhostra's active MariaDB data path record is invalid. Database startup was stopped to protect existing data."); }
    }
    private async setDatabaseDataPath(target: string) {
        const root = path.resolve(this.databaseLayout.root);
        const resolved = path.resolve(target);
        const dataRoot = path.resolve(path.dirname(this.databaseLayout.persistentData.mariaDb));
        if (!resolved.startsWith(dataRoot + path.sep)) throw new Error("MariaDB data directories must remain inside Vhostra managed storage.");
        const relativePath = path.relative(root, resolved);
        const marker = path.join(this.databaseRoot, "active-data.json");
        const temporary = `${marker}.${randomBytes(6).toString("hex")}.tmp`;
        await fs.mkdir(path.dirname(marker), { recursive: true, mode: 0o700 });
        try { await fs.writeFile(temporary, JSON.stringify({ relativePath, updatedAt: new Date().toISOString() }), { mode: 0o600 }); await fs.rename(temporary, marker); }
        finally { await fs.rm(temporary, { force: true }); }
    }
    private databaseComposeArguments(args: string[]): string[] {
        return ["compose", "--project-name", this.databaseScope, "--project-directory", this.databaseRoot,
            "--env-file", path.join(this.databaseRoot, "secrets.env"), "--file", path.join(this.databaseRoot, "compose.yml"), ...args];
    }
    private async databaseCompose(args: string[], allowFailure = false): Promise<string> {
        if (!existsSync(path.join(this.databaseRoot, "compose.yml"))) {
            if (args[0] === "stop") return "";
            throw new Error("MariaDB has not been prepared. Start Services first.");
        }
        // SQL containing account passwords never appears in process arguments,
        // Docker exec metadata, renderer progress, or errors containing commands.
        const sqlIndex = args.indexOf("-e");
        if (sqlIndex !== -1) {
            const statement = args[sqlIndex + 1];
            return executeSql(this.dockerCommand(), this.databaseComposeArguments(args.slice(0, sqlIndex)), statement);
        }
        return execute(this.dockerCommand(), this.databaseComposeArguments(args), allowFailure, undefined, ["up", "build"].includes(args[0]) ? 900000 : 120000);
    }
    private async databaseContainerIds(all = false): Promise<string[]> {
        if (!this.databaseLayout.runtime.mariaDb || !existsSync(path.join(this.databaseRoot, "compose.yml"))) return [];
        const ids = (await this.docker(["ps", ...(all ? ["--all"] : []), "--filter", `label=${managedLabel}`,
            "--filter", `label=com.docker.compose.project=${this.databaseScope}`, "--filter", "label=com.docker.compose.service=mariadb", "--quiet"])).trim().split(/\s+/).filter(Boolean);
        const activeIds: string[] = [];
        if (ids.length) for (const row of JSON.parse(await this.docker(["inspect", ...ids]))) {
            const labels = row.Config?.Labels ?? {};
            const dataMount = row.Mounts?.find((mount: { Source: string; Destination: string; Type: string }) => mount.Type === "bind" && mount.Destination === "/var/lib/mysql");
            if (dataMount && path.resolve(dataMount.Source) !== path.resolve(this.databaseDataPath)
                && String(row.Name ?? "").includes("-legacy-") && !row.State?.Running) continue;
            if (path.resolve(labels["com.docker.compose.project.working_dir"] ?? "/") !== path.resolve(this.databaseRoot)
                || !dataMount || path.resolve(dataMount.Source) !== path.resolve(this.databaseDataPath))
                throw new Error("MariaDB ownership or persistent mount does not match this Vhostra profile.");
            activeIds.push(row.Id);
        }
        return activeIds;
    }
    private async databaseStatus(): Promise<ManagedServiceStatus["state"]> {
        try {
            const ids = await this.databaseContainerIds(true);
            if (!ids.length) { this.databaseReadyStartedAt = undefined; return "not-created"; }
            const [row] = JSON.parse(await this.docker(["inspect", ...ids]));
            const status = classifyMariaDbContainer(row.State, this.databaseReadyStartedAt);
            if (!row.State.Running) this.databaseReadyStartedAt = undefined;
            return status;
        } catch { return "unavailable"; }
    }
    async allServicesStopped() {
        const primary = await this.refresh();
        const ids = await this.databaseContainerIds(true);
        const databaseStopped = !ids.length || JSON.parse(await this.docker(["inspect", ...ids])).every((row: { State: { Running: boolean; Restarting?: boolean } }) => !row.State.Running && !row.State.Restarting);
        return ["stopped", "not-created"].includes(primary.state) && databaseStopped;
    }
    private async databaseOwnsPort(port: number) {
        const ids = await this.databaseContainerIds();
        if (!ids.length) return false;
        return JSON.parse(await this.docker(["inspect", ...ids])).some((row: { NetworkSettings?: { Ports?: Record<string, Array<{ HostIp: string; HostPort: string }> | null> } }) =>
            Object.values(row.NetworkSettings?.Ports ?? {}).some(bindings => bindings?.some(binding => binding.HostIp === "127.0.0.1" && Number(binding.HostPort) === port)));
    }
    private async prepareDatabase(state: AppState, exposePort = true, recoverMigrationState = true) {
        if (this.databaseOwner) return;
        // Promotion has already journaled its own switching phase. Do not
        // mistake that in-flight transaction for a crash on this same call.
        if (recoverMigrationState) {
            await this.recoverIncompleteDatabaseCutover();
            await this.restoreDatabaseMigrationFreeze();
        }
        await fs.mkdir(this.databaseRoot, { recursive: true });
        await this.preserveLegacyDatabaseCompose();
        await fs.mkdir(this.databaseDataPath, { recursive: true });
        const managedRoot = await fs.realpath(this.layout.root);
        const realData = await fs.realpath(this.databaseDataPath);
        const realDataRoot = await fs.realpath(path.dirname(this.databaseLayout.persistentData.mariaDb));
        if (!realData.startsWith(managedRoot + path.sep) || !realData.startsWith(realDataRoot + path.sep))
            throw new Error("MariaDB data links must stay inside Vhostra managed storage.");
        await fs.mkdir(path.join(this.layout.logs, "mariadb"), { recursive: true });
        await this.ensureEnvironment();
        const version = await fs.readFile(path.join(this.databaseDataPath, "mariadb_upgrade_info"), "utf8").catch(() =>
            fs.readFile(path.join(this.databaseDataPath, "mysql_upgrade_info"), "utf8").catch(() => ""));
        const hasData = existsSync(path.join(this.databaseDataPath, "mysql"));
        const series = this.databaseSeries ?? (hasData ? version.trim().match(/^(\d+\.\d+)\./)?.[1] : "11.8");
        if (!series || !["10.6", "10.11", "11.4", "11.8"].includes(series)) throw new Error("This MariaDB datadir requires its original server series. Export a logical backup with that server before a supported migration; Vhostra will not implicitly upgrade or reset it.");
        const packageVersion: Record<string, string> = { "10.6": "10.6.28-1.el10", "10.11": "10.11.20-1.el10", "11.4": "11.4.14-1.el10", "11.8": "11.8.10-1.el10" };
        if (!packageVersion[series]) throw new Error("This MariaDB release series has no pinned AlmaLinux package mapping.");
        await writeIfMissing(path.join(this.databaseRoot, "vhostra.cnf"), "[client]\nsocket=/run/mysqld/mysqld.sock\n\n[mariadb]\nsocket=/run/mysqld/mysqld.sock\nskip-name-resolve\ninnodb_buffer_pool_size=64M\nmax_connections=50\nthread_cache_size=4\ntable_open_cache=400\ntmp_table_size=16M\nmax_heap_table_size=16M\nmax_allowed_packet=64M\nperformance_schema=OFF\nlog_error=/var/log/vhostra/mariadb.log\n", { mode: 0o600 });
        const source = existsSync(fileURLToPath(new URL("../runtime-image/mariadb/", import.meta.url))) ? fileURLToPath(new URL("../runtime-image/mariadb/", import.meta.url)) : path.join(process.resourcesPath, "runtime-image/mariadb");
        await fs.cp(source, path.join(this.databaseRoot, "image"), { recursive: true });
        const secret = (await fs.readFile(path.join(this.databaseRoot, "secrets.env"), "utf8")).match(/^MARIADB_ROOT_PASSWORD=(.+)$/m)?.[1];
        if (!secret) throw new Error("Missing local MariaDB initialization secret.");
        await writeIfMissing(path.join(this.databaseRoot, "root-password"), secret, { mode: 0o600 });
        const identity = createHash("sha256").update(series);
        for (const name of ["Dockerfile", "dnf.conf", "entrypoint.sh", "logrotate.conf", "zz-vhostra-client.cnf"]) identity.update(await fs.readFile(path.join(this.databaseRoot, "image", name)));
        const imageName = `vhostra-mariadb:build-${identity.digest("hex").slice(0, 24)}`;
        const name = this.scope === projectName ? "vhostra-mariadb" : `${this.scope}-mariadb`;
        const databasePorts = exposePort ? `\n      - ${q(`127.0.0.1:${state.settings.ports.mariadb}:3306`)}` : " []";
        const file = `name: ${this.databaseScope}
services:
  mariadb:
    image: ${imageName}
    build:
      context: ./image
      args: { MARIADB_SERIES: ${q(series)}, MARIADB_PACKAGE_VERSION: ${q(packageVersion[series])} }
      labels: { com.vhostra.managed: "true", com.vhostra.purpose: "mariadb-image", com.vhostra.database-os: "almalinux10" }
    container_name: ${name}
    labels: { com.vhostra.managed: "true", com.vhostra.purpose: "mariadb" }
    stop_grace_period: 60s
    ports:${databasePorts}
    volumes:
      - ${q(`${this.databaseDataPath}:/var/lib/mysql`)}
      - ${q(`${this.databaseRoot}/vhostra.cnf:/etc/my.cnf.d/99-vhostra.cnf:ro`)}
      - ${q(`${this.databaseRoot}/root-password:/run/secrets/root-password:ro`)}
      - ${q(`${this.layout.logs}/mariadb:/var/log/vhostra`)}
    healthcheck:
      test: [CMD-SHELL, "mariadb --protocol=socket -uroot -N -e 'SELECT 1' >/dev/null && pgrep -x socat >/dev/null"]
      interval: 10s
      timeout: 5s
      start_period: 20s
      retries: 6
    logging:
      driver: json-file
      options: { max-size: "5m", max-file: "3" }
    networks:
      database:
        aliases: [vhostra-mariadb]
networks:
  database:
    name: ${this.databaseNetwork}
    internal: true
    labels: { com.vhostra.managed: "true", com.vhostra.purpose: "database-network" }
`;
        const target = path.join(this.databaseRoot, "compose.yml");
        // Byte-identical configuration does not touch the independently running DB.
        if (await fs.readFile(target, "utf8").catch(() => "") !== file) await fs.writeFile(target, file, { mode: 0o600 });
    }
    private async preserveLegacyDatabaseCompose() {
        const composeFile = path.join(this.databaseRoot, "compose.yml");
        const legacyCompose = path.join(this.databaseRoot, "legacy-compose.yml");
        if (existsSync(legacyCompose) || !existsSync(composeFile)) return;
        const prior = await fs.readFile(composeFile, "utf8");
        const image = prior.match(/^\s*image:\s*(vhostra-mariadb:build-[a-f0-9]{24})\s*$/m)?.[1];
        if (!image) return;
        try {
            const details = JSON.parse(await this.docker(["image", "inspect", image]))[0];
            if (details.Config?.Labels?.["com.vhostra.database-os"] === "almalinux10") return;
            await fs.writeFile(legacyCompose, prior, { mode: 0o600, flag: "wx" });
            await fs.writeFile(path.join(this.databaseRoot, "legacy-image.json"), JSON.stringify({ image, id: details.Id }), { mode: 0o600, flag: "wx" });
        } catch { /* If the old image was removed, migration will fail closed. */ }
    }
    private async databaseNeedsAlmaMigration(): Promise<boolean> {
        const ids = await this.databaseContainerIds(true);
        if (ids.length) {
            const images = JSON.parse(await this.docker(["inspect", ...ids])).map((row: { Image: string }) => row.Image);
            for (const image of images) {
                const [details] = JSON.parse(await this.docker(["image", "inspect", image]));
                if (details.Config?.Labels?.["com.vhostra.database-os"] !== "almalinux10") return true;
            }
            return false;
        }
        return existsSync(path.join(this.databaseDataPath, "mysql"))
            && !existsSync(path.join(this.databaseDataPath, ".vhostra-almalinux10"));
    }
    private async recoverIncompleteDatabaseCutover() {
        if (this.databaseOwner) return;
        const file = path.join(this.databaseRoot, "migration-state.json");
        let journal: { phase?: string; oldDataPath?: string; oldCompose?: string; oldRunning?: boolean };
        try { journal = JSON.parse(await fs.readFile(file, "utf8")); } catch { return; }
        if (journal.phase !== "switching") return;
        if (!journal.oldDataPath || !journal.oldCompose || !path.resolve(journal.oldDataPath).startsWith(path.resolve(this.databaseLayout.root) + path.sep))
            throw new Error("An interrupted MariaDB migration has an invalid recovery journal. Vhostra retained all files and stopped startup for manual recovery.");
        await this.databaseCompose(["stop", "mariadb"], true).catch(() => undefined);
        const ids = (await this.docker(["ps", "--all", "--quiet", "--filter", `label=${managedLabel}`, "--filter", `label=com.docker.compose.project=${this.databaseScope}`, "--filter", "label=com.docker.compose.service=mariadb"])).trim().split(/\s+/).filter(Boolean);
        for (const id of ids) await this.docker(["rm", "--force", id]).catch(() => undefined);
        await this.setDatabaseDataPath(journal.oldDataPath);
        await fs.copyFile(journal.oldCompose, path.join(this.databaseRoot, "compose.yml"));
        if (journal.oldRunning) {
            await this.databaseCompose(["up", "--detach", "--no-build", "--pull", "never", "mariadb"]);
            await this.waitForDatabase();
        }
        await fs.writeFile(file, JSON.stringify({ ...journal, phase: "rolled-back-after-interruption", completedAt: new Date().toISOString() }), { mode: 0o600 });
    }
    private async freezeDatabaseForMigration(wasRunning: boolean) {
        const values = (await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-N", "-e", "SELECT @@GLOBAL.read_only, @@GLOBAL.event_scheduler"])).trim().split(/\s+/);
        if (values.length !== 2 || !["0", "1"].includes(values[0]) || !["ON", "OFF", "DISABLED"].includes(values[1].toUpperCase()))
            throw new Error("Vhostra could not safely inspect MariaDB write and event settings before migration.");
        const record = { owner: "vhostra", phase: "freezing", dataPath: this.databaseDataPath,
            wasRunning, readOnly: values[0] === "1", eventScheduler: values[1].toUpperCase(),
            startedAt: new Date().toISOString() };
        const file = path.join(this.databaseRoot, "migration-freeze.json");
        const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
        await fs.mkdir(this.databaseRoot, { recursive: true, mode: 0o700 });
        await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
        await fs.rename(temporary, file);
        const sql = [record.eventScheduler === "ON" ? "SET GLOBAL event_scheduler=OFF" : "", "SET GLOBAL read_only=ON"].filter(Boolean).join("; ");
        await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-e", sql]);
    }
    private async restoreDatabaseMigrationFreeze() {
        const file = path.join(this.databaseRoot, "migration-freeze.json");
        let record: { owner?: string; dataPath?: string; wasRunning?: boolean; readOnly?: boolean; eventScheduler?: string };
        try { record = JSON.parse(await fs.readFile(file, "utf8")); } catch { return; }
        if (record.owner !== "vhostra" || typeof record.dataPath !== "string" || typeof record.wasRunning !== "boolean"
            || typeof record.readOnly !== "boolean" || !["ON", "OFF", "DISABLED"].includes(record.eventScheduler ?? ""))
            throw new Error("MariaDB's interrupted migration freeze record is invalid; Vhostra retained all data and stopped startup for safe recovery.");
        const journalPath = path.join(this.databaseRoot, "migration-state.json");
        let journal: { phase?: string } = {};
        try { journal = JSON.parse(await fs.readFile(journalPath, "utf8")); } catch { /* no cutover journal */ }
        if (journal.phase === "committed") { await fs.rm(file, { force: true }); return; }
        const oldData = path.resolve(record.dataPath);
        const managedDataRoot = path.resolve(path.dirname(this.databaseLayout.persistentData.mariaDb));
        if (!oldData.startsWith(managedDataRoot + path.sep)) throw new Error("MariaDB's interrupted migration freeze points outside managed storage.");
        const saved = JSON.parse(await fs.readFile(path.join(this.databaseRoot, "legacy-image.json"), "utf8").catch(() => "{}")) as { image?: string; id?: string };
        const legacyCompose = path.join(this.databaseRoot, "legacy-compose.yml");
        if (!saved.image || !/^vhostra-mariadb:build-[a-f0-9]{24}$/.test(saved.image)
            || !saved.id || !/^sha256:[a-f0-9]{64}$/.test(saved.id) || !existsSync(legacyCompose))
            throw new Error("Vhostra cannot verify the retained source MariaDB image and Compose file to recover the interrupted migration.");
        await this.docker(["tag", saved.id, saved.image]);
        let ids = (await this.docker(["ps", "--all", "--quiet", "--filter", `label=${managedLabel}`, "--filter", `label=com.docker.compose.project=${this.databaseScope}`, "--filter", "label=com.docker.compose.service=mariadb"])).trim().split(/\s+/).filter(Boolean);
        const valid = async () => {
            if (!ids.length) return false;
            const rows = JSON.parse(await this.docker(["inspect", ...ids]));
            return rows.some((row: { Image: string; Mounts?: Array<{ Source: string; Destination: string; Type: string }> }) => row.Image === saved.id
                && row.Mounts?.some(mount => mount.Type === "bind" && mount.Destination === "/var/lib/mysql" && path.resolve(mount.Source) === oldData));
        };
        if (!(await valid())) {
            await this.docker(["compose", "--project-name", this.databaseScope, "--project-directory", this.databaseRoot,
                "--env-file", path.join(this.databaseRoot, "secrets.env"), "--file", legacyCompose,
                "up", "--detach", "--no-build", "--pull", "never", "mariadb"]);
            ids = (await this.docker(["ps", "--all", "--quiet", "--filter", `label=${managedLabel}`, "--filter", `label=com.docker.compose.project=${this.databaseScope}`, "--filter", "label=com.docker.compose.service=mariadb"])).trim().split(/\s+/).filter(Boolean);
        }
        if (!(await valid())) throw new Error("Vhostra could not verify the original MariaDB image and data mount during interrupted-freeze recovery.");
        const rows = JSON.parse(await this.docker(["inspect", ...ids]));
        const row = rows.find((item: { Image: string; Mounts?: Array<{ Source: string; Destination: string; Type: string }> }) => item.Image === saved.id
            && item.Mounts?.some(mount => mount.Type === "bind" && mount.Destination === "/var/lib/mysql" && path.resolve(mount.Source) === oldData));
        if (!row) throw new Error("The retained MariaDB container disappeared during interrupted-freeze recovery.");
        if (!row.State?.Running) await this.docker(["start", row.Id]);
        let ready = false;
        for (let attempt = 0; attempt < 60; attempt++) {
            try { await this.docker(["exec", row.Id, "mariadb", "--protocol=socket", "-uroot", "-N", "-e", "SELECT 1"]); ready = true; break; }
            catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
        }
        if (!ready) throw new Error("The original MariaDB server did not become ready during interrupted-freeze recovery.");
        const restoreSql = [`SET GLOBAL read_only=${record.readOnly ? "ON" : "OFF"}`,
            record.eventScheduler === "DISABLED" ? "" : `SET GLOBAL event_scheduler=${record.eventScheduler}`].filter(Boolean).join("; ");
        await this.docker(["exec", row.Id, "mariadb", "--protocol=socket", "-uroot", "-e", restoreSql]);
        if (!record.wasRunning) await this.docker(["stop", "--time", "60", row.Id]);
        await fs.rm(file, { force: true });
    }
    private async promoteAlmaDatabase(state: AppState, newDataPath: string, backup: string, oldRunning: boolean) {
        const composePath = path.join(this.databaseRoot, "compose.yml");
        const savedCompose = path.join(this.databaseRoot, "legacy-compose.yml");
        const savedImagePath = path.join(this.databaseRoot, "legacy-image.json");
        if (!existsSync(savedCompose) || !existsSync(savedImagePath))
            throw new Error("The original MariaDB image and Compose configuration were not retained. The database cutover was refused.");
        const savedImage = JSON.parse(await fs.readFile(savedImagePath, "utf8")) as { image?: string; id?: string };
        if (!savedImage.image || !/^vhostra-mariadb:build-[a-f0-9]{24}$/.test(savedImage.image) || !savedImage.id)
            throw new Error("The retained MariaDB image record is invalid. The database cutover was refused.");
        const oldDataPath = this.databaseDataPath;
        const ids = await this.databaseContainerIds(true);
        if (ids.length !== 1) throw new Error("Vhostra expected exactly one source MariaDB container for cutover.");
        const [row] = JSON.parse(await this.docker(["inspect", ids[0]]));
        const recoveryImage = "vhostra-mariadb:recovery-" + randomBytes(8).toString("hex");
        await this.docker(["tag", row.Image, recoveryImage]);
        const legacyComposeText = (await fs.readFile(savedCompose, "utf8")).replace(
            /^\s*image:\s*vhostra-mariadb:build-[a-f0-9]{24}\s*$/m,
            "    image: " + recoveryImage,
        );
        const recoveryCompose = path.join(this.databaseRoot, "recovery-compose.yml");
        await fs.writeFile(recoveryCompose, legacyComposeText, { mode: 0o600 });
        const journalFile = path.join(this.databaseRoot, "migration-state.json");
        const journal = { owner: "vhostra", phase: "switching", oldDataPath, newDataPath, oldCompose: recoveryCompose,
            oldImage: recoveryImage, oldContainerImageId: row.Image, oldContainerName: row.Name, oldRunning, backup,
            startedAt: new Date().toISOString() };
        await fs.writeFile(journalFile, JSON.stringify(journal), { mode: 0o600 });
        try {
            if (row.State?.Running) await this.docker(["stop", "--time", "60", ids[0]]);
            await this.docker(["rm", ids[0]]);
            await this.setDatabaseDataPath(newDataPath);
            await this.prepareDatabase(state, false, false);
            await this.startDatabase();
            await this.databaseCompose(["exec", "-T", "mariadb", "mariadb-check", "--check", "--all-databases"]);
            await this.backupDatabaseMetadata();
            await fs.writeFile(journalFile, JSON.stringify({ ...journal, phase: "committed", committedAt: new Date().toISOString() }), { mode: 0o600 });
            await fs.rm(path.join(this.databaseRoot, "migration-freeze.json"), { force: true });
        } catch (error) {
            try {
                const currentIds = await this.databaseContainerIds(true).catch(() => []);
                if (currentIds.length) {
                    await this.databaseCompose(["stop", "mariadb"], true).catch(() => undefined);
                    await this.docker(["rm", "--force", ...currentIds]).catch(() => undefined);
                }
                await this.setDatabaseDataPath(oldDataPath);
                await fs.copyFile(recoveryCompose, composePath);
                if (oldRunning) {
                    await this.databaseCompose(["up", "--detach", "--no-build", "--pull", "never", "mariadb"]);
                    await this.waitForDatabase();
                }
                await fs.writeFile(journalFile, JSON.stringify({ ...journal, phase: "rolled-back", completedAt: new Date().toISOString() }), { mode: 0o600 });
            } catch (rollbackError) {
                throw new Error("MariaDB cutover failed and automatic pre-traffic recovery could not restart the prior database. Original data and the verified backup remain at " + backup + ". " + (rollbackError instanceof Error ? rollbackError.message : String(rollbackError)));
            }
            throw new Error("MariaDB cutover failed before website traffic resumed. The original database was restored automatically. " + (error instanceof Error ? error.message : String(error)));
        }
    }
    private async databaseNamesForRecovery() {
        const output = await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-N", "--raw", "-e", "SELECT HEX(SCHEMA_NAME) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN ('mysql','sys','information_schema','performance_schema') ORDER BY SCHEMA_NAME"]);
        return output.trim().split(/\r?\n/).filter(Boolean).sort();
    }
    private async databaseTablesForRecovery() {
        const output = await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-N", "--raw", "-e", "SELECT HEX(TABLE_SCHEMA), HEX(TABLE_NAME), TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA NOT IN ('mysql','sys','information_schema','performance_schema') ORDER BY TABLE_SCHEMA, TABLE_NAME"]);
        return output.trim().split(/\r?\n/).filter(Boolean).sort();
    }
    private async createConsistentDatabaseDump(destination: string) {
        const temporary = `${destination}.${randomBytes(6).toString("hex")}.tmp`;
        try {
            await executeWithOutput(
                this.dockerCommand(),
                this.databaseComposeArguments([
                    "exec", "-T", "mariadb", "mariadb-dump", "-uroot",
                    "--all-databases", "--ignore-database=mysql", "--ignore-database=sys", "--lock-all-tables", "--routines", "--events",
                    "--triggers", "--hex-blob", "--skip-comments", "--skip-dump-date",
                ]),
                temporary,
            );
            const stat = await fs.stat(temporary);
            if (!stat.size) throw new Error("The local MariaDB recovery dump is empty.");
            const sha256 = createHash("sha256");
            for await (const chunk of createReadStream(temporary)) sha256.update(chunk);
            await fs.chmod(temporary, 0o600);
            await fs.rename(temporary, destination);
            return { bytes: stat.size, sha256: sha256.digest("hex") };
        } catch (error) {
            await fs.rm(temporary, { force: true });
            throw error;
        }
    }
    private async checkMigrationDiskSpace(state: AppState) {
        await fs.mkdir(this.layout.backups, { recursive: true, mode: 0o700 });
        let siteBytes = 0;
        const measure = async (value: string, seen = new Set<string>()): Promise<number> => {
            const real = await fs.realpath(value);
            if (seen.has(real)) return 0;
            seen.add(real);
            const info = await fs.stat(real);
            if (!info.isDirectory()) return info.size;
            let total = 0;
            for (const entry of await fs.readdir(real)) total += await measure(path.join(real, entry));
            return total;
        };
        for (const site of state.sites) siteBytes += await measure(site.documentRoot);
        const databaseSize = Number((await this.databaseCompose(["exec", "-T", "mariadb", "mariadb", "-uroot", "-N", "-e", "SELECT COALESCE(SUM(DATA_LENGTH+INDEX_LENGTH),0) FROM information_schema.TABLES"])).trim());
        if (!Number.isFinite(databaseSize) || databaseSize < 0) throw new Error("Vhostra could not estimate MariaDB size for migration preflight.");
        const runtimeIds = (await this.compose(["ps", "--all", "--quiet", "runtime"], true)).trim().split(/\s+/).filter(Boolean);
        let runtimeWritableBytes = 0;
        if (runtimeIds.length > 1) throw new Error("Vhostra found multiple runtime containers and cannot estimate migration storage safely.");
        if (runtimeIds.length) {
            const [container] = JSON.parse(await this.docker(["inspect", "--size", runtimeIds[0]]));
            const labels = container.Config?.Labels ?? {};
            if (labels["com.vhostra.managed"] !== "true" || labels["com.docker.compose.service"] !== "runtime"
                || labels["com.docker.compose.project"] !== this.scope
                || path.resolve(labels["com.docker.compose.project.working_dir"] ?? "/") !== path.resolve(this.runtimeRoot))
                throw new Error("Vhostra could not confirm ownership of the runtime container for migration storage estimation.");
            runtimeWritableBytes = Number(container.SizeRw);
            if (!Number.isFinite(runtimeWritableBytes) || runtimeWritableBytes < 0)
                throw new Error("Vhostra could not estimate runtime writable-layer size for migration preflight.");
        }
        const available = await fs.statfs(this.layout.backups);
        const freeBytes = available.bavail * available.bsize;
        const requiredBytes = Math.ceil(siteBytes * 1.25 + databaseSize * 3.5 + runtimeWritableBytes * 2.25 + 512 * 1024 * 1024);
        if (freeBytes < requiredBytes)
            throw new Error(`AlmaLinux migration needs approximately ${formatBytes(requiredBytes)} of free space for site copies, runtime/Redis recovery data, and the verified database recovery copy; ${formatBytes(freeBytes)} is available. No runtime replacement was attempted.`);
    }
    private async startDatabase() {
        if (this.databaseOwner) { if (["stopped", "not-created"].includes(await this.databaseStatus())) return; await this.waitForDatabase(); return; }
        // One-time handover: never allow two servers to open the same datadir.
        const all = (await this.docker(["ps", "--all", "--quiet"])).trim().split(/\s+/).filter(Boolean);
        if (all.length) for (const row of JSON.parse(await this.docker(["inspect", ...all]))) {
            if (!row.Mounts?.some((mount: { Source: string; Destination: string }) => mount.Destination === "/var/lib/mysql" && path.resolve(mount.Source) === path.resolve(this.databaseDataPath))) continue;
            if (row.Config?.Labels?.["com.docker.compose.project"] === this.databaseScope) continue;
            const labels = row.Config?.Labels ?? {};
            if (labels["com.vhostra.managed"] !== "true" || labels["com.docker.compose.project"] !== this.scope || labels["com.docker.compose.service"] !== "runtime"
                || path.resolve(labels["com.docker.compose.project.working_dir"] ?? "/") !== path.resolve(this.runtimeRoot)) throw new Error("Another container owns this MariaDB datadir. Refusing concurrent access.");
            if (row.State.Running) await this.docker(["stop", "--time", "60", row.Id]);
        }
        // A healthy database is already ready. Avoid a redundant Compose up,
        // which can replace it if unrelated generated configuration changed.
        if (await this.databaseStatus() === 'running') { this.clearStarting('mariadb'); return; }
        if (await this.databaseNeedsAlmaMigration())
            throw new Error("This MariaDB datadir is still owned by the original database image. Use Vhostra's confirmed Restart migration to create and validate an isolated AlmaLinux database before cutover.");
        const tag = (await fs.readFile(path.join(this.databaseRoot, "compose.yml"), "utf8")).match(/image: (vhostra-mariadb:build-[a-f0-9]{24})/)?.[1];
        if (!tag) throw new Error("Invalid MariaDB image identity.");
        const image = (await this.docker(["image", "ls", "--quiet", "--filter", `reference=${tag}`])).trim();
        if (image) {
            const [row] = JSON.parse(await this.docker(["image", "inspect", image]));
            if (row.Config?.Labels?.["com.vhostra.managed"] !== "true" || row.Config?.Labels?.["com.vhostra.purpose"] !== "mariadb-image") throw new Error("MariaDB image tag is not Vhostra owned.");
        } else await this.databaseCompose(["build", "mariadb"]);
        // No force-recreate and no automatic rebuild on PHP/server changes.
        await this.databaseContainerIds(true);
        if (await this.databaseStatus() !== 'running') this.markStarting('mariadb');
        await this.databaseCompose(["up", "--detach", "--no-build", "--pull", "never", "mariadb"]);
        await this.waitForDatabase();
        this.clearStarting('mariadb');
    }
    private async waitForDatabase() {
        const ids = await this.databaseContainerIds(true);
        if (!ids.length) throw new Error('MariaDB container was not created. Persistent data was retained.');
        const deadline = Date.now() + 90000;
        for (let attempt = 0; attempt < 90 && Date.now() < deadline; attempt++) {
            const [row] = JSON.parse(await this.docker(['inspect', ids[0]]));
            if (row.State.Health?.Status === 'healthy') { this.databaseReadyStartedAt = row.State.StartedAt; return; }
            if (!row.State.Running && row.State.Status !== 'created' && row.State.Status !== 'restarting')
                throw await this.databaseStartupError(`MariaDB exited with code ${row.State.ExitCode ?? 'unknown'}${row.State.Error ? `: ${row.State.Error}` : ''}.`);
            if (row.State.Running) {
                try {
                    this.counters.dockerCalls++;
                    await execute(this.dockerCommand(), ['exec', ids[0], '/bin/sh', '-lc', "mariadb --protocol=socket -uroot -N -e 'SELECT 1' >/dev/null && pgrep -x socat >/dev/null"], false, undefined, Math.min(5000, Math.max(1000, deadline - Date.now())));
                    this.databaseReadyStartedAt = row.State.StartedAt;
                    return;
                } catch { /* Active startup probe; Docker health remains the fallback. */ }
            }
            if (Date.now() < deadline) await wait(Math.min(1000, deadline - Date.now()));
        }
        throw await this.databaseStartupError("MariaDB did not become healthy within 90 seconds.");
    }
    private async databaseStartupError(reason: string): Promise<Error> {
        const ids = await this.databaseContainerIds(true).catch(() => []);
        let lastLog = '';
        if (ids.length) {
            this.counters.dockerCalls++;
            await execute(this.dockerCommand(), ['logs', '--tail', '30', ids[0]], true,
                line => { this.appendProgress(`MariaDB: ${line}`); lastLog = line.split(/\r?\n/).filter(Boolean).at(-1) ?? lastLog; }, 10000)
                .catch(() => this.appendProgress('MariaDB container logs unavailable.'));
        }
        return new Error(`${reason}${lastLog ? ` Last container log: ${lastLog.slice(0, 400)}.` : ''} Persistent data was retained.`);
    }
    private async removeDatabase() {
        const ids = await this.databaseContainerIds(true);
        if (ids.length) { await this.databaseCompose(["stop", "mariadb"]); await this.docker(["rm", ...ids]); }
        const networks = (await this.docker(["network", "ls", "--filter", `name=^${this.databaseNetwork}$`, "--quiet"])).trim().split(/\s+/).filter(Boolean);
        for (const id of networks) {
            const [row] = JSON.parse(await this.docker(["network", "inspect", id]));
            if (row.Name === this.databaseNetwork && row.Labels?.["com.vhostra.managed"] === "true" && row.Labels?.["com.vhostra.purpose"] === "database-network" && !Object.keys(row.Containers ?? {}).length) await this.docker(["network", "rm", id]);
        }
    }
    /** Reassign only an exact managed directory after its writer has stopped.
     * This makes native Linux cleanup possible without sudo or broad chmods. */
    private async reassignManagedDirectory(image: string, target: string) {
        if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return;
        const canonical = await resolveManagedOwnershipDirectory(this.layout.root, target);
        if (!canonical) return;
        // Docker's mount parser is CSV-based. Quote the complete source field
        // (and double embedded quotes) so spaces/commas stay within this path.
        const mountSource = canonical.replace(/"/g, '""');
        await this.docker(["run", "--rm", "--network", "none", "--mount", `type=bind,"source=${mountSource}",target=/vhostra-owned`, "--entrypoint", "/bin/chown", image, "-R", `${process.getuid()}:${process.getgid()}`, "/vhostra-owned"]);
    }
    private async managedImageFromCompose(file: string, purpose: "runtime-image" | "mariadb-image") {
        const prefix = purpose === "runtime-image" ? "vhostra-runtime" : "vhostra-mariadb";
        const image = (await fs.readFile(file, "utf8")).match(new RegExp(`^\\s*image:\\s*(["']?${prefix}:build-[a-f0-9]{24})["']?\\s*$`, "m"))?.[1]?.replace(/["']/g, "");
        if (!image) throw new Error("Reset refused: no verified Vhostra image is available to repair managed ownership.");
        const [row] = JSON.parse(await this.docker(["image", "inspect", image]));
        if (row.Config?.Labels?.["com.vhostra.managed"] !== "true" || row.Config?.Labels?.["com.vhostra.purpose"] !== purpose)
            throw new Error("Reset refused: managed image ownership could not be verified.");
        return row.Id as string;
    }
    private async preserveRedisDataForMigration(): Promise<string | null> {
        const redisConfig = path.join(this.layout.runtime.redis, "redis.conf");
        const config = await fs.readFile(redisConfig, "utf8");
        // Runtime includes/ACL files may carry credentials or persistence paths
        // outside the managed config tree. Refuse the migration until those can
        // be mapped deliberately rather than silently dropping them.
        if (/^\s*include\s+/mi.test(config) || /^\s*aclfile\s+/mi.test(config))
            throw new Error("Redis uses an external include or ACL file. Migration was stopped to preserve Redis authentication and configuration; move it into the Vhostra Redis configuration folder before retrying.");
        const configuredDirs = [...config.matchAll(/^\s*dir\s+(.+?)\s*$/gmi)].map(match => match[1].replace(/^['"]|['"]$/g, ""));
        if (new Set(configuredDirs).size > 1)
            throw new Error("Redis has multiple persistence directory directives. Migration was stopped because their data locations cannot be mapped safely.");
        const saveLines = config.split(/\r?\n/).filter(line => /^\s*save\s+/i.test(line));
        const hasPersistence = /^\s*appendonly\s+yes\b/im.test(config) || !saveLines.length || saveLines.some(line => !/^\s*save\s+["']{2}\s*(?:#.*)?$/i.test(line));
        if (!configuredDirs.length && hasPersistence)
            throw new Error("Redis persistence is enabled without an explicit data directory. Migration was stopped because the existing Redis data location cannot be proven safely.");
        if (configuredDirs.some(directory => !path.posix.isAbsolute(directory)))
            throw new Error("Redis uses a relative persistence directory. Migration was stopped because its data location cannot be mapped safely.");
        if (configuredDirs.some(directory => directory === "/" || directory.includes("\0")))
            throw new Error("Redis uses an unsafe persistence directory. Migration was stopped to preserve its existing data.");
        const containerIds = (await this.compose(["ps", "--all", "--quiet", "runtime"], true)).trim().split(/\s+/).filter(Boolean);
        if (containerIds.length !== 1) throw new Error("Vhostra could not identify exactly one stopped runtime container for Redis data preservation.");
        const dataRoot = path.join(this.layout.runtime.redis, "data");
        await fs.mkdir(dataRoot, { recursive: true, mode: 0o700 });
        const directories = configuredDirs.length ? [...new Set(configuredDirs)] : [];
        for (const directory of directories) {
            try {
                await this.docker(["cp", `${containerIds[0]}:${directory}/.`, dataRoot]);
            } catch (error) {
                if (/Could not find the file|no such file or directory/i.test(error instanceof Error ? error.message : String(error)))
                    throw new Error(`Redis persistence directory ${directory} was not present in the old runtime. Migration was stopped rather than risk losing Redis data.`);
                throw error;
            }
        }
        return directories[0] ?? null;
    }
    private async remapRedisDataDirectory(configFile: string) {
        const config = await fs.readFile(configFile, "utf8");
        const rewritten = config.replace(/^([ \t]*dir[ \t]+).+?([ \t]*)$/gmi, "$1/var/lib/redis$2");
        if (rewritten === config) throw new Error("Redis data directory could not be safely remapped in the candidate configuration.");
        await fs.writeFile(configFile, rewritten, { mode: 0o600 });
    }
    private async docker(args: string[]) {
        this.counters.dockerCalls++;
        try { return await execute(this.dockerCommand(), args, false, undefined, 60000); }
        catch (error) {
            if (error instanceof Error && /operation timed out/.test(error.message)) throw new Error('Docker did not respond in time. Check Docker and try again.');
            throw error;
        }
    }
    private async compose(args: string[], allowFailure = false) {
        this.counters.composeCalls++;
        const action = args[0];
        const safeExec = action === "exec" && (args.includes("supervisorctl") || args.includes("redis-cli") || args.some(arg => /^dnf (?:install|remove|makecache)/.test(arg)));
        const streamable = safeExec || ["up", "build", "pull", "stop", "down", "restart", "start"].includes(action);
        if (this.progress && streamable) this.appendProgress(`Docker Compose: ${action} (${this.scope})`);
        const result = await execute(this.dockerCommand(), this.composeArguments(args), allowFailure,
            streamable ? text => this.appendProgress(text) : undefined, ["up", "build", "pull"].includes(action) || safeExec && args.some(arg => /^dnf (?:install|remove|makecache)/.test(arg)) ? 15 * 60_000 : 120_000);
        if (this.progress && streamable) this.appendProgress(`✓ Docker Compose ${action} completed`);
        return result;
    }
    private composeArguments(args: string[]) {
        return [
            "compose",
            "--project-name",
            this.scope,
            "--project-directory",
            this.runtimeRoot,
            "--env-file",
            this.environmentFile,
            "--file",
            this.composeFile,
            ...args,
        ];
    }
}

const execute = (command: string, args: string[], allowFailure = false, output?: (text: string) => void, timeoutMs = 30000) =>
    new Promise<string>((resolve, reject) => {
        const child = spawn(command, args, {
            stdio: ["ignore", "pipe", "pipe"],
        });
        let timedOut = false;
        const timeout = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs);
        const force = setTimeout(() => { if (timedOut) child.kill("SIGKILL"); }, timeoutMs + 3000);
        timeout.unref(); force.unref();
        let stdout = "";
        let stderr = "";
        let pending = "";
        let discardingLine = false;
        const stream = (data: unknown) => {
            let incoming = String(data);
            if (discardingLine) {
                const boundary = incoming.search(/[\r\n]/);
                if (boundary < 0) return;
                incoming = incoming.slice(boundary + 1);
                discardingLine = false;
            }
            pending += incoming;
            const lines = pending.split(/\r\n|\r|\n/);
            pending = lines.pop() ?? "";
            if (lines.length) output?.(lines.join("\n"));
            if (pending.length > 65536) { pending = ""; discardingLine = true; output?.("[Oversized output line omitted]"); }
        };
        child.stdout.on("data", (data) => {
            stdout = (stdout + String(data)).slice(-1048576);
            stream(data);
        });
        child.stderr.on("data", (data) => {
            stderr = (stderr + String(data)).slice(-1048576);
            stream(data);
        });
        child.once("error", error => { clearTimeout(timeout); clearTimeout(force); reject(error); });
        child.once("close", (code) => {
            clearTimeout(timeout); clearTimeout(force);
            if (timedOut) { reject(new Error(`${command} operation timed out after ${Math.round(timeoutMs / 1000)} seconds.`)); return; }
            if (pending) output?.(pending);
            code === 0 || allowFailure
                ? resolve(stdout)
                : reject(
                      new Error(
                          (args.includes('build') ? buildFailureSummary(`${stdout}\n${stderr}`) : stderr.trim()) ||
                              `${command} operation exited with ${code}`,
                      ),
                  );
        });
    });

const executeCapture = (command: string, args: string[], timeoutMs: number, maxBytes: number, signal?: AbortSignal) =>
    new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
        if (signal?.aborted) { resolve({ exitCode: 130, stdout: '', stderr: '' }); return; }
        const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let timedOut = false;
        let cancelled = false;
        let force: NodeJS.Timeout | undefined;
        const scheduleForceKill = () => { if (force) clearTimeout(force); force = setTimeout(() => child.kill('SIGKILL'), 3000); force.unref(); };
        const timeout = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); scheduleForceKill(); }, timeoutMs);
        timeout.unref();
        const abort = () => { cancelled = true; child.kill('SIGTERM'); scheduleForceKill(); };
        signal?.addEventListener('abort', abort, { once: true });
        let stdout = ''; let stderr = '';
        child.stdout.on('data', chunk => { stdout = (stdout + String(chunk)).slice(-maxBytes); });
        child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-maxBytes); });
        child.once('error', error => { clearTimeout(timeout); if (force) clearTimeout(force); signal?.removeEventListener('abort', abort); reject(error); });
        child.once('close', code => { clearTimeout(timeout); if (force) clearTimeout(force); signal?.removeEventListener('abort', abort); resolve({ exitCode: cancelled ? 130 : timedOut ? 124 : code ?? 1, stdout, stderr }); });
    });
function buildFailureSummary(output: string): string {
    const lines = output.split(/\r?\n/).map(line => line.replace(/^(?:#\d+\s+\d+(?:\.\d+)?\s+|\s*=>\s*)/, '').trim()).filter(Boolean);
    const diagnostic = lines.find(line => /(?:E:\s|Err:\s|Unable to locate package|has no installation candidate|unmet dependencies|Vhostra build error:|GPG error:|Could not resolve|Temporary failure resolving)/i.test(line));
    if (diagnostic) return `Docker image build failed: ${diagnostic.slice(0, 600)}`;
    const last = [...lines].reverse().find(line => !/^(?:RUN\s|\[.*\]\s|failed to solve: process|Dockerfile:\d+|[-+>])/i.test(line) && line.length < 500);
    return `Docker image build failed: ${(last ?? 'See Runtime Status build output for the failing package step.').slice(0, 600)}`;
}
const executeWithInput = async (
    command: string,
    args: string[],
    input: string,
) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (data) => {
        stderr = (stderr + String(data)).slice(-65536);
    });
    const source = createReadStream(input);
    try { await Promise.all([
        pipeline(source, child.stdin),
        new Promise<void>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code) =>
                code === 0
                    ? resolve()
                    : reject(
                          new Error(
                              databaseErrorMessage(stderr) ||
                                  `${command} import failed with ${code}`,
                          ),
                      ),
            );
        }),
    ]); } catch (error) { child.kill("SIGTERM"); throw error; }
};
const executeWithOutput = async (
    command: string,
    args: string[],
    output: string,
) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (data) => {
        stderr = (stderr + String(data)).slice(-65536);
    });
    const destination = createWriteStream(output, { mode: 0o600, flags: "wx" });
    try { await Promise.all([
        pipeline(child.stdout, destination),
        new Promise<void>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code) =>
                code === 0
                    ? resolve()
                    : reject(
                          new Error(
                              databaseErrorMessage(stderr) ||
                                  `${command} export failed with ${code}`,
                          ),
                      ),
            );
        }),
    ]); } catch (error) { child.kill("SIGTERM"); throw error; }
};
const sha256File = async (file: string) => {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest("hex");
};
const formatBytes = (value: number) => {
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    let size = value, index = 0;
    while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
    return `${size.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
};
const parseJsonLines = (value: string) =>
    value.split("\n").flatMap((line) => {
        try {
            return [JSON.parse(line)];
        } catch {
            return [];
        }
    });
const parseHttpJson = <T>(value: string): T | null => {
    const body = value.slice(value.indexOf("\r\n\r\n") + 4).trim();
    try {
        return JSON.parse(body) as T;
    } catch {
        return null;
    }
};
const extensionModuleNames = (extension: string) => normalizeExtensionId(extension) === "xml"
    ? ["dom", "xml", "xmlwriter", "xmlreader", "SimpleXML"]
    : [extension];
const normalizeExtensionId = (value: string) =>
    value
        .trim()
        .toLowerCase()
        .replace(/^zend[ _-]?/, "")
        .replace(/[ _]/g, "-")
        .replace(/[^a-z0-9-]/g, "")
        .replace(/^ioncube(?:-php)?-loader$/, "ioncube");
const phpExtensionRpm = (server: WebServer, php: string, extension: string) => {
    const pecl = ["apcu", "imagick", "imap", "memcached", "msgpack", "redis"].includes(extension);
    if (server === "openlitespeed") return `lsphp${php}-${pecl ? "pecl-" : ""}${extension}`;
    return `php${php}-php-${pecl ? `pecl-${extension === "redis" ? "redis6" : extension}` : extension}`;
};
const extensionLabel = (id: string) =>
    id === "opcache"
        ? "Zend OPcache"
        : id.replace(
              /(^|[-_])(.)/g,
              (_match, prefix: string, letter: string) =>
                  `${prefix ? " " : ""}${letter.toUpperCase()}`,
          );
const wait = (milliseconds: number) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));
const validatePort = (port: number) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error("A port must be an integer from 1 to 65535.");
};
const sqlIdentifier = (value: string, label: string) => {
    const normalized = value.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(normalized))
        throw new Error(
            `Invalid ${label}. Use letters, digits, and underscores only.`,
        );
    return normalized;
};
const sqlLiteral = (value: string) => `'${value.replace(/\\/g, '\\\\').replace(/\0/g, '\\0').replace(/'/g, "''")}'`;
/**
 * macOS denies an unprivileged Node process a test bind below 1024 with EACCES.
 * That is not evidence of a listener: verify the actual TCP endpoint before
 * declaring a conflict. Docker Desktop can publish privileged ports separately.
 */
const isPortOccupied = (port: number) =>
    new Promise<boolean>((resolve) => {
        const server = net.createServer();
        server.once("error", (error) => {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "EADDRINUSE") return resolve(true);
            if (code === "EACCES") return resolve(connectsToPort(port));
            resolve(false);
        });
        server.once("listening", () => server.close(() => resolve(false)));
        server.listen(port, "127.0.0.1");
    });
const connectsToPort = (port: number) =>
    new Promise<boolean>((resolve) => {
        const socket = net.connect({ port, host: "127.0.0.1" });
        socket.setTimeout(750);
        socket.once("connect", () => {
            socket.destroy();
            resolve(true);
        });
        socket.once("error", () => resolve(false));
        socket.once("timeout", () => {
            socket.destroy();
            resolve(false);
        });
    });
const requestLocalHttp = (port: number, requestPath = "/", timeout = 8000) =>
    new Promise<string>((resolve) => {
        const socket = net.connect({ port, host: "127.0.0.1" });
        let output = "";
        socket.setTimeout(timeout);
        socket.on("connect", () =>
            socket.write(
                `GET ${requestPath} HTTP/1.0\r\nHost: localhost\r\n\r\n`,
            ),
        );
        socket.on("data", (data) => {
            output += String(data).slice(0, Math.max(0, 1024 * 1024 - output.length));
            if (output.length >= 1024 * 1024) { socket.destroy(); resolve(output); }
        });
        socket.on("error", () => resolve(""));
        socket.on("timeout", () => {
            socket.destroy();
            resolve("");
        });
        socket.on("close", () => resolve(output));
    });
async function describePort(port: number, dockerCommand: string) {
    const owners: string[] = [];
    try {
        const output = await execute(
            "lsof",
            ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"],
            true,
        );
        const lines = output.trim().split("\n");
        if (lines.length > 1) {
            const fields = lines[1].trim().split(/\s+/);
            if (fields[0] && fields[1]) owners.push(`process ${fields[0]} (PID ${fields[1]})`);
        }
    } catch {
        /* Windows/Linux fall back below. */
    }
    try {
        const output = await execute(
            dockerCommand,
            ["ps", "--format", "{{.Names}} {{.Ports}}"],
            true,
        );
        const line = output
            .split("\n")
            .find((value) => value.includes(`:${port}->`));
        if (line) owners.unshift(`Docker container ${line.split(/\s+/)[0]}`);
    } catch {
        /* Docker may be unavailable. */
    }
    const label = port === 80 ? 'HTTP 80' : port === 443 ? 'HTTPS 443' : port === 9080 ? 'Admin 9080' : `Port ${port}`;
    return `${label}: ${owners[0] ?? 'Already in use (owner unknown)'}`;
}
function runtimeStatusFailure(error: unknown): { state: RuntimeState; message: string } {
    const detail = error instanceof Error ? error.message : String(error);
    if (/error\(s\) decoding:|expected type ['"]string['"], got unconvertible type|invalid compose file|yaml:.*(?:unmarshal|line \d+)/i.test(detail))
        return { state: 'error', message: `Docker Compose configuration is invalid. Start Services to regenerate Vhostra's managed configuration. Details: ${detail}` };
    if (/cannot connect to the docker daemon|error during connect|daemon socket.*(?:unavailable|refused)|is the docker daemon running/i.test(detail))
        return { state: 'unavailable', message: `Docker daemon is unavailable: ${detail}` };
    return { state: 'error', message: `Docker runtime status check failed: ${detail}` };
}

function apacheConfig(
    mounts: Array<{
        host: AppState["virtualHosts"][number];
        container: string;
    }>,
    secure = false,
    httpsPort = 443,
    httpsAvailable = true,
) {
    const port = secure ? 8443 : 8088;
    return `ErrorLog /var/log/vhostra/apache-error.log\nServerTokens Prod\nServerSignature Off\nTraceEnable Off\nProxyPreserveHost On\nRequestHeader set X-Forwarded-Proto http\nRequestHeader set X-Vhostra-Request-Line "expr=%{THE_REQUEST}"\nDirectoryIndex index.php index.html\n${[...mounts].sort((a, b) => Number(Boolean(b.host.builtIn)) - Number(Boolean(a.host.builtIn))).map(({ host, container }) => `<VirtualHost *:${port}>\n  ${secure ? `SSLEngine on\n  SSLCertificateFile /etc/vhostra/certificates/current/server.pem\n  SSLCertificateKeyFile /etc/vhostra/certificates/current/server.key\n  RequestHeader set X-Forwarded-Proto https\n  ` : ''}${!secure && httpsAvailable && host.https.enabled && host.https.redirectHttpToHttps === true ? `RewriteEngine On\n  RewriteRule ^ https://${host.hostname}${httpsPortSuffix(httpsPort)}%{REQUEST_URI} [R=301,L,NE]\n  ` : ''}ServerName ${host.hostname}\n  Header always set X-Vhostra-Site "${host.id}"\n  ${host.aliases.map((alias) => `ServerAlias ${alias}`).join("\n  ")}\n  DocumentRoot ${container}\n  DirectoryIndex ${host.builtIn === "localhost" ? "index.html" : (host.indexFiles ?? ["index.php", "index.html"]).join(" ")}\n  <FilesMatch "\\.php$">\n    SetHandler "proxy:fcgi://127.0.0.1:8089"\n  </FilesMatch>\n  <Directory ${container}>\n    Options FollowSymLinks\n    AllowOverride ${host.rewriteEnabled === false ? "None" : "FileInfo Options=Indexes,MultiViews"}\n    Require all granted\n  </Directory>\n  ErrorLog /var/log/vhostra/sites/${host.id}/error.log\n  CustomLog /var/log/vhostra/sites/${host.id}/access.log combined\n</VirtualHost>`).join("\n\n")}\n`;
}
function nginxConfig(
    mounts: Array<{
        host: AppState["virtualHosts"][number];
        container: string;
    }>,
    httpsEnabled: boolean,
    httpsPort = 443,
    httpsAvailable = true,
) {
    return `${mounts.map(({ host, container }) => `server {\n  server_tokens off;\n  listen 8088${host.builtIn ? " default_server" : ""};\n  ${httpsEnabled && host.https.enabled ? `listen 8443 ssl${host.builtIn ? " default_server" : ""};\n  ssl_certificate /etc/vhostra/certificates/current/server.pem;\n  ssl_certificate_key /etc/vhostra/certificates/current/server.key;\n  ssl_protocols TLSv1.2 TLSv1.3;` : ""}\n  server_name ${[host.hostname, ...host.aliases].join(" ")};\n  ${httpsEnabled && httpsAvailable && host.https.enabled && host.https.redirectHttpToHttps === true ? `if ($scheme = http) { return 301 https://${host.hostname}${httpsPortSuffix(httpsPort)}$request_uri; }` : ""}\n  client_max_body_size 65m;\n  add_header X-Vhostra-Site "${host.id}" always;\n  proxy_hide_header X-Vhostra-Site;\n  root ${container};\n  index ${(host.indexFiles ?? ["index.php", "index.html"]).join(" ")};\n  access_log /var/log/vhostra/sites/${host.id}/access.log;\n  error_log /var/log/vhostra/sites/${host.id}/error.log;\n  location ~ /\\. { deny all; }\n  # Vhostra managed WordPress-compatible front controller. Unsupported .htaccess directives remain reported in the neutral model.\n  location / { try_files $uri $uri/ ${host.rewriteEnabled === false ? "=404" : "/index.php?$query_string"}; }\n  location ~ \\.php(?:/|$) { fastcgi_split_path_info ^(.+?\\.php)(/.*)$; try_files $fastcgi_script_name =404; include fastcgi_params; fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name; fastcgi_param PATH_INFO $fastcgi_path_info; fastcgi_param HTTPS $https; fastcgi_param PHP_VALUE "error_log=/var/log/vhostra/sites/${host.id}/error.log"; fastcgi_pass 127.0.0.1:8089; }\n}\n`).join("\n")}`;
}
function openLiteSpeedConfig(
    mounts: Array<{
        host: AppState["virtualHosts"][number];
        container: string;
    }>,
) {
    return `${mounts.flatMap(({ host }) => [`map ${host.id} ${host.hostname}`, ...host.aliases.map((alias) => `map ${host.id} ${alias}`)]).join("\n")}\n`;
}
function openLiteSpeedVirtualHosts(
    mounts: Array<{
        host: AppState["virtualHosts"][number];
        container: string;
    }>,
) {
    return mounts
        .map(
            ({ host, container }) =>
                `virtualHost ${host.id}{\n    vhRoot                   ${container}/\n    allowSymbolLink          1\n    enableScript             1\n    configFile               /usr/local/lsws/conf/vhostra-sites/${host.id}.conf\n}\n`,
        )
        .join("\n");
}
function openLiteSpeedSiteConfig(
    host: AppState["virtualHosts"][number],
    container: string,
    httpsAvailable = true,
    httpsPort = 443,
) {
    const redirect = httpsAvailable && host.https.enabled && host.https.redirectHttpToHttps === true
        ? `  RewriteCond %{SERVER_PORT} 8088\n  RewriteRule ^(.*)$ https://${host.hostname}${httpsPortSuffix(httpsPort)}/$1 [R=301,L]\n`
        : '';
    return `phpIniOverride {\n  php_admin_flag log_errors on\n  php_admin_value error_log /var/log/vhostra/sites/${host.id}/error.log\n}\ndocRoot ${container}/\nerrorlog /var/log/vhostra/sites/${host.id}/error.log {\n  useServer 0\n  logLevel WARN\n  rollingSize 5M\n  keepDays 7\n  compressArchive 1\n}\naccesslog /var/log/vhostra/sites/${host.id}/access.log {\n  useServer 0\n  rollingSize 5M\n  keepDays 7\n  compressArchive 1\n}\nindex {\n  indexFiles ${(host.indexFiles ?? ["index.php", "index.html"]).join(",")}\n}\nrewrite {\n  enable ${host.rewriteEnabled === false ? "0" : "1"}\n  autoLoadHtaccess ${host.rewriteEnabled === false ? "0" : "1"}\n${redirect}}\ncontext / {\n  allowBrowse 1\n  location $DOC_ROOT/\n  extraHeaders set X-Vhostra-Site ${host.id}\n}\naccessControl {\n  deny\n  allow *\n}\n`;
}
const httpsPortSuffix = (port: number) => port === 443 ? '' : `:${port}`;

function safeRuntimeDiagnostic(value: string, secrets: Iterable<string> = []) {
    return redactProgress(value, secrets)
        .replace(/\/(?:Users|home)\/[^/\s:]+/g, "[user-home]")
        .replace(/\/(?:private\/)?tmp\/[^\s:]+/g, "[temporary-path]")
        .replace(/((?:DB_HOST|DB_DATABASE|DB_USERNAME|MYSQL_[A-Z_]+|VHOSTRA_[A-Z_]+)\s*=\s*)[^\s,;]+/gi, "$1[redacted]")
        .slice(0, 1200);
}

function singleRuntimeComposeYaml(
    state: AppState,
    layout: StoreLayout,
    scope: string,
    httpsEnabled: boolean,
    imageName: string,
    databaseNetwork: string,
    hostIdentity: RuntimeHostIdentity,
) {
    const php = state.settings.selectedPhpVersion.replace(".", "");
    return `name: ${scope}
services:
  runtime:
    build:
      context: ./image
      args:
        LSPHP_VERSION: ${q(php)}
        LSPHP_EXTENSIONS: ${q([...new Set([...state.settings.php.extensions, ...state.settings.php.disabledExtensions])].join(","))}
        LSPHP_DISABLED_EXTENSIONS: ${q([...new Set(state.settings.php.disabledExtensions ?? [])].sort().join(","))}
        VHOSTRA_CWEBP: ${q(state.settings.php.cwebpEnabled)}
      labels:
        com.vhostra.managed: "true"
        com.vhostra.purpose: "runtime-image"
        com.vhostra.runtime.base: "almalinux-10.3"
    image: ${q(imageName)}
    labels:
      ${managedLabel.split("=").map(q).join(": ")}
    ports:
      - ${q(`127.0.0.1:${state.settings.ports.http}:8088`)}
      - ${q(`127.0.0.1:${state.settings.ports.phpMyAdmin}:8088`)}
      ${httpsEnabled ? `- ${q(`127.0.0.1:${state.settings.ports.https}:8443`)}` : ""}
    environment:
      VHOSTRA_LSPHP_VERSION: ${q(php)}
      VHOSTRA_WEB_SERVER: ${q(state.settings.selectedWebServer)}
      VHOSTRA_HTTPS: ${q(httpsEnabled)}
      VHOSTRA_TLS_NAMES: ${q(
          [
              "DNS:localhost",
              "IP:127.0.0.1",
              ...state.virtualHosts
                  .flatMap((host) => [host.hostname, ...host.aliases])
                  .filter(
                      (name) =>
                          /^[a-z0-9.-]+$/i.test(name) && name !== "localhost",
                  )
                  .map((name) => `DNS:${name}`),
          ].join(","),
      )}
      VHOSTRA_REDIS: ${q(state.settings.optionalServices.redis)}
      VHOSTRA_MEMCACHED: ${q(state.settings.optionalServices.memcached)}
      VHOSTRA_PHP_EXTENSIONS: ${q(state.settings.php.extensions.join(","))}
      VHOSTRA_PHP_DISABLED_EXTENSIONS: ${q(state.settings.php.disabledExtensions.join(","))}
      VHOSTRA_OPCACHE: ${q(state.settings.php.opcacheEnabled)}
      VHOSTRA_PMA_BLOWFISH_SECRET: \${VHOSTRA_PMA_BLOWFISH_SECRET}
      VHOSTRA_PMA_PASSWORD: \${VHOSTRA_PMA_PASSWORD}
      VHOSTRA_HOST_UID: ${q(hostIdentity.uid)}
      VHOSTRA_HOST_GID: ${q(hostIdentity.gid)}
      VHOSTRA_REMAP_HOST_OWNERSHIP: ${q(hostIdentity.remap)}
    group_add:
      - ${q(String(hostIdentity.gid))}
    volumes:
      - ${q(`${path.join(layout.sites, "localhost", "public")}:/var/www/html`)}
      - ${q(`${layout.runtime.openLiteSpeed}:/etc/vhostra/openlitespeed:ro`)}
      - ${q(`${layout.runtime.php}:/etc/vhostra/php:ro`)}
      - ${q(`${layout.runtime.memcached}/memcached.conf:/etc/vhostra/memcached.conf:ro`)}
      - ${q(`${layout.runtime.redis}/redis.conf:/etc/redis/vhostra.conf:ro`)}
      - ${q(`${layout.runtime.redis}/data:/var/lib/redis`)}
      - ${q(`${layout.runtime.apache}:/etc/vhostra/apache:ro`)}
      - ${q(`${layout.runtime.nginx}:/etc/vhostra/nginx:ro`)}
      - ${q(`${layout.certificates.directory}:/etc/vhostra/certificates`)}
      ${state.sites
          .filter((site) => !site.builtIn)
          .map(
              (site) =>
                  `- type: bind
        source: ${q(site.documentRoot)}
        target: ${q(`/var/www/vhostra/${site.vhostId}`)}
        bind:
          create_host_path: false`,
          )
          .join("\n      ")}
      - ${q(`${layout.logs}:/var/log/vhostra`)}
    logging:
      driver: json-file
      options: { max-size: "5m", max-file: "3" }
    networks: [vhostra, database]
networks:
  database:
    external: true
    name: ${q(databaseNetwork)}
  vhostra:
    name: ${scope}-network
    labels:
      ${managedLabel.split("=").map(q).join(": ")}
`;
}

async function writeIfMissing(file: string, contents: string, options: { mode: number }) {
    try { await fs.writeFile(file, contents, { ...options, flag: "wx" }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}
async function executeSql(command: string, args: string[], statement: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
        let output = ""; let errors = "";
        child.stdout.on("data", data => { output = (output + data).slice(-65536); });
        child.stderr.on("data", data => { errors = (errors + data).slice(-65536); });
        child.stdin.on("error", () => {});
        child.once("error", reject);
        child.once("close", code => { clearTimeout(timer); code === 0 ? resolve(output) : reject(new Error(databaseErrorMessage(errors.trim()) || "MariaDB command failed.")); });
        const timer = setTimeout(() => child.kill("SIGTERM"), 120000);
        child.stdin.end(statement + "\n");
    });
}

/** SQL clients can echo entire failed statements containing imported secrets. */
function databaseErrorMessage(stderr: string) {
    if (/service ["']?mariadb["']? is not running/i.test(stderr)) return 'MariaDB is stopped. Start MariaDB before using this database command.';
    const errors = stderr.split(/\r?\n/).filter(line => /^ERROR\s+\d+/i.test(line.trim()));
    if (!errors.length) return 'MariaDB command could not run. Check Docker and the MariaDB service.';
    return errors.join("\n")
        .replace(/near\s+[\s\S]*$/i, "near [SQL fragment omitted]")
        .replace(/'[^']*'|"[^"]*"/g, "[SQL value omitted]").slice(-2000);
}

const applicationPrivileges = 'SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, INDEX, CREATE TEMPORARY TABLES, LOCK TABLES';
// GRANT treats underscores/percent in database names as patterns even in backticks.
function grantDatabaseName(name: string) { return '`' + name.replace(/[_%]/g, value => '\\' + value) + '`'; }
async function executePrivateInput(command: string, args: string[], input: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ['pipe','pipe','pipe'] });
        let output = ''; child.stdout.on('data', data => { output = (output + data).slice(-16384); });
        // Never echo PHP source, credentials, or runtime stderr from this probe.
        child.stderr.resume(); child.stdin.on('error', () => {});
        const timer = setTimeout(() => child.kill('SIGTERM'), 30000);
        child.once('error', () => { clearTimeout(timer); reject(new Error('The PHP database access check could not start.')); });
        child.once('close', code => { clearTimeout(timer); code === 0 ? resolve(output) : reject(new Error(`The PHP database access check could not complete (process exit code ${code ?? 'unknown'}).`)); });
        child.stdin.end(input);
    });
}

function validDatabaseHost(host: string) {
    if (typeof host !== 'string' || !host.length || host.length > 255 || host.includes('..')) return false;
    if (net.isIP(host)) return true;
    if (host.includes('/')) {
        const parts = host.split('/'); if (parts.length !== 2 || parts.some(part=>net.isIP(part)!==4)) return false;
        const bits = parts[1].split('.').map(part=>Number(part).toString(2).padStart(8,'0')).join('');
        return /^1*0*$/.test(bits);
    }
    return host.split('.').every(label=>label.length <= 63 && /^[a-zA-Z0-9_%](?:[a-zA-Z0-9_%\-]*[a-zA-Z0-9_%])?$/.test(label));
}

function accountCreationStatement(output: string) {
    // MariaDB SHOW CREATE USER has a single SQL column on supported servers;
    // accept historical two-column client output too. Never accept empty auth.
    const match = output.trim().match(/^(?:[^\r\n]*?\t)?(CREATE USER[\s\S]*)$/i);
    if (!match) throw new Error('MariaDB did not return this account’s authentication configuration.');
    return match[1];
}
