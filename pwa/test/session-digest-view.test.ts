import { describe, expect, test } from "bun:test";
import { parseSessionDigestResponse, type SessionDigest } from "@seance/shared";
import { sessionDigestView, type SessionDigestView } from "../src/session-digest-view.ts";
import { plain } from "../src/timed.ts";

const NOW = 1_800_000_000_000;

/** A reply as the wire carries it, through the client's own parser, as the store reads one. */
const reply = (digest: Partial<SessionDigest> & Record<string, unknown>) =>
  parseSessionDigestResponse({ ok: true, sessionDigest: { at: NOW, agent: "claude", ...digest } });

const lines = (view: SessionDigestView) =>
  view.kind === "failed"
    ? view.text
    : {
        steps: view.steps.map((s) => `${s.status} ${s.text}`),
        keys: view.steps.map((s) => s.key),
        stepsCut: view.stepsCut,
        tool: view.tool === null ? null : plain(view.tool),
        git: view.git,
        background: view.background,
        empty: view.empty,
      };

describe("a Progress block's lines from a session digest (session-view V1c)", () => {
  test("every part present: the plan, what it cut, the last tool, the diff stat and background work", () => {
    const view = sessionDigestView(
      reply({
        plan: {
          steps: [
            { text: "Read the spec", status: "done" },
            { text: "Write the block", status: "active" },
            { text: "Write the block", status: "pending" },
          ],
          more: 3,
          moreOpen: 1,
          at: NOW - 60_000,
        },
        tool: { name: "Bash", class: "shell", summary: "bun run test", status: "ok", at: NOW - 120_000 },
        git: { files: 4, insertions: 120, deletions: 7, ahead: 1, dirty: 2, at: NOW },
        background: { shell: 2, agent: 1 },
      }),
      NOW,
    );
    expect(lines(view)).toEqual({
      steps: ["done Read the spec", "active Write the block", "pending Write the block"],
      // A repeated step's words still key apart.
      keys: ["0:Read the spec", "0:Write the block", "1:Write the block"],
      stepsCut: "And 3 done, 1 to do not shown",
      tool: "Last tool: bun run test · done · 2m ago",
      git: "4 files +120 −7 · 1 commit ahead · 2 files uncommitted",
      background: "In the background: 2 shells, 1 subagent",
      empty: false,
    });
  });

  test("each part shows only when present; a tool without a summary by its name, a clean worktree said so", () => {
    expect(
      lines(sessionDigestView(reply({ tool: { name: "Grep", class: "search", status: "running", at: NOW } }), NOW)),
    ).toEqual({
      steps: [],
      keys: [],
      stepsCut: null,
      tool: "Last tool: Grep · running · just now",
      git: null,
      background: null,
      empty: false,
    });
    const clean = sessionDigestView(
      reply({ git: { files: 0, insertions: 0, deletions: 0, ahead: 0, dirty: 0, at: NOW } }),
      NOW,
    );
    expect(clean.kind === "shown" ? clean.git : null).toBe("No changes from its base");
  });

  test("nothing reported reads as empty, background with nothing running included", () => {
    const view = sessionDigestView(reply({ background: {} }), NOW);
    expect(view.kind === "shown" && view.empty).toBe(true);
  });

  test("a refusal or no reply is a fixed sentence, never the daemon's text", () => {
    const refused = (code: string) =>
      sessionDigestView(parseSessionDigestResponse({ ok: false, code, message: "daemon text, never shown" }), NOW);
    expect([refused("not_found"), refused("unsupported"), refused("refused"), sessionDigestView(null, NOW)]).toEqual([
      { kind: "failed", text: "Its session is no longer reporting" },
      { kind: "failed", text: "Its machine keeps no progress" },
      { kind: "failed", text: "Couldn't read its progress" },
      { kind: "failed", text: "Couldn't read its progress" },
    ]);
  });
});
