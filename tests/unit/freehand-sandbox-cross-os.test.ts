import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as net from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FreehandAdapter } from "../../src/adapters/freehand.js";
import { buildFreehandLandlockInvocation, clearLandlockProbeCache, probeFreehandLandlock } from "../../src/adapters/freehand-sandbox-landlock.js";
import { buildFreehandSeatbeltProfile, clearSeatbeltProbeCache, probeFreehandSeatbelt } from "../../src/adapters/freehand-sandbox-seatbelt.js";
import {
  buildFreehandWslInvocation, clearWslProbeCache, decodeWslOutput, parseWslDistroList, probeWslFreehand, resolveSystemWslBinary, selectWsl2Distro,
  translateWindowsPathToWsl, WSL_BOOTSTRAP_LOADER, WSL_LANDLOCK_LAUNCHER_SCRIPT, WSL_SUPERVISOR_SCRIPT, type WslExecRunner,
} from "../../src/adapters/freehand-wsl.js";
import { execProbe, type ProbeOutput } from "../../src/adapters/probe-utils.js";
import type { BuildInvocationInput } from "../../src/adapters/types.js";

vi.mock("node:fs/promises", { spy: true });
vi.mock("node:net", { spy: true });

const HARNESS = { driver: "freehand", binary: "freehand", display_name: "Freehand", enabled: true, auth_mode: "none" } as const;
const MODEL = {
  harness: "freehand-local", cli_model: "freehand-fixture-model", display_name: "Fixture model", tier: "standard",
  efforts: ["high"], default_effort: "high", cost_tier: "low", cost_note: "", speed_note: "", strengths: [],
  weaknesses: [], best_for: [], avoid_for: [], context_window: 128000, checked_at: "2026-12-09", enabled: true,
} satisfies BuildInvocationInput["model"];
const PROMPT = "Inspect the fixture: проверка\nSecond line.";
const READONLY_INSTRUCTION =
  "This is a read-only run: inspect and analyze only. Do not create, modify, delete, or move any file, and do not change any state.";
const STOCK_PYTHON_LAUNCHER = `#!/usr/bin/env python3
import sys

if sys.argv[1:] == ["--version"]:
    print("freehand 0.1.3")
    sys.exit(0)
`;

function request({ cwd, jobDir, env }: Pick<BuildInvocationInput, "cwd" | "jobDir" | "env">): BuildInvocationInput {
  return {
    harnessId: "freehand-local", harness: HARNESS, modelId: "freehand-test-model", model: MODEL,
    effort: "high", mode: "readonly", prompt: PROMPT, inheritMcp: false, isGitRepo: false, cwd, jobDir, env,
  };
}

function nativeFixture(root: string) {
  const cwd = join(root, "checkout");
  const binDir = join(root, "bin");
  const binaryPath = join(binDir, "freehand");
  const realFreehandHome = join(root, "real-freehand");
  const stateDir = join(root, "state");
  const runsDir = join(stateDir, "runs");
  const jobDir = join(runsDir, basename(root));
  for (const dir of [cwd, binDir, realFreehandHome, runsDir]) mkdirSync(dir, { recursive: true });
  const env = {
    PATH: [binDir, process.env.PATH ?? ""].join(delimiter), FREEHAND_HOME: realFreehandHome,
    ORCH_STATE_DIR: stateDir, ORCH_MODELS_PATH: join(root, "config", "models.toml"), XDG_CACHE_HOME: join(root, "cache"),
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return { cwd, binaryPath, realFreehandHome, stateDir, runsDir, jobDir, env };
}

function writeFile(path: string, value: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value, { mode });
}

function runPython(args: string[], input?: string, env: NodeJS.ProcessEnv = { PATH: process.env.PATH }) {
  return spawnSync("python3", ["-I", "-S", "-B", ...args], { input, env, encoding: "utf8", timeout: 5000 });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearLandlockProbeCache();
  clearSeatbeltProbeCache();
  clearWslProbeCache();
});

// Run through the actual Landlock launcher in run mode, independently of its built-in self-test.
const LANDLOCK_KERNEL_CHECK = STOCK_PYTHON_LAUNCHER + String.raw`
import ctypes, errno, json, os, socket, subprocess

assert sys.argv[1] == "--kernel-check"
paths = json.loads(sys.argv[2])
readonly = paths["existing"]
results = {}

def check(name, operation):
    try:
        results[name] = operation()
        if results[name] is None:
            results[name] = "ok"
    except OSError as error:
        results[name] = errno.errorcode[error.errno]

def read(path):
    with open(path, "r") as handle:
        return handle.read()

def write(path):
    with open(path, "ab") as handle:
        handle.write(b"freehand-write")

def rename_in(directory):
    source = os.path.join(directory, "freehand-source")
    destination = os.path.join(directory, "freehand-renamed")
    write(source)
    os.rename(source, destination)
    return read(destination)

def unix_socketpair():
    left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    with left, right:
        left.settimeout(1)
        right.settimeout(1)
        left.sendall(b"freehand-pair")
        return right.recv(64).decode("ascii")

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long

def checked(result):
    if result < 0:
        raise OSError(ctypes.get_errno(), "syscall failed")
    return result

def change_times():
    at_fdcwd = -100
    checked(libc.utimensat(at_fdcwd, os.fsencode(readonly), None, 0))

def io_uring_setup():
    # Invalid arguments cannot allocate a ring; the filter must deny before the kernel validates them.
    checked(libc.syscall(ctypes.c_long(425), ctypes.c_uint(0), ctypes.c_void_p()))

def shmget():
    # IPC_PRIVATE and zero size cannot create or attach to a shared memory segment.
    checked(libc.shmget(0, ctypes.c_size_t(0), 0o600))

def probe_parent_with_pidfd():
    # Signal 0 only checks permissions and never delivers a signal.
    fd = os.open('/proc/%d' % os.getppid(), os.O_RDONLY | os.O_DIRECTORY)
    try:
        checked(libc.syscall(ctypes.c_long(424), ctypes.c_int(fd), ctypes.c_int(0), ctypes.c_void_p(), ctypes.c_uint(0)))
    finally:
        os.close(fd)

check("pidfd_parent", probe_parent_with_pidfd)
check("read_checkout", lambda: read("freehand-checkout.txt"))
check("write_checkout", lambda: write(readonly))
check("truncate_checkout", lambda: os.truncate(readonly, 0))
check("open_readonly_truncate", lambda: os.close(os.open(readonly, os.O_RDONLY | os.O_TRUNC)))
check("create_checkout_file", lambda: write(paths["created"]))
check("unlink_checkout_file", lambda: os.unlink(readonly))
check("read_real_auth", lambda: read(paths["host_auth"]))
check("read_sibling_auth", lambda: read(paths["sibling_auth"]))
check("chmod", lambda: os.chmod(readonly, 0o400))
check("utimensat", change_times)
check("setxattr", lambda: os.setxattr(readonly, "user.freehand-fixture", b"probe"))
check("socket_unix", lambda: socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).close())
check("io_uring_setup", io_uring_setup)
check("shmget", shmget)
check("write_rename_home", lambda: rename_in(os.environ["FREEHAND_HOME"]))
check("write_rename_tmp", lambda: rename_in(os.environ["TMPDIR"]))
check("dev_null_write", lambda: write("/dev/null"))
check("socketpair_unix", unix_socketpair)
check("git_head", lambda: subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], text=True, timeout=5).strip())
print(json.dumps(results))
`;

describe("Freehand Linux Landlock and seccomp", () => {
  it.runIf(process.platform === "linux" && ["x64", "arm64"].includes(process.arch))(
    "blocks pidfd_send_signal only on ABI < 6 in both launchers and verifies real kernel enforcement", async () => {
      const scratch = mkdtempSync(join(homedir(), ".agrmcp-landlock-filter-test-"));
      try {
        const fixture = nativeFixture(realpathSync(scratch));
        writeFile(fixture.binaryPath, STOCK_PYTHON_LAUNCHER, 0o700);
        const execFn = vi.fn<typeof execProbe>().mockResolvedValue({ ok: false, stdout: "", stderr: "", exitCode: 1, timedOut: false });
        await probeFreehandLandlock({ ...fixture, execFn });
        // Bypass only the launcher's entrypoint; load the actual filter from each shipped script.
        const native = execFn.mock.calls[0]?.[1][4];
        expect(native).toBeTypeOf("string");
        for (const [label, script] of [["native", native!], ["WSL", WSL_LANDLOCK_LAUNCHER_SCRIPT]]) {
          const entrypoint = script.lastIndexOf("\ntry:\n    main()\n");
          expect(entrypoint, label).toBeGreaterThan(0);
          const result = runPython(["-c", String.raw`
import os, sys
from unittest.mock import patch
from types import SimpleNamespace

source = sys.argv[1]
policy = {'orch_pid': os.getppid(), 'orch_pgid': os.getpgid(0)}
for architecture in ('x86_64', 'aarch64'):
    scope = {}
    with patch.object(os, 'uname', return_value=SimpleNamespace(machine=architecture)):
        exec(source, scope)
    assert scope['NR']['pidfd_send_signal'] == 424, architecture
    check = (scope['JEQ_K'], 0, 1, 424)
    expected = (scope['RET_K'], 0, 0, scope['RET_EPERM'])
    program = scope['seccomp_program'](policy, 5)
    assert program[program.index(check) + 1] == expected, architecture
    assert not any(op[0] == scope['JEQ_K'] and op[3] == 424 for op in scope['seccomp_program'](policy, 6)), architecture

# Force the ABI-5 seccomp path even on a kernel that supports Landlock signal scoping.
import ctypes, errno
exec(source)
fd = os.open('/proc/self', os.O_RDONLY | os.O_DIRECTORY)
try:
    args = (ctypes.c_int(fd), ctypes.c_int(0), ctypes.c_void_p(None), ctypes.c_uint(0))
    assert syscall(424, *args) == 0, 'signal 0 should work before installing our filter'
    assert prctl(PR_SET_NO_NEW_PRIVS, 1) == 0
    install_seccomp(policy, 5)
    assert syscall(424, *args) == -errno.EPERM, 'seccomp must reject signal 0 through the descriptor'
finally:
    os.close(fd)
`, script.slice(0, entrypoint)]);
          expect(result.error).toBeUndefined();
          expect(result.status, `${label}: ${result.stderr}`).toBe(0);
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { platform: "darwin", arch: "x64", reason: "only available on Linux" },
    { platform: "linux", arch: "ia32", reason: "supports only x64 and arm64" },
  ] as const)("refuses platform $platform and architecture $arch: $reason", async ({ platform, arch, reason }) => {
    await expect(probeFreehandLandlock({ platform, arch, binaryPath: "freehand" })).resolves.toMatchObject({
      available: false, backend: "landlock", reason: expect.stringContaining(reason),
    });
  });

  it("refuses a launcher without a Python shebang before running the probe", async () => {
    const root = mkdtempSync(join(tmpdir(), "freehand-no-shebang-"));
    try {
      const binaryPath = join(root, "freehand");
      writeFile(binaryPath, "not a launcher\n", 0o700);
      const execFn = vi.fn<typeof execProbe>();
      await expect(probeFreehandLandlock({ binaryPath, platform: "linux", arch: "x64", execFn })).resolves.toMatchObject({
        available: false, backend: "landlock", reason: expect.stringContaining("not a Python launcher script"),
      });
      expect(execFn).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces real kernel restrictions and upgrades the stock adapter with a Landlock launcher", async (context) => {
    const requireLandlock = process.env.AGRMCP_REQUIRE_LANDLOCK_TESTS === "1";
    if (process.platform !== "linux") {
      if (requireLandlock) throw new Error("Landlock kernel checks require Linux.");
      return context.skip(true, "Landlock kernel checks require Linux");
    }
    const scratch = mkdtempSync(join(homedir(), ".agrmcp-landlock-test-"));
    try {
      const root = realpathSync(scratch);
      expect(root).not.toBe("/tmp");
      expect(root).not.toMatch(/^\/tmp\//);
      const fixture = nativeFixture(root);
      writeFile(fixture.binaryPath, LANDLOCK_KERNEL_CHECK, 0o700);
      const probe = await probeFreehandLandlock({ binaryPath: fixture.binaryPath, env: fixture.env, timeoutMs: 5000 });
      if (!probe.available) {
        const reason = probe.reason ?? "Real Landlock unavailable";
        if (requireLandlock) throw new Error(reason);
        return context.skip(true, reason);
      }
      expect(probe).toMatchObject({ available: true, backend: "landlock" });
      expect(probe.abi).toBeGreaterThanOrEqual(3);

      const adapter = new FreehandAdapter({ preferSandboxBackend: "landlock" });
      const health = await adapter.probe("freehand-local", HARNESS);
      expect(health).toMatchObject({
        installed: true, version_supported: true, security_guarantees: { readonly: "os_sandbox" },
        note: expect.stringContaining("Landlock"),
      });
      if (probe.abi! < 6) expect(health.note).toContain("partial signal isolation");

      const input = request(fixture);
      const invocation = await adapter.buildInvocation(input);
      const jobFreehandHome = join(input.jobDir, "fh-home");
      expect(invocation).toMatchObject({
        command: probe.binaryPath, sandboxLauncher: true, envOverrides: { FREEHAND_HOME: jobFreehandHome },
      });
      expect(invocation.args.slice(0, 4)).toEqual(["-I", "-S", "-B", "-c"]);
      expect(invocation.args.slice(6, 8)).toEqual(["--", fixture.binaryPath]);
      for (const name of ["config.json", "auth.json"]) {
        expect(statSync(join(jobFreehandHome, name)).mode & 0o777).toBe(0o400);
      }

      const paths = {
        existing: join(fixture.cwd, "freehand-checkout.txt"),
        created: join(fixture.cwd, "freehand-created.txt"),
        host_auth: join(fixture.realFreehandHome, "auth.json"),
        sibling_auth: join(fixture.runsDir, "sibling", "fh-home", "auth.json"),
      };
      writeFile(paths.existing, "freehand-checkout\n");
      writeFile(paths.host_auth, '{"fixture":"freehand-host-auth"}');
      writeFile(paths.sibling_auth, '{"fixture":"freehand-sibling-auth"}');
      const gitEnv = { PATH: fixture.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
      const git = async (...args: string[]) => {
        const result = await execProbe("git", args, 5000, { env: gitEnv, cwd: fixture.cwd });
        expect(result.ok, result.stderr).toBe(true);
        return result.stdout.trim();
      };
      await git("init", "-q");
      await git("add", basename(paths.existing));
      await git("-c", "user.name=Freehand Test", "-c", "user.email=freehand-test@example.test", "commit", "-qm", "Freehand fixture");
      const head = await git("rev-parse", "--short", "HEAD");
      expect(head).toMatch(/^[a-f0-9]+$/);

      const built = await buildFreehandLandlockInvocation({
        ...fixture, jobFreehandHome, homeDir: root, freehandArgs: ["--kernel-check", JSON.stringify(paths)],
      });
      const result = await execProbe(built.command, built.args, 5000, {
        raw: true,
        env: { ...gitEnv, HOME: built.sandboxHome, FREEHAND_HOME: built.sandboxFreehandHome, ...built.extraEnv },
      });
      expect(result.ok, result.stderr).toBe(true);
      expect(JSON.parse(result.stdout)).toEqual({
        read_checkout: "freehand-checkout\n", write_checkout: "EACCES", truncate_checkout: "EACCES",
        open_readonly_truncate: "EACCES", create_checkout_file: "EACCES", unlink_checkout_file: "EACCES",
        read_real_auth: "EACCES", read_sibling_auth: "EACCES", chmod: "EPERM", utimensat: "EPERM", setxattr: "EPERM",
        socket_unix: "EPERM", io_uring_setup: "EPERM", shmget: "EPERM", pidfd_parent: "EPERM", write_rename_home: "freehand-write",
        write_rename_tmp: "freehand-write", dev_null_write: "ok", socketpair_unix: "freehand-pair", git_head: head,
      });
      expect(readFileSync(paths.existing, "utf8")).toBe("freehand-checkout\n");
      expect(existsSync(paths.created)).toBe(false);
      for (const dir of [jobFreehandHome, join(jobFreehandHome, "tmp")]) {
        expect(existsSync(join(dir, "freehand-source"))).toBe(false);
        expect(readFileSync(join(dir, "freehand-renamed"), "utf8")).toBe("freehand-write");
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});

const SEATBELT_PATHS = { jobFhHome: "/Users/freehand/runtime/freehand-job/fh-home", jobTmp: "/Users/freehand/runtime/freehand-job/fh-home/tmp" };
const SEATBELT_CONTROL_CHECKS = [
  "control_read", "control_write", "control_config_write", "control_xattr", "control_unix",
  "control_link", "control_create", "control_utime", "control_replace",
];
const SEATBELT_DENIALS = [
  "write_ro", "truncate_ro", "unlink_ro", "rename_ro", "chmod_ro", "xattr_ro", "read_masked", "read_masked_link",
  "read_sibling", "write_config", "unlink_config", "write_auth", "unlink_auth",
  "link_masked", "create_ro", "utime_ro", "replace_config", "connect_unix",
];
const SEATBELT_ALLOWED = ["read_ro", "fh_home_rw", "fh_tmp_rw", "dev_null_write"];
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const SEATBELT_VERSION = "macOS Seatbelt (sandbox-exec)";
const SEATBELT_SCRATCH_PREFIX = "agrmcp-fh-seatbelt-";
const SEATBELT_RUNTIME_ROOT = "agrmcp-fh-seatbelt-root";
const SEATBELT_DENY_LOOPBACK = '(deny network-outbound (remote ip "localhost:*"))';

function mockSeatbeltRunner(problem?: {
  phase: "control" | "sandbox" | "version" | "missing";
  check?: string;
  sandboxOutput?: (output: ProbeOutput) => ProbeOutput;
}) {
  const output = (stdout: string): ProbeOutput => ({ ok: true, exitCode: 0, stdout, stderr: "", timedOut: false });
  const verdict = (check: string, denied: boolean, fail: boolean) =>
    JSON.stringify({ check, ok: !fail, got: denied !== fail ? "EACCES" : "allowed" });
  return vi.fn<typeof execProbe>(async (command, args) => {
    if (["control", "sandbox"].includes(args.at(-2) ?? "")) {
      expect(seatbeltProbeScratchDirs()).toHaveLength(1);
    }
    if (args.at(-2) === "control" && command !== SANDBOX_EXEC) {
      return output(SEATBELT_CONTROL_CHECKS.map((check) => verdict(check, false, problem?.phase === "control" && problem.check === check)).join("\n"));
    }
    if (command === SANDBOX_EXEC && problem?.phase === "missing") {
      return { ...output(""), ok: false, exitCode: null, stderr: "spawn /usr/bin/sandbox-exec ENOENT" };
    }
    if (command === SANDBOX_EXEC && args.at(-2) === "sandbox") {
      const checked = output([
        ...SEATBELT_DENIALS.map((check) => verdict(check, true, problem?.phase === "sandbox" && problem.check === check)),
        ...SEATBELT_ALLOWED.map((check) => verdict(check, false, false)),
      ].join("\n"));
      return problem?.sandboxOutput?.(checked) ?? checked;
    }
    if (command === SANDBOX_EXEC && args.at(-1) === "--version" && problem?.phase !== "version") {
      return output("freehand 0.1.3");
    }
    return { ...output(""), ok: false, exitCode: 1, stderr: "freehand --version failed" };
  });
}

function seatbeltProbeScratchDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith(SEATBELT_SCRATCH_PREFIX) && name !== SEATBELT_RUNTIME_ROOT);
}

async function assertSeatbeltProbeCleanup<T>(probe: () => Promise<T>): Promise<T> {
  try {
    return await probe();
  } finally {
    expect(seatbeltProbeScratchDirs()).toEqual([]);
  }
}

function probeSeatbelt(options: Parameters<typeof probeFreehandSeatbelt>[0]) {
  return assertSeatbeltProbeCleanup(() => probeFreehandSeatbelt(options));
}

// The profile uses POSIX paths and its probe opens a real POSIX Unix socket, even with a fake command runner.
describe.skipIf(process.platform === "win32")("Freehand macOS Seatbelt", () => {
  describe("profile", () => {
    it("keeps paths in parameters and grants only the intended write and network operations", () => {
      const deniedDirs = ['/private/tmp/freehand-"masked"', "/var/run/freehand-masked"];
      const deniedFiles = ["/Users/freehand/credentials/freehand-token.json"];
      const { profile, params } = buildFreehandSeatbeltProfile({ ...SEATBELT_PATHS, deniedDirs, deniedFiles });
      expect(profile.split("\n").slice(0, 2)).toEqual(["(version 1)", "(deny default)"]);
      expect(params).toEqual({
        JOB_FH_HOME: SEATBELT_PATHS.jobFhHome, JOB_TMP: SEATBELT_PATHS.jobTmp,
        JOB_CONFIG: `${SEATBELT_PATHS.jobFhHome}/config.json`, JOB_AUTH: `${SEATBELT_PATHS.jobFhHome}/auth.json`,
        DENY_DIR_0: deniedDirs[0], DENY_DIR_0_ALIAS: '/tmp/freehand-"masked"',
        DENY_DIR_1: deniedDirs[1], DENY_DIR_1_ALIAS: "/private/var/run/freehand-masked", DENY_FILE_0: deniedFiles[0],
      });
      for (const rawPath of Object.values(params)) expect(profile).not.toContain(rawPath);
      for (const name of ["DENY_DIR_0", "DENY_DIR_0_ALIAS", "DENY_DIR_1", "DENY_DIR_1_ALIAS"]) {
        expect(profile).toContain(`(deny file-read* file-test-existence file-map-executable (subpath (param "${name}")))`);
      }
      expect(profile).toContain('(deny file-read* file-test-existence file-map-executable (literal (param "DENY_FILE_0")))');
      expect(profile.split("\n").filter((line) => line.startsWith("(allow file-write"))).toEqual([
        '(allow file-write* (subpath (param "JOB_FH_HOME")) (subpath (param "JOB_TMP")))',
        '(allow file-write-data (require-all (literal "/dev/null") (vnode-type CHARACTER-DEVICE)))',
      ]);
      expect(profile).toContain('(deny file-write* (literal (param "JOB_CONFIG")) (literal (param "JOB_AUTH")))');
      expect(profile).toContain('(deny file-write-create file-write-unlink (literal (param "JOB_FH_HOME")) (literal (param "JOB_TMP")) (literal (param "JOB_CONFIG")) (literal (param "JOB_AUTH")))');
      expect(profile).not.toContain("(fcntl-command 80 110)");
      expect(profile.split("\n").filter((line) => line.startsWith("(allow network"))).toEqual([
        '(allow network-outbound (literal "/private/var/run/mDNSResponder"))', "(allow network-outbound (remote tcp))",
      ]);
      expect(profile).toContain(SEATBELT_DENY_LOOPBACK);
      expect(profile.indexOf(SEATBELT_DENY_LOOPBACK)).toBeGreaterThan(profile.indexOf("(allow network-outbound (remote tcp))"));
      expect(profile).not.toMatch(/allow default|network\*|securityd|launchd|appleevent-send|\/dev\/tty/i);
    });

    it("omits the loopback TCP denial only when explicitly allowed", () => {
      const { profile } = buildFreehandSeatbeltProfile({ ...SEATBELT_PATHS, allowLoopbackTcp: true });
      expect(profile).toContain("(allow network-outbound (remote tcp))");
      expect(profile).not.toContain(SEATBELT_DENY_LOOPBACK);
    });

    it("rejects NUL bytes in paths before generating the policy", () => {
      expect(() => buildFreehandSeatbeltProfile({ ...SEATBELT_PATHS, deniedDirs: ["/tmp/freehand\0masked"] })).toThrow(
        expect.objectContaining({ code: "SANDBOX_UNAVAILABLE", message: expect.stringContaining("NUL byte") }),
      );
    });

    it.each([
      { name: "cwd", paths: { cwd: "/private/var/freehand-protected/checkout" } },
      { name: "binary", paths: { requiredPaths: ["/var/freehand-protected/bin/freehand", "/usr/bin/python3"] } },
      { name: "interpreter", paths: { requiredPaths: ["/usr/local/bin/freehand", "/var/freehand-protected/bin/python3"] } },
    ])("refuses the $name overlapping a protected path", ({ paths }) => {
      expect(() => buildFreehandSeatbeltProfile({ ...SEATBELT_PATHS, deniedDirs: ["/var/freehand-protected"], ...paths })).toThrow(
        expect.objectContaining({ code: "SANDBOX_UNAVAILABLE", message: expect.stringContaining("overlaps a protected path") }),
      );
    });

    it("excludes only the selected worktree from the state mask, not its neighbors or runs", () => {
      const state = "/Users/freehand/state";
      const worktree = `${state}/worktrees/freehand-current`;
      const opts = { ...SEATBELT_PATHS, stateDirs: [state], runsDirs: [`${state}/runs`] };
      const { profile, params } = buildFreehandSeatbeltProfile({ ...opts, worktree, cwd: `${worktree}/src` });
      expect(params).toMatchObject({ WORKTREE: worktree, DENY_DIR_0: state, DENY_DIR_1: `${state}/runs` });
      expect(profile).toContain('(deny file-read* file-test-existence file-map-executable (require-all (subpath (param "DENY_DIR_0")) (require-not (subpath (param "WORKTREE")))))');
      expect(profile).toContain('(deny file-read* file-test-existence file-map-executable (subpath (param "DENY_DIR_1")))');
      for (const rejected of [`${state}/worktrees`, `${state}/worktrees-other/freehand-job`, `${state}/runs/freehand-job`]) {
        expect(() => buildFreehandSeatbeltProfile({ ...opts, worktree: rejected, cwd: rejected })).toThrow(
          expect.objectContaining({ code: "SANDBOX_UNAVAILABLE" }),
        );
      }
      expect(() => buildFreehandSeatbeltProfile({ ...opts, worktree, cwd: `${state}/worktrees/freehand-sibling` })).toThrow(
        expect.objectContaining({ code: "SANDBOX_UNAVAILABLE" }),
      );
    });
  });

  describe("probe", () => {
    let root: string;
    beforeEach(() => {
      root = mkdtempSync(join("/tmp", "freehand-"));
      vi.stubEnv("TMPDIR", root);
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    const options = () => ({ platform: "darwin", binaryPath: join(root, "freehand") }) as const;

    it("does not run on a non-Darwin platform", async () => {
      const execRunner = mockSeatbeltRunner();
      await expect(probeSeatbelt({ ...options(), platform: "linux", execRunner })).resolves.toMatchObject({
        available: false, reason: expect.stringContaining("only available on macOS"),
      });
      expect(execRunner).not.toHaveBeenCalled();
    });

    it("checks control, restricted operations and version once, then caches until cleared", async () => {
      const execRunner = mockSeatbeltRunner();
      const first = await probeSeatbelt({ ...options(), execRunner });
      expect(first).toMatchObject({ available: true, backend: "seatbelt", detail: SEATBELT_VERSION });
      expect(execRunner.mock.calls.map(([command, args]) => [command, args.at(-1) === "--version" ? "--version" : args.at(-2)])).toEqual([
        ["/usr/bin/python3", "control"], [SANDBOX_EXEC, "sandbox"], [SANDBOX_EXEC, "--version"],
      ]);
      await expect(probeSeatbelt({ ...options(), execRunner })).resolves.toEqual(first);
      expect(execRunner).toHaveBeenCalledTimes(3);
      clearSeatbeltProbeCache();
      await expect(probeSeatbelt({ ...options(), execRunner })).resolves.toEqual(first);
      expect(execRunner).toHaveBeenCalledTimes(6);
    });

    it("fails closed if the unsandboxed negative control cannot write", async () => {
      const execRunner = mockSeatbeltRunner({ phase: "control", check: "control_write" });
      await expect(probeSeatbelt({ ...options(), execRunner })).resolves.toMatchObject({
        available: false, backend: "seatbelt", reason: expect.stringContaining("unsandboxed control failed (check control_write failed (EACCES))"),
      });
      expect(execRunner).toHaveBeenCalledTimes(1);
    });

    it.each(SEATBELT_DENIALS)("fails closed when the denied operation %s is unexpectedly allowed", async (check) => {
      const execRunner = mockSeatbeltRunner({ phase: "sandbox", check });
      await expect(probeSeatbelt({ ...options(), execRunner })).resolves.toMatchObject({
        available: false, backend: "seatbelt", reason: expect.stringContaining(`check ${check} failed (allowed)`),
      });
      expect(execRunner).toHaveBeenCalledTimes(2);
    });

    it.each([
      { phase: "version", reason: "Freehand did not start inside the Seatbelt sandbox", calls: 3 },
      { phase: "missing", reason: "spawn /usr/bin/sandbox-exec ENOENT", calls: 2 },
    ] as const)("fails closed on a $phase failure", async ({ phase, reason, calls }) => {
      const execRunner = mockSeatbeltRunner({ phase });
      await expect(probeSeatbelt({ ...options(), execRunner })).resolves.toMatchObject({
        available: false, backend: "seatbelt", reason: expect.stringContaining(reason),
      });
      expect(execRunner).toHaveBeenCalledTimes(calls);
    });

    it.each([
      { name: "missing verdict", edit: (lines: string[]) => lines.slice(1), reason: "check write_ro did not run" },
      { name: "duplicate verdict", edit: (lines: string[]) => [...lines, lines[0]], reason: "unexpected or duplicate check verdict" },
      { name: "unexpected check name", edit: (lines: string[]) => [...lines, '{"check":"unrecognized","ok":true}'], reason: "unexpected or duplicate check verdict" },
      { name: "non-JSON verdict", edit: (lines: string[]) => [...lines, "not JSON"], reason: "unparsable check verdict" },
    ])("fails closed on a $name even with exit code zero", async ({ edit, reason }) => {
      const execRunner = mockSeatbeltRunner({
        phase: "sandbox", sandboxOutput: (output) => ({ ...output, stdout: edit(output.stdout.split("\n")).join("\n") }),
      });
      await expect(probeSeatbelt({ ...options(), execRunner })).resolves.toMatchObject({
        available: false, backend: "seatbelt", reason: expect.stringContaining(reason),
      });
      expect(execRunner).toHaveBeenCalledTimes(2);
    });

    it("refuses sandbox-exec stderr even when all verdicts pass and the exit code is zero", async () => {
      const execRunner = mockSeatbeltRunner({
        phase: "sandbox", sandboxOutput: (output) => ({ ...output, stderr: "sandbox-exec: could not apply profile\n" }),
      });
      await expect(probeSeatbelt({ ...options(), execRunner })).resolves.toMatchObject({
        available: false, backend: "seatbelt", reason: expect.stringContaining("sandbox-exec rejected the launch; exit 0"),
      });
      expect(execRunner).toHaveBeenCalledTimes(2);
    });

    it("cleans up without trying to listen when the Unix socket path is too long", async () => {
      const longTmp = join(root, "x".repeat(104));
      mkdirSync(longTmp);
      vi.stubEnv("TMPDIR", longTmp);
      const createServer = vi.spyOn(net, "createServer").mockClear();
      const execRunner = mockSeatbeltRunner();
      await expect(probeSeatbelt({ ...options(), execRunner })).resolves.toMatchObject({
        available: false, backend: "seatbelt", reason: expect.stringContaining("Unix socket path is too long"),
      });
      expect(createServer).not.toHaveBeenCalled();
      expect(execRunner).not.toHaveBeenCalled();
    });

    it("closes the listener and cleans up after an asynchronous socket error", async () => {
      const server = new net.Server();
      const close = vi.spyOn(server, "close");
      vi.spyOn(server, "listen").mockImplementationOnce(() => {
        queueMicrotask(() => server.emit("error", Object.assign(new Error("fixture socket error"), { code: "EADDRINUSE" })));
        return server;
      });
      vi.spyOn(net, "createServer").mockReturnValueOnce(server);
      const execRunner = mockSeatbeltRunner();
      await expect(probeSeatbelt({ ...options(), execRunner })).resolves.toMatchObject({
        available: false, backend: "seatbelt", reason: expect.stringContaining("scratch setup (EADDRINUSE)"),
      });
      expect(close).toHaveBeenCalledOnce();
      expect(execRunner).not.toHaveBeenCalled();
    });

    it("does not cache a timeout during the sandboxed syscall checks", async () => {
      const sandboxOutput = vi.fn<(output: ProbeOutput) => ProbeOutput>((output) => output)
        .mockImplementationOnce((output) => ({ ...output, ok: false, stdout: "", exitCode: null, timedOut: true }));
      const execRunner = mockSeatbeltRunner({ phase: "sandbox", sandboxOutput });
      await expect(probeSeatbelt({ ...options(), execRunner })).resolves.toMatchObject({
        available: false, backend: "seatbelt", reason: expect.stringContaining("self-test failed (timed out)"),
      });
      expect(execRunner).toHaveBeenCalledTimes(2);
      await expect(probeSeatbelt({ ...options(), execRunner })).resolves.toMatchObject({ available: true, backend: "seatbelt" });
      expect(execRunner).toHaveBeenCalledTimes(5);
    });

    it.runIf(process.platform === "darwin")("compiles the real sandbox-exec profile and verifies kernel enforcement", async (context) => {
      const binaryPath = join(root, "freehand");
      writeFile(binaryPath, STOCK_PYTHON_LAUNCHER + "sys.exit(1)\n", 0o700);
      const result = await probeSeatbelt({ binaryPath });
      if (!result.available && !process.env.CI && process.env.AGRMCP_REQUIRE_SEATBELT_TESTS !== "1") {
        return context.skip(true, result.reason ?? "Seatbelt unavailable");
      }
      expect(result.available, result.reason).toBe(true);
      expect(result).toMatchObject({ backend: "seatbelt", binaryPath: SANDBOX_EXEC, detail: SEATBELT_VERSION });
    }, 60_000);
  });

  it.each(["success", "loopback endpoint", "policy error", "symlinked runtime root"] as const)("stages a private job outside orchestrator state (%s)", async (scenario) => {
    const scratch = mkdtempSync(join(homedir(), ".agrmcp-freehand-seatbelt-test-"));
    try {
      // A test-owned tmpdir gives this run its own predictable runtime root and keeps the probe's socket path short.
      const scratchTmp = mkdtempSync(join("/tmp", "freehand-"));
      try {
        vi.stubEnv("TMPDIR", scratchTmp);
        const fixture = nativeFixture(realpathSync(scratch));
        writeFile(fixture.binaryPath, "#!/bin/sh\n[ \"$*\" = --version ] || exit 1\nprintf 'freehand 0.1.3\\n'\n", 0o700);
        const externalAuth = join(realpathSync(scratch), "credentials", "external-auth.json");
        writeFile(externalAuth, '{"fixture":"external-auth"}');
        symlinkSync(externalAuth, join(fixture.realFreehandHome, "auth.json"));
        const adapter = new FreehandAdapter({ platform: "darwin", seatbeltExecRunner: mockSeatbeltRunner() });
        const privateRuntimeRoot = join(realpathSync(tmpdir()), SEATBELT_RUNTIME_ROOT);
        const runtimeDir = join(privateRuntimeRoot, basename(fixture.jobDir));
        const jobFhHome = join(runtimeDir, "fh-home");
        expect(relative(fixture.stateDir, jobFhHome).split(sep)[0]).toBe("..");
        await expect(assertSeatbeltProbeCleanup(() => adapter.probe("freehand-local", HARNESS))).resolves.toMatchObject({
          installed: true, security_guarantees: { readonly: "os_sandbox" }, note: expect.stringContaining(SEATBELT_VERSION),
        });
        const input = request({ ...fixture, env: { ...fixture.env, TMPDIR: scratchTmp } });
        const build = (options = input) => assertSeatbeltProbeCleanup(() => adapter.buildInvocation(options));
        // The native launch builder reads process.platform itself, unlike the adapter's injected probe.
        const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
        Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
        try {
          if (scenario === "policy error") {
            const protectedCwd = join(fixture.stateDir, "plans");
            mkdirSync(protectedCwd);
            await expect(build({ ...input, cwd: protectedCwd })).rejects.toMatchObject({
              code: "SANDBOX_UNAVAILABLE", message: expect.stringContaining("private state directory"),
            });
            expect(existsSync(runtimeDir)).toBe(false);
            return;
          }
          if (scenario === "symlinked runtime root") {
            const target = join(scratch, "runtime-root-target");
            const targetJob = join(target, basename(fixture.jobDir));
            const sentinel = join(targetJob, "keep.txt");
            writeFile(sentinel, "do not remove this fixture\n");
            symlinkSync(target, privateRuntimeRoot, "dir");
            const rm = vi.spyOn(fsPromises, "rm").mockClear();
            await expect(build()).rejects.toMatchObject({
              code: "SANDBOX_UNAVAILABLE", message: expect.stringContaining("runtime directory is not a private directory owned by this user"),
            });
            for (const path of [privateRuntimeRoot, runtimeDir, target, targetJob]) {
              expect(rm).not.toHaveBeenCalledWith(path, expect.anything());
            }
            expect(readlinkSync(privateRuntimeRoot)).toBe(target);
            expect(readFileSync(sentinel, "utf8")).toBe("do not remove this fixture\n");
            expect(readdirSync(targetJob)).toEqual(["keep.txt"]);
            return;
          }
          const loopback = scenario === "loopback endpoint";
          if (loopback) input.harness = { ...HARNESS, default_upstream_provider: "openai-chat", api_base: "http://localhost:11434/v1" };
          const launch = await build();
          expect(launch).toMatchObject({
            command: SANDBOX_EXEC, sandboxLauncher: true, envOverrides: { FREEHAND_HOME: jobFhHome, TMPDIR: join(jobFhHome, "tmp") },
            tempDirs: [runtimeDir],
          });
          expect(launch.args[0]).toBe("-p");
          const profile = launch.args[1];
          const rules = profile.split("\n");
          expect(rules).toContain('(allow file-write* (subpath (param "JOB_FH_HOME")) (subpath (param "JOB_TMP")))');
          expect(profile).not.toContain(jobFhHome);
          expect(rules.includes(SEATBELT_DENY_LOOPBACK)).toBe(!loopback);
          const params = launch.args.slice(2, launch.args.indexOf("--"));
          expect(params).toEqual(expect.arrayContaining([
            `-DJOB_FH_HOME=${jobFhHome}`, `-DJOB_TMP=${join(jobFhHome, "tmp")}`, `-DJOB_CONFIG=${join(jobFhHome, "config.json")}`,
            `-DJOB_AUTH=${join(jobFhHome, "auth.json")}`, `-DPRIVATE_RUNTIME_ROOT=${privateRuntimeRoot}`,
          ]));
          const paramFor = (path: string, namePattern: RegExp): string => {
            const arg = params.find((entry) => entry.startsWith("-D") && entry.endsWith(`=${path}`));
            expect(arg, path).toBeDefined();
            const name = arg!.slice(2, -`=${path}`.length);
            expect(name, path).toMatch(namePattern);
            return name;
          };
          const denyRead = "(deny file-read* file-test-existence file-map-executable";
          // State, runs and the real home have no exceptions: the writable job lives outside them.
          for (const path of [fixture.realFreehandHome, fixture.stateDir, fixture.runsDir]) {
            const name = paramFor(path, /^DENY_DIR_\d+$/);
            expect(rules, path).toContain(`${denyRead} (subpath (param "${name}")))`);
          }
          const externalAuthParam = paramFor(externalAuth, /^DENY_FILE_\d+$/);
          expect(rules).toContain(`${denyRead} (literal (param "${externalAuthParam}")))`);
          const rootAlias = privateRuntimeRoot.startsWith("/private/") ? privateRuntimeRoot.slice("/private".length) : `/private${privateRuntimeRoot}`;
          const jobHomeAlias = join(rootAlias, basename(fixture.jobDir), "fh-home");
          expect(params).toEqual(expect.arrayContaining([
            `-DPRIVATE_RUNTIME_ROOT_ALIAS=${rootAlias}`, `-DJOB_FH_HOME_ALIAS=${jobHomeAlias}`, `-DJOB_TMP_ALIAS=${join(jobHomeAlias, "tmp")}`,
          ]));
          const exceptions = ["JOB_FH_HOME", "JOB_FH_HOME_ALIAS", "JOB_TMP", "JOB_TMP_ALIAS"]
            .map((name) => `(require-not (subpath (param "${name}")))`).join(" ");
          for (const name of ["PRIVATE_RUNTIME_ROOT", "PRIVATE_RUNTIME_ROOT_ALIAS"]) {
            expect(rules).toContain(`${denyRead} (require-all (subpath (param "${name}")) ${exceptions}))`);
          }
          expect(launch.args[launch.args.indexOf("--") + 1]).toBe(fixture.binaryPath);
          expect(existsSync(join(jobFhHome, "config.json"))).toBe(true);
          expect(existsSync(join(fixture.jobDir, "fh-home"))).toBe(false);
        } finally {
          Object.defineProperty(process, "platform", platform);
        }
      } finally {
        rmSync(scratchTmp, { recursive: true, force: true });
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

const ENGLISH_WSL_LIST = [
  "  NAME               STATE      VERSION",
  "* Ubuntu-24.04       Running    2",
  "  Debian             Stopped    1",
  "",
].join("\r\n");
const RUSSIAN_WSL_LIST = [
  "  ИМЯ                  СОСТОЯНИЕ     ВЕРСИЯ",
  "* Ubuntu-18.04         Выполняется   1",
  "  docker-desktop       Выполняется   2",
  "  rancher-desktop      Выполняется   2",
  "  Ubuntu Lab-24.04     Остановлена   2",
  "  Debian-12.1          Выполняется   2",
  "",
].join("\r\n");
const SYSTEM_WSL_BINARY = String.raw`C:\Windows\System32\wsl.exe`;
const WSL_DISTRO = "Ubuntu-24.04";
const WSL_FREEHAND_PATH = "/home/freehand/.local/bin/freehand";
const WSL_ENDPOINT = { provider: "openai-responses", authMode: "none" } as const;
const WSL_WRITE_INPUT = {
  platform: "win32", mode: "write", distro: WSL_DISTRO, cwd: String.raw`C:\Users\freehand\checkout`,
  freehandPath: WSL_FREEHAND_PATH, freehandArgs: [] as string[], endpoint: WSL_ENDPOINT, mcpServers: {},
  jobId: "freehand-wsl-bridge-test", prompt: PROMPT, env: {},
} as const;
const WSL_READY = {
  v: 1,
  freehand: { installed: true, supported: true, version: "0.1.3", path: WSL_FREEHAND_PATH },
  auth: { status: "ready", detail: "no API key is required for this endpoint" },
  bwrap: { ok: true },
  landlock: { ok: true, abi: 4 },
};
const WSL_LANDLOCK = { ...WSL_READY, bwrap: { ok: false, reason: "bwrap is missing" } };
const WSL_NO_SANDBOX = { ...WSL_LANDLOCK, landlock: { ok: false, reason: "Landlock ABI is too old" } };
const WSL_NO_FREEHAND = { ...WSL_NO_SANDBOX, freehand: { installed: false }, auth: null };
const WSL_OLD_FREEHAND = { ...WSL_NO_SANDBOX, freehand: { ...WSL_READY.freehand, version: "0.1.2", supported: false } };

function wslListing(text = ENGLISH_WSL_LIST): Awaited<ReturnType<WslExecRunner>> {
  return { stdout: Buffer.from(`\uFEFF${text}`, "utf16le"), stderr: "", exitCode: 0 };
}

function wslReport(record: { v: number }): Awaited<ReturnType<WslExecRunner>> {
  return { stdout: `AGRMCP_WSL_PROBE ${JSON.stringify(record)}\n`, stderr: "", exitCode: 0 };
}

function mockWslRunner(report = wslReport(WSL_READY), list = wslListing(), binary?: string) {
  return vi.fn<WslExecRunner>(async (command, args, { env }) => {
    expect(command).toBe(binary ?? resolveSystemWslBinary(env));
    if (args[0] === "-l") {
      expect(args).toEqual(["-l", "-v"]);
      return list;
    }
    expect(args).toEqual(["-d", WSL_DISTRO, "--exec", "sh", "-lc", "exec python3 -I -S -B -"]);
    return report;
  });
}

function readWslFrame(stdin: string) {
  const boundary = stdin.indexOf("\n");
  expect(boundary).toBeGreaterThan(0);
  const header = JSON.parse(stdin.slice(0, boundary));
  const prompt = stdin.slice(boundary + 1);
  expect(header.v).toBe(1);
  expect(header.prompt_bytes).toBe(Buffer.byteLength(prompt, "utf8"));
  return { header, prompt };
}

describe("Freehand Windows WSL2", () => {
  describe("distribution discovery and paths", () => {
    it.each([
      [{}, SYSTEM_WSL_BINARY],
      [{ SystemRoot: "D:/Custom Windows" }, String.raw`D:\Custom Windows\System32\wsl.exe`],
      [{ SYSTEMROOT: String.raw`E:\Windows` }, String.raw`E:\Windows\System32\wsl.exe`],
      [{ sYsTeMrOoT: "F:/Windows" }, String.raw`F:\Windows\System32\wsl.exe`],
      [{ SystemRoot: "relative/Windows" }, SYSTEM_WSL_BINARY],
      [{ SystemRoot: "D:Windows" }, SYSTEM_WSL_BINARY],
      [{ SystemRoot: "D:/Windows\0fake" }, SYSTEM_WSL_BINARY],
      [{ SystemRoot: "D:/Windows\rfake" }, SYSTEM_WSL_BINARY],
      [{ SystemRoot: "D:/Windows\nfake" }, SYSTEM_WSL_BINARY],
    ])("resolves the system WSL executable from %j", (env, expected) => {
      expect(resolveSystemWslBinary(env)).toBe(expected);
    });

    it.each([
      { encoding: "UTF-16LE with BOM", text: ENGLISH_WSL_LIST, raw: Buffer.from(`\uFEFF${ENGLISH_WSL_LIST}`, "utf16le") },
      { encoding: "UTF-16LE without BOM (ASCII)", text: ENGLISH_WSL_LIST, raw: Buffer.from(ENGLISH_WSL_LIST, "utf16le") },
      { encoding: "UTF-16LE without BOM (Cyrillic)", text: RUSSIAN_WSL_LIST, raw: Buffer.from(RUSSIAN_WSL_LIST, "utf16le") },
      { encoding: "UTF-16BE with BOM", text: RUSSIAN_WSL_LIST, raw: Buffer.from(`\uFEFF${RUSSIAN_WSL_LIST}`, "utf16le").swap16() },
      { encoding: "UTF-8", text: RUSSIAN_WSL_LIST, raw: Buffer.from(RUSSIAN_WSL_LIST, "utf8") },
    ])("decodes $encoding and normalizes CRLF", ({ text, raw }) => {
      expect(decodeWslOutput(raw)).toBe(text.replaceAll("\r\n", "\n"));
    });

    it("parses English columns and chooses the default WSL2 distribution", () => {
      const output = `${ENGLISH_WSL_LIST}  Other Linux-2.0   Running    2\r\n`;
      const distros = parseWslDistroList(output);
      expect(distros).toEqual([
        { name: WSL_DISTRO, state: "Running", version: 2, isDefault: true },
        { name: "Debian", state: "Stopped", version: 1, isDefault: false },
        { name: "Other Linux-2.0", state: "Running", version: 2, isDefault: false },
      ]);
      expect(selectWsl2Distro(distros)).toEqual(distros[0]);
    });

    it("parses Russian columns and never selects WSL1, even when it is default or explicitly requested", () => {
      const distros = parseWslDistroList(RUSSIAN_WSL_LIST);
      expect(distros).toEqual([
        { name: "Ubuntu-18.04", state: "Выполняется", version: 1, isDefault: true },
        { name: "docker-desktop", state: "Выполняется", version: 2, isDefault: false },
        { name: "rancher-desktop", state: "Выполняется", version: 2, isDefault: false },
        { name: "Ubuntu Lab-24.04", state: "Остановлена", version: 2, isDefault: false },
        { name: "Debian-12.1", state: "Выполняется", version: 2, isDefault: false },
      ]);
      expect(selectWsl2Distro(distros)).toEqual(distros[4]);
      expect(selectWsl2Distro(distros, "Ubuntu-18.04")).toEqual(distros[4]);
      expect(selectWsl2Distro(distros, "ubuntu lab-24.04")).toEqual(distros[3]);
      expect(selectWsl2Distro(distros.slice(0, 3))).toBeUndefined();
      expect(selectWsl2Distro(distros.slice(0, 3), "Docker-Desktop")).toEqual(distros[1]);
      expect(selectWsl2Distro(distros.slice(0, 3), "Rancher-Desktop")).toEqual(distros[2]);
    });

    it.each([
      [String.raw`C:\Users\foo`, "/mnt/c/Users/foo"],
      ["c:/a/b", "/mnt/c/a/b"],
      [String.raw`\\?\C:\foo`, "/mnt/c/foo"],
      [String.raw`\\wsl.localhost\Ubuntu\home\freehand`, "/home/freehand"],
      [String.raw`\\wsl$\UBUNTU\home\freehand`, "/home/freehand"],
    ])("maps %s to %s", (windowsPath, wslPath) => {
      expect(translateWindowsPathToWsl(windowsPath, "Ubuntu")).toEqual({ ok: true, wslPath });
    });

    it.each([
      { path: String.raw`\\server\share`, reason: "a remote share is refused" },
      { path: String.raw`\\wsl$\Debian\home`, reason: "different WSL distribution" },
      { path: String.raw`freehand\checkout`, reason: "relative" },
      { path: "C:", reason: "drive-relative" },
      { path: "C:freehand", reason: "drive-relative" },
      { path: String.raw`C:\freehand\..\checkout`, reason: "'..' segment" },
      { path: String.raw`\\wsl$\Ubuntu\..\checkout`, reason: "'..' segment" },
      { path: "C:/freehand\0checkout", reason: "NUL byte or a line break" },
      { path: "C:/freehand\ncheckout", reason: "NUL byte or a line break" },
    ])("refuses an unsafe path: $reason ($path)", ({ path, reason }) => {
      expect(translateWindowsPathToWsl(path, "Ubuntu")).toEqual({ ok: false, reason: expect.stringContaining(reason) });
    });
  });

  describe("probe", () => {
    const opts = { platform: "win32", endpoint: WSL_ENDPOINT, env: { WSLENV: "FREEHAND_HOST_SECRET/u" }, timeoutMs: 1200 } as const;

    it("is unavailable off Windows without executing anything", async () => {
      const execRunner = mockWslRunner();
      await expect(probeWslFreehand({ ...opts, platform: "linux", execRunner })).resolves.toMatchObject({
        wslAvailable: false, freehandInstalled: false, sandbox: { available: false, reason: expect.stringContaining("only available on Windows") },
      });
      expect(execRunner).not.toHaveBeenCalled();
    });

    it.each([
      { kind: "bwrap", report: WSL_READY, detail: `Windows WSL2 (${WSL_DISTRO}, bwrap)` },
      { kind: "landlock", report: WSL_LANDLOCK, detail: `Windows WSL2 (${WSL_DISTRO}, Landlock ABI v4 + seccomp)` },
    ])("accepts a verified $kind sandbox in the selected WSL2 distribution", async ({ kind, report, detail }) => {
      const execRunner = mockWslRunner(wslReport(report));
      await expect(probeWslFreehand({ ...opts, execRunner })).resolves.toMatchObject({
        wslAvailable: true, distro: WSL_DISTRO, freehandInstalled: true, freehandPath: WSL_FREEHAND_PATH, freehandVersion: "0.1.3",
        versionSupported: true, authStatus: "ready", wslSandboxKind: kind,
        sandbox: { available: true, backend: "wsl2", binaryPath: SYSTEM_WSL_BINARY, wslDistro: WSL_DISTRO, detail, ...(kind === "landlock" ? { abi: 4 } : {}) },
      });
      expect(execRunner).toHaveBeenCalledTimes(2);
      const [listCall, probeCall] = execRunner.mock.calls;
      expect(listCall![2]).toEqual({ timeoutMs: opts.timeoutMs, env: { WSL_UTF8: "1" } });
      expect(probeCall![2]).toMatchObject({ input: expect.stringContaining("AGRMCP_WSL_PROBE"), env: { WSL_UTF8: "1" } });
      expect(probeCall![2].env).not.toHaveProperty("WSLENV");
    });

    it.each([
      { name: "no sandbox", report: WSL_NO_SANDBOX, installed: true, supported: true, reason: "has no usable readonly sandbox" },
      { name: "missing Freehand", report: WSL_NO_FREEHAND, installed: false, supported: false, reason: "Install Freehand inside the WSL2 distribution" },
      { name: "older than 0.1.3", report: WSL_OLD_FREEHAND, installed: true, supported: false, reason: "older than 0.1.3" },
    ])("reports $name without claiming sandbox readiness", async ({ report, installed, supported, reason }) => {
      const execRunner = mockWslRunner(wslReport(report));
      await expect(probeWslFreehand({ ...opts, execRunner })).resolves.toMatchObject({
        wslAvailable: true, freehandInstalled: installed, versionSupported: supported,
        sandbox: { available: false, backend: "wsl2" }, diagnostic: expect.stringContaining(reason),
      });
      expect(execRunner).toHaveBeenCalledTimes(2);
    });

    it.each([
      { list: wslListing("* Ubuntu    Running    1\r\n"), reason: "WSL1 only" },
      { list: wslListing("Windows Subsystem for Linux has no installed distributions.\r\n"), reason: "no installed distribution" },
      { list: { stdout: "", stderr: "", exitCode: null, spawnErrorCode: "ENOENT" }, reason: "could not be started (ENOENT)" },
    ])("stops before probing a distribution when listing reports $reason", async ({ list, reason }) => {
      const execRunner = mockWslRunner(undefined, list);
      await expect(probeWslFreehand({ ...opts, execRunner })).resolves.toMatchObject({
        wslAvailable: false, freehandInstalled: false, diagnostic: expect.stringContaining(reason), sandbox: { available: false },
      });
      expect(execRunner).toHaveBeenCalledTimes(1);
    });

    it("fails closed on malformed probe JSON, even with a zero exit code", async () => {
      const execRunner = mockWslRunner({ stdout: 'AGRMCP_WSL_PROBE {"v":', stderr: "", exitCode: 0 });
      await expect(probeWslFreehand({ ...opts, execRunner })).resolves.toMatchObject({
        wslAvailable: true, freehandInstalled: false, sandbox: { available: false }, diagnostic: expect.stringContaining("produced no valid result"),
      });
    });

    it.each(["listing", "in-distro"] as const)("does not cache a timeout during %s", async (phase) => {
      const execRunner = mockWslRunner();
      const timeout = { stdout: "", stderr: "", exitCode: null, timedOut: true };
      if (phase === "in-distro") execRunner.mockResolvedValueOnce(wslListing());
      execRunner.mockResolvedValueOnce(timeout);
      await expect(probeWslFreehand({ ...opts, execRunner })).resolves.toMatchObject({
        sandbox: { available: false, reason: expect.stringContaining(phase === "listing" ? "did not answer" : "timed out") },
      });
      expect(execRunner).toHaveBeenCalledTimes(phase === "listing" ? 1 : 2);
      await expect(probeWslFreehand({ ...opts, execRunner })).resolves.toMatchObject({ sandbox: { available: true } });
      expect(execRunner).toHaveBeenCalledTimes(phase === "listing" ? 3 : 4);
    });

    it("keys the probe cache and sandbox path by the resolved executable, honoring an explicit override", async () => {
      const env = { SYSTEMROOT: "D:/Windows" };
      const expected = String.raw`D:\Windows\System32\wsl.exe`;
      const execRunner = mockWslRunner(undefined, undefined, expected);
      await expect(probeWslFreehand({ ...opts, env, execRunner })).resolves.toMatchObject({ sandbox: { binaryPath: expected } });
      expect(execRunner).toHaveBeenCalledTimes(2);
      const fallbackRunner = mockWslRunner();
      await expect(probeWslFreehand({ ...opts, execRunner: fallbackRunner })).resolves.toMatchObject({
        sandbox: { binaryPath: SYSTEM_WSL_BINARY },
      });
      expect(fallbackRunner).toHaveBeenCalledTimes(2);
      const override = "synthetic-wsl.exe";
      const overrideRunner = mockWslRunner(undefined, undefined, override);
      await expect(probeWslFreehand({ ...opts, env, wslBinary: override, execRunner: overrideRunner })).resolves.toMatchObject({
        sandbox: { binaryPath: override },
      });
      expect(overrideRunner).toHaveBeenCalledTimes(2);
    });

    it("does not propagate relative or malformed POSIX paths from the probe", async () => {
      const execRunner = mockWslRunner(wslReport({ ...WSL_READY,
        freehand: { ...WSL_READY.freehand, home: "relative/home" }, bwrap: { ok: true, path: "/bin/bwrap\n" },
      }));
      const result = await probeWslFreehand({ ...opts, execRunner });
      expect(result).not.toHaveProperty("freehandHome");
      expect(result).not.toHaveProperty("wslBwrapPath");
    });

    it("reuses the cached result but re-probes the distribution on refresh", async () => {
      const execRunner = mockWslRunner().mockResolvedValueOnce(wslListing()).mockResolvedValueOnce(wslReport(WSL_NO_SANDBOX));
      const first = await probeWslFreehand({ ...opts, execRunner });
      expect(first.sandbox.available).toBe(false);
      await expect(probeWslFreehand({ ...opts, execRunner })).resolves.toEqual(first);
      expect(execRunner).toHaveBeenCalledTimes(2);
      await expect(probeWslFreehand({ ...opts, execRunner, refresh: true })).resolves.toMatchObject({ sandbox: { available: true } });
      expect(execRunner).toHaveBeenCalledTimes(4);
    });
  });

  describe("invocation", () => {
    const cwd = WSL_WRITE_INPUT.cwd;
    const mcpSecret = "freehand-synthetic-mcp-secret";
    const hostSecret = "freehand-synthetic-host-secret";
    const freehandArgs = ["--model", MODEL.cli_model, "-p", "-", "--json"];
    const commandArgs = ["-d", WSL_DISTRO, "--exec", "python3", "-I", "-S", "-B", "-c", WSL_BOOTSTRAP_LOADER];
    const bridgeInput = {
      ...WSL_WRITE_INPUT, mode: "readonly", freehandArgs,
      mcpServers: { docs: { url: "https://docs.example.test/", headers: { Authorization: mcpSecret } } },
    } as const;

    function wslRequest(root: string) {
      return request({
        cwd, jobDir: join(root, "freehand-wsl-job"),
        env: { FREEHAND_HOME: join(root, "real-freehand"), WSLENV: "OPENAI_API_KEY/u", OPENAI_API_KEY: hostSecret },
      });
    }

    it.each(["bwrap", "landlock"] as const)("keeps prompt and credentials off the %s launcher command line", (kind) => {
      const built = buildFreehandWslInvocation({ ...bridgeInput, wslSandboxKind: kind });
      expect(built).toMatchObject({ command: SYSTEM_WSL_BINARY, args: commandArgs, sandboxLauncher: true });
      const argv = built.args.join(" ");
      expect(argv).not.toContain(PROMPT);
      expect(argv).not.toContain(mcpSecret);
      expect(argv).not.toContain(WSL_FREEHAND_PATH);
      expect(built.args).not.toContain(WSL_SUPERVISOR_SCRIPT);
      const { header, prompt } = readWslFrame(built.stdinPayload);
      expect(header).toMatchObject({
        mode: "readonly", sandbox: kind, cwd: "/mnt/c/Users/freehand/checkout", freehand: WSL_FREEHAND_PATH,
        args: freehandArgs, mcp_servers: {}, supervisor: WSL_SUPERVISOR_SCRIPT, lease_seed: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(Object.keys(header.mcp_servers)).toEqual([]);
      if (kind === "landlock") expect(header.landlock_script).toBe(WSL_LANDLOCK_LAUNCHER_SCRIPT);
      else expect(header).not.toHaveProperty("landlock_script");
      expect(prompt).toBe(PROMPT);
      expect(built.stdinPayload).not.toContain(mcpSecret);
    });

    it("only sends write-mode MCP headers through framed stdin, not argv", () => {
      const built = buildFreehandWslInvocation({ ...bridgeInput, mode: "write" });
      expect(built).toMatchObject({ command: SYSTEM_WSL_BINARY, args: commandArgs, sandboxLauncher: false });
      expect(built.args.join(" ")).not.toContain(mcpSecret);
      expect(built.args.join(" ")).not.toContain(PROMPT);
      const { header, prompt } = readWslFrame(built.stdinPayload);
      expect(header).toMatchObject({ mode: "write", sandbox: null, mcp_servers: bridgeInput.mcpServers });
      expect(prompt).toBe(PROMPT);
    });

    it("uses the system launcher unless overridden and keeps the bootstrap within the argv budget", () => {
      const env = { SystemRoot: "D:/Windows" };
      expect(buildFreehandWslInvocation({ ...WSL_WRITE_INPUT, env }).command).toBe(String.raw`D:\Windows\System32\wsl.exe`);
      expect(buildFreehandWslInvocation({ ...WSL_WRITE_INPUT, env, wslBinary: "mock-wsl" }).command).toBe("mock-wsl");
      expect(WSL_BOOTSTRAP_LOADER.length).toBeLessThan(400);
      expect(WSL_BOOTSTRAP_LOADER.length).toBeLessThanOrEqual(1000);
      expect(WSL_BOOTSTRAP_LOADER).not.toMatch(/["\\]/);
    });

    it.each([
      [1, 1800], [2000.1, 2361], [4000, 3300], [0, undefined], [-1, undefined],
      [NaN, undefined], [Infinity, undefined], [undefined, undefined],
    ])("frames the clamped lease refresh threshold for expectedRunSec %s", (expectedRunSec, leaseMinSec) => {
      const built = buildFreehandWslInvocation({ ...WSL_WRITE_INPUT, expectedRunSec });
      expect(readWslFrame(built.stdinPayload).header.lease_min_sec).toBe(leaseMinSec);
    });

    it("drops unsafe optional paths rather than forwarding them to the supervisor", () => {
      const built = buildFreehandWslInvocation({ ...WSL_WRITE_INPUT, freehandHome: "/home\0invalid", wslBwrapPath: "relative/bwrap" });
      const { header } = readWslFrame(built.stdinPayload);
      expect(header).not.toHaveProperty("freehand_home");
      expect(header).not.toHaveProperty("bwrap_path");
    });

    it.each([
      { provider: "openai-responses", authMode: "api_key" }, { provider: "anthropic", authMode: "auto" },
    ] as const)("refuses $provider/$authMode at a custom base without api_key_env", async (route) => {
      const endpoint = { ...route, apiBase: "https://gateway.example.test/v1" };
      expect(() => buildFreehandWslInvocation({ ...WSL_WRITE_INPUT, endpoint })).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
      await expect(probeWslFreehand({ platform: "win32", endpoint, env: {}, execRunner: mockWslRunner() })).resolves.toMatchObject({
        authStatus: "unauthenticated", authDetail: expect.stringContaining("explicit api_key_env"),
      });
      expect(() => buildFreehandWslInvocation({ ...WSL_WRITE_INPUT, endpoint: { ...endpoint, apiKeyEnv: "GATEWAY_KEY" } })).not.toThrow();
    });

    it("refuses readonly without a verified WSL2 sandbox", () => {
      expect(() => buildFreehandWslInvocation(bridgeInput)).toThrow(expect.objectContaining({ code: "SANDBOX_UNAVAILABLE" }));
    });

    it.each([
      { kind: "bwrap", report: WSL_READY }, { kind: "landlock", report: WSL_LANDLOCK },
    ])("upgrades the stock adapter and builds a readonly $kind invocation without leaking host data", async ({ kind, report }) => {
      const scratch = mkdtempSync(join(tmpdir(), "freehand-wsl-test-"));
      try {
        const input = wslRequest(scratch);
        const execRunner = mockWslRunner(wslReport(report));
        const adapter = new FreehandAdapter({ platform: "win32", wslExecRunner: execRunner });
        await expect(adapter.probe(input.harnessId, input.harness)).resolves.toMatchObject({
          installed: true, version_supported: true, security_guarantees: { readonly: "os_sandbox" }, note: expect.stringContaining("Windows WSL2"),
        });
        const built = await adapter.buildInvocation(input);
        expect(built).toMatchObject({ command: resolveSystemWslBinary(), args: commandArgs, sandboxLauncher: true, envOverrides: { WSLENV: "" } });
        expect(built.envOverrides).toEqual({ WSLENV: "" });
        expect(built.args.join(" ")).not.toContain(hostSecret);
        expect(built.args.join(" ")).not.toContain(PROMPT);
        expect(built.stdin).not.toContain(hostSecret);
        const { header, prompt } = readWslFrame(built.stdin);
        expect(header).toMatchObject({
          mode: "readonly", sandbox: kind, cwd: "/mnt/c/Users/freehand/checkout", freehand: WSL_FREEHAND_PATH,
          args: ["--provider", "openai-responses", "--model", MODEL.cli_model, "--effort", "high", "-p", "-", "--json"],
        });
        expect(prompt).toContain(READONLY_INSTRUCTION);
        expect(prompt).toContain(PROMPT);
        expect(existsSync(input.jobDir)).toBe(false);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    it.each([
      { name: "no sandbox", installed: true, code: "SANDBOX_UNAVAILABLE", runner: () => mockWslRunner(wslReport(WSL_NO_SANDBOX)) },
      { name: "no Freehand", installed: false, code: "HARNESS_UNAVAILABLE", runner: () => mockWslRunner(wslReport(WSL_NO_FREEHAND)) },
      { name: "no WSL2", installed: false, code: "HARNESS_UNAVAILABLE", runner: () => mockWslRunner(undefined, wslListing("* Debian   Stopped   1")) },
    ])("refuses readonly at the adapter when there is $name", async ({ installed, code, runner }) => {
      const scratch = mkdtempSync(join(tmpdir(), "freehand-wsl-test-"));
      try {
        const input = wslRequest(scratch);
        const adapter = new FreehandAdapter({ platform: "win32", wslExecRunner: runner() });
        await expect(adapter.probe(input.harnessId, input.harness)).resolves.toMatchObject({
          installed, security_guarantees: { readonly: "unsandboxed" },
        });
        await expect(adapter.buildInvocation(input)).rejects.toMatchObject({ code });
        expect(existsSync(input.jobDir)).toBe(false);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    it("never bridges a wrapper binary", async () => {
      const scratch = mkdtempSync(join(tmpdir(), "freehand-wsl-test-"));
      try {
        const input = { ...wslRequest(scratch), harness: { ...HARNESS, binary: join(scratch, "freehand-wrapper") } };
        const execRunner = mockWslRunner();
        const adapter = new FreehandAdapter({ platform: "win32", wslExecRunner: execRunner });
        await expect(adapter.probe(input.harnessId, input.harness)).resolves.toMatchObject({
          installed: false, note: expect.stringContaining("requires POSIX bash"), security_guarantees: { readonly: "unsandboxed" },
        });
        await expect(adapter.buildInvocation(input)).rejects.toMatchObject({ code: "HARNESS_UNAVAILABLE" });
        expect(execRunner).not.toHaveBeenCalled();
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    it("compiles the embedded supervisor and Landlock launcher with python3 -m py_compile", (context) => {
      const scratch = mkdtempSync(join(tmpdir(), "freehand-wsl-python-"));
      try {
        const supervisor = join(scratch, "freehand-supervisor.py");
        const landlock = join(scratch, "freehand-landlock.py");
        writeFile(supervisor, WSL_SUPERVISOR_SCRIPT);
        writeFile(landlock, WSL_LANDLOCK_LAUNCHER_SCRIPT);
        const result = spawnSync("python3", ["-m", "py_compile", supervisor, landlock], { encoding: "utf8", timeout: 5000 });
        if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return context.skip(true, "python3 is unavailable");
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });
  });
});

describe.skipIf(process.platform === "win32")("Freehand WSL2 supervisor policy", () => {
  function runSupervisorCheck(check: string, input?: string): void {
    // Load the shipped definitions without starting Freehand, a bridge, or a mount namespace.
    const entrypoint = WSL_SUPERVISOR_SCRIPT.indexOf("\ncode = EXIT_CODE\n");
    expect(entrypoint).toBeGreaterThan(0);
    const scratch = mkdtempSync(join(tmpdir(), "freehand-wsl-policy-"));
    try {
      const script = `${WSL_SUPERVISOR_SCRIPT.slice(0, entrypoint)}\n${check}`;
      // Isolated Python still allows stdlib mocks; no host configuration or credentials are needed.
      const result = runPython(["-c", script, realpathSync(scratch)], input);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  it("propagates the paths found by the Python probe into the supervisor", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "freehand-wsl-probe-paths-"));
    try {
      const root = realpathSync(scratch);
      const freehandHome = join(root, "login-freehand-home");
      const wslBwrapPath = join(root, "bwrap");
      const freehandPath = join(root, "freehand");
      writeFile(freehandPath, STOCK_PYTHON_LAUNCHER, 0o700);
      writeFile(wslBwrapPath, "#!/bin/sh\nexit 0\n", 0o700);
      const execRunner: WslExecRunner = async (_command, args, { input }) => {
        if (args[0] === "-l") return wslListing();
        const result = runPython(["-"], input, {
          PATH: `${root}${delimiter}${process.env.PATH ?? ""}`, FREEHAND_HOME: freehandHome, HOME: root,
        });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status };
      };
      const result = await probeWslFreehand({ platform: "win32", endpoint: WSL_ENDPOINT, env: {}, execRunner });
      expect(result).toMatchObject({ freehandPath, freehandHome, wslBwrapPath, wslSandboxKind: "bwrap" });
      const built = buildFreehandWslInvocation({
        ...WSL_WRITE_INPUT, ...result, distro: result.distro!, freehandPath: result.freehandPath!, mode: "readonly",
      });
      const { header } = readWslFrame(built.stdinPayload);
      expect(header).toMatchObject({ freehand_home: freehandHome, bwrap_path: wslBwrapPath });
      runSupervisorCheck(String.raw`
from unittest.mock import patch

header, _ = read_frame()
root = sys.argv[1]
with patch.dict(os.environ, {'FREEHAND_HOME': root + '/other-home'}):
    homes = real_freehand_homes(header['freehand_home'])
    assert homes[:2] == [header['freehand_home'], root + '/other-home'], homes
    assert real_freehand_homes('relative-home')[0] == root + '/other-home'
with patch.object(shutil, 'which', return_value='/fallback/bwrap') as which:
    def command(config):
        return bwrap_command(config, root + '/job', header['cwd'], [], [], header['freehand'], [])
    assert command(header)[0] == header['bwrap_path']
    which.assert_not_called()
    for path in (root, root + '/missing', 'relative/bwrap', '/bad' + chr(13) + '/bwrap'):
        assert command(dict(header, bwrap_path=path))[0] == '/fallback/bwrap'
`, built.stdinPayload);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.each([
    "{}\n", "[]\n", "{invalid}\n", '{"supervisor":true}\n', '{"supervisor":""}\n',
    '{"supervisor":"not python:"}\n', '{"supervisor":"pass"}',
    () => `${JSON.stringify({ supervisor: `#${"é".repeat(128 * 1024)}` })}\n`,
    () => `${JSON.stringify({ supervisor: "pass", padding: " ".repeat(4 * 1024 * 1024) })}\n`,
  ].map((input, index) => ({ index, input })))("fails closed on malformed bootstrap case $index", ({ input }) => {
    const result = runPython(["-c", WSL_BOOTSTRAP_LOADER], typeof input === "function" ? input() : input);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(125);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("agrmcp-wsl-config: invalid bootstrap\n");
  });

  it.runIf(process.platform === "linux").each(["api_key", "chatgpt"] as const)(
    "runs the framed Python bootstrap and hides staged %s credentials on both streams", (authMode) => {
      const scratch = mkdtempSync(join(tmpdir(), "freehand-wsl-bootstrap-"));
      try {
        const root = realpathSync(scratch);
        const freehandHome = join(root, "login-freehand-home");
        const freehandPath = join(root, "freehand");
        const credential = 'fixture-café"\\🚀-credential';
        writeFile(freehandPath, STOCK_PYTHON_LAUNCHER + String.raw`
import json, os

with open(os.path.join(os.environ['FREEHAND_HOME'], 'auth.json')) as handle:
    auth = json.load(handle)
if auth['active']:
    account = auth['accounts'][auth['active']]
    assert account['refresh_token'].startswith('agrmcp-lease-')
    secrets = [account['access_token'], account['refresh_token']]
else:
    assert auth['api_keys'].keys() == {'OPENAI_API_KEY'}
    secrets = list(auth['api_keys'].values())
os.write(1, sys.stdin.buffer.read() + b'\n')
for target in (1, 2):
    for secret in secrets:
        for variant in (secret, json.dumps(secret, ensure_ascii=False)[1:-1], json.dumps(secret, ensure_ascii=True)[1:-1]):
            os.write(target, ('secret=' + variant + '\n').encode('utf-8'))
`, 0o700);
        writeFile(join(freehandHome, "auth.json"), JSON.stringify({
          active: "fixture-account", accounts: { "fixture-account": {
            plan_usage: true, refresh_token: "synthetic-real-refresh-token", access_token: credential,
            expires_at: Date.now() / 1000 + 5000,
          } }, api_keys: { OPENAI_API_KEY: credential },
        }));
        const built = buildFreehandWslInvocation({
          ...WSL_WRITE_INPUT, cwd: `\\\\wsl$\\${WSL_DISTRO}${root.replaceAll("/", "\\")}`,
          freehandHome, freehandPath, endpoint: { ...WSL_ENDPOINT, authMode },
        });
        const result = runPython(built.args.slice(7), built.stdinPayload, { PATH: process.env.PATH, HOME: root, XDG_RUNTIME_DIR: root });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        const redacted = "secret=[REDACTED]\n".repeat(authMode === "chatgpt" ? 6 : 3);
        expect(result.stdout).toBe(`${PROMPT}\n${redacted}`);
        expect(result.stderr).toBe(redacted);
        expect(readdirSync(root).sort()).toEqual(["freehand", "login-freehand-home"]);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it("redacts raw and JSON-escaped secrets across all splits, including overlapping prefixes and CRLF", () => {
    runSupervisorCheck(String.raw`
from unittest.mock import patch

short = 'synthetic-key'
long = short + '-café"\\🚀'
multiline = 'fixture\r\nmultiline-key'
for secret in (short, long, multiline):
    redaction = secret_redactor([short, long, multiline] if secret == multiline else [short, long])
    for variant in (secret, json.dumps(secret, ensure_ascii=False)[1:-1], json.dumps(secret, ensure_ascii=True)[1:-1]):
        payload = b'check: ' + variant.encode('utf-8') + b'\nunterminated tail with no newline'
        expected = b'check: [REDACTED]\nunterminated tail with no newline'
        splits = [[payload[:i], payload[i:]] for i in range(1, len(payload))]
        splits.append([bytes([b]) for b in payload])
        for chunks in splits:
            for target in (1, 2):
                output = bytearray()
                def write(fd, data):
                    assert fd == target
                    output.extend(data[:3])
                    return min(len(data), 3)
                with patch.object(os, 'read', side_effect=chunks + [b'']), patch.object(os, 'write', side_effect=write):
                    relay(99, target, *redaction)
                assert output == expected, (secret, variant, chunks, output)
`);
  });

  it("relays a complete JSON line immediately while the source pipe stays open", () => {
    runSupervisorCheck(String.raw`
import select

key = 'synthetic-streaming-key'
redaction = secret_redactor([key])
line = json.dumps({'key': key}).encode('utf-8') + NLB
expected = b'{"key": "[REDACTED]"}' + NLB
read_in, write_in = os.pipe()
read_out, write_out = os.pipe()
worker = threading.Thread(target=relay, args=(read_in, write_out, *redaction), daemon=True)
worker.start()
try:
    os.write(write_in, line + b'partial')
    assert select.select([read_out], [], [], 1)[0], 'complete line was buffered'
    assert os.read(read_out, 8192) == expected
    assert worker.is_alive()
finally:
    os.close(write_in)
    worker.join(1)
    for fd in (read_in, read_out, write_out):
        os.close(fd)
assert not worker.is_alive()
`);
  });

  it("masks WSL interop and external credential symlink targets in both readonly launchers", () => {
    runSupervisorCheck(String.raw`
from unittest.mock import patch

root = sys.argv[1]
SANDBOX_TMP = root + '/sandbox-tmp'
home = root + '/freehand'
job = SANDBOX_TMP + '/job'
cwd = root + '/checkout'
external = [root + '/external-auth.json', root + '/external-config.json']
for path in (home, job, cwd):
    os.makedirs(path)
for name, target in zip(('auth.json', 'config.json'), external):
    with open(target, 'w') as handle:
        handle.write('{}')
    os.symlink(target, home + '/' + name)

isdir = os.path.isdir
with patch.object(os.path, 'isdir', side_effect=lambda path: path == '/run/WSL' or isdir(path)):
    masks = compute_masks([home], SANDBOX_TMP)
assert '/run/WSL' in masks, masks
targets = credential_targets([home], masks)
assert targets == external, targets

with patch.object(shutil, 'which', return_value='/usr/bin/bwrap'):
    command = bwrap_command({}, job, cwd, masks, targets, '/usr/bin/freehand', [])
assert ['--tmpfs', '/run/WSL'] in [command[i:i+2] for i in range(len(command))], command
for target in external:
    assert ['--ro-bind', '/dev/null', target] in [command[i:i+3] for i in range(len(command))], command
command = landlock_command({'landlock_script': 'pass'}, job, cwd, masks, targets, '/usr/bin/freehand', [])
policy = json.loads(command[command.index('--') - 1])
for path in ['/run/WSL'] + external:
    assert [path, 0] in policy['layers'], policy['layers']
`);
  });

  it("re-masks temporary credential targets after exposing cwd and refuses a cwd inside a target", () => {
    runSupervisorCheck(String.raw`
from unittest.mock import patch

root = sys.argv[1]
SANDBOX_TMP = root + '/sandbox-tmp'
home = root + '/freehand'
job = SANDBOX_TMP + '/job'
cwd = SANDBOX_TMP + '/checkout'
nested = cwd + '/nested'
target = cwd + '/linked-auth.json'
for path in (home, job, nested):
    os.makedirs(path)
with open(target, 'w') as handle:
    handle.write('{}')
os.symlink(target, home + '/auth.json')

assert credential_targets([home], []) == []
targets = credential_targets([home], [], cwd)
assert targets == [target], targets
with patch.object(shutil, 'which', return_value='/usr/bin/bwrap'):
    command = bwrap_command({}, job, cwd, [], targets, sys.executable, [])
binds = [command[i:i+3] for i in range(len(command))]
assert binds.index(['--ro-bind', cwd, cwd]) < binds.index(['--ro-bind', '/dev/null', target]), command
command = landlock_command({'landlock_script': 'pass'}, job, cwd, [], targets, sys.executable, [])
layers = json.loads(command[command.index('--') - 1])['layers']
assert layers.index([cwd, 1]) < layers.index([target, 0]), layers

os.symlink(cwd, home + '/config.json')
header = {'mode': 'readonly', 'freehand': sys.executable, 'cwd': nested, 'args': [],
          'sandbox': 'landlock', 'endpoint': {}, 'job_name': 'fixture'}
with patch.dict(globals(), read_frame=lambda: (header, b''),
                real_freehand_homes=lambda *args: [home], make_job_home=lambda name: (SANDBOX_TMP, job)):
    try:
        run()
    except Fail as error:
        assert error.args == ('the working directory lies inside a credential symlink target the sandbox must hide', 'config'), error
    else:
        raise AssertionError('cwd inside a credential target was accepted')
`);
  });

  it("clamps the supervisor refresh threshold and refuses non-finite ChatGPT expiry values", () => {
    const built = buildFreehandWslInvocation({ ...WSL_WRITE_INPUT, expectedRunSec: 2400 });
    runSupervisorCheck(String.raw`
from unittest.mock import patch

header, _ = read_frame()
assert lease_min_remaining(header['lease_min_sec']) == 2760
for value, expected in ((None, 1800), ('3000', 1800), (False, 1800), (float('nan'), 1800), (float('inf'), 1800),
                        (10, 1800), (2400.1, 2401), (2500, 2500), (4000, 3300)):
    assert lease_min_remaining(value) == expected, value

account = {'access_token': 'fixture-access', 'refresh_token': 'fixture-refresh', 'plan_usage': True, 'expires_at': 12400}
auth = {'active': 'test', 'accounts': {'test': account}}
header.update(lease_seed='fixture-seed', endpoint={'auth_mode': 'chatgpt', 'provider': 'openai-responses',
              'official': True, 'default_base': True, 'key_env': 'OPENAI_API_KEY'})
with patch.object(time, 'time', return_value=10000), patch.dict(globals(), read_auth_locked=lambda home: ('ok', auth)):
    with patch.dict(globals(), refresh_token=lambda binary, home: account.update(expires_at=14000)):
        staged, _, secrets = stage_credentials(header, '/bin/freehand', '/home/freehand')
        fields = staged['accounts']['test']
        assert fields['expires_at'] == 14000, 'the framed minimum must trigger refresh at 2400 seconds left'
        expected_sentinel = 'agrmcp-lease-' + hashlib.sha256(b'fixture-seed').hexdigest()[:32]
        assert fields['refresh_token'] == expected_sentinel and secrets == [account['access_token'], expected_sentinel]

for value in ('NaN', 'Inf', '-Inf', float('nan'), float('inf'), float('-inf')):
    assert account_remaining({'expires_at': value}) == 0.0, value
`, built.stdinPayload);
  });

  it("never consults a default provider key for a custom API base", () => {
    runSupervisorCheck(String.raw`
from unittest.mock import patch

def lookup(name):
    raise AssertionError('unexpected key lookup: ' + name)

ep = {'provider': 'openai-responses', 'auth_mode': 'auto', 'key_env': 'OPENAI_API_KEY',
      'default_base': False, 'official': False, 'api_base': 'https://gateway.example.test'}
assert select_route(ep, {}, lookup) == ('keyless', 'OPENAI_API_KEY', None)
assert select_route(dict(ep, auth_mode='api_key'), {}, lookup) == ('invalid', 'OPENAI_API_KEY', None)
anthropic = dict(ep, provider='anthropic', key_env='ANTHROPIC_API_KEY')
assert select_route(anthropic, {}, lookup) == ('invalid', 'ANTHROPIC_API_KEY', None)
auth = {'api_keys': {'OPENAI_API_KEY': 'fixture-stored-default-key'}}
with patch.dict(globals(), read_auth_locked=lambda home: ('ok', auth), login_shell_value=lookup, stored_key=lookup):
    with patch.dict(os.environ, {'OPENAI_API_KEY': 'fixture-environment-default-key', 'GATEWAY_KEY': 'fixture-explicit-key'}):
        def stage(endpoint):
            return stage_credentials({'endpoint': endpoint}, '/bin/freehand', '/home/freehand')
        auth_out, extra_env, secrets = stage(ep)
        assert auth_out == {'active': None, 'accounts': {}, 'api_keys': {}} and not extra_env and not secrets
        assert 'OPENAI_API_KEY' not in child_environment(extra_env)
        staged, _, secrets = stage(dict(ep, explicit_key_env='GATEWAY_KEY'))
        assert staged['api_keys'] == {'GATEWAY_KEY': 'fixture-explicit-key'} and secrets == ['fixture-explicit-key']
        for endpoint in (dict(ep, auth_mode='api_key'), anthropic):
            try:
                stage(endpoint)
            except Fail as error:
                assert error.args == (CUSTOM_API_KEY_ENV_REQUIRED, 'config'), error
            else:
                raise AssertionError('a missing explicit api_key_env was accepted')
`);
  });

  it("rejects writable non-local filesystems and falls back only to a local filesystem", () => {
    runSupervisorCheck(String.raw`
from unittest.mock import patch

root = sys.argv[1]
runtime = root + '/runtime'
SANDBOX_TMP = root + '/sandbox-tmp'
for path in (runtime, SANDBOX_TMP):
    os.mkdir(path)
    assert os.access(path, os.W_OK | os.X_OK), path
with patch.dict(os.environ, {'XDG_RUNTIME_DIR': runtime}):
    for kind in ('9p', 'drvfs', 'fuse.sshfs', 'nfs', 'cifs', ''):
        with patch.dict(globals(), fs_type=lambda path: kind):
            try:
                make_job_home('fixture')
            except Fail as error:
                assert 'no private directory on a local Linux filesystem' in str(error), error
            else:
                raise AssertionError('unsafe filesystem accepted: ' + kind)
        assert not os.listdir(runtime) and not os.listdir(SANDBOX_TMP), kind

    with patch.dict(globals(), fs_type=lambda path: '9p' if path == runtime else 'ext4'):
        base, job = make_job_home('fixture')
        assert base == SANDBOX_TMP and os.path.dirname(job) == SANDBOX_TMP, (base, job)
    assert not os.listdir(runtime), runtime
`);
  });

  it.runIf(process.platform === "linux")("removes a job without following or chmodding its symlinks", () => {
    runSupervisorCheck(String.raw`
root = sys.argv[1]
job = root + '/job'
target = root + '/outside'
sentinel = target + '/keep.txt'
os.mkdir(target, 0o755)
with open(sentinel, 'w') as handle:
    handle.write('untouched')
os.chmod(target, 0o755)
os.makedirs(job + '/locked')
with open(job + '/locked/remove.txt', 'w') as handle:
    handle.write('job scratch')
os.symlink(target, job + '/locked/link')
os.chmod(job + '/locked', 0o500)
os.chmod(job, 0o500)
root_link = root + '/root-link'
os.symlink(target, root_link)

def assert_target_untouched():
    assert stat.S_IMODE(os.stat(target).st_mode) == 0o755
    assert os.listdir(target) == ['keep.txt']
    with open(sentinel) as handle:
        assert handle.read() == 'untouched'

remove_tree(job)
assert not os.path.lexists(job), job
assert_target_untouched()
remove_tree(root_link)
assert_target_untouched()
`);
  });
});
