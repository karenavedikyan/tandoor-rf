export type AdminTaskActionType = "do" | "keep" | "go";

export type AdminTaskContextAction = {
  code: string;
  label: string;
  after: string;
  type: AdminTaskActionType;
  href?: string;
};

export type AdminTaskContextFact = {
  label: string;
  value: string;
};

export type AdminTaskContextDecisionNote = {
  text: string;
  link?: { href: string; label: string };
};

export type AdminTaskContext = {
  why: string;
  facts: AdminTaskContextFact[];
  quote: { label: string; text: string } | null;
  ext_link: { label: string; href: string } | null;
  question: string;
  actions: AdminTaskContextAction[];
  decision_notes?: AdminTaskContextDecisionNote[];
};