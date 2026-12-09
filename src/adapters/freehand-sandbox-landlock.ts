/**
 * Linux readonly sandbox for the Freehand CLI built on Landlock (ABI >= 3) plus a seccomp-bpf companion, for hosts where
 * bubblewrap cannot run (no `bwrap`, or unprivileged user namespaces blocked by AppArmor or a container runtime).
 *
 * No external dependency: Freehand's own Python interpreter runs an embedded `ctypes` launcher (`-I -S -B -c`) that, before
 * `execv` of the Freehand binary, starts a new session, arms the parent-death signal, closes every inherited descriptor
 * above stderr, builds a Landlock ruleset from a policy of filesystem paths (never a secret), restricts itself under
 * `PR_SET_NO_NEW_PRIVS`, installs a seccomp filter and checks `/proc/self/status`. The policy mirrors the `bwrap` layering
 * of {@link computeFreehandSandboxTopology}: the launcher walks from `/` toward every hidden or re-exposed path and grants
 * read access on every sibling subtree that is not on such a path (symlinks are never followed), so the same directories
 * are masked; only the job's Freehand home and `/dev/null`, `/dev/zero`, `/dev/full` are writable.
 *
 * Known differences from `bwrap` (documented, not hidden): directory names inside a masked directory stay listable (their
 * contents do not); the host `/proc` is shared (Landlock blocks ptrace-class access such as `/proc/<pid>/environ` of
 * processes outside the sandbox, but `cmdline` stays readable); there is no PID, IPC or UTS namespace, so on ABI < 6
 * signals are only partly isolated (seccomp blocks signalling the orchestrator, its process group and `-1`); and every
 * pathname or abstract Unix socket is refused by seccomp (`socket(AF_UNIX)` returns `EPERM`, `socketpair` works).
 *
 * Every launcher failure prints `agrmcp-landlock: <reason>` to stderr and exits 125. A functional self-test runs the exact
 * launcher once per interpreter, binary, kernel release and architecture (cached), and the sandbox fails closed with
 * `SANDBOX_UNAVAILABLE`: an isolation step is never dropped.
 */
import { chmodSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, release } from "node:os";
import { isAbsolute, join } from "node:path";
import { resolveShebangPython } from "./freehand-credentials.js";
import {
  JOB_HOME_DIR_NAME,
  computeFreehandSandboxTopology,
  oneLine,
  realOrResolved,
  sandboxUnavailable,
  type FreehandBwrapInput,
  type FreehandReadonlyLaunch,
  type FreehandSandboxProbeResult,
  type FreehandSandboxTopology,
} from "./freehand-sandbox.js";
import { execProbe } from "./probe-utils.js";

/** The fixed stderr prefix of every launcher failure (for the Stage 4 parser). */
export const LANDLOCK_STDERR_PREFIX = "agrmcp-landlock:";
/** The exit code of every launcher failure (for the Stage 4 parser). */
export const LANDLOCK_LAUNCHER_EXIT_CODE = 125;
/** The oldest Landlock ABI accepted: ABI 3 adds `TRUNCATE`, without which a read-only file could be truncated. */
export const LANDLOCK_MIN_ABI = 3;
/** The cap on Landlock rules; a policy that needs more aborts fail-closed. */
export const LANDLOCK_MAX_RULES = 4096;
/** The first ABI whose ruleset can scope signals and abstract Unix sockets. */
const LANDLOCK_SCOPE_ABI = 6;

const SUPPORTED_ARCHES: Readonly<Partial<Record<NodeJS.Architecture, string>>> = { x64: "x86_64", arm64: "aarch64" };
const SELF_TEST_TIMEOUT_MS = 15_000;
const SELF_TEST_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_SELF_TEST_CACHE_ENTRIES = 64;
/** Linux `MAX_ARG_STRLEN` is 128 KiB per argument; the policy argument stays far below it. */
const MAX_POLICY_BYTES = 64 * 1024;
const PRIVATE_DIR_MODE = 0o700;
const READ_ONLY_FILE_MODE = 0o400;
const PERMISSION_BITS = 0o7777;
const PROBE_FILE_CONTENT = "agrmcp landlock probe fixture\n";
const PROBE_FILE_MODE = 0o644;
/** Job-home files the worker must not rewrite: seccomp blocks chmod, so a 0400 mode cannot be lifted from inside. */
const READ_ONLY_JOB_FILES = ["config.json", "auth.json"] as const;
const REQUIRED_JOB_FILES: ReadonlySet<string> = new Set(["config.json"]);
const DEV_READABLE = ["/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom"] as const;
const DEV_WRITABLE = ["/dev/null", "/dev/zero", "/dev/full"] as const;
const JOB_TMP_DIR_NAME = "tmp";

/** Every verdict the launcher self-test must print, each with `ok: true`; a missing one fails the probe. */
const SELF_TEST_CHECKS = [
  "read_ro", "open_wronly", "open_trunc", "truncate", "creat_ro", "mkdir_ro", "unlink_ro", "symlink_ro", "rename_out_ro",
  "link_out_ro", "read_masked", "chmod", "utimensat", "setxattr", "socket_unix", "io_uring_setup", "shmget",
  "kill_orchestrator", "pidfd_orchestrator", "fh_home_rw", "fh_tmp_rw", "dev_null_write", "socketpair", "getaddrinfo",
] as const;

/**
 * The embedded launcher. Policy JSON in argv[1], then `--` and the command (run mode). Only the Python standard library
 * is used, and only paths, inode identities, process ids and mode flags ever reach it.
 */
const LAUNCHER_SCRIPT = String.raw`
import ctypes, json, os, signal, stat, struct, sys

PREFIX = b"agrmcp-landlock: "
EXIT_CODE = 125

def die(reason):
    try:
        os.write(2, PREFIX + str(reason).encode("utf-8", "replace") + b"\n")
    finally:
        os._exit(EXIT_CODE)

ERRNO_NAMES = {1: "EPERM", 2: "ENOENT", 9: "EBADF", 13: "EACCES", 14: "EFAULT", 17: "EEXIST", 18: "EXDEV", 20: "ENOTDIR",
               21: "EISDIR", 22: "EINVAL", 30: "EROFS", 38: "ENOSYS", 61: "ENODATA", 95: "EOPNOTSUPP"}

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
          "pidfd_open": 434, "pidfd_send_signal": 424, "close_range": 436, "shmget": 29, "io_uring_setup": 425}
    METADATA = [90, 91, 92, 93, 94, 132, 235, 261, 280, 260, 268, 452, 188, 189, 190, 197, 198, 199, 463, 466]
    BYPASS = [425, 426, 427, 29, 30, 31, 68, 69, 70, 71, 64, 65, 66, 220, 240, 241, 242, 243, 244, 245, 248, 249, 250]
elif MACHINE == "aarch64":
    AUDIT_ARCH = 0xC00000B7
    NR = {"ioctl": 29, "socket": 198, "kill": 129, "tkill": 130, "tgkill": 131, "rt_sigqueueinfo": 138, "rt_tgsigqueueinfo": 240,
          "pidfd_open": 434, "pidfd_send_signal": 424, "close_range": 436, "shmget": 194, "io_uring_setup": 425}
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
        die("the orchestrator exited before the sandbox started")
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

def emit(record):
    sys.stdout.write(json.dumps(record) + "\n")
    sys.stdout.flush()

def check(name, expected, action):
    try:
        action()
        got = "ok"
    except OSError as error:
        got = errname(error.errno)
    except Exception as error:
        got = type(error).__name__
    emit({"check": name, "expected": expected, "got": got, "ok": got in expected.split("|")})

def self_test(policy, abi, rules):
    import socket
    paths = policy["selftest"]
    ro, existing, masked, fh_home, fh_tmp = paths["ro"], paths["existing"], paths["masked"], paths["fh_home"], paths["fh_tmp"]
    emit({"abi": abi, "rules": rules})

    def read(path):
        with open(path, "rb") as handle:
            handle.read()

    def scratch_cycle(base):
        first, second, directory = base + "/agrmcp-a", base + "/agrmcp-b", base + "/agrmcp-d"
        with open(first, "wb") as handle:
            handle.write(b"probe")
        os.truncate(first, 1)
        with open(first, "r+b") as handle:
            handle.truncate(0)
        os.rename(first, second)
        os.unlink(second)
        os.mkdir(directory)
        os.rmdir(directory)

    def write_dev_null():
        with open("/dev/null", "wb") as handle:
            handle.write(b"probe")

    def syscall_check(name, *args):
        def action():
            result = syscall(NR[name], *args)
            if result < 0:
                raise OSError(-result, name)
            if name == "io_uring_setup":
                os.close(result)
        return action

    def pidfd_orchestrator():
        fd = os.open("/proc/%d" % policy["orch_pid"], os.O_RDONLY | os.O_DIRECTORY)
        try:
            syscall_check("pidfd_send_signal", ctypes.c_int(fd), ctypes.c_int(0), ctypes.c_void_p(None), ctypes.c_uint(0))()
        finally:
            os.close(fd)

    def socketpair():
        left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        left.close()
        right.close()

    def unix_socket():
        socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).close()

    check("read_ro", "ok", lambda: read(existing))
    check("open_wronly", "EACCES", lambda: os.close(os.open(existing, os.O_WRONLY)))
    check("open_trunc", "EACCES", lambda: os.close(os.open(existing, os.O_RDONLY | os.O_TRUNC)))
    check("truncate", "EACCES", lambda: os.truncate(existing, 0))
    check("creat_ro", "EACCES", lambda: os.close(os.open(ro + "/created", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)))
    check("mkdir_ro", "EACCES", lambda: os.mkdir(ro + "/made"))
    check("unlink_ro", "EACCES", lambda: os.unlink(existing))
    check("symlink_ro", "EACCES", lambda: os.symlink("existing.txt", ro + "/linked"))
    check("rename_out_ro", "EACCES|EXDEV", lambda: os.rename(existing, fh_home + "/stolen"))
    check("link_out_ro", "EACCES|EXDEV", lambda: os.link(existing, fh_home + "/hardlinked"))
    check("read_masked", "EACCES", lambda: read(masked))
    check("chmod", "EPERM", lambda: os.chmod(existing, 0o600))
    check("utimensat", "EPERM", lambda: os.utime(existing))
    check("setxattr", "EPERM", lambda: os.setxattr(existing, "user.agrmcp", b"1"))
    check("socket_unix", "EPERM", unix_socket)
    check("io_uring_setup", "EPERM", syscall_check("io_uring_setup", ctypes.c_uint(1), ctypes.create_string_buffer(120)))
    check("shmget", "EPERM", syscall_check("shmget", ctypes.c_long(0), ctypes.c_size_t(4096), ctypes.c_int(0o1600)))
    check("kill_orchestrator", "EPERM", lambda: os.kill(policy["orch_pid"], 0))
    check("pidfd_orchestrator", "EPERM|EACCES", pidfd_orchestrator)
    check("fh_home_rw", "ok", lambda: scratch_cycle(fh_home))
    check("fh_tmp_rw", "ok", lambda: scratch_cycle(fh_tmp))
    check("dev_null_write", "ok", write_dev_null)
    check("socketpair", "ok", socketpair)
    check("getaddrinfo", "ok", lambda: socket.getaddrinfo("localhost", 443))

def main():
    if len(sys.argv) < 3 or sys.argv[2] != "--":
        die("usage: <policy-json> -- <command> [args...]")
    try:
        policy = json.loads(sys.argv[1])
    except ValueError:
        die("the policy is not valid JSON")
    command = sys.argv[3:]
    mode = policy.get("mode")
    if mode not in ("run", "selftest") or (mode == "run" and not command):
        die("invalid launcher mode or missing command")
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
    if mode == "selftest":
        self_test(policy, abi, ruleset.count)
        os._exit(0)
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
// Policy
// ---------------------------------------------------------------------------

/** One hide/expose layer; later layers win for every path they contain. */
export interface LandlockLayer {
  path: string;
  visible: boolean;
}

interface LandlockSelfTestPaths {
  ro: string;
  existing: string;
  masked: string;
  fh_home: string;
  fh_tmp: string;
}

interface LandlockPolicy {
  mode: "run" | "selftest";
  arch: string;
  min_abi: number;
  max_rules: number;
  cwd: string;
  layers: Array<[string, 0 | 1]>;
  hidden_ids: Array<[string, string]>;
  rw: string[];
  dev_read: string[];
  dev_write: string[];
  orch_pid: number;
  orch_pgid: number;
  selftest?: LandlockSelfTestPaths;
}

/**
 * The topology's layers in `bwrap` mount order, for the launcher's complement walk: the readable root, the hidden host
 * `/tmp` (the job's own temporary directory lives in its Freehand home) and `/dev` (only listed devices are granted), the
 * masks, the rebinds, the remasks, the escaped credential targets, the validated skills directory and finally every
 * credential symlink target.
 */
export function freehandLandlockLayers(topology: FreehandSandboxTopology): LandlockLayer[] {
  const hidden = (path: string): LandlockLayer => ({ path, visible: false });
  const visible = (path: string): LandlockLayer => ({ path, visible: true });
  return [
    visible("/"),
    hidden("/tmp"),
    hidden("/dev"),
    ...topology.masks.map(hidden),
    ...topology.rebinds.map(visible),
    ...topology.fileRebinds.map(visible),
    ...topology.remasks.map(hidden),
    ...topology.escapedTargets.map(({ path }) => hidden(path)),
    ...(topology.skillsDir !== undefined ? [visible(topology.skillsDir)] : []),
    ...topology.credentialTargets.map(hidden),
  ];
}

/** Device and inode of every existing hidden layer, so the walk also hides another spelling (bind mount) of one. */
function hiddenIdentities(layers: readonly LandlockLayer[]): Array<[string, string]> {
  const identities = new Map<string, [string, string]>();
  for (const layer of layers) {
    if (layer.visible) continue;
    try {
      const info = statSync(layer.path, { bigint: true });
      const identity: [string, string] = [info.dev.toString(), info.ino.toString()];
      identities.set(identity.join(":"), identity);
    } catch {
      // A missing hidden path has nothing to alias.
    }
  }
  return [...identities.values()];
}

/** The process group of this process (Node has no `getpgid`), read from `/proc/self/stat`. */
function currentProcessGroup(): number {
  const text = readFileSync("/proc/self/stat", "utf8");
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const pgid = Number(fields[2]);
  if (!Number.isInteger(pgid) || pgid <= 0) throw sandboxUnavailable("The orchestrator's process group could not be read, so the Landlock sandbox cannot start.");
  return pgid;
}

function buildPolicy(
  topology: FreehandSandboxTopology, machine: string, mode: LandlockPolicy["mode"], orchestratorPid: number, selftest?: LandlockSelfTestPaths,
): LandlockPolicy {
  const layers = freehandLandlockLayers(topology);
  return {
    mode,
    arch: machine,
    min_abi: LANDLOCK_MIN_ABI,
    max_rules: LANDLOCK_MAX_RULES,
    cwd: topology.realCwd,
    layers: layers.map(({ path, visible }) => [path, visible ? 1 : 0]),
    hidden_ids: hiddenIdentities(layers),
    rw: [topology.jobHome],
    dev_read: [...DEV_READABLE],
    dev_write: [...DEV_WRITABLE],
    orch_pid: orchestratorPid,
    orch_pgid: currentProcessGroup(),
    ...(selftest !== undefined ? { selftest } : {}),
  };
}

/** The interpreter arguments that run the launcher with a policy (and, in run mode, the command after `--`). */
function launcherArgs(policy: LandlockPolicy, command: readonly string[]): string[] {
  const encoded = JSON.stringify(policy);
  if (Buffer.byteLength(encoded) > MAX_POLICY_BYTES) {
    throw sandboxUnavailable("The Landlock sandbox policy is too large to pass to the launcher.");
  }
  return ["-I", "-S", "-B", "-c", LAUNCHER_SCRIPT, encoded, "--", ...command];
}

function platformProblem(platform: NodeJS.Platform, arch: NodeJS.Architecture): string | undefined {
  if (platform !== "linux") return "The Landlock readonly sandbox is only available on Linux.";
  if (SUPPORTED_ARCHES[arch] === undefined) return `The Landlock readonly sandbox supports only x64 and arm64 (this host is ${arch}).`;
  return undefined;
}

function landlockDetail(abi: number): string {
  return `Linux Landlock ABI v${abi} + seccomp${abi < LANDLOCK_SCOPE_ABI ? " (partial signal isolation on ABI < 6)" : ""}`;
}

// ---------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------

interface CachedProbe {
  at: number;
  result: FreehandSandboxProbeResult;
}

const probeCache = new Map<string, CachedProbe>();

export function clearLandlockProbeCache(): void {
  probeCache.clear();
}

function cachedProbe(key: string, now: number): FreehandSandboxProbeResult | undefined {
  const entry = probeCache.get(key);
  if (entry === undefined) return undefined;
  if (now - entry.at > SELF_TEST_CACHE_TTL_MS) {
    probeCache.delete(key);
    return undefined;
  }
  return entry.result;
}

function rememberProbe(key: string, result: FreehandSandboxProbeResult, now: number): void {
  probeCache.delete(key);
  probeCache.set(key, { at: now, result });
  while (probeCache.size > MAX_SELF_TEST_CACHE_ENTRIES) probeCache.delete(probeCache.keys().next().value!);
}

/** The probe's scratch parent: the user cache directory, because the host `/tmp` and `TMPDIR` are hidden by the sandbox. */
function scratchParent(env: NodeJS.ProcessEnv, home: string): string {
  const cacheHome = env.XDG_CACHE_HOME?.trim();
  return join(cacheHome && isAbsolute(cacheHome) ? cacheHome : join(home, ".cache"), "agrmcp");
}

interface SelfTestVerdict {
  abi?: number;
  problem?: string;
}

/** Reads the launcher's JSON verdict lines: every expected check must be present and pass. */
function readSelfTestVerdict(stdout: string): SelfTestVerdict {
  let abi: number | undefined;
  const seen = new Map<string, { ok: boolean; got: string; expected: string }>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return { problem: "the self-test printed an unparsable line" };
    }
    if (typeof record.abi === "number") abi = record.abi;
    if (typeof record.check === "string") {
      seen.set(record.check, { ok: record.ok === true, got: String(record.got), expected: String(record.expected) });
    }
  }
  if (abi === undefined) return { problem: "the self-test did not report the Landlock ABI" };
  for (const name of SELF_TEST_CHECKS) {
    const verdict = seen.get(name);
    if (verdict === undefined) return { abi, problem: `check ${name} did not run` };
    if (!verdict.ok) return { abi, problem: `check ${name} expected ${verdict.expected} but got ${verdict.got}` };
  }
  return { abi };
}

interface FixtureSnapshot {
  content: string;
  mode: number;
  size: number;
  listing: string[];
}

async function snapshotFixture(roDir: string, existing: string): Promise<FixtureSnapshot> {
  const info = await stat(existing);
  return {
    content: await readFile(existing, "utf8"),
    mode: info.mode & PERMISSION_BITS,
    size: info.size,
    listing: (await readdir(roDir)).sort(),
  };
}

function sameSnapshot(left: FixtureSnapshot, right: FixtureSnapshot): boolean {
  return left.content === right.content && left.mode === right.mode && left.size === right.size &&
    JSON.stringify(left.listing) === JSON.stringify(right.listing);
}

/**
 * Proves the Landlock backend on this host: Phase A runs the exact launcher policy in self-test mode against a scratch
 * topology (read-only and masked fixtures, a writable job home) and executes real syscalls that must fail (`EACCES` from
 * Landlock, `EPERM` from seccomp) or succeed; Phase B starts `<binary> --version` through the launcher in run mode; then
 * the read-only fixture is checked unchanged. Any deviation reports the backend unavailable; nothing is weakened and
 * retried. Definite verdicts are cached for five minutes per interpreter, binary, kernel release and architecture.
 */
export async function probeFreehandLandlock(opts: {
  binaryPath: string;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  timeoutMs?: number;
  /** Freehand's Python interpreter; read from the binary's shebang when omitted. */
  pythonPath?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  execFn?: typeof execProbe;
}): Promise<FreehandSandboxProbeResult> {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const problem = platformProblem(platform, arch);
  if (problem !== undefined) return { available: false, backend: "landlock", reason: problem };
  const machine = SUPPORTED_ARCHES[arch]!;
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? homedir();
  const binary = realOrResolved(opts.binaryPath);
  const python = opts.pythonPath ?? await resolveShebangPython(binary, env);
  if (python === undefined) {
    return { available: false, backend: "landlock", reason: "The Landlock sandbox needs Freehand's Python interpreter, but the binary is not a Python launcher script." };
  }
  const key = `${realOrResolved(python)}\0${binary}\0${release()}\0${arch}`;
  const now = Date.now();
  const cached = cachedProbe(key, now);
  if (cached !== undefined) return cached;
  const run = opts.execFn ?? execProbe;
  const timeoutMs = opts.timeoutMs ?? SELF_TEST_TIMEOUT_MS;
  const unavailable = (reason: string): FreehandSandboxProbeResult => ({ available: false, backend: "landlock", binaryPath: python, reason });
  let scratch: string | undefined;
  try {
    try {
      const parent = scratchParent(env, home);
      await mkdir(parent, { recursive: true, mode: PRIVATE_DIR_MODE });
      scratch = await realpath(await mkdtemp(join(parent, "landlock-probe-")));
    } catch (error) {
      // A scratch directory that cannot be made says nothing lasting about Landlock: not cached.
      return unavailable(`The Landlock self-test could not prepare its scratch directory (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
    }
    const roDir = join(scratch, "ro");
    const existing = join(roDir, "existing.txt");
    const masked = join(scratch, "masked");
    const fhHome = join(scratch, "fh-home");
    const fhTmp = join(fhHome, JOB_TMP_DIR_NAME);
    const cwd = join(scratch, "cwd");
    for (const dir of [roDir, masked, join(fhHome, JOB_HOME_DIR_NAME), fhTmp, cwd]) {
      await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    }
    await writeFile(existing, PROBE_FILE_CONTENT, { mode: PROBE_FILE_MODE });
    await writeFile(join(masked, "secret.txt"), "masked probe fixture\n", { mode: 0o600 });
    await writeFile(join(fhHome, "config.json"), "{}\n", { mode: READ_ONLY_FILE_MODE });
    const before = await snapshotFixture(roDir, existing);

    let topology: FreehandSandboxTopology;
    try {
      // The masked fixture stands in for the real Freehand home; the host's own masks (config, state, temp) apply too.
      topology = computeFreehandSandboxTopology({
        binaryPath: binary, freehandArgs: [], cwd, jobFreehandHome: fhHome, realFreehandHome: masked, homeDir: home, env,
      });
    } catch (error) {
      return unavailable(`The Landlock self-test topology was refused: ${(error as { message?: string }).message ?? "error"}`);
    }
    const selftest = { ro: roDir, existing, masked: join(masked, "secret.txt"), fh_home: fhHome, fh_tmp: fhTmp };
    const childEnv = { PATH: env.PATH ?? "", HOME: join(fhHome, JOB_HOME_DIR_NAME), FREEHAND_HOME: fhHome, TMPDIR: fhTmp, PYTHONDONTWRITEBYTECODE: "1" };

    const phaseA = await run(python, launcherArgs(buildPolicy(topology, machine, "selftest", process.pid, selftest), []), timeoutMs, { env: childEnv, raw: true });
    if (phaseA.timedOut) return unavailable("The Landlock self-test timed out.");
    let result: FreehandSandboxProbeResult;
    const verdict = phaseA.ok ? readSelfTestVerdict(phaseA.stdout) : undefined;
    if (!phaseA.ok || verdict?.problem !== undefined) {
      const detail = oneLine(phaseA.ok ? verdict!.problem! : (phaseA.stderr || phaseA.stdout));
      result = unavailable(`The Landlock self-test failed (exit ${phaseA.exitCode ?? "n/a"})${detail ? `: ${detail}` : ""}.`);
    } else {
      const phaseB = await run(python, launcherArgs(buildPolicy(topology, machine, "run", process.pid), [binary, "--version"]), timeoutMs, { env: childEnv });
      if (phaseB.timedOut) return unavailable("The Landlock self-test of the Freehand binary timed out.");
      const after = await snapshotFixture(roDir, existing);
      if (!phaseB.ok) {
        const detail = oneLine(phaseB.stderr || phaseB.stdout);
        result = unavailable(`The Freehand binary did not start inside the Landlock sandbox (exit ${phaseB.exitCode ?? "n/a"})${detail ? `: ${detail}` : ""}.`);
      } else if (!sameSnapshot(before, after)) {
        result = unavailable("The Landlock self-test changed its read-only fixture, so the sandbox does not hold.");
      } else {
        result = { available: true, backend: "landlock", binaryPath: python, abi: verdict!.abi!, detail: landlockDetail(verdict!.abi!) };
      }
    }
    rememberProbe(key, result, now);
    return result;
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Run invocation
// ---------------------------------------------------------------------------

/**
 * Makes the job's credential files read-only (0400) and checks them: seccomp blocks `chmod`, so the worker cannot make
 * them writable again. A symlink or non-regular file in their place is refused; `config.json` must exist.
 */
function lockJobCredentialFiles(jobHome: string): void {
  for (const name of READ_ONLY_JOB_FILES) {
    const path = join(jobHome, name);
    let info;
    try {
      info = lstatSync(path);
    } catch {
      if (REQUIRED_JOB_FILES.has(name)) throw sandboxUnavailable(`The job's ${name} is missing, so the Landlock sandbox cannot start.`);
      continue;
    }
    if (!info.isFile()) throw sandboxUnavailable(`The job's ${name} is not a regular file, so the Landlock sandbox cannot start.`);
    try {
      if ((info.mode & PERMISSION_BITS) !== READ_ONLY_FILE_MODE) chmodSync(path, READ_ONLY_FILE_MODE);
    } catch {
      // Reported below as not read-only.
    }
    if ((lstatSync(path).mode & PERMISSION_BITS) !== READ_ONLY_FILE_MODE) {
      throw sandboxUnavailable(`The job's ${name} could not be made read-only (0400), so the Landlock sandbox cannot start.`);
    }
  }
}

/** The job's private temporary directory (created when missing); a symlink or file in its place is refused. */
function ensureJobTmpDir(jobHome: string): string {
  const path = join(jobHome, JOB_TMP_DIR_NAME);
  try {
    mkdirSync(path, { mode: PRIVATE_DIR_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw sandboxUnavailable("The job's temporary directory could not be created, so the Landlock sandbox cannot start.");
  }
  if (!lstatSync(path).isDirectory()) throw sandboxUnavailable("The job's temporary directory is not a directory, so the Landlock sandbox cannot start.");
  return path;
}

/** Points `<job home>/skills` at the validated skills directory (Landlock exposes it in place, `bwrap` mounts it). */
function linkSkills(jobHome: string, skillsDir: string | undefined): void {
  if (skillsDir === undefined) return;
  try {
    symlinkSync(skillsDir, join(jobHome, "skills"), "dir");
  } catch (error) {
    // An existing entry is left as it is: the sandbox decides what it can read, not the link.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw sandboxUnavailable("The skills link could not be created, so the Landlock sandbox cannot start.");
  }
}

/**
 * The Landlock launch of a readonly Freehand run: the same refusals and masks as `bwrap` (one shared topology), the job's
 * Freehand home used in place (`HOME` = `<job home>/home`, temporary files in `<job home>/tmp`), its credential files
 * made read-only, and Freehand's Python interpreter running the embedded launcher with the run policy.
 */
export async function buildFreehandLandlockInvocation(input: FreehandBwrapInput & {
  /** Freehand's Python interpreter; read from the binary's shebang when omitted (normally the probe's `binaryPath`). */
  pythonPath?: string;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
}): Promise<FreehandReadonlyLaunch> {
  const arch = input.arch ?? process.arch;
  const problem = platformProblem(input.platform ?? process.platform, arch);
  if (problem !== undefined) throw sandboxUnavailable(problem);
  const topology = computeFreehandSandboxTopology(input);
  const python = input.pythonPath ?? await resolveShebangPython(topology.realBinary, input.env);
  if (python === undefined) {
    throw sandboxUnavailable("The Landlock sandbox needs Freehand's Python interpreter, but the binary is not a Python launcher script.");
  }
  lockJobCredentialFiles(topology.jobHome);
  const sandboxTmpDir = ensureJobTmpDir(topology.jobHome);
  linkSkills(topology.jobHome, topology.skillsDir);
  const policy = buildPolicy(topology, SUPPORTED_ARCHES[arch]!, "run", process.pid);
  return {
    backend: "landlock",
    command: python,
    args: launcherArgs(policy, [topology.realBinary, ...input.freehandArgs]),
    sandboxFreehandHome: topology.jobHome,
    sandboxHome: join(topology.jobHome, JOB_HOME_DIR_NAME),
    sandboxTmpDir,
    extraEnv: { TMPDIR: sandboxTmpDir, TEMP: sandboxTmpDir, TMP: sandboxTmpDir },
  };
}
