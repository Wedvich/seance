import { expect, test } from "bun:test";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const TAXONOMY = "TAXONOMY.md";
// DESIGN.md keeps history, so it names what a concept was called before its rename.
const EXEMPT: ReadonlySet<string> = new Set([TAXONOMY, "DESIGN.md"]);
const TEXT = /\.(?:ts|tsx|js|json|css|html|md|sh|yml|yaml)$/u;

/** The Retired table's last column: one literal pattern per row. */
function retiredPatterns(taxonomy: string): readonly string[] {
  const section = taxonomy.split(/^## Retired$/mu)[1]?.split(/^## /mu)[0] ?? "";
  return [...section.matchAll(/^\|.*\|\s*`([^`]+)`\s*\|$/gmu)].flatMap((m) => (m[1] === undefined ? [] : [m[1]]));
}

async function trackedFiles(): Promise<readonly string[]> {
  const out = await new Response(Bun.spawn(["git", "ls-files"], { cwd: ROOT }).stdout).text();
  return out.split("\n").filter((line) => line !== "" && TEXT.test(line) && !EXEMPT.has(line));
}

test("TAXONOMY.md lists retired names", async () => {
  expect(retiredPatterns(await Bun.file(join(ROOT, TAXONOMY)).text()).length).toBeGreaterThan(0);
});

// A retired name coming back is two names for one concept again (TAXONOMY.md).
test("no retired name is used outside DESIGN.md", async () => {
  const patterns = retiredPatterns(await Bun.file(join(ROOT, TAXONOMY)).text());
  const hits: string[] = [];
  for (const path of await trackedFiles()) {
    const file = Bun.file(join(ROOT, path));
    if (!(await file.exists())) continue;
    const lines = (await file.text()).split("\n");
    lines.forEach((line, i) => {
      for (const pattern of patterns) if (line.includes(pattern)) hits.push(`${path}:${i + 1}: ${pattern}`);
    });
  }
  expect(hits).toEqual([]);
});
