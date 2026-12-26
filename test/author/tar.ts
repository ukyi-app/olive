// 시험용 압축본을 손으로 짓는다. 기본값은 GitHub가 내는 꼴이고, 사례마다 어긋난 곳만 바꾼다.
export const COMMIT = "c".repeat(40);
export const TOP = "smoke-1";

// Record의 다섯은 머리의 칸에 적을 글이다. 없으면 맞는 값이다.
export interface Entry extends Partial<Readonly<Record<"type" | "mode" | "size" | "prefix" | "magic", string>>> {
  readonly name: string | Uint8Array;
  readonly data?: string | Uint8Array;
  readonly checksum?: number;
}

export function entryBytes({ name, type = "0", mode = type === "5" ? "0000775" : "0000664", data = "", size, prefix = "", magic = "ustar\x0000", checksum }: Entry): Uint8Array {
  const content = Buffer.from(data as string);
  const header = Buffer.alloc(512);
  header.set(Buffer.from(name as string));
  header.write(`${mode}\0`, 100);
  header.write("0000000\x000000000\0", 108);
  header.write(`${size ?? content.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0        ", 136);
  header.write(type, 156);
  header.write(magic, 257, "latin1");
  for (const at of [265, 297]) header.write("root", at);
  header.write(prefix, 345);
  const sum = checksum ?? header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(7, "0")}\0`, 148);
  return Buffer.concat([header, content, Buffer.alloc((512 - (content.length % 512)) % 512)]);
}

export const pax = (type: "g" | "x", ...records: readonly [string, string][]): Entry => ({ name: "pax", type, mode: "0000666", data: records.map(([key, value]) => record(key, value)).join("") });
function record(key: string, value: string): string {
  const rest = Buffer.byteLength(` ${key}=${value}\n`);
  let length = rest + 1;
  while (String(length).length + rest !== length) length++;
  return `${length} ${key}=${value}\n`;
}

export const START: readonly Entry[] = [pax("g", ["comment", COMMIT]), { name: `${TOP}/`, type: "5" }];
export const file = (path: string, data: string | Uint8Array = "x\n", rest: Partial<Entry> = {}): Entry => ({ name: `${TOP}/${path}`, data, ...rest });
export const folder = (path: string): Entry => ({ name: `${TOP}/${path}/`, type: "5" });

export const tarOf = (entries: readonly Entry[], end: Uint8Array = Buffer.alloc(1024)): Uint8Array => Buffer.concat([...entries.map(entryBytes), end]);
export const gz = (entries: readonly Entry[], end?: Uint8Array): Uint8Array => Bun.gzipSync(Buffer.from(tarOf(entries, end)));
