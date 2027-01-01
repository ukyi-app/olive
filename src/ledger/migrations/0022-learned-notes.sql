-- 판 22: 대화에서 배운 문장의 색인. 문장의 글은 결과 폴더의 파일에만 있다(src/supervisor/learned/). 장부의 사본은 바깥 백업에 실리므로, 여기에 글이나
-- 글의 지문을 두면 잊거나 30일이 지난 뒤에도 남는다.
-- 더하기만 한다. 올라간 장부의 새 표는 비어 있다.
--
-- - note_id: 문장의 번호. 파일의 이름이고 지식 저장소의 줄에도 적힌다.
-- - grade: said는 관리자의 말에 근거가 있는 것, arranged는 올리브가 정리한 것이다.
-- - session_id: 배운 대화. 정리한 말은 이 대화의 말을 하나라도 잊으면 닫는다.
-- - said_at: 근거가 된 말 가운데 가장 이른 것을 받은 때. 기한은 늘 그때부터 30일이다.
-- - replaces: 이 문장이 바로잡는 것(배운 문장의 번호나 지식 글의 경로). 차 있는 동안 그 글을 근거로 쓰지 않는다. 문장의 기한이 지나도 남는다.
-- - replaces_digest: 경로일 때 그 글의 SHA-256. main의 글이 바뀌면 견줌이 어긋나 표시가 저절로 떨어진다.
-- - merged_at: main의 글에서 이 번호를 처음 본 때. 찬 줄은 기한을 보지 않는다.
-- - closed_at, closed_cause: 쓰지 않기로 한 때와 까닭. 파일은 그 뒤에 지우지만 줄은 지우지 않는다: 그 문장이 늦게 병합되거나 세션이 옛 판을 쥐고 있어도
--   이 번호로 가린다.
-- 함정: SQLite의 length()와 GLOB은 첫 NUL에서 멈춘다. 그래서 instr로 NUL을 따로 막는다.
CREATE TABLE learned_notes (
  note_id TEXT PRIMARY KEY CHECK (length(note_id) = 36 AND note_id NOT GLOB '*[^0-9a-f-]*' AND instr(note_id, char(0)) = 0),
  kind TEXT NOT NULL CHECK (kind IN ('fact', 'rule', 'preference', 'cause')),
  grade TEXT NOT NULL CHECK (grade IN ('said', 'arranged')),
  session_id TEXT NOT NULL REFERENCES sessions (session_id),
  said_at INTEGER NOT NULL CHECK (said_at BETWEEN 1 AND 9007199254740991),
  learned_at INTEGER NOT NULL CHECK (learned_at BETWEEN 1 AND 9007199254740991),
  expires_at INTEGER NOT NULL CHECK (expires_at BETWEEN 1 AND 9007199254740991),
  replaces TEXT CHECK (replaces IS NULL OR (length(replaces) BETWEEN 1 AND 120 AND instr(replaces, char(0)) = 0)),
  replaces_digest TEXT CHECK (replaces_digest IS NULL OR (length(replaces_digest) = 64 AND replaces_digest NOT GLOB '*[^0-9a-f]*' AND instr(replaces_digest, char(0)) = 0)),
  merged_at INTEGER CHECK (merged_at IS NULL OR merged_at BETWEEN 1 AND 9007199254740991),
  closed_at INTEGER CHECK (closed_at IS NULL OR closed_at BETWEEN 1 AND 9007199254740991),
  closed_cause TEXT CHECK (closed_cause IS NULL OR closed_cause IN ('dropped', 'replaced', 'withdrawn', 'rejected')),
  CHECK (expires_at = said_at + 2592000000),
  CHECK (learned_at < expires_at),
  CHECK (replaces IS NULL OR grade = 'said'),
  CHECK (replaces_digest IS NULL OR replaces IS NOT NULL),
  CHECK ((closed_at IS NULL) = (closed_cause IS NULL))
) STRICT, WITHOUT ROWID;

CREATE INDEX learned_notes_expiry ON learned_notes (expires_at);

-- 근거가 된 말. 문장마다 하나에서 셋이고, 배운 턴의 말은 늘 든다.
CREATE TABLE learned_sources (
  note_id TEXT NOT NULL REFERENCES learned_notes (note_id) ON DELETE CASCADE,
  request_id TEXT NOT NULL REFERENCES inputs (request_id),
  PRIMARY KEY (note_id, request_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX learned_sources_request ON learned_sources (request_id);

-- 이미 있는 줄을 함께 보는 것은 INSERT OR REPLACE가 지우는 줄에는 DELETE 트리거가 돌지 않기 때문이다(recursive_triggers 꺼짐).
CREATE TRIGGER learned_notes_born_open BEFORE INSERT ON learned_notes
WHEN NEW.closed_at IS NOT NULL OR NEW.merged_at IS NOT NULL OR EXISTS (SELECT 1 FROM learned_notes n WHERE n.note_id = NEW.note_id)
BEGIN
  SELECT RAISE(ABORT, 'learned_note_unproven');
END;

-- 취소했거나 잊은 말은 근거가 되지 못한다: 원문을 읽는 사이에 온 잊기가 문장을 남기지 못하게.
CREATE TRIGGER learned_sources_born_live BEFORE INSERT ON learned_sources
WHEN NOT EXISTS (
  SELECT 1 FROM inputs i JOIN learned_notes n ON n.note_id = NEW.note_id
  WHERE i.request_id = NEW.request_id AND i.cancelled_at IS NULL AND i.source_forgotten = 0 AND i.received_at >= n.said_at AND n.closed_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'learned_note_unproven');
END;

-- 바뀌는 것은 셋이다: 병합됨과 닫힘은 한 번씩 차고, 바로잡는 대상은 비워질 뿐이다. 닫힌 까닭은 rejected만 더 센 까닭으로 바뀐다:
-- 병합 없이 닫은 PR의 문장도 나중에 잊거나 뺄 수 있다.
CREATE TRIGGER learned_notes_fixed BEFORE UPDATE ON learned_notes
WHEN NEW.note_id IS NOT OLD.note_id OR NEW.kind IS NOT OLD.kind OR NEW.grade IS NOT OLD.grade OR NEW.session_id IS NOT OLD.session_id
  OR NEW.said_at IS NOT OLD.said_at OR NEW.learned_at IS NOT OLD.learned_at OR NEW.expires_at IS NOT OLD.expires_at
  OR (NEW.replaces IS NOT OLD.replaces AND NEW.replaces IS NOT NULL)
  OR (NEW.replaces_digest IS NOT OLD.replaces_digest AND NEW.replaces_digest IS NOT NULL)
  OR (OLD.merged_at IS NOT NULL AND NEW.merged_at IS NOT OLD.merged_at)
  OR (OLD.closed_at IS NOT NULL AND (NEW.closed_at IS NOT OLD.closed_at OR (NEW.closed_cause IS NOT OLD.closed_cause AND (OLD.closed_cause <> 'rejected' OR NEW.closed_cause = 'replaced'))))
BEGIN
  SELECT RAISE(ABORT, 'learned_note_fixed');
END;

CREATE TRIGGER learned_sources_fixed BEFORE UPDATE ON learned_sources
BEGIN
  SELECT RAISE(ABORT, 'learned_note_fixed');
END;
