import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderCodexConfig } from "../src/codex/home.ts";

const mainPath = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const codexMcpPath = fileURLToPath(new URL("../src/codex/mcp-config.ts", import.meta.url));

// `mcp install` through the real CLI, as a subprocess: the argv handed to
// `claude mcp add` is this command's entire product, and nothing below the
// process boundary can see it. Two things it has to get right. It must name
// PATH's bun — a realpath'd Homebrew keg stops existing at the next `brew
// upgrade bun`, and no later run rewrites ~/.claude.json on its own. And it must
// stay repeatable, because the machines needing a repoint are the registered
// ones. The claude stub refuses a duplicate `add` the way the real CLI was
// observed to ("MCP server seance already exists in user config", exit 1); that
// refusal is the whole reason install clears the name first.
describe("seance mcp install/uninstall through the CLI", () => {
  let root: string;
  let bin: string;
  let recorded: string;
  let env: Record<string, string | undefined>;

  const removeArgv = ["mcp", "remove", "--scope", "user", "seance"];
  const addArgv = async (): Promise<readonly string[]> => [
    "mcp",
    "add",
    "--scope",
    "user",
    "seance",
    "--",
    join(bin, "bun"),
    await realpath(mainPath),
    "mcp",
  ];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "seance-mcp-cli-"));
    bin = join(root, "bin");
    await mkdir(bin);
    recorded = join(root, "argv");
    const marker = join(root, "registered");
    // The bun stub is never executed — the child is spawned through
    // process.execPath. It only has to be what the child's `Bun.which("bun")`
    // finds, which is exactly what's under test.
    await Bun.write(join(bin, "bun"), "#!/bin/sh\nexit 0\n");
    await Bun.write(
      join(bin, "claude"),
      // Builtins only — PATH here is deliberately just the stub dir plus bun's,
      // so anything external (`rm`) would silently not run. Non-empty marker
      // means registered; `remove` truncates rather than deletes for the same
      // reason.
      `#!/bin/sh
printf '%s\\n' "$@" >> "${recorded}"
if [ "$1 $2" = "mcp add" ]; then
  if [ -s "${marker}" ]; then
    echo "MCP server seance already exists in user config" >&2
    exit 1
  fi
  echo registered > "${marker}"
elif [ "$1 $2" = "mcp remove" ]; then
  : > "${marker}"
fi
exit 0
`,
    );
    await chmod(join(bin, "bun"), 0o755);
    await chmod(join(bin, "claude"), 0o755);
    // The default exclave's config dir: install skips one that doesn't exist yet.
    await mkdir(join(root, ".claude"));
    env = { ...process.env, HOME: root, PATH: `${bin}${delimiter}${dirname(process.execPath)}` };
    // An inherited one is an extra, ambient target — a developer's shell would
    // register into it where CI wouldn't.
    delete env["CLAUDE_CONFIG_DIR"];
    delete env["CODEX_HOME"];
    for (const key of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "SEANCE_CONFIG_DIR", "SEANCE_STATE_DIR"]) delete env[key];
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  interface Run {
    readonly out: string;
    readonly err: string;
    readonly code: number | null;
    readonly argv: readonly string[];
  }

  const run = async (...args: string[]): Promise<Run> => {
    const proc = Bun.spawn([process.execPath, mainPath, "mcp", ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const argv = await readFile(recorded, "utf8").catch(() => "");
    return { out, err, code, argv: argv.split("\n").filter((line) => line !== "") };
  };

  test("install registers PATH's bun, never the running binary", async () => {
    const { out, code, argv } = await run("install");
    expect(code).toBe(0);
    expect(argv).toEqual([...removeArgv, ...(await addArgv())]);
    expect(argv).not.toContain(process.execPath);
    expect(out).toContain("registered");
  });

  test("install repeats cleanly over an existing entry", async () => {
    await run("install");
    const { out, code, argv } = await run("install");
    expect(code).toBe(0);
    expect(out).toContain("registered");
    const once = [...removeArgv, ...(await addArgv())];
    expect(argv).toEqual([...once, ...once]);
  });

  test("uninstall removes the entry by name, without an add", async () => {
    const { code, argv } = await run("uninstall");
    expect(code).toBe(0);
    expect(argv).toEqual(removeArgv);
  });

  test("install skips an exclave never set up, rather than creating its dir", async () => {
    await rm(join(root, ".claude"), { recursive: true });
    const { out, code, argv } = await run("install");
    expect(code).toBe(0);
    expect(argv).toEqual([]);
    expect(out).toContain(`skipped default — ${join(root, ".claude")} does not exist yet`);
  });

  async function codexStub(body: string): Promise<void> {
    const codex = join(bin, "codex");
    env["SEANCE_CODEX_BIN"] = codex;
    await Bun.write(codex, `#!/bin/sh\nprintf '%s\\n' "$@" >> "${recorded}"\n${body}\n`);
    await chmod(codex, 0o755);
  }

  async function doctorCodex(): Promise<{ readonly level: string; readonly message: string }> {
    const probe = `import { codexMcpCheck } from ${JSON.stringify(codexMcpPath)}; console.log(JSON.stringify(await codexMcpCheck()));`;
    const proc = Bun.spawn([process.execPath, "-e", probe], { env, stdout: "pipe", stderr: "inherit" });
    const [output, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    return JSON.parse(output);
  }

  test("Codex install adds an absent entry, forwarding only directory overrides", async () => {
    const codexHome = join(root, "custom Codex home");
    env["CODEX_HOME"] = codexHome;
    env["SEANCE_CONFIG_DIR"] = join(root, "relocated config");
    env["XDG_STATE_HOME"] = join(root, "relocated state");
    env["OPENAI_API_KEY"] = "fixture-secret";
    await codexStub(`
if [ "$2" = get ]; then
  echo "Error: No MCP server named 'seance' found." >&2
  exit 1
fi
printf '%s\\n' "$CODEX_HOME" >> "${recorded}"`);

    const { code, argv } = await run("install", "--codex");
    expect(code).toBe(0);
    expect(argv).toEqual([
      "mcp",
      "get",
      "seance",
      "--json",
      "mcp",
      "add",
      "seance",
      "--env",
      `XDG_STATE_HOME=${env["XDG_STATE_HOME"]}`,
      "--env",
      `SEANCE_CONFIG_DIR=${env["SEANCE_CONFIG_DIR"]}`,
      "--",
      join(bin, "bun"),
      await realpath(mainPath),
      "mcp",
      codexHome,
    ]);
  });

  test("an existing Codex entry keeps its approvals and timeouts on install", async () => {
    await codexStub(`echo "$FIXTURE_MCP_ENTRY"`);
    env["FIXTURE_MCP_ENTRY"] = JSON.stringify({
      enabled: true,
      transport: { type: "stdio", command: join(bin, "bun"), args: [await realpath(mainPath), "mcp"], env: null },
      tools: { spawn_session: { approval_mode: "prompt" } },
      startup_timeout_sec: 14,
    });
    const current = await run("install", "--codex");
    expect(current.code).toBe(0);
    expect(current.out).toContain("already registered");
    expect(current.argv).toEqual(["mcp", "get", "seance", "--json"]);

    env["SEANCE_CONFIG_DIR"] = join(root, "new config");
    const stale = await run("install", "--codex");
    expect(stale.code).not.toBe(0);
    expect(stale.err).toContain("discard any custom approvals");
    expect(stale.argv).not.toContain("add");
    expect(await doctorCodex()).toMatchObject({ level: "warn", message: expect.stringContaining("SEANCE_CONFIG_DIR") });
  });

  test("install, uninstall and doctor recognize a symlink to the generated Codex home", async () => {
    const state = join(root, "state");
    const managed = join(state, "codex", "home");
    const alias = join(root, "linked Codex home");
    await mkdir(managed, { recursive: true });
    await symlink(managed, alias);
    env["SEANCE_STATE_DIR"] = state;
    env["CODEX_HOME"] = alias;
    await codexStub("exit 0");

    for (const command of ["install", "uninstall"]) {
      // oxlint-disable-next-line no-await-in-loop -- each invocation is checked before the next
      const result = await run(command, "--codex");
      expect(result.code).not.toBe(0);
      expect(result.err).toContain("generated by Séance");
      expect(result.argv).toEqual([]);
    }
    expect(await doctorCodex()).toMatchObject({ level: "warn", message: expect.stringContaining("standalone Codex") });
    await Bun.write(join(managed, "config.toml"), renderCodexConfig(null));
    delete env["SEANCE_STATE_DIR"];
    const relocated = await run("uninstall", "--codex");
    expect(relocated.err).toContain("generated by Séance");
    expect(await readFile(join(managed, "config.toml"), "utf8")).toBe(renderCodexConfig(null));
    expect(await readFile(recorded, "utf8").catch(() => "")).toBe("");
  });

  test("Codex uninstall accepts an already absent entry", async () => {
    const codex = join(bin, "codex");
    env["SEANCE_CODEX_BIN"] = codex;
    await Bun.write(
      codex,
      `#!/bin/sh
printf '%s\\n' "$@" >> "${recorded}"
echo "No MCP server named 'seance' found." >&2
exit 1
`,
    );
    await chmod(codex, 0o755);

    const { code, argv } = await run("uninstall", "--codex");
    expect(code).toBe(0);
    expect(argv).toEqual(["mcp", "remove", "seance"]);
  });

  test("unexpected arguments leave both configs alone", async () => {
    const { code, argv } = await run("install", "--code");
    expect(code).not.toBe(0);
    expect(argv).toEqual([]);
  });
});
