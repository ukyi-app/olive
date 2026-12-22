// TLS 파일 셋(자기 leaf·키·신뢰 묶음)의 읽기와, 다시 붙을 때마다 그 셋을 다시 읽는 클라이언트(D-210·D-211). 작업자 실행기(runtime.ts)와
// 세션 실행기(src/session/runtime.ts)의 조립이 함께 쓴다. 서명 키·감독 공개 키·프로필은 여기서 읽지 않는다: 두 조립이 기동 때 한 번 읽는다.
import { type TlsClient, TlsConnectError, type TlsClientOptions } from "../transport/tls-client.ts";
import type { RawTlsMaterial } from "../transport/tls-policy.ts";
import { type DeadlineClock, untilDeadline } from "./deadline.ts";

export interface TlsFiles {
  readonly certificate: string;
  readonly privateKey: string;
  readonly trustBundle: string;
}

export interface ReloadDeps extends DeadlineClock {
  readText(path: string): Promise<string>;
  // 재료가 틀리면 던진다(TlsMaterialError).
  createTlsClient(options: TlsClientOptions): Pick<TlsClient, "connect" | "close">;
  // 사유 이름만 넘긴다. 값·경로는 넘기지 않는다.
  log(line: string): void;
}

// 재료를 읽지 못했거나 꼴이 틀렸다. message는 사유 이름이다(경로·값 없음).
export class MaterialError extends Error {}

// 파일 하나를 읽는다. 읽기 오류는 그 파일의 사유 이름으로 바꾼다(경로를 남기지 않는다).
export function readNamed(readText: ReloadDeps["readText"], path: string, name: string): Promise<string> {
  return readText(path).catch(() => {
    throw new MaterialError(`${name}_unreadable`);
  });
}

// 오류에서 사유 이름만 꺼낸다. 메시지에는 경로나 값이 들 수 있어 쓰지 않는다.
export function materialReason(error: unknown): string {
  if (error instanceof MaterialError) return error.message;
  const code = (error as { code?: unknown; reason?: unknown } | null)?.code ?? (error as { reason?: unknown } | null)?.reason;
  return typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? code : "threw";
}

// TLS 파일 셋의 읽기(인증서, 키, 신뢰 묶음 차례). 함정: 다른 재료와 함께 읽는 기동은 이 셋을 펼쳐 한 Promise.all로 기다린다. 셋을 먼저
// 묶어 기다리면 그 실패가 한 차례 늦게 전해져, 잇달아 실패한 읽기 가운데 나중 것이 사유가 된다.
export function tlsReads(files: TlsFiles, readText: ReloadDeps["readText"]): [Promise<string>, Promise<string>, Promise<string>] {
  return [readNamed(readText, files.certificate, "certificate"), readNamed(readText, files.privateKey, "private_key"), readNamed(readText, files.trustBundle, "trust_bundle")];
}

async function readTlsMaterial(files: TlsFiles, readText: ReloadDeps["readText"]): Promise<RawTlsMaterial> {
  const [certificatePem, privateKeyPem, trustBundlePem] = await Promise.all(tlsReads(files, readText));
  return { certificatePem, privateKeyPem, trustBundlePem };
}

const sameMaterial = (a: RawTlsMaterial, b: RawTlsMaterial) =>
  a.certificatePem === b.certificatePem && a.privateKeyPem === b.privateKeyPem && a.trustBundlePem === b.trustBundlePem;

// 붙을 때마다 TLS 파일 셋을 다시 읽는 클라이언트. 바뀌었고 새 셋이 한 벌로 맞으면(createTlsClient의 재료 검사: 키↔leaf 짝, leaf가 그 묶음의
// 발급 기관에게 직접 서명받음, 기간·꼴) 새 클라이언트로 바꾸고 옛 것을 닫는다. 아니면 옛 클라이언트를 통째로 쓰고 경보 줄을 남긴다(D-210).
// 묶음 파일의 내용이 그 순간의 신뢰 집합이다(D-211): 세대 표식은 없고, 셋이 맞지 않으면(Secret과 ConfigMap이 따로 갱신되는 사이) 다음 붙기에 다시 읽는다.
// 옛 재료가 만료됐으면 옛 클라이언트가 no_material로 거절하고, 다음 붙기가 다시 읽는다.
// 첫 붙기는 기동 때 방금 읽은 재료로 곧바로 한다(같은 파일을 또 읽지 않고, 기동 직후의 붙기를 읽기 뒤로 미루지 않는다).
// 함정: 닫은 뒤(끝내는 중)나 붙기가 중단된 뒤에는 읽은 결과로 바꾸지 않는다. 바꾸면 끝낼 때 닫은 클라이언트 밖에 새 클라이언트가 남는다.
// 읽기는 source.readWaitMs에 묶는다: 멈춘 볼륨에 다시 붙기를 묶지 않는다(넘으면 옛 재료로 붙는다).
export function reloadingClient(
  first: Pick<TlsClient, "connect" | "close">,
  firstMaterial: RawTlsMaterial,
  base: Omit<TlsClientOptions, "material">,
  source: { readonly files: TlsFiles; readonly readWaitMs: number },
  deps: ReloadDeps,
): Pick<TlsClient, "connect" | "close"> {
  let current = { client: first, material: firstMaterial };
  let closed = false;
  let fresh = true;
  const reload = async (signal: AbortSignal | undefined): Promise<void> => {
    let reading: Promise<RawTlsMaterial>;
    try {
      reading = readTlsMaterial(source.files, deps.readText);
    } catch (error) {
      reading = Promise.reject(error);
    }
    const waited = await untilDeadline(reading, deps.monoNow() + source.readWaitMs, deps, signal);
    if (closed || signal?.aborted || waited.kind === "aborted") return;
    if (waited.kind !== "done") {
      const reason = waited.kind === "failed" ? materialReason(waited.error) : waited.kind === "lapsed" ? "timed_out" : "bound_unavailable";
      deps.log(`경보: TLS 재료를 다시 읽지 못해 옛 재료로 붙는다(${reason})`);
      return;
    }
    if (sameMaterial(waited.value, current.material)) return;
    let next: Pick<TlsClient, "connect" | "close">;
    try {
      next = deps.createTlsClient({ ...base, material: waited.value });
    } catch (error) {
      deps.log(`경보: 새 TLS 재료가 한 벌로 맞지 않아 받지 않고 옛 재료로 붙는다(${materialReason(error)})`);
      return;
    }
    const old = current.client;
    current = { client: next, material: waited.value };
    try {
      old.close();
    } catch {
      // 옛 클라이언트에 열린 연결은 없다(소켓은 앞 연결이 닫힌 뒤에만 붙는다). 닫기의 실패가 새 재료로 붙기를 막지 않는다
    }
    deps.log("TLS 재료가 바뀌어 새 클라이언트로 붙는다");
  };
  return {
    connect: async (signal) => {
      if (fresh) fresh = false;
      else if (!closed && !signal?.aborted) await reload(signal);
      if (signal?.aborted) throw new TlsConnectError({ kind: "aborted" });
      return current.client.connect(signal);
    },
    close: () => {
      closed = true;
      current.client.close();
    },
  };
}
