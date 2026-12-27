// 이 프로세스 안의 가짜 api.github.com과 CONNECT 프록시. 바깥 네트워크는 쓰지 않는다.
import * as net from "node:net";
import { gitBlobSha } from "../../src/author/git-object.ts";
import { makePki } from "../transport/certs.ts";
import { COMMIT } from "./support.ts";

const pki = makePki("test-ca");
const certificate = pki.supervisor({ dns: ["api.github.com"] });
export const CA = pki.ca.pem;
export const [REPOSITORY, REPOSITORY_ID] = ["acme/smoke", 42];

export type Answer = (path: string, page: number) => unknown;
// 값이면 JSON으로, 바이트나 Response면 그대로 답한다.
export const github = { answer: (() => null) as Answer, requests: [] as { method: string; url: string; headers: Record<string, string> }[], connects: [] as string[] };

const origin = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  tls: { key: certificate.keyPem, cert: certificate.pem },
  fetch(request) {
    // 답한 뒤에는 Request의 머리를 읽을 수 없다.
    github.requests.push({ method: request.method, url: request.url, headers: Object.fromEntries(request.headers) });
    const url = new URL(request.url);
    const answer = github.answer(url.pathname, Number(url.searchParams.get("page")));
    return answer instanceof Response ? answer : new Response(answer instanceof Uint8Array ? Buffer.from(answer) : JSON.stringify(answer));
  },
});
const proxy = net.createServer((client) => {
  client.on("error", () => {}).once("data", (head) => {
    const line = head.toString("latin1").split("\r\n")[0]!;
    // 개발 기계에는 새로 열린 포트마다 GET을 보내 보는 도구가 있다.
    if (!line.startsWith("CONNECT ")) return client.destroy();
    github.connects.push(line);
    const upstream = net.connect(origin.port!, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      client.pipe(upstream).pipe(client);
    });
    upstream.on("error", () => client.destroy()).on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });
});
await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
export const PROXY = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
// 이 모듈은 시험 파일들이 함께 쓴다. 한 파일이 닫으면 다음 파일이 붙지 못해서 닫지 않고, 프로세스의 끝만 막지 않게 한다.
proxy.unref();
origin.unref();

// GitHub의 응답에서 쓰는 칸과, 쓰지 않는 칸 하나씩.
export const remark = (body: string | null, more: object = {}) => ({ id: 1, body, author_association: "NONE", user: { login: "someone" }, ...more });
export const inline = (body: string, more: object = {}) => ({ ...remark(body), path: "src/a.ts", line: 7, ...more });
export const changed = (patch: string | undefined, more: object = {}) => ({
  filename: "src/a.ts",
  status: "modified",
  additions: patch?.split("\n").filter((line) => line.startsWith("+")).length ?? 0,
  deletions: patch?.split("\n").filter((line) => line.startsWith("-")).length ?? 0,
  ...(patch === undefined ? {} : { patch }),
  ...more,
});
export const FILE_PATH = "docs/a b#?.md";
export const contents = (text: string | Uint8Array, more: object = {}) => {
  const bytes = Buffer.from(text);
  // GitHub는 base64를 60자마다 줄바꿈한다.
  return { type: "file", path: FILE_PATH, encoding: "base64", size: bytes.length, sha: gitBlobSha(bytes), content: bytes.toString("base64").replaceAll(/.{60}/g, "$&\n"), ...more };
};

// 다음 쪽이 있으면 Link에 적는다. GitHub는 거기에 이름 대신 숫자 ID로 된 주소를 쓴다.
export const paged = (items: readonly unknown[], page: number, hasNext: boolean): Response => {
  const link = (to: number, rel: string) => `<https://api.github.com/repositories/${REPOSITORY_ID}/list?per_page=100&page=${to}>; rel="${rel}"`;
  const links = [...(page > 1 ? [link(page - 1, "prev")] : []), ...(hasNext ? [link(page + 1, "next"), link(page + 1, "last")] : []), ...(page > 1 ? [link(1, "first")] : [])];
  return Response.json(items, { headers: links.length === 0 ? {} : { link: links.join(", ") } });
};

interface Pull {
  readonly reviews?: readonly unknown[];
  readonly review_comments?: readonly unknown[];
  readonly comments?: readonly unknown[];
  readonly files?: readonly unknown[];
  // PR 하나의 응답에 덮어쓸 칸. 끝에 다시 읽을 때는 last도 덮는다.
  readonly pull?: object;
  readonly last?: object;
}
// 이슈 7번과 그 저장소. 상태를 답하려면 issue나 repository에 Response를 준다. 끝에 다시 읽을 때는 last도 덮고, 저장소는 lastRepository로 답한다.
export function issueAnswers({ comments = [], issue = {}, last = {}, repository = { id: REPOSITORY_ID }, lastRepository = repository }: { readonly comments?: readonly unknown[] | Response; readonly issue?: object; readonly last?: object; readonly repository?: object; readonly lastRepository?: object } = {}): Answer {
  let reads = 0;
  let looks = 0;
  return (path, page) => {
    const rest = path.replace(/^\/repos\/[^/]+\/[^/]+\/?/, "");
    if (rest === "") return looks++ > 0 ? lastRepository : repository;
    if (rest === "issues/7/comments") return comments instanceof Response ? comments : paged(comments.slice((page - 1) * 100, page * 100), page, comments.length > page * 100);
    if (rest !== "issues/7") return new Response(null, { status: 500 });
    const over = reads++ > 0 ? last : {};
    const answer = [over, issue].find((one) => one instanceof Response);
    return answer ?? { number: 7, title: "제목", body: "본문", author_association: "NONE", state: "open", user: { login: "someone" }, comments: comments instanceof Response ? 1 : comments.length, ...issue, ...over };
  };
}
// 저장소의 이름은 보지 않는다. 다른 저장소로 답하려면 pull의 base를 바꾼다.
export function pullAnswers({ reviews = [], review_comments = [], comments = [], files = [], pull = {}, last = {} }: Pull = {}): Answer {
  let reads = 0;
  const lists: Readonly<Record<string, readonly unknown[]>> = { "pulls/7/reviews": reviews, "pulls/7/comments": review_comments, "issues/7/comments": comments, "pulls/7/files": files };
  return (path, page) => {
    const list = lists[path.replace(/^\/repos\/[^/]+\/[^/]+\//, "")];
    if (list !== undefined) return paged(list.slice((page - 1) * 100, page * 100), page, list.length > page * 100);
    return {
      ...{ number: 7, title: "제목", body: "본문", author_association: "CONTRIBUTOR", score: 0.5, head: { sha: COMMIT, repo: null }, base: { repo: { id: REPOSITORY_ID } } },
      ...{ comments: comments.length, review_comments: review_comments.length, changed_files: files.length },
      ...pull,
      ...(reads++ > 0 ? last : {}),
    };
  };
}
