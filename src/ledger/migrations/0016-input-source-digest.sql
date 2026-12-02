-- 판 16: 현관 입력의 원문 digest(D-232). 판 1의 입력 표(inputs)는 원문 참조와 만료만 적어, 감독이 재시작한 뒤 현관에 원문을 물어
-- 받은 바이트를 대조할 지문이 없다(받은 효과 줄의 request_digest는 제출 본문 전체의 SHA-256이라 원문 digest를 되살릴 수 없다).
-- 현관 입력을 적용하는 트랜잭션(ledger.ts applyFrontDoorInput)이 같은 줄에 적는다.
-- 칸만 더한다: 이 판 전에 적힌 입력은 NULL이고 "원문 대조 근거 없음"으로 읽는다(일괄로 채우지 않는다). 일반 접수(enqueueInput)로 먼저
-- 들어온 같은 요청 ID의 입력에는 현관이 처음 적용할 때 한 번만 적는다. 값은 소문자 16진 64자다.
ALTER TABLE inputs ADD COLUMN source_digest TEXT
  CHECK (source_digest IS NULL OR (length(source_digest) = 64 AND source_digest NOT GLOB '*[^0-9a-f]*'));
