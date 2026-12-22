import * as av from "anyvali";
import type { ApiAuthRequirement } from "@betterportal/framework";
import { createHandler } from "../../.bp-generated/route-runtime.js";
import { ActivitySchema } from "../../../../shared/bp-automation.js";
export const title = "Automation activity";
export const description =
  "Recent tenant automation signals. Connect to the SSE endpoint for live activity.";
export const operationId = "frame.automation.read";
export const menu = false;
export const auth: ApiAuthRequirement = {
  required: true,
  permissions: [
    {
      serviceId: "cloud.betterportal.frame",
      viewId: "frame.automation",
      permissions: ["read"],
    },
  ],
};
export const ResponseSchema = av.object({
  events: av.array(ActivitySchema),
  pending: av.int(),
  deadLetters: av.int(),
  prospective: av.literal(true),
  installedAt: av.optional(av.string()),
});
export default createHandler({ response: ResponseSchema }, (ctx) => {
  ctx.responseHeaders?.set("cache-control", "no-store");
  return ctx.plugin.automationHistory(ctx);
});
