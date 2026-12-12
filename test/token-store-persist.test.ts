import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MobileApi } from "../src/infra/mobile-api.js";

/**
 * A first sign-in (auth_start → auth_exchange with no readable token store yet)
 * must persist the tokens, not just keep them in process memory. Before the
 * fix, persistTokens() returned early because tokenFile is only assigned when
 * tokens were LOADED from disk, so every MCP restart lost the session.
 */

type TokenStoreInternals = {
  accessToken?: string;
  refreshToken?: string;
  persistTokens: (expiresIn?: number) => Promise<void>;
};

const internals = (api: MobileApi) => api as unknown as TokenStoreInternals;

let dir: string;
const previousTokenFile = process.env.ALZA_TOKEN_FILE;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "alza-token-store-"));
  process.env.ALZA_TOKEN_FILE = join(dir, "tokens.json");
});

afterEach(() => {
  process.env.ALZA_TOKEN_FILE = previousTokenFile;
  rmSync(dir, { recursive: true, force: true });
});

describe("token store persistence", () => {
  it("writes the store on a fresh login that never loaded tokens from disk", async () => {
    const api = new MobileApi({ loadTokenFile: true });
    const state = internals(api);
    state.accessToken = "fresh-access-token";
    state.refreshToken = "fresh-refresh-token";

    await state.persistTokens(3600);

    const file = join(dir, "tokens.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));

    expect(stored.access_token).toBe("fresh-access-token");
    expect(stored.refresh_token).toBe("fresh-refresh-token");
    expect(stored.expires_in).toBe(3600);
    expect(typeof stored.obtained_at).toBe("string");
    expect(typeof stored.visitor_id).toBe("string");
  });

  it("stores the file with owner-only permissions", async () => {
    const api = new MobileApi({ loadTokenFile: true });
    const state = internals(api);
    state.accessToken = "fresh-access-token";

    await state.persistTokens(3600);

    const mode = statSync(join(dir, "tokens.json")).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("keeps unrelated fields already present in the store", async () => {
    const file = join(dir, "tokens.json");
    writeFileSync(file, JSON.stringify({ scope: "openid alza", token_type: "Bearer" }));

    const api = new MobileApi({ loadTokenFile: true });
    const state = internals(api);
    state.accessToken = "refreshed-access-token";

    await state.persistTokens(3600);

    const stored = JSON.parse(readFileSync(file, "utf8"));
    expect(stored.scope).toBe("openid alza");
    expect(stored.token_type).toBe("Bearer");
    expect(stored.access_token).toBe("refreshed-access-token");
  });

  it("writes nothing when the token store is disabled with ALZA_TOKEN_FILE=none", async () => {
    process.env.ALZA_TOKEN_FILE = "none";

    const api = new MobileApi({ loadTokenFile: true });
    const state = internals(api);
    state.accessToken = "fresh-access-token";

    await state.persistTokens(3600);

    expect(() => statSync(join(dir, "tokens.json"))).toThrow();
  });
});
