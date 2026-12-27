// 결과 조각 틀(0x03)과 묶음을 잇는 규칙. 틀의 기대값은 framing.md의 바이트 표에서, 상한은 게시 후보의 1MiB에서 정했다.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ARTIFACT_FRAMES_MAX_BYTES, ARTIFACT_MAX_BYTES, ArtifactAssembler, artifactClaim, artifactFrames, artifactRef, ExpectedArtifact } from "../../src/transport/artifact.ts";
import {
  type ArtifactPiece,
  createArtifactFrameDecoder,
  createFrameDecoder,
  createMixedFrameDecoder,
  createSessionFrameDecoder,
  createWorkerFrameDecoder,
  encodeArtifactFrame,
  encodeCredentialFrame,
  encodeFrame,
  encodeValueFrame,
} from "../../src/transport/framing.ts";

const RUN = "44444444-4444-4444-8444-444444444444";
const OTHER = "55555555-5555-4555-8555-555555555555";
const MIB = 1_048_576;
const PIECE = 32_768;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const body = (length: number, seed = 7) => Uint8Array.from({ length }, (_, i) => (i * 131 + (i >> 8) + seed) & 0xff);
const frame = (piece: ArtifactPiece) => {
  const made = encodeArtifactFrame(piece);
  if (!made.ok) throw new Error(made.reason);
  return made.frame;
};
const envelope = () => {
  const made = encodeFrame(new TextEncoder().encode('{"a":1}'));
  if (!made.ok) throw new Error(made.reason);
  return made.frame;
};
// 묶음을 조각으로 나눈다. 시험이 하나씩 바꾸고 빼고 되풀이한다.
function pieces(bytes: Uint8Array, over: Partial<ArtifactPiece> = {}): ArtifactPiece[] {
  const out: ArtifactPiece[] = [];
  for (let offset = 0; offset < bytes.length; offset += PIECE) out.push({ runId: RUN, digest: sha(bytes), total: bytes.length, offset, bytes: bytes.slice(offset, offset + PIECE), ...over });
  return out;
}
const run = (list: readonly ArtifactPiece[]): string[] => {
  const assembler = new ArtifactAssembler();
  return list.map((piece) => {
    const step = assembler.push(piece);
    return step.kind === "rejected" ? step.reason : step.kind;
  });
};

test("결과 조각 틀: 머리는 0x03 + 길이 3바이트, 실행 ID·지문 뒤에 전체 길이·위치 4바이트씩과 조각이다", () => {
  const made = frame({ runId: RUN, digest: "a".repeat(64), total: 0x0a0b0c, offset: 0x010203, bytes: body(300) });
  expect(made.length).toBe(4 + 100 + 8 + 300);
  expect([...made.subarray(0, 4)]).toEqual([0x03, 0x00, 0x01, 0x34]);
  expect(Buffer.from(made.subarray(4, 104)).toString("latin1")).toBe(RUN + "a".repeat(64));
  expect([...made.subarray(104, 112)]).toEqual([0, 0x0a, 0x0b, 0x0c, 0, 0x01, 0x02, 0x03]);
  expect(Buffer.compare(made.subarray(112), body(300))).toBe(0);
});

test("1MiB 묶음이 임의로 잘린 바이트 흐름과 봉투 사이를 지나 같은 바이트로 이어지고, 디코더가 쥐는 바이트는 봉투 디코더의 상한 안이다", () => {
  const bytes = body(MIB);
  const stream = Buffer.concat([envelope(), ...artifactFrames(RUN, sha(bytes), bytes), envelope()]);
  const decoder = createArtifactFrameDecoder();
  const assembler = new ArtifactAssembler();
  const kinds: string[] = [];
  let held = 0;
  let got: Uint8Array | null = null;
  for (let at = 0, n = 1; at < stream.length; at += n, n = (n * 7 + 3) % 5_000) {
    n = Math.max(1, n);
    const step = decoder.push(stream.subarray(at, at + n));
    expect(step.rejected).toBeNull();
    held = Math.max(held, decoder.heldBytes());
    for (const item of step.frames) {
      kinds.push(item.kind);
      if (item.kind !== "artifact") continue;
      const next = assembler.push(item.piece);
      if (next.kind === "done") got = next.bytes;
      else expect(next.kind).toBe("more");
    }
  }
  expect(kinds).toEqual(["envelope", ...Array.from({ length: 32 }, () => "artifact"), "envelope"]);
  expect(got !== null && Buffer.compare(got, bytes)).toBe(0);
  expect(held).toBeLessThanOrEqual(65_540);
});

test("받는 종류는 디코더마다 닫혀 있다: 다른 세 디코더는 결과 조각을, 결과 조각 디코더는 자격·값·모르는 종류를 받지 않는다", () => {
  const piece = frame(pieces(body(10))[0]!);
  expect(createFrameDecoder().push(piece)).toEqual({ envelopes: [], rejected: "frame_too_large" });
  expect(createMixedFrameDecoder().push(piece)).toEqual({ frames: [], rejected: "frame_unknown_kind" });
  for (const credential of [true, false]) expect(createSessionFrameDecoder({ credential }).push(piece)).toEqual({ frames: [], rejected: "frame_unknown_kind" });
  const value = encodeValueFrame(RUN, "a".repeat(64), body(10));
  const credential = encodeCredentialFrame(RUN, "a".repeat(64), body(10));
  if (!value.ok || !credential.ok) throw new Error("틀");
  for (const other of [value.frame, credential.frame, Uint8Array.of(0x04)]) expect(createArtifactFrameDecoder().push(other)).toEqual({ frames: [], rejected: "frame_unknown_kind" });
});

test("틀의 꼴이 틀리면 이름 붙은 까닭으로 닫고, 그 뒤의 바이트도 받지 않는다", () => {
  const good = frame(pieces(body(10))[0]!);
  const broken = (change: (bytes: Uint8Array) => void) => {
    const bytes = new Uint8Array(good);
    change(bytes);
    return bytes;
  };
  const cases: [string, Uint8Array][] = [
    ["frame_artifact_empty", broken((b) => void b.set([0, 0, 8], 1)).subarray(0, 112)],
    ["frame_artifact_empty", broken((b) => void b.set([0, 0, 0], 1)).subarray(0, 4)],
    ["frame_artifact_too_large", broken((b) => void b.set([0, 0x80, 9], 1)).subarray(0, 4)],
    ["frame_artifact_bad_id", broken((b) => void (b[4] = 0x47))],
    ["frame_artifact_bad_digest", broken((b) => void (b[40] = 0x41))],
  ];
  for (const [reason, bytes] of cases) {
    const decoder = createArtifactFrameDecoder();
    expect(decoder.push(bytes)).toEqual({ frames: [], rejected: reason as never });
    expect(decoder.push(envelope())).toEqual({ frames: [], rejected: reason as never });
  }
  const at = { runId: RUN, digest: "a".repeat(64), total: 1, offset: 0, bytes: body(1) };
  expect(encodeArtifactFrame({ ...at, bytes: new Uint8Array(0) })).toEqual({ ok: false, reason: "frame_artifact_empty" });
  expect(encodeArtifactFrame({ ...at, bytes: body(PIECE + 1) })).toEqual({ ok: false, reason: "frame_artifact_too_large" });
  expect(encodeArtifactFrame({ ...at, runId: "x" })).toEqual({ ok: false, reason: "frame_artifact_bad_id" });
  expect(encodeArtifactFrame({ ...at, digest: "x" })).toEqual({ ok: false, reason: "frame_artifact_bad_digest" });
});

test("조각 틀의 중간에서 끝나면 잘린 것이고, 틀의 경계에서 끝나면 아니다", () => {
  const made = encodeArtifactFrame({ runId: RUN, digest: "a".repeat(64), total: 9, offset: 0, bytes: body(9) });
  if (!made.ok) throw new Error(made.reason);
  for (const [cut, rejected] of [[made.frame.length, null], [made.frame.length - 1, "frame_truncated"], [2, "frame_truncated"]] as const) {
    const decoder = createArtifactFrameDecoder();
    decoder.push(made.frame.subarray(0, cut));
    expect(decoder.end()).toEqual({ frames: [], rejected });
  }
});

const BYTES = body(PIECE * 3 + 5);
const [a, b, c, d] = pieces(BYTES) as [ArtifactPiece, ArtifactPiece, ArtifactPiece, ArtifactPiece];
const REJECTS: [string, ArtifactPiece[], string[]][] = [
  ["가운데 조각이 빠짐", [a, c, d], ["more", "artifact_out_of_order", "skipped"]],
  ["순서가 바뀜", [a, c, b, d], ["more", "artifact_out_of_order", "skipped", "skipped"]],
  ["첫 조각이 없음", [b, c], ["artifact_out_of_order", "skipped"]],
  ["조각의 되풀이", [a, b, b, c], ["more", "more", "artifact_repeated", "skipped"]],
  ["조각이 전체 길이를 넘음", [a, b, c, { ...d, bytes: body(6) }], ["more", "more", "more", "artifact_overflow"]],
  ["전체 길이가 상한을 넘음", [{ ...a, total: MIB + 1 }, { ...b, total: MIB + 1 }], ["artifact_overflow", "skipped"]],
  ["전체 길이가 0", [{ ...a, total: 0 }], ["artifact_length_mismatch"]],
  ["조각마다 전체 길이가 다름", [a, { ...b, total: BYTES.length + 1 }], ["more", "artifact_length_mismatch"]],
  ["바이트가 지문과 다름", [a, b, c, { ...d, bytes: body(5, 99) }], ["more", "more", "more", "artifact_digest_mismatch"]],
  ["다른 실행의 조각이 낌", [a, { ...b, runId: OTHER }], ["more", "artifact_interleaved"]],
  ["다른 지문의 조각이 낌", [a, { ...b, digest: "0".repeat(64) }], ["more", "artifact_interleaved"]],
];
for (const [name, list, steps] of REJECTS) {
  test(`묶음 거절: ${name}이면 까닭을 한 번 내고, 위치 0부터 다시 오면 온전히 받는다`, () => {
    expect(run(list)).toEqual(steps);
    expect(run([...list, a, b, c, d])).toEqual([...steps, "more", "more", "more", "done"]);
  });
}

test("받는 중에 위치 0이 다시 오면 처음부터 새로 받는다(끊긴 보내기의 바이트가 섞이지 않는다)", () => {
  const next = pieces(body(PIECE * 2, 50));
  const assembler = new ArtifactAssembler();
  for (const piece of [a, b]) assembler.push(piece);
  const last = next.map((piece) => assembler.push(piece)).at(-1)!;
  expect(last.kind === "done" && Buffer.compare(last.bytes, body(PIECE * 2, 50))).toBe(0);
});

test("네 종류를 모두 받는 디코더: 섞여 온 봉투·자격·값·조각을 온 차례대로 내고, 조각의 사유 이름은 결과 조각 디코더와 같다", () => {
  const bytes = body(10);
  const value = encodeValueFrame(RUN, "a".repeat(64), bytes);
  const credential = encodeCredentialFrame(RUN, "a".repeat(64), bytes);
  if (!value.ok || !credential.ok) throw new Error("틀");
  const piece = pieces(bytes)[0]!;
  const stream = Buffer.concat([envelope(), credential.frame, value.frame, frame(piece), envelope()]);
  const decoder = createWorkerFrameDecoder();
  const got = [...stream].flatMap((byte) => [...decoder.push(Uint8Array.of(byte)).frames]);
  expect(got.map(({ kind }) => kind)).toEqual(["envelope", "credential", "value", "artifact", "envelope"]);
  expect(got[3]).toEqual({ kind: "artifact", piece });
  const head = frame(piece).slice(0, 4);
  head.set([0, 0, 8], 1);
  expect(createWorkerFrameDecoder().push(head).rejected).toBe("frame_artifact_empty");
  expect(createWorkerFrameDecoder().push(Uint8Array.of(0x04)).rejected).toBe("frame_unknown_kind");
});

test("미리 아는 묶음: 처음부터 한 번 이어진 같은 묶음만 받고, 하나라도 어긋나면 그 뒤로 끝까지 거절한다", () => {
  const claim = { digest: sha(BYTES), length: BYTES.length };
  const good = new ExpectedArtifact(RUN, claim);
  expect([a, b, c].map((piece) => good.push(piece))).toEqual(["more", "more", "more"]);
  const whole = good.push(d);
  expect(whole instanceof Uint8Array && Buffer.compare(whole, BYTES)).toBe(0);
  expect(good.push(a)).toBe("refused");
  const flipped = { ...d, bytes: new Uint8Array(d.bytes).fill(0) };
  for (const [name, list] of [
    ["다른 실행", [{ ...a, runId: OTHER }]],
    ["다른 지문", [{ ...a, digest: "b".repeat(64) }]],
    ["다른 길이", [{ ...a, total: a.total + 1 }]],
    ["건너뜀", [a, c]],
    ["다시 처음부터", [a, a]],
    ["길이를 넘는 조각", [a, b, c, { ...d, bytes: body(d.bytes.length + 1) }]],
    ["지문과 다른 바이트", [a, b, c, flipped]],
  ] as [string, ArtifactPiece[]][]) {
    const expected = new ExpectedArtifact(RUN, claim);
    expect([name, list.map((piece) => expected.push(piece)).at(-1)]).toEqual([name, "refused"]);
    expect([name, [a, b, c, d].map((piece) => expected.push(piece))]).toEqual([name, ["refused", "refused", "refused", "refused"]]);
  }
  // 약속한 길이가 상한을 넘으면 버퍼를 잡지 않는다.
  expect(new ExpectedArtifact(RUN, { digest: "a".repeat(64), length: MIB + 1 }).push({ ...a, digest: "a".repeat(64), total: MIB + 1 })).toBe("refused");
});

test("가장 큰 묶음의 틀 전부의 크기: 링크의 두 끝이 더 쥐는 양과 같다", () => {
  let total = 0;
  for (const made of artifactFrames(RUN, "a".repeat(64), body(MIB))) total += made.length;
  expect(ARTIFACT_FRAMES_MAX_BYTES).toBe(total);
});

test("결과의 참조: 지문과 길이를 싣고 그대로 읽는다. 둘 이상이거나 꼴·길이가 틀리면 invalid, 다른 종류만 있으면 없음이다", () => {
  expect(ARTIFACT_MAX_BYTES).toBe(MIB);
  const claim = { digest: "a".repeat(64), length: MIB };
  const ref = artifactRef(claim);
  expect(ref).toEqual({ kind: "artifact", ref: "bytes:1048576", digest: "a".repeat(64) });
  expect(artifactClaim([{ kind: "path", ref: "a.ts", digest: null }, ref])).toEqual(claim);
  expect(artifactClaim([{ kind: "path", ref: "bytes:3", digest: null }])).toBeNull();
  expect(artifactClaim([ref, ref])).toBe("invalid");
  for (const text of ["bytes:0", "bytes:01", "bytes:1048577", "bytes:", "x:1", "bytes:1 "]) expect(artifactClaim([{ ...ref, ref: text }])).toBe("invalid");
});
