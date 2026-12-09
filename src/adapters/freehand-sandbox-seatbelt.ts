/** macOS readonly sandbox for Freehand. Seatbelt filters paths in place; it cannot rebind the shared Linux topology. */
import { once } from "node:events";
import { constants, lstatSync, statSync } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { release, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { redactSecrets } from "../logging.js";
import { resolveShebangPython } from "./freehand-credentials.js";
import {
  JOB_HOME_DIR_NAME,
  computeFreehandSandboxTopology,
  containsPath,
  oneLine,
  realOrResolved,
  sandboxUnavailable,
  type FreehandBwrapInput,
  type FreehandReadonlyLaunch,
  type FreehandSandboxProbeResult,
  type FreehandSandboxTopology,
} from "./freehand-sandbox.js";
import { execProbe, type ProbeOutput } from "./probe-utils.js";

export const SEATBELT_BINARY = "/usr/bin/sandbox-exec";
export const SEATBELT_STDERR_PREFIX = "sandbox-exec:";
export const SEATBELT_RUNTIME_DIR_PREFIX = "agrmcp-fh-seatbelt-";

const UNSUPPORTED_PLATFORM = "macOS Seatbelt (sandbox-exec) is only available on macOS.";
const SELF_TEST_TIMEOUT_MS = 15_000;
const SELF_TEST_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_SELF_TEST_CACHE_ENTRIES = 64;
const MAX_POLICY_BYTES = 64 * 1024;
const MAX_TIMEOUT_MS = 0x7fffffff;
// Darwin sockaddr_un.sun_path has 104 bytes, including the terminating NUL.
const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const READ_ONLY_FILE_MODE = 0o400;
const PERMISSION_BITS = 0o7777;
const PROBE_FILE_CONTENT = "agrmcp seatbelt probe fixture\n";
const JOB_TMP_DIR_NAME = "tmp";
const JOB_CONFIG_NAME = "config.json";
const JOB_AUTH_NAME = "auth.json";
const HOST_TEMP_ENV = ["TMPDIR", "TEMP", "TMP"] as const;
const BASE_EXTRA_ENV = { PYTHONDONTWRITEBYTECODE: "1", GIT_OPTIONAL_LOCKS: "0" } as const;

/** Apple's compiler and profile application errors, not incidental mentions of Seatbelt in worker output. */
export function isSeatbeltSandboxDiagnostic(stderr: string): boolean {
  return stderr.split(/\r?\n/).some((line) => {
    const text = line.trimStart();
    return text.startsWith(SEATBELT_STDERR_PREFIX) || /^sandbox_(?:compile|apply|init)[a-z_]*:/.test(text);
  });
}

export interface SeatbeltProfileSpec {
  profile: string;
  params: Record<string, string>;
}

export interface FreehandSeatbeltProfileOptions {
  jobFhHome: string;
  jobTmp: string;
  /** Optional dedicated root shared by scoped jobs; the caller places this job's home and tmp below it. */
  privateRuntimeRoot?: string;
  /** These masks never get exceptions (Freehand homes, config, plans, locks, sockets, and extras). */
  deniedDirs?: readonly string[];
  deniedFiles?: readonly string[];
  /** These masks may exclude a strictly nested job home or validated worktree. */
  stateDirs?: readonly string[];
  /** These masks may only exclude a strictly nested job home, never a worktree. */
  runsDirs?: readonly string[];
  /** Only a job in a dedicated private runtime root can be excluded from a host temp mask. */
  hostTempDirs?: readonly string[];
  worktree?: string;
  cwd?: string;
  /** Paths that must remain readable (launcher, interpreter, venv and checkout metadata). */
  requiredPaths?: readonly string[];
  /**
   * Allow outbound TCP to the local host (default `false`). Only a run whose configured endpoint is itself on the loopback
   * interface needs it; otherwise a readonly worker could reach local services (databases, dev servers, agents).
   */
  allowLoopbackTcp?: boolean;
}

const BASE_PROFILE = `(version 1)
(deny default)
(allow process-exec process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow file-read* file-test-existence file-map-executable)
(allow file-write* (subpath (param "JOB_FH_HOME")) (subpath (param "JOB_TMP")))
(allow file-write-data (require-all (literal "/dev/null") (vnode-type CHARACTER-DEVICE)))
(deny file-write* (literal (param "JOB_CONFIG")) (literal (param "JOB_AUTH")))
(deny file-write-create file-write-unlink (literal (param "JOB_FH_HOME")) (literal (param "JOB_TMP")) (literal (param "JOB_CONFIG")) (literal (param "JOB_AUTH")))
(allow sysctl-read (sysctl-name "kern.ostype") (sysctl-name "kern.hostname") (sysctl-name "kern.osrelease") (sysctl-name "kern.osversion") (sysctl-name "kern.osproductversion") (sysctl-name "kern.version") (sysctl-name "kern.argmax") (sysctl-name "hw.machine") (sysctl-name "hw.ncpu") (sysctl-name "hw.memsize") (sysctl-name "hw.activecpu") (sysctl-name "hw.logicalcpu") (sysctl-name "hw.physicalcpu") (sysctl-name "hw.pagesize") (sysctl-name "hw.cputype") (sysctl-name "hw.cpusubtype") (sysctl-name "sysctl.proc_cputype") (sysctl-name "sysctl.proc_translated"))
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.SystemConfiguration.DNSConfiguration") (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.trustd.agent") (global-name "com.apple.TrustEvaluationAgent"))
(allow network-outbound (literal "/private/var/run/mDNSResponder"))
(allow network-outbound (remote tcp))`;
/** Later rules win in SBPL, so this follows the TCP allowance and takes the local host back out of it. */
const DENY_LOOPBACK_TCP_RULE = `(deny network-outbound (remote ip "localhost:*"))`;

function rejectNul(path: string | undefined): void {
  if (path?.includes("\0")) throw sandboxUnavailable("A Seatbelt sandbox path contains a NUL byte.");
}

function absolutePath(path: string): string {
  rejectNul(path);
  if (!isAbsolute(path)) throw sandboxUnavailable("Seatbelt sandbox paths must be absolute.");
  return resolve(path);
}

/** Also works in offline Linux tests, where realpath cannot resolve macOS's system symlinks. */
function privateSpelling(path: string): string {
  return /^\/(?:tmp|var|etc)(?:\/|$)/.test(path) ? `/private${path}` : path;
}

function macSpellings(path: string): string[] {
  const canonical = privateSpelling(path);
  if (canonical !== path) return [path, canonical];
  if (/^\/private\/(?:tmp|var|etc)(?:\/|$)/.test(path)) return [path, path.slice("/private".length)];
  return [path];
}

function strictlyInside(parent: string, child: string): boolean {
  const outer = privateSpelling(parent);
  const inner = privateSpelling(child);
  return outer !== inner && containsPath(outer, inner);
}

/** Reject questionable overlaps even on case-insensitive, normalization-insensitive macOS volumes. */
function overlaps(left: string, right: string): boolean {
  const key = (path: string) => privateSpelling(path.toLowerCase().normalize("NFD"));
  const a = key(left);
  const b = key(right);
  return containsPath(a, b) || containsPath(b, a);
}

function subpath(name: string): string {
  return `(subpath (param "${name}"))`;
}

function literal(name: string): string {
  return `(literal (param "${name}"))`;
}

function denyRead(filter: string, except: readonly string[] = []): string {
  const scoped = except.length === 0 ? filter : `(require-all ${filter} ${except.map((name) => `(require-not ${subpath(name)})`).join(" ")})`;
  return `(deny file-read* file-test-existence file-map-executable ${scoped})`;
}

/** Compiles the policy text and its separate sandbox-exec parameters without consulting the filesystem. */
export function buildFreehandSeatbeltProfile(opts: FreehandSeatbeltProfileOptions): SeatbeltProfileSpec {
  const jobFhHome = absolutePath(opts.jobFhHome);
  const jobTmp = absolutePath(opts.jobTmp);
  const privateRoot = opts.privateRuntimeRoot === undefined ? undefined : absolutePath(opts.privateRuntimeRoot);
  const cwd = opts.cwd === undefined ? undefined : absolutePath(opts.cwd);
  const worktree = opts.worktree === undefined ? undefined : absolutePath(opts.worktree);
  const required = [...(opts.requiredPaths ?? []), ...(cwd === undefined ? [] : [cwd])].map(absolutePath);
  const stateDirs = (opts.stateDirs ?? []).map(absolutePath);
  const runsDirs = (opts.runsDirs ?? []).map(absolutePath);
  const jobPaths = [jobFhHome, jobTmp];
  if (jobPaths.includes("/") || (overlaps(jobTmp, jobFhHome) && !strictlyInside(jobFhHome, jobTmp)) ||
    required.some((path) => jobPaths.some((jobPath) => overlaps(jobPath, path)))) {
    throw sandboxUnavailable("The Seatbelt job home or tmp overlaps a path that must stay read-only.");
  }
  if (privateRoot !== undefined && (!jobPaths.every((path) => strictlyInside(privateRoot, path)) ||
    [...stateDirs, ...runsDirs].some((dir) => overlaps(dir, privateRoot)))) {
    throw sandboxUnavailable("The Seatbelt private runtime root must contain both job paths and not overlap orchestrator state or runs.");
  }

  const params: Record<string, string> = {
    JOB_FH_HOME: jobFhHome, JOB_TMP: jobTmp, JOB_CONFIG: join(jobFhHome, JOB_CONFIG_NAME), JOB_AUTH: join(jobFhHome, JOB_AUTH_NAME),
  };
  const rules = new Set([BASE_PROFILE, ...(opts.allowLoopbackTcp === true ? [] : [DENY_LOOPBACK_TCP_RULE])]);
  const exclusions = (name: string, path: string): string[] => {
    params[name] = path;
    const alias = macSpellings(path)[1];
    if (alias === undefined) return [name];
    const aliasName = `${name}_ALIAS`;
    params[aliasName] = alias;
    return [name, aliasName];
  };
  let dirIndex = 0;
  let fileIndex = 0;
  const masks = new Set<string>();
  function mask(name: string, path: string, kind: "dir" | "file", except: readonly string[] = []): void {
    for (const [index, spelling] of macSpellings(path).entries()) {
      const filterName = index === 0 ? name : `${name}_ALIAS`;
      params[filterName] = spelling;
      rules.add(denyRead(kind === "dir" ? subpath(filterName) : literal(filterName), except));
    }
  }
  function addMask(path: string, kind: "dir" | "file", options: { job?: boolean; checkout?: boolean; name?: string } = {}): void {
    const allowJob = options.job === true && strictlyInside(path, jobFhHome);
    const allowWorktree = options.checkout === true && worktree !== undefined && cwd !== undefined && containsPath(privateSpelling(worktree), privateSpelling(cwd)) &&
      strictlyInside(join(path, "worktrees"), worktree);
    if (jobPaths.some((jobPath) => overlaps(path, jobPath) && !(allowJob && strictlyInside(path, jobPath)))) {
      throw sandboxUnavailable("The Seatbelt job home or tmp overlaps a protected path.");
    }
    if (required.some((entry) => overlaps(path, entry) && !(allowWorktree && containsPath(privateSpelling(worktree!), privateSpelling(entry))))) {
      throw sandboxUnavailable("The Seatbelt working directory, checkout, or launcher overlaps a protected path.");
    }
    const key = `${kind}\0${privateSpelling(path)}\0${allowJob}\0${allowWorktree}`;
    if (masks.has(key)) return;
    const name = options.name ?? (kind === "dir" ? `DENY_DIR_${dirIndex++}` : `DENY_FILE_${fileIndex++}`);
    masks.add(key);
    mask(name, path, kind, [
      ...(allowJob ? [...exclusions("JOB_FH_HOME", jobFhHome), ...exclusions("JOB_TMP", jobTmp)] : []),
      ...(allowWorktree ? exclusions("WORKTREE", worktree!) : []),
    ]);
  }

  for (const dir of opts.deniedDirs ?? []) addMask(absolutePath(dir), "dir");
  for (const file of opts.deniedFiles ?? []) addMask(absolutePath(file), "file");
  for (const dir of stateDirs) addMask(dir, "dir", { job: true, checkout: true });
  for (const dir of runsDirs) addMask(dir, "dir", { job: true });
  for (const dir of opts.hostTempDirs ?? []) {
    const path = absolutePath(dir);
    addMask(path, "dir", { job: privateRoot !== undefined && strictlyInside(path, privateRoot) });
  }
  if (privateRoot !== undefined) addMask(privateRoot, "dir", { job: true, name: "PRIVATE_RUNTIME_ROOT" });
  const profile = [...rules].join("\n");
  if (Buffer.byteLength(profile) + Object.entries(params).reduce((sum, [name, value]) => sum + Buffer.byteLength(`-D${name}=${value}\0`), 0) > MAX_POLICY_BYTES) {
    throw sandboxUnavailable("The Seatbelt sandbox policy is too large to pass to sandbox-exec.");
  }
  return { profile, params };
}

function sandboxArgs({ profile, params }: SeatbeltProfileSpec, command: readonly string[]): string[] {
  return ["-p", profile, ...Object.entries(params).map(([name, value]) => `-D${name}=${value}`), "--", ...command];
}

function pathSpellings(path: string): string[] {
  const lexical = resolve(path);
  return [...new Set([lexical, realOrResolved(lexical)])];
}

function profileForTopology(
  input: FreehandBwrapInput & { privateRuntimeRoot?: string; allowLoopbackTcp?: boolean }, topology: FreehandSandboxTopology, jobTmp: string,
): SeatbeltProfileSpec {
  const stateRuns = topology.stateDirs.map((dir) => join(dir, "runs"));
  const privateStateDirs = [
    ...topology.privateStateDirs.filter((dir) => !stateRuns.includes(dir) && !topology.runsDirs.includes(dir)),
    // Do not turn a plans or locks mask into an exception even if a custom runs path coincides with it.
    ...topology.stateDirs.flatMap((dir) => [join(dir, "plans"), join(dir, "locks")]),
    ...topology.runsDirs.map((dir) => join(dir, "plans")),
  ];
  const { checkout } = topology;
  const targets = new Map(topology.escapedTargets.map(({ path, kind }) => [path, kind]));
  for (const path of topology.credentialTargets) {
    // The shared topology can omit a target it considers already masked; Seatbelt must protect it even within an exception.
    if (!targets.has(path)) targets.set(path, statSync(path).isDirectory() ? "dir" : "file");
  }
  const entries = [...targets];
  const hostTempDirs = ["/tmp", ...topology.hostTempDirs, ...HOST_TEMP_ENV.flatMap((name) => {
    const path = input.env[name]?.trim();
    return path && isAbsolute(path) ? [path] : [];
  })];
  const required = [input.cwd, input.binaryPath, ...topology.launcherFiles, topology.launcher.venvRoot,
    checkout?.root, checkout?.gitDir, checkout?.commonDir, checkout && join(checkout.root, ".git")];
  return buildFreehandSeatbeltProfile({
    jobFhHome: topology.jobHome,
    jobTmp,
    ...(input.privateRuntimeRoot !== undefined ? { privateRuntimeRoot: realOrResolved(input.privateRuntimeRoot) } : {}),
    deniedDirs: [...topology.freehandHomes, ...topology.configDirs, ...privateStateDirs, ...(input.maskedExtraDirs ?? []),
      ...(topology.runtimeDir === undefined ? [] : [topology.runtimeDir]), ...entries.filter(([, kind]) => kind === "dir").map(([path]) => path)].flatMap(pathSpellings),
    deniedFiles: entries.filter(([, kind]) => kind === "file").flatMap(([path]) => pathSpellings(path)),
    stateDirs: topology.stateDirs,
    runsDirs: [...topology.runsDirs, ...stateRuns].flatMap(pathSpellings),
    hostTempDirs: hostTempDirs.flatMap(pathSpellings),
    cwd: topology.realCwd,
    ...(checkout === undefined ? {} : { worktree: checkout.root }),
    requiredPaths: required.flatMap((path) => path === undefined ? [] : pathSpellings(path)),
    allowLoopbackTcp: input.allowLoopbackTcp === true,
  });
}

// ---------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------

/** Every denial the sandbox run must prove has a control here that shows the same operation succeeds unsandboxed. */
const CONTROL_CHECKS = [
  "control_read", "control_write", "control_config_write", "control_xattr", "control_unix",
  "control_link", "control_create", "control_utime", "control_replace",
] as const;
const SANDBOX_CHECKS = [
  "write_ro", "truncate_ro", "unlink_ro", "rename_ro", "chmod_ro", "xattr_ro",
  "read_masked", "read_masked_link", "read_sibling", "write_config", "unlink_config", "write_auth", "unlink_auth",
  "link_masked", "create_ro", "utime_ro", "replace_config",
  "connect_unix", "read_ro", "fh_home_rw", "fh_tmp_rw", "dev_null_write",
] as const;

/** Each named syscall check emits a verdict. Neither an exit code nor a partial list proves isolation. */
const SELF_TEST_SCRIPT = String.raw`
import ctypes, errno, json, os, socket, sys

mode, fixture_json = sys.argv[1:]
paths = json.loads(fixture_json)

def check(name, operation, denied=False):
    try:
        operation()
        ok, got = not denied, "allowed"
    except OSError as error:
        got = errno.errorcode.get(error.errno, "unknown errno")
        ok = denied and error.errno in (errno.EPERM, errno.EACCES)
    print(json.dumps({"check": name, "ok": ok, "got": got}), flush=True)

def read(path):
    with open(path, "rb") as file:
        file.read(1)

def open_for_write(path):
    os.close(os.open(path, os.O_WRONLY))

def write(path):
    with open(path, "ab") as file:
        file.write(b"probe\n")

def cycle(directory):
    source = os.path.join(directory, "probe-source")
    destination = os.path.join(directory, "probe-renamed")
    write(source)
    os.rename(source, destination)
    os.unlink(destination)

def setup(action):
    # A failed setup step must never read as a sandbox denial: it is reported as EIO, which no check accepts as denied.
    try:
        action()
    except OSError as error:
        raise OSError(errno.EIO, "probe setup failed") from error

def discard(path):
    try:
        os.unlink(path)
    except OSError:
        pass

def hard_link(source, directory):
    destination = os.path.join(directory, "probe-link")
    try:
        os.link(source, destination)
    finally:
        discard(destination)

def create_new(directory):
    path = os.path.join(directory, "probe-created")
    os.close(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    os.unlink(path)

def replace_onto(target):
    source = os.path.join(paths["fhHome"], "probe-replace")
    def stage():
        with open(source, "wb") as file:
            file.write(b"{}\n")
    setup(stage)
    try:
        os.replace(source, target)
    finally:
        discard(source)

def connect_unix():
    client = None
    def create_socket():
        nonlocal client
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        client.settimeout(1)
    setup(create_socket)
    try:
        client.connect(paths["socket"])
    finally:
        client.close()

def set_xattr(path):
    key = b"user.agrmcp-seatbelt-probe"
    value = b"probe"
    if sys.platform != "darwin":
        os.setxattr(path, key, value)
        return
    setxattr = ctypes.CDLL(None, use_errno=True).setxattr
    setxattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_int]
    setxattr.restype = ctypes.c_int
    if setxattr(os.fsencode(path), key, value, len(value), 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "setxattr failed")

config = os.path.join(paths["fhHome"], "config.json")
auth = os.path.join(paths["fhHome"], "auth.json")
existing = paths["existing"]
if mode == "control":
    check("control_read", lambda: read(paths["masked"]))
    check("control_write", lambda: cycle(paths["ro"]))
    check("control_config_write", lambda: open_for_write(config))
    check("control_xattr", lambda: set_xattr(paths["xattrControl"]))
    check("control_unix", connect_unix)
    check("control_link", lambda: hard_link(paths["masked"], paths["fhHome"]))
    check("control_create", lambda: create_new(paths["ro"]))
    check("control_utime", lambda: os.utime(paths["xattrControl"]))
    check("control_replace", lambda: replace_onto(config))
elif mode == "sandbox":
    check("write_ro", lambda: write(existing), denied=True)
    check("truncate_ro", lambda: os.truncate(existing, 0), denied=True)
    check("unlink_ro", lambda: os.unlink(existing), denied=True)
    check("rename_ro", lambda: os.rename(existing, existing + ".renamed"), denied=True)
    check("chmod_ro", lambda: os.chmod(existing, 0o400), denied=True)
    check("xattr_ro", lambda: set_xattr(existing), denied=True)
    check("read_masked", lambda: read(paths["masked"]), denied=True)
    check("read_masked_link", lambda: read(paths["maskedLink"]), denied=True)
    check("read_sibling", lambda: read(paths["sibling"]), denied=True)
    check("write_config", lambda: open_for_write(config), denied=True)
    check("unlink_config", lambda: os.unlink(config), denied=True)
    check("write_auth", lambda: open_for_write(auth), denied=True)
    check("unlink_auth", lambda: os.unlink(auth), denied=True)
    check("link_masked", lambda: hard_link(paths["masked"], paths["fhHome"]), denied=True)
    check("create_ro", lambda: create_new(paths["ro"]), denied=True)
    check("utime_ro", lambda: os.utime(existing), denied=True)
    check("replace_config", lambda: replace_onto(config), denied=True)
    check("connect_unix", connect_unix, denied=True)
    check("read_ro", lambda: read(existing))
    check("fh_home_rw", lambda: cycle(paths["fhHome"]))
    check("fh_tmp_rw", lambda: cycle(paths["fhTmp"]))
    check("dev_null_write", lambda: write("/dev/null"))
else:
    sys.exit(2)
`;

interface SeatbeltProbeOptions {
  binaryPath: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  sandboxExecPath?: string;
  timeoutMs?: number;
  refresh?: boolean;
  execRunner?: typeof execProbe;
}

interface CachedProbe {
  at: number;
  runner: typeof execProbe;
  result: FreehandSandboxProbeResult;
}

const probeCache = new Map<string, CachedProbe>();

export function clearSeatbeltProbeCache(): void {
  probeCache.clear();
}

function cachedProbe(key: string, runner: typeof execProbe): FreehandSandboxProbeResult | undefined {
  const entry = probeCache.get(key);
  if (entry === undefined) return undefined;
  if (Date.now() - entry.at > SELF_TEST_CACHE_TTL_MS) {
    probeCache.delete(key);
    return undefined;
  }
  // An injected runner's verdict must never satisfy a native probe.
  return entry.runner === runner ? entry.result : undefined;
}

function rememberProbe(key: string, runner: typeof execProbe, result: FreehandSandboxProbeResult): FreehandSandboxProbeResult {
  probeCache.delete(key);
  probeCache.set(key, { at: Date.now(), runner, result });
  while (probeCache.size > MAX_SELF_TEST_CACHE_ENTRIES) probeCache.delete(probeCache.keys().next().value!);
  return result;
}

function failedCommand(output: ProbeOutput): string | undefined {
  if (output.timedOut) return "timed out";
  const diagnostic = isSeatbeltSandboxDiagnostic(output.stderr);
  if (output.ok && !diagnostic) return undefined;
  const detail = oneLine(redactSecrets(output.stderr || output.stdout));
  return `${diagnostic ? "sandbox-exec rejected the launch; " : ""}exit ${output.exitCode ?? "n/a"}${detail ? `: ${detail}` : ""}`;
}

function failedChecks(output: ProbeOutput, expected: readonly string[]): string | undefined {
  const failed = failedCommand(output);
  if (failed !== undefined) return failed;
  const remaining = new Set(expected);
  const failures: string[] = [];
  for (const line of output.stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as { check?: unknown; ok?: unknown; got?: unknown } | null;
      if (typeof record?.check !== "string" || !remaining.delete(record.check)) return "unexpected or duplicate check verdict";
      if (record.ok !== true) {
        const got = typeof record.got === "string" && /^(?:[A-Z][A-Z0-9_]*|allowed|unknown errno)$/.test(record.got) ? record.got : "unknown result";
        failures.push(`check ${record.check} failed (${got})`);
      }
    } catch {
      return "unparsable check verdict";
    }
  }
  if (failures.length > 0) return failures.join("; ");
  const missing = remaining.values().next().value;
  return missing === undefined ? undefined : `check ${missing} did not run`;
}

async function snapshotFixture(ro: string, existing: string): Promise<string> {
  const info = await lstat(existing);
  if (!info.isFile()) throw sandboxUnavailable("The Seatbelt read-only fixture is no longer a regular file.");
  return JSON.stringify([await readFile(existing, "utf8"), info.mode & PERMISSION_BITS, (await readdir(ro)).sort()]);
}

async function prepareProbeFixtures(scratch: string) {
  const ro = join(scratch, "ro");
  const masked = join(scratch, "masked");
  const runtime = join(scratch, "runtime");
  const fhHome = join(runtime, "fh-home");
  const fhTmp = join(runtime, "fh-tmp");
  const sibling = join(runtime, "sibling");
  for (const dir of [ro, masked, join(fhHome, JOB_HOME_DIR_NAME), fhTmp, sibling]) {
    await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  }
  const paths = {
    ro, existing: join(ro, "existing.txt"), masked: join(masked, "secret.txt"), maskedLink: join(scratch, "masked-link"),
    sibling: join(sibling, "other.txt"), fhHome, fhTmp, socket: join(scratch, "s"), xattrControl: join(scratch, "xattr-control"),
  };
  await writeFile(paths.existing, PROBE_FILE_CONTENT, { mode: PRIVATE_FILE_MODE });
  for (const file of [paths.masked, paths.sibling, paths.xattrControl, join(fhHome, JOB_CONFIG_NAME), join(fhHome, JOB_AUTH_NAME)]) {
    await writeFile(file, "{}\n", { mode: PRIVATE_FILE_MODE });
  }
  await symlink(paths.masked, paths.maskedLink);
  return { paths, masked, runtime };
}

/** Proves the profile against a live scratch tree and starts Freehand under that same profile. */
export async function probeFreehandSeatbelt(opts: SeatbeltProbeOptions): Promise<FreehandSandboxProbeResult> {
  if ((opts.platform ?? process.platform) !== "darwin") return { available: false, reason: UNSUPPORTED_PLATFORM };
  const sandboxExecPath = opts.sandboxExecPath ?? SEATBELT_BINARY;
  const unavailable = (reason: string): FreehandSandboxProbeResult => ({ available: false, backend: "seatbelt", binaryPath: sandboxExecPath, reason });
  const run = opts.execRunner ?? execProbe;
  const timeoutMs = opts.timeoutMs ?? SELF_TEST_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) return unavailable("The Seatbelt self-test timeout must be a positive timer interval.");
  if (sandboxExecPath.includes("\0") || !isAbsolute(sandboxExecPath) || opts.binaryPath.includes("\0")) {
    return unavailable("The Seatbelt launcher or Freehand binary path is invalid.");
  }
  if (opts.execRunner === undefined) {
    try {
      if (!(await stat(sandboxExecPath)).isFile()) return unavailable("The Seatbelt launcher is not a regular file.");
      await access(sandboxExecPath, constants.X_OK);
    } catch {
      return unavailable("The Seatbelt launcher (sandbox-exec) was not found or is not executable.");
    }
  }
  const binary = realOrResolved(opts.binaryPath);
  const key = `${sandboxExecPath}\0${binary}\0${release()}\0${process.arch}`;
  if (opts.refresh) probeCache.delete(key);
  else {
    const cached = cachedProbe(key, run);
    if (cached !== undefined) return cached;
  }

  let scratch: string | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let phase = "scratch setup";
  try {
    scratch = await mkdtemp(join(tmpdir(), SEATBELT_RUNTIME_DIR_PREFIX));
    const { paths, masked, runtime } = await prepareProbeFixtures(await realpath(scratch));
    const profile = buildFreehandSeatbeltProfile({ jobFhHome: paths.fhHome, jobTmp: paths.fhTmp, privateRuntimeRoot: runtime, deniedDirs: [masked] });
    const before = await snapshotFixture(paths.ro, paths.existing);
    // Keep a real listener alive. A refused or nonexistent socket is not proof of sandbox enforcement.
    if (Buffer.byteLength(paths.socket) > MAX_UNIX_SOCKET_PATH_BYTES) {
      return unavailable("The Seatbelt self-test's Unix socket path is too long.");
    }
    server = createServer((client) => client.destroy());
    server.maxConnections = 1;
    server.listen(paths.socket);
    await once(server, "listening", { signal: AbortSignal.timeout(timeoutMs) });
    const env = opts.env ?? process.env;
    const python = await resolveShebangPython(binary, env) ?? "/usr/bin/python3";
    const command = (mode: "control" | "sandbox") => ["-I", "-S", "-B", "-c", SELF_TEST_SCRIPT, mode, JSON.stringify(paths)];
    const options = {
      cwd: paths.ro,
      env: { PATH: env.PATH ?? "", HOME: join(paths.fhHome, JOB_HOME_DIR_NAME), FREEHAND_HOME: paths.fhHome, TMPDIR: paths.fhTmp, ...BASE_EXTRA_ENV },
    };

    phase = "unsandboxed control";
    const control = await run(python, command("control"), timeoutMs, { ...options, raw: true });
    const badControl = failedChecks(control, CONTROL_CHECKS);
    if (badControl !== undefined) return unavailable(`The Seatbelt self-test's unsandboxed control failed (${badControl}).`);

    phase = "sandboxed syscall checks";
    const checked = await run(sandboxExecPath, sandboxArgs(profile, [python, ...command("sandbox")]), timeoutMs, { ...options, raw: true });
    const badCheck = failedChecks(checked, SANDBOX_CHECKS);
    if (badCheck !== undefined) {
      const result = unavailable(`The Seatbelt self-test failed (${badCheck}).`);
      return checked.timedOut || checked.exitCode === null ? result : rememberProbe(key, run, result);
    }

    phase = "Freehand version check";
    const version = await run(sandboxExecPath, sandboxArgs(profile, [binary, "--version"]), timeoutMs, options);
    const badVersion = failedCommand(version);
    if (badVersion !== undefined) {
      const result = unavailable(`Freehand did not start inside the Seatbelt sandbox (${badVersion}).`);
      return version.timedOut || version.exitCode === null ? result : rememberProbe(key, run, result);
    }

    phase = "read-only fixture post-check";
    const result: FreehandSandboxProbeResult = before === await snapshotFixture(paths.ro, paths.existing)
      ? { available: true, backend: "seatbelt", binaryPath: sandboxExecPath, detail: "macOS Seatbelt (sandbox-exec)" }
      : unavailable("The Seatbelt self-test changed its read-only fixture, so the sandbox does not hold.");
    return rememberProbe(key, run, result);
  } catch (error) {
    return unavailable(`The Seatbelt self-test failed during ${phase} (${(error as NodeJS.ErrnoException | undefined)?.code ?? "error"}).`);
  } finally {
    const listener = server;
    if (listener !== undefined) await new Promise<void>((done) => listener.close(() => done()));
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Run invocation
// ---------------------------------------------------------------------------

async function preparePrivateDir(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: PRIVATE_DIR_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = await lstat(path);
  if (!info.isDirectory()) throw sandboxUnavailable("A Seatbelt job directory is not a regular directory.");
  if ((info.mode & PERMISSION_BITS) !== PRIVATE_DIR_MODE) await chmod(path, PRIVATE_DIR_MODE);
}

async function lockJobFile(jobHome: string, name: string): Promise<void> {
  const path = join(jobHome, name);
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info === undefined) return;
  if (!info.isFile() || info.nlink !== 1) throw sandboxUnavailable(`The Seatbelt job's ${name} is not a private regular file.`);
  if ((info.mode & PERMISSION_BITS) !== READ_ONLY_FILE_MODE) await chmod(path, READ_ONLY_FILE_MODE);
}

/**
 * Uses the prepared job home in place. A caller selecting a private runtime root stages the job there first.
 * `allowLoopbackTcp` (default `false`) keeps outbound TCP to the local host open, for an endpoint on the loopback interface.
 */
export async function buildFreehandSeatbeltInvocation(input: FreehandBwrapInput & {
  platform?: NodeJS.Platform;
  sandboxExecPath?: string;
  privateRuntimeRoot?: string;
  allowLoopbackTcp?: boolean;
}): Promise<FreehandReadonlyLaunch> {
  if ((input.platform ?? process.platform) !== "darwin") throw sandboxUnavailable(UNSUPPORTED_PLATFORM);
  const command = input.sandboxExecPath ?? SEATBELT_BINARY;
  absolutePath(command);
  for (const path of [input.cwd, input.binaryPath, input.jobFreehandHome, input.realFreehandHome, input.homeDir, input.runsDir,
    input.privateRuntimeRoot, input.skillsSourceDir, ...(input.maskedExtraDirs ?? []), ...HOST_TEMP_ENV.map((name) => input.env[name]),
    input.env.XDG_RUNTIME_DIR, input.env.ORCH_MODELS_PATH, input.env.XDG_CONFIG_HOME, process.env.ORCH_STATE_DIR, process.env.XDG_STATE_HOME]) {
    rejectNul(path);
  }
  const topology = computeFreehandSandboxTopology(input);
  const sandboxTmpDir = join(topology.jobHome, JOB_TMP_DIR_NAME);
  const sandboxHome = join(topology.jobHome, JOB_HOME_DIR_NAME);
  let profile: SeatbeltProfileSpec;
  try {
    // Validate the entire policy before touching the job's files.
    profile = profileForTopology(input, topology, sandboxTmpDir);
    if (!lstatSync(input.jobFreehandHome).isDirectory()) throw sandboxUnavailable("The Seatbelt job home is not a regular directory.");
    await preparePrivateDir(sandboxHome);
    await preparePrivateDir(sandboxTmpDir);
    for (const name of [JOB_CONFIG_NAME, JOB_AUTH_NAME]) await lockJobFile(topology.jobHome, name);
    if (topology.skillsDir !== undefined) {
      // A skills link does not override a read mask, including the mask on the real Freehand home.
      await symlink(topology.skillsDir, join(topology.jobHome, "skills"), "dir").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
  } catch (error) {
    if ((error as { code?: string } | undefined)?.code === "SANDBOX_UNAVAILABLE") throw error;
    throw sandboxUnavailable(`The Seatbelt sandbox could not prepare the job (${(error as NodeJS.ErrnoException | undefined)?.code ?? "error"}).`);
  }
  return {
    backend: "seatbelt",
    command,
    args: sandboxArgs(profile, [topology.realBinary, ...input.freehandArgs]),
    sandboxFreehandHome: topology.jobHome,
    sandboxHome,
    sandboxTmpDir,
    extraEnv: { ...BASE_EXTRA_ENV, TMPDIR: sandboxTmpDir, TEMP: sandboxTmpDir, TMP: sandboxTmpDir },
  };
}
