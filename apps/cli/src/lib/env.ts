// env.ts — build environment variable maps for runner and web processes

import { randomBytes } from 'crypto';
import { resolve } from 'path';
import { bindAddress, installServerUrl } from '@nodal-agents/shared/own-server';
import { CONFIG_DIR, type Config } from './config.ts';
import { readInstalledVersion } from './version.ts';
import { LEGACY_PG_PASSWORD, buildPgUrl } from './postgres.ts';
import { loopbackTwinsEnv } from './loopback.ts';

/**
 * COMMENT RELANCER CE CLI, pour CETTE install (#485).
 *
 * Le processus qui démarre la stack sait mieux que personne comment il a été
 * lancé : le node qui l'exécute, les options de chargement (tsx sur un poste de
 * dev, rien sur une install publiée), et son script. C'est la seule forme vraie
 * sur les deux sortes d'install ; `nodal-agents` n'est même pas sur le PATH
 * d'un poste de dev, ni d'une install lancée par npx. Le web la reçoit
 * (`NODAL_CLI_ARGV`) pour donner à un client MCP la commande exacte de
 * `mcp serve`, sans secret : le CLI relit lui-même ~/.nodalai/config.json.
 *
 * Les options de débogage sont écartées : un client qui relancerait le CLI
 * ouvrirait un port d'inspection à chaque connexion.
 *
 * `null` quand le script n'est pas connu : aucune commande n'est inventée, et
 * l'écran du web dit qu'il ne sait pas (invariant #4).
 */
export function cliLaunchArgv(proc: {
  execPath: string;
  execArgv: readonly string[];
  scriptPath: string | undefined;
}): string[] | null {
  if (proc.scriptPath === undefined || proc.scriptPath === '') return null;
  const loaders = proc.execArgv.filter((a) => !/^--inspect(?:-brk|-port|-wait)?(?:=|$)/.test(a));
  return [proc.execPath, ...loaders, proc.scriptPath];
}

/**
 * `cliLaunchArgv` pour CE processus, script rendu absolu. Tout ce qui relance
 * le CLI plus tard passe par ici. `resolve('')` rendrait le dossier courant :
 * un script absent reste absent, et l'appelant le dit.
 */
export function currentCliLaunchArgv(): string[] | null {
  const script = process.argv[1];
  return cliLaunchArgv({
    execPath: process.execPath,
    execArgv: process.execArgv,
    scriptPath: script === undefined || script === '' ? undefined : resolve(script),
  });
}

/**
 * Build env vars for the runner process.
 * Runner expects DATABASE_URL, LLM_*, AUTH_MODE, WORKER_SECRET, PORT, BIND.
 */
/**
 * The environment a spawned service gets ON TOP of the launcher's own. A key
 * set to `undefined` is REMOVED from the child, not left to inherit: without
 * it, a variable the launcher's shell happens to carry (a NODAL_VERSION from an
 * older session) would survive underneath and say something false (Codex
 * review of #454, pass 3). See `childProcessEnv`.
 */
export type ChildEnv = Record<string, string | undefined>;

/** The exact environment a child receives: the launcher's, overlaid, removals applied. */
export function childProcessEnv(
  base: Readonly<Record<string, string | undefined>>,
  env: ChildEnv,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...base, ...env })) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function buildEnvForRunner(config: Config, databaseUrl: string): ChildEnv {
  const bind = bindAddress(config.bind);

  const env: ChildEnv = {
    DATABASE_URL: databaseUrl,
    AUTH_MODE: resolveAuthMode(config),
    WORKER_SECRET: config.workerSecret,
    PORT: String(config.ports.runner),
    BIND: bind,
    APP_URL: `http://localhost:${config.ports.runner}`,
    // The other loopback address of every port a browser reaches by
    // `localhost` (the dashboard's and this runner's): the runner holds it and
    // relays it to its server (lib/loopback.ts, apps/runner/src/lib/loopback-twins.ts).
    LOOPBACK_TWINS: loopbackTwinsEnv(config),
    // Le port du tableau de bord, pour que le bac à sable refuse l'accès du
    // web de Nodal à une commande confinée (#628, D2 — nodalDeniedEndpoints).
    // Le runner ne sert pas le web ; il a juste besoin de connaître son port.
    WEB_PORT: String(config.ports.web),
    NODE_ENV: 'production',
    // Le dossier de CETTE instance, résolu : le runner y lit secrets.key, y
    // range workspaces, checkpoints et bac à sable. Posé explicitement, même
    // pour le dossier par défaut, pour qu'un enfant ne dépende jamais de ce
    // que le shell du lanceur portait.
    NODALAI_HOME: CONFIG_DIR,
  };

  // The version this install runs, the one `nodal-agents --version` prints
  // (#454): the runner states it in every agent's Runtime block, so "the
  // 0.9.2" or "my version" can be tied to the product. REMOVED when it cannot
  // be read (resolution, read or JSON failed) — explicitly, so an inherited
  // value cannot survive: the block then says the runner does not know it.
  env['NODAL_VERSION'] = readInstalledVersion() ?? undefined;

  // llm section is optional (Brique 25): runner reads LLM config from DB at
  // runtime. Set env vars when present so the seeder can populate entity_llm_keys
  // on first boot; omit them if the section is absent (DB-only installs).
  if (config.llm) {
    const providerSlug =
      config.llm.provider === 'lm-studio' ||
      config.llm.provider === 'jan-ai' ||
      config.llm.provider === 'llamacpp' ||
      config.llm.provider === 'vllm'
        ? 'openai-compatible'
        : config.llm.provider;

    env['LLM_PROVIDER'] = providerSlug;
    env['LLM_MODEL'] = config.llm.model;
    env['LLM_BASE_URL'] = config.llm.baseURL;

    if (config.llm.apiKey) {
      env['LLM_API_KEY'] = config.llm.apiKey;
    }
  }

  return env;
}

/**
 * Resolve the auth mode for runtime processes.
 * Explicit `config.auth.mode` wins; otherwise we fall back to the legacy
 * mapping (loopback → local-trust, lan → local-auth).
 *
 * Refuses two dangerous combinations, both fail-loud (invariant #4) instead
 * of silently exposing a weaker mode than the user configured:
 *
 * 1. `bind=lan` (0.0.0.0) with an EXPLICIT `auth.mode=local-trust`.
 *    local-trust is a zero-auth pass-through — every runner route (including
 *    run_command's auto_approve path) would be reachable unauthenticated by
 *    anyone on the LAN. The safe default (bind=lan with no explicit mode)
 *    already resolves to local-auth; only an explicit override can hit this.
 *
 * 2. F-11: `bearerToken` set in config.json. The docs (self-hosting.mdx)
 *    document this as activating `AUTH_MODE=bearer-token` for headless/API
 *    access, and the runner fully implements that mode (deps.ts,
 *    server.ts requireRunnerAuth). But this function only ever derives
 *    'local-trust' | 'local-auth' from `bind` — `bearerToken` was silently
 *    ignored, so a user who set it (believing the runner now requires a
 *    bearer token) would actually get local-trust behind a bare loopback
 *    bind, or local-auth behind a LAN bind: zero-auth or the wrong auth,
 *    with no signal. Worse, apps/web's `getAuthProvider()` still has an
 *    explicit TODO scaffold that falls back to LocalTrustProvider for
 *    bearer-token mode (see apps/web/src/lib/server.ts) — so even wiring
 *    AUTH_MODE=bearer-token through here would leave the dashboard itself
 *    unprotected. Completing that is a product decision, not a minimal
 *    security fix; refuse to boot instead of shipping a false sense of
 *    protection.
 */
export function resolveAuthMode(config: Config): 'local-trust' | 'local-auth' {
  if (config.bearerToken) {
    throw new Error(
      'Invalid config: "bearerToken" is set in config.json, which the docs describe as ' +
        'activating AUTH_MODE=bearer-token — but that mode is not fully wired end-to-end yet ' +
        "(the web dashboard's auth provider still falls back to no-auth for bearer-token mode; " +
        'see apps/web/src/lib/server.ts getAuthProvider). Booting anyway would silently run in ' +
        'local-trust or local-auth instead — NOT the bearer-token protection you configured. ' +
        'Refused. Remove "bearerToken" from config.json until this is wired, or use ' +
        '`bind`/`auth.mode` for local-trust/local-auth.',
    );
  }

  if (config.auth?.mode) {
    if (config.auth.mode === 'local-trust' && config.bind === 'lan') {
      throw new Error(
        'Invalid config: auth.mode="local-trust" with bind="lan" would expose every runner ' +
          'route unauthenticated on the network (including run_command auto-approve). Refused. ' +
          'Use auth.mode="local-auth" for a LAN bind, or bind="loopback" for local-trust.',
      );
    }
    return config.auth.mode;
  }
  return config.bind === 'lan' ? 'local-auth' : 'local-trust';
}

/**
 * Build env vars for the web (Next.js) process.
 * Web expects DATABASE_URL, RUNNER_URL, AUTH_MODE, AUTH_SECRET, NEXT_PUBLIC_APP_URL.
 */
export function buildEnvForWeb(config: Config, databaseUrl: string): ChildEnv {
  const installedVersion = readInstalledVersion();
  const authMode = resolveAuthMode(config);
  const bind = bindAddress(config.bind);
  const cliArgv = currentCliLaunchArgv();

  const env: ChildEnv = {
    DATABASE_URL: databaseUrl,
    // Le dossier de CETTE instance, comme pour le runner : config.json, logs,
    // WhatsApp, et la commande `mcp serve` que l'écran MCP donne aux clients.
    NODALAI_HOME: CONFIG_DIR,
    // The address the runner listens on, never a name: on Windows localhost
    // prefers IPv6 (::1), letting a foreign IPv6 server on the runner port
    // receive the web→runner traffic, and the secret it carries.
    RUNNER_URL: installServerUrl(config, 'runner'),
    AUTH_MODE: authMode,
    // Expose auth mode to the client so login/page.tsx can render the right form.
    NEXT_PUBLIC_AUTH_MODE: authMode,
    NEXT_PUBLIC_APP_URL: `http://localhost:${config.ports.web}`,
    // The running CLI version — the web's update badge (sidebar) compares this
    // against the npm `latest` to tell the user when to run `nodal-agents update`,
    // and the ROOT prompt screen states it (#454). Removed exactly as for the
    // runner when it cannot be read: both processes get the same value.
    NODAL_VERSION: installedVersion ?? undefined,
    // #485 — la commande qui relance ce CLI, pour les clients MCP (Settings).
    // Retirée quand elle n'est pas connue : l'écran affiche alors qu'il ne la
    // connaît pas, au lieu d'une commande héritée ou inventée.
    NODAL_CLI_ARGV: cliArgv === null ? undefined : JSON.stringify(cliArgv),
    PORT: String(config.ports.web),
    // BIND mirrors the runner's binding so /settings → Network can render the
    // "restart required" banner when the configured value drifts from runtime.
    // The web listens on HOSTNAME below, the same address.
    BIND: bind,
    NODE_ENV: 'production',
    // AUTH_SECRET is required by better-auth in local-auth mode; harmless in
    // local-trust. M-4: deliberately SEPARATE from workerSecret — the two
    // used to share a value, so a leak of workerSecret (the runner's auth
    // frontier) would also let an attacker forge a signed better-auth session
    // cookie. readConfig() auto-mints authSecret, so this is set in every
    // normal boot path; the random fallback below only guards a caller that
    // somehow bypasses readConfig (ephemeral — would invalidate sessions on
    // every restart, which is a symptom to fix at the config layer, not a
    // reason to crash boot or fall back to workerSecret).
    AUTH_SECRET: config.authSecret ?? randomBytes(32).toString('base64'),
    // WORKER_SECRET — same value as the runner — so sendTaskAction can sign
    // the POST /api/worker call. Without this the runner returns 403 and the
    // job stays pending forever (cron only scans task-board, not API jobs).
    WORKER_SECRET: config.workerSecret,
    // NEXT_SERVER_ACTIONS_ENCRYPTION_KEY — stabilises server action IDs across
    // dev server restarts. Without this Next.js auto-mints a new key on each
    // boot, invalidating action references in already-loaded pages
    // ("Server action was not found on the server" on next click).
    // readConfig() guarantees this is set (auto-mints on first read).
    NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: config.serverActionsKey ?? '',
    // The Next.js standalone server reads HOSTNAME for its listener bind
    // (defaults to '0.0.0.0' when unset). Some host environments set
    // HOSTNAME to an arbitrary identifier (e.g. a runner ID), which Next
    // would interpret as the hostname to bind on — usually resolving via
    // /etc/hosts to 127.0.0.1 only, breaking port forwarding and the
    // `localhost:3000` healthcheck. Pin to the loopback/lan choice. `next dev`
    // and `next start` ignore it: `spawnWeb` hands them the same value as -H.
    HOSTNAME: bind,
  };

  // llm section is optional (Brique 25): set LLM_* env vars for the web's
  // model dropdown only when the section is present.
  if (config.llm) {
    const providerSlug =
      config.llm.provider === 'lm-studio' ||
      config.llm.provider === 'jan-ai' ||
      config.llm.provider === 'llamacpp' ||
      config.llm.provider === 'vllm'
        ? 'openai-compatible'
        : config.llm.provider;

    env['LLM_PROVIDER'] = providerSlug;
    env['LLM_MODEL'] = config.llm.model;
    env['LLM_BASE_URL'] = config.llm.baseURL;
  }

  // Surface Google OAuth creds to the web process when configured. Required
  // for better-auth's Google provider in local-auth mode; ignored otherwise.
  if (config.auth?.googleClientId) env['GOOGLE_CLIENT_ID'] = config.auth.googleClientId;
  if (config.auth?.googleClientSecret) {
    env['GOOGLE_CLIENT_SECRET'] = config.auth.googleClientSecret;
  }

  return env;
}

/**
 * Build the postgres connection URL given the port and the install's password.
 *
 * SECRET-003 (audit 2026-08-07): the password used to be the literal `nodalai`,
 * identical on every installation. It is now minted per install and lives in
 * config.json; `LEGACY_PG_PASSWORD` is the fallback for clusters created before
 * that, until `up` rotates them.
 */
export function buildDatabaseUrl(port: number, password: string = LEGACY_PG_PASSWORD): string {
  return buildPgUrl(port, password);
}
