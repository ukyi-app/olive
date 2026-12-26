import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root } from "../files.ts";
import { makePki } from "../transport/certs.ts";
import { isStranger, json, send, startFakeApi } from "./fake-api.ts";
import { lines as logLines, startFakeVmauth } from "./fake-vmauth.ts";
import * as plants from "../secret-scan/plants.ts";

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
}

async function waitReady(port: number, authority: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  const ready = () => send(port, "GET /readyz HTTP/1.1", [`Host: ${authority}`]).then(({ status }) => status, () => 0);
  while ((await ready()) !== 200) {
    if (performance.now() > deadline) throw new Error("중계가 뜨지 않았다");
    await Bun.sleep(20);
  }
}

// 차트가 부르는 명령 그대로 띄운다. 조립된 프로세스의 출력 전부를 보아야 "토큰과 본문이 로그에 없다"를 말할 수 있다.
test("observation-relay 진입점: 파일의 토큰으로 읽고, 기록은 stdout 한 줄씩이고, 출력에 토큰과 본문이 없고, SIGTERM에 0으로 끝난다", async () => {
  const dir = mkdtempSync(join(tmpdir(), "olive-observation-"));
  const api = await startFakeApi();
  const token = "fake-entry-token-0001";
  const secret = plants.plain("env");
  api.answer = ({ path }) =>
    path.endsWith("/nodes")
      ? json({ kind: "Status", message: secret }, { status: 500 })
      : json({ apiVersion: "v1", kind: "PodList", metadata: {}, items: [{ metadata: { name: "web-0", namespace: "web" }, spec: { containers: [{ env: [{ name: "A", value: secret }] }] }, status: { message: plants.EMAIL } }] });
  writeFileSync(join(dir, "token"), `${token}\n`);
  writeFileSync(join(dir, "ca.crt"), api.ca);
  const port = freePort();
  // 주소로 두면 이 포트를 두드리는 다른 프로그램의 요청과 Host가 같아져 기록을 가를 수 없다.
  const authority = `relay.test:${port}`;
  const env = {
    PATH: process.env.PATH ?? "",
    OLIVE_OBSERVATION_PORT: String(port),
    OLIVE_OBSERVATION_AUTHORITY: authority,
    OLIVE_OBSERVATION_API_URL: api.url,
    OLIVE_OBSERVATION_TOKEN_FILE: join(dir, "token"),
    OLIVE_OBSERVATION_CA_FILE: join(dir, "ca.crt"),
    OLIVE_OBSERVATION_FREE_TEXT: "on",
  };
  const spawn = () => Bun.spawn([process.execPath, "src/main/observation-relay.ts"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const child = spawn();
  try {
    await waitReady(port, authority);
    const list = await send(port, "GET /api/v1/pods HTTP/1.1", [`Host: ${authority}`]);
    expect([list.status, JSON.parse(list.body).object.items[0].spec.containers[0].env]).toEqual([200, [{ name: "A", value: "[masked]" }]]);
    expect((await send(port, "GET /api/v1/nodes HTTP/1.1", [`Host: ${authority}`])).status).toBe(502);
    expect((await send(port, "GET /api/v1/secrets HTTP/1.1", [`Host: ${authority}`])).status).toBe(403);
    expect(api.requests.map(({ path, headers }) => [path, headers.get("authorization")])).toEqual([["/api/v1/pods", `Bearer ${token}`], ["/api/v1/nodes", `Bearer ${token}`]]);

    // 같은 포트로 하나 더 띄우면 듣지 못하고 정한 코드로 끝난다.
    const second = spawn();
    expect(await second.exited).toBe(121);

    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const lines = stdout.trim().split("\n").map((line) => JSON.parse(line)).filter((line) => !isStranger(line));
    expect(lines.map(({ event, resource, status, code }) => [event, resource, status, code])).toEqual([
      ["observation", "pods", 200, "ok"],
      ["observation", "nodes", 502, "upstream_failed"],
      ["observation", "secrets", 403, "forbidden"],
    ]);
    expect(stderr).toBe(`olive observation-relay: listening port=${port}\nolive observation-relay: mode=free_text\n`);
    for (const hidden of [token, secret, plants.EMAIL, "web-0"]) expect([hidden, `${stdout}${stderr}`.includes(hidden)]).toEqual([hidden, false]);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

// 이 환경은 TLS 검증의 기본값을 끈다. 검증을 코드가 직접 켜 두지 않으면 아무 서버에나 토큰이 간다.
test("observation-relay 진입점: NODE_TLS_REJECT_UNAUTHORIZED=0이어도 다른 CA의 서버에는 토큰을 보내지 않는다", async () => {
  const dir = mkdtempSync(join(tmpdir(), "olive-observation-"));
  const api = await startFakeApi();
  api.answer = () => json({ apiVersion: "v1", kind: "PodList", metadata: {}, items: [] });
  writeFileSync(join(dir, "token"), "fake-entry-token-0002\n");
  writeFileSync(join(dir, "ca.crt"), makePki().ca.pem);
  const port = freePort();
  const authority = `127.0.0.1:${port}`;
  const child = Bun.spawn([process.execPath, "src/main/observation-relay.ts"], {
    cwd: root,
    stdout: "ignore",
    stderr: "ignore",
    env: {
      PATH: process.env.PATH ?? "",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      OLIVE_OBSERVATION_PORT: String(port),
      OLIVE_OBSERVATION_AUTHORITY: authority,
      OLIVE_OBSERVATION_API_URL: api.url,
      OLIVE_OBSERVATION_TOKEN_FILE: join(dir, "token"),
      OLIVE_OBSERVATION_CA_FILE: join(dir, "ca.crt"),
    },
  });
  const list = () => send(port, "GET /api/v1/pods HTTP/1.1", [`Host: ${authority}`]);
  try {
    await waitReady(port, authority);
    const refused = await list();
    expect([refused.status, JSON.parse(refused.body).error, api.requests.length]).toEqual([502, { code: "upstream_failed", reason: "network" }, 0]);
    // CA는 요청마다 다시 읽는다. 맞는 CA로 바꾸면 같은 프로세스가 읽는다: 앞의 거절이 CA 때문이다.
    writeFileSync(join(dir, "ca.crt"), api.ca);
    expect([(await list()).status, api.requests.length]).toEqual([200, 1]);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("observation-relay 진입점: 로그·지표 주소를 환경에서 읽어 그 길을 열고, 주소가 틀리면 120으로 끝난다", async () => {
  const dir = mkdtempSync(join(tmpdir(), "olive-observation-"));
  const vmauth = startFakeVmauth();
  vmauth.answer = () => logLines({ _msg: `mail ${plants.EMAIL}` });
  writeFileSync(join(dir, "token"), "fake-entry-token-0002");
  writeFileSync(join(dir, "ca.crt"), makePki().ca.pem);
  const port = freePort();
  const authority = `127.0.0.1:${port}`;
  const spawn = (url: string) =>
    Bun.spawn([process.execPath, "src/main/observation-relay.ts"], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        OLIVE_OBSERVATION_PORT: String(port),
        OLIVE_OBSERVATION_AUTHORITY: authority,
        OLIVE_OBSERVATION_API_URL: "https://127.0.0.1:1",
        OLIVE_OBSERVATION_TOKEN_FILE: join(dir, "token"),
        OLIVE_OBSERVATION_CA_FILE: join(dir, "ca.crt"),
        OLIVE_OBSERVATION_LOGS_METRICS_URL: url,
        OLIVE_OBSERVATION_FREE_TEXT: "on",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  const child = spawn(vmauth.url);
  try {
    await waitReady(port, authority);
    const logs = await send(port, "GET /logs/query?query=* HTTP/1.1", [`Host: ${authority}`]);
    expect([logs.status, JSON.parse(logs.body).untrusted.items]).toEqual([200, [{ fields: { _msg: "mail [masked:email]" } }]]);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    expect((await new Response(child.stdout).text()).includes(plants.EMAIL)).toBe(false);
    const wrong = spawn(`${vmauth.url}/select`);
    expect([await wrong.exited, (await new Response(wrong.stderr).text()).includes("OLIVE_OBSERVATION_LOGS_METRICS_URL")]).toEqual([120, true]);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    await vmauth.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("observation-relay 진입점: 자유 글의 환경이 없거나 on이 아니면 줄인 모드로 뜨고, 로그에 모드만 남긴다", async () => {
  const dir = mkdtempSync(join(tmpdir(), "olive-observation-"));
  const api = await startFakeApi();
  api.answer = () => json({ apiVersion: "v1", kind: "PodList", metadata: {}, items: [{ metadata: { name: "web-0", namespace: "web" }, status: { message: "any words" } }] });
  writeFileSync(join(dir, "token"), "fake-entry-token-0003");
  writeFileSync(join(dir, "ca.crt"), api.ca);
  try {
    for (const value of [undefined, "", "true", "1", "ON", "onn"]) {
      const port = freePort();
      const authority = `relay.test:${port}`;
      const child = Bun.spawn([process.execPath, "src/main/observation-relay.ts"], {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "",
          OLIVE_OBSERVATION_PORT: String(port),
          OLIVE_OBSERVATION_AUTHORITY: authority,
          OLIVE_OBSERVATION_API_URL: api.url,
          OLIVE_OBSERVATION_TOKEN_FILE: join(dir, "token"),
          OLIVE_OBSERVATION_CA_FILE: join(dir, "ca.crt"),
          OLIVE_OBSERVATION_LOGS_METRICS_URL: "http://127.0.0.1:1",
          ...(value === undefined ? {} : { OLIVE_OBSERVATION_FREE_TEXT: value }),
        },
        stdout: "ignore",
        stderr: "pipe",
      });
      try {
        await waitReady(port, authority);
        const pods = JSON.parse((await send(port, "GET /api/v1/pods HTTP/1.1", [`Host: ${authority}`])).body);
        const logs = JSON.parse((await send(port, "GET /logs/query?query=* HTTP/1.1", [`Host: ${authority}`])).body);
        expect([value, pods.object.items[0].status.message, logs.error.reason]).toEqual([value, "[withheld]", "log_text_withheld"]);
        child.kill("SIGTERM");
        await child.exited;
        expect([value, await new Response(child.stderr).text()]).toEqual([value, `olive observation-relay: listening port=${port}\nolive observation-relay: mode=facts_only\n`]);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
