/**
 * Host-side credential handling for the Freehand CLI.
 *
 * A worker never receives the user's real `FREEHAND_HOME`. The host keeps a ChatGPT OAuth access token fresh itself (through
 * Freehand's own `Store().access_token()`, serialized per real home), then hands the worker a scoped job-local `auth.json`
 * that holds one account with a per-job sentinel refresh token. `FREEHAND_AUTH_BASE` uses the `disabled:` URL scheme, which
 * Python's `urllib` refuses before any DNS lookup, socket or proxy (`URLError("unknown url type: disabled")`), so a worker can
 * never reach the refresh endpoint, rotate, or burn the real refresh token. An API-key run gets exactly the one key it needs.
 * Everything here is offline except the explicit host refresh in `prepareFreehandCredentials`.
 */
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { adapterError, execProbe, readOptionalConfigText, resolveBinary, writePrivateFile } from "./probe-utils.js";

export const FREEHAND_PROVIDERS = ["openai-responses", "openai-chat", "anthropic", "copilot"] as const;
export const FREEHAND_AUTH_MODES = ["auto", "chatgpt", "api_key", "google", "none"] as const;

export type FreehandProvider = (typeof FREEHAND_PROVIDERS)[number];
export type FreehandAuthMode = (typeof FREEHAND_AUTH_MODES)[number];

export interface FreehandEndpointConfig {
  provider: FreehandProvider;
  apiBase?: string;
  apiKeyEnv?: string;
  authMode: FreehandAuthMode;
}

export interface FreehandOfflineAuthResult {
  status: "ready" | "unauthenticated" | "unknown";
  note?: string;
  usesChatGptOAuth?: boolean;
}

export interface PreparedFreehandCredentials {
  /** Content of the job-local `auth.json`; contains only what this one run needs. */
  authJson: Record<string, unknown>;
  /** Every credential value placed in `authJson`, for redaction. */
  secrets: string[];
  envOverrides: Record<string, string>;
  usesChatGptOAuth: boolean;
  /** When the leased access token expires (epoch ms), for ChatGPT OAuth runs. */
  leaseExpiresAtMs?: number;
  warnings: string[];
}

export const FREEHAND_DEFAULT_API_BASE: Readonly<Record<FreehandProvider, string>> = {
  "openai-responses": "https://api.openai.com/v1",
  "openai-chat": "",
  anthropic: "https://api.anthropic.com",
  copilot: "https://api.githubcopilot.com",
};

export const FREEHAND_DEFAULT_API_KEY_ENV: Readonly<Record<FreehandProvider, string>> = {
  "openai-responses": "OPENAI_API_KEY",
  "openai-chat": "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  copilot: "COPILOT_GITHUB_TOKEN",
};

/**
 * The worker's refresh endpoint. Freehand 0.1.3 posts to `<FREEHAND_AUTH_BASE>/api/accounts/oauth/token` with
 * `urllib.request.urlopen`, which refuses the unknown `disabled:` scheme synchronously (`URLError("unknown url type:
 * disabled")`): no DNS lookup, no socket, no proxy. Freehand then reports `token refresh failed (URLError)`.
 */
export const FREEHAND_UNROUTABLE_AUTH_HOST = "freehand-lease-refresh-disabled";
export const FREEHAND_UNROUTABLE_AUTH_BASE = `disabled://${FREEHAND_UNROUTABLE_AUTH_HOST}`;
/** Hosts appended to `NO_PROXY` of a lease run (defense in depth: a proxy never receives a refresh request). */
const LEASE_NO_PROXY_HOSTS = [".invalid", FREEHAND_UNROUTABLE_AUTH_HOST, "127.0.0.1", "localhost"];

/**
 * Environment a Freehand worker inherits from the host (names; a trailing `*` is a prefix). No credential variable is in
 * it, and neither is `HOME`: the adapter always supplies a synthetic empty home, so `bash -lc` never sources host profiles.
 */
export const FREEHAND_BASE_ENV_ALLOWLIST: readonly string[] = [
  "PATH", "LANG", "LC_*", "TERM", "TZ", "USER", "LOGNAME", "SHELL", "TMPDIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
  "PYTHONDONTWRITEBYTECODE",
];

const DEFAULT_PROVIDER: FreehandProvider = "openai-responses";
const DEFAULT_AUTH_MODE: FreehandAuthMode = "auto";
const DEFAULT_MAX_JSON_BYTES = 1024 * 1024;
/** ChatGPT access tokens last 3600 s; a token with less than this left is refreshed by the host before a job starts. */
const DEFAULT_MIN_REMAINING_SEC = 1800;
/** Freehand itself refreshes a token with 300 s left; below this a worker's token could expire during startup. */
const MIN_USABLE_REMAINING_SEC = 360;
/** Seconds before expiry at which Freehand tries its own refresh (which a leased worker cannot do). */
const FREEHAND_REFRESH_THRESHOLD_SEC = 300;
/**
 * Upper bound of the refresh threshold derived from a job budget: a fresh token lasts 3600 s, so asking for more than this
 * would refresh it on every job without ever covering a longer run.
 */
const MAX_LEASE_MIN_REMAINING_SEC = 3300;
/** How long the refresh helper polls Freehand's `auth.lock` before giving up (seconds). */
const REFRESH_LOCK_WAIT_SEC = 15;
/** The refresh helper's HTTP timeout (seconds), passed to Freehand's `Store().access_token(timeout=...)`. */
const REFRESH_HTTP_TIMEOUT_SEC = 55;
/**
 * The host's watchdog over the refresh helper: interpreter start and import, the bounded lock wait (15 s), the HTTP request
 * (55 s) and the atomic `os.replace` save all fit inside it, so the host never kills a refresh that already reached the auth
 * server (which would rotate the refresh token without saving it).
 */
const REFRESH_TIMEOUT_MS = 90_000;
const SHEBANG_READ_BYTES = 512;
const SENTINEL_PREFIX = "agrmcp-lease-";
const SENTINEL_HEX_CHARS = 32;
const OPENAI_OFFICIAL_API_BASE = "https://api.openai.com/v1";
const DEFAULT_OPENAI_KEY_ENV = "OPENAI_API_KEY";
const REFRESH_LOCK_BUSY_MARKER = "agrmcp: auth lock busy";
/**
 * Freehand's own refresh (`Store().access_token`), with its `auth.lock` taken by non-blocking `flock` polling bounded to
 * {@link REFRESH_LOCK_WAIT_SEC} instead of an unbounded blocking wait. Verified against Freehand 0.1.3 `runtime/auth.py`,
 * whose `access_token` takes the lock through `Store._locked()`.
 */
const REFRESH_PYTHON_CODE = [
  "import contextlib, fcntl, sys, time",
  "from freehand.runtime.auth import Store",
  "class BoundedLockStore(Store):",
  "    @contextlib.contextmanager",
  "    def _locked(self):",
  "        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)",
  "        with open(self.root / 'auth.lock', 'a') as f:",
  `            deadline = time.monotonic() + ${REFRESH_LOCK_WAIT_SEC}`,
  "            while True:",
  "                try:",
  "                    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "                    break",
  "                except BlockingIOError:",
  "                    if time.monotonic() >= deadline:",
  `                        sys.exit(${JSON.stringify(REFRESH_LOCK_BUSY_MARKER)})`,
  "                    time.sleep(0.1)",
  "            try:",
  "                yield",
  "            finally:",
  "                fcntl.flock(f, fcntl.LOCK_UN)",
  `BoundedLockStore().access_token(force_refresh=True, timeout=${REFRESH_HTTP_TIMEOUT_SEC})`,
].join("\n");
/** glibc `execvp` search path when `PATH` is unset (an `env -i` shebang). */
const DEFAULT_EXEC_PATH = "/bin:/usr/bin";
const GOOGLE_ADC_FILE = "application_default_credentials.json";
const COPILOT_TOKEN_ENV = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const;
const COPILOT_PYTHON_ENV = "FREEHAND_COPILOT_PYTHON";
const COPILOT_API_BASE = "https://api.githubcopilot.com";
const COPILOT_STATUS_FILE = "copilot-status.json";
const MAX_COPILOT_STATUS_BYTES = 64 * 1024;
const PYTHON_INTERPRETER_NAME = /^python[\d.]*(?:\.exe)?$/i;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** `env` options that take the next token as their value (`env -u NAME python3`). */
const ENV_OPTIONS_WITH_VALUE = new Set(["-u", "--unset", "-C", "--chdir", "-P", "--default-signal", "--ignore-signal", "--block-signal"]);
/** A user-site (`pip install --user`) Freehand is invisible under `python -I`; the refresh then retries with `-E`. */
const FREEHAND_MODULE_MISSING = /ModuleNotFoundError:[^\n]*['"]freehand\b/;
const PYTHON_UNKNOWN_MARKER = "agrmcp: launcher interpreter unknown";
const REFRESH_TIMEOUT_MARKER = "agrmcp: refresh timed out";
/** The only account fields a job's `auth.json` receives (never `id_token`, the real refresh token or unknown fields). */
const LEASE_ACCOUNT_FIELDS: readonly string[] = [
  "subject", "email", "issuer", "client_id", "ext_agent_host_id", "access_token", "token_type", "expires_at", "scopes",
  "plan_usage", "saved_at",
];
const MAX_SCOPE_ENTRIES = 64;
const MAX_SCOPE_CHARS = 256;
const CREDENTIAL_FIELD = /token|key|secret/i;
/** Credential-looking field names whose values are not secrets (redacting "Bearer" everywhere would mangle output). */
const NON_SECRET_CREDENTIAL_FIELDS: ReadonlySet<string> = new Set(["token_type"]);
/** Network failures Freehand reports as `token refresh failed (<ExceptionClass>)`. */
const REFRESH_NETWORK_ERRORS: ReadonlySet<string> = new Set(["URLError", "TimeoutError", "ConnectionError", "ValueError", "OSError"]);
const REFRESH_PROXY_AND_CA_ENV = FREEHAND_BASE_ENV_ALLOWLIST.filter((name) =>
  /proxy|CERT|CA_BUNDLE/i.test(name));

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function isProvider(value: unknown): value is FreehandProvider {
  return typeof value === "string" && (FREEHAND_PROVIDERS as readonly string[]).includes(value);
}

function isAuthMode(value: unknown): value is FreehandAuthMode {
  return typeof value === "string" && (FREEHAND_AUTH_MODES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Endpoint resolution
// ---------------------------------------------------------------------------

export function resolveRealFreehandHome(env: NodeJS.ProcessEnv, homeDir?: string): string {
  const configured = env.FREEHAND_HOME;
  if (configured !== undefined && configured.trim() !== "") return resolve(configured);
  return join(homeDir ?? homedir(), ".freehand");
}

/**
 * The endpoint a Freehand run talks to, following Freehand 0.1.3 `session.new_config()`: the harness setting wins, then the
 * user's `config.json`. The user's `api_base`, `api_key_env` and `auth` are inherited only for the same provider the user's
 * own config selects (default `openai-responses`), so a harness for another provider never picks up a foreign endpoint. The
 * user's `api_key_env` is inherited only while the resolved `api_base` is the user's own, so a harness pointing at another
 * address never sends the user's key there.
 */
export function resolveFreehandEndpoint(
  config: { provider?: string; apiBase?: string; apiKeyEnv?: string; authMode?: string },
  userConfigJson: Record<string, unknown> = {},
): FreehandEndpointConfig {
  if (config.provider !== undefined && !isProvider(config.provider)) {
    throw adapterError("CONFIG_INVALID", `Freehand provider ${JSON.stringify(config.provider)} is not one of ${FREEHAND_PROVIDERS.join(", ")}.`, false);
  }
  if (config.authMode !== undefined && !isAuthMode(config.authMode)) {
    throw adapterError("CONFIG_INVALID", `Freehand auth mode ${JSON.stringify(config.authMode)} is not one of ${FREEHAND_AUTH_MODES.join(", ")}.`, false);
  }
  // The user's config.json is held to the same rules as a harness override; Freehand reads an empty value as unset.
  const rawUserProvider = isPythonFalsyScalar(userConfigJson.provider) ? undefined : userConfigJson.provider;
  const rawUserAuth = isPythonFalsyScalar(userConfigJson.auth) ? undefined : userConfigJson.auth;
  if (rawUserProvider !== undefined && !isProvider(rawUserProvider)) {
    throw adapterError("CONFIG_INVALID",
      `The Freehand config.json provider ${JSON.stringify(rawUserProvider).slice(0, 64)} is not one of ${FREEHAND_PROVIDERS.join(", ")}.`, false);
  }
  if (rawUserAuth !== undefined && !isAuthMode(rawUserAuth)) {
    throw adapterError("CONFIG_INVALID",
      `The Freehand config.json auth ${JSON.stringify(rawUserAuth).slice(0, 64)} is not one of ${FREEHAND_AUTH_MODES.join(", ")}.`, false);
  }
  const userProvider: FreehandProvider = rawUserProvider ?? DEFAULT_PROVIDER;
  const provider = config.provider ?? userProvider;
  const inherit = provider === userProvider;
  const userApiBase = inherit ? nonEmptyString(userConfigJson.api_base) : undefined;
  const apiBase = nonEmptyString(config.apiBase) ?? userApiBase;
  // The user's key belongs to the user's address: a harness that points the same provider elsewhere never inherits it.
  const sameApiBase = (apiBase === undefined ? undefined : stripTrailingSlashes(apiBase)) ===
    (userApiBase === undefined ? undefined : stripTrailingSlashes(userApiBase));
  const apiKeyEnv = nonEmptyString(config.apiKeyEnv) ?? (inherit && sameApiBase ? nonEmptyString(userConfigJson.api_key_env) : undefined);
  const userAuth = inherit ? rawUserAuth : undefined;
  const endpoint: FreehandEndpointConfig = {
    provider,
    ...(apiBase !== undefined ? { apiBase } : {}),
    ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
    authMode: config.authMode ?? userAuth ?? DEFAULT_AUTH_MODE,
  };
  // A combination the user's config.json contributed to (its provider or its auth) is refused like Freehand's own
  // `connections.validate`; one set wholly by the harness keeps its existing, more specific checks.
  const fromUserConfig = (config.provider === undefined && rawUserProvider !== undefined) || (config.authMode === undefined && userAuth !== undefined);
  const problem = fromUserConfig ? freehandRouteCombinationProblem(endpoint) : undefined;
  if (problem !== undefined) throw adapterError("CONFIG_INVALID", `The Freehand config.json selects an invalid route: ${problem}`, false);
  return endpoint;
}

/** Python falsiness of a scalar setting (`config.get("x") or default`): absent, `null`, `false`, `0` and `""`. */
function isPythonFalsyScalar(value: unknown): boolean {
  return value === undefined || value === null || value === false || value === 0 || value === "";
}

/**
 * Why a provider/auth combination cannot work, following Freehand 0.1.3 (`connections.validate` and the Copilot provider)
 * and the harness schema; undefined when it can. The ChatGPT rules are reported by {@link freehandChatGptRouteProblem}.
 */
export function freehandRouteCombinationProblem(endpoint: FreehandEndpointConfig): string | undefined {
  if (endpoint.provider === "anthropic" && endpoint.authMode === "none") {
    return "Freehand's anthropic provider needs an API key; auth \"none\" is rejected.";
  }
  if (endpoint.provider === "copilot") {
    if (endpoint.authMode !== "auto") return `Freehand's copilot provider uses its own SDK sign-in; auth ${JSON.stringify(endpoint.authMode)} is rejected.`;
    if (endpoint.apiBase !== undefined && stripTrailingSlashes(endpoint.apiBase) !== COPILOT_API_BASE) {
      return "Freehand's copilot provider does not accept a custom api_base.";
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Reading Freehand JSON files
// ---------------------------------------------------------------------------

export type FreehandJsonFile =
  | { kind: "missing" }
  | { kind: "ok"; data: Record<string, unknown> }
  | { kind: "invalid"; reason: string };

/** Reads a Freehand JSON file. The reason of an invalid file never quotes its content (it may hold credentials). */
export async function readFreehandJsonFile(path: string, maxBytes = DEFAULT_MAX_JSON_BYTES): Promise<FreehandJsonFile> {
  let text: string | undefined;
  try {
    text = await readOptionalConfigText(path, maxBytes);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { kind: "invalid", reason: `${path} could not be read (${typeof code === "string" ? code : (error as Error).message}).` };
  }
  if (text === undefined) return { kind: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "invalid", reason: `${path} is not valid JSON.` };
  }
  if (!isRecord(parsed)) return { kind: "invalid", reason: `${path} does not hold a JSON object.` };
  return { kind: "ok", data: parsed };
}

function activeAccount(authData: JsonObject): { subject: string; account: JsonObject } | undefined {
  const subject = nonEmptyString(authData.active);
  const accounts = authData.accounts;
  if (subject === undefined || !isRecord(accounts) || !Object.hasOwn(accounts, subject)) return undefined;
  const account = accounts[subject];
  return isRecord(account) ? { subject, account } : undefined;
}

/** The active account when it is a usable ChatGPT sign-in (a refresh token and plan usage), else undefined. */
function validChatGptLogin(authData: JsonObject): { subject: string; account: JsonObject } | undefined {
  const active = activeAccount(authData);
  return active !== undefined && nonEmptyString(active.account.refresh_token) !== undefined && active.account.plan_usage === true
    ? active : undefined;
}

function hasValidChatGptLogin(authData: JsonObject): boolean {
  return validChatGptLogin(authData) !== undefined;
}

function storedApiKey(authData: JsonObject, name: string): string | undefined {
  const keys = authData.api_keys;
  return isRecord(keys) && Object.hasOwn(keys, name) ? nonEmptyString(keys[name]) : undefined;
}

/** Trailing slashes removed, nothing else: Freehand compares API bases with `str.rstrip("/")`. */
function stripTrailingSlashes(apiBase: string): string {
  return apiBase.replace(/\/+$/, "");
}

function effectiveApiBase(endpoint: FreehandEndpointConfig): string {
  return endpoint.apiBase || FREEHAND_DEFAULT_API_BASE[endpoint.provider];
}

/** True when the run talks to its provider's own public address (never true for `openai-chat`, which has none). */
function usesProviderDefaultBase(endpoint: FreehandEndpointConfig): boolean {
  const fallback = FREEHAND_DEFAULT_API_BASE[endpoint.provider];
  return fallback !== "" && stripTrailingSlashes(effectiveApiBase(endpoint)) === stripTrailingSlashes(fallback);
}

/** OpenAI's own Responses endpoint, the only address a ChatGPT sign-in may ever be sent to (Freehand `agent.plan_signs`). */
function isOfficialOpenAiRoute(endpoint: FreehandEndpointConfig): boolean {
  return endpoint.provider === "openai-responses" && stripTrailingSlashes(effectiveApiBase(endpoint)) === OPENAI_OFFICIAL_API_BASE;
}

/** Why `auth = "chatgpt"` cannot be used with this endpoint, or undefined when it can (or another mode is set). */
export function freehandChatGptRouteProblem(endpoint: FreehandEndpointConfig): string | undefined {
  if (endpoint.authMode !== "chatgpt") return undefined;
  if (endpoint.provider !== "openai-responses") {
    return `Freehand auth "chatgpt" needs provider openai-responses, but the harness uses ${endpoint.provider}.`;
  }
  if (!isOfficialOpenAiRoute(endpoint)) {
    return `Freehand auth "chatgpt" only works with ${OPENAI_OFFICIAL_API_BASE}; another api_base would receive the ChatGPT token.`;
  }
  return undefined;
}

type AuthRoute =
  /** `subject`: the active account the route was selected for; the lease is pinned to it. */
  | { route: "chatgpt"; subject: string; account: JsonObject }
  | { route: "api_key"; keyEnv: string; value: string | undefined }
  /**
   * A custom address (gateway, local server) with no key named for it under `auth = "auto"`: the run gets no key at all, so a
   * default provider key (`OPENAI_API_KEY`) is never sent to another endpoint.
   */
  | { route: "keyless"; keyEnv: string; value: undefined }
  | { route: "none" }
  | { route: "missing_login"; keyEnv: string }
  | { route: "invalid"; reason: string };

function effectiveKeyEnv(endpoint: FreehandEndpointConfig): string {
  return endpoint.apiKeyEnv || FREEHAND_DEFAULT_API_KEY_ENV[endpoint.provider];
}

function lookupKey(env: NodeJS.ProcessEnv, authData: JsonObject, name: string): string | undefined {
  return nonEmptyString(env[name]) ?? storedApiKey(authData, name);
}

/**
 * Which credential a run uses, following Freehand 0.1.3 (`agent.plan_signs` and `session.credentials_problem`); the same
 * decision serves the offline check and the lease. A key named explicitly (`api_key_env`) is the only key ever checked or
 * staged, so a run never receives `OPENAI_API_KEY` while its config asks for another variable.
 */
function selectAuthRoute(endpoint: FreehandEndpointConfig, authData: JsonObject, env: NodeJS.ProcessEnv): AuthRoute {
  const problem = freehandChatGptRouteProblem(endpoint);
  if (problem !== undefined) return { route: "invalid", reason: problem };
  if (endpoint.authMode === "none") return { route: "none" };
  const keyEnv = effectiveKeyEnv(endpoint);
  const explicitKeyEnv = nonEmptyString(endpoint.apiKeyEnv);
  if (isOfficialOpenAiRoute(endpoint) && (endpoint.authMode === "auto" || endpoint.authMode === "chatgpt")) {
    const login = validChatGptLogin(authData);
    if (endpoint.authMode === "chatgpt") return login !== undefined ? { route: "chatgpt", ...login } : { route: "missing_login", keyEnv };
    // auto: an explicitly named non-default key wins, then the ChatGPT login, then the run's (possibly custom) key.
    if (explicitKeyEnv !== undefined && explicitKeyEnv !== DEFAULT_OPENAI_KEY_ENV) {
      const explicit = lookupKey(env, authData, explicitKeyEnv);
      if (explicit !== undefined) return { route: "api_key", keyEnv: explicitKeyEnv, value: explicit };
    }
    if (login !== undefined) return { route: "chatgpt", ...login };
    const fallback = lookupKey(env, authData, keyEnv);
    return fallback !== undefined ? { route: "api_key", keyEnv, value: fallback } : { route: "missing_login", keyEnv };
  }
  if (!usesProviderDefaultBase(endpoint)) {
    // A custom address only ever receives a key named for it (`api_key_env`). Without one, a provider or auth mode that needs a
    // key is refused, and `auth = "auto"` runs keyless (a local server or gateway): a default key is never looked up.
    if (explicitKeyEnv !== undefined) return { route: "api_key", keyEnv: explicitKeyEnv, value: lookupKey(env, authData, explicitKeyEnv) };
    if (endpoint.authMode === "api_key" || endpoint.provider === "anthropic") {
      return {
        route: "invalid",
        reason: "A custom api_base requires api_key_env for this provider or auth_mode; default provider keys are never sent to another endpoint.",
      };
    }
    return { route: "keyless", keyEnv, value: undefined };
  }
  return { route: "api_key", keyEnv, value: lookupKey(env, authData, keyEnv) };
}

// ---------------------------------------------------------------------------
// Offline credential check (probe)
// ---------------------------------------------------------------------------

function expandHome(path: string, home: string): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

/** Where Freehand looks for Google Application Default Credentials (`auth.google_credentials_file`). */
function googleCredentialsPath(env: NodeJS.ProcessEnv, homeDir: string | undefined, platform: NodeJS.Platform): string {
  const home = homeDir ?? homedir();
  const explicit = nonEmptyString(env.GOOGLE_APPLICATION_CREDENTIALS);
  if (explicit !== undefined) return expandHome(explicit, home);
  if (platform === "win32") return join(env.APPDATA ?? join(home, "AppData", "Roaming"), "gcloud", "application_default_credentials.json");
  const configured = nonEmptyString(env.CLOUDSDK_CONFIG);
  const root = configured !== undefined ? expandHome(configured, home) : join(home, ".config", "gcloud");
  return join(root, GOOGLE_ADC_FILE);
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The absolute path of the Google Application Default Credentials file a run would use, when it exists. A worker runs with a
 * synthetic `HOME`, so the host's `~/.config/gcloud` (or `$CLOUDSDK_CONFIG`) file is handed to it explicitly through
 * `GOOGLE_APPLICATION_CREDENTIALS`.
 */
export function resolveGoogleAdcFile(env: NodeJS.ProcessEnv, homeDir?: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const path = resolve(googleCredentialsPath(env, homeDir, platform));
  return isRegularFile(path) ? path : undefined;
}

/** True when a Copilot run has offline evidence of both a token the worker inherits and the Copilot SDK interpreter. */
function copilotReadyOffline(env: NodeJS.ProcessEnv): boolean {
  const hasToken = COPILOT_TOKEN_ENV.some((name) => nonEmptyString(env[name]) !== undefined);
  const python = nonEmptyString(env[COPILOT_PYTHON_ENV]);
  return hasToken && python !== undefined && isAbsolute(python) && resolveBinary(python) !== undefined;
}

/**
 * Whether a run would find credentials, judged from files and environment alone. It never touches the network, never runs a
 * token refresh and never writes `auth.json`. An expired ChatGPT access token counts as ready only when the host can refresh
 * it, which needs the Python interpreter of the Freehand launcher (`binaryPath`).
 */
export async function inspectFreehandAuthOffline(opts: {
  endpoint: FreehandEndpointConfig;
  realFreehandHome: string;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  /** The Freehand launcher; when given, a ChatGPT token that needs a refresh also needs its Python interpreter. */
  binaryPath?: string;
}): Promise<FreehandOfflineAuthResult> {
  const { endpoint, realFreehandHome, env } = opts;
  if (endpoint.provider === "openai-chat" && !endpoint.apiBase) {
    return { status: "unauthenticated", note: "Freehand openai-chat requires api_base (for example https://api.deepseek.com/v1)." };
  }
  const chatGptProblem = freehandChatGptRouteProblem(endpoint);
  if (chatGptProblem !== undefined) return { status: "unauthenticated", note: chatGptProblem };
  if (endpoint.authMode === "none") {
    return endpoint.provider === "anthropic"
      ? { status: "unauthenticated", note: "Freehand's anthropic provider needs an API key; auth \"none\" is rejected." }
      : { status: "ready" };
  }
  if (endpoint.authMode === "google") {
    // The credentials file can be seen offline (and is handed to the worker by path), but whether the optional google-auth
    // package works cannot.
    return resolveGoogleAdcFile(env, opts.homeDir, opts.platform ?? process.platform) !== undefined
      ? { status: "unknown", note: "Google application default credentials were found (a worker receives them through GOOGLE_APPLICATION_CREDENTIALS); Freehand verifies them (and its google-auth package) at run time." }
      : { status: "unauthenticated", note: "Google application default credentials were not found; run `gcloud auth application-default login`." };
  }
  if (endpoint.provider === "copilot") {
    if (copilotReadyOffline(env)) return { status: "ready" };
    return {
      status: "unknown",
      note: "Copilot readiness cannot be confirmed offline: a worker runs with a private HOME, so it needs COPILOT_GITHUB_TOKEN " +
        `(or GH_TOKEN / GITHUB_TOKEN) and the Copilot SDK interpreter in ${COPILOT_PYTHON_ENV}; a host \`freehand login copilot\` ` +
        "sign-in alone may not reach it.",
    };
  }
  const file = await readFreehandJsonFile(join(realFreehandHome, "auth.json"));
  if (file.kind === "invalid") return { status: "unknown", note: `Freehand credentials could not be checked: ${file.reason}` };
  const authData: JsonObject = file.kind === "ok" ? file.data : {};
  const selected = selectAuthRoute(endpoint, authData, env);
  // Only a route that could have used the ChatGPT sign-in states that it does not.
  const ready: FreehandOfflineAuthResult = isOfficialOpenAiRoute(endpoint) ? { status: "ready", usesChatGptOAuth: false } : { status: "ready" };
  switch (selected.route) {
    case "invalid":
      return { status: "unauthenticated", note: selected.reason };
    case "chatgpt": {
      const needsRefresh = nonEmptyString(selected.account.access_token) === undefined ||
        remainingSeconds(selected.account, Date.now()) < DEFAULT_MIN_REMAINING_SEC;
      if (needsRefresh && opts.binaryPath !== undefined && (await resolveShebangPython(opts.binaryPath, env)) === undefined) {
        return {
          status: "unknown",
          usesChatGptOAuth: true,
          note: "The ChatGPT access token needs a refresh before the next job, but the Python interpreter of the Freehand launcher " +
            "could not be determined from its shebang, so the host cannot refresh it.",
        };
      }
      return { status: "ready", usesChatGptOAuth: true };
    }
    case "none":
      return ready;
    case "keyless":
      // A keyless gateway: nothing to check, and no default key is staged for it.
      return ready;
    case "api_key":
      return selected.value !== undefined
        ? ready
        : { status: "unauthenticated", note: `${selected.keyEnv} is not set and no stored key was found; set it or run \`freehand login\`.` };
    case "missing_login":
      return endpoint.authMode === "chatgpt"
        ? { status: "unauthenticated", note: "Run `freehand login` to sign in with ChatGPT." }
        : { status: "unauthenticated", note: `No ChatGPT login or ${selected.keyEnv} was found; run \`freehand login\`.` };
  }
}

// ---------------------------------------------------------------------------
// Freehand's Python interpreter
// ---------------------------------------------------------------------------

/** The first line of a `#!` script (without `#!`), reading at most {@link SHEBANG_READ_BYTES} bytes; undefined otherwise. */
function readShebangLine(path: string): string | undefined {
  let head: string;
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(SHEBANG_READ_BYTES);
      const bytesRead = readSync(fd, buffer, 0, SHEBANG_READ_BYTES, 0);
      head = buffer.toString("latin1", 0, bytesRead);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  if (!head.startsWith("#!")) return undefined;
  return head.slice(2).split(/\r?\n/, 1)[0] ?? "";
}

/**
 * The interpreter a `#!` script runs under, as an existing executable path (not canonicalized), or undefined for a native
 * binary, an unreadable file or an unresolvable interpreter. An `#!/usr/bin/env [-S] [-i] [options] [NAME=VALUE ...] prog`
 * line is parsed as POSIX `env` does: an inline `PATH=...` assignment (or `-i`, which clears PATH) decides where `prog` is
 * searched, otherwise `env.PATH` (the job environment), falling back to this process's PATH. Nothing is executed.
 */
export function resolveShebangInterpreter(binaryPath: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const line = readShebangLine(binaryPath);
  if (line === undefined) return undefined;
  const tokens = line.trim().split(/\s+/).filter(Boolean);
  const program = tokens[0];
  if (program === undefined || !isAbsolute(program)) return undefined;
  const inheritedPath = env.PATH ?? process.env.PATH ?? "";
  if (basename(program) !== "env") return resolveBinary(program, { pathEnv: inheritedPath });
  const parsed = parseEnvShebang(tokens.slice(1));
  if (parsed === undefined) return undefined;
  const pathEnv = parsed.pathOverride ?? (parsed.clearsEnvironment ? DEFAULT_EXEC_PATH : inheritedPath);
  if (parsed.name.includes("/")) return isAbsolute(parsed.name) ? resolveBinary(parsed.name, { pathEnv }) : undefined;
  return resolveBinary(parsed.name, { pathEnv });
}

/**
 * The Python interpreter a stock Freehand launcher script runs under, read from its shebang (see
 * {@link resolveShebangInterpreter}). The result is an existing executable named `python*`; anything else (a shell wrapper,
 * a missing interpreter, a native binary) is `undefined`, so nothing untrusted is ever executed.
 */
export async function resolveShebangPython(binaryPath: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const interpreter = resolveShebangInterpreter(binaryPath, env);
  return interpreter !== undefined && PYTHON_INTERPRETER_NAME.test(basename(interpreter)) ? interpreter : undefined;
}

/**
 * The program an `env` shebang runs, plus the `PATH` it is searched on: options (with their values) are skipped, `-S`
 * splits its attached string into further tokens, `NAME=VALUE` assignments are skipped except that `PATH=` is honored, and
 * `-i` / `--ignore-environment` / `-` clear the inherited environment.
 */
function parseEnvShebang(initial: readonly string[]): { name: string; pathOverride?: string; clearsEnvironment: boolean } | undefined {
  const tokens = [...initial];
  let pathOverride: string | undefined;
  let clearsEnvironment = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") {
      const name = tokens[index + 1];
      return name === undefined ? undefined : { name, ...(pathOverride !== undefined ? { pathOverride } : {}), clearsEnvironment };
    }
    if (ENV_OPTIONS_WITH_VALUE.has(token)) {
      index += 1;
      continue;
    }
    if (token === "-" || token === "-i" || token === "--ignore-environment") {
      clearsEnvironment = true;
      continue;
    }
    // `-S<string>` / `--split-string=<string>`: the attached string holds further tokens.
    const split = token.startsWith("--split-string=") ? token.slice("--split-string=".length)
      : token.startsWith("-S") && token.length > 2 ? token.slice(2) : undefined;
    if (split !== undefined) {
      tokens.splice(index + 1, 0, ...split.split(/\s+/).filter(Boolean));
      continue;
    }
    // `-S`, `-0` and other options; an attached value (`-uNAME`, `--unset=NAME`) is part of the token.
    if (token.startsWith("-")) continue;
    if (ENV_ASSIGNMENT.test(token)) {
      if (token.startsWith("PATH=")) pathOverride = token.slice("PATH=".length);
      continue;
    }
    return { name: token, ...(pathOverride !== undefined ? { pathOverride } : {}), clearsEnvironment };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Per-home serialization
// ---------------------------------------------------------------------------

const homeLocks = new Map<string, Promise<void>>();

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Runs `task` after every earlier task for the same real Freehand home has finished (refreshes rotate the refresh token). */
async function withHomeLock<T>(realFreehandHome: string, signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
  // Canonical, so two spellings of the same home (a symlink, a trailing slash) share one queue.
  const key = canonicalPath(realFreehandHome);
  const previous = homeLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const tail = previous.then(() => gate);
  homeLocks.set(key, tail);
  try {
    await previous;
    signal?.throwIfAborted();
    return await task();
  } finally {
    release();
    if (homeLocks.get(key) === tail) homeLocks.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Lease preparation
// ---------------------------------------------------------------------------

export type FreehandRefreshRunner = (
  pythonPath: string, realFreehandHome: string, env: NodeJS.ProcessEnv,
) => Promise<{ ok: boolean; stderr: string }>;

/**
 * Runs Freehand's own refresh under its launcher interpreter in isolated mode (`-I`). A user-site install
 * (`pip install --user`) is invisible there, so a `ModuleNotFoundError` for `freehand` retries once with `-E` (environment
 * variables such as PYTHONPATH still ignored, the user site allowed). The clean `env` is the same either way. The wait is
 * longer than Freehand's own 60 s request timeout, so a refresh that reached the auth server is never cut before it saves.
 */
const defaultRefreshRunner: FreehandRefreshRunner = async (pythonPath, _realFreehandHome, env) => {
  const run = async (isolation: "-I" | "-E") => {
    const output = await execProbe(pythonPath, [isolation, "-c", REFRESH_PYTHON_CODE], REFRESH_TIMEOUT_MS, { env });
    return { ok: output.ok, timedOut: output.timedOut, stderr: output.timedOut ? REFRESH_TIMEOUT_MARKER : output.stderr };
  };
  const isolated = await run("-I");
  if (isolated.ok || isolated.timedOut || !FREEHAND_MODULE_MISSING.test(isolated.stderr)) return { ok: isolated.ok, stderr: isolated.stderr };
  const userSite = await run("-E");
  return { ok: userSite.ok, stderr: userSite.stderr };
};

function refreshEnv(realFreehandHome: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { FREEHAND_HOME: realFreehandHome };
  for (const name of REFRESH_PROXY_AND_CA_ENV) {
    const value = env[name];
    if (value !== undefined) result[name] = value;
  }
  return result;
}

function remainingSeconds(account: JsonObject, nowMs: number): number {
  const expiresAt = Number(account.expires_at ?? 0);
  return (Number.isFinite(expiresAt) ? expiresAt : 0) - nowMs / 1000;
}

async function readAuthData(realFreehandHome: string): Promise<JsonObject | undefined> {
  const file = await readFreehandJsonFile(join(realFreehandHome, "auth.json"));
  return file.kind === "ok" ? file.data : undefined;
}

/**
 * The account fields a worker may receive, from an explicit allowlist: scalars, plus `scopes` as a bounded list of strings.
 * The real refresh token, `id_token` and any field this adapter does not know are never copied.
 */
function safeAccountFields(account: JsonObject): JsonObject {
  const fields: JsonObject = {};
  for (const name of LEASE_ACCOUNT_FIELDS) {
    if (!Object.hasOwn(account, name)) continue;
    const value = account[name];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      fields[name] = value;
    } else if (name === "scopes" && Array.isArray(value)) {
      fields[name] = value
        .filter((scope): scope is string => typeof scope === "string" && scope.length <= MAX_SCOPE_CHARS)
        .slice(0, MAX_SCOPE_ENTRIES);
    }
  }
  return fields;
}

/** The job's sentinel refresh token: deterministic per job, so rebuilding an invocation reports no new secret. */
function leaseSentinel(seed: string): string {
  return `${SENTINEL_PREFIX}${createHash("sha256").update(seed).digest("hex").slice(0, SENTINEL_HEX_CHARS)}`;
}

/** `NO_PROXY`-style list with the lease hosts appended, so no proxy ever sees the disabled refresh request. */
function withLeaseNoProxy(existing: string | undefined): string {
  const entries = (existing ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  return [...new Set([...entries, ...LEASE_NO_PROXY_HOSTS])].join(",");
}

/** Every credential-looking string of a job `auth.json`, for redaction. */
export function collectFreehandSecrets(authJson: Record<string, unknown>): string[] {
  const found = new Set<string>();
  const accounts = authJson.accounts;
  if (isRecord(accounts)) {
    for (const account of Object.values(accounts)) {
      if (!isRecord(account)) continue;
      for (const [name, value] of Object.entries(account)) {
        if (CREDENTIAL_FIELD.test(name) && !NON_SECRET_CREDENTIAL_FIELDS.has(name) && typeof value === "string" && value !== "") {
          found.add(value);
        }
      }
    }
  }
  const keys = authJson.api_keys;
  if (isRecord(keys)) {
    for (const value of Object.values(keys)) if (typeof value === "string" && value !== "") found.add(value);
  }
  return [...found];
}

function emptyAuthJson(): JsonObject {
  return { active: null, accounts: {}, api_keys: {} };
}

/**
 * A fixed, safe description of a failed host refresh. The helper's stderr is only classified, never quoted: it runs before
 * the job's file secrets are registered for redaction, so echoing it could leak a token.
 */
function refreshFailureNote(stderr: string): string {
  if (stderr.includes(PYTHON_UNKNOWN_MARKER)) return "the Python interpreter of the Freehand launcher could not be determined";
  if (stderr.includes(REFRESH_TIMEOUT_MARKER)) return "the refresh timed out";
  if (stderr.includes(REFRESH_LOCK_BUSY_MARKER)) return `another Freehand process held the auth lock for more than ${REFRESH_LOCK_WAIT_SEC} s`;
  if (/NeedLogin|no longer valid|not signed in/i.test(stderr)) return "the ChatGPT sign-in is no longer valid";
  const http = /token refresh failed \(HTTP (\d{3})\b/.exec(stderr);
  if (http) return `the auth server refused the refresh (HTTP ${http[1]})`;
  const network = /token refresh failed \(([A-Za-z]+)\)/.exec(stderr);
  if (network && REFRESH_NETWORK_ERRORS.has(network[1]!)) return `the auth server could not be reached (${network[1]})`;
  if (/ModuleNotFoundError/.test(stderr)) return "the Freehand Python package could not be imported by its launcher interpreter";
  return "the refresh helper failed";
}

async function prepareChatGptLease(opts: {
  realFreehandHome: string; binaryPath: string; env: NodeJS.ProcessEnv; minRemainingSec: number;
  refreshRunner: FreehandRefreshRunner; signal?: AbortSignal; leaseSeed?: string;
  /** The job's expected runtime budget (seconds); a lease that cannot cover it adds a warning. */
  expectedRunSec?: number;
  /** The active account the ChatGPT route was selected for; the lease never leases or refreshes another one. */
  expectedSubject: string;
}): Promise<PreparedFreehandCredentials> {
  const { realFreehandHome, binaryPath, env, minRemainingSec, refreshRunner, expectedSubject } = opts;
  const loginRequired = (detail: string) => adapterError("AUTH_REQUIRED", `${detail} Run \`freehand login\` to sign in with ChatGPT again.`, false);
  return withHomeLock(realFreehandHome, opts.signal, async () => {
    const warnings: string[] = [];
    const initial = await readAuthData(realFreehandHome);
    let active = initial === undefined ? undefined : activeAccount(initial);
    if (initial === undefined || active === undefined || !hasValidChatGptLogin(initial)) {
      throw loginRequired("No usable ChatGPT login was found in the Freehand home.");
    }
    // Checked under the per-home lock, before any lease or refresh: the account may have switched while this job waited.
    if (active.subject !== expectedSubject) {
      throw loginRequired("The active ChatGPT account changed while the job waited for its credential lease.");
    }
    if (!nonEmptyString(active.account.access_token) || remainingSeconds(active.account, Date.now()) < minRemainingSec) {
      const python = await resolveShebangPython(binaryPath, env);
      const refresh = python === undefined
        ? { ok: false, stderr: PYTHON_UNKNOWN_MARKER }
        : await refreshRunner(python, realFreehandHome, refreshEnv(realFreehandHome, env));
      opts.signal?.throwIfAborted();
      const note = refreshFailureNote(refresh.stderr);
      const reread = await readAuthData(realFreehandHome);
      const rereadActive = reread === undefined ? undefined : activeAccount(reread);
      if (reread === undefined || rereadActive === undefined || !hasValidChatGptLogin(reread)) {
        throw loginRequired(refresh.ok
          ? "The ChatGPT sign-in disappeared from the Freehand home during the token refresh."
          : `The ChatGPT sign-in is no longer usable after a failed token refresh (${note}).`);
      }
      if (rereadActive.subject !== expectedSubject) {
        throw loginRequired("The active ChatGPT account changed during the token refresh.");
      }
      active = rereadActive;
      if (!nonEmptyString(active.account.access_token)) {
        throw loginRequired(`The ChatGPT access token could not be refreshed (${refresh.ok ? "no access token was saved" : note}).`);
      }
      if (!refresh.ok) {
        const remaining = remainingSeconds(active.account, Date.now());
        if (remaining >= MIN_USABLE_REMAINING_SEC) {
          warnings.push(`Refreshing the ChatGPT access token failed (${note}); using the current token, which is valid for about ${Math.floor(remaining / 60)} more minutes.`);
        }
      }
    }
    // Checked on every path, a successful refresh included: a worker cannot refresh, so it needs a token that outlives startup.
    const remainingSec = remainingSeconds(active.account, Date.now());
    if (remainingSec < MIN_USABLE_REMAINING_SEC) {
      throw loginRequired(`The ChatGPT access token expires in less than ${MIN_USABLE_REMAINING_SEC / 60} minutes and could not be refreshed.`);
    }
    if (opts.expectedRunSec !== undefined && remainingSec - FREEHAND_REFRESH_THRESHOLD_SEC < opts.expectedRunSec) {
      const coveredMinutes = Math.max(0, Math.floor((remainingSec - FREEHAND_REFRESH_THRESHOLD_SEC) / 60));
      warnings.push(`The leased ChatGPT access token covers about ${coveredMinutes} minutes before Freehand's refresh threshold, ` +
        `shorter than the ~${Math.ceil(opts.expectedRunSec / 60)} minute job budget; a worker cannot refresh it, so a run that ` +
        "lasts longer may fail with a token refresh error.");
    }
    const accessToken = active.account.access_token as string;
    const sentinel = leaseSentinel(opts.leaseSeed ?? canonicalPath(realFreehandHome));
    const authJson: JsonObject = {
      active: active.subject,
      accounts: { [active.subject]: { ...safeAccountFields(active.account), refresh_token: sentinel } },
      api_keys: {},
    };
    const expiresAtMs = Number(active.account.expires_at ?? 0) * 1000;
    return {
      authJson,
      secrets: [...new Set([accessToken, sentinel, ...collectFreehandSecrets(authJson)])],
      envOverrides: {
        FREEHAND_AUTH_BASE: FREEHAND_UNROUTABLE_AUTH_BASE,
        NO_PROXY: withLeaseNoProxy(env.NO_PROXY),
        no_proxy: withLeaseNoProxy(env.no_proxy),
      },
      usesChatGptOAuth: true,
      ...(Number.isFinite(expiresAtMs) && expiresAtMs > 0 ? { leaseExpiresAtMs: expiresAtMs } : {}),
      warnings,
    };
  });
}

/**
 * Builds the credentials one worker run may see. A ChatGPT OAuth run gets a host-refreshed access token and a sentinel
 * refresh token; an API-key run gets only the single key its endpoint names; other auth modes get an empty `auth.json`.
 * Throws `AUTH_REQUIRED` (message redacted) when the needed credential is missing.
 */
export async function prepareFreehandCredentials(opts: {
  endpoint: FreehandEndpointConfig;
  realFreehandHome: string;
  binaryPath: string;
  env: NodeJS.ProcessEnv;
  minRemainingSec?: number;
  refreshRunner?: FreehandRefreshRunner;
  signal?: AbortSignal;
  /** Seed of the deterministic sentinel refresh token (the job directory); defaults to the canonical Freehand home. */
  leaseSeed?: string;
  /** The host home used to find Google ADC (defaults to the OS home). */
  homeDir?: string;
  /**
   * The job's expected runtime budget (seconds). Unless `minRemainingSec` is given, a ChatGPT token is refreshed when it
   * would not cover the budget plus a startup margin (bounded to what a fresh 3600 s token can give).
   */
  expectedRunSec?: number;
}): Promise<PreparedFreehandCredentials> {
  const { endpoint, realFreehandHome, env } = opts;
  const expectedRunSec = opts.expectedRunSec !== undefined && Number.isFinite(opts.expectedRunSec) && opts.expectedRunSec > 0
    ? opts.expectedRunSec : undefined;
  const minRemainingSec = opts.minRemainingSec ?? Math.min(MAX_LEASE_MIN_REMAINING_SEC,
    Math.max(DEFAULT_MIN_REMAINING_SEC, Math.ceil((expectedRunSec ?? 0) + MIN_USABLE_REMAINING_SEC)));
  const chatGptProblem = freehandChatGptRouteProblem(endpoint);
  if (chatGptProblem !== undefined) throw adapterError("CONFIG_INVALID", chatGptProblem, false);
  if (endpoint.authMode === "google") {
    // The worker's HOME is synthetic, so the host's ADC file (found via HOME or CLOUDSDK_CONFIG) is named by absolute path.
    const adcFile = resolveGoogleAdcFile(env, opts.homeDir);
    return {
      authJson: emptyAuthJson(), secrets: [], usesChatGptOAuth: false, warnings: [],
      envOverrides: adcFile !== undefined ? { GOOGLE_APPLICATION_CREDENTIALS: adcFile } : {},
    };
  }
  if (endpoint.authMode === "none" || endpoint.provider === "copilot") {
    return { authJson: emptyAuthJson(), secrets: [], envOverrides: {}, usesChatGptOAuth: false, warnings: [] };
  }
  const file = await readFreehandJsonFile(join(realFreehandHome, "auth.json"));
  if (file.kind === "invalid") {
    throw adapterError("AUTH_REQUIRED", `Freehand credentials could not be read: ${file.reason}`, false);
  }
  const selected = selectAuthRoute(endpoint, file.kind === "ok" ? file.data : {}, env);
  const withKey = (keyEnv: string, value: string | undefined): PreparedFreehandCredentials => ({
    authJson: value === undefined ? emptyAuthJson() : { active: null, accounts: {}, api_keys: { [keyEnv]: value } },
    secrets: value === undefined ? [] : [value],
    envOverrides: {},
    usesChatGptOAuth: false,
    warnings: [],
  });
  switch (selected.route) {
    case "invalid":
      throw adapterError("CONFIG_INVALID", selected.reason, false);
    case "chatgpt":
      return prepareChatGptLease({
        realFreehandHome, binaryPath: opts.binaryPath, env, minRemainingSec,
        refreshRunner: opts.refreshRunner ?? defaultRefreshRunner, ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.leaseSeed !== undefined ? { leaseSeed: opts.leaseSeed } : {}),
        ...(expectedRunSec !== undefined ? { expectedRunSec } : {}),
        expectedSubject: selected.subject,
      });
    case "missing_login":
      throw adapterError("AUTH_REQUIRED", endpoint.authMode === "chatgpt"
        ? "No usable ChatGPT login was found in the Freehand home. Run `freehand login` to sign in with ChatGPT."
        : `No ChatGPT login or ${selected.keyEnv} was found. Run \`freehand login\` or set ${selected.keyEnv}.`, false);
    case "none":
      return withKey("", undefined);
    case "keyless":
      // A gateway or local server may need no key at all; the run's own key is staged only when there is one.
      return withKey(selected.keyEnv, selected.value);
    case "api_key":
      if (selected.value === undefined) {
        throw adapterError("AUTH_REQUIRED", `${selected.keyEnv} is not set and no stored key was found. Set it or run \`freehand login\`.`, false);
      }
      return withKey(selected.keyEnv, selected.value);
  }
}

/**
 * Copies the host's `copilot-status.json` (display metadata only: `authenticated` and `login`; Freehand keeps Copilot
 * credentials in the SDK's own store) into the job's Freehand home, so Freehand's Copilot readiness check sees the same
 * status. Copied only when it is a regular file (never a symbolic link) of at most 64 KiB; returns whether it was copied.
 */
export async function stageCopilotStatus(realFreehandHome: string, jobFreehandHome: string): Promise<boolean> {
  const source = join(realFreehandHome, COPILOT_STATUS_FILE);
  try {
    const info = await lstat(source);
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_COPILOT_STATUS_BYTES) return false;
    const text = await readOptionalConfigText(source, MAX_COPILOT_STATUS_BYTES);
    if (text === undefined) return false;
    await writePrivateFile(jobFreehandHome, COPILOT_STATUS_FILE, text);
    return true;
  } catch {
    return false;
  }
}

/** Writes the job-local `auth.json` with owner-only permissions and returns its path. */
export function writeJobAuthJson(jobFreehandHome: string, authJson: Record<string, unknown>): Promise<string> {
  return writePrivateFile(jobFreehandHome, "auth.json", `${JSON.stringify(authJson)}\n`);
}
