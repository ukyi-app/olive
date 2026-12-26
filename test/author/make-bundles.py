# 고정 표본(fixtures/bundles.json)을 만든다. src/author/bundle.md만 보고 짠 다른 구현이고, SHA는 모두 git이 낸다. 제품 코드를 부르지 않는다.
# 쓰는 법: python3 test/author/make-bundles.py > test/author/fixtures/bundles.json
import base64, hashlib, json, os, subprocess, tempfile

GIT = {"GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "PATH": os.environ["PATH"]}
REPOSITORY = 123456789


def git(folder, *args, stdin=b""):
    env = {**GIT, "GIT_DIR": f"{folder}/git", "GIT_INDEX_FILE": f"{folder}/index"}
    return subprocess.run(["git", *args], input=stdin, env=env, check=True, capture_output=True).stdout.decode().strip()


def blob(folder, text):
    return git(folder, "hash-object", "-w", "--stdin", stdin=text.encode())


def tree(folder, leaves):
    git(folder, "read-tree", "--empty")
    git(folder, "update-index", "-z", "--index-info", stdin="".join(f"{mode} {sha}\t{path}\0" for path, mode, sha in leaves).encode())
    return git(folder, "write-tree", "--missing-ok")


def leaves_json(leaves):
    return [{"path": path, "mode": mode, "blob": sha} for path, mode, sha in leaves]


def pack(head, content, spaces=False):
    text = head if isinstance(head, str) else json.dumps(head, ensure_ascii=False, sort_keys=True, separators=(", ", ": ") if spaces else (",", ":"))
    return len(text.encode()).to_bytes(4, "big") + text.encode() + content


def bundle(folder, base, title, body, changes, repository=REPOSITORY):
    old = {path: (mode, sha) for path, mode, sha in base}
    new, entries, contents = dict(old), [], []
    for path, file in sorted(changes, key=lambda change: change[0].encode()):
        if file is None:
            mode, sha = new.pop(path)
            entries.append({"change": "deleted", "path": path, "mode": mode, "blob": sha})
            continue
        mode, text = file
        sha = blob(folder, text)
        new[path] = (mode, sha)
        if path in old and old[path][1] == sha:
            entries.append({"change": "mode_changed", "path": path, "mode": mode, "blob": sha})
            continue
        entries.append({"change": "modified" if path in old else "added", "path": path, "mode": mode, "blob": sha, "size": len(text.encode())})
        contents.append([path, text])
    trees = [tree(folder, [(path, *leaf) for path, leaf in files.items()]) for files in (old, new)]
    head = {"format": "olive-change-bundle/v1", "repository": repository, "base_commit": "c0" * 20, "base_tree": trees[0], "result_tree": trees[1], "title": title, "body": body, "entries": entries}
    return head, contents


def main(folder):
    git(folder, "init", "-q", "--bare")
    files = [("README.md", "100644", "# 읽어보기\n"), ("bin/run", "100644", "#!/bin/sh\nexit 0\n"), ("docs/가이드.md", "100644", "길잡이\n"), ("src/a", "100644", "파일\n"), ("src/a.b", "100644", "점\n"), ("src/a0", "100644", "영\n"), ("tool", "100755", "#!/bin/sh\n")]
    base = [(path, mode, blob(folder, text)) for path, mode, text in files]
    samples = []

    def sample(name, expect, data, **more):
        samples.append({"name": name, "expect": expect, "sha256": hashlib.sha256(data).hexdigest(), "bytes_b64": base64.b64encode(data).decode(), **more})

    def good(name, title, body, changes, repository=REPOSITORY):
        head, contents = bundle(folder, base, title, body, changes, repository)
        data = pack(head, "".join(text for _, text in contents).encode())
        inputs = [{"path": path, "file": file and {"mode": file[0], "text": file[1]}} for path, file in changes]
        sample(name, "ok", data, repository=repository, base_tree=head["base_tree"], result_tree=head["result_tree"], title=title, body=body, changes=inputs, contents=contents)
        return head, data

    one = ("fix: 읽어보기를 고친다", "## Summary\n한 줄.\n", [("README.md", ("100644", "# 읽어보기\n\n더함\n"))])
    head, data = good("수정 하나", *one)
    content = data[4 + int.from_bytes(data[:4], "big"):]
    _, other = good("저장소 ID만 다름(가장 큰 값)", *one, repository=2**53 - 1)
    good("더함, 지움, 실행 비트, 빈 파일, 옮김", 'feat: "따옴표"와 \\ 역빗금', "\t표\n🙂 끝", [("bin/run", ("100755", "#!/bin/sh\nexit 0\n")), ("docs/가이드.md", None), ("docs/안내.md", ("100644", "길잡이\n")), ("src/빈.ts", ("100644", "")), ("tool", ("100755", "#!/bin/sh\nexit 1\n"))])
    good("파일 자리에 폴더", "refactor: 나눈다", "x", [("src/a", None), ("src/a/b.ts", ("100644", "1\n")), ("src/a/c/d.ts", ("100644", "2\n"))])
    good("같은 내용 두 경로, BOM으로 시작하는 내용, UTF-16과 다른 차례", "feat: 둘", "x", [("Ｂ", ("100644", "\ufeff같은 글\r\n")), ("😀", ("100644", "\ufeff같은 글\r\n"))])

    entry = head["entries"][0]
    canonical = pack(head, b"")[4:].decode()
    sample("남는 바이트", "trailing_bytes", data + b"\n")
    sample("내용이 blob과 다름", "content_mismatch", data[:-1] + b"!")
    sample("심볼릭 링크", "entry_mode", pack({**head, "entries": [{**entry, "mode": "120000"}]}, content))
    sample("보호 경로", "protected_path", pack({**head, "entries": [{**entry, "change": "added", "path": ".github/workflows/x.yaml"}]}, content))
    sample("머리에 빈칸", "head_not_canonical", pack(head, content, spaces=True))
    sample("size가 -0", "head_not_canonical", pack(canonical.replace(f'"size":{entry["size"]}', '"size":-0'), content))
    sample("기대한 저장소가 아님", "repository_mismatch", other)
    sample("저장소 칸이 없음", "head_shape", pack({name: value for name, value in head.items() if name != "repository"}, content))
    sample("저장소 ID가 0", "head_shape", pack({**head, "repository": 0}, content))
    sample("저장소 ID가 문자열", "head_shape", pack({**head, "repository": str(REPOSITORY)}, content))
    sample("저장소 ID가 안전 정수를 넘음", "head_not_canonical", pack({**head, "repository": 2**53}, content))

    note, run = base[0][2], base[6][2]
    trees = [
        ("빈 트리", []),
        ("표본의 기준", base),
        ("정렬: a.b, a/, a0", [(path, "100644", note) for path in ["a0", "a/z", "a.b", "a-b", "가/나", "Z", "😀", "￮"]]),
        ("네 가지 mode", [("f", "100644", note), ("x", "100755", run), ("l", "120000", note), ("m", "160000", "c0" * 20)]),
    ]
    blobs = [{"text": text, "blob": blob(folder, text)} for text in ["", "hello\n", "한글\r\n끝"]]
    lines = lambda items: "[\n" + ",\n".join(json.dumps(item, ensure_ascii=False).replace("\ufeff", "\\ufeff") for item in items) + "\n]"
    git_values = '{"blobs": ' + lines(blobs) + ', "trees": ' + lines({"name": name, "leaves": leaves_json(leaves), "tree": tree(folder, leaves)} for name, leaves in trees) + "}"
    print(f'{{"repository": {REPOSITORY}, "base": {lines(leaves_json(base))}, "samples": {lines(samples)}, "git": {git_values}}}')


with tempfile.TemporaryDirectory(prefix="olive-bundles-") as folder:
    main(folder)
