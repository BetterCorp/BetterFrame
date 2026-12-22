import { createError } from "h3";
import { createSse } from "../../.bp-generated/route-runtime.js";
import { ActivitySchema } from "../../../../shared/bp-automation.js";
import { assertBpIdentity } from "../../../../shared/admin/bp-tenants.js";
import { requireBpAdmin } from "../../../../shared/admin/bp-access.js";
export const InputSchema = ActivitySchema;
export const EventSchema = ActivitySchema;
const contract = createSse(
  { input: InputSchema, event: EventSchema },
  async (input, ctx) => {
    await ctx.plugin.assertAutomationAccess(ctx);
    return input;
  },
);
export default {
  ...contract,
  handler(ctx: Parameters<typeof contract.handler>[0]) {
    // BP authenticates the owning GET policy but does not execute its handler for SSE.
    // This synchronous preflight denies ordinary users before a stream is opened.
    assertBpIdentity(ctx);
    requireBpAdmin(ctx);
    if (ctx.tenant.webhooksEnabled === false)
      throw createError({
        statusCode: 403,
        statusMessage: "Tenant automation is disabled",
      });
    if (!ctx.user || ctx.user.exp <= Date.now() / 1000)
      throw createError({
        statusCode: 403,
        statusMessage: "BP access token expired",
      });
    return contract.handler(ctx);
  },
};
