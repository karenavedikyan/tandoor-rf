import { ORK_CATEGORIES } from "./format";

export type IntakeFieldKey =
  | "client"
  | "contact"
  | "manager"
  | "category"
  | "product"
  | "qty"
  | "realization"
  | "defect"
  | "photo"
  | "requirement";

export type IntakeFieldState = "no_data" | "missing" | "filled";

export type IntakeNoDataEntry = { reason: string; by_user_id: string; by_name: string; at: string };

export type IntakeFlagEntry = { note: string };

export type WaitingClient = { since_at: string; note: string };

export const INTAKE_FIELD_DEFS: ReadonlyArray<{ key: IntakeFieldKey; label: string }> = [
  { key: "client", label: "Клиент" },
  { key: "contact", label: "Контакт клиента" },
  { key: "manager", label: "Менеджер" },
  { key: "category", label: "Направление" },
  { key: "product", label: "Товар и модель" },
  { key: "qty", label: "Количество" },
  { key: "realization", label: "Реализация" },
  { key: "defect", label: "Дефект" },
  { key: "photo", label: "Фото дефекта и этикетки" },
  { key: "requirement", label: "Требование клиента" },
];

export type ClaimIntakeSource = {
  client_name: string;
  client_phone: string;
  manager_name: string;
  category: string | null;
  fields: Record<string, unknown>;
  intake_no_data: Record<string, IntakeNoDataEntry>;
  intake_flags: Record<string, IntakeFlagEntry>;
  attachment_kinds: Set<string>;
  has_media_links: boolean;
  has_b24_unresolved_media?: boolean;
  closed: boolean;
  filled_by?: Partial<Record<IntakeFieldKey, string | null>>;
};

export type IntakeItem = {
  key: IntakeFieldKey;
  label: string;
  state: IntakeFieldState;
  value_text: string;
  note: string | null;
  no_data: { reason: string; by_name: string; at: string } | null;
  filled_by_name: string | null;
};

export type ClaimIntakeResult = {
  total: number;
  filled: number;
  missing: Array<{ key: IntakeFieldKey; label: string; note: string | null }>;
  items: IntakeItem[];
};

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : v === null || v === undefined ? "" : String(v).trim();
}

function fieldValueText(key: IntakeFieldKey, src: ClaimIntakeSource): string {
  const f = src.fields;
  switch (key) {
    case "client":
      return str(src.client_name);
    case "contact": {
      const contact = str(f.client_contact);
      const phone = str(src.client_phone);
      if (contact && phone) return `${contact} · ${phone}`;
      return contact || phone;
    }
    case "manager":
      return str(src.manager_name);
    case "category":
      return src.category ? ORK_CATEGORIES[src.category] ?? src.category : "";
    case "product":
      return str(f.product);
    case "qty": {
      const q = f.qty;
      if (q === null || q === undefined || q === "") return "";
      return String(q);
    }
    case "realization":
      return str(f.realization_no);
    case "defect":
      return str(f.defect_reason) || str(f.defect);
    case "photo":
      if (
        src.has_media_links
        || src.attachment_kinds.has("image")
        || src.attachment_kinds.has("video")
        || src.has_b24_unresolved_media
      ) {
        return "есть файлы";
      }
      return "";
    case "requirement":
      return str(f.client_requirement);
    default:
      return "";
  }
}

function isFieldFilled(key: IntakeFieldKey, src: ClaimIntakeSource): boolean {
  return Boolean(fieldValueText(key, src));
}

export function computeClaimIntake(src: ClaimIntakeSource): ClaimIntakeResult {
  const missing: ClaimIntakeResult["missing"] = [];
  const items: IntakeItem[] = [];
  let filledCount = 0;
  const closed = src.closed;

  for (const def of INTAKE_FIELD_DEFS) {
    const key = def.key;
    const noData = src.intake_no_data[key];
    const flag = src.intake_flags[key];
    const note: string | null = flag?.note?.trim() || null;
    const valueText = fieldValueText(key, src);
    const physicallyFilled = isFieldFilled(key, src);

    let state: IntakeFieldState;
    if (physicallyFilled && !flag) {
      state = "filled";
    } else if (noData && (!physicallyFilled || flag)) {
      state = "no_data";
    } else if (flag) {
      state = closed ? "filled" : "missing";
    } else if (physicallyFilled) {
      state = "filled";
    } else {
      state = closed ? "filled" : "missing";
    }

    if (state === "missing") {
      missing.push({ key, label: def.label, note });
    } else {
      filledCount += 1;
    }

    let displayValue = valueText || "—";
    if (closed && !physicallyFilled && state !== "no_data") displayValue = "не указано";

    items.push({
      key,
      label: def.label,
      state,
      value_text: displayValue,
      note: state === "missing" ? note : null,
      no_data:
        state === "no_data" && noData
          ? { reason: noData.reason, by_name: noData.by_name, at: noData.at }
          : null,
      filled_by_name: physicallyFilled ? src.filled_by?.[key] ?? null : null,
    });
  }

  return {
    total: INTAKE_FIELD_DEFS.length,
    filled: filledCount,
    missing: closed ? [] : missing,
    items,
  };
}

export function intakeSectionSubtitle(intake: ClaimIntakeResult): string {
  const miss = intake.missing.length;
  const filledDisplay = intake.filled;
  if (miss === 0) return `заполнено ${filledDisplay} из ${intake.total}`;
  return `заполнено ${filledDisplay} из ${intake.total} · не хватает ${miss}`;
}

export function intakeMissingFieldLabels(intake: ClaimIntakeResult): string {
  return intake.missing.map((m) => m.label.toLowerCase()).join(", ");
}

export function isIntakeFieldKey(v: string): v is IntakeFieldKey {
  return INTAKE_FIELD_DEFS.some((d) => d.key === v);
}