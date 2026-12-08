import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
} from "@nestjs/common";
import { ClaudeAccountService } from "./claude-account.service";
import { AddAccountDto, AddLocalCliAccountDto, UpdateAccountDto } from "./dto";
import { CurrentUser, type AuthUser } from "../auth/current-user.decorator";

@Controller("claude-accounts")
export class ClaudeAccountController {
  constructor(private readonly accounts: ClaudeAccountService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.accounts.list(user.userId);
  }

  /** setup-token 토큰 붙여넣기로 계정 추가 */
  @Post()
  add(@Body() dto: AddAccountDto, @CurrentUser() user: AuthUser) {
    return this.accounts.addAccount(user.userId, dto.token, dto.label);
  }

  /** 서버가 로컬 CLI 계정을 허용하는지. 경로 등 호스트 정보는 내리지 않는다. */
  @Get("local-cli")
  localCliStatus(): { enabled: boolean } {
    return { enabled: this.accounts.isLocalCliEnabled() };
  }

  /** 서버에 로그인된 claude CLI로 실행하는 계정 추가(서버 스위치가 켜져 있을 때만) */
  @Post("local-cli")
  addLocalCli(
    @Body() dto: AddLocalCliAccountDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.accounts.addLocalCliAccount(user.userId, dto.label);
  }

  @Patch(":id")
  update(
    @Param("id") id: string,
    @Body() dto: UpdateAccountDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.accounts.update(id, user.userId, dto);
  }

  @Post(":id/activate")
  async activate(@Param("id") id: string, @CurrentUser() user: AuthUser) {
    await this.accounts.activate(user.userId, id);
    return { ok: true };
  }

  @Delete(":id")
  async remove(@Param("id") id: string, @CurrentUser() user: AuthUser) {
    await this.accounts.remove(user.userId, id);
    return { ok: true };
  }
}
