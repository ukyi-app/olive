// 수신점 검사 시험의 도우미: 시험이 bwrap(--unshare-net)으로 새 네트워크 namespace 안에 띄운다. 인자 <모드> [<경로>].
// 모드 none은 아무것도 열지 않고, tcp는 127.0.0.1의 TCP를, udp는 묶인 UDP를, unix는 <경로>의 경로 유닉스 소켓을, abstract는 abstract 이름의
// 유닉스 소켓을 듣는다. 연 뒤 "ready <pid>" 한 줄을 찍고 신호를 받을 때까지 산다. pid namespace는 나누지 않아 시험이 /proc/<pid>/net을 읽는다.
export {};
const [mode, path] = process.argv.slice(2);
if (mode === "tcp") Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => {} } });
else if (mode === "udp") await Bun.udpSocket({ hostname: "127.0.0.1", port: 0 });
else if (mode === "unix") Bun.listen({ unix: path!, socket: { data: () => {} } });
else if (mode === "abstract") Bun.listen({ unix: `\0olive-test-${process.pid}`, socket: { data: () => {} } });
else if (mode !== "none") process.exit(2);
console.log(`ready ${process.pid}`);
setInterval(() => {}, 60_000);
