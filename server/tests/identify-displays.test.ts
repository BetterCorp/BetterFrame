import assert from "node:assert/strict";
import test from "node:test";
import { H3 } from "h3";
import { registerAdminRoutes } from "../src/plugins/service-admin-http/routes-admin.js";
import { getCoordinator, setCoordinator } from "../src/shared/coordinator-registry.js";
import type { Kiosk } from "../src/shared/types.js";
import { KioskEditPage, KiosksPage } from "../src/web-templates/admin-pages.js";

test("isolates temporary identification to the selected kiosk and includes disabled displays", async (t) => {
  const coordinator = getCoordinator();
  t.after(() => setCoordinator(coordinator));
  const app = new H3();
  const displays = [
    { name: "Camera wall", native_name: "DP-1", index: 0, is_enabled: true },
    { name: "Spare screen", native_name: "DP-2", index: 1, is_enabled: false },
  ];
  registerAdminRoutes(app, {
    repo: {
      getKioskById: async (id: string) => id === "missing" ? null : ({
        id, name: "Control room", capabilities: id === "legacy" ? [] : ["identify-displays-v1"],
      }),
      listDisplaysForKiosk: async (id: string) => {
        assert.equal(id, "kiosk");
        return displays;
      },
    },
  } as never);
  const commands: unknown[] = [];
  let online = true;
  setCoordinator({
    ...coordinator,
    requestKiosk: async <T>(id: string, command: object) => {
      commands.push({ id, ...command });
      if (!online) throw new Error("kiosk is not connected");
      return { visible_displays: 2 } as T;
    },
  });
  const post = (id: string, action: string) => app.request(
    `http://bf.test/admin/kiosks/${id}/identify-displays/${action}`, { method: "POST" },
  );
  assert.equal((await post("missing", "show")).status, 404);
  assert.equal((await post("kiosk", "toggle")).status, 400);
  assert.match(await (await post("legacy", "show")).text(), /Update this kiosk/);
  assert.deepEqual(commands, []);

  assert.match(await (await post("kiosk", "show")).text(), /2 displays/);
  assert.match(await (await post("kiosk", "hide")).text(), /hidden/);
  assert.deepEqual(commands, [
    { id: "kiosk", type: "identify-displays", command: {
      action: "show", kiosk_name: "Control room",
      displays: displays.map(({ name, native_name, index }) => ({ name, native_name, index })),
    } },
    { id: "kiosk", type: "identify-displays", command: { action: "hide" } },
  ]);
  online = false;
  assert.match(await (await post("kiosk", "show")).text(), /did not respond/);
});

test("places display identification on each supported kiosk", () => {
  const kiosk = { id: "first", name: "Control room", capabilities: ["identify-displays-v1"] } as Kiosk;
  const other = { ...kiosk, id: "second" };
  const legacy = { ...kiosk, id: "legacy", capabilities: [] };
  const listing = String(KiosksPage({ user: "admin", kiosks: [kiosk, other, legacy], pendingCodes: [] }));
  const detail = String(KioskEditPage({ user: "admin", kiosk, labels: [], allLabels: [] }));
  assert.match(listing, /hx-post="\/admin\/kiosks\/first\/identify-displays\/show">Show display identification/);
  assert.match(listing, /hx-post="\/admin\/kiosks\/second\/identify-displays\/hide">Hide display identification/);
  assert.match(listing, /hx-target="#identify-displays-second-status"/);
  assert.doesNotMatch(listing, /\/kiosks\/legacy\/identify-displays/);
  assert.match(detail, /Edit Kiosk[\s\S]*Show display identification[\s\S]*<h2[^>]*>Displays<\/h2>/);
});
