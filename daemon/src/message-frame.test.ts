import { describe, expect, test } from "bun:test";
import { parseMessageFrame } from "./message-frame.ts";

const TO = "t-0123456789abcdef";
const ID = "5f0c1c1e-8a5f-4d3a-9d6e-0a3f4a2b7c11";
const frame = { v: 1, kind: "message", to: TO, messageKind: "note", text: "hi" } as const;

describe("parseMessageFrame", () => {
  test("takes a task address, with the optional reply id and route", () => {
    expect(parseMessageFrame(frame)).toEqual({ to: TO, messageKind: "note", text: "hi" });
    expect(parseMessageFrame({ ...frame, inReplyTo: ID, route: "ask" })).toEqual({
      to: TO,
      messageKind: "note",
      text: "hi",
      inReplyTo: ID,
      route: "ask",
    });
  });

  test("takes no `to` only where `inReplyTo` stands in for it", () => {
    const { to: _to, ...bare } = frame;
    expect(parseMessageFrame({ ...bare, inReplyTo: ID })).toEqual({ messageKind: "note", text: "hi", inReplyTo: ID });
    expect(parseMessageFrame(bare)).toBeNull();
    expect(parseMessageFrame({ ...bare, inReplyTo: "nope" })).toBeNull();
  });

  test("takes a session's own id in place of `to`, whole, with a machine only when it is sent there", () => {
    const { to: _to, ...bare } = frame;
    for (const toSession of ["0b3f5e0a-1c2d-4e5f-8a9b-0c1d2e3f4a5b", "session_01MU7dw9PQHZ96pN87JEQ3Yf"]) {
      expect(parseMessageFrame({ ...bare, toSession })).toEqual({ toSession, messageKind: "note", text: "hi" });
      const there = { toSession, device: "d-wsl", route: "send" } as const;
      expect(parseMessageFrame({ ...bare, ...there })).toEqual({ ...there, messageKind: "note", text: "hi" });
      for (const bad of [
        { to: TO },
        { route: "ask" },
        { route: "send" },
        { device: "d-wsl" },
        { device: "", route: "send" },
        { leave: true },
        { toSession: toSession.slice(0, 7) },
      ]) {
        expect(parseMessageFrame({ ...bare, toSession, ...bad })).toBeNull();
      }
    }
    expect(parseMessageFrame({ ...frame, device: "d-wsl", route: "send" })).toBeNull();
  });

  test("refuses a `to` that is not a task id, however a handle is given, and a field it does not know", () => {
    for (const bad of [
      { ...frame, to: "../etc" },
      { ...frame, to: 3 },
      { ...frame, to: null },
      { ...frame, pane: "%1" },
      { ...frame, messageKind: "shout" },
      { ...frame, text: "" },
      { ...frame, route: "now" },
      { ...frame, v: 2 },
    ]) {
      expect(parseMessageFrame(bad)).toBeNull();
    }
    expect(parseMessageFrame(null)).toBeNull();
  });
});
