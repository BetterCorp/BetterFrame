import assert from "node:assert/strict";
import test from "node:test";
import { acknowledgeIoBox, bindIoBoxProvisioning, claimIoBox, registerIoBoxProvisioning } from "../src/shared/iobox-pairing.js";
import { secretHash } from "../src/shared/pairing.js";
import { IoBoxAnnounceBody, IoBoxPairClaimBody } from "../src/shared/api-schemas.js";

test("network enrollment requires the administrator-bound device secret", async () => {
  const serial = "device-1";
  const deviceSecret = "a".repeat(64);
  let savedHash: string | undefined;
  let authorized = false;
  let paired = false;
  let issued = false;
  const repo = {
    transact: async (fn: () => Promise<unknown>) => fn(),
    adapter: {
      get: async (query: string) => query.includes("iobox_serials")
        ? { paired_iobox_id: paired ? "box-1" : null }
        : savedHash ? { provisioning_secret_hash: savedHash, authorized_at: authorized ? "now" : null, claim_encrypted: issued ? "envelope" : null } : undefined,
      run: async (query: string, params: unknown[]) => {
        savedHash = String(params[query.startsWith("INSERT") ? 1 : 0]);
        authorized = true;
      },
    },
  };

  await assert.rejects(bindIoBoxProvisioning(repo as never, serial, deviceSecret));
  savedHash = secretHash("b".repeat(64)); // Existing unapproved network claim.
  await assert.rejects(bindIoBoxProvisioning(repo as never, serial, deviceSecret));
  await assert.rejects(registerIoBoxProvisioning(repo as never, serial, "short"));
  await registerIoBoxProvisioning(repo as never, serial, deviceSecret);
  assert.notEqual(savedHash, deviceSecret);
  await assert.rejects(bindIoBoxProvisioning(repo as never, serial));
  await assert.rejects(bindIoBoxProvisioning(repo as never, serial, "b".repeat(64)));
  await bindIoBoxProvisioning(repo as never, serial, deviceSecret);
  await registerIoBoxProvisioning(repo as never, serial, "b".repeat(64));
  await assert.rejects(bindIoBoxProvisioning(repo as never, serial, deviceSecret));
  paired = true;
  await assert.rejects(registerIoBoxProvisioning(repo as never, serial, deviceSecret));
  paired = false;
  issued = true;
  await assert.rejects(registerIoBoxProvisioning(repo as never, serial, deviceSecret));

  issued = false;
  savedHash = undefined;
  authorized = false;
  await registerIoBoxProvisioning(repo as never, serial, deviceSecret.toUpperCase());
  await bindIoBoxProvisioning(repo as never, serial, deviceSecret);
  await bindIoBoxProvisioning(repo as never, serial, deviceSecret.toUpperCase());
});

test("claim, acknowledgement and wire validation accept only equivalent hex secrets", async () => {
  const secret = "a".repeat(64);
  for (const schema of [IoBoxAnnounceBody, IoBoxPairClaimBody]) {
    assert.equal(schema.safeParse({ serial: "device-1", provisioning_secret: secret.toUpperCase() }).success, true);
    assert.equal(schema.safeParse({ serial: "device-1", provisioning_secret: "z".repeat(64) }).success, false);
    assert.equal(schema.safeParse({ serial: "device-1" }).success, false);
  }
  let acknowledged = false;
  const repo = {
    transact: async (fn: () => Promise<unknown>) => fn(),
    adapter: {
      get: async (query: string) => query.includes("iobox_serials")
        ? { serial: "device-1" }
        : { provisioning_secret_hash: secretHash(secret), authorized_at: "now", claim_encrypted: "envelope" },
      run: async () => { acknowledged = true; },
      withSearchPath: async (_schema: string, fn: () => Promise<unknown>) => fn(),
    },
    getIoBoxSerial: async () => ({ paired_iobox_id: "box-1", paired_tenant_id: "tenant-1" }),
    getTenantById: async () => ({ is_active: true, schema_name: "tenant_1" }),
    getIoBoxById: async () => ({ enabled: true }),
  };
  const secrets = { decryptString: () => JSON.stringify({ status: "claimed", iobox_id: "box-1" }) };
  const claim = await claimIoBox(repo as never, {} as never, secrets as never, {
    serial: "device-1", provisioning_secret: secret.toUpperCase(),
  }, { id: "tenant-1", slug: "tenant", schema_name: "tenant_1" });
  assert.equal(claim["iobox_id"], "box-1");
  await acknowledgeIoBox(repo as never, "device-1", "box-1", "tenant-1", secret.toUpperCase());
  assert.equal(acknowledged, true);
});
