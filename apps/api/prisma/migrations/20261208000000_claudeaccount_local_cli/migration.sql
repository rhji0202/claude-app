-- Claude 계정에 자격증명 종류를 둔다. 기존 계정은 모두 붙여넣은 토큰(TOKEN)이다.
-- LOCAL_CLI는 서버에 로그인된 claude CLI로 실행하므로 토큰 컬럼을 비워 둔다.
CREATE TYPE "ClaudeAuthType" AS ENUM ('TOKEN', 'LOCAL_CLI');

ALTER TABLE "ClaudeAccount"
  ADD COLUMN "authType" "ClaudeAuthType" NOT NULL DEFAULT 'TOKEN',
  ALTER COLUMN "accessTokenEnc" DROP NOT NULL;

-- 종류와 토큰 보유를 DB에서 묶는다: TOKEN ⇔ 토큰 있음, LOCAL_CLI ⇔ 토큰 없음.
-- Prisma 스키마는 CHECK 제약을 표현하지 못하므로 여기에만 있다.
ALTER TABLE "ClaudeAccount"
  ADD CONSTRAINT "ClaudeAccount_authType_token_check"
  CHECK (("authType" = 'TOKEN') = ("accessTokenEnc" IS NOT NULL));
