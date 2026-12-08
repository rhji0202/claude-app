import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { DEFAULT_MODEL, EFFORT_LEVELS, MODEL_IDS } from "@claude-app/shared";

/** 실행 가능한 파일인가(디렉터리 제외). 심볼릭 링크는 대상 기준. */
function isExecutableFile(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * 환경변수 검증 스키마. 부팅 시 @nestjs/config가 이 함수로 검증한다.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().default(3001),
  DATABASE_URL: z.string().min(1, "DATABASE_URL이 필요합니다."),
  // 32바이트 base64 마스터 키 (openssl rand -base64 32)
  ENCRYPTION_KEY: z
    .string()
    .min(1, "ENCRYPTION_KEY가 필요합니다. (openssl rand -base64 32)"),
  // 32자 이상 강제. 약한/미설정 시크릿으로 토큰 위조되는 것을 부팅 시 차단.
  JWT_SECRET: z
    .string()
    .min(32, "JWT_SECRET은 32자 이상이어야 합니다. (openssl rand -base64 32)"),
  JWT_EXPIRES_IN: z.string().default("7d"),
  // 활성 Claude 계정이 없을 때의 폴백 OAuth 토큰 (선택, sk-ant-oat...)
  ANTHROPIC_OAUTH_TOKEN: z.string().optional(),
  // '로컬 CLI' 계정 허용 여부. 켜면 누구나 서버에 로그인된 claude CLI(운영자 구독)로
  // 실행할 수 있다. "true"/"false"만 받는다 — z.coerce.boolean은 "false"도 true로 만든다.
  // 빈 값(`CLAUDE_LOCAL_CLI_ENABLED=`, compose의 `${X:-}`)은 미설정과 같이 꺼짐으로 본다.
  CLAUDE_LOCAL_CLI_ENABLED: z
    .preprocess(
      (v) => (v === "" ? undefined : v),
      z
        .enum(["true", "false"], {
          message: 'CLAUDE_LOCAL_CLI_ENABLED는 "true" 또는 "false"여야 합니다.',
        })
        .default("false"),
    )
    .transform((v) => v === "true"),
  // 에이전트 실행에 쓸 claude 실행 파일(선택). 미설정 시 SDK 내장 CLI를 쓴다.
  // SDK는 실행 디렉터리(worktree)에서 띄우므로 절대경로만 받고, 오타로 첫 실행이
  // 실패하지 않도록 부팅 시 실행 가능한지 확인한다.
  CLAUDE_CLI_PATH: z
    .string()
    .optional()
    .transform((v) => v || undefined)
    .refine(
      (p) => p === undefined || (isAbsolute(p) && isExecutableFile(p)),
      "CLAUDE_CLI_PATH는 실행 가능한 claude 파일의 절대경로여야 합니다.",
    ),
  // 실행 기본 모델(계정별 지정이 없을 때). 오타난 모델 id로 첫 실행이 실패하는 것을
  // 막기 위해 부팅 시 알려진 목록(계열 별칭 opus·sonnet·haiku·fable 또는 예전 고정 id)으로
  // 제한한다. 별칭은 Agent SDK가 그 계열의 최신 모델로 풀어 준다(shared/models.ts).
  ANTHROPIC_MODEL: z
    .enum(MODEL_IDS as [string, ...string[]])
    .default(DEFAULT_MODEL),
  // 실행 기본 reasoning effort. low|medium|high|xhigh|max.
  ANTHROPIC_EFFORT: z
    .enum(EFFORT_LEVELS as unknown as [string, ...string[]])
    .default("high"),
  WEB_ORIGIN: z.string().optional(),
  // 부팅 시 admin으로 승격할 이메일(쉼표 구분). 첫 관리자 부트스트랩.
  ADMIN_EMAILS: z.string().optional(),
  // 업로드(이슈 이미지) 저장 루트. 미설정 시 apps/api/uploads.
  UPLOADS_DIR: z.string().optional(),
  // 동시에 실행할 에이전트 수 상한 (에이전트 1개 = CLI 서브프로세스 1개)
  AGENT_CONCURRENCY: z.coerce.number().int().positive().default(3),
  // 채팅 실행 최대 턴 수(에이전트 왕복). 이슈와 같은 수준으로 잡아
  // 대화 중 조사+수정이 턴 한도에 걸려 끊기지 않게 한다.
  CHAT_MAX_TURNS: z.coerce.number().int().positive().default(300),
  // ---- 이슈 큐/워커 ----
  // 워커 폴링 주기(ms). 0 이하면 폴링 비활성.
  ISSUE_WORKER_POLL_MS: z.coerce.number().int().nonnegative().default(5000),
  // 실패/중단 이슈 자동 재시도 최대 횟수
  ISSUE_MAX_RETRY: z.coerce.number().int().nonnegative().default(2),
  // 이슈 실행 최대 턴 수(에이전트 왕복). 넉넉히 잡아 조사+수정+요약이 한 실행에 끝나게 한다.
  ISSUE_MAX_TURNS: z.coerce.number().int().positive().default(300),
  // stale 클레임 회수 임계(ms). RUNNING인데 이 시간 넘게 갱신 없으면 회수(INTERRUPTED).
  // maxTurns가 크면 실행이 길어지므로 넉넉히(기본 30분).
  ISSUE_STALE_MS: z.coerce.number().int().positive().default(1800000),
  // 월 예산 임박 경고 임계 비율(spent/budget). 이 비율 도달 시 초과 전 1회 경고.
  BUDGET_WARN_RATIO: z.coerce.number().positive().max(1).default(0.8),
  // per-run worktree 루트. 미설정 시 apps/api/worktrees.
  ISSUE_WORKTREE_ROOT: z.string().optional(),
  // 시스템 관리 clone 루트. 미설정 시 apps/api/repos. UPLOADS_DIR와 분리 필수(정적 노출 방지).
  REPOS_DIR: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

export function validateEnv(config: Record<string, unknown>): Env {
  const parsed = envSchema.safeParse(config);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`환경변수 검증 실패:\n${issues}`);
  }
  return parsed.data;
}
