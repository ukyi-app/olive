// 질문 우편함의 규칙: 기다리는 실행의 첫 틀 하나만 내주고, 어긋난 틀은 그 실행을 거절로 굳히며, 버리는 바이트는 0으로 채운다.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type BriefInbox, createBriefInbox } from "../../src/executor/brief-inbox.ts";
import { sha256 } from "./support.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const zeroed = (value: Uint8Array) => value.length > 0 && value.every((byte) => byte === 0);
const RUN = randomUUID();
const QUESTION = "로그를 본다";
const EPOCH = 3;

function waiting(): BriefInbox {
  const inbox = createBriefInbox();
  inbox.expect(RUN, sha256(QUESTION), EPOCH);
  return inbox;
}
const good = () => ({ id: RUN, digest: sha256(QUESTION), value: bytes(QUESTION) });

test("우편함: 맞는 틀은 먼저 오든 기다리는 중에 오든 같은 바이트로 내준다", async () => {
  const early = waiting();
  early.offer(EPOCH, good());
  expect(await early.take(RUN)).toEqual(bytes(QUESTION));
  const late = waiting();
  const taken = late.take(RUN);
  late.offer(EPOCH, good());
  expect(await taken).toEqual(bytes(QUESTION));
  expect(late.refusal(RUN)).toBeNull();
});

test("우편함: 다른 실행·다른 지문·지문과 다른 바이트의 틀은 그 실행을 거절로 굳히고, 뒤에 맞는 틀이 와도 내주지 않는다", async () => {
  const cases = [
    [{ ...good(), id: randomUUID() }, "brief_wrong_run"],
    [{ ...good(), digest: sha256("다른 글") }, "brief_digest_mismatch"],
    [{ ...good(), value: bytes("다른 글") }, "brief_digest_mismatch"],
  ] as const;
  for (const [bad, reason] of cases) {
    const inbox = waiting();
    const taken = inbox.take(RUN);
    inbox.offer(EPOCH, bad);
    expect(await taken, reason).toBeNull();
    expect(inbox.refusal(RUN)).toBe(reason);
    expect(zeroed(bad.value)).toBe(true);
    const after = good();
    inbox.offer(EPOCH, after);
    expect(await inbox.take(RUN)).toBeNull();
    expect(zeroed(after.value)).toBe(true);
  }
});

test("우편함: 둘째 틀은 같은 바이트여도 거절이고, 이미 내준 첫 바이트까지 0으로 채운다", async () => {
  const inbox = waiting();
  const first = good();
  inbox.offer(EPOCH, first);
  expect(await inbox.take(RUN)).toBe(first.value);
  const second = good();
  inbox.offer(EPOCH, second);
  expect(inbox.refusal(RUN)).toBe("brief_duplicate");
  expect([zeroed(first.value), zeroed(second.value)]).toEqual([true, true]);
});

test("우편함: 기다리는 실행이 없거나 다른 연결에서 온 틀은 버리고, 그 연결이 끝나면 기다림이 거절로 끝난다", async () => {
  const none = createBriefInbox();
  const orphan = good();
  none.offer(EPOCH, orphan);
  expect(zeroed(orphan.value)).toBe(true);

  const inbox = waiting();
  const old = good();
  inbox.offer(EPOCH - 1, old);
  expect([zeroed(old.value), inbox.refusal(RUN)]).toEqual([true, null]);
  const taken = inbox.take(RUN);
  inbox.dropEpoch(EPOCH - 1);
  expect(inbox.refusal(RUN)).toBeNull();
  inbox.dropEpoch(EPOCH);
  expect(await taken).toBeNull();
  expect(inbox.refusal(RUN)).toBe("brief_connection_closed");
});

test("우편함: 끝난 실행을 잊으면 바이트를 0으로 채우고 기다림을 푼다", async () => {
  const inbox = waiting();
  const held = good();
  inbox.offer(EPOCH, held);
  inbox.forget(RUN);
  expect(zeroed(held.value)).toBe(true);
  expect(await inbox.take(RUN)).toBeNull();
});
