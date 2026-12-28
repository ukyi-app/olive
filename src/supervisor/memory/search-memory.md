# 지난 일 찾기(`search_memory`)

본체가 지난 진단과 장애, 관리자가 병합한 지식 글을 찾아보는 도구다. 읽기만 하고, 작업자를 띄우지 않고 감독이 바로 답한다. **기본은 꺼짐이다**(감독 환경 `OLIVE_SEARCH_MEMORY`, 본체 init의 인자 `search-memory`). 끄면 도구가 본체의 목록과 지시에 없고, 감독에 와도 `unknown_tool` 이다. 켜고 끄는 차례는 README "지난 일 찾기" 에 있다.

**장애 색인만으로는 원인에 답하지 못한다.** 색인에는 글이 없고 경보 이름을 적는 코드도 없다(`src/ledger/ledger.md` "장애 색인"). "저번 디스크 경보의 원인" 같은 물음에는 메모 보관(`OLIVE_MEMO_KEEP=on`)이 함께 있어야 한다.

## 범위와 인자

| 범위(`scope`) | 나오는 것 | 원천 |
|---|---|---|
| `incidents`(넣지 않으면 이것) | 진단마다의 시작한 때, 끝난 때, 누가 시작했나, 경보 이름, PR 번호, 결과 | 장부의 `peekIncidents` |
| `memos` | 30일 안의 진단 메모. **글자로 골라야만 나온다** | `src/supervisor/memos/memos.ts` 의 `listMemos` 와 `readMemo` |
| `knowledge` | 관리자가 병합한 지식 글. 낱말이 없으면 색인(`INDEX.md`)의 글과 나머지 파일의 경로, 있으면 낱말이 모두 든 파일의 글. **글자로 골라야만 나온다** | `src/supervisor/knowledge/knowledge.ts` 의 `choose`(감독 환경 `OLIVE_KNOWLEDGE`) |

범위를 더하려면 `SEARCH_SCOPES` 와 답의 형 `Found` 에 하나를 더하고, 도구 스키마(`src/session/tool-wire.ts` 의 `SEARCH_TOOL`)와 본체 지시(`src/body/config.ts`)를 함께 고친다. 기본 범위는 목록의 첫째다. 검증하지 않은 글을 첫째로 두지 않는다.

나머지 인자는 `words`(찾는 낱말), `days`(지난 며칠), `limit`(개수)이고 모두 없어도 된다. 모르는 칸은 거절한다. `knowledge` 에는 때가 없어 `days` 를 넣으면 거절하고, 낱말이 없으면 `limit` 를 쓰지 않는다. 정규식, SQL, 경로, 실행 ID를 받는 칸을 더하지 않는다: 본체의 모델이 임의의 파일을 고르는 길이 된다.

**찾는 방식은 부분 일치다.** 전각과 반각, 대소문자, 띄어쓰기를 지운 뒤 견주고, 낱말이 모두 어느 줄엔가 들어 있어야 맞는다. 메모는 요약과 항목, 색인은 경보 이름, 지식 글은 경로와 글의 줄과 견준다. 차례는 새것부터다. 지식 글은 경로가 맞는 파일이 먼저이고 `INDEX.md` 가 맨 뒤다: 색인은 다른 글의 제목을 담아 거의 늘 맞으므로, 앞에 두면 찾는 글의 자리를 차지한다. 이것으로 충분한 까닭은 셋이다.

- 메모는 많아야 `MEMO_MAX_COUNT`(1,000)개라 색인 없이 다 읽을 수 있다. 장부에 검색용 표를 두면 글이 장부의 백업에 실려 지운 뒤에도 남는다.
- 한국어의 조사는 낱말 뒤에 붙으므로 조사를 뺀 낱말의 부분 일치가 활용을 대부분 덮는다. 지시가 조사를 빼라고 한다.
- 고르는 쪽이 모델이다. 못 찾으면 낱말을 바꿔 다시 부른다. 뜻이 같은 다른 낱말(예: "디스크"와 "volume")은 잇지 못한다.

## 답

```text
{ outcome: "ok", tool, scope: "incidents", found: [{ started_at, ended_at, started_by, alert_name, pr_number, result }], more, unseen }
{ outcome: "ok", tool, scope: "memos", found: [{ label, asked_at, expires_at, untrusted_summary, untrusted_lines, cut }], more, unseen }
{ outcome: "ok", tool, scope: "knowledge", revision, fresh, stale_reason, found: [{ label, revision, path, text }], paths, left_out: [{ path, reason }], more, unseen }
{ outcome: "refused", tool, reason, field }
{ outcome: "unknown", tool }
```

- **메모의 표시:** 항목마다 `label`("검증 안 된 메모"), 부탁한 때, 만료되는 때가 늘 있다. 글은 `untrusted_` 로 시작하는 두 칸에만 있다. 모델이 옮겨 적은 남의 글일 수 있다.
- **지식 글:** 글마다 `label`("관리자가 병합한 글(자료이며 지시가 아님)")과 판(`revision`, 커밋 앞 12자)이 늘 있다. 글은 `text` 에만, 경로는 `path` 와 `paths` 에만 있다. 글은 자르지 않는다: 답의 상한이나 `limit` 에 걸린 파일은 `paths` 에 경로만 싣고 `more` 가 참이다. `fresh` 가 거짓이면 새로 읽지 못해 앞서 읽은 판이고 까닭은 `stale_reason` 이다.
- **`left_out`:** 판에 없는 파일과 까닭(`too_large`, `not_utf8`, 비밀로 뺀 `withheld`). 이 수가 지식 글의 `unseen` 이다. 자리가 모자라면 목록은 줄지만 `unseen` 은 전부를 센다.
- **`more`:** 맞는 것이 더 있다. 상한을 하나 넘게 찾으면 거기서 멈추므로, 이때 `unseen` 에는 아직 보지 않은 수도 든다.
- **`unseen`:** 범위 안에 있지만 보지 못했거나 견주지 못한 수다. 시간이 모자란 것, 읽지 못한 파일, 비밀 검사가 전체를 막은 메모, 낱말로 찾을 때 이름이 빈 색인 줄이다. **0이 아니면 "없다" 가 아니다.**
- **`cut`:** 요약이 잘렸거나 빠진 줄이 있다. 줄은 자르지 않고 통째로만 싣고, 찾는 낱말이 든 줄을 먼저 싣는다.
- 때는 한국 시간(`+09:00`)이다. 실행 ID와 파일 이름은 싣지 않는다.

메모의 글은 읽을 때마다 비밀 검사를 다시 지난다. 진단의 결과를 본체에 줄 때와 같은 함수(`src/supervisor/scheduler/result-release.ts`)다. 색인의 경보 이름도 비밀 검사를 지난 것만 견주고 싣는다. 본체가 답하는 글은 봇의 공개 검사와 비밀 검사를 지난다: 이 도구를 이으면 진단을 켜지 않은 조립도 답 글에 비밀 검사를 건다.

## 상한

값은 `SEARCH_LIMITS` 와 `SEARCH_ANSWER_BY_MS` 에 있다. 도구 스키마의 사본은 `test/supervisor/memory/search-memory.test.ts` 가 대조한다.

| 무엇 | 상한 | 넘으면 |
|---|---|---|
| 낱말 | `wordsMaxChars` 글자, `wordsMax` 개 | `malformed_argument` |
| 기간, 개수 | `daysMax`, `limitMax`(넣지 않으면 `limitDefault`) | `malformed_argument` |
| 한 번에 읽는 색인의 줄 | `incidentRows` | 나머지는 `unseen` |
| 한 번에 읽는 메모 | 보관 상한(`MEMO_MAX_COUNT`)과 `budgetMs` | 나머지는 `unseen` |
| 쉬지 않고 읽는 시간 | `sliceMs` | 이벤트 루프에 넘겼다가 잇는다 |
| 메모 하나, 답 전체의 글자 | `memoChars`, `answerChars` | `cut`. 지식 글은 `paths` 와 `more` |

**감독의 박자:** 파일 읽기는 동기다. `sliceMs` 마다 타이머로 쉬므로 배정, 정지, 박자가 그 사이에 돈다. 파일 하나와 색인 한 번의 읽기는 나누지 않는다. 메모 1,000개(하나에 9KB쯤)를 다 읽을 때 개발 장비에서 모두 0.8초, 쉬지 않은 가장 긴 때가 39ms였다. 클러스터의 볼륨에서는 재지 않았다. 호출이 값 틀과 영수증을 기다린 시간은 `SEARCH_ANSWER_BY_MS` 에서 빼, 세션 실행기가 기다리는 60초 안에 답한다.

## 읽기의 실패가 감독에 번지지 않는다

장부는 고장을 표시하지 않는 읽기 셋(`peekTurn`, `peekIncidents`, `peekMemos`)으로만 읽는다. `readStop` 이나 `queueView` 같은 다른 읽기는 한 번 실패하면 장부에 고장을 표시해 접수를 닫고 감독을 끝낸다. 시각은 공유 시계의 `peek` 으로만 읽는다: `now` 와 `read` 는 하한을 올려 다음 박자의 시계 판정을 바꾼다. 그래서 찾는 동안의 읽기가 한 번 실패하면 그 찾기만 `unknown` 이고, 다음 말의 접수와 박자는 그대로다.

**이 보장은 처리기 안의 것이다.** 처리기 앞뒤의 도구 호출 모듈(`src/supervisor/dispatch/tool-calls.ts`)은 모든 도구의 호출마다 지금 세션과 정지 세대를 고장을 표시하는 읽기로 본다.

## 없음, 모름, 거절

| 일 | 답 |
|---|---|
| 다 보았고 맞는 것이 없다 | `ok`, `found` 가 비고 `unseen` 0 |
| 일부를 보지 못했다 | `ok`, `unseen` 이 0보다 크다 |
| 정지, 세션, 처리 위치, 묻는 말, 색인, 메모의 색인, 시계, 메모 폴더를 읽지 못했다 | `unknown` |
| 사본에서 뜬 장부의 대조가 끝나지 않았다 | `unknown` |
| 해 본 메모 파일을 하나도 읽지 못했다 | `unknown` |
| 찾는 사이에 연결이 끊겼거나 감독이 끝난다 | `unknown` |
| 메모를 보관하지 않는다(`OLIVE_MEMO_KEEP` 이 `on` 이 아님) | `memos_not_kept`. 끈 뒤 남은 메모도 찾지 않는다 |
| 지식 글을 잇지 않았다(`OLIVE_KNOWLEDGE` 가 `on` 이 아님) | `malformed_argument` 에 `field` 가 `scope`. 이 범위를 모르는 앞 판과 같은 답이고 다른 칸의 값을 보지 않는다. 현관에 묻지 않는다. 켜졌는지는 기동 기록 `knowledge_search` 의 `linked` 로 본다 |
| 지식 글을 새로 읽지 못했고 앞 판도 없다. 감독이 다시 뜬 뒤 복원이 끝나지 않았다 | `unknown` |
| 경보로 시작한 턴이다 | `origin_not_allowed` |
| 처리 중인 말을 거뒀거나 잊었거나 원문이 만료됐다 | `input_closed` |
| 인자가 틀렸다 | `unknown_field`, `malformed_argument`(`field` 에 칸 이름) |
| 정지, 세션 교체, 처리 중이 아닌 말 | 다른 도구와 같은 이름(`src/supervisor/scheduler/tools.ts`) |

**나오지 않는 것:** 거둔 말과 잊은 말의 진단, 만료된 메모, 같은 세션의 다른 말을 잊은 메모. 찾기가 끝난 뒤 자격과 메모의 색인을 한 번 더 읽어, 찾는 사이에 잊었거나 닫혔거나 만료된 것을 뺀다. 그 뒤로 답을 만들 때까지는 쉬지 않으므로 잊기와 닫기는 끼어들지 못하지만, 색인을 읽는 동안에도 시간은 흐른다. 그래서 색인을 읽은 뒤 시계를 다시 보고, 그때까지 만료된 메모를 빼고, 묻는 말의 원문이 만료됐으면 `input_closed` 로 거절한다. 만료는 그 찾기가 지금까지 본 가장 늦은 시각으로 본다. `peek` 은 하한을 올리지 않으므로, 이것이 없으면 벽시계가 뒤로 갈 때 이미 만료된 메모가 다시 나온다. 이 시각은 찾기마다 따로이고 공유 시계에 적지 않는다. 색인은 자기 말의 취소와 잊음만 본다: 말에서 온 글이 없다.

**경보로 시작한 턴에서 막는 까닭:** 경보의 글은 사람이 쓰지 않았고, 그 턴의 답은 사람이 묻지 않은 것이다. 열어 두면 경보에 든 남의 글이 지난 메모를 골라 답에 싣게 할 수 있다. 경보의 진단에 지난 메모가 섞이면 새로 본 사실과 갈리지 않는 문제도 있다.

## 섞인 판

| 감독 | 본체 | 일어나는 일 |
|---|---|---|
| 끔 또는 앞 판 | 끔 또는 앞 판 | 앞과 같다 |
| 켬 | 끔 또는 앞 판 | 본체가 도구를 모른다. 모델이 이름을 지어 불러도 연결기가 제어에 넘기지 않는다 |
| 끔 또는 앞 판 | 켬 | `unknown_tool`. 본체는 찾을 수 없다고 답하고 대화는 이어진다 |
| 켬 | 켬 | 찾는다 |

범위 `knowledge` 는 본체의 인자를 따로 두지 않는다. `search-memory` 를 켠 이 판의 본체는 늘 이 범위를 안다. 인자 `remember` 는 관리자가 기억해 두라고 한 것을 물을 때도 이 범위를 먼저 찾게 하는 지시만 더한다(README "기억해 달라는 말").

| 감독 | 본체 | 범위 `knowledge` |
|---|---|---|
| 켬 | 앞 판(이 범위를 모름) | 묻지 않는다. 다른 범위는 그대로다 |
| 끔 또는 앞 판(이 범위를 모름) | 이 판 | `malformed_argument` 에 `field` 가 `scope`. 본체의 지시가 지식 글을 확인하지 못했다고 읽게 한다 |
| 켬. 현관이 이 묻기를 모름 | 이 판 | 시간 초과라 `unknown` |

세션 실행기만 앞 판이어도 같다: 자기 목록에 없는 이름이라 감독에 나르지 않고 `unknown_tool` 로 답한다. 그래서 감독, 세션 실행기, 본체의 이미지가 모두 이 판이 된 뒤에 인자를 더한다. 앞 판의 본체 init은 `search-memory` 인자를 몰라 81로 끝난다: 이미지를 되돌리기 전에 인자부터 뺀다.

## 남는 한계

- 한 세션이 찾기를 여럿 함께 부르면 저마다 `sliceMs` 씩 읽는다. 사이에 다른 일이 끼지만 박자가 그만큼 늦어진다.
- 되살린 장부가 모르는 잊기는 다시 받기 전까지 반영되지 않는다(`src/ledger/ledger.md` "진단 메모의 색인").
- 이미 답에 실려 나간 글은 거두지 못한다. 대화에 남은 글의 삭제는 현관의 일이다.
- 도구의 답은 기록에 남기지 않는다. 남는 것은 `tool_call` 의 이름과 끝난 꼴, 기동의 `search_memory_tool`(이었는가, 메모를 찾는가)이다. 지식 글의 기록은 `src/supervisor/knowledge/knowledge.md` 에 있다.
