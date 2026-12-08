import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { modelSupportsEffort } from "@claude-app/shared";
import { ClaudeAuthType } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { CryptoService } from "../crypto/crypto.service";

export interface ClaudeAccountDto {
  id: string;
  label: string;
  /** TOKEN = 붙여넣은 토큰, LOCAL_CLI = 서버에 로그인된 claude CLI. */
  authType: ClaudeAuthType;
  accountEmail: string | null;
  subscriptionType: string | null;
  isActive: boolean;
  /** 토큰 앞부분 미리보기. LOCAL_CLI는 토큰이 없어 null. */
  tokenPreview: string | null;
  /** 이 계정으로 실행 시 모델·effort(미지정 시 null → 전역 기본) */
  model: string | null;
  effort: string | null;
  /** 이 계정의 월 예산(USD). null → 무제한. */
  monthlyBudgetUsd: number | null;
  createdAt: string;
}

/**
 * 실행 자격증명. 토큰 계정은 복호화한 토큰을, 로컬 CLI 계정은 서버에 로그인된
 * claude CLI를 쓴다(토큰 없음).
 */
export type ClaudeCredential =
  | { kind: "token"; token: string }
  | { kind: "local-cli" };

/** 자격증명과 그것을 제공한 계정 id(사용량 귀속용). */
export interface AccountCredential {
  accountId: string;
  credential: ClaudeCredential;
}

/** 실행에 쓸 모델·effort (계정 지정값 또는 null). */
export interface ModelConfig {
  model: string | null;
  effort: string | null;
  /**
   * 이 모델이 effort를 지원하는가. false면 호출부는 env 기본 effort로도
   * 폴백하지 말고 effort 전달 자체를 생략해야 한다.
   */
  effortSupported: boolean;
}

@Injectable()
export class ClaudeAccountService {
  private readonly logger = new Logger(ClaudeAccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly config: ConfigService,
  ) {}

  /**
   * 토큰 붙여넣기로 계정 추가.
   * 사용자가 로컬에서 `claude setup-token`을 실행해 얻은 1년짜리
   * `sk-ant-oat01-` 토큰(또는 sk-ant-api03- API 키)을 저장한다. 첫 계정은 자동 활성화.
   */
  async addAccount(
    userId: string,
    token: string,
    label?: string,
  ): Promise<ClaudeAccountDto> {
    const trimmed = token.trim();
    if (!trimmed.startsWith("sk-ant-"))
      throw new BadRequestException(
        "올바른 토큰이 아닙니다. sk-ant-oat01-... (또는 sk-ant-api03-...) 형식이어야 합니다.",
      );

    return this.createAccount(userId, label, {
      authType: ClaudeAuthType.TOKEN,
      accessTokenEnc: this.crypto.encrypt(trimmed),
    });
  }

  /** 서버가 '로컬 CLI' 계정을 허용하는가(CLAUDE_LOCAL_CLI_ENABLED). */
  isLocalCliEnabled(): boolean {
    return this.config.get<boolean>("CLAUDE_LOCAL_CLI_ENABLED") ?? false;
  }

  /**
   * 서버에 로그인된 claude CLI(운영자 구독)로 실행하는 계정 추가. 토큰은 저장하지 않는다.
   * 서버 스위치가 꺼져 있으면 거부한다. 첫 계정은 자동 활성화.
   */
  async addLocalCliAccount(
    userId: string,
    label?: string,
  ): Promise<ClaudeAccountDto> {
    if (!this.isLocalCliEnabled())
      throw new BadRequestException(
        "이 서버는 로컬 CLI 로그인 사용이 꺼져 있습니다. 토큰으로 계정을 연결하세요.",
      );
    return this.createAccount(userId, label, {
      authType: ClaudeAuthType.LOCAL_CLI,
      accessTokenEnc: null,
    });
  }

  /** 계정 생성 공통: 라벨 기본값, 첫 계정 자동 활성화. */
  private async createAccount(
    userId: string,
    label: string | undefined,
    credential: { authType: ClaudeAuthType; accessTokenEnc: string | null },
  ): Promise<ClaudeAccountDto> {
    const existingCount = await this.prisma.claudeAccount.count({
      where: { userId },
    });
    const account = await this.prisma.claudeAccount.create({
      data: {
        userId,
        label: label?.trim() || `Claude 계정 ${existingCount + 1}`,
        ...credential,
        scopes: [],
        isActive: existingCount === 0,
      },
    });
    return this.toDto(account);
  }

  async list(userId: string): Promise<ClaudeAccountDto[]> {
    const rows = await this.prisma.claudeAccount.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
    });
    return rows.map((r) => this.toDto(r));
  }

  async activate(userId: string, id: string): Promise<void> {
    const acc = await this.prisma.claudeAccount.findFirst({
      where: { id, userId },
    });
    if (!acc) throw new NotFoundException("계정을 찾을 수 없습니다.");
    await this.prisma.$transaction([
      this.prisma.claudeAccount.updateMany({
        where: { userId },
        data: { isActive: false },
      }),
      this.prisma.claudeAccount.update({
        where: { id },
        data: { isActive: true },
      }),
    ]);
  }

  async remove(userId: string, id: string): Promise<void> {
    const acc = await this.prisma.claudeAccount.findFirst({
      where: { id, userId },
    });
    if (!acc) throw new NotFoundException("계정을 찾을 수 없습니다.");
    await this.prisma.claudeAccount.delete({ where: { id } });
    // 활성 계정을 지웠다면 가장 최근 계정을 활성화
    if (acc.isActive) {
      const next = await this.prisma.claudeAccount.findFirst({
        where: { userId },
        orderBy: { createdAt: "desc" },
      });
      if (next)
        await this.prisma.claudeAccount.update({
          where: { id: next.id },
          data: { isActive: true },
        });
    }
  }

  /**
   * 사용자의 활성 계정 자격증명. 활성 계정이 없거나 토큰을 복호화하지 못하면 null
   * (호출부가 .env 폴백 처리).
   */
  async getActiveCredential(userId: string): Promise<AccountCredential | null> {
    const acc = await this.prisma.claudeAccount.findFirst({
      where: { userId, isActive: true },
    });
    return acc ? this.toAccountCredential(acc) : null;
  }

  /**
   * 특정 계정 id의 자격증명. 프로젝트 지정 계정 실행용. 없으면 null.
   *
   * expectedUserId가 주어지면 계정 소유자가 그 사용자와 일치할 때만 반환한다
   * (confused-deputy 방지: 실행 경로가 다른 사용자의 계정 토큰을 임의 id로
   * 복호화하지 못하도록 읽기 시점에도 소유권을 재확인). 소유자 불일치면 null.
   */
  async getCredentialById(
    accountId: string,
    expectedUserId?: string | null,
  ): Promise<AccountCredential | null> {
    const acc = await this.prisma.claudeAccount.findUnique({
      where: { id: accountId },
    });
    if (!acc) return null;
    if (expectedUserId && acc.userId !== expectedUserId) {
      this.logger.warn(
        `계정 ${accountId} 소유권 불일치(소유자≠${expectedUserId}) — 자격증명 반환 거부`,
      );
      return null;
    }
    return this.toAccountCredential(acc);
  }

  /** DB 행 → 자격증명. 토큰 계정인데 복호화에 실패하면 null. */
  private toAccountCredential(acc: {
    id: string;
    authType: ClaudeAuthType;
    accessTokenEnc: string | null;
  }): AccountCredential | null {
    switch (acc.authType) {
      case ClaudeAuthType.LOCAL_CLI:
        return { accountId: acc.id, credential: { kind: "local-cli" } };
      case ClaudeAuthType.TOKEN: {
        const token = this.crypto.decryptOptional(acc.accessTokenEnc);
        if (!token) return null;
        return { accountId: acc.id, credential: { kind: "token", token } };
      }
    }
  }

  private toDto(a: {
    id: string;
    label: string;
    authType: ClaudeAuthType;
    accountEmail: string | null;
    subscriptionType: string | null;
    accessTokenEnc: string | null;
    isActive: boolean;
    model: string | null;
    effort: string | null;
    monthlyBudgetUsd: number | null;
    createdAt: Date;
  }): ClaudeAccountDto {
    return {
      id: a.id,
      label: a.label,
      authType: a.authType,
      accountEmail: a.accountEmail,
      subscriptionType: a.subscriptionType,
      isActive: a.isActive,
      tokenPreview:
        a.authType === ClaudeAuthType.TOKEN
          ? this.tokenPreview(a.accessTokenEnc)
          : null,
      model: a.model,
      effort: a.effort,
      monthlyBudgetUsd: a.monthlyBudgetUsd,
      createdAt: a.createdAt.toISOString(),
    };
  }

  /** 토큰 프리뷰: 앞 14자 + …(값은 절대 전체 노출 안 함). 복호화 실패 시 표시만 생략. */
  private tokenPreview(accessTokenEnc: string | null): string {
    const plain = this.crypto.decryptOptional(accessTokenEnc);
    return plain ? `${plain.slice(0, 14)}…` : "sk-ant-…";
  }

  /** 계정의 라벨·모델·effort 수정. 본인 계정만. */
  async update(
    id: string,
    userId: string,
    data: {
      label?: string;
      model?: string | null;
      effort?: string | null;
      monthlyBudgetUsd?: number | null;
    },
  ): Promise<ClaudeAccountDto> {
    const acc = await this.prisma.claudeAccount.findFirst({
      where: { id, userId },
    });
    if (!acc) throw new NotFoundException("계정을 찾을 수 없습니다.");

    // 모델과 effort가 같은 요청에서 함께 바뀔 수 있으므로, 저장된 모델이 아니라
    // 이 수정의 '결과' 모델로 판단한다. effort 미지원 모델이면 effort를 비운다
    // (예: 모델만 Haiku로 바꿀 때 남아있던 effort도 함께 정리).
    const nextModel =
      data.model !== undefined ? data.model || null : acc.model;
    const nextEffort =
      data.effort !== undefined ? data.effort || null : acc.effort;
    const effortAllowed = modelSupportsEffort(nextModel);
    if (!effortAllowed && nextEffort) {
      this.logger.warn(
        `계정(${id}) 모델 ${nextModel}은 effort를 지원하지 않아 effort를 비웁니다.`,
      );
    }

    const updated = await this.prisma.claudeAccount.update({
      where: { id },
      data: {
        ...(data.label !== undefined ? { label: data.label } : {}),
        // "" → null(전역 기본), 값 → 지정
        ...(data.model !== undefined ? { model: data.model || null } : {}),
        // 미지원 모델이면 요청값과 무관하게 null로 정리한다.
        ...(effortAllowed
          ? data.effort !== undefined
            ? { effort: data.effort || null }
            : {}
          : { effort: null }),
        // 0/null → 무제한(null), 양수 → 예산
        ...(data.monthlyBudgetUsd !== undefined
          ? { monthlyBudgetUsd: data.monthlyBudgetUsd || null }
          : {}),
      },
    });
    return this.toDto(updated);
  }

  /**
   * 실행에 쓸 모델·effort 해석: 프로젝트 지정 계정 → 실행 사용자 활성 계정 순.
   * 계정에 지정이 없으면 null(호출부가 env 기본값으로 폴백).
   *
   * effortSupported=false면 호출부는 env 기본 effort로 폴백하지 않고 effort를
   * 아예 보내지 않아야 한다. 이 검증 이전에 저장된 조합과, 계정은 Haiku인데
   * effort는 전역 기본에서 오는 경우를 함께 막는다.
   */
  async getModelConfig(
    userId: string | undefined,
    accountId?: string | null,
  ): Promise<ModelConfig> {
    const acc =
      (accountId
        ? await this.prisma.claudeAccount.findUnique({ where: { id: accountId } })
        : null) ??
      (userId
        ? await this.prisma.claudeAccount.findFirst({
            where: { userId, isActive: true },
          })
        : null);
    const model = acc?.model ?? null;
    const effortSupported = modelSupportsEffort(model);
    return {
      model,
      effort: effortSupported ? (acc?.effort ?? null) : null,
      effortSupported,
    };
  }
}
