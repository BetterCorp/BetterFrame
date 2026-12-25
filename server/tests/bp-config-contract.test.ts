import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { createRequire, findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";
import test from "node:test";
import * as av from "anyvali";
import {
  assertNoConfigOverrides,
  configOverridePaths,
  createConfigSchema,
  pveOverridable,
} from "@bsb/base";
import { BetterPortalConfigSchema } from "@betterportal/plugin-bsb";
import { Config } from "../src/plugins/service-betterportal-frame/index.js";
import { Config as AdminConfig } from "../src/plugins/service-admin-http/index.js";
import { Config as ApiConfig } from "../src/plugins/service-api-http/index.js";
import { Config as CoordinatorConfig } from "../src/plugins/service-coordinator-ws/index.js";
import { FrameTenantConfigSchemas } from "../src/plugins/service-betterportal-frame/config.js";

const require = createRequire(import.meta.url);
const previewPaths = [
  "betterportal.controlPlaneUrl",
  "betterportal.previewConfigKey",
  "betterportal.serviceApiKey",
];

test("BP schemas share Frame's BSB and AnyVali runtime instances", async () => {
  for (const [dependency, expected] of [
    ["@betterportal/plugin-bsb", "12.1.0"], ["@betterportal/framework", "12.1.0"],
    ["@bsb/base", "9.10.0"], ["anyvali", "1.2.0"],
  ] as const) {
    const installed = JSON.parse(await readFile(findPackageJSON(dependency, import.meta.url)!, "utf8"));
    assert.equal(installed.version, expected, dependency);
  }
  for (const dependency of ["@betterportal/plugin-bsb", "@betterportal/framework", "@bsb/base"]) {
    const fromDependency = pathToFileURL(require.resolve(dependency));
    assert.equal(
      await realpath(findPackageJSON("anyvali", fromDependency)!),
      await realpath(findPackageJSON("anyvali", import.meta.url)!),
    );
  }
  assert.equal(
    createRequire(require.resolve("@betterportal/plugin-bsb")).resolve("@bsb/base"),
    require.resolve("@bsb/base"),
  );
});

test("pinned BP schema matches runtime composition and limits preview eligibility", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const pin = pkg.bsb.schemaPackages.find((entry: { package: string }) => entry.package === "@betterportal/plugin-bsb");
  const artifact = await readFile(require.resolve("@betterportal/plugin-bsb/bsb/config-schemas.json"));
  assert.equal(createHash("sha256").update(artifact).digest("hex"), pin.sha256);
  assert.equal(pkg.dependencies[pin.package], pin.version);
  const provider = JSON.parse(artifact.toString()).schemas.find((entry: { name: string }) => entry.name === "BetterPortalConfigSchema");
  assert.deepEqual(av.exportSchema(BetterPortalConfigSchema), provider.document);

  for (const serviceConfig of [AdminConfig, ApiConfig, CoordinatorConfig]) {
    const schema = new serviceConfig("", "", "", "fixture").validationSchema;
    assert.deepEqual(configOverridePaths(av.exportSchema(schema)), []);
  }
  const schema = new Config("", "", "", "service-betterportal-frame").validationSchema;
  assert.deepEqual(configOverridePaths(av.exportSchema(schema)), previewPaths);
  const parsed = schema.parse({
    installationId: "synthetic-installation",
    userIsolationEnabled: true,
    betterportal: { userIsolationEnabled: true },
  });
  assert.deepEqual(parsed.existingTenantBindings, []);
  assert.deepEqual(parsed.existingResourceOwners, []);
  assert.equal(Object.hasOwn(parsed, "userIsolationEnabled"), false);
  assert.equal(Object.hasOwn(parsed.betterportal!, "userIsolationEnabled"), false);
  const access = FrameTenantConfigSchemas.find((entry) => entry.id === "frame.tenant.access")!;
  const isolation = access.fields!.find((field) => field.key === "userIsolationEnabled")!;
  assert.equal(isolation.defaultValue, false);
  assert.equal(isolation.visibility, "protected");
  assert.equal(isolation.ownership, "bp");
});

test("preview annotations cannot reintroduce legacy lists, container grants or event grants", () => {
  assert.throws(() => createConfigSchema(
    // Exercise older JavaScript consumers that are not protected by TS's never type.
    { name: "synthetic", description: "fixture", envOverridePaths: ["value"] } as never,
    av.object({ value: av.string() }),
  ), /pveOverridable/);
  assert.throws(() => configOverridePaths(av.exportSchema(av.object({
    bindings: av.array(av.string()).metadata({ "bsb.pveOverridable": true }),
  }))), /scalar/);
  assert.throws(() => assertNoConfigOverrides(av.exportSchema(av.object({
    value: pveOverridable(av.string()),
  }))), /only valid on config/);
});
