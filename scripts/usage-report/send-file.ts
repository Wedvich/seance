// Sends a file's text to a task as one séance note, between `-----BEGIN <name>-----` and `-----END <name>-----`
// lines, through this session's own `seance mcp`. The hub hands collect.ts to the other machines' collectors with it.
//
//   bun send-file.ts --to <taskId> --file <path> [--name <label>]
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { argOf, sendNotes } from "./collect.ts";

const to = argOf("--to");
const file = argOf("--file");
if (to === undefined || file === undefined) throw new Error("--to and --file are required");
const name = argOf("--name") ?? basename(file);
await sendNotes(to, [`-----BEGIN ${name}-----\n${readFileSync(file, "utf8")}-----END ${name}-----`]);
