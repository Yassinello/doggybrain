/**
 * COS-04: the rituals of an Asks first client (run by its own scheduler,
 * not by the user). Listed in the dashboard catalogue and by
 * skill_templates_list; not offered as starter skills on the welcome page
 * nor suggested by the guided setup, which are about the brain alone.
 */
const UNATTENDED_TEMPLATES: ReadonlySet<string> = new Set([
  "chief-of-staff-brief",
  "chief-of-staff-review",
]);

export function isUnattendedTemplate(name: string): boolean {
  return UNATTENDED_TEMPLATES.has(name);
}

/**
 * Lot M3 (AUD-01, AUD-06): templates started on demand, not rituals. The
 * usage audit is listed by skill_templates_list and the dashboard
 * catalogue, offered once by the guided setup after the rituals (its own
 * step text), and started by "audit my usage"; it is not one of the
 * rituals the setup recommends nor a starter skill of the welcome page.
 */
const ON_DEMAND_TEMPLATES: ReadonlySet<string> = new Set(["usage-audit"]);

export function isOnDemandTemplate(name: string): boolean {
  return ON_DEMAND_TEMPLATES.has(name);
}

/** The templates offered as rituals (guided setup, welcome page). */
export function isOfferedAsRitual(name: string): boolean {
  return !isUnattendedTemplate(name) && !isOnDemandTemplate(name);
}
