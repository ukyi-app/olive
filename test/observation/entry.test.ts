import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root } from "../files.ts";
import { json, send, startFakeApi } from "./fake-api.ts";
import * as plants from "../secret-scan/plants.ts";

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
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
  const authority = `127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH ?? "",
    OLIVE_OBSERVATION_PORT: String(port),
    OLIVE_OBSERVATION_AUTHORITY: authority,
    OLIVE_OBSERVATION_API_URL: api.url,
    OLIVE_OBSERVATION_TOKEN_FILE: join(dir, "token"),
    OLIVE_OBSERVATION_CA_FILE: join(dir, "ca.crt"),
  };
  const spawn = () => Bun.spawn([process.execPath, "src/main/observation-relay.ts"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const child = spawn();
  try {
    const deadline = performance.now() + 10_000;
    const ready = () => send(port, "GET /readyz HTTP/1.1", [`Host: ${authority}`]).then(({ status }) => status, () => 0);
    while ((await ready()) !== 200) {
      if (performance.now() > deadline) throw new Error("중계가 뜨지 않았다");
      await Bun.sleep(20);
    }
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
    const lines = stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map(({ event, resource, status, code }) => [event, resource, status, code])).toEqual([
      ["observation", "pods", 200, "ok"],
      ["observation", "nodes", 502, "upstream_failed"],
      ["observation", "secrets", 403, "forbidden"],
    ]);
    expect(stderr).toBe(`olive observation-relay: listening port=${port}\n`);
    for (const hidden of [token, secret, plants.EMAIL, "web-0"]) expect([hidden, `${stdout}${stderr}`.includes(hidden)]).toEqual([hidden, false]);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
