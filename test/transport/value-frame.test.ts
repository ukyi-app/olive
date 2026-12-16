// 값 틀(0x02)과 세션 틀 디코더. 기대값은 framing.md의 바이트 표와 계약의 VALUE_MAX_BYTES(65,536)에서 정했다.
// 값은 지어낸 바이트이고, 값이 될 수 있는 것은 길이·불리언으로만 단언에 넘긴다(credential-frame.test.ts와 같은 태도).
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  CREDENTIAL_HEAD_BYTES,
  createMixedFrameDecoder,
  createSessionFrameDecoder,
  encodeCredentialFrame,
  encodeFrame,
  encodeValueFrame,
  FRAME_KIND_VALUE,
  FRAME_PREFIX_BYTES,
  type SessionDecodeStep,
  VALUE_FRAME_MAX_BYTES,
} from "../../src/transport/framing.ts";

const ID = "44444444-4444-4444-8444-444444444444";
const MARK = "qZ7#값표지";
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

function fake(length: number): Uint8Array {
  const head = new TextEncoder().encode(MARK);
  return Uint8Array.from({ length }, (_, i) => (i < head.length ? head[i]! : (i * 131 + 7) & 0xff));
}
function frameOf(value: Uint8Array, id = ID, digest = sha(value)): Uint8Array {
  const made = encodeValueFrame(id, digest, value);
  if (!made.ok) throw new Error(made.reason);
  return made.frame;
}
// 거절·결과에 값이 실렸는지 불리언으로 본다.
const leaks = (step: SessionDecodeStep) => JSON.stringify(step, (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v)).includes("qZ7#");

test("값 틀: 머리는 0x02 + 길이 3바이트, 식별자 36·지문 64 ASCII 뒤에 값이다", () => {
  expect(FRAME_KIND_VALUE).toBe(0x02);
  expect(VALUE_FRAME_MAX_BYTES).toBe(65_536);
  const value = fake(300);
  const frame = frameOf(value);
  expect(frame.length).toBe(4 + 100 + 300);
  expect([frame[0], frame[1], frame[2], frame[3]]).toEqual([0x02, 0x00, 0x01, 0x2c]);
  expect(Buffer.from(frame.subarray(4, 40)).toString("latin1")).toBe(ID);
  expect(Buffer.from(frame.subarray(40, 104)).toString("latin1")).toBe(sha(value));
  expect(same(frame.subarray(104), value)).toBe(true);
});

test("세션 디코더: 봉투와 값 틀을 한 바이트씩 받아 받은 순서대로 낸다", () => {
  const value = fake(1_000);
  const envelope = encodeFrame(new TextEncoder().encode('{"a":1}'));
  if (!envelope.ok) throw new Error("envelope");
  const stream = Uint8Array.from([...envelope.frame, ...frameOf(value)]);
  const decoder = createSessionFrameDecoder({ credential: false });
  const kinds: string[] = [];
  let got: Uint8Array | null = null;
  for (const byte of stream) {
    const step = decoder.push(Uint8Array.of(byte));
    expect(step.rejected).toBeNull();
    for (const frame of step.frames) {
      kinds.push(frame.kind);
      if (frame.kind === "value") {
        expect(frame.value.id).toBe(ID);
        expect(frame.value.digest).toBe(sha(value));
        got = frame.value.value;
      }
    }
  }
  expect(kinds).toEqual(["envelope", "value"]);
  expect(got !== null && same(got, value)).toBe(true);
  expect(decoder.end().rejected).toBeNull();
});

test("받는 종류: 감독용(credential 거짓)은 자격 틀을, 작업자용 섞음 디코더는 값 틀을 frame_unknown_kind로 닫는다", () => {
  const credential = encodeCredentialFrame(ID, sha(fake(10)), fake(10));
  if (!credential.ok) throw new Error("credential");
  const supervisorSide = createSessionFrameDecoder({ credential: false });
  const step = supervisorSide.push(credential.frame);
  expect(step.rejected).toBe("frame_unknown_kind");
  expect(leaks(step)).toBe(false);
  const executorSide = createSessionFrameDecoder({ credential: true });
  expect(executorSide.push(credential.frame).frames.map((f) => f.kind)).toEqual(["credential"]);
  expect(executorSide.push(frameOf(fake(10))).frames.map((f) => f.kind)).toEqual(["value"]);
  expect(createMixedFrameDecoder().push(frameOf(fake(10))).rejected).toBe("frame_unknown_kind");
});

test("길이: 0과 상한 +1은 버퍼를 잡기 전에, 상한 정확히는 받는다", () => {
  for (const [length, reason] of [
    [0, "frame_value_empty"],
    [VALUE_FRAME_MAX_BYTES + 1, "frame_value_too_large"],
  ] as const) {
    const head = Uint8Array.of(0x02, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff);
    const decoder = createSessionFrameDecoder({ credential: false });
    expect(decoder.push(head).rejected, String(length)).toBe(reason);
    expect(decoder.heldBytes()).toBe(FRAME_PREFIX_BYTES);
    expect(encodeValueFrame(ID, "0".repeat(64), new Uint8Array(length))).toEqual({ ok: false, reason });
  }
  const max = fake(VALUE_FRAME_MAX_BYTES);
  const frame = frameOf(max);
  const decoder = createSessionFrameDecoder({ credential: true });
  const first = decoder.push(frame.subarray(0, frame.length - 1));
  expect(first.frames.length).toBe(0);
  // 미완성 틀의 메모리 상한: 머리 4 + 식별자·지문 100 + 값 65,536 = 65,640.
  expect(decoder.heldBytes()).toBe(FRAME_PREFIX_BYTES + CREDENTIAL_HEAD_BYTES + VALUE_FRAME_MAX_BYTES);
  const last = decoder.push(frame.subarray(frame.length - 1));
  expect(last.frames.length).toBe(1);
  expect(decoder.heldBytes()).toBe(FRAME_PREFIX_BYTES);
});

test("식별자·지문 칸: 꼴이 틀리면 값 버퍼를 잡기 전에 거절하고 값이 나가지 않는다", () => {
  const value = fake(50);
  const good = frameOf(value);
  const badId = Uint8Array.from(good);
  badId[4 + 8] = 0x41;
  const badDigest = Uint8Array.from(good);
  badDigest[40] = 0x41;
  for (const [frame, reason] of [
    [badId, "frame_value_bad_id"],
    [badDigest, "frame_value_bad_digest"],
  ] as const) {
    const decoder = createSessionFrameDecoder({ credential: false });
    const step = decoder.push(frame.subarray(0, 104));
    expect(step.rejected).toBe(reason);
    expect(decoder.heldBytes()).toBe(FRAME_PREFIX_BYTES);
    expect(leaks(decoder.push(frame.subarray(104)))).toBe(false);
  }
  expect(encodeValueFrame("not-a-uuid", sha(value), value)).toEqual({ ok: false, reason: "frame_value_bad_id" });
  expect(encodeValueFrame(ID, sha(value).toUpperCase(), value)).toEqual({ ok: false, reason: "frame_value_bad_digest" });
});

test("값 조립 중인 디코더 객체를 직렬화해도 값이 나오지 않고, 잘린 끝은 frame_truncated다", () => {
  const frame = frameOf(fake(200));
  const decoder = createSessionFrameDecoder({ credential: false });
  decoder.push(frame.subarray(0, 150));
  expect(JSON.stringify(decoder).includes("qZ7#")).toBe(false);
  expect(Object.keys(decoder)).toEqual([]);
  const end = decoder.end();
  expect(end.rejected).toBe("frame_truncated");
  expect(leaks(end)).toBe(false);
});
