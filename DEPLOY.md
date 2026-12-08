# 배포 가이드

이 앱은 **Next.js 프론트(apps/web)** + **NestJS 백엔드(apps/api)** + **PostgreSQL** 구성입니다.
백엔드는 상시 프로세스(동적 크론 + 에이전트 CLI 서브프로세스 실행)가 필요해
**서버리스(Vercel)에 백엔드를 올릴 수 없습니다.** 두 가지 배포 방식이 있습니다.

---

## 선택 A — Vercel(프론트) + 상시 호스트(백엔드)

### A-1. 백엔드 → Render (예시)

1. `render.yaml`이 저장소에 있으므로 Render 대시보드 → **New > Blueprint** → 저장소 연결.
2. 생성되는 `claude-db`(Postgres) + `claude-api`(Docker) 확인.
3. 백엔드 환경변수 입력:
   - `ENCRYPTION_KEY` = `openssl rand -base64 32` 결과 (32바이트 base64)
   - `WEB_ORIGIN` = Vercel 프론트 도메인 (예: `https://claude-app.vercel.app`)
   - `ANTHROPIC_OAUTH_TOKEN` = (선택) 활성 Claude 계정이 없을 때 폴백 OAuth 토큰
   - `DATABASE_URL`, `JWT_SECRET`은 자동 연결/생성됨
4. 배포되면 API 주소 확인 (예: `https://claude-api.onrender.com`). 마이그레이션은
   컨테이너 시작 시 `prisma migrate deploy`로 자동 적용됩니다.

> Railway/Fly.io도 동일 개념 — `apps/api/Dockerfile`을 그대로 쓰면 됩니다.

### A-2. 프론트 → Vercel

1. Vercel → New Project → 저장소 연결.
2. **Root Directory = `apps/web`** 로 설정 (pnpm 워크스페이스는 자동으로 루트에서 설치됨).
3. 환경변수: `NEXT_PUBLIC_API_URL = https://<백엔드주소>/api`
   (예: `https://claude-api.onrender.com/api`) — **빌드 시점에 박히므로 먼저 설정**.
4. Deploy. `apps/web/vercel.json`이 install/build 명령을 지정합니다.

### A-3. 연결 확인
- 백엔드 `WEB_ORIGIN`에 Vercel 도메인이 포함돼야 CORS 통과 (`main.ts`에서 처리).

---

## 선택 B — 한 호스트에 전부 (Docker Compose)

Vercel 없이 web+api+db를 한 곳에서 실행합니다. 로컬 개발에도 동일하게 사용.

```bash
export ENCRYPTION_KEY=$(openssl rand -base64 32)
export JWT_SECRET=$(openssl rand -hex 32)
# (선택) export ANTHROPIC_OAUTH_TOKEN=sk-ant-oat01-...
docker compose up --build
#   web → http://localhost:3000
#   api → http://localhost:3001/api
```

외부 배포 시에는 `docker-compose.yml`의 `web.build.args.NEXT_PUBLIC_API_URL`을
실제 공개 API 주소로 바꿔서 빌드하세요(프론트에 정적으로 박히므로).

---

## 환경변수 요약

### 백엔드 (apps/api)
| 변수 | 필수 | 설명 |
|---|---|---|
| `DATABASE_URL` | ✅ | PostgreSQL 접속 URL |
| `ENCRYPTION_KEY` | ✅ | 자격증명 암호화 키. `openssl rand -base64 32` (32바이트 base64) |
| `JWT_SECRET` | ✅ | JWT 서명 시크릿 |
| `JWT_EXPIRES_IN` |  | 토큰 만료 (기본 `7d`) |
| `WEB_ORIGIN` |  | CORS 허용 오리진(쉼표 구분). 프론트 도메인 |
| `ANTHROPIC_OAUTH_TOKEN` |  | 활성 Claude 계정이 없을 때 폴백 OAuth 토큰 |
| `CLAUDE_LOCAL_CLI_ENABLED` |  | `true`면 '로컬 CLI' 계정 허용. 모든 사용자가 호스트에 로그인된 claude CLI(운영자 구독)로 실행. `true`/`false`만 받음, 기본 `false`. 아래 [로컬 CLI 로그인으로 실행](#로컬-cli-로그인으로-실행-선택) 참고 |
| `CLAUDE_CLI_PATH` |  | 실행에 쓸 claude 실행 파일의 절대경로. 미설정 시 SDK 내장 CLI. 부팅 시 실행 가능한지 확인 |
| `PORT` |  | 기본 3001 |

### 프론트 (apps/web)
| 변수 | 필수 | 설명 |
|---|---|---|
| `NEXT_PUBLIC_API_URL` | ✅ | 백엔드 API 베이스 URL (예: `https://.../api`). **빌드 시점 주입** |

---

## 에이전트 실행에 대한 주의

에이전트 실제 실행은 백엔드 호스트에서 Claude Code CLI 서브프로세스를 띄우고,
프로젝트별 작업 디렉터리(`cwd`, git 체크아웃)에서 동작합니다. 따라서 백엔드 호스트는
**컨테이너/VM(상시 프로세스 + 쓰기 가능 파일시스템)** 이어야 하며, 서버리스에서는
동작하지 않습니다. 관리·공유·이슈 등록 등 나머지 기능은 제약이 없습니다.

## 로컬 CLI 로그인으로 실행 (선택)

`CLAUDE_LOCAL_CLI_ENABLED=true`면 사용자가 계정 화면에서 토큰 대신 **로컬 CLI** 계정을
연결할 수 있습니다. 이 계정으로 실행하면 토큰 없이, 백엔드 호스트에 로그인된 claude CLI
(`~/.claude/.credentials.json`)로 인증합니다.

- **과금**: 모든 사용자의 로컬 CLI 실행이 서버 운영자의 Claude 구독으로 과금되고, 그 구독의
  사용 한도를 함께 씁니다. 켜기 전에 확인하세요.
- **컨테이너(Docker·Render)**: 이미지에는 `~/.claude`가 없으므로 운영자가 로그인 정보를 넣어야 합니다.
  컨테이너는 root로 실행되어 경로는 `/root/.claude`입니다.
  - 호스트의 `~/.claude`를 쓰기 가능하게 마운트합니다. CLI가 토큰을 갱신하며 파일을 다시 씁니다.

    ```yaml
    # docker-compose.yml의 api 서비스
    environment:
      CLAUDE_LOCAL_CLI_ENABLED: "true"
    volumes:
      - ~/.claude:/root/.claude
    ```

  - 또는 컨테이너 안에서 `claude auth login`으로 한 번 로그인합니다(이미지에 `claude` 명령이
    없으면 설치 필요). 재배포 후에도 남도록 `/root/.claude`는 영구 디스크여야 합니다
    (Render는 Persistent Disk를 이 경로에 붙입니다).
  - 로그인 정보를 다른 경로에 두면 `CLAUDE_CONFIG_DIR`로 지정합니다. 이 값은 로컬 CLI 실행에만 넘어갑니다.
- 스위치를 끄면 로컬 CLI 계정의 실행은 오류로 끝납니다. 다른 토큰으로 대신 실행하지 않습니다.
