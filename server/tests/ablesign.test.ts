import assert from "node:assert/strict";
import test from "node:test";
import { headlessPairScreen } from "../src/shared/ablesign.js";

test("AbleSign pairs unattended using the current hosted player version and one pairing secret", async (t) => {
  const calls: string[] = [];
  let pairingSecret: string;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    calls.push(url);
    switch (url) {
      case "https://player.ablesign.tv/":
        return new Response('<script type="module" crossorigin src="/assets/index-new.js"></script>');
      case "https://player.ablesign.tv/assets/index-new.js":
        return new Response('const $version="83",name="3.1.4",client={headers:{"x-app-version":$version}};const body={softwareVersionCode:$version,softwareVersionName:name};');
      case "https://api.ablesign.tv/api/screens/registration": {
        const body = JSON.parse(String(init?.body));
        assert.equal(new Headers(init?.headers).get("x-app-version"), "83");
        assert.equal(body.softwareVersionCode, "83");
        assert.equal(body.softwareVersionName, "3.1.4");
        assert.match(body.pairingSecret, /^[a-f0-9]{64}$/);
        pairingSecret = body.pairingSecret;
        return Response.json({ code: 12345 });
      }
      case "https://api.ablesign.tv/api/v1/screens":
        assert.equal(JSON.parse(String(init?.body)).registrationCode, "012345");
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer example-key");
        return Response.json({ data: { id: 8, title: "Test", orientation: "landscape" } });
      case "https://api.ablesign.tv/api/screens/registration/012345":
        assert.equal(new Headers(init?.headers).get("x-app-version"), "83");
        assert.equal(new Headers(init?.headers).get("x-pairing-secret"), pairingSecret);
        return Response.json({ screenId: 8, token: "player-token" });
      default:
        throw new Error("Unexpected request to " + url);
    }
  });
  assert.deepEqual(await headlessPairScreen({ apiKey: "example-key" }, "Test"), {
    screenId: "8", screenToken: "player-token", title: "Test", orientation: "landscape",
  });
  assert.equal(calls.length, 5);
});

test("AbleSign does not submit a registration when the hosted version cannot be verified", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (input: string | URL) =>
    new Response(input.toString().endsWith(".js")
      ? 'const config={"x-app-version":"83"};const body={softwareVersionCode:"84",softwareVersionName:"3.1.4"};'
      : '<script src="/assets/index-new.js" type="module"></script>'));
  await assert.rejects(headlessPairScreen({ apiKey: "example-key" }, "Test"), /Could not verify/);
  assert.equal(fetch.mock.callCount(), 2);
});
