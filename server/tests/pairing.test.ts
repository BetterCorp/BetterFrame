import assert from "node:assert/strict";
import test from "node:test";
import { acknowledgePairing, claimPairing, confirmPairing, initiatePairing, secretHash } from "../src/shared/pairing.js";
import { PairAckBody, PairClaimBody } from "../src/shared/api-schemas.js";

test("legacy acknowledgement body may omit the secret while claims may not", () => {
  assert.equal(PairAckBody.safeParse({ code: "ABCDEFGH" }).success, true);
  assert.equal(PairClaimBody.safeParse({ code: "ABCDEFGH" }).success, false);
  assert.equal(PairAckBody.safeParse({ code: "ABCDEFGH", polling_secret: "short" }).success, false);
});

test("new pairing sessions always bind claims to a polling secret", async () => {
  let saved: { extras: Record<string, unknown> } | undefined;
  const repo = {
    getPairingCode: async () => null,
    createPairingCode: async (row: { extras: Record<string, unknown> }) => { saved = row; },
  };
  const started = await initiatePairing(repo as never, {
    proposedName: "Lobby", hardwareModel: null, capabilities: [], codeTtlSeconds: 600,
  });
  assert.ok(started.pollingSecret.length >= 32);
  assert.equal(saved?.extras["polling_secret_hash"], secretHash(started.pollingSecret));
});

test("a claimed pairing code can be retried until it expires", async () => {
  const pollingSecret = "s".repeat(43);
  const pairingCode = {
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    consumed_at: new Date().toISOString(),
    consumed_by_kiosk_id: "kiosk-1",
    kiosk_proposed_name: "Lobby",
    extras: {
      pairing_claim_encrypted: "encrypted-test",
      tenant_schema: "public",
      polling_secret_hash: secretHash(pollingSecret),
    },
  };
  const repo = {
    getPairingCode: async () => pairingCode,
    getKioskById: async () => ({ id: "kiosk-1", name: "Lobby" }),
    adapter: {
      withSearchPath: async (_schema: string, fn: () => unknown) => fn(),
    },
  };
  const secrets = {
    decryptString: () => JSON.stringify({
      kioskKey: "bf-test",
      clusterKey: "cluster-test",
      encryptKey: "encrypt-test",
    }),
  };

  const first = await claimPairing(repo as never, "ABCDEFGH", secrets as never, undefined, pollingSecret);
  const retry = await claimPairing(repo as never, "ABCDEFGH", secrets as never, undefined, pollingSecret);

  assert.deepEqual(retry, first);
  assert.equal(retry.kioskKey, "bf-test");
  assert.equal(retry.encryptKey, "encrypt-test");
  assert.equal("clusterKey" in retry, false);
});

test("claim reports expiry, corrupt envelopes and missing sessions explicitly", async () => {
  const pollingSecret = "s".repeat(43);
  const pc = { expires_at: new Date(Date.now() - 1000).toISOString(), consumed_at: null, extras: { polling_secret_hash: secretHash(pollingSecret) } };
  const repo = { getPairingCode: async () => pc };
  assert.equal((await claimPairing(repo as never, "ABCDEFGH", {} as never, undefined, pollingSecret)).status, "expired");
  pc.expires_at = new Date(Date.now() + 60_000).toISOString();
  Object.assign(pc, { consumed_at: new Date().toISOString(), extras: { pairing_claim_encrypted: "corrupt", polling_secret_hash: secretHash(pollingSecret) } });
  assert.equal((await claimPairing(repo as never, "ABCDEFGH", { decryptString: () => { throw Error("corrupt"); } } as never, undefined, pollingSecret)).status, "failed");
  assert.equal((await claimPairing({ getPairingCode: async () => null } as never, "ABCDEFGH", {} as never)).status, "expired");
});

test("confirmed claim uses delivery grace instead of the original code deadline", async () => {
  const pollingSecret = "s".repeat(43);
  const repo = {
    getPairingCode: async () => ({
      expires_at: new Date(Date.now() - 1000).toISOString(), consumed_at: new Date().toISOString(), consumed_by_kiosk_id: "kiosk-1",
      extras: { claim_expires_at: new Date(Date.now() + 60_000).toISOString(), pairing_claim_encrypted: "envelope", polling_secret_hash: secretHash(pollingSecret) },
    }),
    adapter: { withSearchPath: async (_s: string, fn: () => unknown) => fn() },
    getKioskById: async () => ({ name: "Lobby" }),
  };
  assert.equal((await claimPairing(repo as never, "ABCDEFGH", { decryptString: () => '{"kioskKey":"key"}' } as never, undefined, pollingSecret)).status, "claimed");
});

test("claim rejects code-only, wrong-secret, and legacy sessions", async () => {
  const pollingSecret = "s".repeat(43);
  const pc = {
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    consumed_at: new Date().toISOString(),
    consumed_by_kiosk_id: "kiosk-1",
    extras: { polling_secret_hash: secretHash(pollingSecret), pairing_claim_encrypted: "envelope" },
  };
  const repo = { getPairingCode: async () => pc };
  assert.equal((await claimPairing(repo as never, "ABCDEFGH", {} as never)).status, "failed");
  assert.equal((await claimPairing(repo as never, "ABCDEFGH", {} as never, undefined, "x".repeat(43))).status, "failed");
  pc.extras = { ...pc.extras, polling_secret_hash: "" };
  assert.equal((await claimPairing(repo as never, "ABCDEFGH", {} as never, undefined, pollingSecret)).status, "failed");
});

test("verified legacy kiosk can acknowledge without exposing code-only claims", async () => {
  let saved: Record<string, unknown> | undefined;
  const pc = {
    consumed_by_kiosk_id: "kiosk-1",
    extras: { tenant_schema: "public", pairing_claim_encrypted: "envelope" },
  };
  const repo = {
    transact: async (fn: () => Promise<unknown>) => fn(),
    getPairingCode: async () => pc,
    updatePairingCodeExtras: async (_code: string, extras: Record<string, unknown>) => { saved = extras; },
  };
  await assert.rejects(acknowledgePairing(repo as never, "ABCDEFGH", "other-kiosk", "public"));
  await acknowledgePairing(repo as never, "ABCDEFGH", "kiosk-1", "public");
  assert.equal(saved?.["pairing_claim_encrypted"], undefined);
  assert.ok(saved?.["acknowledged_at"]);
});

test("legacy code-only sessions cannot be confirmed after upgrade", async () => {
  const repo = {
    adapter: { withSearchPath: async (_schema: string, fn: () => Promise<unknown>) => fn() },
    transact: async (fn: () => Promise<unknown>) => fn(),
    getPairingCode: async () => ({ extras: {}, consumed_at: null }),
  };
  await assert.rejects(confirmPairing(repo as never, {} as never, {} as never, { code: "ABCDEFGH" }));
});

test("Android claims receive only their per-device encryption key", async () => {
  const pollingSecret = "s".repeat(43);
  const repo = {
    getPairingCode: async () => ({
      expires_at: new Date(Date.now() + 60_000).toISOString(), consumed_at: new Date().toISOString(), consumed_by_kiosk_id: "viewer",
      extras: { pairing_claim_encrypted: "envelope", polling_secret_hash: secretHash(pollingSecret) },
    }),
    adapter: { withSearchPath: async (_s: string, fn: () => unknown) => fn() },
    getKioskById: async () => ({ name: "Viewer", capabilities: ["android-viewer"], enabled: true }),
  };
  const result = await claimPairing(repo as never, "ABCDEFGH", { decryptString: () => JSON.stringify({ kioskKey: "device-key", encryptKey: "device-encrypt", clusterKey: "shared-secret" }) } as never, undefined, pollingSecret);
  assert.equal(result.status, "claimed");
  assert.equal(result.encryptKey, "device-encrypt");
  assert.equal("clusterKey" in result, false);
});
for (const legacyKey of [undefined, "unreadable-legacy-ciphertext"]) {
  test(`adoption and claim use only per-device keys with legacy key ${legacyKey ?? "absent"}`, async () => {
    const pollingSecret = "s".repeat(43);
    const pc: any = {
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      consumed_at: null, extras: { polling_secret_hash: secretHash(pollingSecret) }, kiosk_capabilities: [], kiosk_proposed_name: "Lobby",
    };
    let storedKey: string | undefined;
    const repo = {
      adapter: { withSearchPath: async (_s: string, fn: () => unknown) => fn() },
      transact: async (fn: () => unknown) => fn(),
      getPairingCode: async () => pc,
      getSetupExtra: async () => { assert.fail(`must not read legacy key: ${legacyKey}`); },
      kioskNameExists: async () => false,
      createKiosk: async () => ({ id: "kiosk-1", name: "Lobby" }),
      createDisplayForKiosk: async () => {},
      updateKiosk: async (_id: string, values: any) => { storedKey = values.encrypt_key_encrypted; },
      markPairingCodeClaimed: async (_code: string, id: string, extras: any) => {
        Object.assign(pc, { consumed_at: new Date().toISOString(), consumed_by_kiosk_id: id, extras });
      },
      getKioskById: async () => ({ id: "kiosk-1", name: "Lobby", enabled: true }),
    };
    const secrets = {
      encryptString: (value: string, context: string) => `${context}:${value}`,
      decryptString: (value: string, context: string) => {
        assert.notEqual(context, "cluster");
        assert.ok(value.startsWith(`${context}:`));
        return value.slice(context.length + 1);
      },
    };
    await confirmPairing(repo as never, { hashPassword: async () => "hash" } as never, secrets as never, { code: "ABCDEFGH" });
    const claim = await claimPairing(repo as never, "ABCDEFGH", secrets as never, undefined, pollingSecret);
    assert.equal(claim.status, "claimed");
    assert.equal(Buffer.from(claim.encryptKey!, "base64url").length, 32);
    assert.equal(storedKey, `kiosk-encrypt:${claim.encryptKey}`);
    assert.equal("clusterKey" in claim, false);
    assert.equal("clusterKey" in JSON.parse(secrets.decryptString(pc.extras.pairing_claim_encrypted, "pairing-claim")), false);
  });
}
