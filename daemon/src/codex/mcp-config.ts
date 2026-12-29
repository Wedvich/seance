import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import type { Check } from "../check.ts";
import { exec, execFailure, type ExecResult } from "../exec.ts";
import { resolvedMain } from "../link.ts";
import { CODEX_MCP_SERVER, codexBin, mcpLaunch } from "./home.ts";

const INSTALL = "seance mcp install --codex";

function missingServer(result: ExecResult): boolean {
  return /^\s*(?:Error: )?No MCP server named 'seance' found\.\s*$/mu.test(result.stdout + "\n" + result.stderr);
}

export async function configureCodexMcp(action: "install" | "uninstall"): Promise<void> {
  const codex = Bun.which(codexBin());
  if (codex === null) throw new Error("codex not on PATH — install Codex first");

  // Codex's add replaces the named entry in one write, including on re-install.
  const install = action === "install";
  const argv = [codex, "mcp", install ? "add" : "remove", CODEX_MCP_SERVER];
  if (install) {
    const launch = await mcpLaunch();
    if (launch === null) throw new Error("bun not on PATH — Codex needs it to launch the Séance MCP server");
    argv.push("--", launch.command, ...launch.args);
  }

  const result = await exec(argv, { timeoutMs: 30_000 });
  if (result.exitCode !== 0 && (install || !missingServer(result))) {
    throw new Error(`codex mcp ${argv[2]}: ${execFailure(result)}`);
  }
  console.log(
    install
      ? "MCP server registered with Codex — start a new Codex session to use it"
      : "MCP server registration removed from the active Codex home",
  );
}

const codexEntry = z.object({
  enabled: z.boolean(),
  transport: z.object({
    type: z.string(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
  }),
});

/** Check the active user configuration through Codex's CLI. The daemon generates its own Codex config separately. */
export async function codexMcpCheck(): Promise<Check | null> {
  const codex = Bun.which(codexBin());
  if (codex === null) return null;
  const warn = (message: string): Check => ({ level: "warn", message });
  try {
    const result = await exec([codex, "mcp", "get", CODEX_MCP_SERVER, "--json"], { timeoutMs: 15_000 });
    if (result.exitCode !== 0) {
      return missingServer(result)
        ? warn(`MCP server not registered with Codex — run \`${INSTALL}\``)
        : warn(`could not check Codex MCP registration: ${execFailure(result)}`);
    }

    const entry = codexEntry.safeParse(JSON.parse(result.stdout));
    if (!entry.success) return warn("could not read Codex MCP registration from `codex mcp get seance --json`");
    if (!entry.data.enabled) return warn(`MCP server disabled in Codex — run \`${INSTALL}\` to enable it`);
    const { type, command, args = [] } = entry.data.transport;
    const executable = command === undefined ? null : Bun.which(command);
    // Accept both the installer argv and a direct registration of the linked CLI.
    let script: string | undefined;
    if (type === "stdio" && executable !== null) {
      if (args.length === 1 && args[0] === "mcp") script = executable;
      if (args.length === 2 && args[1] === "mcp" && /^bun(?:\.exe)?$/u.test(basename(executable))) script = args[0];
    }
    if (script === undefined || (await realpath(script).catch(() => null)) !== (await resolvedMain())) {
      return warn(`Codex MCP entry does not launch this checkout — run \`${INSTALL}\``);
    }
    return { level: "ok", message: "MCP server registered with Codex" };
  } catch (err) {
    return warn(`could not check Codex MCP registration: ${err instanceof Error ? err.message : String(err)}`);
  }
}
