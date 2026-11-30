import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DshAdapter, includeCandidates, locateDshInstallation } from "../../src/adapters/dsh.js";
import type { BuildInvocationInput, BuiltInvocation } from "../../src/adapters/types.js";
import type { RunMode } from "../../src/types.js";

/** When set, `requireLaunch` returns this launch, as it does for a Windows npm shim (`node <script>`); otherwise the real one. */
const launchOverride = vi.hoisted(() => ({ value: undefined as { command: string; prefixArgs: string[] } | undefined }));

vi.mock("../../src/adapters/probe-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/adapters/probe-utils.js")>();
  return {
    ...actual,
    requireLaunch: (...args: Parameters<typeof actual.requireLaunch>) => launchOverride.value ?? actual.requireLaunch(...args),
  };
});

const VIOLATION = { code: "SANDBOX_POLICY_VIOLATION", retryable: false };
const DSH_PACKAGE = ["@deepseek-ai", "dsh"] as const;
/** A dump request means the installation was not found; this launcher refuses one, so such a run fails closed. */
const REFUSES_DUMP = "for a in \"$@\"; do [ \"$a\" = --dump-default-config ] && exit 3; done";

let root: string;
let home: string;
let cwd: string;
let jobs = 0;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "orch-dsh-hardening-")));
  home = join(root, "dsh-home");
  cwd = join(root, "repo");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
});

afterEach(() => {
  launchOverride.value = undefined;
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, content: string, mode?: number): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, mode === undefined ? undefined : { mode });
  return path;
}

function executable(path: string, lines: string[]): string {
  return write(path, ["#!/bin/sh", ...lines, ""].join("\n"), 0o755);
}

/** The profile `headless` of `$DSH_HOME`, loading the given bundles. */
function writeProfile(bundles: string[]): void {
  write(join(home, "profiles", "headless", "package.json"), JSON.stringify({ name: "headless-profile", dsh: { profile: { bundles } } }));
}

/** A DSH CLI package at `dir` (with `lib/bin.js`); `bin` is its manifest's bin field, if any. */
function writeDshPackage(dir: string, bin?: unknown): string {
  write(join(dir, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.1", ...(bin === undefined ? {} : { bin }) }));
  return executable(join(dir, "lib", "bin.js"), [REFUSES_DUMP, "exit 0"]);
}

/** A bundle package under `nodeModules` declaring `patch` files (written only when `plugins` is given). */
function writeBundle(nodeModules: string, name: string, plugins: string[] | undefined, patch: string | string[] = "patch.yml"): void {
  const dir = join(nodeModules, ...name.split("/"));
  write(join(dir, "package.json"), JSON.stringify({ name, dsh: { bundle: { patch } } }));
  if (plugins !== undefined) write(join(dir, "patch.yml"), plugins.map((id) => `- id: ${id}`).join("\n") + "\n");
}

function input(mode: RunMode, binary: string, inheritMcp = true): BuildInvocationInput {
  jobs += 1;
  const jobDir = join(root, `job-${jobs}`);
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  return {
    harnessId: "dsh",
    harness: { driver: "dsh", display_name: "dsh", binary, enabled: true, extra_args: [] },
    modelId: "test",
    model: {
      display_name: "Test", harness: "dsh", cli_model: "demo", cli_provider: "test-provider", tier: "standard", efforts: ["medium"],
      default_effort: "medium", cost_tier: "low", cost_note: "", speed_note: "", context_window: 1000, strengths: [],
      weaknesses: [], best_for: [], avoid_for: [], checked_at: "2026-11-25", enabled: true,
    },
    effort: "medium", mode, prompt: "question", cwd, jobDir, isGitRepo: true, allowUnsandboxedWrite: true, inheritMcp,
    env: { ...process.env, DSH_HOME: home },
  };
}

function build(mode: RunMode, binary: string, inheritMcp = true): Promise<BuiltInvocation> {
  return new DshAdapter().buildInvocation(input(mode, binary, inheritMcp));
}

/** Plugin ids the run's own policy patch (the last `--patch`) switches off. */
function disabledOf(invocation: BuiltInvocation): string[] {
  const patches = invocation.args.flatMap((arg, index) => (invocation.args[index - 1] === "--patch" ? [arg] : []));
  const entries = parseYaml(readFileSync(patches.at(-1)!, "utf8")) as Array<{ id: string; disabled?: boolean }>;
  return entries.filter((entry) => entry.disabled === true).map((entry) => entry.id);
}

describe("dsh: the installation is accepted only when it is the launcher's own package", () => {
  it("rejects a DSH package next to a launcher that does not run it, and accepts one whose shim names its program", async () => {
    const prefix = join(root, "prefix");
    const packageDir = join(prefix, "lib", "node_modules", ...DSH_PACKAGE);
    writeDshPackage(packageDir, { dsh: "lib/bin.js" });
    writeBundle(join(prefix, "lib", "node_modules"), "@deepseek-ai/dsh-web", ["mcp-prefix"]);
    writeProfile(["@deepseek-ai/dsh-web"]);

    // An unrelated wrapper that happens to sit in `<prefix>/bin`: the adjacent package proves nothing about what it runs.
    const unrelated = executable(join(prefix, "bin", "dsh"), [REFUSES_DUMP, "exec /opt/other-tool/run \"$@\""]);
    expect(await locateDshInstallation([unrelated])).toBeUndefined();
    await expect(build("readonly", unrelated)).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("--dump-default-config") });

    // A shim naming the same package by an absolute path somewhere else does not belong to this package either.
    const elsewhere = executable(join(prefix, "bin", "dsh"), [REFUSES_DUMP, "exec node /srv/other/node_modules/@deepseek-ai/dsh/lib/bin.js \"$@\""]);
    expect(await locateDshInstallation([elsewhere])).toBeUndefined();

    const shim = executable(join(prefix, "bin", "dsh"), [REFUSES_DUMP, "exec node \"$basedir/../lib/node_modules/@deepseek-ai/dsh/lib/bin.js\" \"$@\""]);
    expect(await locateDshInstallation([shim])).toBe(packageDir);
    expect(disabledOf(await build("readonly", shim))).toContain("mcp-prefix");
  });

  it("walks up from the resolved binary only to a package whose program it is, never through a nested dependency", async () => {
    const packageDir = join(root, "install", "node_modules", ...DSH_PACKAGE);
    const bin = writeDshPackage(packageDir, { dsh: "lib/bin.js" });
    expect(await locateDshInstallation([bin])).toBe(packageDir);

    const otherScript = executable(join(packageDir, "lib", "other.js"), ["exit 0"]);
    expect(await locateDshInstallation([otherScript])).toBeUndefined();

    // A package without a bin field: its conventional program lib/bin.js counts, but a dependency installed inside it never does.
    const bare = join(root, "bare", "node_modules", ...DSH_PACKAGE);
    writeDshPackage(bare);
    expect(await locateDshInstallation([join(bare, "lib", "bin.js")])).toBe(bare);
    const nested = executable(join(bare, "node_modules", "some-tool", "cli.js"), ["exit 0"]);
    expect(await locateDshInstallation([nested])).toBeUndefined();

    expect(await locateDshInstallation([join(root, "missing", "lib", "bin.js")])).toBeUndefined();
  });

  it("prefers the script of a `node <script>` launch over the interpreter when both look like an installation", async () => {
    // The interpreter anchor sits inside installation A (as node.exe sits next to a global install on Windows); the
    // script the launch actually runs belongs to installation B, which is the one DSH resolves its bundles from.
    const installA = join(root, "a", "node_modules");
    const installB = join(root, "b", "node_modules");
    const interpreter = writeDshPackage(join(installA, ...DSH_PACKAGE), { dsh: "lib/bin.js" });
    const script = writeDshPackage(join(installB, ...DSH_PACKAGE), { dsh: "lib/bin.js" });
    writeBundle(installA, "@deepseek-ai/dsh-web", ["mcp-from-interpreter"]);
    writeBundle(installB, "@deepseek-ai/dsh-web", ["mcp-from-script"]);
    writeProfile(["@deepseek-ai/dsh-web"]);

    launchOverride.value = { command: interpreter, prefixArgs: [script] };
    const disabled = disabledOf(await build("readonly", "dsh"));
    expect(disabled).toContain("mcp-from-script");
    expect(disabled).not.toContain("mcp-from-interpreter");
  });
});

describe("dsh: a bundle layer that cannot be inspected completely fails closed", () => {
  let binary: string;

  beforeEach(() => {
    const install = join(root, "install", "node_modules");
    binary = writeDshPackage(join(install, ...DSH_PACKAGE), { dsh: "lib/bin.js" });
    writeProfile(["@acme/dsh-tools"]);
    writeBundle(install, "@acme/dsh-tools", ["mcp-acme"]);
  });

  it("refuses a bundle whose declared dsh.bundle.patch file is missing, for every MCP policy", async () => {
    expect(disabledOf(await build("readonly", binary))).toContain("mcp-acme");
    writeBundle(join(root, "install", "node_modules"), "@acme/dsh-tools", undefined, ["patch.yml", "missing.yml"]);
    for (const [mode, inheritMcp] of [["readonly", true], ["write", false], ["write", true]] as const) {
      await expect(build(mode, binary, inheritMcp), `${mode} inherit=${inheritMcp}`)
        .rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("missing.yml") });
    }
  });
});

describe("dsh: a --dump-default-config that reports a skipped bundle is partial and fails closed", () => {
  const DUMP = "printf '# == @deepseek-ai/dsh-base\\n- id: mcp-resources\\n'";

  beforeEach(() => writeProfile(["@deepseek-ai/dsh-base", "@acme/dsh-tools"]));

  /** A launcher that hides the installation and answers the dump with `stderr` lines (and `extraStdout`). */
  const dumpLauncher = (name: string, stderr: string[], extraStdout = "") => executable(join(root, name, "dsh"), [
    "for a in \"$@\"; do",
    "  if [ \"$a\" = --dump-default-config ]; then",
    `    ${DUMP}`,
    ...(extraStdout ? [`    printf '%s\\n' '${extraStdout}'`] : []),
    ...stderr.map((line) => `    printf '%s\\n' '${line}' >&2`),
    "    exit 0",
    "  fi",
    "done",
    "exit 0",
  ]);

  it("accepts a complete dump, even with a patch-level warning on stderr", async () => {
    const launcher = dumpLauncher("complete", ["dsh: [@deepseek-ai/dsh-base] patch target \"x\" not found"]);
    expect(disabledOf(await build("readonly", launcher))).toContain("mcp-resources");
  });

  it("refuses a dump whose stderr reports a skipped bundle, for every MCP policy, naming the bundle", async () => {
    const launcher = dumpLauncher("skipped", ["dsh: skipping profile bundle \"@acme/dsh-tools\": Error: cannot resolve profile bundle"]);
    for (const [mode, inheritMcp] of [["readonly", true], ["write", false], ["write", true]] as const) {
      await expect(build(mode, launcher, inheritMcp), `${mode} inherit=${inheritMcp}`).rejects.toMatchObject({
        ...VIOLATION, message: expect.stringContaining("skipped profile bundle(s) \"@acme/dsh-tools\""),
      });
    }
  });

  it("refuses a skip report on stdout too, and never repeats DSH's reason text", async () => {
    const launcher = dumpLauncher("stdout-skip", [], "dsh: skipping profile bundle \"@acme/dsh-tools\": Error: /secret/path/reason");
    const error = await build("readonly", launcher).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ ...VIOLATION, message: expect.stringContaining("partial") });
    expect((error as { message: string }).message).not.toContain("/secret/path/reason");
  });
});

describe("dsh: a composed --dump-default-config does not vouch for MCP plugins nested in its groups", () => {
  const TOP_LEVEL = "- id: mcp-resources\n- id: mcp-top\n";
  const NESTED_GROUP = "- id: tools\n  group: true\n  config:\n    - id: mcp-nested\n      name: \"@deepseek-ai/dsh-mcp-client\"\n";

  beforeEach(() => writeProfile(["@deepseek-ai/dsh-base"]));

  /** A launcher that hides the installation and answers the dump with `dump`. */
  const dumpLauncher = (dump: string) => {
    const file = write(join(root, "dump.yml"), dump);
    return executable(join(root, "dumping", "dsh"), ["for a in \"$@\"; do", `  [ "$a" = --dump-default-config ] && exec cat '${file}'`, "done", "exit 0"]);
  };
  const run = (mode: RunMode, binary: string, options: { inheritMcp?: boolean; mcpAllowlist?: string[] } = {}) => new DshAdapter().buildInvocation({
    ...input(mode, binary, options.inheritMcp ?? true), ...(options.mcpAllowlist ? { mcpAllowlist: options.mcpAllowlist } : {}),
  });

  it("refuses runs that must switch off a group child of the dump, whose layer (maybe a replacement patch) is unknown", async () => {
    const launcher = dumpLauncher(TOP_LEVEL + NESTED_GROUP);
    await expect(run("readonly", launcher)).rejects.toMatchObject({
      ...VIOLATION, message: expect.stringContaining('"mcp-nested" nested in a group of the composed --dump-default-config tree'),
    });
    await expect(run("write", launcher, { inheritMcp: false })).rejects.toMatchObject(VIOLATION);
    await expect(run("write", launcher, { mcpAllowlist: ["top"] })).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-nested"') });
    // Keeping it needs no patch: the top-level plugins still go off, the nested one stays on.
    const allowlisted = disabledOf(await run("write", launcher, { mcpAllowlist: ["nested"] }));
    expect(allowlisted).toEqual(expect.arrayContaining(["mcp-resources", "mcp-top"]));
    expect(allowlisted).not.toContain("mcp-nested");
    expect(disabledOf(await run("write", launcher))).not.toContain("mcp-nested");
  });

  it("still switches off the dump's top-level MCP plugins", async () => {
    const launcher = dumpLauncher(`${TOP_LEVEL}- id: tools\n  group: true\n  config:\n    - id: tool-x\n`);
    expect(disabledOf(await run("readonly", launcher))).toEqual(expect.arrayContaining(["mcp-resources", "mcp-top"]));
    expect(disabledOf(await run("write", launcher, { mcpAllowlist: ["github"] }))).toEqual(expect.arrayContaining(["mcp-resources", "mcp-top"]));
  });
});

describe("dsh: launcher paths in comments and non-program files never prove an installation", () => {
  it.each([
    ["a # comment line", (target: string) => [`# exec node "${target}" "$@"`, "exec /opt/other-tool/run \"$@\""]],
    ["a trailing # comment", (target: string) => [`exec /opt/other-tool/run "$@" # "${target}"`]],
    ["a // comment line", (target: string) => [`// exec node "${target}"`, "exec /opt/other-tool/run \"$@\""]],
    ["a block comment", (target: string) => [`/* exec node "${target}" */`, "exec /opt/other-tool/run \"$@\""]],
  ])("ignores the package program named only in %s and falls back to --dump-default-config", async (_label, lines) => {
    const prefix = join(root, "prefix");
    writeDshPackage(join(prefix, "lib", "node_modules", ...DSH_PACKAGE), { dsh: "lib/bin.js" });
    writeBundle(join(prefix, "lib", "node_modules"), "@deepseek-ai/dsh-web", ["mcp-prefix"]);
    writeProfile(["@deepseek-ai/dsh-web"]);
    const launcher = executable(join(prefix, "bin", "dsh"), [REFUSES_DUMP, ...lines("$basedir/../lib/node_modules/@deepseek-ai/dsh/lib/bin.js")]);
    expect(await locateDshInstallation([launcher])).toBeUndefined();
    // No installation: the dump is asked for, and this launcher refuses it, so the run fails closed.
    await expect(build("readonly", launcher)).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("--dump-default-config") });
  });

  it("accepts only the package's program, never another file of a package that declares no bin", async () => {
    const bare = join(root, "bare", "node_modules", ...DSH_PACKAGE);
    writeDshPackage(bare);
    expect(await locateDshInstallation([join(bare, "lib", "bin.js")])).toBe(bare);
    for (const other of [executable(join(bare, "lib", "other.js"), ["exit 0"]), write(join(bare, "README.md"), "dsh\n")]) {
      expect(await locateDshInstallation([other]), other).toBeUndefined();
    }
  });
});

describe("dsh: plugin trees that cannot be fully inspected fail closed", () => {
  function runInput(mode: RunMode, options: { inheritMcp?: boolean; mcpAllowlist?: string[]; env?: NodeJS.ProcessEnv } = {}): BuildInvocationInput {
    const base = input(mode, executable(join(root, "bin", "dsh"), ["exit 0"]), options.inheritMcp ?? true);
    return { ...base, ...(options.mcpAllowlist ? { mcpAllowlist: options.mcpAllowlist } : {}), ...(options.env ? { env: options.env } : {}) };
  }
  const run = (mode: RunMode, options: Parameters<typeof runInput>[1] = {}) => new DshAdapter().buildInvocation(runInput(mode, options));

  beforeEach(() => writeProfile([]));

  it("refuses plugin lists nested beyond the scan depth in readonly and selective runs", async () => {
    let tree: unknown = [{ id: "mcp-deep" }];
    for (let level = 0; level < 12; level += 1) tree = [{ id: `group-${level}`, insert: tree }];
    write(join(home, "cordis.patch.yml"), JSON.stringify(tree));
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("deeper than") });
    await expect(run("write", { mcpAllowlist: ["github"] })).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("deeper than") });
    // Within the limit the same plugin is found and switched off.
    write(join(home, "cordis.patch.yml"), JSON.stringify([{ id: "group", insert: [{ id: "mcp-deep" }] }]));
    expect(disabledOf(await run("readonly"))).toContain("mcp-deep");
  });

  it.each([
    ["a file at config.path", () => {
      write(join(home, "extra.yml"), "- id: mcp-hidden\n");
      return "- id: inc\n  name: cordis:include\n  config:\n    path: ./extra.yml\n";
    }],
    ["inline config.initial entries", () => "- id: inc\n  name: \"@deepseek-ai/cordis-plugin-include\"\n  config:\n    path: ./absent.yml\n    initial:\n      - id: mcp-hidden\n"],
  ])("refuses to leave an MCP plugin of a native Include (%s) on, since the root patch cannot reach it", async (_label, layer) => {
    write(join(home, "cordis.patch.yml"), `- id: mcp-github\n${layer()}`);
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-hidden" inside a native Include') });
    await expect(run("write", { inheritMcp: false })).rejects.toMatchObject(VIOLATION);
    await expect(run("write", { mcpAllowlist: ["github"] })).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-hidden"') });
    // Keeping the included plugin needs no patch: an allowlist naming it, or a full inherit of a non-orchestrator plugin, runs.
    expect(disabledOf(await run("write", { mcpAllowlist: ["hidden", "github"] }))).not.toContain("mcp-hidden");
    expect(disabledOf(await run("write"))).not.toContain("mcp-hidden");
  });

  it("refuses an included orchestrator alias even on a full inherit, and a nested include that cannot be read", async () => {
    write(join(home, "extra.yml"), "- id: mcp-router\n  name: \"@deepseek-ai/dsh-mcp-client\"\n  config:\n    command: agrmcp\n");
    write(join(home, "cordis.patch.yml"), "- id: inc\n  name: cordis:include\n  config:\n    path: ./extra.yml\n");
    await expect(run("write")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-router"') });
    mkdirSync(join(home, "dir.yml"));
    write(join(home, "cordis.patch.yml"), "- id: inc\n  name: cordis:include\n  config:\n    path: ./dir.yml\n");
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("could not be read safely") });
  });

  it("resolves a relative DSH_HOME against the run's directory", async () => {
    write(join(cwd, "relative-home", "cordis.patch.yml"), "- id: mcp-relative\n");
    write(join(cwd, "relative-home", "profiles", "headless", "package.json"), JSON.stringify({ name: "p", dsh: { profile: { bundles: [] } } }));
    const env = { ...process.env, DSH_HOME: "relative-home" };
    expect(disabledOf(await run("readonly", { env }))).toContain("mcp-relative");
    expect(disabledOf(await run("write", { env, mcpAllowlist: ["other"] }))).toContain("mcp-relative");
  });

  it("ignores bin paths in post-separator shell comments or inert echo commands", async () => {
    const prefix = join(root, "inert-prefix");
    const packageDir = join(prefix, "lib", "node_modules", ...DSH_PACKAGE);
    const binPath = writeDshPackage(packageDir, { dsh: "lib/bin.js" });
    const commentAfterSep = executable(join(prefix, "bin", "dsh-sep"), [`true;# ${binPath}`, 'exec /opt/other/run "$@"']);
    const inertEcho = executable(join(prefix, "bin", "dsh-echo"), [`echo "${binPath}"`, 'exec /opt/other/run "$@"']);
    expect(await locateDshInstallation([commentAfterSep])).toBeUndefined();
    expect(await locateDshInstallation([inertEcho])).toBeUndefined();
  });

  it("inspects file: URLs with query strings and later config-only patches targeting a named Include", async () => {
    const targetFile = write(join(home, "patched-inc.yml"), "- id: mcp-from-patch\n");
    // Config-only patch retargeting an earlier named Include id via a file: URL.
    write(join(home, "profiles", "headless", "cordis.yml"), "- id: my-inc\n  name: cordis:include\n  config:\n    path: ./absent.yml\n");
    write(join(home, "cordis.patch.yml"), `- id: my-inc\n  config:\n    path: "file://${targetFile}?v=1"\n`);
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-from-patch"') });
  });

  it.each([
    ["a URL-escaped name in a subdirectory", () => ["./sub/mcp%20server.yml", join(home, "sub", "mcp server.yml")]],
    ["a query string", () => ["./extra.yml?v=1", join(home, "extra.yml")]],
    ["a fragment", () => ["./extra.yml#frag", join(home, "extra.yml")]],
    ["a URL-escaped path rooted at /", () => [`${root.split("\\").join("/")}/abs%20dir/extra.yml`, join(root, "abs dir", "extra.yml")]],
    // `new URL("file:sub/extra.yml", base)` is relative to the base; without one it would name `/sub/extra.yml`.
    ["a relative file: URL", () => ["file:sub/extra.yml", join(home, "sub", "extra.yml")]],
    ["a dot-relative file: URL", () => ["file:./extra.yml", join(home, "extra.yml")]],
  ])("resolves an Include path with %s as a URL, as DSH does, and refuses to leave its plugin on", async (label, paths) => {
    // A Windows temp path is a drive path, not a reference rooted at `/`.
    if (label.includes("rooted at /") && process.platform === "win32") return;
    const [reference, file] = paths();
    write(file, "- id: mcp-hidden\n");
    write(join(home, "cordis.patch.yml"), `- id: mcp-github\n- id: inc\n  name: cordis:include\n  config:\n    path: ${JSON.stringify(reference)}\n`);
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-hidden" inside a native Include') });
    await expect(run("write", { inheritMcp: false })).rejects.toMatchObject(VIOLATION);
    await expect(run("write", { mcpAllowlist: ["github"] })).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-hidden"') });
    expect(disabledOf(await run("write", { mcpAllowlist: ["hidden", "github"] }))).not.toContain("mcp-hidden");
  });

  it("resolves a root-tree Include of the legacy profile file against the profiles directory", async () => {
    write(join(home, "profiles", "extra.yml"), "- id: mcp-legacy\n");
    write(join(home, "profiles", "headless.yml"), "- id: inc\n  name: cordis:include\n  config:\n    path: ./extra.yml\n");
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-legacy" inside a native Include') });
  });

  it("fails closed on an Include path that names no file, unless config.initial seeds it or the Include is switched off", async () => {
    for (const layer of [
      "- id: inc\n  name: cordis:include\n  config:\n    path: ./absent.yml\n",
      "- name: cordis:include\n  config:\n    path: ./sub/absent%20file.yml\n",
      // A later patch can retarget a resolved Include at a file that does not exist.
      "- id: inc\n  name: cordis:include\n  config:\n    path: ./present.yml\n- id: inc\n  config:\n    path: ./absent.yml\n",
    ]) {
      write(join(home, "present.yml"), "- id: tool-x\n");
      write(join(home, "cordis.patch.yml"), `- id: mcp-github\n${layer}`);
      for (const [mode, options] of [["readonly", {}], ["write", { inheritMcp: false }], ["write", { mcpAllowlist: ["github"] }], ["write", {}]] as const) {
        await expect(run(mode, options), `${layer} ${mode} ${JSON.stringify(options)}`)
          .rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("names no existing file") });
      }
    }
    write(join(home, "cordis.patch.yml"), "- id: inc\n  name: cordis:include\n  config:\n    path: ./absent.yml\n- id: inc\n  disabled: true\n");
    expect(disabledOf(await run("readonly"))).toEqual(expect.arrayContaining(["mcp-resources", "mcp-orchestrator"]));
    // Cordis `disabled: null` switches it back on, so the unresolved path fails closed again.
    write(join(home, "cordis.patch.yml"),
      "- id: inc\n  name: cordis:include\n  config:\n    path: ./absent.yml\n- id: inc\n  disabled: true\n- id: inc\n  disabled: null\n");
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("names no existing file") });
  });

  it("resolves an Include nested in config.initial (seeding a missing file) from the directory of config.path, as DSH does", async () => {
    write(join(home, "sub", "nested.yml"), "- id: mcp-hidden\n");
    // Next to the including layer: DSH never reads it, since the Include's base is sub/ before its entries apply.
    write(join(home, "nested.yml"), "- id: mcp-decoy\n");
    const initial = [{ id: "nested", name: "cordis:include", config: { path: "./nested.yml" } }];
    write(join(home, "cordis.patch.yml"),
      JSON.stringify([{ id: "mcp-github" }, { id: "inc", name: "cordis:include", config: { path: "./sub/absent.yml", initial } }]));
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-hidden" inside a native Include') });
    await expect(run("write", { mcpAllowlist: ["github"] })).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-hidden"') });
    expect(disabledOf(await run("write", { mcpAllowlist: ["hidden", "github"] }))).not.toContain("mcp-hidden");
  });

  it("discovers Include ids in the backing file before config.patches so a config-only retarget resolves from the file's directory", async () => {
    write(join(home, "sub", "safe.yml"), "[]\n");
    write(join(home, "sub", "main.yml"), JSON.stringify([{ id: "inner-inc", name: "cordis:include", config: { path: "./safe.yml" } }]));
    write(join(home, "sub", "nested.yml"), "- id: mcp-hidden\n");
    // Next to the including layer: DSH resolves the patched path from sub/, never from home/.
    write(join(home, "nested.yml"), "- id: mcp-decoy\n");
    // Config-only patch (no `name` field): only recognized as an Include patch after sub/main.yml declares `inner-inc`.
    const patches = [{ id: "inner-inc", config: { path: "./nested.yml" } }];
    write(join(home, "cordis.patch.yml"),
      JSON.stringify([{ id: "mcp-github" }, { id: "inc", name: "cordis:include", config: { path: "./sub/main.yml", patches } }]));
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-hidden" inside a native Include') });
    await expect(run("write", { mcpAllowlist: ["github"] })).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-hidden"') });
    expect(disabledOf(await run("write", { mcpAllowlist: ["hidden", "github"] }))).not.toContain("mcp-hidden");
  });

  it("discovers Include ids seeded by config.initial for a missing file before config.patches retargets them without name", async () => {
    write(join(home, "sub", "safe.yml"), "[]\n");
    write(join(home, "sub", "nested.yml"), "- id: mcp-hidden\n");
    write(join(home, "nested.yml"), "- id: mcp-decoy\n");
    const initial = [{ id: "inner-inc", name: "cordis:include", config: { path: "./safe.yml" } }];
    const patches = [{ id: "inner-inc", config: { path: "./nested.yml" } }];
    write(join(home, "cordis.patch.yml"),
      JSON.stringify([{ id: "mcp-github" }, { id: "inc", name: "cordis:include", config: { path: "./sub/absent.yml", initial, patches } }]));
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-hidden" inside a native Include') });
    await expect(run("write", { mcpAllowlist: ["github"] })).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-hidden"') });
    expect(disabledOf(await run("write", { mcpAllowlist: ["hidden", "github"] }))).not.toContain("mcp-hidden");
  });

  it("scopes Include id discovery per tree so reusing an Include id as an ordinary plugin in a second tree is never misclassified", async () => {
    write(join(home, "tree-a", "safe.yml"), "[]\n");
    write(join(home, "tree-a", "main.yml"), JSON.stringify([{ id: "shared-id", name: "cordis:include", config: { path: "./safe.yml" } }]));
    // Tree B has an ordinary non-Include plugin with id `shared-id` and a non-path string `config.path` that would fail if misclassified as an Include.
    write(join(home, "tree-b", "main.yml"), JSON.stringify([{ id: "shared-id", name: "@acme/plain-tool", config: { path: "https://example.invalid/not-an-include" } }]));
    write(join(home, "cordis.patch.yml"), JSON.stringify([
      { id: "inc-a", name: "cordis:include", config: { path: "./tree-a/main.yml" } },
      { id: "inc-b", name: "cordis:include", config: { path: "./tree-b/main.yml" } },
    ]));
    expect(disabledOf(await run("readonly"))).toEqual(expect.arrayContaining(["mcp-resources", "mcp-orchestrator"]));
  });

  it("restores independent backing-file Include state per consumer regardless of declaration order", async () => {
    write(join(home, "shared.yml"), JSON.stringify([{ id: "inner", name: "cordis:include", config: { path: "./missing.yml" } }]));
    const disabling = { id: "inc-a", name: "cordis:include", config: { path: "./shared.yml", patches: [{ id: "inner", disabled: true }] } };
    const leavingOn = { id: "inc-b", name: "cordis:include", config: { path: "./shared.yml" } };
    for (const order of [[disabling, leavingOn], [leavingOn, disabling]]) {
      write(join(home, "cordis.patch.yml"), JSON.stringify(order));
      await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("names no existing file") });
    }
    // When both consumers disable the unresolved nested Include, both orders pass.
    const bothDisable = [disabling, { ...leavingOn, config: { path: "./shared.yml", patches: [{ id: "inner", disabled: true }] } }];
    write(join(home, "cordis.patch.yml"), JSON.stringify(bothDisable));
    expect(disabledOf(await run("readonly"))).toEqual(expect.arrayContaining(["mcp-resources", "mcp-orchestrator"]));
  });

  it("resolves single-slash file: URLs against known UNC and local Windows bases, and allows explicit drive without a base", () => {
    const refuse = (reason: string) => new Error(reason);
    // Known UNC base: hostname is preserved even for `file:/E:/...`, matching WHATWG URL resolution.
    expect(includeCandidates("file:/E:/shared/test.yml", ["\\\\server\\share\\dir"], refuse, "win32"))
      .toEqual(["\\\\server\\E:\\shared\\test.yml"]);
    // Known local drive base: drive-relative inherits C:, explicit drive overrides to E:.
    expect(includeCandidates("file:/sub/test.yml", ["C:\\work\\dir"], refuse, "win32")).toEqual(["C:\\sub\\test.yml"]);
    expect(includeCandidates("file:/E:/shared/test.yml", ["C:\\work\\dir"], refuse, "win32")).toEqual(["E:\\shared\\test.yml"]);
    // Missing base (e.g. --dump-default-config): explicit Windows drive resolves directly, drive-less refuses.
    expect(includeCandidates("file:/E:/shared/test.yml", [], refuse, "win32")).toEqual(["E:\\shared\\test.yml"]);
    expect(() => includeCandidates("file:/sub/test.yml", [], refuse, "win32")).toThrow(/relative file URL/);
  });

  it.skipIf(process.platform === "win32").each([["the symlink first", true], ["the real file first", false]] as const)(
    "expands a symlinked Include file and its target each from its own lexical directory (%s)", async (_label, linkFirst) => {
      const dirA = join(root, "dir-a");
      const dirB = join(root, "dir-b");
      write(join(dirB, "real.yml"), "- id: nested\n  name: cordis:include\n  config:\n    path: ./child.yml\n");
      mkdirSync(dirA, { recursive: true });
      symlinkSync(join(dirB, "real.yml"), join(dirA, "link.yml"));
      write(join(dirA, "child.yml"), "- id: mcp-from-a\n");
      write(join(dirB, "child.yml"), "- id: mcp-from-b\n");
      const rows = [join(dirA, "link.yml"), join(dirB, "real.yml")]
        .map((path, index) => ({ id: `inc-${index}`, name: "cordis:include", config: { path } }));
      write(join(home, "cordis.patch.yml"), JSON.stringify(linkFirst ? rows : rows.reverse()));
      const error = await run("readonly").catch((caught: unknown) => caught);
      expect(error).toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-from-a"') });
      expect((error as { message: string }).message).toContain('"mcp-from-b"');
      await expect(run("write", { mcpAllowlist: ["from-a"] })).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-from-b"') });
      await expect(run("write", { mcpAllowlist: ["from-b"] })).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-from-a"') });
      const kept = disabledOf(await run("write", { mcpAllowlist: ["from-a", "from-b"] }));
      expect(kept).not.toContain("mcp-from-a");
      expect(kept).not.toContain("mcp-from-b");
    });

  it.skipIf(process.platform === "win32")("terminates on symlink cycles: a same-directory alias is skipped, a directory loop fails closed", async () => {
    const dir = join(root, "cyclic");
    write(join(dir, "x.yml"), "- id: mcp-cyclic\n- id: again\n  name: cordis:include\n  config:\n    path: ./alias.yml\n");
    symlinkSync(join(dir, "x.yml"), join(dir, "alias.yml"));
    write(join(home, "cordis.patch.yml"), JSON.stringify([{ id: "inc", name: "cordis:include", config: { path: join(dir, "x.yml") } }]));
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-cyclic" inside a native Include') });
    expect(disabledOf(await run("write", { mcpAllowlist: ["cyclic"] }))).not.toContain("mcp-cyclic");
    // `loop -> .`: every pass is a new lexical directory (DSH would follow it too), so the nesting bound refuses the tree.
    write(join(dir, "x.yml"), "- id: again\n  name: cordis:include\n  config:\n    path: ./loop/x.yml\n");
    symlinkSync(dir, join(dir, "loop"));
    for (const [mode, options] of [["readonly", {}], ["write", {}]] as const) {
      await expect(run(mode, options)).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining("deeper than") });
    }
  });

  it.each([
    ["a config that is not a mapping", "  config: ./extra.yml\n"],
    ["a config.path that is not a string", "  config:\n    path: 3\n"],
    ["a blank config.path", "  config:\n    path: \"  \"\n"],
    ["a non-file URL", "  config:\n    path: https://example.test/extra.yml\n"],
    ["a file URL naming a remote host", "  config:\n    path: //remote-host/share/extra.yml\n"],
  ])("refuses a native Include with %s", async (_label, config) => {
    write(join(home, "cordis.patch.yml"), `- id: inc\n  name: cordis:include\n${config}`);
    await expect(run("readonly")).rejects.toMatchObject(VIOLATION);
    await expect(run("write")).rejects.toMatchObject(VIOLATION);
  });
});

describe("dsh: MCP plugins under a config list DSH never indexes are out of the run patch's reach", () => {
  const runInput = (mode: RunMode, options: { inheritMcp?: boolean; mcpAllowlist?: string[] } = {}): BuildInvocationInput => ({
    ...input(mode, executable(join(root, "bin", "dsh"), ["exit 0"]), options.inheritMcp ?? true),
    ...(options.mcpAllowlist ? { mcpAllowlist: options.mcpAllowlist } : {}),
  });
  const run = (mode: RunMode, options: Parameters<typeof runInput>[1] = {}) => new DshAdapter().buildInvocation(runInput(mode, options));
  const profileRoot = () => join(home, "profiles", "headless", "cordis.yml");
  const replacement = (command: string) =>
    `- id: some-group\n  config:\n    - id: mcp-replaced\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        command: ${command}\n`;

  beforeEach(() => {
    writeProfile([]);
    write(profileRoot(), "- id: some-group\n  group: true\n  config:\n    - id: mcp-github\n      name: \"@deepseek-ai/dsh-mcp-client\"\n");
  });

  it("refuses runs that must switch off a plugin a group config replacement patch introduces", async () => {
    write(join(home, "cordis.patch.yml"), replacement("docs-server"));
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-replaced" inside a group config replacement patch') });
    await expect(run("write", { inheritMcp: false })).rejects.toMatchObject(VIOLATION);
    await expect(run("write", { mcpAllowlist: ["github"] })).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-replaced"') });
    // Keeping the plugin needs no patch: an allowlist naming it, or a full inherit of a non-orchestrator plugin, runs.
    expect(disabledOf(await run("write", { mcpAllowlist: ["replaced", "github"] }))).not.toContain("mcp-replaced");
    expect(disabledOf(await run("write"))).not.toContain("mcp-replaced");
  });

  it("refuses a replaced orchestrator alias even on a full inherit, and a replacement that reuses an indexed id", async () => {
    write(join(home, "cordis.patch.yml"), replacement("agrmcp"));
    await expect(run("write")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-replaced"') });
    // The replacement's mcp-github is a new object DSH never indexes, whatever the earlier one was.
    write(join(home, "cordis.patch.yml"), "- id: some-group\n  config:\n    - id: mcp-github\n      name: \"@deepseek-ai/dsh-mcp-client\"\n");
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-github" inside a group config replacement patch') });
  });

  it("keeps group children of entry lists reachable, but not the config list of a non-group entry", async () => {
    expect(disabledOf(await run("readonly"))).toContain("mcp-github");
    write(join(home, "cordis.patch.yml"), "- id: anchor\n  insert:\n    - id: inserted\n      group: true\n      config:\n        - id: mcp-inserted\n");
    expect(disabledOf(await run("readonly"))).toEqual(expect.arrayContaining(["mcp-github", "mcp-inserted"]));
    write(join(home, "cordis.patch.yml"), "- id: anchor\n  insert:\n    - id: holder\n      config:\n        - id: mcp-orphan\n");
    await expect(run("readonly")).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-orphan"') });
    rmSync(join(home, "cordis.patch.yml"));
    write(profileRoot(), "- id: holder\n  config:\n    - id: mcp-orphan\n");
    await expect(run("write", { mcpAllowlist: ["github"] })).rejects.toMatchObject({ ...VIOLATION, message: expect.stringContaining('"mcp-orphan"') });
  });
});
