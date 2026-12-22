export function maskClaimEventsForActor<T extends { kind: string; text: string }>(
  events: T[],
  hideContacts: boolean,
): T[] {
  if (!hideContacts) return events;
  return events.map((e) => {
    if (e.kind !== "claim_intake_human") return e;
    if (/«Контакт клиента»/.test(e.text) && /заполнено:/.test(e.text)) {
      return { ...e, text: e.text.replace(/заполнено:[\s\S]*$/, "заполнено.") };
    }
    return e;
  });
}