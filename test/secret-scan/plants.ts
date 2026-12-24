// 시험에 심는 가짜 비밀. 저장소 검사(공용 빌드의 tailnet 이름·비밀 꼴 검사)가 이 파일의 글자를 진짜로 보지 않게
// 꼴을 이루는 조각을 실행 때 잇는다. 값은 모두 지어낸 것이다.
const join = (separator: string, ...parts: readonly (string | number)[]) => parts.join(separator);

export const TAILNET_HOST = join(".", "fakebox", "tail0fake", "ts", "net");
export const TAILSCALE_IP = join(".", 100, 101, 7, 8);
export const TAILSCALE_IP6 = join(":", "fd7a", "115c", "a1e0", "ab12", "4843", "cd96", "6265", "7708");
export const EMAIL = join("@", "fake.person", "mail.example.com");
export const GITHUB_TOKEN = join("_", "ghp", "FakeFakeFakeFakeFakeFakeFakeFake0001");
export const MODEL_KEY = join("-", "sk", "ant", "oat01", "FakeFakeFakeFakeFakeFake0002");
export const TAILSCALE_KEY = join("-", "tskey", "auth", "kFakeFake0003", "FakeFakeFakeFake");
export const AWS_KEY = join("", "AKIA", "FAKEFAKEFAKE0004");
export const JWT = join(".", "eyJhbGciOiJSUzI1NiJ9", "eyJzdWIiOiJmYWtlLTAwMDUifQ", "ZmFrZS1zaWduYXR1cmUtMDAwNQ");
export const PEM_BODY = "RmFrZUZha2VGYWtlMDAwNg";
export const PRIVATE_KEY = `-----BEGIN ${"PRIVATE"} KEY-----\n${PEM_BODY}\n-----END ${"PRIVATE"} KEY-----`;
export const DISCORD_WEBHOOK = join("/", "https://discord.com/api", "webhooks", "123456789012345678", "FakeHook0007_FakeHook0007");
// 꼴이 정해지지 않은 무작위 값(대소문자와 숫자가 섞인 긴 글자).
export const RANDOM_TOKEN = join("", "q7Xn2Vb9", "Lk4Tz8Rm", "3Wc6Yp1H", "d5Jg0Fs");
// 꼴로는 알 수 없는 평범한 값. 칸의 자리로만 가려진다.
export const plain = (label: string) => `plainfake-${label}`;
