import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import { hydrateStaffPaymentLinkEvent } from "../api/_lib/staff-payment-links.mjs";
import { toHubSpotPurchaseProperties } from "../api/_lib/hubspot-payment.mjs";
import { purchaseOperationsMessage } from "../api/_lib/operations-notification.mjs";

const linkId = "plink_1Ud0c5HrqlaOfUb7WkMkvo7C";
const environment = {
  HUBSPOT_INTAKE_ENABLED: "true",
  HUBSPOT_ACCESS_TOKEN: "pat-synthetic-test-only-not-a-credential",
  HUBSPOT_OWNER_ID: "123",
  HUBSPOT_PORTAL_ID: "456"
};
const checkout = (values = {}) => ({
  id: "evt_synthetic_maintenance_oneoff",
  type: "checkout.session.completed",
  created: 1795747200,
  livemode: false,
  data: { object: {
    id: "cs_test_maintenance_oneoff",
    payment_intent: "pi_test_maintenance_oneoff",
    payment_link: linkId,
    mode: "payment",
    payment_status: "paid",
    amount_subtotal: 11000,
    amount_total: 11000,
    currency: "usd",
    customer_details: { name: "Synthetic Participant", email: "participant@example.com" },
    metadata: {},
    ...values
  } }
});
const governed = (event) => hydrateStaffPaymentLinkEvent(event, environment, { maintenanceOneoffWebhook: true });

test("exact paid USD 110 Maintenance link creates a valid manual follow-up handoff", () => {
  const event = governed(checkout());
  const properties = toHubSpotPurchaseProperties(event, "123");
  assert.equal(properties.program_or_offering, "ReGeneration");
  assert.equal(properties.area_of_interest, "Group healing");
  assert.match(properties.enquiry_details, /Paid USD 110\.00/);
  assert.match(properties.enquiry_details, /two remote collective sessions in one month/);
  assert.match(properties.enquiry_details, /confirm current session dates/);
  const message = purchaseOperationsMessage(event, { enabled: true, contactUrl: "https://app-na2.hubspot.com/contacts/456/record/0-1/42001" }, {
    ...environment, RAINBOW_OPERATIONS_EMAIL: "operations@rainbowsanctuary.life"
  });
  assert.match(message.text, /does not enrol them in the earlier weekly opening cycle/);
  assert.equal(message.idempotencyKey, "stripe-checkout:cs_test_maintenance_oneoff:operations");
});

test("other links and mismatched Maintenance payments cannot enter the handoff", () => {
  for (const input of [
    { payment_link: "plink_other" },
    { payment_link: "plink_other", metadata: { offer_key: "regeneration-maintenance-oneoff-110", event_id: "regeneration-maintenance-oneoff-follow-up" } },
    { amount_total: 10000 },
    { amount_subtotal: 12000 },
    { payment_status: "unpaid" },
    { mode: "subscription" },
    { currency: "eur" },
    { metadata: { offer_key: "personal-karma-reconciliation" } }
  ]) {
    assert.throws(() => toHubSpotPurchaseProperties(governed(checkout(input)), "123"));
  }
  assert.deepEqual(hydrateStaffPaymentLinkEvent(checkout(), environment).data.object.metadata, {});
});

test("signed Maintenance delivery acknowledges only after HubSpot records it", async (t) => {
  const { default: handler } = await import("../api/stripe/webhook.mjs");
  const before = process.env;
  const signingSecret = "whsec_synthetic_regression_test_only";
  process.env = {
    ...environment,
    STRIPE_SECRET_KEY: "sk_test_synthetic_regression_test_only",
    STRIPE_WEBHOOK_SECRET: signingSecret,
    CRM_STRIPE_EVENT_URL: "https://crm.example.test/stripe",
    CRM_STRIPE_EVENT_SECRET: "synthetic-secondary-mirror-secret-not-a-credential",
    RAINBOW_OPERATIONS_EMAIL: "operations@rainbowsanctuary.life",
    RESEND_EMAIL_ENABLED: "false"
  };
  t.after(() => { process.env = before; });
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  const seen = [];
  let contactRecorded = true;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    seen.push(new URL(url).hostname);
    assert.equal(new URL(url).hostname, "api.hubapi.com");
    assert.equal(JSON.parse(options.body).inputs[0].properties.program_or_offering, "ReGeneration");
    return { ok: true, status: 200, json: async () => ({ results: contactRecorded ? [{ id: "42001" }] : [] }) };
  });
  const request = async () => {
    const body = JSON.stringify(checkout());
    const time = Math.floor(Date.now() / 1000);
    const hmac = createHmac("sha256", signingSecret).update(`${time}.${body}`).digest("hex");
    const req = Readable.from([body]);
    req.method = "POST";
    req.headers = { "stripe-signature": `t=${time},v1=${hmac}` };
    const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(value) { this.value = value; } };
    await handler(req, res);
    return res.code;
  };
  assert.equal(await request(), 200);
  assert.deepEqual(seen, ["api.hubapi.com"]);
  assert.equal(console.info.mock.calls[0].arguments[1].bookingEmailReason, "manual-maintenance-dates-follow-up");
  contactRecorded = false;
  assert.equal(await request(), 500);
  process.env.HUBSPOT_INTAKE_ENABLED = "false";
  assert.equal(await request(), 500);
  assert.deepEqual(seen, ["api.hubapi.com", "api.hubapi.com"]);
});
