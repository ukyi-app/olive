-- 판 16: 현관 입력의 원문 digest(D-232). 판 1의 입력 표(inputs)는 원문 참조와 만료만 적어, 감독이 재시작한 뒤 현관에 원문을 물어
-- 받은 바이트를 대조할 지문이 없다(받은 효과 줄의 request_digest는 제출 본문 전체의 SHA-256이라 원문 digest를 되살릴 수 없다).
-- 현관 입력을 적용하는 트랜잭션(ledger.ts applyFrontDoorInput)이 같은 줄에 적는다.
-- 칸만 더한다: 이 판 전에 적힌 입력은 NULL이고 "원문 대조 근거 없음"으로 읽는다(일괄로 채우지 않는다). 이 판 뒤 일반 접수(enqueueInput)로
-- 먼저 들어온 같은 요청 ID의 입력에는 현관이 처음 적용할 때 한 번만 적는다. 값은 소문자 16진 64자다.
-- 함정: SQLite TEXT는 NUL을 보관하지만 length()와 GLOB은 첫 NUL에서 멈춘다. 그래서 instr로 NUL을 따로 막는다.
ALTER TABLE inputs ADD COLUMN source_digest TEXT
  CHECK (source_digest IS NULL OR (length(source_digest) = 64 AND source_digest NOT GLOB '*[^0-9a-f]*' AND instr(source_digest, char(0)) = 0));
-- 원문 잊기(applyFrontDoorForget)를 받은 입력의 표식. 잊기는 같은 트랜잭션에서 지문을 비우고 이 칸을 1로 둔다. 만료만 당기면 감독이
-- 다시 떠 공유 시계의 하한을 잃은 뒤(더 이른 장부 시계) 잊은 입력이 다시 원문 조회의 근거가 된다. 표식이 선 줄에는 지문을 다시 붙이지
-- 않는다(일반 접수 뒤 현관의 첫 적용 포함).
ALTER TABLE inputs ADD COLUMN source_forgotten INTEGER NOT NULL DEFAULT 0
  CHECK (source_forgotten IN (0, 1) AND (source_forgotten = 0 OR source_digest IS NULL));
-- 이 판 전에 적힌 입력은 모두 표식 1로 둔다. 판 15의 잊기는 만료만 당기고 표식을 남기지 않아, 그 입력을 잊었는지 이 판에서 확정할 수
-- 없다. 표식 0으로 두면 잊은 일반 입력에 현관의 첫 적용이 지문을 붙여, 더 이른 장부 시계에서 잊은 원문을 다시 묻게 된다. 이 판 전 입력은
-- 원문을 묻지 않는다(근거 없음)는 위의 규칙과 같은 결과다.
UPDATE inputs SET source_forgotten = 1;
