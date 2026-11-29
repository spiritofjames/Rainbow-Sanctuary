import Stripe from "stripe";
import { readRawBody, sendJson } from "../_lib/http.mjs";
import { forwardStripeEvent, isInternalPaymentTest } from "../_lib/webhook-delivery.mjs";
import { sendPurchaseConfirmation } from "../_lib/group-healing-booking-email.mjs";
import { mirrorHubSpotPurchase } from "../_lib/hubspot-payment.mjs";
import { attemptPurchaseOperationsNotification } from "../_lib/operations-notification.mjs";
import { isOptionalContributionSession } from "../_lib/optional-contribution.mjs";
import { hydrateStaffPaymentLinkEvent, isMaintenanceOneoffWebhookPayment, isPrivateHealingWebhookPayment } from "../_lib/staff-payment-links.mjs";
import { addKidsWeeklyPracticeGuardian } from "../_lib/kids-weekly-practice-calendar.mjs";

export const config = {
  api: { bodyParser: false }
};

export default async function handler(request, response) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return sendJson(response, 405, { error: "Method not allowed." });
  }
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_WEBHOOK_SECRET) {
    return sendJson(response, 503, { error: "Webhook is not configured." });
  }

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  let event;
  try {
    const rawBody = await readRawBody(request);
    event = stripe.webhooks.constructEvent(
      rawBody,
      request.headers["stripe-signature"],
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (error) {
    // An invalid signature must be rejected without asking Stripe to retry it.
    console.error("stripe_webhook_signature_error", { message: error.message });
    return sendJson(response, 400, { error: "Webhook signature could not be verified." });
  }

  try {
    const governedEvent = hydrateStaffPaymentLinkEvent(event, process.env, { privateHealingWebhook: true, maintenanceOneoffWebhook: true });
    const privateHealingPayment = isPrivateHealingWebhookPayment(governedEvent);
    const maintenanceOneoffPayment = isMaintenanceOneoffWebhookPayment(governedEvent);
    let delivery = { forwarded: false, ignored: true, reason: "not-applicable" };
    let bookingEmail = { sent: false, reason: "not-applicable" };
    let calendarEnrolment = { enabled: false, reason: "not-applicable" };
    if (
      ["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type) &&
      !isInternalPaymentTest(governedEvent) &&
      (privateHealingPayment || maintenanceOneoffPayment || !isOptionalContributionSession(governedEvent?.data?.object, process.env))
    ) {
      const hubspot = await mirrorHubSpotPurchase(governedEvent, process.env);
      if ((privateHealingPayment || maintenanceOneoffPayment || governedEvent.data?.object?.metadata?.offer_key === "personal-karma-reconciliation") && hubspot.enabled !== true) {
        throw new Error("The required HubSpot payment handoff is not enabled.");
      }
      await attemptPurchaseOperationsNotification(governedEvent, hubspot, process.env);

      // The host series is the single source of truth for Ethel. Calendar
      // enrolment is intentionally non-blocking: an OAuth or Google outage
      // must never cause a paid participant to miss their confirmation email
      // or make Stripe retry a legitimate charge. Only the guardian email is
      // sent to Calendar; child data and WhatsApp remain in HubSpot.
      const offerKey = String(governedEvent.data?.object?.metadata?.offer_key || "");
      if (offerKey.startsWith("kids-weekly-practice-")) {
        try {
          calendarEnrolment = await addKidsWeeklyPracticeGuardian({
            email: governedEvent.data?.object?.customer_details?.email,
            environment: process.env
          });
        } catch (calendarError) {
          console.error("kids_weekly_practice_calendar_enrolment_error", {
            eventId: event.id,
            message: calendarError.message
          });
          calendarEnrolment = { enabled: true, added: false, reason: "failed" };
        }
      }
      if (privateHealingPayment || maintenanceOneoffPayment) {
        bookingEmail = { sent: false, reason: privateHealingPayment ? "manual-private-healing-follow-up" : "manual-maintenance-dates-follow-up" };
      } else {
        try {
          bookingEmail = await sendPurchaseConfirmation(governedEvent, process.env);
        } catch (emailError) {
          // Payment, CRM state and the Stripe receipt must never depend on email delivery.
          // Do not log the recipient or other customer information.
          console.error("stripe_booking_confirmation_error", {
            eventId: event.id,
            message: emailError.message
          });
          bookingEmail = { sent: false, reason: "failed" };
        }
      }
    }
    if (privateHealingPayment || maintenanceOneoffPayment) {
      // These exact Payment Links have no corresponding legacy gateway offer.
      delivery = { forwarded: false, ignored: true, reason: privateHealingPayment ? "private-healing-hubspot-only" : "maintenance-oneoff-hubspot-only" };
    } else {
      try {
        // The legacy gateway is a secondary mirror. HubSpot has already received
        // the verified purchase above, so its temporary absence cannot strand a
        // paid participant or make Stripe repeatedly charge/retry a completed sale.
        delivery = await forwardStripeEvent(governedEvent, process.env);
      } catch (crmError) {
        console.error("stripe_legacy_crm_mirror_error", {
          eventId: event.id,
          message: crmError.message
        });
        delivery = { forwarded: false, ignored: false, reason: "legacy-crm-failed" };
      }
    }
    console.info("stripe_event_received", {
      eventId: event.id,
      type: event.type,
      forwarded: delivery.forwarded,
      ignored: delivery.ignored,
      deliveryReason: delivery.reason || null,
      bookingEmailSent: bookingEmail.sent,
      bookingEmailReason: bookingEmail.reason || null,
      calendarEnrolmentEnabled: calendarEnrolment.enabled,
      calendarEnrolmentReason: calendarEnrolment.reason || null
    });
    return sendJson(response, 200, { received: true });
  } catch (error) {
    console.error("stripe_webhook_error", { message: error.message });
    // Signature failures are rejected by Stripe before this point. A verified
    // event that cannot reach HubSpot must return a retryable error instead.
    return sendJson(response, 500, { error: "Webhook processing failed." });
  }
}
