import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// magister-sso.ts imports the helper scripts with `?raw`; register the test
// resolve/load hook before importing it.
register("./dompurify-resolve-hook.ts", import.meta.url);
const sso = await import("./magister-sso.ts");

const CMD_RAW = readFileSync(
  new URL("./sso-helper/friday-sso-login.cmd", import.meta.url),
  "utf8",
);
const SH_RAW = readFileSync(
  new URL("./sso-helper/friday-sso-login.sh", import.meta.url),
  "utf8",
);
const COMMAND_RAW = readFileSync(
  new URL("./sso-helper/friday-sso-login.command", import.meta.url),
  "utf8",
);
const REALISTIC_URL =
  "https://accounts.magister.net/connect/authorize" +
  "?client_id=M6LOAPP" +
  "&redirect_uri=m6loapp%3A%2F%2Foauth2redirect%2F" +
  "&scope=openid%20profile%20offline_access%20magister.mobile%20magister.ecs" +
  "&response_type=code%20id_token" +
  "&state=abc123&nonce=def456&code_challenge=ghi789&code_challenge_method=S256";

class MemoryStorage {
  private data = new Map<string, string>();
  get length(): number {
    return this.data.size;
  }
  clear(): void {
    this.data.clear();
  }
  getItem(key: string): string | null {
    return this.data.has(key) ? (this.data.get(key) ?? null) : null;
  }
  key(index: number): string | null {
    return Array.from(this.data.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  setItem(key: string, value: string): void {
    this.data.set(key, String(value));
  }
}

const originalSessionStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  "sessionStorage",
);

function installSessionStorage(storage: unknown): void {
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    writable: true,
    value: storage,
  });
}

function restoreSessionStorage(): void {
  if (originalSessionStorage) {
    Object.defineProperty(globalThis, "sessionStorage", originalSessionStorage);
  } else {
    delete (globalThis as Record<string, unknown>).sessionStorage;
  }
}

test("createMagisterSsoStart bouwt exact de Rust-authorize-URL", async () => {
  const now = 1_700_000_000_000;
  const start = await sso.createMagisterSsoStart(now);
  assert.equal(start.attempt.createdAt, now);
  assert.match(start.attempt.verifier, /^[A-Za-z0-9]{64}$/);
  assert.match(start.attempt.state, /^[A-Za-z0-9]{50}$/);
  assert.match(start.attempt.nonce, /^[A-Za-z0-9]{32}$/);
  const challenge = createHash("sha256")
    .update(start.attempt.verifier)
    .digest("base64url");
  const expected =
    "https://accounts.magister.net/connect/authorize" +
    "?client_id=M6LOAPP" +
    "&redirect_uri=m6loapp%3A%2F%2Foauth2redirect%2F" +
    "&scope=openid%20profile%20offline_access%20magister.mobile%20magister.ecs" +
    "&response_type=code%20id_token" +
    `&state=${start.attempt.state}` +
    `&nonce=${start.attempt.nonce}` +
    `&code_challenge=${challenge}` +
    "&code_challenge_method=S256";
  assert.equal(start.url, expected);
  assert.ok(start.url.includes("%20"));
  assert.ok(!start.url.includes("+"));
});

test("createMagisterSsoStart geeft Nederlandse fout zonder crypto", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  try {
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    await assert.rejects(
      () => sso.createMagisterSsoStart(123),
      /Veilige willekeurige getallen zijn niet beschikbaar\./,
    );
  } finally {
    if (descriptor) {
      Object.defineProperty(globalThis, "crypto", descriptor);
    } else {
      delete (globalThis as Record<string, unknown>).crypto;
    }
  }
});

test("parseMagisterSsoPaste leest bare URL, console-regel en location-header", () => {
  const expectedState = "StateABC123";
  const code = "CodeValue456";
  const bare = `m6loapp://oauth2redirect/#code=${code}&state=${expectedState}&id_token=a.b.c`;
  assert.deepEqual(sso.parseMagisterSsoPaste(bare, expectedState), {
    code,
    state: expectedState,
  });

  const consoleLine = `Failed to launch 'm6loapp://oauth2redirect/#code=${code}&state=${expectedState}' because the scheme does not have a registered handler.`;
  assert.deepEqual(sso.parseMagisterSsoPaste(consoleLine, expectedState), {
    code,
    state: expectedState,
  });

  const headerLine = `location: m6loapp://oauth2redirect/?code=${code}&state=${expectedState}`;
  assert.deepEqual(sso.parseMagisterSsoPaste(headerLine, expectedState), {
    code,
    state: expectedState,
  });

  const upper = `M6LOAPP://oauth2redirect/#code=${code}&state=${expectedState}`;
  assert.deepEqual(sso.parseMagisterSsoPaste(upper, expectedState), {
    code,
    state: expectedState,
  });
});

test("parseMagisterSsoPaste weigert verkeerde state, ontbrekende link en afgekapte link", () => {
  const code = "GeheimeCode999";
  const expectedState = "StateABC123";
  const wrongState = `m6loapp://oauth2redirect/#code=${code}&state=AndereState`;
  assert.throws(
    () => sso.parseMagisterSsoPaste(wrongState, expectedState),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Download het hulpprogramma opnieuw\./);
      assert.ok(!err.message.includes(code));
      assert.ok(!err.message.includes("m6loapp://"));
      return true;
    },
  );

  assert.throws(
    () =>
      sso.parseMagisterSsoPaste("hier staat geen enkele link", expectedState),
    /Geen Magister-loginlink gevonden\./,
  );

  for (const suffix of ["…", "..."]) {
    const cutOff = `m6loapp://oauth2redirect/#code=${code}&state=${expectedState}${suffix}`;
    assert.throws(
      () => sso.parseMagisterSsoPaste(cutOff, expectedState),
      /afgekapt/,
    );
  }

  const oauthError = `m6loapp://oauth2redirect/#error=access_denied&code=${code}&state=${expectedState}`;
  assert.throws(
    () => sso.parseMagisterSsoPaste(oauthError, expectedState),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(
        err.message,
        /Magister-login is geweigerd \(access_denied\)\./,
      );
      assert.ok(!err.message.includes(code));
      assert.ok(!err.message.includes("m6loapp://"));
      return true;
    },
  );

  assert.throws(
    () =>
      sso.parseMagisterSsoPaste(
        `m6loapp://oauth2redirect/#state=${expectedState}`,
        expectedState,
      ),
    /geen inlogcode/,
  );
  assert.throws(
    () =>
      sso.parseMagisterSsoPaste(
        `m6loapp://oauth2redirect/#code=${code}`,
        expectedState,
      ),
    /geen controlecode/,
  );
});

test("Magister SSO-attempt opslaan, laden en wissen", () => {
  const storage = new MemoryStorage();
  installSessionStorage(storage);
  try {
    const now = 5_000_000;
    const attempt = {
      verifier: "v".repeat(64),
      state: "s".repeat(50),
      nonce: "n".repeat(32),
      createdAt: now,
    };
    sso.saveMagisterSsoAttempt(attempt);
    assert.deepEqual(sso.loadMagisterSsoAttempt(now + 1_000), attempt);
    assert.equal(
      storage.getItem(sso.MAGISTER_SSO_ATTEMPT_KEY),
      JSON.stringify(attempt),
    );

    sso.clearMagisterSsoAttempt();
    assert.equal(sso.loadMagisterSsoAttempt(now), null);
    assert.equal(storage.getItem(sso.MAGISTER_SSO_ATTEMPT_KEY), null);
  } finally {
    restoreSessionStorage();
  }
});

test("verlopen of beschadigd Magister SSO-attempt wordt geweigerd en opgeruimd", () => {
  const storage = new MemoryStorage();
  installSessionStorage(storage);
  try {
    const createdAt = 1_000_000;
    const attempt = {
      verifier: "v".repeat(64),
      state: "s".repeat(50),
      nonce: "n".repeat(32),
      createdAt,
    };
    sso.saveMagisterSsoAttempt(attempt);
    assert.equal(
      sso.loadMagisterSsoAttempt(createdAt + sso.MAGISTER_SSO_TTL_MS + 1),
      null,
    );
    assert.equal(storage.getItem(sso.MAGISTER_SSO_ATTEMPT_KEY), null);

    const future = { ...attempt, createdAt: createdAt + 61_000 };
    sso.saveMagisterSsoAttempt(future);
    assert.equal(sso.loadMagisterSsoAttempt(createdAt), null);

    storage.setItem(sso.MAGISTER_SSO_ATTEMPT_KEY, '{"verifier":"kort"}');
    assert.equal(sso.loadMagisterSsoAttempt(createdAt), null);
    assert.equal(storage.getItem(sso.MAGISTER_SSO_ATTEMPT_KEY), null);
  } finally {
    restoreSessionStorage();
  }
});

test("buildMagisterSsoHelperScript vult alleen de loginregel in", () => {
  const cmd = sso.buildMagisterSsoHelperScript("cmd", REALISTIC_URL);
  const expectedCmd = CMD_RAW.replace(
    "$LoginUrl = ''",
    `$LoginUrl = '${REALISTIC_URL}'`,
  );
  assert.equal(cmd, expectedCmd);
  assert.ok(cmd.includes("\r\n"));
  assert.ok(!cmd.replace(/\r\n/g, "").includes("\n"));
  assert.ok(cmd.includes("$LoginUrl = 'https://accounts.magister.net/"));
  assert.ok(
    cmd.includes("TESTMODUS: de code hieronder kan niet gebruikt worden"),
  );

  const sh = sso.buildMagisterSsoHelperScript("sh", REALISTIC_URL);
  const expectedSh = SH_RAW.replace(
    "LOGIN_URL=''",
    `LOGIN_URL='${REALISTIC_URL}'`,
  );
  assert.equal(sh, expectedSh);
  assert.ok(!sh.includes("\r"));
  assert.ok(sh.includes('if [ -z "$LOGIN_URL" ]; then'));
  assert.ok(sh.includes("state=fridaytest"));
  assert.ok(
    sh.includes("TESTMODUS: de code hieronder kan niet gebruikt worden"),
  );

  const command = sso.buildMagisterSsoHelperScript("command", REALISTIC_URL);
  const expectedCommand = COMMAND_RAW.replace(
    "LOGIN_URL=''",
    `LOGIN_URL='${REALISTIC_URL}'`,
  );
  assert.equal(command, expectedCommand);
  assert.ok(!command.includes("\r"));
  assert.ok(command.includes('if [ -z "$LOGIN_URL" ]; then'));
  assert.ok(command.includes("state=fridaytest"));
  assert.ok(command.includes("on open location theURL"));
  assert.ok(
    command.includes("TESTMODUS: de code hieronder kan niet gebruikt worden"),
  );

  assert.equal(sso.MAGISTER_SSO_HELPER_FILENAMES.cmd, "friday-sso-login.cmd");
  assert.equal(sso.MAGISTER_SSO_HELPER_FILENAMES.sh, "friday-sso-login.sh");
  assert.equal(
    sso.MAGISTER_SSO_HELPER_FILENAMES.command,
    "friday-sso-login.command",
  );
});

test("buildMagisterSsoHelperScript weigert quotes, witruimte en lege URL", () => {
  for (const kind of ["cmd", "sh", "command"] as const) {
    for (const bad of [
      "https://accounts.magister.net/?a='b'",
      "https://accounts.magister.net/?a=b c",
      "https://accounts.magister.net/?a=b\nc",
      "",
    ]) {
      assert.throws(
        () => sso.buildMagisterSsoHelperScript(kind, bad),
        /ongeldig voor het hulpprogramma/,
      );
    }
  }
});
