import { ConfigService } from "@nestjs/config";
import { AgentService, type AgentStreamEvent } from "./agent.service";
import { PrismaService } from "../prisma/prisma.service";
import { CryptoService } from "../crypto/crypto.service";
import { ClaudeAccountService } from "../claude-account/claude-account.service";

/**
 * buildEnv는 private이지만 자격증명 라우팅이 핵심 로직이라
 * 테스트 seam으로 직접 호출한다. (SDK query()는 호출하지 않음)
 */
type BuildEnv = (
  userId: string | undefined,
  gitToken: string | null,
  claudeAccountId?: string | null,
  accountOwnerId?: string | null,
) => Promise<
  | {
      ok: true;
      env: Record<string, string | undefined>;
      accountId: string | null;
    }
  | { ok: false; error: string }
>;

describe("AgentService.buildEnv (자격증명 라우팅)", () => {
  let service: AgentService;
  let config: { get: jest.Mock };
  let accounts: {
    getActiveCredential: jest.Mock;
    getCredentialById: jest.Mock;
  };

  /** 토큰 계정 자격증명(서비스가 돌려주는 모양). */
  const tokenAccount = (accountId: string, token: string) => ({
    accountId,
    credential: { kind: "token", token },
  });

  function buildEnvResult(
    userId: string | undefined,
    gitToken: string | null,
    claudeAccountId?: string | null,
    accountOwnerId?: string | null,
  ) {
    return (service as unknown as { buildEnv: BuildEnv }).buildEnv(
      userId,
      gitToken,
      claudeAccountId,
      accountOwnerId,
    );
  }

  /** 성공을 기대하는 경우 — 실행 거부면 테스트를 실패시킨다. */
  async function buildEnv(
    userId: string | undefined,
    gitToken: string | null,
    claudeAccountId?: string | null,
    accountOwnerId?: string | null,
  ) {
    const r = await buildEnvResult(
      userId,
      gitToken,
      claudeAccountId,
      accountOwnerId,
    );
    if (!r.ok) throw new Error(`실행 거부: ${r.error}`);
    return r;
  }

  /** config.get 목에 키별 값을 준다(나머지는 undefined). */
  function setConfig(values: Record<string, unknown>) {
    config.get.mockImplementation((k: string) => values[k]);
  }

  beforeEach(() => {
    config = { get: jest.fn().mockReturnValue(undefined) };
    accounts = {
      getActiveCredential: jest.fn().mockResolvedValue(null),
      getCredentialById: jest.fn().mockResolvedValue(null),
    };
    service = new AgentService(
      {} as unknown as PrismaService,
      {} as unknown as CryptoService,
      config as unknown as ConfigService,
      accounts as unknown as ClaudeAccountService,
    );
    // 원본 process.env 오염 방지: buildEnv는 {...process.env} 복사본을 반환
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  });

  it("활성 계정의 oat 토큰 → CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY 제거", async () => {
    accounts.getActiveCredential.mockResolvedValue(
      tokenAccount("acc-active", "sk-ant-oat01-ACTIVE"),
    );
    const { env } = await buildEnv("u1", null);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-ACTIVE");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("활성 계정 없으면 .env ANTHROPIC_OAUTH_TOKEN 폴백", async () => {
    accounts.getActiveCredential.mockResolvedValue(null);
    config.get.mockImplementation((k: string) =>
      k === "ANTHROPIC_OAUTH_TOKEN" ? "sk-ant-oat01-FALLBACK" : undefined,
    );
    const { env } = await buildEnv("u1", null);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-FALLBACK");
  });

  it("일반 API 키(sk-ant-api…)는 ANTHROPIC_API_KEY로, OAuth 제거", async () => {
    accounts.getActiveCredential.mockResolvedValue(
      tokenAccount("acc-active", "sk-ant-api03-KEY"),
    );
    const { env } = await buildEnv("u1", null);
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-api03-KEY");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it("토큰이 전혀 없으면 두 변수 모두 미설정", async () => {
    const { env } = await buildEnv(undefined, null);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  /**
   * claude-app 자신의 설정이 에이전트 서브프로세스로 새면, 에이전트가 clone
   * 프로젝트에서 서버를 띄울 때 그 값을 상속한다. dotenv는 이미 설정된 env를
   * 덮어쓰지 않으므로(override:false 기본) clone의 .env가 져서, 남의 프로젝트가
   * claude-app DB·포트·시크릿을 가리킨다.
   */
  it("claude-app 전용 env(DATABASE_URL·PORT·JWT_SECRET 등)는 넘기지 않는다", async () => {
    process.env.DATABASE_URL = "postgresql://claude-app-db";
    process.env.PORT = "6001";
    process.env.JWT_SECRET = "claude-app-secret";
    process.env.ENCRYPTION_KEY = "claude-app-key";
    process.env.ANTHROPIC_OAUTH_TOKEN = "sk-ant-oat01-HOST";
    try {
      const { env } = await buildEnv("u1", null);
      expect(env.DATABASE_URL).toBeUndefined();
      expect(env.PORT).toBeUndefined();
      expect(env.JWT_SECRET).toBeUndefined();
      expect(env.ENCRYPTION_KEY).toBeUndefined();
      // 자격증명도 호스트 값이 그대로 흘러가면 안 된다(계정 라우팅이 유일한 출처).
      expect(env.ANTHROPIC_OAUTH_TOKEN).toBeUndefined();
    } finally {
      delete process.env.DATABASE_URL;
      delete process.env.PORT;
      delete process.env.JWT_SECRET;
      delete process.env.ENCRYPTION_KEY;
      delete process.env.ANTHROPIC_OAUTH_TOKEN;
    }
  });

  it("OS·툴체인 env(PATH 등)는 그대로 상속한다", async () => {
    process.env.PATH = "/usr/bin";
    process.env.HTTPS_PROXY = "http://proxy:8080";
    try {
      const { env } = await buildEnv("u1", null);
      // 이게 빠지면 서브프로세스에서 node·git이 실행되지 않는다.
      expect(env.PATH).toBe("/usr/bin");
      // 사내 프록시 등 실행에 필요한 값은 계속 상속돼야 한다.
      expect(env.HTTPS_PROXY).toBe("http://proxy:8080");
    } finally {
      delete process.env.HTTPS_PROXY;
    }
  });

  /**
   * 화이트리스트 방식의 핵심: 목록에 없는 호스트 변수는 이름을 몰라도 차단된다.
   * 블랙리스트(envSchema 키 제거)로는 셸에 export된 임의 시크릿이 그대로 샜다.
   */
  it("화이트리스트에 없는 호스트 변수는 넘기지 않는다", async () => {
    process.env.GITHUB_PERSONAL_ACCESS_TOKEN = "ghp_SHELL";
    process.env.MY_COMPANY_DB_PASSWORD = "secret";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    try {
      const { env } = await buildEnv("u1", null);
      expect(env.GITHUB_PERSONAL_ACCESS_TOKEN).toBeUndefined();
      expect(env.MY_COMPANY_DB_PASSWORD).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    } finally {
      delete process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
      delete process.env.MY_COMPANY_DB_PASSWORD;
      delete process.env.AWS_SECRET_ACCESS_KEY;
    }
  });

  it("툴체인 경로 변수(NVM·pnpm·JAVA_HOME 등)는 상속한다", async () => {
    process.env.NVM_HOME = "C:/nvm";
    process.env.PNPM_HOME = "C:/pnpm";
    process.env.JAVA_HOME = "C:/java";
    try {
      const { env } = await buildEnv("u1", null);
      // 에이전트가 clone에서 node·pnpm·gradle을 실행하는 데 필요하다.
      expect(env.NVM_HOME).toBe("C:/nvm");
      expect(env.PNPM_HOME).toBe("C:/pnpm");
      expect(env.JAVA_HOME).toBe("C:/java");
    } finally {
      delete process.env.NVM_HOME;
      delete process.env.PNPM_HOME;
      delete process.env.JAVA_HOME;
    }
  });

  it("Linux 컨테이너(운영) 필수 변수를 상속한다", async () => {
    process.env.HOME = "/root";
    process.env.USER = "root";
    process.env.XDG_CONFIG_HOME = "/root/.config";
    process.env.NODE_EXTRA_CA_CERTS = "/etc/ssl/ca.pem";
    try {
      const { env } = await buildEnv("u1", null);
      // 운영은 node:22-slim 컨테이너 — 이 값들이 빠지면 CLI가 설정·인증서를 못 찾는다.
      expect(env.HOME).toBe("/root");
      expect(env.USER).toBe("root");
      expect(env.XDG_CONFIG_HOME).toBe("/root/.config");
      expect(env.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/ca.pem");
    } finally {
      delete process.env.USER;
      delete process.env.XDG_CONFIG_HOME;
      delete process.env.NODE_EXTRA_CA_CERTS;
    }
  });

  it("Windows 필수 변수는 대소문자가 달라도 상속한다", async () => {
    // Windows는 env 이름이 대소문자 무관이라 SystemRoot/SYSTEMROOT가 섞여 온다.
    // 이게 빠지면 서브프로세스의 node가 기동하지 못한다.
    process.env.SystemRoot = "C:/Windows";
    try {
      const { env } = await buildEnv("u1", null);
      expect(env.SystemRoot ?? env.SYSTEMROOT).toBe("C:/Windows");
    } finally {
      delete process.env.SystemRoot;
    }
  });

  it("gitToken은 GITHUB_TOKEN·GH_TOKEN으로 주입", async () => {
    const { env } = await buildEnv("u1", "ghp_TOKEN");
    expect(env.GITHUB_TOKEN).toBe("ghp_TOKEN");
    expect(env.GH_TOKEN).toBe("ghp_TOKEN");
  });

  it("프로젝트 gitToken이 없으면 호스트 GITHUB_TOKEN도 넘기지 않는다", async () => {
    process.env.GITHUB_TOKEN = "ghp_HOST";
    process.env.GH_TOKEN = "ghp_HOST";
    try {
      const { env } = await buildEnv("u1", null);
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.GH_TOKEN).toBeUndefined();
    } finally {
      delete process.env.GITHUB_TOKEN;
      delete process.env.GH_TOKEN;
    }
  });

  it("userId 없으면 계정 조회를 건너뛴다", async () => {
    await buildEnv(undefined, null);
    expect(accounts.getActiveCredential).not.toHaveBeenCalled();
  });

  it("프로젝트 지정 계정이 활성 계정보다 우선(소유자 id 함께 전달)", async () => {
    accounts.getCredentialById.mockResolvedValue(
      tokenAccount("acc-1", "sk-ant-oat01-PROJECT"),
    );
    accounts.getActiveCredential.mockResolvedValue(
      tokenAccount("acc-active", "sk-ant-oat01-ACTIVE"),
    );
    const { env } = await buildEnv("u1", null, "acc-1", "owner-1");
    // 소유권 재확인을 위해 기대 소유자(=프로젝트 owner) id도 함께 전달한다.
    expect(accounts.getCredentialById).toHaveBeenCalledWith("acc-1", "owner-1");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-PROJECT");
    // 지정 계정이 있으면 활성 계정은 조회조차 안 함
    expect(accounts.getActiveCredential).not.toHaveBeenCalled();
  });

  it("프로젝트 지정 계정 토큰이 없으면 활성 계정으로 폴백", async () => {
    accounts.getCredentialById.mockResolvedValue(null);
    accounts.getActiveCredential.mockResolvedValue(
      tokenAccount("acc-active", "sk-ant-oat01-ACTIVE"),
    );
    const { env } = await buildEnv("u1", null, "acc-gone");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-ACTIVE");
  });

  // 사용량 귀속: 실제 자격증명을 제공한 계정 id를 함께 반환한다("계정 없음" 버그 방지).
  it("지정 계정 토큰이 있으면 accountId=지정 계정", async () => {
    accounts.getCredentialById.mockResolvedValue(
      tokenAccount("acc-1", "sk-ant-oat01-PROJECT"),
    );
    const { accountId } = await buildEnv("u1", null, "acc-1");
    expect(accountId).toBe("acc-1");
  });

  it("활성 계정 폴백이면 accountId=활성 계정 id (프로젝트 계정 미지정이어도 귀속)", async () => {
    accounts.getActiveCredential.mockResolvedValue(
      tokenAccount("acc-active", "sk-ant-oat01-ACTIVE"),
    );
    const { accountId } = await buildEnv("u1", null);
    expect(accountId).toBe("acc-active");
  });

  it(".env 토큰 폴백이면 accountId=null(특정 계정에 귀속 불가)", async () => {
    config.get.mockImplementation((k: string) =>
      k === "ANTHROPIC_OAUTH_TOKEN" ? "sk-ant-oat01-FALLBACK" : undefined,
    );
    const { accountId } = await buildEnv("u1", null);
    expect(accountId).toBeNull();
  });

  describe("로컬 CLI 계정", () => {
    const localCli = (accountId: string) => ({
      accountId,
      credential: { kind: "local-cli" },
    });

    afterEach(() => {
      delete process.env.CLAUDE_CONFIG_DIR;
    });

    it("토큰 변수 없이 실행하고 사용량은 그 계정에 귀속한다", async () => {
      // .env 폴백 토큰이 있어도 섞이면 안 된다 — 로컬 로그인 대신 그 토큰으로 과금된다.
      setConfig({
        CLAUDE_LOCAL_CLI_ENABLED: true,
        ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat01-FALLBACK",
      });
      accounts.getActiveCredential.mockResolvedValue(localCli("acc-cli"));
      const { env, accountId } = await buildEnv("u1", null);
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(accountId).toBe("acc-cli");
    });

    it("로그인 정보 위치(HOME·CLAUDE_CONFIG_DIR)를 넘긴다", async () => {
      setConfig({ CLAUDE_LOCAL_CLI_ENABLED: true });
      process.env.CLAUDE_CONFIG_DIR = "/srv/claude-config";
      accounts.getActiveCredential.mockResolvedValue(localCli("acc-cli"));
      const { env } = await buildEnv("u1", null);
      expect(env.CLAUDE_CONFIG_DIR).toBe("/srv/claude-config");
      expect(env.HOME).toBe(process.env.HOME);
    });

    it("토큰 계정 실행에는 CLAUDE_CONFIG_DIR를 넘기지 않는다", async () => {
      process.env.CLAUDE_CONFIG_DIR = "/srv/claude-config";
      accounts.getActiveCredential.mockResolvedValue(
        tokenAccount("acc-active", "sk-ant-oat01-ACTIVE"),
      );
      const { env } = await buildEnv("u1", null);
      expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    });

    it("서버 스위치가 꺼져 있으면 실행을 거부한다", async () => {
      setConfig({ CLAUDE_LOCAL_CLI_ENABLED: false });
      accounts.getActiveCredential.mockResolvedValue(localCli("acc-cli"));
      const r = await buildEnvResult("u1", null);
      expect(r.ok).toBe(false);
    });

    it("스위치가 꺼진 지정 계정은 다른 자격증명으로 넘어가지 않는다", async () => {
      // 프로젝트가 로컬 CLI 계정을 지정했는데 꺼져 있다. 활성 토큰 계정이나
      // .env 토큰으로 조용히 실행하면 사용자가 고르지 않은 구독이 과금된다.
      setConfig({
        CLAUDE_LOCAL_CLI_ENABLED: false,
        ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat01-FALLBACK",
      });
      accounts.getCredentialById.mockResolvedValue(localCli("acc-cli"));
      accounts.getActiveCredential.mockResolvedValue(
        tokenAccount("acc-active", "sk-ant-oat01-ACTIVE"),
      );
      const r = await buildEnvResult("u1", null, "acc-cli", "u1");
      expect(r.ok).toBe(false);
    });
  });
});

/**
 * 로컬 CLI 스위치와 CLAUDE_CLI_PATH가 실제 실행(run·runStream)에 닿는지.
 * SDK query()는 목이다 — 넘겨받은 옵션과 호출 여부로 판단한다.
 */
describe("AgentService — 로컬 CLI 실행·CLI 경로", () => {
  let sdkQuery: jest.Mock;
  let configValues: Record<string, unknown>;
  let activeCredential: unknown;

  function makeService() {
    const prisma = {
      project: {
        findUnique: jest.fn().mockResolvedValue({
          id: "p1",
          gitTokenEnc: null,
          claudeAccountId: null,
          ownerId: "u1",
        }),
      },
      projectMcpServer: { findMany: jest.fn().mockResolvedValue([]) },
      projectSkill: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return new AgentService(
      prisma as unknown as PrismaService,
      { decryptOptional: () => null } as unknown as CryptoService,
      {
        get: jest.fn((k: string) => configValues[k]),
      } as unknown as ConfigService,
      {
        getModelConfig: jest.fn().mockResolvedValue({
          model: "haiku",
          effort: null,
          effortSupported: true,
        }),
        getActiveCredential: jest.fn().mockResolvedValue(activeCredential),
        getCredentialById: jest.fn().mockResolvedValue(null),
      } as unknown as ClaudeAccountService,
    );
  }

  beforeEach(async () => {
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    sdkQuery = sdk.query;
    sdkQuery.mockReset();
    sdkQuery.mockImplementation(() =>
      Object.assign(
        (async function* () {
          yield { type: "system", subtype: "init", session_id: "s1" };
          yield { type: "result", subtype: "success", result: "OK" };
        })(),
        { interrupt: jest.fn(), setModel: jest.fn() },
      ),
    );
    configValues = {};
    activeCredential = { accountId: "acc-cli", credential: { kind: "local-cli" } };
  });

  it("스위치가 꺼지면 run은 SDK를 띄우지 않고 오류로 끝난다", async () => {
    configValues = { CLAUDE_LOCAL_CLI_ENABLED: false };
    const res = await makeService().run("p1", {
      prompt: "hi",
      userId: "u1",
      cwd: "/wt",
    });
    expect(res.status).toBe("error");
    expect(res.error).toContain("CLAUDE_LOCAL_CLI_ENABLED");
    expect(sdkQuery).not.toHaveBeenCalled();
  });

  it("스위치가 꺼지면 runStream은 SDK를 띄우지 않고 error 이벤트를 낸다", async () => {
    configValues = { CLAUDE_LOCAL_CLI_ENABLED: false };
    const events: AgentStreamEvent[] = [];
    await makeService().runStream(
      "p1",
      { prompt: "hi", userId: "u1", cwd: "/wt" },
      (e) => events.push(e),
    );
    expect(events.map((e) => e.type)).toEqual(["error"]);
    expect(sdkQuery).not.toHaveBeenCalled();
  });

  it("스위치가 켜지면 토큰 없이 실행하고 결과를 그 계정에 귀속한다", async () => {
    configValues = { CLAUDE_LOCAL_CLI_ENABLED: true };
    const res = await makeService().run("p1", {
      prompt: "hi",
      userId: "u1",
      cwd: "/wt",
    });
    expect(res).toMatchObject({ status: "ok", accountId: "acc-cli" });
    const { env } = sdkQuery.mock.calls[0][0].options;
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("CLAUDE_CLI_PATH가 있으면 run·runStream 모두 그 실행 파일을 쓴다", async () => {
    configValues = {
      CLAUDE_LOCAL_CLI_ENABLED: true,
      CLAUDE_CLI_PATH: "/opt/claude/bin/claude",
    };
    const service = makeService();
    await service.run("p1", { prompt: "hi", userId: "u1", cwd: "/wt" });
    await service.runStream(
      "p1",
      { prompt: "hi", userId: "u1", cwd: "/wt" },
      () => {},
    );
    expect(sdkQuery).toHaveBeenCalledTimes(2);
    for (const [arg] of sdkQuery.mock.calls)
      expect(arg.options.pathToClaudeCodeExecutable).toBe(
        "/opt/claude/bin/claude",
      );
  });

  it("CLAUDE_CLI_PATH가 없으면 SDK 내장 CLI를 쓴다(옵션 생략)", async () => {
    // 토큰 계정 실행도 같은 규칙이다 — CLI 경로는 자격증명 종류와 무관하다.
    activeCredential = {
      accountId: "acc-1",
      credential: { kind: "token", token: "sk-ant-oat01-X" },
    };
    await makeService().run("p1", { prompt: "hi", userId: "u1", cwd: "/wt" });
    expect(sdkQuery.mock.calls[0][0].options).not.toHaveProperty(
      "pathToClaudeCodeExecutable",
    );
  });
});

/**
 * describeResultError: SDK 비성공 result 메시지 → 사람이 읽을 오류 문구.
 * 무의미한 폴백 대신 종료 사유(subtype·턴 수)를 남기는 게 핵심.
 */
describe("AgentService.describeResultError (오류 사유 해석)", () => {
  type Msg = {
    subtype?: string;
    errors?: string[];
    terminal_reason?: string;
    error?: string;
    num_turns?: number;
  };
  let service: AgentService;

  function describe_(m: Msg) {
    return (
      service as unknown as { describeResultError: (m: Msg) => string }
    ).describeResultError(m);
  }

  beforeEach(() => {
    service = new AgentService(
      {} as unknown as PrismaService,
      {} as unknown as CryptoService,
      { get: jest.fn() } as unknown as ConfigService,
      {} as unknown as ClaudeAccountService,
    );
  });

  // SDK가 실제로 주는 필드는 errors: string[]다(단수 error는 없음).
  it("errors[]가 있으면 그 내용을 사용한다", () => {
    expect(
      describe_({ errors: ["권한 거부됨"], subtype: "error_during_execution" }),
    ).toBe("권한 거부됨");
  });

  it("errors[]가 여러 건이면 모두 합친다", () => {
    expect(describe_({ errors: ["첫째 오류", "둘째 오류"] })).toBe(
      "첫째 오류; 둘째 오류",
    );
  });

  it("errors[]가 빈 문자열만이면 subtype 폴백으로 넘어간다", () => {
    // 빈 값을 그대로 반환해 오류 문구가 사라지는 것을 막는다.
    expect(describe_({ errors: ["", "  "], subtype: "error_max_turns" })).toContain(
      "최대 턴 수",
    );
  });

  it("단수 error도 방어적으로 지원", () => {
    expect(describe_({ error: "권한 거부됨", subtype: "whatever" })).toBe(
      "권한 거부됨",
    );
  });

  it("error_max_turns는 턴 수를 포함", () => {
    expect(describe_({ subtype: "error_max_turns", num_turns: 20 })).toContain(
      "20턴",
    );
  });

  it("error_max_budget_usd는 예산 상한을 알린다", () => {
    expect(describe_({ subtype: "error_max_budget_usd" })).toContain("예산 상한");
  });

  it("error_max_structured_output_retries는 재시도 한도를 알린다", () => {
    expect(describe_({ subtype: "error_max_structured_output_retries" })).toContain(
      "재시도 한도",
    );
  });

  it("terminal_reason이 있으면 사유를 덧붙인다", () => {
    const out = describe_({
      subtype: "error_during_execution",
      terminal_reason: "prompt_too_long",
    });
    expect(out).toContain("prompt_too_long");
  });

  it("errors[]가 있으면 terminal_reason보다 우선(실제 내용이 더 유용)", () => {
    expect(
      describe_({ errors: ["구체적 오류"], terminal_reason: "api_error" }),
    ).toBe("구체적 오류");
  });

  it("알 수 없는 subtype은 문구에 그대로 노출", () => {
    expect(describe_({ subtype: "error_weird" })).toContain("error_weird");
  });

  it("subtype·errors 모두 없으면 unknown으로 표기", () => {
    expect(describe_({})).toContain("unknown");
  });
});

/**
 * parseUsage: SDK result 메시지 → AgentUsage. total_cost_usd/usage(snake)/modelUsage(camel).
 */
describe("AgentService.parseUsage (사용량 추출)", () => {
  type Msg = Record<string, unknown>;
  let service: AgentService;

  function parse(m: Msg) {
    return (
      service as unknown as {
        parseUsage: (m: Msg) => unknown;
      }
    ).parseUsage(m);
  }

  beforeEach(() => {
    service = new AgentService(
      {} as unknown as PrismaService,
      {} as unknown as CryptoService,
      { get: jest.fn() } as unknown as ConfigService,
      {} as unknown as ClaudeAccountService,
    );
  });

  it("total_cost_usd·토큰·모델을 추출한다", () => {
    const u = parse({
      total_cost_usd: 0.0123,
      num_turns: 4,
      duration_ms: 5000,
      usage: {
        input_tokens: 100,
        output_tokens: 200,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: 10,
      },
      modelUsage: { "claude-opus-4-8": { costUSD: 0.0123 } },
    }) as Record<string, unknown>;
    expect(u).toMatchObject({
      costUsd: 0.0123,
      inputTokens: 100,
      outputTokens: 200,
      cacheReadTokens: 50,
      cacheCreationTokens: 10,
      model: "claude-opus-4-8",
      durationMs: 5000,
      numTurns: 4,
    });
  });

  it("사용량 정보가 전혀 없으면 undefined", () => {
    expect(parse({ subtype: "success", result: "hi" })).toBeUndefined();
  });

  it("modelUsage에 여러 모델이면 costUSD가 가장 큰 것을 대표 모델로", () => {
    const u = parse({
      total_cost_usd: 0.5,
      usage: { input_tokens: 1 },
      modelUsage: {
        "claude-haiku": { costUSD: 0.1 },
        "claude-opus": { costUSD: 0.4 },
      },
    }) as Record<string, unknown>;
    expect(u.model).toBe("claude-opus");
  });
});

/**
 * 모델·effort 해석. effort 미지원 모델(Haiku)에 전역 기본 effort가 흘러드는 것과,
 * 부모 env에 남은 CLAUDE_CODE_EFFORT_LEVEL이 상속되는 것을 막는지 확인한다.
 * effort 자체는 SDK Options.effort로 전달되고, env 키는 지워져야 한다.
 */
describe("AgentService.resolveModel / clearEffortEnv", () => {
  let service: AgentService;
  let config: { get: jest.Mock };
  let accounts: { getModelConfig: jest.Mock };

  type ResolveModel = (
    userId: string | undefined,
    claudeAccountId?: string | null,
  ) => Promise<{ model: string; effort: string | null }>;

  const resolveModel = (userId?: string) =>
    (service as unknown as { resolveModel: ResolveModel }).resolveModel(userId);

  const clearEffortEnv = (env: Record<string, string | undefined>) =>
    (
      service as unknown as {
        clearEffortEnv: (e: Record<string, string | undefined>) => void;
      }
    ).clearEffortEnv(env);

  beforeEach(() => {
    config = {
      get: jest.fn().mockImplementation((k: string) => {
        if (k === "ANTHROPIC_MODEL") return "claude-opus-5";
        if (k === "ANTHROPIC_EFFORT") return "high";
        return undefined;
      }),
    };
    accounts = { getModelConfig: jest.fn() };
    service = new AgentService(
      {} as unknown as PrismaService,
      {} as unknown as CryptoService,
      config as unknown as ConfigService,
      accounts as unknown as ClaudeAccountService,
    );
  });

  it("effort 미지원 모델이면 env 전역 기본으로도 폴백하지 않는다", async () => {
    accounts.getModelConfig.mockResolvedValue({
      model: "claude-haiku-4-5",
      effort: null,
      effortSupported: false,
    });
    expect(await resolveModel("u1")).toEqual({
      model: "claude-haiku-4-5",
      effort: null,
    });
  });

  it("계정 지정이 없으면 env 기본 모델·effort를 쓴다", async () => {
    accounts.getModelConfig.mockResolvedValue({
      model: null,
      effort: null,
      effortSupported: true,
    });
    expect(await resolveModel("u1")).toEqual({
      model: "claude-opus-5",
      effort: "high",
    });
  });

  it("계정·env 모두 지정이 없으면 계열 별칭 opus(최신 Opus)를 쓴다", async () => {
    config.get.mockImplementation(() => undefined);
    accounts.getModelConfig.mockResolvedValue({
      model: null,
      effort: null,
      effortSupported: true,
    });
    expect((await resolveModel("u1")).model).toBe("opus");
  });

  it("xhigh/max도 그대로 해석한다(env 우회는 이 값을 버렸음)", async () => {
    accounts.getModelConfig.mockResolvedValue({
      model: "claude-opus-5",
      effort: "xhigh",
      effortSupported: true,
    });
    expect((await resolveModel("u1")).effort).toBe("xhigh");
  });

  it("부모 env에 상속된 CLAUDE_CODE_EFFORT_LEVEL은 항상 지운다", () => {
    // effort는 Options.effort로 전달되므로 env 키가 남아 있으면 충돌 소지가 있다.
    const env: Record<string, string | undefined> = {
      CLAUDE_CODE_EFFORT_LEVEL: "max",
    };
    clearEffortEnv(env);
    expect("CLAUDE_CODE_EFFORT_LEVEL" in env).toBe(false);
  });
});

/**
 * transferSession: CLI 세션은 작업 디렉터리별로 저장되므로, 이슈 worktree에서
 * 만든 세션을 채팅 cwd로 옮겨야 resume이 된다. 실제 파일을 다루므로 HOME을
 * 임시 디렉터리로 돌려 실 사용자 ~/.claude를 건드리지 않는다.
 */
describe("AgentService.transferSession (세션 이관)", () => {
  const os = require("node:os") as typeof import("node:os");
  const fsp = require("node:fs").promises as typeof import("node:fs").promises;
  const nodePath = require("node:path") as typeof import("node:path");

  let service: AgentService;
  let home: string;
  let homeSpy: jest.SpyInstance;

  /** cwd → CLI 세션 디렉터리(구분자를 -로 바꾼 인코딩). */
  const sessionDir = (cwd: string) =>
    nodePath.join(
      home,
      ".claude",
      "projects",
      nodePath.resolve(cwd).replace(/[\\/:]/g, "-"),
    );

  beforeEach(async () => {
    home = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "agent-session-"));
    homeSpy = jest.spyOn(os, "homedir").mockReturnValue(home);
    service = new AgentService(
      {} as unknown as PrismaService,
      {} as unknown as CryptoService,
      { get: jest.fn().mockReturnValue(undefined) } as unknown as ConfigService,
      {} as unknown as ClaudeAccountService,
    );
  });

  afterEach(async () => {
    homeSpy.mockRestore();
    await fsp.rm(home, { recursive: true, force: true });
  });

  const fromCwd = nodePath.join("E:", "wt", "issue-1");
  const toCwd = nodePath.join("E:", "repos", "p1");

  async function seedSession(id: string, body = '{"type":"user"}') {
    const dir = sessionDir(fromCwd);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(nodePath.join(dir, `${id}.jsonl`), body);
  }

  it("원본 세션을 대상 cwd 디렉터리로 복사한다", async () => {
    await seedSession("sess-1", '{"hello":1}');
    const ok = await service.transferSession("sess-1", fromCwd, toCwd);
    expect(ok).toBe(true);
    const copied = await fsp.readFile(
      nodePath.join(sessionDir(toCwd), "sess-1.jsonl"),
      "utf8",
    );
    expect(copied).toBe('{"hello":1}');
  });

  it("원본이 없으면 false(맥락 없이 새 세션으로 시작)", async () => {
    const ok = await service.transferSession("없음", fromCwd, toCwd);
    expect(ok).toBe(false);
  });

  it("대상에 이미 있으면 덮어쓰지 않는다(진행된 대화 보호)", async () => {
    await seedSession("sess-1", '{"old":true}');
    const destDir = sessionDir(toCwd);
    await fsp.mkdir(destDir, { recursive: true });
    await fsp.writeFile(nodePath.join(destDir, "sess-1.jsonl"), '{"new":true}');

    const ok = await service.transferSession("sess-1", fromCwd, toCwd);
    expect(ok).toBe(true);
    const kept = await fsp.readFile(
      nodePath.join(destDir, "sess-1.jsonl"),
      "utf8",
    );
    expect(kept).toBe('{"new":true}');
  });

  it("같은 디렉터리면 복사 없이 true", async () => {
    const ok = await service.transferSession("sess-1", toCwd, toCwd);
    expect(ok).toBe(true);
  });
});

/**
 * onQuery(제어 핸들 전달) 검증. SDK는 런타임 동적 import이므로 모듈을 목으로 바꿔
 * query()가 제어 메서드를 가진 async generator를 반환하게 만든다.
 */
jest.mock(
  "@anthropic-ai/claude-agent-sdk",
  () => ({ query: jest.fn() }),
  { virtual: true },
);

describe("AgentService.runStream — Query 제어 핸들", () => {
  let service: AgentService;
  let prisma: { project: { findUnique: jest.Mock } };
  let interrupt: jest.Mock;
  let setModel: jest.Mock;

  /** 제어 메서드를 가진 가짜 Query. 이벤트를 하나도 안 내고 result로 끝낸다. */
  function fakeQuery() {
    async function* gen() {
      yield { type: "system", subtype: "init", session_id: "sdk-1" };
      yield { type: "result", subtype: "success", result: "완료" };
    }
    return Object.assign(gen(), {
      interrupt,
      setModel,
      supportedCommands: jest.fn().mockResolvedValue([{ name: "clear" }]),
      getContextUsage: jest.fn().mockResolvedValue({ percentage: 12 }),
    });
  }

  beforeEach(async () => {
    interrupt = jest.fn().mockResolvedValue(undefined);
    setModel = jest.fn().mockResolvedValue(undefined);

    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    // 호출 이력까지 비운다 — 테스트가 calls[0]/calls[1]로 인자를 검증하므로
    // 앞 테스트의 호출이 남아 있으면 엉뚱한 호출을 보게 된다.
    sdk.query.mockReset();
    sdk.query.mockImplementation(() => fakeQuery());

    prisma = {
      project: {
        findUnique: jest.fn().mockResolvedValue({
          id: "p1",
          gitTokenEnc: null,
          claudeAccountId: null,
          ownerId: "u1",
        }),
      },
    };
    service = new AgentService(
      prisma as unknown as PrismaService,
      { decryptOptional: () => null } as unknown as CryptoService,
      { get: jest.fn().mockReturnValue(undefined) } as unknown as ConfigService,
      {
        getModelConfig: jest.fn().mockResolvedValue({
          model: "claude-opus-5",
          effort: null,
          effortSupported: false,
        }),
        getActiveCredential: jest.fn().mockResolvedValue(null),
        getCredentialById: jest.fn().mockResolvedValue(null),
      } as unknown as ClaudeAccountService,
    );
    // 프로젝트에 연결된 MCP·스킬 조회는 이 테스트 범위 밖 — 빈 배열로 고정.
    (prisma as unknown as Record<string, unknown>).projectMcpServer = {
      findMany: jest.fn().mockResolvedValue([]),
    };
    (prisma as unknown as Record<string, unknown>).projectSkill = {
      findMany: jest.fn().mockResolvedValue([]),
    };
  });

  it("스트림이 열리면 제어 핸들을 넘긴다", async () => {
    const handles: unknown[] = [];
    await service.runStream(
      "p1",
      { prompt: "hi", cwd: "/wt", onQuery: (c) => handles.push(c) },
      () => {},
    );
    expect(handles).toHaveLength(1);
  });

  it("넘겨준 핸들의 interrupt/setModel이 SDK Query로 연결된다", async () => {
    let control: import("./agent.service").AgentControl | undefined;
    await service.runStream(
      "p1",
      { prompt: "hi", cwd: "/wt", onQuery: (c) => (control = c) },
      () => {},
    );
    await control!.interrupt();
    await control!.setModel("claude-sonnet-5");
    expect(interrupt).toHaveBeenCalled();
    expect(setModel).toHaveBeenCalledWith("claude-sonnet-5");
    await expect(control!.supportedCommands()).resolves.toEqual([
      { name: "clear" },
    ]);
  });

  it("onQuery 미지정이어도 정상 동작한다(선택 옵션)", async () => {
    const events: string[] = [];
    await service.runStream("p1", { prompt: "hi", cwd: "/wt" }, (e) =>
      events.push(e.type),
    );
    expect(events).toContain("done");
  });

  /**
   * 회귀: executeStream이 opts.images를 무시해 채팅 첨부 이미지가 조용히
   * 버려졌다(문자열 prompt만 SDK로 넘겼다). 이슈 경로(execute)는 정상이었기에
   * 스트리밍 경로만 이미지를 잃었다.
   */
  it("이미지가 있으면 멀티모달 블록으로 SDK에 전달한다", async () => {
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    await service.runStream(
      "p1",
      {
        prompt: "이 스크린샷 봐줘",
        cwd: "/wt",
        images: [{ data: "BASE64DATA", mediaType: "image/png" }],
      },
      () => {},
    );

    // prompt는 문자열이 아니라 AsyncIterable이어야 한다.
    const { prompt } = sdk.query.mock.calls[0][0];
    expect(typeof prompt).not.toBe("string");
    const messages = [];
    for await (const msg of prompt as AsyncIterable<unknown>) messages.push(msg);
    expect(messages).toHaveLength(1);
    const content = (
      messages[0] as { message: { content: Array<Record<string, unknown>> } }
    ).message.content;
    expect(content[0]).toEqual({ type: "text", text: "이 스크린샷 봐줘" });
    expect(content[1]).toEqual({
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: "BASE64DATA",
      },
    });
  });

  it("이미지가 없으면 prompt는 문자열 그대로 넘긴다", async () => {
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    await service.runStream("p1", { prompt: "hi", cwd: "/wt" }, () => {});
    expect(sdk.query.mock.calls[0][0].prompt).toBe("hi");
  });

  /**
   * 회귀: makePrompt가 만드는 제너레이터는 1회용이라, resume 폴백 재시도에서
   * 재사용하면 빈 프롬프트로 나간다. runOnce 안에서 매번 새로 만들어야 한다.
   */
  it("resume 실패 후 재시도에도 이미지가 살아있다", async () => {
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    // 1회차(resume): init 직후 죽는다 → 내용 없이 종료되어 폴백 대상.
    sdk.query.mockImplementationOnce(() =>
      Object.assign(
        (async function* () {
          throw new Error("resume 실패");
        })(),
        { interrupt, setModel },
      ),
    );

    const events: AgentStreamEvent[] = [];
    await service.runStream(
      "p1",
      {
        prompt: "이거 봐줘",
        cwd: "/wt",
        resume: "죽은세션",
        images: [{ data: "IMG", mediaType: "image/png" }],
      },
      (e) => events.push(e),
    );

    // 2회차(새 세션)의 prompt에도 이미지가 실려 있어야 한다.
    expect(sdk.query).toHaveBeenCalledTimes(2);
    const retryPrompt = sdk.query.mock.calls[1][0].prompt;
    expect(typeof retryPrompt).not.toBe("string");
    const messages = [];
    for await (const msg of retryPrompt as AsyncIterable<unknown>)
      messages.push(msg);
    const content = (
      messages[0] as { message: { content: Array<Record<string, unknown>> } }
    ).message.content;
    expect(content).toHaveLength(2);
    expect(content[1]).toMatchObject({ type: "image" });
    // 재시도는 resume 없이 새 세션으로 간다.
    expect(sdk.query.mock.calls[1][0].options.resume).toBeUndefined();
  });

  it("resume 실패 시 맥락 소실을 session_reset으로 알린다", async () => {
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    sdk.query.mockImplementationOnce(() =>
      Object.assign(
        (async function* () {
          throw new Error("resume 실패");
        })(),
        { interrupt, setModel },
      ),
    );

    const events: AgentStreamEvent[] = [];
    await service.runStream(
      "p1",
      { prompt: "hi", cwd: "/wt", resume: "죽은세션" },
      (e) => events.push(e),
    );

    const reset = events.find((e) => e.type === "session_reset");
    expect(reset).toBeDefined();
    // 폴백이 성공했으므로 대화는 계속된다.
    expect(events.some((e) => e.type === "done")).toBe(true);
  });

  it("턴이 끝나면 컨텍스트 사용량을 방출한다", async () => {
    const events: AgentStreamEvent[] = [];
    await service.runStream("p1", { prompt: "hi", cwd: "/wt" }, (e) =>
      events.push(e),
    );
    // fakeQuery의 getContextUsage는 { percentage: 12 }만 준다 —
    // usedTokens가 없으므로 형태 검증에 걸려 방출되지 않아야 한다.
    expect(events.some((e) => e.type === "context_usage")).toBe(false);
  });

  it("컨텍스트 사용량 형태가 온전하면 방출한다", async () => {
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    sdk.query.mockImplementationOnce(() =>
      Object.assign(
        (async function* () {
          yield { type: "system", subtype: "init", session_id: "sdk-1" };
          yield { type: "result", subtype: "success", result: "완료" };
        })(),
        {
          interrupt,
          setModel,
          getContextUsage: jest
            .fn()
            .mockResolvedValue({ usedTokens: 41000, percentage: 21 }),
        },
      ),
    );

    const events: AgentStreamEvent[] = [];
    await service.runStream("p1", { prompt: "hi", cwd: "/wt" }, (e) =>
      events.push(e),
    );
    expect(events).toContainEqual({
      type: "context_usage",
      usedTokens: 41000,
      percentage: 21,
    });
  });
});

/**
 * 회귀: 지워진 세션(CLI가 정리한 트랜스크립트)을 resume하면 SDK는 서브프로세스를
 * 죽이는 대신 오류 result("No conversation found …")를 먼저 내고 그 뒤에 throw한다.
 * result를 받자마자 오류로 끝내 새 세션 폴백이 돌지 않았고, 사용자는 답 대신
 * 그 오류 문구를 봤다.
 */
describe("AgentService — 없는 세션 resume 폴백", () => {
  const MISSING = "No conversation found with session ID: 죽은세션";
  let service: AgentService;
  let sdkQuery: jest.Mock;

  /** SDK 메시지를 차례로 내고, thrown이 있으면 마지막에 던지는 가짜 Query. */
  function fakeQuery(seq: unknown[], thrown?: string) {
    async function* gen() {
      for (const m of seq) yield m;
      if (thrown) throw new Error(thrown);
    }
    return Object.assign(gen(), {
      interrupt: jest.fn(),
      setModel: jest.fn(),
      getContextUsage: jest.fn().mockResolvedValue(null),
    });
  }

  /** 실제 SDK(0.3.x)가 비성공 result를 낸 뒤 던지는 순서를 그대로 흉내 낸다. */
  const failing = (error: string, before: unknown[] = []) =>
    fakeQuery(
      [
        ...before,
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: [error],
        },
      ],
      `Claude Code returned an error result: ${error}`,
    );
  const started = { type: "system", subtype: "init", session_id: "살아있는세션" };
  const partialAnswer = [
    started,
    {
      type: "assistant",
      message: { id: "m1", content: [{ type: "text", text: "부분 답변" }] },
    },
  ];

  beforeEach(async () => {
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    sdkQuery = sdk.query;
    sdkQuery.mockReset();
    // 폴백 재시도(새 세션)는 정상 응답한다.
    sdkQuery.mockImplementation(() =>
      fakeQuery([
        { type: "system", subtype: "init", session_id: "새세션" },
        { type: "result", subtype: "success", result: "새 답변" },
      ]),
    );
    const prisma = {
      project: {
        findUnique: jest.fn().mockResolvedValue({
          id: "p1",
          gitTokenEnc: null,
          claudeAccountId: null,
          ownerId: "u1",
        }),
      },
      projectMcpServer: { findMany: jest.fn().mockResolvedValue([]) },
      projectSkill: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new AgentService(
      prisma as unknown as PrismaService,
      { decryptOptional: () => null } as unknown as CryptoService,
      { get: jest.fn().mockReturnValue(undefined) } as unknown as ConfigService,
      {
        getModelConfig: jest.fn().mockResolvedValue({
          model: "haiku",
          effort: null,
          effortSupported: false,
        }),
        getActiveCredential: jest.fn().mockResolvedValue(null),
        getCredentialById: jest.fn().mockResolvedValue(null),
      } as unknown as ClaudeAccountService,
    );
  });

  // 뒤 describe들은 query 목을 비우지 않고 calls[0]을 읽는다 — 호출 이력을 남기지 않는다.
  afterEach(() => sdkQuery.mockReset());

  it("runStream: 새 세션으로 재시도해 답변하고 맥락 소실을 알린다", async () => {
    sdkQuery.mockImplementationOnce(() => failing(MISSING));

    const events: AgentStreamEvent[] = [];
    await service.runStream(
      "p1",
      { prompt: "hi", cwd: "/wt", resume: "죽은세션" },
      (e) => events.push(e),
    );

    expect(sdkQuery).toHaveBeenCalledTimes(2);
    expect(sdkQuery.mock.calls[0][0].options.resume).toBe("죽은세션");
    expect(sdkQuery.mock.calls[1][0].options.resume).toBeUndefined();
    expect(events.map((e) => e.type)).toEqual([
      "session_reset",
      "session",
      "done",
    ]);
    // 채팅은 session 이벤트의 id를 다음 resume용으로 저장한다.
    expect(events[1]).toEqual({ type: "session", sessionId: "새세션" });
    expect(events[2]).toMatchObject({ text: "새 답변", sessionId: "새세션" });
  });

  it("run: 새 세션으로 재시도해 성공 결과를 돌려준다", async () => {
    sdkQuery.mockImplementationOnce(() => failing(MISSING));

    const res = await service.run("p1", {
      prompt: "hi",
      cwd: "/wt",
      resume: "죽은세션",
    });

    expect(sdkQuery).toHaveBeenCalledTimes(2);
    expect(sdkQuery.mock.calls[1][0].options.resume).toBeUndefined();
    expect(res).toMatchObject({
      status: "ok",
      text: "새 답변",
      sessionId: "새세션",
    });
  });

  // 재시도하면 안 되는 경우: 이미 내용을 받았거나(중복 답변), resume한 세션이 시작된 뒤
  // 끝났거나(사용자 중단 — 새 세션으로 다시 돌리면 맥락을 잃는다), resume이 없었다.
  const noRetry = [
    ["내용을 받은 뒤의 오류", "살아있는세션", partialAnswer],
    ["세션이 시작된 뒤 내용 전의 오류(중단 등)", "살아있는세션", [started]],
    ["resume 없는 실행의 오류", undefined, []],
  ] as const;

  it.each(noRetry)(
    "runStream: %s는 재시도 없이 오류로 끝난다",
    async (_name, resume, before) => {
      sdkQuery.mockImplementationOnce(() => failing("API 오류", [...before]));

      const events: AgentStreamEvent[] = [];
      await service.runStream("p1", { prompt: "hi", cwd: "/wt", resume }, (e) =>
        events.push(e),
      );

      expect(sdkQuery).toHaveBeenCalledTimes(1);
      expect(events.some((e) => e.type === "session_reset")).toBe(false);
      expect(events[events.length - 1]).toMatchObject({
        type: "error",
        error: "API 오류",
      });
    },
  );

  it.each(noRetry)(
    "run: %s는 재시도 없이 오류로 끝난다",
    async (_name, resume, before) => {
      sdkQuery.mockImplementationOnce(() => failing("API 오류", [...before]));

      const res = await service.run("p1", { prompt: "hi", cwd: "/wt", resume });

      expect(sdkQuery).toHaveBeenCalledTimes(1);
      expect(res).toMatchObject({ status: "error", error: "API 오류" });
    },
  );
});

describe("AgentService.runStream — 진행 이벤트 방출", () => {
  let service: AgentService;
  let messages: unknown[];

  /** SDK 메시지 시퀀스를 그대로 흘려보내는 가짜 Query. */
  function fakeQueryFrom(seq: unknown[]) {
    async function* gen() {
      for (const m of seq) yield m;
    }
    return Object.assign(gen(), {
      interrupt: jest.fn(),
      setModel: jest.fn(),
      supportedCommands: jest.fn(),
      getContextUsage: jest.fn(),
    });
  }

  beforeEach(async () => {
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    sdk.query.mockImplementation(() => fakeQueryFrom(messages));

    const prisma = {
      project: {
        findUnique: jest.fn().mockResolvedValue({
          id: "p1",
          gitTokenEnc: null,
          claudeAccountId: null,
          ownerId: "u1",
        }),
      },
      projectMcpServer: { findMany: jest.fn().mockResolvedValue([]) },
      projectSkill: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new AgentService(
      prisma as unknown as PrismaService,
      { decryptOptional: () => null } as unknown as CryptoService,
      { get: jest.fn().mockReturnValue(undefined) } as unknown as ConfigService,
      {
        getModelConfig: jest.fn().mockResolvedValue({
          model: "claude-opus-5",
          effort: null,
          effortSupported: false,
        }),
        getActiveCredential: jest.fn().mockResolvedValue(null),
        getCredentialById: jest.fn().mockResolvedValue(null),
      } as unknown as ClaudeAccountService,
    );
  });

  async function collect() {
    const out: AgentStreamEvent[] = [];
    await service.runStream("p1", { prompt: "hi", cwd: "/wt" }, (e) =>
      out.push(e),
    );
    return out;
  }

  it("tool_progress를 경과 초와 함께 방출한다", async () => {
    messages = [
      {
        type: "tool_progress",
        tool_use_id: "tu_1",
        elapsed_time_seconds: 12.7,
        parent_tool_use_id: null,
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    expect(events).toEqual(
      expect.arrayContaining([
        { type: "tool_progress", id: "tu_1", elapsedSeconds: 12.7 },
      ]),
    );
  });

  it("서브에이전트 내부 도구의 진행은 건너뛴다(대응 파트가 없음)", async () => {
    messages = [
      {
        type: "tool_progress",
        tool_use_id: "tu_child",
        elapsed_time_seconds: 5,
        parent_tool_use_id: "tu_parent",
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    expect(events.some((e) => e.type === "tool_progress")).toBe(false);
  });

  it("thinking_tokens를 방출한다", async () => {
    messages = [
      {
        type: "system",
        subtype: "thinking_tokens",
        estimated_tokens: 2048,
        estimated_tokens_delta: 128,
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    expect(events).toEqual(
      expect.arrayContaining([{ type: "thinking_tokens", tokens: 2048 }]),
    );
  });

  it("진행 이벤트만 온 뒤 result 없이 끝나면 중단으로 처리한다(내용으로 오인 금지)", async () => {
    // sawContent를 올리지 않아야 resume 폴백 판단이 깨지지 않는다.
    messages = [
      {
        type: "tool_progress",
        tool_use_id: "tu_1",
        elapsed_time_seconds: 1,
        parent_tool_use_id: null,
      },
    ];
    const events = await collect();
    expect(events.at(-1)?.type).toBe("error");
  });
});

describe("AgentService.runStream — 서브에이전트(Task) 이벤트", () => {
  let service: AgentService;
  let messages: unknown[];

  function fakeQueryFrom(seq: unknown[]) {
    async function* gen() {
      for (const m of seq) yield m;
    }
    return Object.assign(gen(), {
      interrupt: jest.fn(),
      setModel: jest.fn(),
      supportedCommands: jest.fn(),
      getContextUsage: jest.fn(),
    });
  }

  beforeEach(async () => {
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    sdk.query.mockImplementation(() => fakeQueryFrom(messages));

    const prisma = {
      project: {
        findUnique: jest.fn().mockResolvedValue({
          id: "p1",
          gitTokenEnc: null,
          claudeAccountId: null,
          ownerId: "u1",
        }),
      },
      projectMcpServer: { findMany: jest.fn().mockResolvedValue([]) },
      projectSkill: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new AgentService(
      prisma as unknown as PrismaService,
      { decryptOptional: () => null } as unknown as CryptoService,
      { get: jest.fn().mockReturnValue(undefined) } as unknown as ConfigService,
      {
        getModelConfig: jest.fn().mockResolvedValue({
          model: "claude-opus-5",
          effort: null,
          effortSupported: false,
        }),
        getActiveCredential: jest.fn().mockResolvedValue(null),
        getCredentialById: jest.fn().mockResolvedValue(null),
      } as unknown as ClaudeAccountService,
    );
  });

  async function collect() {
    const out: AgentStreamEvent[] = [];
    await service.runStream("p1", { prompt: "hi", cwd: "/wt" }, (e) =>
      out.push(e),
    );
    return out;
  }

  it("task_started를 agent_start로 방출한다(tool_use_id로 파트에 연결)", async () => {
    messages = [
      {
        type: "system",
        subtype: "task_started",
        task_id: "task_1",
        tool_use_id: "tu_1",
        description: "인증 모듈 분석",
        subagent_type: "Explore",
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: "agent_start",
          id: "tu_1",
          taskId: "task_1",
          description: "인증 모듈 분석",
          agentType: "Explore",
        },
      ]),
    );
  });

  it("task_progress를 usage·summary와 함께 방출한다", async () => {
    messages = [
      {
        type: "system",
        subtype: "task_progress",
        task_id: "task_1",
        tool_use_id: "tu_1",
        description: "인증 모듈 분석",
        usage: { total_tokens: 5000, tool_uses: 7, duration_ms: 31000 },
        last_tool_name: "Grep",
        summary: "인증 흐름을 확인하는 중",
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: "agent_progress",
          id: "tu_1",
          taskId: "task_1",
          tokens: 5000,
          toolUses: 7,
          lastToolName: "Grep",
          summary: "인증 흐름을 확인하는 중",
        },
      ]),
    );
  });

  it("tool_use_id 없는 태스크는 건너뛴다(붙일 파트가 없음)", async () => {
    messages = [
      {
        type: "system",
        subtype: "task_started",
        task_id: "task_wf",
        description: "워크플로",
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    expect(events.some((e) => e.type === "agent_start")).toBe(false);
  });

  it("서브에이전트 진행 요약 옵션을 SDK에 전달한다", async () => {
    messages = [{ type: "result", subtype: "success", result: "" }];
    await collect();
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    expect(sdk.query.mock.calls[0][0].options).toMatchObject({
      agentProgressSummaries: true,
    });
  });
});

describe("AgentService.runStream — 재시도·사용량 한도 알림", () => {
  let service: AgentService;
  let messages: unknown[];

  function fakeQueryFrom(seq: unknown[]) {
    async function* gen() {
      for (const m of seq) yield m;
    }
    return Object.assign(gen(), {
      interrupt: jest.fn(),
      setModel: jest.fn(),
      supportedCommands: jest.fn(),
      getContextUsage: jest.fn(),
    });
  }

  beforeEach(async () => {
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    sdk.query.mockImplementation(() => fakeQueryFrom(messages));

    const prisma = {
      project: {
        findUnique: jest.fn().mockResolvedValue({
          id: "p1",
          gitTokenEnc: null,
          claudeAccountId: null,
          ownerId: "u1",
        }),
      },
      projectMcpServer: { findMany: jest.fn().mockResolvedValue([]) },
      projectSkill: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new AgentService(
      prisma as unknown as PrismaService,
      { decryptOptional: () => null } as unknown as CryptoService,
      { get: jest.fn().mockReturnValue(undefined) } as unknown as ConfigService,
      {
        getModelConfig: jest.fn().mockResolvedValue({
          model: "claude-opus-5",
          effort: null,
          effortSupported: false,
        }),
        getActiveCredential: jest.fn().mockResolvedValue(null),
        getCredentialById: jest.fn().mockResolvedValue(null),
      } as unknown as ClaudeAccountService,
    );
  });

  async function collect() {
    const out: AgentStreamEvent[] = [];
    await service.runStream("p1", { prompt: "hi", cwd: "/wt" }, (e) =>
      out.push(e),
    );
    return out;
  }

  it("api_retry를 시도 횟수·사유와 함께 방출한다", async () => {
    messages = [
      {
        type: "system",
        subtype: "api_retry",
        attempt: 2,
        max_retries: 3,
        retry_delay_ms: 1500,
        error: "overloaded",
        error_status: 529,
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: "api_retry",
          attempt: 2,
          maxRetries: 3,
          delayMs: 1500,
          reason: "overloaded",
        },
      ]),
    );
  });

  /**
   * 회귀(실사용 재현): thinking 블록이 앞서면 같은 답변이 두 번 렌더됐다.
   *
   * SDK는 한 논리적 메시지를 **같은 message.id를 가진 여러 assistant 메시지**로
   * 쪼개 보내고, 각 메시지의 블록 인덱스는 0부터 다시 시작한다. 반면 스트림
   * 이벤트의 index는 메시지 전체 기준이라 thinking 다음 텍스트가 1이다.
   *   - 스트리밍: `msg_x:1` 로 파트를 연다
   *   - 완결 메시지: 배열 위치(0)로 `msg_x:0` 을 만든다
   * 두 id가 갈리면서 같은 텍스트가 두 파트로 저장·렌더됐다.
   */
  it("thinking 블록이 앞서도 텍스트 파트가 중복되지 않는다", async () => {
    messages = [
      {
        type: "stream_event",
        event: { type: "message_start", message: { id: "msg_x" } },
      },
      // index 0 = thinking (텍스트가 아니므로 파트를 열지 않는다)
      {
        type: "stream_event",
        event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
      },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      // index 1 = 실제 텍스트
      {
        type: "stream_event",
        event: { type: "content_block_start", index: 1, content_block: { type: "text" } },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "같은 요약을" },
        },
      },
      { type: "stream_event", event: { type: "content_block_stop", index: 1 } },
      // SDK는 블록별로 assistant 메시지를 쪼개 보낸다(전부 같은 message.id, 각 index 0).
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: { id: "msg_x", content: [{ type: "thinking", thinking: "" }] },
      },
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: { id: "msg_x", content: [{ type: "text", text: "같은 요약을 두 번 드렸습니다." }] },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    const starts = events.filter((e) => e.type === "text_start") as Array<{ id: string }>;
    const ends = events.filter((e) => e.type === "text_end") as Array<{ id: string }>;
    // 텍스트는 하나뿐이므로 파트도 하나여야 한다.
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0].id).toBe(starts[0].id);
  });

  /**
   * 실사용 재현: 텍스트 한 블록 뒤에 도구 호출이 이어지는 턴.
   * 화면에서 텍스트만 두 번 찍히고 도구는 한 번씩 나오는 증상을 조사한다.
   */
  it("텍스트+도구 턴에서 text_start가 한 번만 나온다", async () => {
    messages = [
      {
        type: "stream_event",
        event: { type: "message_start", message: { id: "msg_1" } },
      },
      {
        type: "stream_event",
        event: { type: "content_block_start", index: 0, content_block: { type: "text" } },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "조사 내용을 정리하기 전에," },
        },
      },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      // 같은 메시지에 tool_use 블록이 이어진다(index 1).
      {
        type: "stream_event",
        event: { type: "content_block_start", index: 1, content_block: { type: "tool_use" } },
      },
      { type: "stream_event", event: { type: "content_block_stop", index: 1 } },
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "msg_1",
          content: [
            { type: "text", text: "조사 내용을 정리하기 전에, 근거를 확인하겠습니다." },
            { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "ls" } },
          ],
        },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    const starts = events.filter((e) => e.type === "text_start");
    const ends = events.filter((e) => e.type === "text_end");
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect((ends[0] as { id: string }).id).toBe((starts[0] as { id: string }).id);
  });

  it("rate_limit_event의 epoch 초를 ISO로 변환해 방출한다", async () => {
    messages = [
      {
        type: "rate_limit_event",
        rate_limit_info: {
          status: "allowed_warning",
          utilization: 0.91,
          resetsAt: 1800000000,
          rateLimitType: "five_hour",
        },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    const ev = events.find((e) => e.type === "rate_limit");
    expect(ev).toMatchObject({
      status: "allowed_warning",
      utilization: 0.91,
      limitType: "five_hour",
      resetsAt: new Date(1800000000 * 1000).toISOString(),
    });
  });

  it("status=allowed인 한도 이벤트는 흘리지 않는다(알릴 게 없음)", async () => {
    messages = [
      {
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed", utilization: 0.1 },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    expect(events.some((e) => e.type === "rate_limit")).toBe(false);
  });

  it("알림 이벤트만 온 뒤 result 없이 끝나면 중단으로 처리한다", async () => {
    // 재시도·한도 알림은 내용이 아니므로 sawContent를 올려선 안 된다.
    messages = [
      {
        type: "system",
        subtype: "api_retry",
        attempt: 1,
        max_retries: 3,
        error: "rate_limit",
      },
    ];
    const events = await collect();
    expect(events.at(-1)?.type).toBe("error");
  });
});

describe("AgentService.runStream — 서브에이전트 중첩 트랜스크립트", () => {
  let service: AgentService;
  let messages: unknown[];

  function fakeQueryFrom(seq: unknown[]) {
    async function* gen() {
      for (const m of seq) yield m;
    }
    return Object.assign(gen(), {
      interrupt: jest.fn(),
      setModel: jest.fn(),
      supportedCommands: jest.fn(),
      getContextUsage: jest.fn(),
    });
  }

  beforeEach(async () => {
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    sdk.query.mockImplementation(() => fakeQueryFrom(messages));

    const prisma = {
      project: {
        findUnique: jest.fn().mockResolvedValue({
          id: "p1",
          gitTokenEnc: null,
          claudeAccountId: null,
          ownerId: "u1",
        }),
      },
      projectMcpServer: { findMany: jest.fn().mockResolvedValue([]) },
      projectSkill: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new AgentService(
      prisma as unknown as PrismaService,
      { decryptOptional: () => null } as unknown as CryptoService,
      { get: jest.fn().mockReturnValue(undefined) } as unknown as ConfigService,
      {
        getModelConfig: jest.fn().mockResolvedValue({
          model: "claude-opus-5",
          effort: null,
          effortSupported: false,
        }),
        getActiveCredential: jest.fn().mockResolvedValue(null),
        getCredentialById: jest.fn().mockResolvedValue(null),
      } as unknown as ClaudeAccountService,
    );
  });

  async function collect() {
    const out: AgentStreamEvent[] = [];
    await service.runStream("p1", { prompt: "hi", cwd: "/wt" }, (e) =>
      out.push(e),
    );
    return out;
  }

  it("forwardSubagentText 옵션을 SDK에 전달한다", async () => {
    messages = [{ type: "result", subtype: "success", result: "" }];
    await collect();
    const sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
      query: jest.Mock;
    };
    expect(sdk.query.mock.calls[0][0].options).toMatchObject({
      forwardSubagentText: true,
    });
  });

  it("서브에이전트 텍스트에 parentId를 붙여 방출한다", async () => {
    messages = [
      {
        type: "assistant",
        parent_tool_use_id: "tu_parent",
        message: { content: [{ type: "text", text: "서브 결과" }] },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    const end = events.find((e) => e.type === "text_end");
    expect(end).toMatchObject({ text: "서브 결과", parentId: "tu_parent" });
  });

  it("메인 스레드 텍스트에는 parentId가 없다", async () => {
    messages = [
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "text", text: "메인 답변" }] },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    const end = events.find((e) => e.type === "text_end") as {
      parentId?: string;
    };
    expect(end.parentId).toBeUndefined();
  });

  it("같은 블록 인덱스여도 메인·서브 텍스트 id가 겹치지 않는다", async () => {
    // 같은 turn·index면 예전 규칙에서는 둘 다 "1:0" → 서로를 덮어썼다.
    messages = [
      { type: "stream_event", event: { type: "message_start" } },
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "text", text: "메인" }] },
      },
      {
        type: "assistant",
        parent_tool_use_id: "tu_parent",
        message: { content: [{ type: "text", text: "서브" }] },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    const ids = events
      .filter((e) => e.type === "text_end")
      .map((e) => (e as { id: string }).id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("서브에이전트 도구 호출·결과에도 parentId가 붙는다", async () => {
    messages = [
      {
        type: "assistant",
        parent_tool_use_id: "tu_parent",
        message: {
          content: [
            { type: "tool_use", id: "tu_child", name: "Grep", input: { pattern: "x" } },
          ],
        },
      },
      {
        type: "user",
        parent_tool_use_id: "tu_parent",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tu_child", content: "3건" },
          ],
        },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    expect(events.find((e) => e.type === "tool")).toMatchObject({
      id: "tu_child",
      parentId: "tu_parent",
    });
    expect(events.find((e) => e.type === "tool_result")).toMatchObject({
      id: "tu_child",
      parentId: "tu_parent",
    });
  });

  /**
   * 텍스트 세그먼트 id는 SDK assistant 메시지 id(message.id)에 묶인다.
   * 예전 규칙(`${turn}:${index}`)은 turn이 가변 카운터라, 다음 턴의
   * message_start가 앞 턴의 assistant 메시지보다 먼저 도착하면 delta와
   * text_end의 id가 갈라져 같은 답변이 두 파트로 렌더됐다(중복 출력).
   */
  it("delta와 text_end가 같은 id로 수렴한다(같은 메시지)", async () => {
    messages = [
      {
        type: "stream_event",
        event: { type: "message_start", message: { id: "msg_1" } },
      },
      {
        type: "stream_event",
        event: { type: "content_block_start", index: 0, content_block: { type: "text" } },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "안녕" },
        },
      },
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: { id: "msg_1", content: [{ type: "text", text: "안녕하세요" }] },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    const idOf = (t: string) =>
      events.filter((e) => e.type === t).map((e) => (e as { id: string }).id);
    // start는 1회만, delta와 end는 동일 id
    expect(idOf("text_start")).toHaveLength(1);
    expect(idOf("text_delta")[0]).toBe(idOf("text_start")[0]);
    expect(idOf("text_end")[0]).toBe(idOf("text_start")[0]);
  });

  /**
   * 회귀: message_start에 message.id가 없으면 스트리밍은 폴백 id(seq1)로 파트를
   * 열지만, 완결 assistant 메시지는 자기 message.id를 우선 쓴다. 두 id가 갈려
   * openedText 검사를 빗나가면서 같은 텍스트가 두 파트로 렌더됐다.
   */
  it("message_start에 id가 없어도 완결 메시지와 같은 파트로 수렴한다", async () => {
    messages = [
      // id 없는 message_start (SDK가 항상 id를 주지는 않는다)
      { type: "stream_event", event: { type: "message_start", message: {} } },
      {
        type: "stream_event",
        event: { type: "content_block_start", index: 0, content_block: { type: "text" } },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "게시판 기능을" },
        },
      },
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "msg_real",
          content: [{ type: "text", text: "게시판 기능을 조사하겠습니다." }],
        },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    const idOf = (t: string) =>
      events.filter((e) => e.type === t).map((e) => (e as { id: string }).id);
    // 파트는 하나여야 한다 — start가 2번 나오면 화면에 같은 답변이 두 번 찍힌다.
    expect(idOf("text_start")).toHaveLength(1);
    expect(idOf("text_end")).toHaveLength(1);
    expect(idOf("text_end")[0]).toBe(idOf("text_start")[0]);
    expect(idOf("text_delta")[0]).toBe(idOf("text_start")[0]);
  });

  /**
   * 폴백 id 인계는 그 메시지 한 건으로 끝나야 한다. 남겨두면 다음 턴의 완결
   * 메시지가 앞 턴 id를 물려받아 서로 다른 답변이 한 파트로 합쳐진다.
   */
  it("id 없는 두 턴이 연달아 와도 서로 다른 파트가 된다", async () => {
    const turn = (text: string, msgId: string) => [
      { type: "stream_event", event: { type: "message_start", message: {} } },
      {
        type: "stream_event",
        event: { type: "content_block_start", index: 0, content_block: { type: "text" } },
      },
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: { id: msgId, content: [{ type: "text", text }] },
      },
    ];
    messages = [
      ...turn("첫 번째 답변", "msg_a"),
      ...turn("두 번째 답변", "msg_b"),
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    const ends = events.filter((e) => e.type === "text_end") as Array<{
      id: string;
      text: string;
    }>;
    expect(ends).toHaveLength(2);
    expect(ends[0].id).not.toBe(ends[1].id);
    expect(ends.map((e) => e.text)).toEqual(["첫 번째 답변", "두 번째 답변"]);
  });

  it("다음 턴 message_start가 먼저 와도 텍스트 파트가 중복되지 않는다", async () => {
    // 회귀 재현: msg_1의 델타 뒤에 msg_2의 message_start가 끼어들고,
    // 그 다음 msg_1의 완결 assistant 메시지가 도착하는 순서.
    messages = [
      {
        type: "stream_event",
        event: { type: "message_start", message: { id: "msg_1" } },
      },
      {
        type: "stream_event",
        event: { type: "content_block_start", index: 0, content_block: { type: "text" } },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "부분 답변" },
        },
      },
      // 다음 턴이 열린다 — 예전 규칙에서는 여기서 turn이 2로 올라갔다.
      {
        type: "stream_event",
        event: { type: "message_start", message: { id: "msg_2" } },
      },
      // 앞 턴(msg_1)의 완결 메시지가 뒤늦게 도착.
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: { id: "msg_1", content: [{ type: "text", text: "부분 답변 완성" }] },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    // 텍스트 파트는 하나뿐이어야 한다 → text_start 1회.
    expect(events.filter((e) => e.type === "text_start")).toHaveLength(1);
    const startId = (events.find((e) => e.type === "text_start") as { id: string }).id;
    const end = events.find((e) => e.type === "text_end") as {
      id: string;
      text: string;
    };
    expect(end.id).toBe(startId);
    expect(end.text).toBe("부분 답변 완성");
  });

  /**
   * 회귀 재현: 앞 메시지가 완결되기 전에 다음 message_start가 끼어들고,
   * **그 뒤에도 앞 메시지의 델타가 계속 오는** 경우.
   *
   * streamingMsgId가 parent별 슬롯 1개라 msg_2가 슬롯을 덮어쓰면, msg_1의
   * 남은 델타가 `${msg_2}:0`이라는 두 번째 파트를 열고 같은 텍스트 뒷부분을
   * 흘려 넣는다. msg_1의 완결 메시지는 `${msg_1}:0`만 확정하므로 두 번째
   * 파트가 사본을 든 채 남아 같은 답변이 두 번 렌더된다.
   */
  it("message_start가 끼어든 뒤 이어진 델타도 원래 파트에 붙는다", async () => {
    messages = [
      {
        type: "stream_event",
        event: { type: "message_start", message: { id: "msg_1" } },
      },
      {
        type: "stream_event",
        event: { type: "content_block_start", index: 0, content_block: { type: "text" } },
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "서버를 " },
        },
      },
      // 앞 메시지가 아직 완결되지 않은 채 다음 메시지가 열린다 — 슬롯 덮어쓰기.
      {
        type: "stream_event",
        event: { type: "message_start", message: { id: "msg_2" } },
      },
      // msg_1의 남은 델타. 슬롯이 msg_2라 두 번째 파트로 갈라진다.
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "재시작하겠습니다" },
        },
      },
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "msg_1",
          content: [{ type: "text", text: "서버를 재시작하겠습니다" }],
        },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    // 텍스트 파트는 하나뿐 — 갈라진 두 번째 파트가 생기면 안 된다.
    expect(events.filter((e) => e.type === "text_start")).toHaveLength(1);
    const startId = (events.find((e) => e.type === "text_start") as { id: string }).id;
    // 두 델타 모두 그 파트에 붙어야 한다.
    const deltas = events.filter((e) => e.type === "text_delta") as Array<{
      id: string;
    }>;
    expect(deltas).toHaveLength(2);
    expect(new Set(deltas.map((d) => d.id))).toEqual(new Set([startId]));
  });

  it("연속된 두 턴의 텍스트는 서로 다른 파트가 된다", async () => {
    messages = [
      {
        type: "stream_event",
        event: { type: "message_start", message: { id: "msg_1" } },
      },
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: { id: "msg_1", content: [{ type: "text", text: "첫 턴" }] },
      },
      {
        type: "stream_event",
        event: { type: "message_start", message: { id: "msg_2" } },
      },
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: { id: "msg_2", content: [{ type: "text", text: "둘째 턴" }] },
      },
      { type: "result", subtype: "success", result: "" },
    ];
    const events = await collect();
    const ends = events.filter((e) => e.type === "text_end") as Array<{
      id: string;
      text: string;
    }>;
    expect(ends).toHaveLength(2);
    expect(new Set(ends.map((e) => e.id)).size).toBe(2);
  });
});
