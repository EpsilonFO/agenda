export const CATEGORIES = [
  "travail",
  "jevstral",
  "monumia",
  "perso",
  "sport",
  "loisir",
  "repas",
  "trajet",
] as const;

export type EventTemplate = {
  id: string;
  title: string;
  category: string;
  durationMin: number;
};

export const DEFAULT_TEMPLATES: EventTemplate[] = [
  { title: "Delos (présentiel)", category: "travail", durationMin: 240 },
  { title: "Delos (distanciel)", category: "travail", durationMin: 240 },
  { title: "Déjeuner", category: "repas", durationMin: 60 },
  { title: "Trajet Orsay → Paris", category: "trajet", durationMin: 45 },
  { title: "Trajet Paris → Orsay", category: "trajet", durationMin: 45 },
].map((t) => ({ ...t, id: t.title }));

export function fmtDuration(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? (m ? `${h}h${String(m).padStart(2, "0")}` : `${h}h`) : `${m} min`;
}
