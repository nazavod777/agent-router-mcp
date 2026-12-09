/**
 * Windows WSL2 bridge for the Freehand CLI (Stage 3 of the cross-OS native support).
 *
 * Freehand needs POSIX `bash`, so on Windows it runs inside a WSL2 distribution. This module is the Windows half of that
 * bridge and has two parts:
 *
 * 1. A bounded, offline diagnostic (`probeWslFreehand`): `wsl.exe -l -v` picks a WSL**2** distribution (WSL1 is never used),
 *    then ONE script run inside it reports the Freehand install and version, offline credential readiness and the Linux
 *    sandbox that is really available there (a `bwrap` functional self-test first, Landlock ABI >= 3 plus seccomp second). It
 *    never prints a secret, and a timeout, a spawn failure or malformed output reports the sandbox as unavailable.
 * 2. A safe invocation builder (`buildFreehandWslInvocation`): `wsl.exe -d <distro> --exec python3 -I -S -B -c <bootstrap>`.
 *    `--exec` makes `wsl.exe` exec `python3` directly instead of handing the command to the user's `$SHELL -c` (which
 *    would expand `$1` and other shell syntax inside the supervisor).
 *    Nothing sensitive is ever on the `wsl.exe` command line or in `WSLENV`: the framed stdin carries one JSON bootstrap
 *    line (supervisor, managed Freehand arguments, endpoint, MCP definitions, the lease seed) followed by the raw prompt. The supervisor
 *    runs inside WSL, stages the credentials from the distribution's own `~/.freehand` into a private job home on a local
 *    Linux filesystem of the distribution (never `/mnt/c`, 9p, drvfs or a network/FUSE mount), launches Freehand in its own
 *    session (inside `bwrap` or Landlock for a readonly run), forwards termination, and removes the job home on every exit
 *    path. Every supervisor failure exits 125 and prints one line to stderr whose prefix names its class:
 *    `agrmcp-wsl-sandbox:` (sandbox setup or launch), `agrmcp-wsl-auth:` (missing or expired credentials) or
 *    `agrmcp-wsl-config:` (bootstrap, working directory or configuration).
 *
 * Known limits (also reported as invocation warnings): the Windows drives (`/mnt/*`) stay readable inside a readonly WSL2
 * sandbox, and google / copilot authentication is not bridged.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { win32 } from "node:path";
import {
  FREEHAND_AUTH_MODES,
  FREEHAND_DEFAULT_API_BASE,
  FREEHAND_DEFAULT_API_KEY_ENV,
  FREEHAND_PROVIDERS,
  freehandChatGptRouteProblem,
  freehandRouteCombinationProblem,
  type FreehandEndpointConfig,
} from "./freehand-credentials.js";
import { oneLine, sandboxUnavailable, type FreehandSandboxProbeResult } from "./freehand-sandbox.js";
import { adapterError } from "./probe-utils.js";

export const WSL_BINARY = "wsl.exe";

/** An absolute system executable, so CreateProcess never searches the job cwd or PATH for wsl.exe. */
export function resolveSystemWslBinary(env?: NodeJS.ProcessEnv): string {
  const root = Object.entries(env ?? process.env).find(([name]) => name.toUpperCase() === "SYSTEMROOT")?.[1];
  const systemRoot = root && /^[A-Za-z]:[\\/]/.test(root) && !/[\u0000\r\n]/.test(root) ? root : "C:\\Windows";
  return win32.join(systemRoot, "System32", WSL_BINARY);
}

/** Start-of-line prefix of a sandbox setup or launch failure (mapped to `SANDBOX_UNAVAILABLE`). */
export const WSL_SANDBOX_STDERR_PREFIX = "agrmcp-wsl-sandbox:";
/** Start-of-line prefix of a missing or expired credential inside the distribution (mapped to `AUTH_REQUIRED`). */
export const WSL_AUTH_STDERR_PREFIX = "agrmcp-wsl-auth:";
/** Start-of-line prefix of a bad bootstrap, working directory or configuration (mapped to `CONFIG_INVALID`). */
export const WSL_CONFIG_STDERR_PREFIX = "agrmcp-wsl-config:";
/** The sandbox prefix; kept for callers that only care about sandbox failures. */
export const WSL_STDERR_PREFIX = WSL_SANDBOX_STDERR_PREFIX;
/** `wsl.exe` option that execs the command directly, without the user's login shell (`--` would run `$SHELL -c`). */
const WSL_EXEC_OPTION = "--exec";
/** The exit code of every supervisor or sandbox failure. */
export const WSL_LAUNCHER_EXIT_CODE = 125;

const MIN_FREEHAND_VERSION = "0.1.3";
const WSL_LIST_ARGS = ["-l", "-v"];
const DEFAULT_PROBE_TIMEOUT_MS = 5000;
/** The in-distribution probe starts a distribution, Python, `freehand --version` and a sandbox self-test. */
const MIN_PROBE_SCRIPT_TIMEOUT_MS = 20_000;
const PROBE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_PROBE_CACHE_ENTRIES = 64;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_UTF16_SNIFF_BYTES = 512;
const UTF16_SIGNAL_RATIO = 0.3;
const PROBE_MARKER = "AGRMCP_WSL_PROBE ";
const SUPERVISOR_FRAME_VERSION = 1;
/** Only the bootstrap, not the supervisor, travels on the Windows command line. */
const MAX_BOOTSTRAP_LOADER_CHARS = 1000;
const LEASE_MIN_REMAINING_SEC = 1800;
const LEASE_MAX_REMAINING_SEC = 3300;
const LEASE_STARTUP_BUFFER_SEC = 360;
const CUSTOM_API_KEY_ENV_REQUIRED = "A custom Freehand api_base requires an explicit api_key_env for this provider or auth mode.";
const MAX_DISTRO_NAME_CHARS = 128;
const MAX_ARG_CHARS = 32 * 1024;
const MAX_ARGS = 256;
const LEASE_SEED_LABEL = "agrmcp-wsl-lease";
const JOB_NAME_PREFIX = "agrmcp-fh-wsl-";
const JOB_NAME_HASH_CHARS = 12;
/** Helper distributions that never host Freehand; skipped unless explicitly preferred. */
const HELPER_DISTRO = /^(?:docker-desktop(?:-data)?|rancher-desktop(?:-data)?|podman-machine-default)$/i;
/** Localized spellings of the `Running` state (`wsl -l -v` prints it in the Windows display language). */
const RUNNING_STATES: ReadonlySet<string> = new Set([
  "running", "выполняется", "en cours d'exécution", "läuft", "en ejecución", "in esecuzione", "em execução",
  "正在运行", "運行中", "実行中", "실행 중", "uruchomiona", "çalışıyor",
]);
export const FREEHAND_WSL_UNSANDBOXED_WRITE_WARNING =
  "Microsoft Freehand write mode runs inside WSL2 without an OS filesystem sandbox (unsandboxed). Prefer isolation='worktree'.";
export const FREEHAND_WSL_WINDOWS_DRIVES_WARNING =
  "The WSL2 readonly sandbox keeps the Windows drives (/mnt/*) readable; only writes are blocked there.";

// ---------------------------------------------------------------------------
// wsl.exe output
// ---------------------------------------------------------------------------

function utf16leText(bytes: Buffer): string {
  return bytes.subarray(0, bytes.length - (bytes.length % 2)).toString("utf16le");
}

/**
 * A high byte that marks UTF-16LE text: NUL (Latin letters, digits, spaces, line breaks) or a C0 control other than tab, line
 * feed and carriage return (0x04 for Cyrillic, 0x05/0x06 for Hebrew and Arabic). UTF-8 text has neither at that rate.
 */
function isUtf16HighByte(byte: number): boolean {
  return byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d;
}

/** True when the bytes look like UTF-16LE without a BOM: such high bytes in the odd positions and no NUL in the even ones. */
function looksLikeUtf16le(raw: Buffer): boolean {
  const sniff = raw.subarray(0, Math.min(raw.length, MAX_UTF16_SNIFF_BYTES));
  if (sniff.length < 2) return false;
  let signal = 0;
  let pairs = 0;
  for (let index = 0; index + 1 < sniff.length; index += 2) {
    if (sniff[index] === 0) return false;
    pairs += 1;
    if (isUtf16HighByte(sniff[index + 1]!)) signal += 1;
  }
  return pairs > 0 && signal / pairs >= UTF16_SIGNAL_RATIO;
}

/** Swaps every byte pair (UTF-16BE to UTF-16LE). */
function swapBytePairs(raw: Buffer): Buffer {
  const even = raw.subarray(0, raw.length - (raw.length % 2));
  const swapped = Buffer.from(even);
  swapped.swap16();
  return swapped;
}

/**
 * Decodes the output of `wsl.exe`: UTF-16LE (with a BOM, or recognized by NUL bytes in the odd positions, as `-l -v` and
 * `--status` print it) or UTF-8. A BOM is dropped, `\r\n` (and a lone `\r`) become `\n`, and stray NUL characters of an
 * already decoded string are removed.
 */
export function decodeWslOutput(raw: Buffer | string): string {
  let text: string;
  if (typeof raw === "string") {
    text = raw;
  } else if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    text = utf16leText(raw.subarray(2));
  } else if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
    text = utf16leText(swapBytePairs(raw.subarray(2)));
  } else if (looksLikeUtf16le(raw)) {
    text = utf16leText(raw);
  } else {
    text = raw.toString("utf8");
  }
  return text.replace(/\u0000/g, "").replace(/^\uFEFF+/, "").replace(/\r\n?/g, "\n");
}

// ---------------------------------------------------------------------------
// Distribution list
// ---------------------------------------------------------------------------

export interface WslDistroInfo {
  name: string;
  state: string;
  version: number;
  isDefault: boolean;
}

/** `NAME   STATE   VERSION`: columns are padded with two or more spaces, and the version is the last number. */
const DISTRO_LINE_PADDED = /^(\*)?\s*(\S.*?)\s{2,}(\S.*?)\s{2,}(\d+)$/;
const DISTRO_LINE_SINGLE_SPACED = /^(\*)?\s*(\S+)\s+(\S+)\s+(\d+)$/;

/**
 * Parses `wsl.exe -l -v` output (already decoded). The header and any prose line (in any Windows display language) do not
 * end in a number column and are skipped; `*` marks the default distribution; the version must be 1 or 2.
 */
export function parseWslDistroList(output: string): WslDistroInfo[] {
  const distros: WslDistroInfo[] = [];
  for (const rawLine of decodeWslOutput(output).split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    const match = DISTRO_LINE_PADDED.exec(line) ?? DISTRO_LINE_SINGLE_SPACED.exec(line);
    if (match === null) continue;
    const version = Number(match[4]);
    if (version !== 1 && version !== 2) continue;
    distros.push({ name: match[2]!.trim(), state: match[3]!.trim(), version, isDefault: match[1] === "*" });
  }
  return distros;
}

function isRunningState(state: string): boolean {
  return RUNNING_STATES.has(state.trim().toLowerCase());
}

/**
 * The WSL**2** distribution to use (a version 1 distribution is never selected): the preferred one (case-insensitive,
 * as `wsl -d` is), else the default one, else the first running one, else the first one. Helper distributions
 * (Docker Desktop and similar) are skipped unless named as preferred.
 */
export function selectWsl2Distro(distros: readonly WslDistroInfo[], preferred?: string): WslDistroInfo | undefined {
  const wsl2 = distros.filter((distro) => distro.version === 2);
  const wanted = preferred?.trim().toLowerCase();
  if (wanted) {
    const exact = wsl2.find((distro) => distro.name.toLowerCase() === wanted);
    if (exact !== undefined) return exact;
  }
  const usable = wsl2.filter((distro) => !HELPER_DISTRO.test(distro.name));
  return usable.find((distro) => distro.isDefault) ?? usable.find((distro) => isRunningState(distro.state)) ?? usable[0];
}

// ---------------------------------------------------------------------------
// Path translation
// ---------------------------------------------------------------------------

export type WslPathTranslation = { ok: true; wslPath: string } | { ok: false; reason: string };

const WSL_UNC_HOSTS: ReadonlySet<string> = new Set(["wsl.localhost", "wsl$"]);
/** An absolute drive path needs a separator after the colon: a bare `C:` is relative to that drive's current directory. */
const DRIVE_PATH = /^([A-Za-z]):\//;
const UNC_PATH = /^\/\/([^/]+)\/([^/]+)(\/.*)?$/;

function fail(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

/** Joins path segments into an absolute POSIX path: empty and `.` segments dropped, any `..` refused (undefined). */
function normalizePosixSegments(path: string): string | undefined {
  const kept: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return undefined;
    kept.push(segment);
  }
  return `/${kept.join("/")}`;
}

/**
 * Maps a Windows (or already POSIX) path to the path the given WSL distribution sees. Fail-closed: NUL bytes, newlines,
 * relative paths, `..` segments, drive-relative paths, UNC paths to another distribution or to a remote share are refused.
 * `\\wsl.localhost\<distro>\...` and `\\wsl$\<distro>\...` map to `/...`; `C:\Users\foo` maps to `/mnt/c/Users/foo`.
 */
export function translateWindowsPathToWsl(winPath: string, distro: string): WslPathTranslation {
  if (typeof winPath !== "string" || winPath === "") return fail("The path is empty.");
  if (/[\u0000\r\n]/.test(winPath)) return fail("The path contains a NUL byte or a line break.");
  let path = winPath.replace(/\\/g, "/");
  // `\\?\C:\x` is the extended-length spelling of a drive path; `\\?\UNC\...` is a remote share and stays refused below.
  if (/^\/\/\?\/[A-Za-z]:\//.test(path)) path = path.slice(4);

  if (path.startsWith("//")) {
    const unc = UNC_PATH.exec(path);
    if (unc === null || !WSL_UNC_HOSTS.has(unc[1]!.toLowerCase())) {
      return fail("UNC paths are only accepted for the selected WSL distribution (\\\\wsl.localhost\\<distro>); a remote share is refused.");
    }
    if (unc[2]!.toLowerCase() !== distro.toLowerCase()) {
      return fail(`The path points into a different WSL distribution (${unc[2]!}), not ${distro}.`);
    }
    const mapped = normalizePosixSegments(unc[3] ?? "/");
    return mapped === undefined ? fail("The path contains a '..' segment.") : { ok: true, wslPath: mapped };
  }
  const drive = DRIVE_PATH.exec(path);
  if (drive !== null) {
    const mapped = normalizePosixSegments(path.slice(2));
    if (mapped === undefined) return fail("The path contains a '..' segment.");
    return { ok: true, wslPath: mapped === "/" ? `/mnt/${drive[1]!.toLowerCase()}` : `/mnt/${drive[1]!.toLowerCase()}${mapped}` };
  }
  if (/^[A-Za-z]:/.test(path)) return fail("A drive-relative path (C: or C:foo) is refused; use an absolute path.");
  if (path.startsWith("/")) {
    const mapped = normalizePosixSegments(path);
    return mapped === undefined ? fail("The path contains a '..' segment.") : { ok: true, wslPath: mapped };
  }
  return fail("The path is relative; an absolute path is required.");
}

// ---------------------------------------------------------------------------
// Diagnostics of a failed run
// ---------------------------------------------------------------------------

/** True when some stderr line starts with `prefix` (leading whitespace allowed); the prefixes hold no regex syntax. */
function hasLinePrefix(stderr: string, prefix: string): boolean {
  return stderr.split(/\r?\n/).some((line) => line.trimStart().startsWith(prefix));
}

/** True when stderr holds a WSL2 sandbox setup or launch failure line (`agrmcp-wsl-sandbox: <reason>`), and only that. */
export function isWslSandboxDiagnostic(stderr: string): boolean {
  return hasLinePrefix(stderr, WSL_SANDBOX_STDERR_PREFIX);
}

/** True when stderr holds a WSL2 credential failure line (`agrmcp-wsl-auth: <reason>`). */
export function isWslAuthDiagnostic(stderr: string): boolean {
  return hasLinePrefix(stderr, WSL_AUTH_STDERR_PREFIX);
}

/** True when stderr holds a WSL2 bootstrap, working directory or configuration failure line (`agrmcp-wsl-config: <reason>`). */
export function isWslConfigDiagnostic(stderr: string): boolean {
  return hasLinePrefix(stderr, WSL_CONFIG_STDERR_PREFIX);
}

// ---------------------------------------------------------------------------
// Shared Python: credential routing (a mirror of the host's `selectAuthRoute`)
// ---------------------------------------------------------------------------

/**
 * Python shared by the probe and the supervisor. Both receive it through stdin.
 */
const SHARED_PYTHON = String.raw`
import json, os

CUSTOM_API_KEY_ENV_REQUIRED = '${CUSTOM_API_KEY_ENV_REQUIRED}'

def nonempty(value):
    return value if isinstance(value, str) and value.strip() else None

def read_json(path):
    try:
        with open(path, 'rb') as handle:
            data = handle.read(1048577)
    except FileNotFoundError:
        return 'missing', None
    except OSError:
        return 'invalid', None
    if len(data) > 1048576:
        return 'invalid', None
    try:
        value = json.loads(data.decode('utf-8'))
    except ValueError:
        return 'invalid', None
    return ('ok', value) if isinstance(value, dict) else ('invalid', None)

def active_account(auth):
    subject = nonempty(auth.get('active'))
    accounts = auth.get('accounts')
    if subject is None or not isinstance(accounts, dict) or subject not in accounts:
        return None
    account = accounts[subject]
    return (subject, account) if isinstance(account, dict) else None

def valid_login(auth):
    found = active_account(auth)
    if found is not None and nonempty(found[1].get('refresh_token')) and found[1].get('plan_usage') is True:
        return found
    return None

def stored_key(auth, name):
    keys = auth.get('api_keys')
    return nonempty(keys.get(name)) if isinstance(keys, dict) else None

def select_route(ep, auth, lookup):
    mode = ep['auth_mode']
    if mode == 'none':
        return 'none', None, None
    key_env = ep['key_env']
    explicit = ep.get('explicit_key_env')
    if ep['official'] and mode in ('auto', 'chatgpt'):
        login = valid_login(auth)
        if mode == 'chatgpt':
            return ('chatgpt', login[0], None) if login else ('missing_login', key_env, None)
        if explicit and explicit != 'OPENAI_API_KEY':
            value = lookup(explicit)
            if value:
                return 'api_key', explicit, value
        if login:
            return 'chatgpt', login[0], None
        value = lookup(key_env)
        return ('api_key', key_env, value) if value else ('missing_login', key_env, None)
    if not ep['default_base']:
        if explicit:
            return 'api_key', explicit, lookup(explicit)
        if mode == 'api_key' or ep['provider'] == 'anthropic':
            return 'invalid', key_env, None
        return 'keyless', key_env, None
    return 'api_key', key_env, lookup(key_env)
`;

// ---------------------------------------------------------------------------
// In-distribution probe (one offline script, read from stdin by `python3 -`)
// ---------------------------------------------------------------------------

const PROBE_PYTHON_BODY = String.raw`
import ctypes, errno, shutil, struct, subprocess, sys, tempfile

MARK = 'AGRMCP_WSL_PROBE '
NL = chr(10)
MIN_VERSION = (0, 1, 3)
HOME = os.path.expanduser('~')

def run(command, timeout, env=None):
    try:
        done = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout, env=env)
        return done.returncode, done.stdout.decode('utf-8', 'replace')
    except subprocess.TimeoutExpired:
        return None, 'timed out'
    except OSError as error:
        return None, 'cannot run (errno %s)' % error.errno

def parse_version(text):
    for token in text.replace(',', ' ').split():
        token = token.lstrip('vV')
        core = token.split('+')[0]
        parts = core.split('-')[0].split('.')
        if len(parts) >= 3 and all(part.isdigit() for part in parts[:3]):
            return token, tuple(int(part) for part in parts[:3]), '-' in core
    return None

def find_freehand():
    found = shutil.which('freehand')
    if found is None:
        candidate = os.path.join(HOME, '.local', 'bin', 'freehand')
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            found = candidate
    return found

def probe_freehand(path):
    if path is None:
        return {'installed': False}
    code, text = run([path, '--version'], 6)
    info = {'installed': True, 'path': path, 'supported': False, 'home': freehand_home()}
    parsed = parse_version(text) if code == 0 else None
    if parsed is None:
        info['error'] = 'freehand --version failed' if code != 0 else 'the freehand version could not be parsed'
        return info
    token, numbers, prerelease = parsed
    info['version'] = token
    info['supported'] = numbers > MIN_VERSION or (numbers == MIN_VERSION and not prerelease)
    return info

def freehand_home():
    configured = os.environ.get('FREEHAND_HOME')
    return os.path.abspath(configured) if configured else os.path.join(HOME, '.freehand')

def probe_config(ep):
    kind, config = read_json(os.path.join(freehand_home(), 'config.json'))
    if kind != 'ok':
        return {'kind': kind}
    for key, known in (('provider', ep.get('known_providers')), ('auth', ep.get('known_auth_modes'))):
        if key in config and (not isinstance(config[key], str) or not isinstance(known, list) or config[key] not in known):
            return {'kind': 'invalid', 'detail': 'config.json inside the distribution names an unknown ' + key}
    for key in ('mcp_servers', 'projects', 'shell_environment_policy'):
        if key in config and not isinstance(config[key], dict):
            return {'kind': 'invalid', 'detail': 'config.json inside the distribution has a ' + key + ' entry that is not an object'}
    return {'kind': 'ok'}

def probe_auth(ep):
    if ep.get('auth_skip'):
        return None
    root = freehand_home()
    config_kind, config = read_json(os.path.join(root, 'config.json'))
    if config_kind == 'invalid':
        return {'status': 'unknown', 'detail': 'config.json inside the distribution could not be read as a JSON object'}
    kind, auth = read_json(os.path.join(root, 'auth.json'))
    if kind == 'invalid':
        return {'status': 'unknown', 'detail': 'auth.json inside the distribution could not be read as a JSON object'}
    auth = auth if kind == 'ok' else {}
    def lookup(name):
        return nonempty(os.environ.get(name)) or stored_key(auth, name)
    route, name, value = select_route(ep, auth, lookup)
    if route == 'chatgpt':
        return {'status': 'ready', 'detail': 'a ChatGPT login was found inside the distribution'}
    if route in ('none', 'keyless'):
        return {'status': 'ready', 'detail': 'no API key is required for this endpoint'}
    if route == 'invalid':
        return {'status': 'unauthenticated', 'detail': CUSTOM_API_KEY_ENV_REQUIRED}
    if route == 'api_key' and value:
        return {'status': 'ready', 'detail': name + ' is available inside the distribution'}
    if route == 'api_key':
        return {'status': 'unauthenticated', 'detail': name + ' is not set inside the distribution and no stored key was found'}
    return {'status': 'unauthenticated', 'detail': 'no ChatGPT login or ' + name + ' was found inside the distribution; run freehand login there'}

BWRAP_CHECK = NL.join([
    'import errno, os, subprocess, sys',
    'def main():',
    '    try:',
    '        os.close(os.open(' + repr('/agrmcp-probe-ro') + ', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 384))',
    '        return 21',
    '    except OSError as error:',
    '        if error.errno != errno.EROFS:',
    '            return 20',
    '    try:',
    '        with open(' + repr('/tmp/agrmcp-fh-home/tmp/probe') + ', ' + repr('w') + ') as handle:',
    '            handle.write(' + repr('x') + ')',
    '    except OSError:',
    '        return 22',
    '    try:',
    '        with open(' + repr('/tmp/agrmcp-fh-home/config.json') + ', ' + repr('a') + ') as handle:',
    '            handle.write(' + repr('x') + ')',
    '        return 24',
    '    except OSError as error:',
    '        if error.errno != errno.EROFS:',
    '            return 25',
    '    if sys.argv[1]:',
    '        done = subprocess.run([sys.argv[1], ' + repr('--version') + '], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)',
    '        if done.returncode != 0:',
    '            return 23',
    '    return 0',
    'sys.exit(main())',
])
BWRAP_FAILURES = {20: 'the root filesystem is not read-only', 21: 'the root filesystem is writable', 22: 'the job home is not writable',
                  23: 'freehand --version failed inside the sandbox', 24: 'config.json is writable', 25: 'config.json is not read-only'}

def probe_bwrap(freehand):
    bwrap = shutil.which('bwrap')
    if bwrap is None:
        return {'ok': False, 'reason': 'bwrap was not found on PATH inside the distribution'}
    bwrap = os.path.abspath(bwrap)
    scratch = tempfile.mkdtemp(prefix='agrmcp-wsl-probe-')
    try:
        job = scratch + '/fh'
        os.makedirs(job + '/home', 448)
        os.mkdir(job + '/tmp', 448)
        with open(job + '/config.json', 'w') as handle:
            handle.write('{}' + NL)
        mount = '/tmp/agrmcp-fh-home'
        # A real readonly run hides /run/WSL (Windows interop), so the self-test proves that mount as well.
        interop = ['--tmpfs', '/run/WSL'] if os.path.isdir('/run/WSL') else []
        command = [bwrap, '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp'] + interop + [
                   '--bind', job, mount, '--ro-bind', job + '/config.json', mount + '/config.json',
                   '--unshare-user', '--cap-drop', 'ALL', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session',
                   '--chdir', '/tmp', '--', sys.executable, '-I', '-S', '-B', '-c', BWRAP_CHECK, freehand or '']
        code, text = run(command, 8, {'PATH': os.environ.get('PATH', ''), 'HOME': mount + '/home', 'FREEHAND_HOME': mount, 'TMPDIR': mount + '/tmp'})
        if code == 0:
            return {'ok': True, 'path': bwrap}
        why = BWRAP_FAILURES.get(code) or ('exit ' + str(code) + ': ' + ' '.join(text.split())[-200:])
        return {'ok': False, 'reason': 'the bwrap self-test failed (' + why + '); it needs unprivileged user namespaces'}
    finally:
        shutil.rmtree(scratch, ignore_errors=True)

def probe_landlock():
    if struct.calcsize('P') != 8 or os.uname().machine not in ('x86_64', 'aarch64'):
        return {'ok': False, 'reason': 'Landlock is only supported on 64-bit x86_64 and aarch64'}
    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long
    abi = libc.syscall(ctypes.c_long(444), ctypes.c_void_p(None), ctypes.c_size_t(0), ctypes.c_uint32(1))
    if abi < 0:
        return {'ok': False, 'reason': 'Landlock is unavailable (errno %d)' % ctypes.get_errno()}
    if abi < 3:
        return {'ok': False, 'abi': abi, 'reason': 'Landlock ABI %d is older than the required ABI 3' % abi}
    scratch = tempfile.mkdtemp(prefix='agrmcp-wsl-landlock-')
    try:
        target = os.path.join(scratch, 'probe')
        with open(target, 'w') as handle:
            handle.write('x')
        status = landlock_child(libc, target)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    if status != 0:
        why = LANDLOCK_FAILURES.get(status >> 8, 'status %d' % status) if status & 0x7F == 0 else 'killed by signal %d' % (status & 0x7F)
        return {'ok': False, 'abi': abi, 'reason': 'the Landlock or seccomp self-test failed (' + why + ')'}
    return {'ok': True, 'abi': abi}

# Exit codes of the enforcement child (each names the check that did not hold).
LANDLOCK_FAILURES = {2: 'the ruleset could not be created or NoNewPrivs set', 3: 'landlock_restrict_self failed', 4: 'the seccomp filter was refused',
                     5: 'internal error', 6: 'a write to a file outside every rule was allowed', 7: 'a write was denied with an unexpected errno',
                     8: 'truncate outside every rule was allowed', 9: 'truncate was denied with an unexpected errno',
                     10: 'a read of an unhandled right was blocked', 11: 'the seccomp filter did not deny chdir', 12: 'chdir was denied with an unexpected errno'}

def denied(action, expected):
    try:
        action()
    except OSError as error:
        return 0 if error.errno == expected else 1
    return 2

def landlock_child(libc, target):
    # Writes and truncation are handled with no rule granting them (truncation needs ABI 3); reads stay unhandled.
    # The seccomp filter checks the architecture and denies chdir, so both layers must really enforce something.
    chdir_nr, audit_arch = (80, 0xC000003E) if os.uname().machine == 'x86_64' else (49, 0xC00000B7)
    pid = os.fork()
    if pid != 0:
        return os.waitpid(pid, 0)[1]
    try:
        libc.prctl.restype = ctypes.c_int
        attr = ctypes.create_string_buffer(struct.pack('=QQQ', (1 << 1) | (1 << 14), 0, 0), 24)
        fd = libc.syscall(ctypes.c_long(444), attr, ctypes.c_size_t(24), ctypes.c_uint32(0))
        if fd < 0 or libc.prctl(ctypes.c_int(38), ctypes.c_ulong(1), ctypes.c_ulong(0), ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:
            os._exit(2)
        if libc.syscall(ctypes.c_long(446), ctypes.c_int(fd), ctypes.c_uint32(0)) < 0:
            os._exit(3)
        program = [(0x20, 0, 0, 4), (0x15, 1, 0, audit_arch), (0x06, 0, 0, 0x80000000), (0x20, 0, 0, 0),
                   (0x15, 0, 1, chdir_nr), (0x06, 0, 0, 0x00050001), (0x06, 0, 0, 0x7FFF0000)]
        filters = ctypes.create_string_buffer(b''.join(struct.pack('=HBBI', *op) for op in program), 8 * len(program))
        fprog = ctypes.create_string_buffer(struct.pack('=HxxxxxxQ', len(program), ctypes.addressof(filters)), 16)
        if libc.prctl(ctypes.c_int(22), ctypes.c_ulong(2), fprog, ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:
            os._exit(4)
        verdict = denied(lambda: os.close(os.open(target, os.O_WRONLY)), errno.EACCES)
        if verdict:
            os._exit(6 if verdict == 2 else 7)
        verdict = denied(lambda: os.truncate(target, 0), errno.EACCES)
        if verdict:
            os._exit(8 if verdict == 2 else 9)
        with open(target, 'rb') as handle:
            if handle.read() != b'x':
                os._exit(10)
        verdict = denied(lambda: os.chdir('/'), errno.EPERM)
        os._exit(0 if verdict == 0 else (11 if verdict == 2 else 12))
    except BaseException:
        os._exit(5)

def guarded(action):
    try:
        return action()
    except BaseException as error:
        return {'ok': False, 'reason': 'the probe step failed (' + type(error).__name__ + ')'}

def main():
    path = find_freehand()
    result = {'v': 1, 'freehand': guarded(lambda: probe_freehand(path))}
    config = guarded(lambda: probe_config(ENDPOINT))
    result['config'] = config if 'kind' in config else {'kind': 'invalid', 'detail': config.get('reason', 'the check failed')}
    auth = guarded(lambda: probe_auth(ENDPOINT))
    result['auth'] = auth if auth is None or 'status' in auth else {'status': 'unknown', 'detail': auth.get('reason', 'the check failed')}
    result['bwrap'] = guarded(lambda: probe_bwrap(path))
    result['landlock'] = guarded(probe_landlock)
    sys.stdout.write(MARK + json.dumps(result) + NL)
    sys.stdout.flush()

main()
`;

// ---------------------------------------------------------------------------
// In-distribution Landlock launcher (travels in the bootstrap header, never on the Windows command line)
// ---------------------------------------------------------------------------

/**
 * The Landlock + seccomp launcher the supervisor runs in front of Freehand for a readonly run whose sandbox kind is
 * Landlock: `python3 -I -S -B -c <this> <policy-json> -- <command> [args...]`. It mirrors the host launcher of
 * `freehand-sandbox-landlock.ts` (walk from `/`, grant reads on every subtree not hidden, writes only on the job home and
 * `/dev/null|zero|full`, seccomp for metadata, sockets, io_uring and signals) with `agrmcp-wsl-sandbox:` failure lines.
 */
export const WSL_LANDLOCK_LAUNCHER_SCRIPT = String.raw`
import ctypes, json, os, signal, stat, struct, sys

PREFIX = b"agrmcp-wsl-sandbox: "
EXIT_CODE = 125

def die(reason):
    try:
        os.write(2, PREFIX + b"Landlock launcher: " + str(reason).encode("utf-8", "replace") + b"\n")
    finally:
        os._exit(EXIT_CODE)

ERRNO_NAMES = {1: "EPERM", 2: "ENOENT", 9: "EBADF", 13: "EACCES", 14: "EFAULT", 17: "EEXIST", 20: "ENOTDIR", 22: "EINVAL", 38: "ENOSYS", 95: "EOPNOTSUPP"}

def errname(number):
    return ERRNO_NAMES.get(number, "errno %d" % number)

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
libc.prctl.restype = ctypes.c_int

def syscall(number, *args):
    result = libc.syscall(ctypes.c_long(number), *args)
    return -ctypes.get_errno() if result < 0 else result

def prctl(option, arg2, arg3=0):
    if libc.prctl(ctypes.c_int(option), ctypes.c_ulong(arg2), arg3 if isinstance(arg3, ctypes.Array) else ctypes.c_ulong(arg3),
                  ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:
        return -ctypes.get_errno()
    return 0

MACHINE = os.uname().machine
if struct.calcsize("P") != 8:
    die("unsupported 32-bit interpreter")
if MACHINE == "x86_64":
    AUDIT_ARCH = 0xC000003E
    NR = {"ioctl": 16, "socket": 41, "kill": 62, "tkill": 200, "tgkill": 234, "rt_sigqueueinfo": 129, "rt_tgsigqueueinfo": 297,
          "pidfd_open": 434, "pidfd_send_signal": 424, "close_range": 436}
    METADATA = [90, 91, 92, 93, 94, 132, 235, 261, 280, 260, 268, 452, 188, 189, 190, 197, 198, 199, 463, 466]
    BYPASS = [425, 426, 427, 29, 30, 31, 68, 69, 70, 71, 64, 65, 66, 220, 240, 241, 242, 243, 244, 245, 248, 249, 250]
elif MACHINE == "aarch64":
    AUDIT_ARCH = 0xC00000B7
    NR = {"ioctl": 29, "socket": 198, "kill": 129, "tkill": 130, "tgkill": 131, "rt_sigqueueinfo": 138, "rt_tgsigqueueinfo": 240,
          "pidfd_open": 434, "pidfd_send_signal": 424, "close_range": 436}
    METADATA = [52, 53, 54, 55, 88, 452, 5, 6, 7, 14, 15, 16, 463, 466]
    BYPASS = [425, 426, 427, 194, 196, 195, 186, 189, 188, 187, 190, 193, 192, 191, 180, 181, 182, 183, 184, 185, 217, 218, 219]
else:
    die("unsupported architecture " + MACHINE)

SYS_LANDLOCK_CREATE_RULESET, SYS_LANDLOCK_ADD_RULE, SYS_LANDLOCK_RESTRICT_SELF = 444, 445, 446
LANDLOCK_CREATE_RULESET_VERSION = 1
LANDLOCK_RULE_PATH_BENEATH = 1
EXECUTE, WRITE_FILE, READ_FILE, READ_DIR = 1 << 0, 1 << 1, 1 << 2, 1 << 3
FS_V1 = (1 << 13) - 1
REFER, TRUNCATE, IOCTL_DEV = 1 << 13, 1 << 14, 1 << 15
SCOPE_ABSTRACT_UNIX_SOCKET, SCOPE_SIGNAL = 1 << 0, 1 << 1
READ_TREE = READ_FILE | READ_DIR | EXECUTE
READ_ONE_FILE = READ_FILE | EXECUTE
PR_SET_PDEATHSIG, PR_SET_SECCOMP, PR_SET_NO_NEW_PRIVS = 1, 22, 38
SECCOMP_MODE_FILTER = 2
O_PATH_FLAGS = os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC

def harden_process(policy):
    try:
        os.setsid()
    except OSError:
        pass
    if prctl(PR_SET_PDEATHSIG, signal.SIGTERM) != 0:
        die("PR_SET_PDEATHSIG failed")
    if policy["orch_pid"] != 1 and os.getppid() == 1:
        die("the supervisor exited before the sandbox started")
    if syscall(NR["close_range"], ctypes.c_uint(3), ctypes.c_uint(0xFFFFFFFF), ctypes.c_uint(0)) < 0:
        for name in os.listdir("/proc/self/fd"):
            if int(name) > 2:
                try:
                    os.close(int(name))
                except OSError:
                    pass

def landlock_abi():
    abi = syscall(SYS_LANDLOCK_CREATE_RULESET, ctypes.c_void_p(None), ctypes.c_size_t(0), ctypes.c_uint32(LANDLOCK_CREATE_RULESET_VERSION))
    if abi < 0:
        die("Landlock is unavailable (%s)" % errname(-abi))
    return abi

class Ruleset:
    def __init__(self, abi, max_rules):
        self.abi, self.max_rules, self.count = abi, max_rules, 0
        self.handled = FS_V1 | REFER | TRUNCATE | (IOCTL_DEV if abi >= 5 else 0)
        scoped = SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL if abi >= 6 else 0
        attr = ctypes.create_string_buffer(struct.pack("=QQQ", self.handled, 0, scoped), 24)
        fd = syscall(SYS_LANDLOCK_CREATE_RULESET, attr, ctypes.c_size_t(24), ctypes.c_uint32(0))
        if fd < 0:
            die("landlock_create_ruleset failed (%s)" % errname(-fd))
        self.fd = fd

    def add(self, path_fd, access):
        access &= self.handled
        if access == 0:
            return
        if self.count >= self.max_rules:
            die("rule limit exceeded")
        rule = ctypes.create_string_buffer(struct.pack("=Qi", access, path_fd), 12)
        result = syscall(SYS_LANDLOCK_ADD_RULE, ctypes.c_int(self.fd), ctypes.c_int(LANDLOCK_RULE_PATH_BENEATH), rule, ctypes.c_uint32(0))
        if result < 0:
            die("landlock_add_rule failed (%s)" % errname(-result))
        self.count += 1

def contains(parent, child):
    return child == parent or child.startswith(parent.rstrip("/") + "/")

def child_path(parent, name):
    return parent.rstrip("/") + "/" + name

class Walker:
    def __init__(self, policy, ruleset):
        self.layers = [(path, bool(visible)) for path, visible in policy["layers"]]
        self.points = set(path for path, _ in self.layers)
        self.hidden_ids = set((dev, ino) for dev, ino in policy["hidden_ids"])
        self.ruleset = ruleset

    def visible(self, path):
        result = False
        for point, visible in self.layers:
            if contains(point, path):
                result = visible
        return result

    def visit(self, path, fd):
        info = os.fstat(fd)
        is_dir = stat.S_ISDIR(info.st_mode)
        alias = path not in self.points and (str(info.st_dev), str(info.st_ino)) in self.hidden_ids
        visible = self.visible(path) and not alias
        inner = [point for point in self.points if point != path and contains(path, point)] if is_dir else []
        if not inner:
            if visible:
                self.ruleset.add(fd, READ_TREE if is_dir else READ_ONE_FILE)
            return
        names = set()
        if visible:
            self.ruleset.add(fd, READ_DIR)
            try:
                listing = os.open(".", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=fd)
                try:
                    names.update(os.listdir(listing))
                finally:
                    os.close(listing)
            except OSError:
                pass
        prefix = path.rstrip("/") + "/"
        names.update(point[len(prefix):].split("/", 1)[0] for point in inner)
        for name in sorted(names):
            try:
                child = os.open(name, O_PATH_FLAGS, dir_fd=fd)
            except OSError:
                continue
            try:
                if not stat.S_ISLNK(os.fstat(child).st_mode):
                    self.visit(child_path(path, name), child)
            finally:
                os.close(child)

def open_path(path, kind):
    try:
        fd = os.open(path, O_PATH_FLAGS)
    except OSError as error:
        die("cannot open %s (%s)" % (path, errname(error.errno)))
    mode = os.fstat(fd).st_mode
    if (kind == "dir" and not stat.S_ISDIR(mode)) or (kind == "chr" and not stat.S_ISCHR(mode)):
        os.close(fd)
        return None
    return fd

def add_rules(policy, ruleset):
    root = os.open("/", os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        Walker(policy, ruleset).visit("/", root)
    finally:
        os.close(root)
    write_tree = ruleset.handled & ~IOCTL_DEV
    for path in policy["rw"]:
        fd = open_path(path, "dir")
        if fd is None:
            die("writable path is not a directory: " + path)
        ruleset.add(fd, write_tree)
        os.close(fd)
    dev = open_path("/dev", "dir")
    if dev is not None:
        ruleset.add(dev, READ_DIR)
        os.close(dev)
    for path in policy["dev_read"]:
        fd = open_path(path, "chr")
        if fd is None:
            continue
        writable = path in policy["dev_write"]
        ruleset.add(fd, READ_FILE | (WRITE_FILE | TRUNCATE | IOCTL_DEV if writable else 0))
        os.close(fd)

LD_W_ABS, JEQ_K, JGE_K, RET_K = 0x20, 0x15, 0x35, 0x06
RET_ALLOW, RET_KILL_PROCESS, RET_EPERM = 0x7FFF0000, 0x80000000, 0x00050000 | 1
OFFSET_NR, OFFSET_ARCH = 0, 4
GUARDED_IOCTLS = [0x40086602, 0x40046602, 0x401C5820, 0x40087602, 0x5412, 0x541C]
AF_UNIX = 1
X32_SYSCALL_BIT = 0x40000000

def arg_low(index):
    return 16 + 8 * index

def guarded(number, arg_index, values):
    block = [(LD_W_ABS, 0, 0, arg_low(arg_index))]
    for value in sorted(set(values)):
        block += [(JEQ_K, 0, 1, value), (RET_K, 0, 0, RET_EPERM)]
    block.append((RET_K, 0, 0, RET_ALLOW))
    return [(JEQ_K, 0, len(block), number)] + block

def seccomp_program(policy, abi):
    program = [(LD_W_ABS, 0, 0, OFFSET_ARCH), (JEQ_K, 1, 0, AUDIT_ARCH), (RET_K, 0, 0, RET_KILL_PROCESS), (LD_W_ABS, 0, 0, OFFSET_NR)]
    if MACHINE == "x86_64":
        program += [(JGE_K, 0, 1, X32_SYSCALL_BIT), (RET_K, 0, 0, RET_EPERM)]
    for number in sorted(set(METADATA + BYPASS)):
        program += [(JEQ_K, 0, 1, number), (RET_K, 0, 0, RET_EPERM)]
    program += guarded(NR["ioctl"], 1, GUARDED_IOCTLS)
    program += guarded(NR["socket"], 0, [AF_UNIX])
    if abi < 6:
        # A procfs directory fd can also be used to signal a process, without pidfd_open.
        program += [(JEQ_K, 0, 1, NR["pidfd_send_signal"]), (RET_K, 0, 0, RET_EPERM)]
        pid, pgid = policy["orch_pid"], policy["orch_pgid"]
        targets = [0xFFFFFFFF, pid & 0xFFFFFFFF, pgid & 0xFFFFFFFF, (-pgid) & 0xFFFFFFFF]
        for name in ("kill", "tkill", "tgkill", "rt_sigqueueinfo", "rt_tgsigqueueinfo", "pidfd_open"):
            program += guarded(NR[name], 0, targets)
    program.append((RET_K, 0, 0, RET_ALLOW))
    return program

def install_seccomp(policy, abi):
    program = seccomp_program(policy, abi)
    filters = ctypes.create_string_buffer(b"".join(struct.pack("=HBBI", *op) for op in program), 8 * len(program))
    fprog = ctypes.create_string_buffer(struct.pack("=HxxxxxxQ", len(program), ctypes.addressof(filters)), 16)
    result = prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, fprog)
    if result != 0:
        die("seccomp filter install failed (%s)" % errname(-result))

def verify_status():
    with open("/proc/self/status", "r") as status:
        text = status.read()
    if "\nNoNewPrivs:\t1\n" not in text:
        die("NoNewPrivs is not set")
    if "\nSeccomp:\t2\n" not in text:
        die("seccomp filter mode is not active")

def main():
    if len(sys.argv) < 4 or sys.argv[2] != "--":
        die("usage: <policy-json> -- <command> [args...]")
    try:
        policy = json.loads(sys.argv[1])
    except ValueError:
        die("the policy is not valid JSON")
    command = sys.argv[3:]
    if policy.get("arch") != MACHINE:
        die("policy architecture %s does not match %s" % (policy.get("arch"), MACHINE))
    harden_process(policy)
    abi = landlock_abi()
    if abi < policy["min_abi"]:
        die("Landlock ABI %d is older than the required ABI %d" % (abi, policy["min_abi"]))
    ruleset = Ruleset(abi, policy["max_rules"])
    add_rules(policy, ruleset)
    if prctl(PR_SET_NO_NEW_PRIVS, 1) != 0:
        die("PR_SET_NO_NEW_PRIVS failed")
    result = syscall(SYS_LANDLOCK_RESTRICT_SELF, ctypes.c_int(ruleset.fd), ctypes.c_uint32(0))
    if result < 0:
        die("landlock_restrict_self failed (%s)" % errname(-result))
    os.close(ruleset.fd)
    install_seccomp(policy, abi)
    verify_status()
    try:
        os.chdir(policy["cwd"])
    except OSError as error:
        die("cannot enter the working directory (%s)" % errname(error.errno))
    try:
        os.execv(command[0], command)
    except OSError as error:
        die("exec failed (%s)" % errname(error.errno))

try:
    main()
except SystemExit:
    raise
except BaseException as error:
    die("internal error (%s)" % type(error).__name__)
`;

// ---------------------------------------------------------------------------
// In-distribution bootstrap and supervisor
// ---------------------------------------------------------------------------

/**
 * The Python argv payload: single quotes and no backslashes for Windows command-line quoting.
 * `pop` with a string key accepts only a JSON object. The limits are a 4 MiB header and 256 KiB supervisor.
 */
export const WSL_BOOTSTRAP_LOADER = `import json,sys
m=4<<20
try:
 l=sys.stdin.buffer.readline(m+1)
 if len(l)>m or l[-1]!=10:raise ValueError
 h=json.loads(l.decode())
 s=h.pop('supervisor')
 if type(s)!=str or not 0<len(s.encode())<=256<<10:raise ValueError
 c=compile(s,'<agrmcp-wsl>','exec')
except Exception:
 print('agrmcp-wsl-config: invalid bootstrap',file=sys.stderr)
 sys.exit(125)
exec(c,{'__AGRMCP_HEADER__':h})`;

/**
 * The supervisor travels in the JSON stdin header. After that line, `prompt_bytes` bytes hold the verbatim prompt.
 * Launch and cleanup notes:
 * - `Fail(reason[, kind])`: kind `sandbox` (default), `auth` or `config` picks the stderr prefix (`PREFIXES`).
 * - `remove_tree` / `own_dir_chmod`: a directory is opened `O_PATH | O_NOFOLLOW` and only chmodded through
 *   `/proc/self/fd/<fd>` when it is a real directory owned by this user, so a worker-planted symlink is never followed.
 * - `fs_type` decodes the octal escapes of `/proc/mounts` (`BS` is a backslash) and returns `''` when it cannot be read;
 *   `make_job_home` accepts only the local Linux filesystems in `LOCAL_FS`, so the job home fails closed elsewhere.
 * - `compute_masks` hides `/run/WSL` (the Windows interop sockets), so a readonly worker cannot start a Windows binary.
 * - `credential_targets`: the external targets of credential symlinks, hidden by both readonly sandboxes.
 * - `env_program` reads an `env` shebang as the host parser does (option values skipped, `-S` split, `PATH=` and `-i`).
 * - `refresh_token`: the `-E` fallback (user site-packages) would put the current directory on `sys.path`, so it runs from
 *   the private job home and drops that entry before the import; nothing in the untrusted working directory shadows it.
 */
export const WSL_SUPERVISOR_SCRIPT = String.raw`
import errno, fcntl, hashlib, math, pwd, re, shutil, signal, stat, subprocess, sys, tempfile, threading, time
${SHARED_PYTHON}
NL = chr(10)
NLB = bytes([10])
PREFIXES = {'sandbox': b'agrmcp-wsl-sandbox: ', 'auth': b'agrmcp-wsl-auth: ', 'config': b'agrmcp-wsl-config: '}
EXIT_CODE = 125
MAX_HEADER_BYTES = 4 * 1024 * 1024
MAX_PROMPT_BYTES = 64 * 1024 * 1024
SANDBOX_TMP = '/tmp'
SANDBOX_FH = '/tmp/agrmcp-fh-home'
READ_CHUNK = 65536
KILL_DELAY_SEC = 2.0
LOCK_WAIT_SEC = 15
LEASE_MIN_REMAINING_SEC = ${LEASE_MIN_REMAINING_SEC}
LEASE_MAX_REMAINING_SEC = ${LEASE_MAX_REMAINING_SEC}
LEASE_USABLE_REMAINING_SEC = ${LEASE_STARTUP_BUFFER_SEC}
REFRESH_TIMEOUT_SEC = 90
AUTH_BASE = 'disabled://freehand-lease-refresh-disabled'
NO_PROXY_HOSTS = ('.invalid', 'freehand-lease-refresh-disabled', '127.0.0.1', 'localhost')
LOCAL_FS = ('ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'tmpfs', 'overlay', 'zfs', 'f2fs')
WSL_RUN = '/run/WSL'
BS = chr(92)
ENV_VALUE_OPTS = ('-u', '--unset', '-C', '--chdir', '-P', '--default-signal', '--ignore-signal', '--block-signal')
ENV_ALLOW = ('PATH', 'LANG', 'TERM', 'TZ', 'USER', 'LOGNAME', 'SHELL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
             'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE',
             'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS')
LEASE_FIELDS = ('subject', 'email', 'issuer', 'client_id', 'ext_agent_host_id', 'access_token', 'token_type', 'expires_at',
                'scopes', 'plan_usage', 'saved_at')
SHELL_EXCLUDES = ['*KEY*', '*SECRET*', '*TOKEN*', 'FREEHAND_AUTH_BASE']
DEV_READ = ['/dev/null', '/dev/zero', '/dev/full', '/dev/random', '/dev/urandom']
DEV_WRITE = ['/dev/null', '/dev/zero', '/dev/full']
STATE = {'proc': None, 'stopping': False, 'signal': None, 'job': None}

class Fail(Exception):
    pass

def say(reason, kind='sandbox'):
    try:
        os.write(2, PREFIXES.get(kind, PREFIXES['sandbox']) + str(reason).encode('utf-8', 'replace') + NLB)
    except OSError:
        pass

def contains(parent, child):
    return child == parent or child.startswith(parent.rstrip('/') + '/')

def kill_group(sig):
    proc = STATE['proc']
    if proc is not None:
        try:
            os.killpg(proc.pid, sig)
        except OSError:
            pass

def terminate_group():
    if STATE['proc'] is None or STATE['stopping']:
        return
    STATE['stopping'] = True
    kill_group(signal.SIGTERM)
    timer = threading.Timer(KILL_DELAY_SEC, kill_group, [signal.SIGKILL])
    timer.daemon = True
    timer.start()

def on_signal(signum, frame):
    STATE['signal'] = signum
    if STATE['proc'] is None:
        raise Fail('terminated by signal %d before the worker started' % signum)
    terminate_group()

def own_dir_chmod(path):
    try:
        fd = os.open(path, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        return
    try:
        info = os.fstat(fd)
        if stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid():
            os.chmod('/proc/self/fd/%d' % fd, 448)
    except OSError:
        pass
    finally:
        os.close(fd)

def remove_tree(path):
    own_dir_chmod(path)
    for root, dirs, files in os.walk(path):
        for name in dirs:
            own_dir_chmod(os.path.join(root, name))
    shutil.rmtree(path, ignore_errors=True)

def text_field(value, name):
    if not isinstance(value, str) or not value or chr(0) in value or NL in value:
        raise Fail('the bootstrap header field ' + name + ' is invalid', 'config')
    return value

def read_frame():
    stdin = sys.stdin.buffer
    if '__AGRMCP_HEADER__' in globals():
        header = __AGRMCP_HEADER__
    else:
        line = stdin.readline(MAX_HEADER_BYTES + 1)
        if not line.endswith(NLB) or len(line) > MAX_HEADER_BYTES:
            raise Fail('the bootstrap header is missing or too large', 'config')
        try:
            header = json.loads(line.decode('utf-8'))
        except ValueError:
            raise Fail('the bootstrap header is not valid JSON', 'config')
        if not isinstance(header, dict):
            raise Fail('the bootstrap header is not a JSON object', 'config')
    size = header.get('prompt_bytes')
    if header.get('v') != 1 or not isinstance(size, int) or size < 0 or size > MAX_PROMPT_BYTES:
        raise Fail('the bootstrap header has an unsupported version or prompt length', 'config')
    prompt = stdin.read(size)
    if len(prompt) != size:
        raise Fail('stdin closed before the full prompt arrived', 'config')
    return header, prompt

def mount_field(field):
    parts = field.split(BS)
    out = parts[0]
    for part in parts[1:]:
        code = part[:3]
        out += chr(int(code, 8)) + part[3:] if len(code) == 3 and all(c in '01234567' for c in code) else BS + part
    return out

def fs_type(path):
    best, kind = '', ''
    try:
        with open('/proc/mounts') as handle:
            for entry in handle:
                parts = entry.split()
                point = mount_field(parts[1]) if len(parts) > 2 else ''
                if point and contains(point, path) and len(point) >= len(best):
                    best, kind = point, parts[2]
    except (OSError, ValueError):
        return ''
    return kind

def make_job_home(name):
    candidates = []
    runtime = os.environ.get('XDG_RUNTIME_DIR')
    if runtime and runtime.startswith('/'):
        candidates.append(runtime)
    candidates.append(SANDBOX_TMP)
    for base in candidates:
        real = os.path.realpath(base)
        if contains('/mnt', real) or fs_type(real) not in LOCAL_FS:
            continue
        if os.path.isdir(real) and os.access(real, os.W_OK | os.X_OK):
            job = tempfile.mkdtemp(prefix=name + '-', dir=real)
            STATE['job'] = job
            os.chmod(job, 448)
            os.mkdir(job + '/home', 448)
            os.mkdir(job + '/tmp', 448)
            return real, job
    raise Fail('no private directory on a local Linux filesystem is writable (the job home never lives on /mnt, 9p, drvfs, FUSE or network mounts)')

def clean_absolute_path(value):
    return isinstance(value, str) and value.startswith('/') and not any(c in value for c in (chr(0), chr(13), NL))

def real_freehand_homes(configured_home=None):
    homes = []
    candidates = [configured_home] if clean_absolute_path(configured_home) else []
    configured = os.environ.get('FREEHAND_HOME')
    if configured:
        candidates.append(os.path.abspath(configured))
    candidates.append(os.path.join(os.path.expanduser('~'), '.freehand'))
    try:
        candidates.append(os.path.join(pwd.getpwuid(os.getuid()).pw_dir, '.freehand'))
    except KeyError:
        pass
    for candidate in candidates:
        for form in (candidate, os.path.realpath(candidate)):
            if form not in homes:
                homes.append(form)
    return homes

def compute_masks(homes, job_base):
    candidates = list(homes)
    for name in ('XDG_RUNTIME_DIR', 'TMPDIR', 'TEMP', 'TMP'):
        value = os.environ.get(name)
        if value:
            candidates.append(value)
    candidates += [job_base, WSL_RUN]
    found = []
    for candidate in candidates:
        if not candidate.startswith('/'):
            continue
        for form in (os.path.abspath(candidate), os.path.realpath(candidate)):
            if form != '/' and os.path.isdir(form) and not contains(SANDBOX_TMP, form) and form not in found:
                found.append(form)
    found.sort(key=len)
    return [mask for index, mask in enumerate(found) if not any(contains(outer, mask) for outer in found[:index])]

def credential_targets(homes, masks, cwd=None):
    found = []
    for home in homes:
        for name in ('auth.json', 'config.json'):
            if os.path.islink(home + '/' + name):
                target = os.path.realpath(home + '/' + name)
                overlaps_cwd = cwd is not None and (contains(cwd, target) or contains(target, cwd))
                hidden = (contains(SANDBOX_TMP, target) and not overlaps_cwd) or any(contains(mask, target) for mask in masks)
                if os.path.exists(target) and not hidden and target not in found:
                    found.append(target)
    return found

def resolve_cwd(raw, mode, homes, masks, job):
    if not raw.startswith('/'):
        raise Fail('the working directory must be an absolute path inside the distribution', 'config')
    real = os.path.realpath(raw)
    if not os.path.isdir(real):
        raise Fail('the working directory does not exist inside the distribution', 'config')
    if any(contains(home, real) for home in homes):
        raise Fail('the working directory lies inside the Freehand home', 'config')
    if contains(job, real):
        raise Fail('the working directory lies inside the job home', 'config')
    if mode == 'readonly':
        if real == SANDBOX_TMP or contains(real, job):
            raise Fail('the working directory is /tmp or holds the job home; run from another directory', 'config')
        if contains(SANDBOX_FH, real) or contains(real, SANDBOX_FH):
            raise Fail('the working directory overlaps ' + SANDBOX_FH + ', where the sandbox mounts the job home', 'config')
        if any(contains(mask, real) for mask in masks):
            raise Fail('the working directory lies inside a private, temporary or socket directory the sandbox must hide', 'config')
    return real

def env_program(rest):
    cleared, override = False, None
    while rest:
        token, rest = rest[0], rest[1:]
        name, sep, value = token.partition('=')
        if token == '--':
            program = rest[0] if rest else None
            break
        if token in ENV_VALUE_OPTS:
            rest = rest[1:]
        elif token in ('-', '-i', '--ignore-environment'):
            cleared = True
        elif token.startswith('--split-string=') or (token.startswith('-S') and len(token) > 2):
            rest = (value if token.startswith('--') else token[2:]).split() + rest
        elif token.startswith('-'):
            continue
        elif sep and name.isidentifier():
            override = value if name == 'PATH' else override
        else:
            program = token
            break
    else:
        return None
    path = override if override is not None else (os.defpath if cleared else os.environ.get('PATH', ''))
    if program is None or '/' in program:
        return program if program and os.path.isabs(program) else None
    return shutil.which(program, path=path)

def shebang_python(binary):
    try:
        with open(binary, 'rb') as handle:
            head = handle.read(512)
    except OSError:
        return None
    if not head.startswith(b'#!'):
        return None
    tokens = head[2:].split(NLB, 1)[0].decode('utf-8', 'replace').split()
    if not tokens:
        return None
    program = tokens[0]
    if os.path.basename(program) == 'env':
        program = env_program(tokens[1:])
    if program is None or not os.path.isabs(program) or not os.path.basename(program).startswith('python'):
        return None
    return program if os.access(program, os.X_OK) else None

def launcher_files(binary):
    real = os.path.realpath(binary)
    files = [real]
    interpreter = shebang_python(binary)
    if interpreter is not None:
        files += [interpreter, os.path.realpath(interpreter)]
    return files

def login_shell_value(name):
    if not name or name[0].isdigit() or not name.replace('_', 'a').isalnum():
        return None
    try:
        done = subprocess.run(['sh', '-lc', 'printenv $1', 'sh', name], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        return None
    lines = done.stdout.decode('utf-8', 'replace').splitlines()
    return nonempty(lines[-1]) if done.returncode == 0 and lines else None

def with_no_proxy(existing):
    items = [item.strip() for item in (existing or '').split(',') if item.strip()]
    return ','.join(items + [host for host in NO_PROXY_HOSTS if host not in items])

def read_auth_locked(home):
    try:
        fd = os.open(home + '/auth.lock', os.O_RDWR | os.O_CREAT, 384)
    except OSError:
        return read_json(home + '/auth.json')
    try:
        deadline = time.monotonic() + LOCK_WAIT_SEC
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise Fail('another Freehand process held the auth lock for more than %d s' % LOCK_WAIT_SEC, 'auth')
                time.sleep(0.1)
        try:
            return read_json(home + '/auth.json')
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)

def refresh_token(binary, home):
    interpreter = shebang_python(binary)
    if interpreter is None:
        return False
    env = {'FREEHAND_HOME': home}
    for name in ENV_ALLOW:
        if os.environ.get(name) is not None and (name == 'PATH' or 'PROXY' in name.upper() or 'CERT' in name or 'CA_BUNDLE' in name):
            env[name] = os.environ[name]
    code = NL.join(['import os, sys', 'sys.path[:] = [p for p in sys.path if p and os.path.abspath(p) != os.getcwd()]',
                    'from freehand.runtime.auth import Store', 'Store().access_token(force_refresh=True, timeout=55)'])
    for isolation in ('-I', '-E'):
        try:
            done = subprocess.run([interpreter, isolation, '-c', code], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, timeout=REFRESH_TIMEOUT_SEC, env=env, cwd=STATE['job'] or '/')
        except (OSError, subprocess.TimeoutExpired):
            return False
        if done.returncode == 0:
            return True
        if b'ModuleNotFoundError' not in done.stdout:
            return False
    return False

def lease_min_remaining(value):
    if type(value) is not int and (type(value) is not float or not math.isfinite(value)):
        return LEASE_MIN_REMAINING_SEC
    return math.ceil(min(LEASE_MAX_REMAINING_SEC, max(LEASE_MIN_REMAINING_SEC, value)))

def lease_account(binary, home, subject, min_remaining):
    def fresh():
        kind, data = read_auth_locked(home)
        login = valid_login(data) if kind == 'ok' else None
        if login is None or login[0] != subject:
            raise Fail('no usable ChatGPT login for the selected account was found inside the distribution; run freehand login there', 'auth')
        return login[1]
    account = fresh()
    if not nonempty(account.get('access_token')) or account_remaining(account) < min_remaining:
        refresh_token(binary, home)
        account = fresh()
    if not nonempty(account.get('access_token')) or account_remaining(account) < LEASE_USABLE_REMAINING_SEC:
        raise Fail('the ChatGPT access token expires in less than %d minutes and could not be refreshed; run freehand login inside the distribution' % (LEASE_USABLE_REMAINING_SEC // 60), 'auth')
    return account

def account_remaining(account):
    try:
        exp = float(account.get('expires_at') or 0)
    except (TypeError, ValueError, OverflowError):
        return 0.0
    return exp - time.time() if math.isfinite(exp) else 0.0

def stage_credentials(header, binary, home):
    endpoint = header['endpoint']
    auth_out = {'active': None, 'accounts': {}, 'api_keys': {}}
    extra_env, secrets = {}, []
    if endpoint['auth_mode'] == 'google' or endpoint['provider'] == 'copilot':
        raise Fail('google and copilot authentication are not supported through the WSL2 bridge', 'config')
    if endpoint['auth_mode'] == 'none':
        return auth_out, extra_env, secrets
    kind, auth = read_auth_locked(home)
    if kind == 'invalid':
        raise Fail('auth.json inside the distribution could not be read as a JSON object', 'auth')
    auth = auth if kind == 'ok' else {}
    def lookup(name):
        return nonempty(os.environ.get(name)) or stored_key(auth, name) or login_shell_value(name)
    route, name, value = select_route(endpoint, auth, lookup)
    if route == 'chatgpt':
        account = lease_account(binary, home, name, lease_min_remaining(header.get('lease_min_sec')))
        sentinel = 'agrmcp-lease-' + hashlib.sha256(header['lease_seed'].encode('utf-8')).hexdigest()[:32]
        fields = {}
        for field in LEASE_FIELDS:
            item = account.get(field)
            if isinstance(item, (str, int, float, bool)):
                fields[field] = item
            elif field == 'scopes' and isinstance(item, list):
                fields[field] = [scope for scope in item if isinstance(scope, str) and len(scope) <= 256][:64]
        fields['refresh_token'] = sentinel
        secrets = [fields['access_token'], sentinel]
        auth_out = {'active': name, 'accounts': {name: fields}, 'api_keys': {}}
        extra_env = {'FREEHAND_AUTH_BASE': AUTH_BASE, 'NO_PROXY': with_no_proxy(os.environ.get('NO_PROXY')),
                     'no_proxy': with_no_proxy(os.environ.get('no_proxy'))}
    elif route == 'invalid':
        raise Fail(CUSTOM_API_KEY_ENV_REQUIRED, 'config')
    elif route == 'missing_login':
        raise Fail('no ChatGPT login or ' + name + ' was found inside the distribution; run freehand login there or set ' + name, 'auth')
    elif route == 'api_key' and not value:
        raise Fail(name + ' is not set inside the distribution and no stored key was found; set it or run freehand login there', 'auth')
    elif route == 'api_key':
        auth_out['api_keys'][name] = value
        secrets = [value]
    return auth_out, extra_env, secrets

def git_root(start):
    current = start
    for _ in range(64):
        if os.path.exists(current + '/.git'):
            return current
        parent = os.path.dirname(current)
        if parent == current:
            return None
        current = parent
    return None

def build_config(header, mode, cwd, user_config):
    endpoint = header['endpoint']
    config = {'provider': endpoint['provider'], 'auth': endpoint['auth_mode']}
    if endpoint.get('api_base'):
        config['api_base'] = endpoint['api_base']
    if endpoint.get('explicit_key_env'):
        config['api_key_env'] = endpoint['explicit_key_env']
    servers = header.get('mcp_servers')
    config['mcp_servers'] = servers if mode == 'write' and isinstance(servers, dict) else {}
    user_projects = user_config.get('projects') if isinstance(user_config.get('projects'), dict) else {}
    roots = [cwd] + ([git_root(cwd)] if git_root(cwd) else [])
    trusted = {}
    if any(user_projects.get(path) == 'trusted' for path in roots) or user_projects.get(header['cwd']) == 'trusted':
        for path in roots + [header['cwd']]:
            trusted[path] = 'trusted'
    config['projects'] = trusted
    policy = user_config.get('shell_environment_policy') if isinstance(user_config.get('shell_environment_policy'), dict) else {}
    extra = [item for item in (policy.get('exclude') if isinstance(policy.get('exclude'), list) else []) if isinstance(item, str) and 0 < len(item) <= 256][:64]
    config['shell_environment_policy'] = {'inherit': 'all', 'ignore_default_excludes': False, 'exclude': list(dict.fromkeys(SHELL_EXCLUDES + extra))}
    return config

def write_private(path, text):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 256)
    with os.fdopen(fd, 'w') as handle:
        handle.write(text)

def child_environment(extra):
    env = {name: value for name, value in os.environ.items() if name in ENV_ALLOW or name.startswith('LC_')}
    env['PYTHONDONTWRITEBYTECODE'] = '1'
    env.update(extra)
    return env

def bwrap_command(header, job, cwd, masks, targets, binary, tail):
    bwrap = header.get('bwrap_path')
    if not clean_absolute_path(bwrap) or not os.path.isfile(bwrap) or not os.access(bwrap, os.X_OK):
        bwrap = shutil.which('bwrap')
    if bwrap is None:
        raise Fail('bwrap was not found on PATH inside the distribution')
    command = [bwrap, '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', SANDBOX_TMP]
    for mask in masks:
        command += ['--tmpfs', mask]
    if contains(SANDBOX_TMP, cwd):
        command += ['--ro-bind', cwd, cwd]
    for target in targets:
        command += ['--tmpfs', target] if os.path.isdir(target) else ['--ro-bind', '/dev/null', target]
    command += ['--bind', job, SANDBOX_FH, '--ro-bind', job + '/config.json', SANDBOX_FH + '/config.json',
                '--unshare-user', '--cap-drop', 'ALL', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session',
                '--chdir', cwd, '--', binary] + tail
    return command

def landlock_command(header, job, cwd, masks, targets, binary, tail):
    script = header.get('landlock_script')
    if not isinstance(script, str) or not script:
        raise Fail('the Landlock launcher was not provided', 'config')
    layers = [['/', 1], [SANDBOX_TMP, 0], ['/dev', 0]] + [[mask, 0] for mask in masks]
    if contains(SANDBOX_TMP, cwd):
        layers.append([cwd, 1])
    layers += [[target, 0] for target in targets]
    identities = []
    for path, visible in layers:
        if not visible:
            try:
                info = os.stat(path)
                identities.append([str(info.st_dev), str(info.st_ino)])
            except OSError:
                pass
    policy = {'mode': 'run', 'arch': os.uname().machine, 'min_abi': 3, 'max_rules': 4096, 'cwd': cwd, 'layers': layers,
              'hidden_ids': identities, 'rw': [job], 'dev_read': DEV_READ, 'dev_write': DEV_WRITE,
              'orch_pid': os.getpid(), 'orch_pgid': os.getpgid(0)}
    return [sys.executable, '-I', '-S', '-B', '-c', script, json.dumps(policy), '--', binary] + tail

def secret_redactor(secrets):
    patterns = set()
    for secret in secrets:
        if len(secret) >= 8:
            try:
                patterns.add(secret.encode('utf-8'))
                for ascii_only in (False, True):
                    patterns.add(json.dumps(secret, ensure_ascii=ascii_only)[1:-1].encode('utf-8'))
            except UnicodeEncodeError:
                raise Fail('a staged credential is not valid UTF-8', 'auth')
    if not patterns:
        return None, 0, False
    ordered = sorted(patterns, key=lambda p: (-len(p), p))
    redactor = re.compile(b'|'.join(re.escape(p) for p in ordered))
    return redactor, len(ordered[0]) - 1, any(NLB in p for p in ordered)

def relay(source, target, redactor, tail_keep, has_nl):
    buf = b''
    while True:
        try:
            chunk = os.read(source, READ_CHUNK)
        except OSError:
            return
        buf += chunk
        end = len(buf)
        if chunk and redactor is not None:
            # Keep raw lookahead: replacing a short match too soon could expose the end of a longer secret.
            end = max(0, end - tail_keep)
            line_end = 0 if has_nl else buf.rfind(NLB) + 1
            if end > line_end:
                for match in redactor.finditer(buf):
                    if match.start() >= end:
                        break
                    if match.end() > end:
                        end = match.end()
                        break
            else:
                # With no LF in any pattern, completed lines never need lookahead.
                end = line_end
        if end:
            ready, buf = buf[:end], buf[end:]
            view = memoryview(redactor.sub(b'[REDACTED]', ready) if redactor is not None else ready)
            try:
                while view:
                    view = view[os.write(target, view):]
            except OSError:
                terminate_group()
                return
        if not chunk:
            return

def feed(stream, prompt):
    try:
        stream.write(prompt)
        stream.close()
    except OSError:
        pass

def watch_stdin():
    try:
        sys.stdin.buffer.read(1)
    except OSError:
        pass
    terminate_group()

def run():
    for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(number, on_signal)
    header, prompt = read_frame()
    mode = header.get('mode')
    if mode not in ('readonly', 'write'):
        raise Fail('the bootstrap header names an unknown mode', 'config')
    binary = text_field(header.get('freehand'), 'freehand')
    cwd_raw = text_field(header.get('cwd'), 'cwd')
    arguments = header.get('args')
    if not isinstance(arguments, list) or not all(isinstance(item, str) and chr(0) not in item for item in arguments):
        raise Fail('the bootstrap header arguments are invalid', 'config')
    if not binary.startswith('/') or not isinstance(header.get('endpoint'), dict):
        raise Fail('the bootstrap header is incomplete', 'config')
    sandbox = header.get('sandbox')
    if mode == 'readonly' and sandbox not in ('bwrap', 'landlock'):
        raise Fail('a readonly run needs a verified bwrap or Landlock sandbox')
    if not os.access(binary, os.X_OK):
        raise Fail('the freehand executable was not found inside the distribution: ' + binary, 'config')
    homes = real_freehand_homes(header.get('freehand_home'))
    real_home = homes[0]
    base, job = make_job_home(text_field(header.get('job_name'), 'job_name'))
    masks = compute_masks(homes, base)
    cwd = resolve_cwd(cwd_raw, mode, homes, masks, job)
    targets = credential_targets(homes, masks, cwd) if mode == 'readonly' else []
    if any(contains(target, cwd) for target in targets):
        raise Fail('the working directory lies inside a credential symlink target the sandbox must hide', 'config')
    if mode == 'readonly':
        for path in launcher_files(binary):
            if contains(SANDBOX_TMP, path) or any(contains(mask, path) for mask in masks + targets):
                raise Fail('the freehand executable (or its interpreter) lies in a directory the readonly sandbox must hide')
    config_kind, user_config = read_json(real_home + '/config.json')
    if config_kind == 'invalid':
        raise Fail('config.json inside the distribution could not be read as a JSON object', 'config')
    user_config = user_config if config_kind == 'ok' else {}
    auth_out, extra_env, secrets = stage_credentials(header, binary, real_home)
    redaction = secret_redactor(secrets)
    write_private(job + '/auth.json', json.dumps(auth_out) + NL)
    write_private(job + '/config.json', json.dumps(build_config(header, mode, cwd, user_config)) + NL)
    if mode == 'readonly':
        fh_home, tmp_dir = SANDBOX_FH, SANDBOX_FH + '/tmp'
        build = bwrap_command if sandbox == 'bwrap' else landlock_command
        command = build(header, job, cwd, masks, targets, binary, arguments)
        if sandbox == 'landlock':
            fh_home, tmp_dir = job, job + '/tmp'
    else:
        fh_home, tmp_dir = job, job + '/tmp'
        command = [binary] + arguments
    env_extra = dict(extra_env)
    env_extra.update({'FREEHAND_HOME': fh_home, 'HOME': fh_home + '/home', 'TMPDIR': tmp_dir})
    if mode == 'readonly' and sandbox == 'landlock':
        env_extra.update({'TEMP': tmp_dir, 'TMP': tmp_dir})
    proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            env=child_environment(env_extra), cwd=cwd if mode == 'write' else '/', start_new_session=True, close_fds=True)
    STATE['proc'] = proc
    if STATE['signal'] is not None:
        terminate_group()
    workers = [threading.Thread(target=feed, args=(proc.stdin, prompt)),
               threading.Thread(target=relay, args=(proc.stdout.fileno(), 1, *redaction)),
               threading.Thread(target=relay, args=(proc.stderr.fileno(), 2, *redaction))]
    if header.get('exit_on_stdin_eof') is True:
        workers.append(threading.Thread(target=watch_stdin))
    for worker in workers:
        worker.daemon = True
        worker.start()
    code = proc.wait()
    terminate_group()
    for worker in workers[:3]:
        worker.join(KILL_DELAY_SEC + 3)
    return 128 - code if code < 0 else code

code = EXIT_CODE
try:
    code = run()
except Fail as failure:
    say(failure.args[0] if failure.args else 'failed', failure.args[1] if len(failure.args) > 1 else 'sandbox')
except BaseException as error:
    say('internal error (%s)' % type(error).__name__)
finally:
    kill_group(signal.SIGKILL)
    if STATE['job'] is not None:
        remove_tree(STATE['job'])
os._exit(code)
`;

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

export type WslExecRunner = (
  command: string,
  args: string[],
  opts: { timeoutMs: number; input?: string; env?: NodeJS.ProcessEnv },
) => Promise<{
  stdout: Buffer | string;
  stderr: Buffer | string;
  exitCode: number | null;
  timedOut?: boolean;
  spawnErrorCode?: string;
}>;

export interface WslFreehandProbeResult {
  wslAvailable: boolean;
  distro?: string;
  freehandInstalled: boolean;
  freehandPath?: string;
  freehandHome?: string;
  wslBwrapPath?: string;
  freehandVersion?: string;
  versionSupported: boolean;
  authStatus: "ready" | "unauthenticated" | "unknown";
  authDetail?: string;
  sandbox: FreehandSandboxProbeResult;
  wslSandboxKind?: "bwrap" | "landlock";
  diagnostic: string;
}

export interface WslFreehandProbeOptions {
  endpoint: FreehandEndpointConfig;
  platform?: NodeJS.Platform;
  preferredDistro?: string;
  wslBinary?: string;
  timeoutMs?: number;
  refresh?: boolean;
  execRunner?: WslExecRunner;
  env?: NodeJS.ProcessEnv;
}

interface CachedProbe {
  at: number;
  result: WslFreehandProbeResult;
}

const probeCache = new Map<string, CachedProbe>();

export function clearWslProbeCache(): void {
  probeCache.clear();
}

function cloneResult(result: WslFreehandProbeResult): WslFreehandProbeResult {
  return { ...result, sandbox: { ...result.sandbox } };
}

function cacheKey(opts: WslFreehandProbeOptions, wslBinary: string): string {
  const { endpoint } = opts;
  return [
    wslBinary, opts.preferredDistro ?? "", endpoint.provider, endpoint.apiBase ?? "", endpoint.apiKeyEnv ?? "", endpoint.authMode,
  ].join("\0");
}

function rememberProbe(key: string, result: WslFreehandProbeResult, now: number): void {
  probeCache.delete(key);
  probeCache.set(key, { at: now, result: cloneResult(result) });
  while (probeCache.size > MAX_PROBE_CACHE_ENTRIES) probeCache.delete(probeCache.keys().next().value!);
}

function unavailable(reason: string, extra: Partial<WslFreehandProbeResult> = {}): WslFreehandProbeResult {
  return {
    wslAvailable: false, freehandInstalled: false, versionSupported: false, authStatus: "unknown",
    sandbox: { available: false, reason }, diagnostic: reason, ...extra,
  };
}

function errorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

function appendCapped(chunks: Buffer[], total: { bytes: number }, chunk: Buffer): void {
  if (total.bytes >= MAX_OUTPUT_BYTES) return;
  const kept = chunk.subarray(0, MAX_OUTPUT_BYTES - total.bytes);
  chunks.push(kept);
  total.bytes += kept.length;
}

/** The real runner: spawns the command with Buffer output (UTF-16 safe), a hard timeout and a cap on each stream. */
const defaultWslExecRunner: WslExecRunner = (command, args, opts) => new Promise((resolvePromise) => {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const outSize = { bytes: 0 };
  const errSize = { bytes: 0 };
  let settled = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (exitCode: number | null, spawnErrorCode?: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolvePromise({
      stdout: Buffer.concat(out), stderr: Buffer.concat(err), exitCode, ...(timedOut ? { timedOut: true } : {}),
      ...(spawnErrorCode !== undefined ? { spawnErrorCode } : {}),
    });
  };
  let child;
  try {
    child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...(opts.env ? { env: opts.env } : {}) });
  } catch (error) {
    finish(null, errorCode(error) ?? "SPAWN_FAILED");
    return;
  }
  timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
    // A killed wsl.exe may leave its pipes open through a grandchild: do not wait for `close`.
    setTimeout(() => finish(null), 1000).unref();
  }, opts.timeoutMs);
  child.stdout.on("data", (chunk: Buffer) => appendCapped(out, outSize, chunk));
  child.stderr.on("data", (chunk: Buffer) => appendCapped(err, errSize, chunk));
  child.on("error", (error) => finish(null, errorCode(error) ?? "SPAWN_FAILED"));
  child.on("close", (code) => finish(code));
  child.stdin.on("error", () => undefined);
  child.stdin.end(opts.input ?? "");
});

/** The environment `wsl.exe` runs the probe with: no `WSLENV` (nothing is forwarded into the distribution) and UTF-8 output. */
function probeEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) if (name.toUpperCase() !== "WSLENV") env[name] = value;
  env.WSL_UTF8 = "1";
  return env;
}

function effectiveApiBase(endpoint: FreehandEndpointConfig): string {
  return endpoint.apiBase || FREEHAND_DEFAULT_API_BASE[endpoint.provider];
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

/** The endpoint facts the in-distribution routing needs, computed once on the host with the same rules as the host adapter. */
function routingEndpoint(endpoint: FreehandEndpointConfig): Record<string, unknown> {
  const fallback = FREEHAND_DEFAULT_API_BASE[endpoint.provider];
  const base = stripTrailingSlashes(effectiveApiBase(endpoint));
  return {
    provider: endpoint.provider,
    ...(endpoint.apiBase ? { api_base: endpoint.apiBase } : {}),
    ...(endpoint.apiKeyEnv ? { explicit_key_env: endpoint.apiKeyEnv } : {}),
    auth_mode: endpoint.authMode,
    key_env: endpoint.apiKeyEnv || FREEHAND_DEFAULT_API_KEY_ENV[endpoint.provider],
    official: endpoint.provider === "openai-responses" && base === stripTrailingSlashes(FREEHAND_DEFAULT_API_BASE["openai-responses"]),
    default_base: fallback !== "" && base === stripTrailingSlashes(fallback),
  };
}

/** A reason this endpoint cannot be served through the bridge, or undefined; no WSL state is needed to know it. */
function endpointProblem(endpoint: FreehandEndpointConfig): string | undefined {
  if (endpoint.provider === "openai-chat" && !endpoint.apiBase) return "Freehand openai-chat requires api_base (for example https://api.deepseek.com/v1).";
  const problem = freehandChatGptRouteProblem(endpoint) ?? freehandRouteCombinationProblem(endpoint);
  if (problem !== undefined) return problem;
  if (endpoint.authMode === "google" || endpoint.provider === "copilot") {
    return "Google and Copilot authentication are not supported through the WSL2 bridge.";
  }
  if (endpoint.authMode === "none" && endpoint.provider === "anthropic") return "Freehand's anthropic provider needs an API key; auth \"none\" is rejected.";
  if (!endpoint.apiKeyEnv && routingEndpoint(endpoint).default_base === false &&
      (endpoint.authMode === "api_key" || endpoint.provider === "anthropic")) return CUSTOM_API_KEY_ENV_REQUIRED;
  return undefined;
}

/** A Python string literal (as an expression) for any JSON value: a JSON string is a valid Python string literal. */
function pythonJsonLiteral(value: unknown): string {
  return JSON.stringify(JSON.stringify(value));
}

function buildProbeScript(endpoint: FreehandEndpointConfig, authSkipped: boolean): string {
  const routing = {
    ...routingEndpoint(endpoint), ...(authSkipped ? { auth_skip: true } : {}),
    known_providers: [...FREEHAND_PROVIDERS], known_auth_modes: [...FREEHAND_AUTH_MODES],
  };
  return `${SHARED_PYTHON}\nENDPOINT = json.loads(${pythonJsonLiteral(routing)})\n${PROBE_PYTHON_BODY}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function cleanAbsolutePosixPath(value: unknown): string | undefined {
  return typeof value === "string" && value.startsWith("/") && !/[\u0000\r\n]/.test(value) ? value : undefined;
}

interface ParsedProbe {
  freehand: Record<string, unknown>;
  auth: Record<string, unknown> | null;
  bwrap: Record<string, unknown>;
  landlock: Record<string, unknown>;
  /** The distribution's `config.json` verdict (`kind`: `ok`, `missing` or `invalid`), when the probe reported one. */
  config?: Record<string, unknown>;
}

/** The probe's single marker line, parsed and shape-checked; undefined when it is missing or malformed. */
function parseProbeOutput(stdout: string): ParsedProbe | undefined {
  const line = stdout.split("\n").map((entry) => entry.trim()).reverse().find((entry) => entry.startsWith(PROBE_MARKER));
  if (line === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(PROBE_MARKER.length));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.v !== 1) return undefined;
  const { freehand, auth, bwrap, landlock, config } = parsed;
  if (!isRecord(freehand) || !isRecord(bwrap) || !isRecord(landlock) || (auth !== null && !isRecord(auth))) return undefined;
  if (config !== undefined && !isRecord(config)) return undefined;
  return { freehand, auth: auth ?? null, bwrap, landlock, ...(config !== undefined ? { config } : {}) };
}

function sandboxFromProbe(distro: string, parsed: ParsedProbe, wslBinary: string): { sandbox: FreehandSandboxProbeResult; kind?: "bwrap" | "landlock" } {
  // A broken config.json inside the distribution makes every run fail, so the sandbox is never reported usable (as natively).
  if (parsed.config?.kind === "invalid") {
    const detail = optionalString(parsed.config.detail) ?? "config.json inside the distribution could not be read as a JSON object";
    return {
      sandbox: {
        available: false, backend: "wsl2", binaryPath: wslBinary, wslDistro: distro,
        reason: oneLine(`Windows WSL2 (${distro}) readonly sandbox stays unverified until the Freehand config.json is repaired: ${detail}.`),
      },
    };
  }
  if (parsed.bwrap.ok === true) {
    return {
      kind: "bwrap",
      sandbox: { available: true, backend: "wsl2", binaryPath: wslBinary, wslDistro: distro, detail: `Windows WSL2 (${distro}, bwrap)` },
    };
  }
  const abi = typeof parsed.landlock.abi === "number" && Number.isInteger(parsed.landlock.abi) ? parsed.landlock.abi : undefined;
  if (parsed.landlock.ok === true && abi !== undefined && abi >= 3) {
    return {
      kind: "landlock",
      sandbox: {
        available: true, backend: "wsl2", binaryPath: wslBinary, wslDistro: distro, abi,
        detail: `Windows WSL2 (${distro}, Landlock ABI v${abi} + seccomp)`,
      },
    };
  }
  const bwrapReason = optionalString(parsed.bwrap.reason) ?? "bwrap is unavailable";
  const landlockReason = optionalString(parsed.landlock.reason) ?? "Landlock is unavailable";
  return {
    sandbox: {
      available: false, backend: "wsl2", binaryPath: wslBinary, wslDistro: distro,
      reason: oneLine(`Windows WSL2 (${distro}) has no usable readonly sandbox: ${bwrapReason}; ${landlockReason}.`),
    },
  };
}

function installGuidance(distro: string): string {
  return `Install Freehand inside the WSL2 distribution (wsl.exe -d ${distro}, then follow the Freehand install guide and run \`freehand login\`).`;
}

/**
 * Offline WSL2 diagnostics for Freehand on Windows. Step A lists the distributions (`wsl.exe -l -v`) and selects a WSL2
 * one; step B runs one bounded script inside it. Any timeout, spawn failure or malformed output fails closed (the sandbox
 * is reported unavailable). Verdicts are cached for five minutes (timeouts and spawn failures are not).
 */
export async function probeWslFreehand(opts: WslFreehandProbeOptions): Promise<WslFreehandProbeResult> {
  if ((opts.platform ?? process.platform) !== "win32") return unavailable("Windows WSL2 bridge is only available on Windows.");
  const wslBinary = opts.wslBinary ?? resolveSystemWslBinary(opts.env ?? process.env);
  const key = cacheKey(opts, wslBinary);
  const now = Date.now();
  if (opts.refresh !== true) {
    const entry = probeCache.get(key);
    if (entry !== undefined && now - entry.at <= PROBE_CACHE_TTL_MS) return cloneResult(entry.result);
    probeCache.delete(key);
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const run = opts.execRunner ?? defaultWslExecRunner;
  const env = probeEnvironment(opts.env ?? process.env);

  // Step A: pick a WSL2 distribution.
  const listing = await run(wslBinary, WSL_LIST_ARGS, { timeoutMs, env });
  if (listing.spawnErrorCode !== undefined) {
    return unavailable(`${wslBinary} could not be started (${listing.spawnErrorCode}). Install WSL2 with \`wsl --install\` from an elevated PowerShell, then install Freehand inside it.`);
  }
  if (listing.timedOut === true) return unavailable(`\`${wslBinary} -l -v\` did not answer within ${timeoutMs} ms.`);
  const distros = parseWslDistroList(decodeWslOutput(listing.stdout));
  if (distros.length === 0) {
    const detail = oneLine(decodeWslOutput(listing.stderr) || decodeWslOutput(listing.stdout)).slice(0, 200);
    const result = unavailable(
      `WSL reports no installed distribution${detail ? ` (${detail})` : ""}. Install one with \`wsl --install -d Ubuntu\` (WSL2), then install Freehand inside it.`);
    rememberProbe(key, result, now);
    return result;
  }
  const selected = selectWsl2Distro(distros, opts.preferredDistro);
  if (selected === undefined) {
    const wsl1 = distros.filter((distro) => distro.version === 1).map((distro) => distro.name);
    const result = unavailable(
      `No WSL2 distribution is installed${wsl1.length > 0 ? ` (WSL1 only: ${wsl1.join(", ")}; WSL1 is never used)` : ""}. ` +
      `Convert one with \`wsl --set-version <name> 2\` or install a new one with \`wsl --install -d Ubuntu\`, then install Freehand inside it.`);
    rememberProbe(key, result, now);
    return result;
  }
  const distro = selected.name;
  const preferredNote = opts.preferredDistro && opts.preferredDistro.toLowerCase() !== distro.toLowerCase()
    ? ` The preferred distribution ${JSON.stringify(opts.preferredDistro)} is not an available WSL2 distribution.` : "";

  // Step B: one bounded offline script inside the distribution.
  const problem = endpointProblem(opts.endpoint);
  const script = buildProbeScript(opts.endpoint, problem !== undefined);
  // `--exec` runs `sh` directly (never the user's `$SHELL -c`); `sh -l` still gives the login PATH that finds `freehand`.
  const probe = await run(wslBinary, ["-d", distro, WSL_EXEC_OPTION, "sh", "-lc", "exec python3 -I -S -B -"], {
    timeoutMs: Math.max(timeoutMs, MIN_PROBE_SCRIPT_TIMEOUT_MS), input: script, env,
  });
  const failed = (reason: string, cache: boolean): WslFreehandProbeResult => {
    const result = unavailable(`${reason}${preferredNote}`, { wslAvailable: true, distro });
    result.sandbox = { available: false, backend: "wsl2", binaryPath: wslBinary, wslDistro: distro, reason: oneLine(reason) };
    if (cache) rememberProbe(key, result, now);
    return result;
  };
  if (probe.spawnErrorCode !== undefined) return failed(`The probe could not be started inside WSL2 distribution ${distro} (${probe.spawnErrorCode}).`, false);
  if (probe.timedOut === true) return failed(`The probe inside WSL2 distribution ${distro} timed out; the readonly sandbox stays unverified.`, false);
  const parsed = parseProbeOutput(decodeWslOutput(probe.stdout));
  if (parsed === undefined) {
    const detail = oneLine(decodeWslOutput(probe.stderr)).slice(-200);
    return failed(
      `The probe inside WSL2 distribution ${distro} produced no valid result (exit ${probe.exitCode ?? "n/a"}${detail ? `: ${detail}` : ""}). ` +
      "It needs python3 in the distribution.", true);
  }

  const installed = parsed.freehand.installed === true;
  const freehandPath = optionalString(parsed.freehand.path);
  const freehandHome = cleanAbsolutePosixPath(parsed.freehand.home);
  const wslBwrapPath = parsed.bwrap.ok === true ? cleanAbsolutePosixPath(parsed.bwrap.path) : undefined;
  const freehandVersion = optionalString(parsed.freehand.version);
  const versionSupported = installed && parsed.freehand.supported === true;
  const { sandbox, kind } = sandboxFromProbe(distro, parsed, wslBinary);
  let authStatus: WslFreehandProbeResult["authStatus"] = "unknown";
  let authDetail: string | undefined;
  if (problem !== undefined) {
    authStatus = "unauthenticated";
    authDetail = problem;
  } else if (parsed.auth !== null) {
    const status = parsed.auth.status;
    if (status === "ready" || status === "unauthenticated" || status === "unknown") authStatus = status;
    authDetail = optionalString(parsed.auth.detail);
  }

  const notes: string[] = [];
  if (!installed) notes.push(installGuidance(distro));
  else if (!versionSupported) {
    notes.push(freehandVersion === undefined
      ? `The Freehand version inside ${distro} could not be determined (${optionalString(parsed.freehand.error) ?? "unknown"}); ${MIN_FREEHAND_VERSION} or newer is required.`
      : `Freehand ${freehandVersion} inside ${distro} is older than ${MIN_FREEHAND_VERSION}; upgrade it with \`freehand update\`.`);
  }
  if (authStatus !== "ready" && authDetail !== undefined) notes.push(authDetail);
  if (!sandbox.available && sandbox.reason !== undefined) notes.push(sandbox.reason);
  const result: WslFreehandProbeResult = {
    wslAvailable: true,
    distro,
    freehandInstalled: installed,
    ...(freehandPath !== undefined ? { freehandPath } : {}),
    ...(freehandHome !== undefined ? { freehandHome } : {}),
    ...(wslBwrapPath !== undefined ? { wslBwrapPath } : {}),
    ...(freehandVersion !== undefined ? { freehandVersion } : {}),
    versionSupported,
    authStatus,
    ...(authDetail !== undefined ? { authDetail } : {}),
    sandbox,
    ...(kind !== undefined ? { wslSandboxKind: kind } : {}),
    diagnostic: notes.length > 0
      ? `${notes.join(" ")}${preferredNote}`
      : `Freehand ${freehandVersion ?? ""} is ready in WSL2 distribution ${distro} (${sandbox.detail ?? "sandbox verified"}).${preferredNote}`.replace("  ", " "),
  };
  rememberProbe(key, result, now);
  return result;
}

// ---------------------------------------------------------------------------
// Invocation
// ---------------------------------------------------------------------------

export interface FreehandWslInvocationInput {
  distro: string;
  /** Required for `mode === "readonly"` (the sandbox the probe verified); unused for `"write"`. */
  wslSandboxKind?: "bwrap" | "landlock";
  mode: "readonly" | "write";
  /** The working directory as Windows sees it; translated with {@link translateWindowsPathToWsl}. */
  cwd: string;
  /** Absolute path of `freehand` inside the distribution. */
  freehandPath: string;
  /** Probe-resolved paths inside the distribution; the supervisor has local fallbacks when omitted. */
  freehandHome?: string;
  wslBwrapPath?: string;
  /** Managed CLI arguments (`-p -` reads the prompt from stdin). */
  freehandArgs: string[];
  endpoint: FreehandEndpointConfig;
  mcpServers: Record<string, unknown>;
  /** Only used to derive the deterministic lease seed and the job directory name. */
  jobId: string;
  prompt: string;
  expectedRunSec?: number;
  env?: NodeJS.ProcessEnv;
  wslBinary?: string;
  platform?: NodeJS.Platform;
}

export interface FreehandWslInvocation {
  command: string;
  args: string[];
  /** One JSON header line, then the prompt: neither the credentials' source nor the prompt is ever on `wsl.exe`'s argv. */
  stdinPayload: string;
  sandboxLauncher: boolean;
  usesChatGptLease: boolean;
  warnings: string[];
}

function assertCleanText(value: string, what: string, maxChars: number): void {
  if (typeof value !== "string" || value === "" || value.length > maxChars || /[\u0000\r\n]/.test(value)) {
    throw adapterError("CONFIG_INVALID", `The WSL2 bridge refused ${what}: it is empty, too long or contains a NUL byte or a line break.`, false);
  }
}

/**
 * True when the supervisor may stage a ChatGPT lease for this endpoint (the host cannot see the distribution's login
 * state): `auth = "chatgpt"`, or `auth = "auto"` on the official OpenAI Responses endpoint without an explicit
 * `api_key_env` that the routing would try first (the in-distribution `select_route` treats `OPENAI_API_KEY` as the default).
 */
function mayUseChatGptLease(endpoint: FreehandEndpointConfig): boolean {
  if (endpoint.authMode === "chatgpt") return true;
  if (endpoint.authMode !== "auto" || endpoint.provider !== "openai-responses") return false;
  const explicitKeyOverride = Boolean(endpoint.apiKeyEnv) && endpoint.apiKeyEnv !== FREEHAND_DEFAULT_API_KEY_ENV["openai-responses"];
  return routingEndpoint(endpoint).official === true && !explicitKeyOverride;
}

/**
 * Builds the `wsl.exe` command of one Freehand run inside WSL2. Throws (fail-closed) for a platform other than Windows, a
 * distribution name that could be read as an option, an invalid or UNC working directory (`INVALID_CWD`), a readonly run
 * without a verified sandbox kind (`SANDBOX_UNAVAILABLE`) and an endpoint the bridge cannot serve (`CONFIG_INVALID`).
 */
export function buildFreehandWslInvocation(input: FreehandWslInvocationInput): FreehandWslInvocation {
  if ((input.platform ?? process.platform) !== "win32") {
    throw adapterError("HARNESS_UNAVAILABLE", "The Windows WSL2 bridge is only available on Windows.", false);
  }
  if (input.mode !== "readonly" && input.mode !== "write") throw adapterError("INVALID_INPUT", "The WSL2 bridge needs mode readonly or write.", false);
  assertCleanText(input.distro, "the distribution name", MAX_DISTRO_NAME_CHARS);
  if (input.distro.startsWith("-")) throw adapterError("CONFIG_INVALID", "The WSL2 distribution name may not start with '-'.", false);
  assertCleanText(input.jobId, "the job id", MAX_ARG_CHARS);
  assertCleanText(input.freehandPath, "the freehand path", MAX_ARG_CHARS);
  if (!input.freehandPath.startsWith("/")) throw adapterError("CONFIG_INVALID", "The WSL2 freehand path must be an absolute POSIX path.", false);
  if (input.freehandArgs.length > MAX_ARGS || !input.freehandArgs.every((arg) => typeof arg === "string" && arg.length <= MAX_ARG_CHARS && !arg.includes("\u0000"))) {
    throw adapterError("CONFIG_INVALID", "The Freehand arguments are not a bounded list of NUL-free strings.", false);
  }
  const kind = input.wslSandboxKind;
  if (input.mode === "readonly" && kind !== "bwrap" && kind !== "landlock") {
    throw sandboxUnavailable("The WSL2 readonly sandbox is not verified (run the WSL2 probe first), so the Freehand run cannot start.");
  }
  const cwd = translateWindowsPathToWsl(input.cwd, input.distro);
  if (!cwd.ok) throw adapterError("INVALID_CWD", `The working directory cannot be used inside WSL2: ${cwd.reason}`, false);
  const problem = endpointProblem(input.endpoint);
  if (problem !== undefined) throw adapterError("CONFIG_INVALID", problem, false);

  const freehandHome = cleanAbsolutePosixPath(input.freehandHome);
  const wslBwrapPath = cleanAbsolutePosixPath(input.wslBwrapPath);
  const expectedRunSec = input.expectedRunSec ?? 0;
  const leaseMinSec = Number.isFinite(expectedRunSec) && expectedRunSec > 0
    ? Math.min(LEASE_MAX_REMAINING_SEC, Math.max(LEASE_MIN_REMAINING_SEC, Math.ceil(expectedRunSec + LEASE_STARTUP_BUFFER_SEC)))
    : undefined;
  const jobDigest = createHash("sha256").update(input.jobId).digest("hex");
  const header = {
    v: SUPERVISOR_FRAME_VERSION,
    supervisor: WSL_SUPERVISOR_SCRIPT,
    mode: input.mode,
    sandbox: input.mode === "readonly" ? kind : null,
    cwd: cwd.wslPath,
    freehand: input.freehandPath,
    ...(freehandHome !== undefined ? { freehand_home: freehandHome } : {}),
    ...(wslBwrapPath !== undefined ? { bwrap_path: wslBwrapPath } : {}),
    ...(leaseMinSec !== undefined ? { lease_min_sec: leaseMinSec } : {}),
    args: input.freehandArgs,
    endpoint: routingEndpoint(input.endpoint),
    // A readonly worker never loads MCP, whatever the caller passed.
    mcp_servers: input.mode === "readonly" ? {} : input.mcpServers,
    lease_seed: createHash("sha256").update(`${LEASE_SEED_LABEL}\0${input.jobId}`).digest("hex"),
    job_name: `${JOB_NAME_PREFIX}${jobDigest.slice(0, JOB_NAME_HASH_CHARS)}`,
    // The runner ends stdin right after the prompt, so a clean EOF is not a sign that the parent is gone.
    exit_on_stdin_eof: false,
    prompt_bytes: Buffer.byteLength(input.prompt, "utf8"),
    ...(input.mode === "readonly" && kind === "landlock" ? { landlock_script: WSL_LANDLOCK_LAUNCHER_SCRIPT } : {}),
  };
  if (WSL_BOOTSTRAP_LOADER.length > MAX_BOOTSTRAP_LOADER_CHARS) {
    throw adapterError("CONFIG_INVALID", "The WSL2 bootstrap loader exceeds the Windows command-line budget.", false);
  }
  const warnings = input.mode === "readonly" ? [FREEHAND_WSL_WINDOWS_DRIVES_WARNING] : [FREEHAND_WSL_UNSANDBOXED_WRITE_WARNING];
  return {
    command: input.wslBinary ?? resolveSystemWslBinary(input.env ?? process.env),
    args: ["-d", input.distro, WSL_EXEC_OPTION, "python3", "-I", "-S", "-B", "-c", WSL_BOOTSTRAP_LOADER],
    stdinPayload: `${JSON.stringify(header)}\n${input.prompt}`,
    sandboxLauncher: input.mode === "readonly",
    usesChatGptLease: mayUseChatGptLease(input.endpoint),
    warnings,
  };
}
