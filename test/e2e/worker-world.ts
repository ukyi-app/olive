// 종단 시험이 감독에 붙이는 실제 작업자 실행기(상호 TLS). 역할 프로그램과 프로세스 정리는 가짜다. 자체 리뷰와 공개 PR 리뷰의 시험이 함께 쓴다.
import { createPublicKey } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createArtifactSpool } from "../../src/executor/artifact-spool.ts";
import { createBriefInbox } from "../../src/executor/brief-inbox.ts";
import { createBundleInbox } from "../../src/executor/bundle-inbox.ts";
import { createCredentialInbox } from "../../src/executor/credential-inbox.ts";
import { ExecutorLink } from "../../src/executor/link.ts";
import { createExecutorSocket } from "../../src/executor/socket.ts";
import { ExecutorStore } from "../../src/executor/store.ts";
import { WorkerExecutor } from "../../src/executor/worker.ts";
import { createTlsClient } from "../../src/transport/tls-client.ts";
import { FakeCleanup, FakeSpace, POD_UID, recordingLauncher, scratch } from "../executor/support.ts";
import { executorKey, loopbackTime } from "../supervisor/runtime/boot-world.ts";
import { SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { AUTHOR_TARGET, cleanups, HOST, POLICY, REVIEWER_TARGET, type World } from "./session-world.ts";

export const PROFILE = "profile-1";

export async function identity() {
  return { store: await ExecutorStore.open(scratch(), { now: loopbackTime().wall }), key: executorKey() };
}

export const AUTHORING = { role: "code_author", instance: "2", target: AUTHOR_TARGET, program: "fake-author.ts", env: "CLAUDE_CODE_OAUTH_TOKEN", profile: { artifact: "bytes" } } as const;
export const REVIEWING = { role: "pr_review", instance: "3", target: REVIEWER_TARGET, program: "fake-review.ts", env: "OLIVE_REVIEWER_TOKEN", profile: { inputFile: "bundle_or_pull_request" } } as const;
// 공개 PR 리뷰를 받는다고 적지 않은 리뷰 실행기.
export const REVIEWING_BUNDLES = { ...REVIEWING, profile: { inputFile: "bundle" } } as const;

export function workerExecutor(w: World, port: number, { store, key }: Awaited<ReturnType<typeof identity>>, as: typeof AUTHORING | typeof REVIEWING | typeof REVIEWING_BUNDLES) {
  const time = loopbackTime();
  const cwd = scratch("olive-worker-cwd-");
  const cleaner = new FakeCleanup();
  const launcher = recordingLauncher(cleaner);
  const lines: string[] = [];
  const briefs = createBriefInbox();
  const bundles = as.role === "pr_review" ? { bundles: createBundleInbox() } : {};
  let link: ExecutorLink | null = null;
  const credentials = createCredentialInbox({ epoch: () => link?.epoch() ?? null });
  const bundle = join(cwd, "bundle.bin");
  const worker = new WorkerExecutor({
    instance: as.instance,
    profile: { role: as.role, revision: PROFILE, program: process.execPath, argv: [join(import.meta.dir, as.program)], cwd, env: { LANG: "C.UTF-8" }, credentialEnv: as.env, stdin: "brief", ...as.profile },
    policyRevision: POLICY,
    store,
    signingKey: key.privateKey,
    supervisorKey: createPublicKey(w.keys.v1.publicKey.export({ type: "spki", format: "pem" }).toString()),
    credentials,
    briefs,
    ...bundles,
    artifacts: createArtifactSpool((store as unknown as { dir: string }).dir),
    cleanup: cleaner,
    space: new FakeSpace(),
    launcher: {
      run: async (plan, signal, hooks) => {
        // 같은 컨테이너의 띄우기는 묶음 파일을 받지 않는다(launcher.ts). 대리가 하는 쓰기를 여기서 한다.
        const { inputFile, ...rest } = hooks;
        if (inputFile !== undefined) writeFileSync(join(cwd, "input.bin"), inputFile);
        return { ...(await launcher.run(plan, signal, rest)), ...(existsSync(bundle) ? { artifact: new Uint8Array(readFileSync(bundle)) } : {}) };
      },
    },
    podUid: POD_UID,
    log: (line) => lines.push(line),
    now: time.wall,
    drainMs: 100,
  });
  link = new ExecutorLink(worker, { now: time.wall });
  const own = w.pki.executor({ uris: [`spiffe://olive.internal/ns/${as.target.namespace}/executor/${as.target.target}`] });
  const client = createTlsClient({ address: HOST, port, supervisorDnsName: SUPERVISOR_DNS, supervisorUri: SUPERVISOR_URI, material: { certificatePem: own.pem, privateKeyPem: own.keyPem, trustBundlePem: w.pki.ca.pem }, now: time.wall });
  const timer = { set: (fire: () => void, ms: number) => time.setTimer(ms, fire), clear: (handle: unknown) => (handle as () => void)() };
  const made = createExecutorSocket({ client, link, inbox: credentials, briefs, ...bundles, policy: { initialDelayMs: 50, maxDelayMs: 200, multiplier: 2, jitterRatio: 0 }, receive: { maxQueuedBytes: 262_144 }, timer, random: () => 0, expiry: { now: time.wall, timer }, onEvent: () => {} });
  if (!made.ok) throw new Error(made.reason);
  let cancelTick = () => {};
  const tick = () => {
    link.tick();
    worker.tick();
    cancelTick = time.setTimer(100, tick);
  };
  cleanups.push(async () => {
    cancelTick();
    made.socket.stop();
    client.close();
    for (const child of cleaner.children) child.signal("SIGKILL");
    await Promise.all([...cleaner.children].map((child) => child.exited));
  });
  made.socket.start();
  tick();
  return { launcher, lines, file: (name: string) => new Uint8Array(readFileSync(join(cwd, name))), received: () => readFileSync(join(cwd, "received-request.bin"), "utf8"), credential: () => readFileSync(join(cwd, "received-credential.txt"), "utf8") };
}
