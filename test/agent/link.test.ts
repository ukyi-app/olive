// 링크 메시지의 시험: 두 방향의 꼴, 차례, 크기, 자격 값의 가림.
import { expect, test } from "bun:test";
import {
  type AgentMessage,
  AgentDecoder,
  BUNDLE_REFUSALS,
  ControlDecoder,
  CredentialValue,
  DIGEST,
  encodeAgent,
  encodeControl,
  LinkError,
  OUTPUT_CHUNK_BYTES,
  outputMessages,
  RUN_ID,
} from "../../src/agent/link.ts";
import { SHA256, UUID } from "../../src/contract/v1/schema.ts";
import { artifactFrames, sha256Hex } from "../../src/transport/artifact.ts";
import { CREDENTIAL_MAX_BYTES, createMixedFrameDecoder, encodeCredentialFrame, encodeFrame, encodeValueFrame, type MixedFrameDecoder } from "../../src/transport/framing.ts";
import { RUN, RUN2, SECRET, SECRET_DIGEST, secretBytes, startBytes, startMessage, T0 } from "./support.ts";

// 대리 링크의 실행 ID·지문 꼴은 계약 스키마의 손 사본이다. 계약 꼴만 바뀌면 제어가 보낸 start를 대리가 계약 밖으로 거절하거나 그 반대가 된다.
test("링크: 실행 ID·지문 꼴은 계약 v1 스키마의 UUID·SHA256과 같다", () => {
  expect([RUN_ID.source, DIGEST.source]).toEqual([UUID.source, SHA256.source]);
  expect([RUN_ID.flags, DIGEST.flags]).toEqual([UUID.flags, SHA256.flags]);
});

const json = (value: unknown) => {
  const encoded = encodeFrame(new TextEncoder().encode(JSON.stringify(value)));
  if (!encoded.ok) throw new Error("encode");
  return encoded.frame;
};
const codeOf = (run: () => unknown) => {
  try {
    run();
    return "ok";
  } catch (error) {
    return error instanceof LinkError ? error.code : "other";
  }
};
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) out.set(part, (at += part.length) - part.length);
  return out;
};

test("링크(제어 → 대리): 네 메시지가 같은 꼴로 돌아오고, start는 값 틀과 짝을 맞춘 뒤에만 나온다. 한 바이트씩 넣어도 같다", () => {
  const bytes = concat(
    startBytes(),
    encodeControl({ type: "renew", run_id: RUN, lease_until: T0 + 1 }),
    encodeControl({ type: "terminate", seq: 1 }),
    encodeControl({ type: "count", seq: 2 }),
  );
  const decoder = new ControlDecoder();
  const out = [...bytes].flatMap((byte) => decoder.push(new Uint8Array([byte])));
  expect(out.map((message) => message.type)).toEqual(["start", "renew", "terminate", "count"]);
  const start = out[0]!;
  if (start.type !== "start") throw new Error("start");
  const { credential, ...rest } = start;
  expect(rest).toEqual(startMessage());
  // 실패 진단에 값이 실리지 않게 같음은 불리언으로 본다.
  expect(new TextDecoder().decode(credential.take()!) === SECRET).toBe(true);
  // 한 번만 내준다.
  expect(credential.take()).toBeNull();
  expect(decoder.end()).toEqual([]);
});

test("링크(대리 → 제어): 메시지가 같은 꼴로 돌아오고 stdout은 조각을 이어 원 바이트가 된다", () => {
  const stdout = new Uint8Array(OUTPUT_CHUNK_BYTES * 2 + 5).map((_, i) => i % 251);
  const sent: AgentMessage[] = [
    { type: "hello" },
    { type: "spawned", run_id: RUN },
    ...outputMessages(RUN, stdout),
    { type: "exited", run_id: RUN, code: 0, signal: null, overflow: false, stdout_bytes: stdout.length },
    { type: "terminated", seq: 1 },
    { type: "counted", seq: 2, survivors: null },
    { type: "not_spawned", run_id: RUN2, reason: "space_not_clean" },
    { type: "spawned", run_id: RUN },
    { type: "unconfirmed", run_id: RUN },
    { type: "counted", seq: 3, survivors: 0 },
  ];
  const decoder = new AgentDecoder();
  const got = decoder.push(concat(...sent.map(encodeAgent)));
  expect(got).toEqual(sent);
  const joined = Buffer.concat(got.filter((m) => m.type === "output").map((m) => Buffer.from((m as { data: string }).data, "base64")));
  expect(new Uint8Array(joined)).toEqual(stdout);
});

test("링크: 모르는 메시지·다른 판·칸이 더하거나 빠진 메시지는 거절하고, 그 뒤로는 같은 오류만 낸다", () => {
  const cases: [unknown, string][] = [
    [{ v: 2, type: "shutdown" }, "link_unknown_message"],
    [{ v: 1, type: "count", seq: 1 }, "link_unknown_message"],
    [[1, 2], "link_unknown_message"],
    [{ v: 2, type: "count", seq: 1, more: 1 }, "link_bad_message"],
    [{ v: 2, type: "count", seq: 0 }, "link_bad_message"],
    [{ v: 2, type: "renew", run_id: "not-a-uuid", lease_until: 1 }, "link_bad_message"],
    [{ ...startMessage({ program: "relative/path" }), v: 2 }, "link_bad_message"],
    [{ ...startMessage({ env: { OLIVE_CREDENTIAL: "x" } }), v: 2 }, "link_bad_message"],
    [{ ...startMessage({ output_bytes: 10 * 1024 * 1024 }), v: 2 }, "link_bad_message"],
  ];
  for (const [value, code] of cases) {
    const decoder = new ControlDecoder();
    expect(codeOf(() => decoder.push(json(value))), JSON.stringify(value)).toBe(code);
    expect(codeOf(() => decoder.push(encodeControl({ type: "count", seq: 5 })))).toBe(code);
  }
  const agentSide = new AgentDecoder();
  agentSide.push(encodeAgent({ type: "hello" }));
  expect(codeOf(() => agentSide.push(json({ v: 2, type: "exited", run_id: RUN, code: 0, signal: null, overflow: true, stdout_bytes: 3 })))).toBe(
    "link_bad_message",
  );
  // 보내는 쪽도 같은 꼴 검사를 지난다.
  expect(codeOf(() => encodeAgent({ type: "counted", seq: 1, survivors: -1 }))).toBe("link_bad_message");
});

test("링크 차례(제어 → 대리): 값 틀은 start 바로 뒤에만 오고, start 뒤에 다른 메시지가 오거나 입력이 끝나면 거절한다", () => {
  const credentialFrame = encodeCredentialFrame(RUN, SECRET_DIGEST, secretBytes());
  if (!credentialFrame.ok) throw new Error("encode");
  const head = startBytes().subarray(0, startBytes().length - credentialFrame.frame.length);
  expect(codeOf(() => new ControlDecoder().push(credentialFrame.frame))).toBe("link_out_of_order");
  expect(codeOf(() => new ControlDecoder().push(concat(head, encodeControl({ type: "count", seq: 1 }))))).toBe("link_out_of_order");
  const waiting = new ControlDecoder();
  expect(waiting.push(head)).toEqual([]);
  expect(codeOf(() => waiting.end())).toBe("link_out_of_order");
  // 다른 실행의 값 틀.
  const other = encodeCredentialFrame(RUN2, SECRET_DIGEST, secretBytes());
  if (!other.ok) throw new Error("encode");
  expect(codeOf(() => new ControlDecoder().push(concat(head, other.frame)))).toBe("link_credential_mismatch");
});

test("링크 차례(대리 → 제어): hello가 처음 한 번이고, 실행의 말이 섞이거나 seq가 되돌아가거나 stdout 합이 다르면 거절한다", () => {
  const hello = encodeAgent({ type: "hello" });
  const cases: [AgentMessage[], string][] = [
    [[{ type: "counted", seq: 1, survivors: 0 }], "link_out_of_order"],
    [[{ type: "hello" }, { type: "hello" }], "link_out_of_order"],
    [[{ type: "hello" }, { type: "output", run_id: RUN, data: "AA==" }], "link_out_of_order"],
    [[{ type: "hello" }, { type: "spawned", run_id: RUN }, { type: "spawned", run_id: RUN2 }], "link_out_of_order"],
    [[{ type: "hello" }, { type: "spawned", run_id: RUN }, { type: "exited", run_id: RUN2, code: 0, signal: null, overflow: false, stdout_bytes: 0 }], "link_out_of_order"],
    [[{ type: "hello" }, { type: "spawned", run_id: RUN }, { type: "not_spawned", run_id: RUN, reason: "aborted" }], "link_out_of_order"],
    [[{ type: "hello" }, { type: "terminated", seq: 2 }, { type: "counted", seq: 2, survivors: 0 }], "link_out_of_order"],
    [
      [{ type: "hello" }, { type: "spawned", run_id: RUN }, { type: "output", run_id: RUN, data: "AAAA" }, { type: "exited", run_id: RUN, code: 0, signal: null, overflow: false, stdout_bytes: 4 }],
      "link_output_mismatch",
    ],
  ];
  for (const [messages, code] of cases) {
    expect(codeOf(() => new AgentDecoder().push(concat(...messages.map(encodeAgent)))), JSON.stringify(messages)).toBe(code);
  }
  // 상한을 넘는 stdout.
  const small = new AgentDecoder(4);
  expect(codeOf(() => small.push(concat(hello, encodeAgent({ type: "spawned", run_id: RUN }), ...outputMessages(RUN, new Uint8Array(5)).map(encodeAgent))))).toBe(
    "link_output_mismatch",
  );
});

test("링크 크기: 봉투 상한을 넘는 접두, 값 상한을 넘는 값 틀은 버퍼를 잡기 전에 거절하고, 제어 쪽은 값 틀을 받지 않는다", () => {
  const tooLarge = new Uint8Array(4);
  new DataView(tooLarge.buffer).setUint32(0, 64 * 1024 + 1, false);
  expect(codeOf(() => new ControlDecoder().push(tooLarge))).toBe("frame_too_large");
  const bigValue = new Uint8Array(4);
  new DataView(bigValue.buffer).setUint32(0, CREDENTIAL_MAX_BYTES + 1, false);
  bigValue[0] = 0x01;
  expect(codeOf(() => new ControlDecoder().push(bigValue))).toBe("frame_credential_too_large");
  const credentialFrame = encodeCredentialFrame(RUN, SECRET_DIGEST, secretBytes());
  if (!credentialFrame.ok) throw new Error("encode");
  const agentSide = new AgentDecoder();
  agentSide.push(encodeAgent({ type: "hello" }));
  expect(codeOf(() => agentSide.push(credentialFrame.frame))).toBe("frame_too_large");
  // 한 메시지에 실리는 stdout 조각은 봉투 상한 안이다.
  expect(encodeAgent(outputMessages(RUN, new Uint8Array(OUTPUT_CHUNK_BYTES))[0]!).length).toBeLessThanOrEqual(4 + 64 * 1024);
});

test("링크 차례(제어 → 대리): terminate·count는 seq 하나를 함께 쓰고, 같거나 작은 seq는 거절한다", () => {
  const terminate = (seq: number) => encodeControl({ type: "terminate", seq });
  const count = (seq: number) => encodeControl({ type: "count", seq });
  expect(new ControlDecoder().push(concat(count(1), terminate(2), count(5))).map((message) => message.type)).toEqual(["count", "terminate", "count"]);
  for (const [first, second] of [
    [count(7), terminate(7)],
    [terminate(7), count(7)],
    [terminate(3), terminate(2)],
  ]) {
    const decoder = new ControlDecoder();
    expect(decoder.push(first!)).toHaveLength(1);
    expect(codeOf(() => decoder.push(second!))).toBe("link_out_of_order");
  }
  // 갱신은 seq를 쓰지 않는다.
  expect(new ControlDecoder().push(concat(count(1), encodeControl({ type: "renew", run_id: RUN, lease_until: T0 }), terminate(2)))).toHaveLength(3);
});

test("링크 크기(대리 → 제어): output 한 조각의 원 바이트는 OUTPUT_CHUNK_BYTES 이하이고, 보내는 쪽과 받는 쪽이 같은 경계로 거절한다", () => {
  const output = (bytes: number) => ({ type: "output" as const, run_id: RUN, data: Buffer.from(new Uint8Array(bytes)).toString("base64") });
  const opened = () => {
    const decoder = new AgentDecoder();
    decoder.push(concat(encodeAgent({ type: "hello" }), encodeAgent({ type: "spawned", run_id: RUN })));
    return decoder;
  };
  expect(opened().push(encodeAgent(output(OUTPUT_CHUNK_BYTES)))).toHaveLength(1);
  // 덧붙임이 1·2개인 길이에서도 원 바이트로 센다.
  expect(opened().push(encodeAgent(output(OUTPUT_CHUNK_BYTES - 1)))).toHaveLength(1);
  expect(opened().push(encodeAgent(output(OUTPUT_CHUNK_BYTES - 2)))).toHaveLength(1);
  expect(codeOf(() => encodeAgent(output(OUTPUT_CHUNK_BYTES + 1)))).toBe("link_bad_message");
  expect(codeOf(() => opened().push(json({ v: 2, ...output(OUTPUT_CHUNK_BYTES + 1) })))).toBe("link_bad_message");
});

// stdin 값 틀(0x02). 자격 값 틀 뒤에 하나만 온다.
const INPUT = new TextEncoder().encode("\n\n질문 INPUT-MARK\n");
const valueFrame = (id: string, digest: string, value: Uint8Array) => {
  const made = encodeValueFrame(id, digest, value);
  if (!made.ok) throw new Error(made.reason);
  return made.frame;
};

test("링크 stdin: start는 자격 값과 stdin 값이 모두 온 뒤에 나오고 바이트가 같다. stdin_digest가 없으면 지금처럼 자격 값에서 나온다", () => {
  const decoder = new ControlDecoder();
  const out = [...startBytes({}, secretBytes(), INPUT)].flatMap((byte) => decoder.push(new Uint8Array([byte])));
  expect(out.map((message) => message.type)).toEqual(["start"]);
  const start = out[0]!;
  if (start.type !== "start") throw new Error("start");
  expect(start.stdin?.take()).toEqual(INPUT);
  expect(start.stdin?.take()).toBeNull();
  const [plain] = new ControlDecoder().push(startBytes());
  expect(plain?.type === "start" && Object.hasOwn(plain, "stdin")).toBe(false);
});

test("링크 stdin: 오지 않거나, 다른 실행·다른 바이트이거나, 두 번 오거나, 알리지 않은 stdin 값은 거절한다", () => {
  const digestOf = (value: Uint8Array) => (startBytes({}, secretBytes(), value), new Bun.CryptoHasher("sha256").update(value).digest("hex"));
  const good = startBytes({}, secretBytes(), INPUT);
  const tail = valueFrame(RUN, digestOf(INPUT), INPUT);
  const head = good.subarray(0, good.length - tail.length);
  const waiting = new ControlDecoder();
  expect(waiting.push(head)).toEqual([]);
  expect(codeOf(() => waiting.end())).toBe("link_out_of_order");
  const other = new TextEncoder().encode("다른 글");
  for (const [bytes, code] of [
    [concat(head, encodeControl({ type: "count", seq: 1 })), "link_out_of_order"],
    [concat(head, valueFrame(RUN2, digestOf(INPUT), INPUT)), "link_stdin_mismatch"],
    [concat(head, valueFrame(RUN, digestOf(other), other)), "link_stdin_mismatch"],
    [concat(head, valueFrame(RUN, digestOf(INPUT), other)), "link_stdin_mismatch"],
    [concat(good, tail), "link_out_of_order"],
    [concat(startBytes(), tail), "link_out_of_order"],
    [tail, "link_out_of_order"],
  ] as const) {
    expect(codeOf(() => new ControlDecoder().push(bytes))).toBe(code);
  }
});

test("링크 stdin: 받은 메시지의 진단에 질문의 글이 없다", () => {
  const [start] = new ControlDecoder().push(startBytes({}, secretBytes(), INPUT));
  for (const shown of [JSON.stringify(start), Bun.inspect(start)]) {
    expect(shown.includes("INPUT-MARK")).toBe(false);
    expect(shown.includes("[stdin]")).toBe(true);
  }
});

test("링크 판: 앞 판의 hello와 start는 두 방향 모두 모르는 메시지로 거절한다", () => {
  expect(codeOf(() => new AgentDecoder().push(json({ v: 1, type: "hello" })))).toBe("link_unknown_message");
  const { ...old } = startMessage();
  expect(codeOf(() => new ControlDecoder().push(json({ v: 1, ...old })))).toBe("link_unknown_message");
});

test("링크 인코더: 타입 밖의 종류는 두 인코더 모두 받는 쪽과 같은 사유로 거절한다", () => {
  expect(codeOf(() => encodeControl({ type: "outside" } as never))).toBe("link_unknown_message");
  expect(codeOf(() => encodeAgent({ type: "outside" } as never))).toBe("link_unknown_message");
  expect(codeOf(() => encodeControl({ type: "count" } as never))).toBe("link_bad_message");
});

test("자격: 디코딩한 값과 거절·오류의 진단에 값의 글이 실리지 않는다(직렬화·문자열·inspect)", () => {
  const decoder = new ControlDecoder();
  const [start] = decoder.push(startBytes());
  for (const shown of [JSON.stringify(start), String((start as { credential: CredentialValue }).credential), Bun.inspect(start)]) {
    expect(shown.includes(SECRET)).toBe(false);
  }
  // 지문과 다른 값(값의 글을 앞머리로 품은 값): 받는 쪽 오류에 값이 없다.
  const errors: unknown[] = [];
  try {
    new ControlDecoder().push(startBytes({}, new TextEncoder().encode(`${SECRET}-other`)));
  } catch (error) {
    errors.push(error);
  }
  expect(errors).toHaveLength(1);
  for (const error of errors) {
    expect(error instanceof LinkError).toBe(true);
    expect((error as LinkError).code).toBe("link_credential_mismatch");
    for (const shown of [String(error), JSON.stringify(error), Bun.inspect(error), (error as Error).stack ?? ""]) expect(shown.includes(SECRET)).toBe(false);
  }
  // 거절과 같은 step에서 앞서 짝지은 start의 값은 내보내지 않고 0으로 채운다. 판정은 바이트 틀 디코더가 넘긴 값 배열 그 자체로 한다:
  // 사본만 지우는 구현은 원본이 남아 여기서 걸리고, 지우는 방법(fill·set 등)은 묻지 않는다.
  const { decoder: mixed, handed } = observedDecoder();
  expect(codeOf(() => mixed.push(concat(startBytes(), json({ v: 2, type: "nope" }))))).toBe("link_unknown_message");
  expect(handed.map(({ wasSecret }) => wasSecret)).toEqual([true]);
  expect(handed.every(({ value }) => value.every((byte) => byte === 0))).toBe(true);
});

// 실제 바이트 틀 디코더를 감싸 ControlDecoder에 주고, 그 디코더가 넘긴 값 배열의 참조를 모은다.
// wasSecret: 받을 때 그 배열이 SECRET이었는지. 실패 진단에 값이 실리지 않게 불리언으로 둔다.
function observedDecoder(): { decoder: ControlDecoder; handed: { value: Uint8Array; wasSecret: boolean }[] } {
  const real = createMixedFrameDecoder();
  const handed: { value: Uint8Array; wasSecret: boolean }[] = [];
  const collect = (step: ReturnType<MixedFrameDecoder["push"]>) => {
    for (const frame of step.frames) {
      if (frame.kind === "credential") handed.push({ value: frame.credential.value, wasSecret: new TextDecoder().decode(frame.credential.value) === SECRET });
    }
    return step;
  };
  const frames: MixedFrameDecoder = {
    push: (chunk) => collect(real.push(chunk)),
    end: () => collect(real.end()),
    heldBytes: () => real.heldBytes(),
  };
  return { decoder: new ControlDecoder(frames), handed };
}

test("링크(정리): clean·cleaned의 꼴과 seq. cleaned의 left는 0 이상의 정수나 null이고, terminated·counted와 seq를 함께 쓴다", () => {
  expect(new ControlDecoder().push(encodeControl({ type: "clean", seq: 1 }))).toEqual([{ type: "clean", seq: 1 }]);
  expect(() => encodeControl({ type: "clean", seq: 0 })).toThrow("link_bad_message");
  expect(() => new ControlDecoder().push(json({ v: 2, type: "clean", seq: 1, run_id: RUN }))).toThrow("link_bad_message");
  for (const left of [0, 3, null]) {
    const decoder = new AgentDecoder();
    expect(decoder.push(encodeAgent({ type: "hello" }))).toEqual([{ type: "hello" }]);
    expect(decoder.push(encodeAgent({ type: "cleaned", seq: 1, left }))).toEqual([{ type: "cleaned", seq: 1, left }]);
  }
  for (const left of [-1, 1.5, "0", undefined]) {
    expect(() => encodeAgent({ type: "cleaned", seq: 1, left } as unknown as AgentMessage), String(left)).toThrow("link_bad_message");
  }
  const decoder = new AgentDecoder();
  decoder.push(encodeAgent({ type: "hello" }));
  decoder.push(encodeAgent({ type: "counted", seq: 2, survivors: 0 }));
  expect(() => decoder.push(encodeAgent({ type: "cleaned", seq: 2, left: 0 }))).toThrow("link_out_of_order");
});

// ---- 결과 묶음 ----
const BUNDLE = new Uint8Array(70_000).map((_, i) => i % 251);
const pieces = (bytes = BUNDLE, run = RUN) => [...artifactFrames(run, sha256Hex(bytes), bytes)];
const exited = (artifact?: string, over: object = {}) => json({ v: 2, type: "exited", run_id: RUN, code: 0, signal: null, overflow: false, stdout_bytes: 0, ...(artifact === undefined ? {} : { artifact }), ...over });
function carrying() {
  const decoder = new AgentDecoder(undefined, true);
  decoder.push(concat(encodeAgent({ type: "hello" }), encodeAgent({ type: "spawned", run_id: RUN })));
  return decoder;
}

test("링크 묶음: start의 artifact는 true만 받고, 칸이 없는 start의 바이트에는 그 이름이 없다", () => {
  const [start] = new ControlDecoder().push(startBytes({ artifact: true }));
  expect(start).toMatchObject({ type: "start", artifact: true });
  for (const artifact of [false, "bytes", null, "/tmp/other"]) expect(codeOf(() => new ControlDecoder().push(json({ v: 2, ...startMessage(), artifact })))).toBe("link_bad_message");
  expect(new TextDecoder().decode(startBytes())).not.toContain("artifact");
});

test("링크 묶음: 조각이 어떻게 잘려 와도 exited에 온전한 바이트로 실리고, 다음 실행으로 넘어가지 않는다", () => {
  for (const cut of [1, 999, 1_000_000]) {
    const decoder = carrying();
    const wire = concat(...pieces(), exited("sent"));
    const got = [];
    for (let at = 0; at < wire.length; at += cut) got.push(...decoder.push(wire.subarray(at, at + cut)));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ type: "exited", artifact: "sent" });
    expect(Buffer.compare((got[0] as { bundle: Uint8Array }).bundle, BUNDLE)).toBe(0);
    const [, next] = decoder.push(concat(encodeAgent({ type: "spawned", run_id: RUN }), exited("none")));
    expect(Object.hasOwn(next!, "bundle")).toBe(false);
  }
});

test("링크 묶음: 까닭은 정한 이름만 받는다", () => {
  for (const state of ["none", ...BUNDLE_REFUSALS]) expect(carrying().push(exited(state))).toHaveLength(1);
  for (const state of ["", "Sent", "/tmp/olive-author.bundle"]) expect(codeOf(() => carrying().push(exited(state)))).toBe("link_bad_message");
});

test("링크 묶음: 빠진 조각, 되풀이, 다시 시작, 다른 실행, 덜 온 묶음, 말과 다른 묶음은 거절한다", () => {
  const [first, second, third] = pieces() as [Uint8Array, Uint8Array, Uint8Array];
  const output = encodeAgent({ type: "output", run_id: RUN, data: "AA==" });
  const broken = third.slice();
  broken[broken.length - 1]! ^= 1;
  for (const [name, bytes, code] of [
    ["첫 조각이 없다", concat(second), "link_artifact_mismatch"],
    ["가운데가 빠졌다", concat(first, third), "link_artifact_mismatch"],
    ["되풀이", concat(first, second, second), "link_artifact_mismatch"],
    ["다시 시작", concat(first, first), "link_out_of_order"],
    ["한 바이트가 다르다", concat(first, second, broken), "link_artifact_mismatch"],
    ["다 온 뒤의 둘째 묶음", concat(...pieces(), ...pieces(new Uint8Array(3))), "link_out_of_order"],
    ["다른 실행", concat(...pieces(BUNDLE, RUN2)), "link_out_of_order"],
    ["조각 뒤의 stdout", concat(first, output), "link_out_of_order"],
    ["덜 온 채 sent", concat(first, exited("sent")), "link_artifact_mismatch"],
    ["덜 온 채 까닭", concat(first, exited("stopped")), "link_artifact_mismatch"],
    ["다 왔는데 none", concat(...pieces(), exited("none")), "link_artifact_mismatch"],
    ["조각 없이 sent", exited("sent"), "link_artifact_mismatch"],
    ["조각 뒤의 unconfirmed", concat(...pieces(), encodeAgent({ type: "unconfirmed", run_id: RUN })), "link_artifact_mismatch"],
    ["묶음의 말이 없는 exited", exited(), "link_bad_message"],
  ] as [string, Uint8Array, string][]) {
    expect(codeOf(() => carrying().push(bytes)), name).toBe(code);
  }
  const idle = new AgentDecoder(undefined, true);
  idle.push(encodeAgent({ type: "hello" }));
  expect(codeOf(() => idle.push(first))).toBe("link_out_of_order");
  // 조각의 중간에서 끊긴 링크는 잘린 말이다.
  const cut = carrying();
  cut.push(first.subarray(0, 500));
  expect(codeOf(() => cut.end())).toBe("frame_truncated");
});

test("링크 묶음: 청하지 않은 링크는 조각을 머리에서 거절하고, 묶음을 말하는 exited도 받지 않는다", () => {
  const plain = () => {
    const decoder = new AgentDecoder();
    decoder.push(concat(encodeAgent({ type: "hello" }), encodeAgent({ type: "spawned", run_id: RUN })));
    return decoder;
  };
  expect(codeOf(() => plain().push(pieces()[0]!))).toBe("frame_too_large");
  expect(codeOf(() => plain().push(exited("none")))).toBe("link_bad_message");
  expect(plain().push(exited())).toHaveLength(1);
});
