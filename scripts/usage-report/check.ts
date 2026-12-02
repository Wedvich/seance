// Syntax-checks the built page's scripts and runs its calcs on the built CSVs outside the dashboard, so a broken
// page or dataset shows here before it is uploaded. Prints every range's KPIs and the 30-day breakdowns: read them
// for anything implausible (a null change where one is expected, an unpriced Claude model).
//
//   bun check.ts --data <dir>
import * as d3 from "d3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { argOf } from "./collect.ts";

type Calc = { inputs: string[]; fn: (...inputs: unknown[]) => unknown };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const records = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const isCalc = (v: unknown): v is Calc =>
  isRecord(v) &&
  Array.isArray(v["inputs"]) &&
  v["inputs"].every((i) => typeof i === "string") &&
  typeof v["fn"] === "function";

const data = argOf("--data");
if (data === undefined) throw new Error("--data <dir> is required");
const out = join(data, "out");
const doc: unknown = JSON.parse(readFileSync(join(out, "index-doc.json"), "utf8"));
const html = isRecord(doc) && typeof doc["text"] === "string" ? doc["text"] : "";
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map((m) => m[1] ?? "");
if (scripts.length === 0) throw new Error("the built page has no <script>");
// oxlint-disable-next-line no-new-func -- the page's own code, parsed as the dashboard parses it
const parsed = scripts.map((s) => new Function("dash", "d3", "FU", s));
console.log(`${parsed.length} scripts parse (${scripts.map((s) => s.length).join(", ")} chars)`);

const calcs = new Map<string, Calc>();
let params: Record<string, string> = { range: "30d", metric: "tokens", by: "machine" };
const dash = {
  calc: (id: string, def: unknown): void => {
    if (!isCalc(def)) throw new Error(`calc ${id} is not {inputs, fn}`);
    calcs.set(id, def);
  },
  params: (): Record<string, string> => params,
};
// oxlint-disable-next-line no-new-func -- the page's calcs, run with the stand-in `dash` above
new Function("dash", "d3", scripts[0] ?? "")(dash, d3);

const files: Record<string, unknown> = {
  usage: d3.csvParse(readFileSync(join(out, "fleet-usage.csv"), "utf8")),
  pricing: d3.csvParse(readFileSync(join(import.meta.dir, "pricing.csv"), "utf8")),
  retention: d3.csvParse(readFileSync(join(out, "retention.csv"), "utf8")),
};
function run(): Record<string, unknown> {
  const vals: Record<string, unknown> = { ...files };
  for (const id of ["costed", "kpi", "breakdown"]) {
    const calc = calcs.get(id);
    if (calc === undefined) throw new Error(`the page defines no calc ${id}`);
    vals[id] = calc.fn(...calc.inputs.map((i) => vals[i]));
  }
  return vals;
}

const f = (v: unknown, spec: string): string => (typeof v === "number" ? d3.format(spec)(v) : "n/a");
for (const range of ["today", "7d", "30d", "90d", "6m"]) {
  for (const metric of ["tokens", "cost"]) {
    params = { range, metric, by: "machine" };
    const v = run();
    const k = records(v["kpi"])[0] ?? {};
    const s = (key: string): string => String(k[key]);
    console.log(`\n== ${range} ${metric}: ${s("start")}..${s("end")} prior ${s("prior_start")}..${s("prior_end")}`);
    console.log(
      `   comparable=${s("comparable")} partial=${s("partial")} from=${s("complete_from")} keep=${s("keep_days")} size=${s("tokens_change_size")}`,
    );
    console.log(
      `   tokens ${f(k["tokens"], ".4~s")} (${s("tokens_change")}%) cost $${f(k["cost"], ",.0f")} (${s("cost_change")}%) sessions ${s("sessions")} (${s("sessions_change")}%)`,
    );
    if (range !== "30d" && !(range === "6m" && metric === "cost")) continue;
    for (const dim of ["machine", "model", "account", "harness", "provider", "project"]) {
      const rows = records(v["breakdown"]).filter((r) => r["dim"] === dim);
      console.log(
        `   ${dim}: ${rows.map((r) => `${String(r["name"])}=${f(r["value"], ".3~s")} ${String(r["share"] ?? "-")}%`).join(" | ")}`,
      );
    }
  }
}
const unpriced = new Set(
  records(run()["costed"])
    .filter((r) => r["cost"] === null || r["cost"] === undefined)
    .map((r) => String(r["model"])),
);
console.log("\nunpriced models:", [...unpriced]);
