/** Complète les catégories génériques sans écraser un classement explicite. */
export function eventCategory(title: string, category?: string, activityId?: string) {
  if (category && category.toLowerCase() !== "autre") return category;
  if (activityId === "project:jevstral" || /\bjevstral\b/i.test(title)) return "jevstral";
  if (/\br[ée]vis(ions?|er)\b/i.test(title)) return "travail";
  return category;
}
