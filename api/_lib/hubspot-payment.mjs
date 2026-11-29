import { checkoutAmountMatchesApprovedPrice, crmPaymentHandoff, isInternalPaymentTest, livePaymentProcessingAllowed } from "./webhook-delivery.mjs";
import { isMaintenanceOneoffWebhookPayment, isPrivateHealingWebhookPayment, resolvePaymentHandoffOffer } from "./staff-payment-links.mjs";
import { karmaApplicationReference } from "./karma-booking.mjs";

const HUBSPOT_API_ORIGIN = "https://api.hubapi.com";
const NUMERIC_ID_PATTERN = /^\d+$/;

function splitName(displayName) {
  const [firstname, ...remainder] = displayName.trim().split(/\s+/);
  return { firstname, lastname: remainder.join(" ") };
}

function requireConfiguration(environment) {
  const token = environment.HUBSPOT_ACCESS_TOKEN;
  const ownerId = environment.HUBSPOT_OWNER_ID;
  const portalId = environment.HUBSPOT_PORTAL_ID;
  if (
    typeof token !== "string" || !token.startsWith("pat-") || token.length < 30 ||
    !NUMERIC_ID_PATTERN.test(ownerId || "") ||
    !NUMERIC_ID_PATTERN.test(portalId || "")
  ) throw new Error("HubSpot payment mirror is not configured.");
  return { ownerId, portalId, token };
}

async function contactIdFromResponse(response) {
  try {
    const body = await response.json();
    const contactId = String(body?.results?.[0]?.id || "");
    return NUMERIC_ID_PATTERN.test(contactId) ? contactId : "";
  } catch {
    return "";
  }
}

function coreContactProperties(properties) {
  // These are HubSpot-native fields. A missing custom portal field must never
  // prevent a paid participant from appearing in the team's contact records.
  return {
    email: properties.email,
    firstname: properties.firstname,
    hubspot_owner_id: properties.hubspot_owner_id,
    lastname: properties.lastname,
    lifecyclestage: properties.lifecyclestage,
    ...(properties.phone ? { phone: properties.phone } : {}),
    ...(properties.hs_whatsapp_phone_number ? { hs_whatsapp_phone_number: properties.hs_whatsapp_phone_number } : {})
  };
}

async function upsertContact(properties, stripeEventId, token, fetchImplementation) {
  const response = await fetchImplementation(`${HUBSPOT_API_ORIGIN}/crm/v3/objects/contacts/batch/upsert`, {
    body: JSON.stringify({
      inputs: [{
        id: properties.email,
        idProperty: "email",
        objectWriteTraceId: stripeEventId,
        properties
      }]
    }),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    method: "POST"
  });
  if (!response.ok) throw new Error(`HubSpot payment contact upsert failed with status ${response.status}.`);
  return contactIdFromResponse(response);
}

export function toHubSpotPurchaseProperties(stripeEvent, ownerId, { allowLive = false } = {}) {
  const handoff = crmPaymentHandoff(stripeEvent, { allowLive });
  const variant = resolvePaymentHandoffOffer(stripeEvent, handoff.offerId);
  const allowsSelectedEvent = variant.policy === "group-healing";
  if (
    !checkoutAmountMatchesApprovedPrice(handoff, variant.amountMinor) ||
    (!allowsSelectedEvent && variant.sessionId !== handoff.sessionId)
  ) {
    throw new Error("The HubSpot payment mirror does not match the approved catalogue.");
  }
  const { firstname, lastname } = splitName(handoff.customer.displayName);
  const childDetails = variant.policy === "kids-weekly-practice"
    ? ` Child enrolment: ${handoff.customer.childName || "not supplied"}. Guardian WhatsApp: ${handoff.customer.guardianWhatsApp || "not supplied"}.`
    : "";
  const privateDetails = variant.policy === "private-session"
    ? ` Appointment not yet scheduled. Match the application by email, review consent and contact details, then contact the customer to agree a time.${karmaApplicationReference(stripeEvent.data?.object?.client_reference_id) ? ` Application reference: ${karmaApplicationReference(stripeEvent.data.object.client_reference_id)}.` : ""}`
    : "";
  const maintenanceDetails = variant.policy === "regeneration-maintenance-oneoff"
    ? " One-off payment for two remote collective sessions in one month; no automatic renewal. Contact the participant to confirm current session dates."
    : "";
  // These are the portal's existing dropdown values. The exact offer name and
  // payment reference remain in enquiry_details for staff follow-up.
  const privateHealing = isPrivateHealingWebhookPayment(stripeEvent);
  return {
    area_of_interest: variant.policy === "private-session" ? "Other" : (["group-healing", "regeneration-maintenance", "regeneration-maintenance-oneoff", "kids-weekly-practice"].includes(variant.policy) ? "Group healing" : "Program guidance"),
    email: handoff.customer.email,
    enquiry_details: `Payment received for ${variant.name}. Paid USD ${(handoff.amountMinor / 100).toFixed(2)}. Reference: ${handoff.bookingReference}. Financial authority: Stripe and the private Rainbow CRM.${childDetails}${privateDetails}${maintenanceDetails}`,
    firstname,
    hubspot_owner_id: ownerId,
    lastname,
    lifecyclestage: "customer",
    program_or_offering: privateHealing ? "Other / Not sure yet" : variant.offer.name,
    ...(handoff.customer.whatsapp || handoff.customer.phone ? { phone: handoff.customer.whatsapp || handoff.customer.phone } : {}),
    ...(handoff.customer.whatsapp ? { hs_whatsapp_phone_number: handoff.customer.whatsapp } : {})
  };
}

export async function mirrorHubSpotPurchase(stripeEvent, environment, fetchImplementation = fetch) {
  if (isInternalPaymentTest(stripeEvent)) return { enabled: false, reason: "internal-payment-test" };
  if (environment.HUBSPOT_INTAKE_ENABLED !== "true") return { enabled: false };
  const { ownerId, portalId, token } = requireConfiguration(environment);
  const properties = toHubSpotPurchaseProperties(stripeEvent, ownerId, {
    allowLive: livePaymentProcessingAllowed(environment)
  });
  let contactId = "";
  let fallbackUsed = false;
  try {
    contactId = await upsertContact(properties, stripeEvent.id, token, fetchImplementation);
  } catch (error) {
    if (isPrivateHealingWebhookPayment(stripeEvent) || isMaintenanceOneoffWebhookPayment(stripeEvent)) throw error;
    // Portal-specific fields can be missing or differently typed. A paid
    // participant must still be captured using only HubSpot native fields.
    fallbackUsed = true;
  }
  // A native-fields-only contact would lose the Private Healing payment
  // classification and manual scheduling instruction. Keep this case retryable.
  if (!contactId && isPrivateHealingWebhookPayment(stripeEvent)) {
    throw new Error("Private Healing payment was not recorded on a HubSpot contact.");
  }
  if (!contactId && isMaintenanceOneoffWebhookPayment(stripeEvent)) {
    throw new Error("Maintenance payment was not recorded on a HubSpot contact.");
  }
  if (!contactId) {
    fallbackUsed = true;
    contactId = await upsertContact(
      coreContactProperties(properties),
      `${stripeEvent.id}-core-contact`,
      token,
      fetchImplementation
    );
  }
  if (!contactId) throw new Error("HubSpot payment contact upsert did not return a contact identifier.");
  return {
    contactId,
    contactUrl: `https://app-na2.hubspot.com/contacts/${portalId}/record/0-1/${contactId}`,
    enabled: true,
    fallbackUsed,
    ownerId
  };
}
