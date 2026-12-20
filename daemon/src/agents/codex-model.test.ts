import { expect, test } from "bun:test";
import { CODEX_MODELS } from "@seance/shared";
import { resolveCodexModel } from "./codex.ts";

for (const family of CODEX_MODELS) {
  test(`selects the newest advertised ${family} across pages`, async () => {
    const pages: unknown[] = [];
    const model = await resolveCodexModel(
      {
        async request(method, params) {
          expect(method).toBe("model/list");
          pages.push(params.cursor);
          const first = params.cursor === undefined;
          const ids = first
            ? [`gpt-6.9-${family}`, `gpt-7-${family}-preview`]
            : [`gpt-6.10-${family}`, `gpt-6-${family}`];
          return {
            kind: "result",
            value: {
              data: [...ids.map((id) => ({ model: id })), { model: `gpt-7-${family}`, hidden: true }],
              nextCursor: first ? "page2" : null,
            },
          };
        },
      },
      family,
    );
    expect(model).toBe(`gpt-6.10-${family}`);
    expect(pages).toEqual([undefined, "page2"]);
  });
}

test("an explicit version bypasses discovery", async () => {
  expect(
    await resolveCodexModel(
      {
        request() {
          throw new Error("unexpected request");
        },
      },
      "gpt-6.2-astra",
    ),
  ).toBe("gpt-6.2-astra");
});

test("a missing family fails before launching a thread", async () => {
  await expect(
    resolveCodexModel(
      {
        async request() {
          return { kind: "result", value: { data: [{ model: "gpt-6.3-astra" }], nextCursor: null } };
        },
      },
      "sol",
    ),
  ).rejects.toThrow("no sol model");
});
