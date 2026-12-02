import { describe, expect, test } from "bun:test";
import { CODEX_FILE_START, claudeEvents, codexEvents, parseCodexFileState } from "./usage-read.ts";

const at = (iso: string): number => Date.parse(iso) / 1000;

function assistant(fields: Record<string, unknown>, usage: Record<string, unknown>, model = "claude-opus-5-5"): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-01T10:15:00.000Z",
    sessionId: "s1",
    cwd: "/work/repo",
    entrypoint: "cli",
    requestId: "req_1",
    uuid: "u1",
    ...fields,
    message: { id: "msg_1", model, usage, content: [{ type: "text", text: "never read" }] },
  });
}

const line = (type: string, payload: Record<string, unknown>, timestamp = "2026-12-01T10:00:00.000Z"): string =>
  JSON.stringify({ type, timestamp, payload });

describe("claudeEvents", () => {
  test("an assistant response's usage, keyed by message and request, split by cache lifetime", () => {
    const text = `${assistant(
      {},
      {
        input_tokens: 10,
        output_tokens: 20,
        cache_read_input_tokens: 300,
        cache_creation_input_tokens: 70,
        cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 40 },
      },
    )}\n`;
    expect(claudeEvents(text)).toEqual({
      events: [
        {
          key: "cc:msg_1:req_1",
          ts: at("2026-12-01T10:15:00.000Z"),
          model: "claude-opus-5-5",
          harness: "cli",
          cwd: "/work/repo",
          session: "s1",
          in: 10,
          out: 20,
          cw5: 30,
          cw1: 40,
          cr: 300,
        },
      ],
      state: null,
      malformed: 0,
    });
  });

  test("an older line's cache write is all 5-minute, and a line with no entrypoint came from the CLI", () => {
    const [event] = claudeEvents(
      assistant({ entrypoint: undefined }, { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 50 }),
    ).events;
    expect(event).toMatchObject({ harness: "cli", cw5: 50, cw1: 0, cr: 0 });
  });

  test("without a request id the line's uuid keys it, and without either nothing does", () => {
    const usage = { input_tokens: 1, output_tokens: 1 };
    expect(claudeEvents(assistant({ requestId: undefined }, usage)).events[0]?.key).toBe("cc:line:u1");
    expect(claudeEvents(assistant({ requestId: undefined, uuid: undefined }, usage)).events[0]?.key).toBeNull();
  });

  test("a synthetic turn, a user line and a summary are not usage; a torn or undated line is counted malformed", () => {
    const usage = { input_tokens: 1, output_tokens: 1 };
    const text = [
      assistant({}, usage, "<synthetic>"),
      JSON.stringify({ type: "user", message: { content: "the usage of assistant" } }),
      JSON.stringify({ type: "summary", summary: "x" }),
      assistant({}, usage).slice(0, -5),
      assistant({ timestamp: "not a time" }, usage),
      "",
    ].join("\n");
    expect(claudeEvents(text)).toEqual({ events: [], state: null, malformed: 2 });
  });

  test("a model or harness that is not a short printable label is replaced, never carried", () => {
    const usage = { input_tokens: 1, output_tokens: 1 };
    const [event] = claudeEvents(assistant({ entrypoint: "has space" }, usage, "m\nodel")).events;
    expect(event).toMatchObject({ model: "(unknown)", harness: "cli" });
  });
});

describe("codexEvents", () => {
  const meta = line("session_meta", {
    id: "sess-1",
    cwd: "/work/repo",
    originator: "codex_cli_rs",
    creator_account_id: "acct",
    creator_user_id: "user-1",
  });
  const context = (model: string): string => line("turn_context", { model, cwd: "/work/repo/sub" });
  const record = (response: string, input: number, cached: number): string =>
    line("token_usage_record", {
      response_id: response,
      usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 5, output_tokens: 7 },
    });
  const total = (sum: number, last: Record<string, number>): string =>
    line("event_msg", {
      type: "token_count",
      info: { total_token_usage: { total_tokens: sum }, last_token_usage: last },
    });

  test("records: one event per response, cached input apart, the creator's account and the turn's model", () => {
    const read = codexEvents([meta, context("gpt-6-luna"), record("resp_1", 100, 60), ""].join("\n"), CODEX_FILE_START);
    expect(read.events).toEqual([
      {
        key: "cx:resp_1",
        ts: at("2026-12-01T10:00:00.000Z"),
        model: "gpt-6-luna",
        harness: "codex_cli_rs",
        cwd: "/work/repo/sub",
        session: "sess-1",
        account: "codex:acct:user-1",
        in: 40,
        out: 7,
        cw5: 5,
        cw1: 0,
        cr: 60,
      },
    ]);
    expect(read.malformed).toBe(0);
  });

  test("once a log records responses, its running totals count for nothing", () => {
    const text = [meta, context("m"), record("resp_1", 10, 0), total(17, { input_tokens: 10, output_tokens: 7 })];
    expect(codexEvents(text.join("\n"), CODEX_FILE_START).events.map((event) => event.key)).toEqual(["cx:resp_1"]);
  });

  test("totals: an older log's increments, each running total once, across reads of a growing file", () => {
    const first = codexEvents(
      [meta, context("gpt-5.4-mini"), total(30, { input_tokens: 20, cached_input_tokens: 5, output_tokens: 10 })].join(
        "\n",
      ),
      CODEX_FILE_START,
    );
    expect(first.events.map(({ key, in: input, cr, out }) => ({ key, in: input, cr, out }))).toEqual([
      { key: "cx:total:sess-1:30", in: 15, cr: 5, out: 10 },
    ]);
    // The next read starts from the state the file reached, as the collector persists it.
    const resumed = parseCodexFileState(JSON.stringify(first.state));
    const second = codexEvents(
      [
        total(30, { input_tokens: 20, output_tokens: 10 }), // repeated: a re-emitted total adds nothing
        total(45, { input_tokens: 10, output_tokens: 5 }),
      ].join("\n"),
      resumed,
    );
    expect(second.events).toMatchObject([
      { key: "cx:total:sess-1:45", model: "gpt-5.4-mini", account: "codex:acct:user-1", in: 10 },
    ]);
  });

  test("a log naming no creator leaves the account to its source; a torn line is malformed", () => {
    const read = codexEvents(
      [line("session_meta", { id: "s" }), record("r", 1, 0), "{torn"].join("\n"),
      CODEX_FILE_START,
    );
    expect(read.events[0]).not.toHaveProperty("account");
    expect(read.events[0]?.model).toBe("(unknown)");
    expect(read.events[0]?.harness).toBe("codex");
    expect(read.malformed).toBe(1);
  });

  test("a persisted state the daemon cannot read starts the file over", () => {
    expect(parseCodexFileState(null)).toEqual(CODEX_FILE_START);
    expect(parseCodexFileState("{nope")).toEqual(CODEX_FILE_START);
    expect(parseCodexFileState('{"mode":"other","lastTotal":"x"}')).toEqual(CODEX_FILE_START);
  });
});
