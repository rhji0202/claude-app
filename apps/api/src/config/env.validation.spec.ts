import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { validateEnv } from "./env.validation";

/** 부팅에 필요한 최소 env. */
const REQUIRED = {
  DATABASE_URL: "postgresql://localhost/test",
  ENCRYPTION_KEY: "dGVzdC1lbmNyeXB0aW9uLWtleS0zMmJ5dGVzLWxlbiE=",
  JWT_SECRET: "test-jwt-secret-at-least-32-characters-long",
};

describe("validateEnv — 로컬 CLI 설정", () => {
  describe("CLAUDE_LOCAL_CLI_ENABLED", () => {
    it("미설정이면 꺼짐", () => {
      expect(validateEnv(REQUIRED).CLAUDE_LOCAL_CLI_ENABLED).toBe(false);
    });

    it("빈 값은 미설정과 같이 꺼짐(CLAUDE_CLI_PATH와 같은 규칙)", () => {
      expect(
        validateEnv({ ...REQUIRED, CLAUDE_LOCAL_CLI_ENABLED: "" })
          .CLAUDE_LOCAL_CLI_ENABLED,
      ).toBe(false);
    });

    it('"false"는 꺼짐(문자열이 truthy라고 켜지면 안 된다)', () => {
      expect(
        validateEnv({ ...REQUIRED, CLAUDE_LOCAL_CLI_ENABLED: "false" })
          .CLAUDE_LOCAL_CLI_ENABLED,
      ).toBe(false);
    });

    it('"true"는 켜짐', () => {
      expect(
        validateEnv({ ...REQUIRED, CLAUDE_LOCAL_CLI_ENABLED: "true" })
          .CLAUDE_LOCAL_CLI_ENABLED,
      ).toBe(true);
    });

    it.each(["1", "yes", "TRUE", " "])("%p는 부팅을 막는다", (v) => {
      expect(() =>
        validateEnv({ ...REQUIRED, CLAUDE_LOCAL_CLI_ENABLED: v }),
      ).toThrow("CLAUDE_LOCAL_CLI_ENABLED");
    });
  });

  describe("CLAUDE_CLI_PATH", () => {
    let dir: string;
    let exe: string;
    let plain: string;

    beforeAll(() => {
      dir = mkdtempSync(path.join(tmpdir(), "cli-path-"));
      exe = path.join(dir, "claude");
      writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 });
      plain = path.join(dir, "not-executable");
      writeFileSync(plain, "", { mode: 0o644 });
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it("미설정·빈 값이면 undefined(SDK 내장 CLI)", () => {
      expect(validateEnv(REQUIRED).CLAUDE_CLI_PATH).toBeUndefined();
      expect(
        validateEnv({ ...REQUIRED, CLAUDE_CLI_PATH: "" }).CLAUDE_CLI_PATH,
      ).toBeUndefined();
    });

    it("실행 가능한 파일의 절대경로면 그대로", () => {
      expect(
        validateEnv({ ...REQUIRED, CLAUDE_CLI_PATH: exe }).CLAUDE_CLI_PATH,
      ).toBe(exe);
    });

    it("없는 경로·디렉터리·상대경로는 부팅을 막는다", () => {
      for (const p of [path.join(dir, "missing"), dir, "claude"])
        expect(() =>
          validateEnv({ ...REQUIRED, CLAUDE_CLI_PATH: p }),
        ).toThrow("CLAUDE_CLI_PATH");
    });

    // Windows는 실행 권한 비트가 없어 X_OK가 존재 여부만 본다.
    (process.platform === "win32" ? it.skip : it)(
      "실행 권한이 없는 파일은 부팅을 막는다",
      () => {
        expect(() =>
          validateEnv({ ...REQUIRED, CLAUDE_CLI_PATH: plain }),
        ).toThrow("CLAUDE_CLI_PATH");
      },
    );
  });
});
