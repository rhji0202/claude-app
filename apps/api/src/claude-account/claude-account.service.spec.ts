import { BadRequestException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ClaudeAccountService } from "./claude-account.service";
import { CryptoService } from "../crypto/crypto.service";
import { PrismaService } from "../prisma/prisma.service";

// 테스트용 32바이트 base64 키
const TEST_KEY = "dGVzdC1lbmNyeXB0aW9uLWtleS0zMmJ5dGVzLWxlbiE=";

function makeCrypto(): CryptoService {
  return new CryptoService({
    get: () => TEST_KEY,
  } as unknown as ConfigService);
}

/**
 * 마이그레이션의 CHECK 제약과 같은 규칙: TOKEN ⇔ accessTokenEnc 있음.
 * 서비스가 쓰는 행이 이 규칙을 어기면 실제 DB처럼 create가 실패한다.
 */
function satisfiesAuthTypeCheck(data: {
  authType?: string;
  accessTokenEnc?: string | null;
}): boolean {
  const authType = data.authType ?? "TOKEN"; // 컬럼 기본값
  return (authType === "TOKEN") === (data.accessTokenEnc != null);
}

describe("ClaudeAccountService", () => {
  let service: ClaudeAccountService;
  let crypto: CryptoService;
  let config: { get: jest.Mock };
  let db: {
    claudeAccount: {
      count: jest.Mock;
      create: jest.Mock;
      findMany: jest.Mock;
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      delete: jest.Mock;
    };
    $transaction: jest.Mock;
  };

  beforeEach(() => {
    crypto = makeCrypto();
    db = {
      claudeAccount: {
        count: jest.fn(),
        create: jest.fn(),
        findMany: jest.fn(),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        delete: jest.fn(),
      },
      $transaction: jest.fn().mockResolvedValue([]),
    };
    config = { get: jest.fn().mockReturnValue(undefined) };
    service = new ClaudeAccountService(
      db as unknown as PrismaService,
      crypto,
      config as unknown as ConfigService,
    );
    // 생성 행을 그대로 돌려주되, CHECK 제약을 어기면 DB처럼 거부한다.
    db.claudeAccount.create.mockImplementation(({ data }) => {
      if (!satisfiesAuthTypeCheck(data))
        return Promise.reject(
          new Error('violates check constraint "ClaudeAccount_authType_token_check"'),
        );
      return Promise.resolve({
        id: "new-id",
        accountEmail: null,
        subscriptionType: null,
        authType: "TOKEN",
        model: null,
        effort: null,
        monthlyBudgetUsd: null,
        createdAt: new Date("2026-01-01"),
        ...data,
      });
    });
  });

  describe("addAccount", () => {
    it("sk-ant- 접두사가 아니면 BadRequest", async () => {
      await expect(
        service.addAccount("u1", "invalid-token"),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it("첫 계정은 isActive=true, 토큰은 암호화 저장", async () => {
      db.claudeAccount.count.mockResolvedValue(0);

      const token = "sk-ant-oat01-SECRETVALUE123";
      const dto = await service.addAccount("u1", token, "회사");

      const stored = db.claudeAccount.create.mock.calls[0][0].data;
      expect(stored.isActive).toBe(true);
      expect(stored.label).toBe("회사");
      // 평문이 그대로 저장되면 안 됨
      expect(stored.accessTokenEnc).not.toContain("SECRETVALUE123");
      // 복호화하면 원문 복원
      expect(crypto.decrypt(stored.accessTokenEnc)).toBe(token);
      // DTO는 전체 토큰 미노출
      expect(JSON.stringify(dto)).not.toContain("SECRETVALUE123");
      expect(dto.authType).toBe("TOKEN");
      expect(dto.tokenPreview).toBe("sk-ant-oat01-S…");
    });

    it("두 번째 계정은 isActive=false", async () => {
      db.claudeAccount.count.mockResolvedValue(1);
      await service.addAccount("u1", "sk-ant-oat01-SECOND");
      expect(db.claudeAccount.create.mock.calls[0][0].data.isActive).toBe(false);
    });
  });

  describe("addLocalCliAccount", () => {
    it("서버 스위치가 꺼져 있으면 BadRequest, 아무것도 만들지 않는다", async () => {
      config.get.mockReturnValue(false);
      await expect(service.addLocalCliAccount("u1")).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(db.claudeAccount.create).not.toHaveBeenCalled();
    });

    it("켜져 있으면 토큰 없는 LOCAL_CLI 계정을 만들고 첫 계정은 활성화", async () => {
      config.get.mockImplementation((k: string) =>
        k === "CLAUDE_LOCAL_CLI_ENABLED" ? true : undefined,
      );
      db.claudeAccount.count.mockResolvedValue(0);
      const dto = await service.addLocalCliAccount("u1", " 운영 서버 ");
      expect(dto).toMatchObject({
        label: "운영 서버",
        authType: "LOCAL_CLI",
        tokenPreview: null,
        isActive: true,
      });
    });

    it("기존 계정이 있으면 비활성으로 추가하고 기본 라벨을 붙인다", async () => {
      config.get.mockReturnValue(true);
      db.claudeAccount.count.mockResolvedValue(2);
      const dto = await service.addLocalCliAccount("u1");
      expect(dto).toMatchObject({ label: "Claude 계정 3", isActive: false });
    });
  });

  describe("isLocalCliEnabled", () => {
    it("CLAUDE_LOCAL_CLI_ENABLED를 그대로 따른다(미설정이면 꺼짐)", () => {
      expect(service.isLocalCliEnabled()).toBe(false);
      config.get.mockImplementation((k: string) =>
        k === "CLAUDE_LOCAL_CLI_ENABLED" ? true : undefined,
      );
      expect(service.isLocalCliEnabled()).toBe(true);
    });
  });

  describe("list — 계정 종류별 DTO", () => {
    it("토큰 계정은 프리뷰를, 로컬 CLI 계정은 null을 내린다", async () => {
      const base = {
        accountEmail: null,
        subscriptionType: null,
        isActive: false,
        model: null,
        effort: null,
        monthlyBudgetUsd: null,
        createdAt: new Date("2026-01-01"),
      };
      db.claudeAccount.findMany.mockResolvedValue([
        {
          ...base,
          id: "t1",
          label: "토큰",
          authType: "TOKEN",
          accessTokenEnc: crypto.encrypt("sk-ant-oat01-LISTSECRET"),
        },
        {
          ...base,
          id: "c1",
          label: "로컬",
          authType: "LOCAL_CLI",
          accessTokenEnc: null,
        },
      ]);
      const [token, cli] = await service.list("u1");
      expect(token).toMatchObject({ authType: "TOKEN", tokenPreview: "sk-ant-oat01-L…" });
      expect(cli).toMatchObject({ authType: "LOCAL_CLI", tokenPreview: null });
      expect(JSON.stringify([token, cli])).not.toContain("LISTSECRET");
    });
  });

  describe("activate", () => {
    it("대상 계정을 활성화하고 나머지를 비활성화", async () => {
      db.claudeAccount.findFirst.mockResolvedValue({ id: "a2", userId: "u1" });
      await service.activate("u1", "a2");
      expect(db.$transaction).toHaveBeenCalled();
      // 트랜잭션에 updateMany(비활성) + update(활성)가 포함되어야 함
      expect(db.claudeAccount.updateMany).toHaveBeenCalledWith({
        where: { userId: "u1" },
        data: { isActive: false },
      });
      expect(db.claudeAccount.update).toHaveBeenCalledWith({
        where: { id: "a2" },
        data: { isActive: true },
      });
    });
  });

  describe("getActiveCredential", () => {
    it("활성 계정이 없으면 null", async () => {
      db.claudeAccount.findFirst.mockResolvedValue(null);
      expect(await service.getActiveCredential("u1")).toBeNull();
    });

    it("토큰 계정이면 복호화된 토큰과 계정 id", async () => {
      const enc = crypto.encrypt("sk-ant-oat01-ACTIVE");
      db.claudeAccount.findFirst.mockResolvedValue({
        id: "a1",
        authType: "TOKEN",
        accessTokenEnc: enc,
      });
      expect(await service.getActiveCredential("u1")).toEqual({
        accountId: "a1",
        credential: { kind: "token", token: "sk-ant-oat01-ACTIVE" },
      });
    });

    it("로컬 CLI 계정이면 토큰 없이 local-cli", async () => {
      db.claudeAccount.findFirst.mockResolvedValue({
        id: "a-cli",
        authType: "LOCAL_CLI",
        accessTokenEnc: null,
      });
      expect(await service.getActiveCredential("u1")).toEqual({
        accountId: "a-cli",
        credential: { kind: "local-cli" },
      });
    });

    it("토큰을 복호화하지 못하면 null(.env 폴백으로 넘긴다)", async () => {
      db.claudeAccount.findFirst.mockResolvedValue({
        id: "a1",
        authType: "TOKEN",
        accessTokenEnc: "corrupted",
      });
      expect(await service.getActiveCredential("u1")).toBeNull();
    });
  });

  describe("getCredentialById", () => {
    it("존재하는 토큰 계정이면 복호화 토큰", async () => {
      const enc = crypto.encrypt("sk-ant-oat01-BYID");
      db.claudeAccount.findUnique.mockResolvedValue({
        id: "a1",
        authType: "TOKEN",
        accessTokenEnc: enc,
      });
      expect(await service.getCredentialById("a1")).toEqual({
        accountId: "a1",
        credential: { kind: "token", token: "sk-ant-oat01-BYID" },
      });
    });

    it("없으면 null", async () => {
      db.claudeAccount.findUnique.mockResolvedValue(null);
      expect(await service.getCredentialById("nope")).toBeNull();
    });

    it("expectedUserId가 소유자와 일치하면 자격증명 반환", async () => {
      const enc = crypto.encrypt("sk-ant-oat01-OWNED");
      db.claudeAccount.findUnique.mockResolvedValue({
        id: "a1",
        userId: "owner-1",
        authType: "TOKEN",
        accessTokenEnc: enc,
      });
      expect(await service.getCredentialById("a1", "owner-1")).toEqual({
        accountId: "a1",
        credential: { kind: "token", token: "sk-ant-oat01-OWNED" },
      });
    });

    it("expectedUserId가 소유자와 다르면 null(토큰 미노출)", async () => {
      const enc = crypto.encrypt("sk-ant-oat01-OTHER");
      db.claudeAccount.findUnique.mockResolvedValue({
        id: "a1",
        userId: "owner-1",
        authType: "TOKEN",
        accessTokenEnc: enc,
      });
      expect(await service.getCredentialById("a1", "attacker")).toBeNull();
    });

    it("로컬 CLI 계정도 소유자가 다르면 null", async () => {
      // 남의 로컬 CLI 계정을 지정해 그 계정에 사용량을 귀속시키지 못하게 한다.
      db.claudeAccount.findUnique.mockResolvedValue({
        id: "a-cli",
        userId: "owner-1",
        authType: "LOCAL_CLI",
        accessTokenEnc: null,
      });
      expect(await service.getCredentialById("a-cli", "attacker")).toBeNull();
    });
  });

  describe("update — effort 미지원 모델 정리", () => {
    // update는 갱신 결과 행을 toDto에 넘기므로, 최소 필드를 갖춘 행을 돌려준다.
    function mockUpdateEcho(stored: { model: string | null; effort: string | null }) {
      db.claudeAccount.findFirst.mockResolvedValue({
        id: "a1",
        userId: "u1",
        ...stored,
      });
      db.claudeAccount.update.mockImplementation(({ data }) => ({
        id: "a1",
        label: "L",
        accountEmail: null,
        subscriptionType: null,
        accessTokenEnc: crypto.encrypt("sk-ant-oat01-X"),
        isActive: true,
        model: stored.model,
        effort: stored.effort,
        monthlyBudgetUsd: null,
        createdAt: new Date(),
        ...data,
      }));
    }

    it("Haiku + effort를 함께 저장하면 effort를 버린다", async () => {
      mockUpdateEcho({ model: null, effort: null });
      await service.update("a1", "u1", {
        model: "claude-haiku-4-5",
        effort: "xhigh",
      });
      expect(db.claudeAccount.update.mock.calls[0][0].data).toMatchObject({
        model: "claude-haiku-4-5",
        effort: null,
      });
    });

    it("모델만 Haiku로 바꿔도 기존 effort를 정리한다", async () => {
      // effort는 이번 요청에 없지만 결과 모델이 미지원이므로 비워야 한다.
      mockUpdateEcho({ model: "claude-opus-5", effort: "max" });
      await service.update("a1", "u1", { model: "claude-haiku-4-5" });
      expect(db.claudeAccount.update.mock.calls[0][0].data.effort).toBeNull();
    });

    it("별칭 haiku(최신 Haiku)는 effort를 지원하므로 그대로 저장한다", async () => {
      // 예전 고정 id claude-haiku-4-5와 달리 현재 Haiku는 effort를 지원한다.
      mockUpdateEcho({ model: null, effort: null });
      await service.update("a1", "u1", { model: "haiku", effort: "low" });
      expect(db.claudeAccount.update.mock.calls[0][0].data).toMatchObject({
        model: "haiku",
        effort: "low",
      });
    });

    it("effort 지원 모델이면 지정값을 그대로 저장한다", async () => {
      mockUpdateEcho({ model: "claude-opus-5", effort: null });
      await service.update("a1", "u1", { effort: "low" });
      expect(db.claudeAccount.update.mock.calls[0][0].data.effort).toBe("low");
    });
  });

  describe("getModelConfig", () => {
    it("effort 미지원 모델이면 effort=null + effortSupported=false", async () => {
      db.claudeAccount.findUnique.mockResolvedValue({
        model: "claude-haiku-4-5",
        // 이 검증이 생기기 전에 저장된 조합도 실행 시점에 막혀야 한다.
        effort: "xhigh",
      });
      expect(await service.getModelConfig("u1", "a1")).toEqual({
        model: "claude-haiku-4-5",
        effort: null,
        effortSupported: false,
      });
    });

    it("지원 모델이면 계정 effort를 그대로 전달", async () => {
      db.claudeAccount.findUnique.mockResolvedValue({
        model: "claude-opus-5",
        effort: "xhigh",
      });
      expect(await service.getModelConfig("u1", "a1")).toEqual({
        model: "claude-opus-5",
        effort: "xhigh",
        effortSupported: true,
      });
    });

    it("계정 지정이 없으면 null + effortSupported=true(전역 기본 폴백 허용)", async () => {
      db.claudeAccount.findUnique.mockResolvedValue(null);
      db.claudeAccount.findFirst.mockResolvedValue(null);
      expect(await service.getModelConfig("u1", "a1")).toEqual({
        model: null,
        effort: null,
        effortSupported: true,
      });
    });
  });
});
