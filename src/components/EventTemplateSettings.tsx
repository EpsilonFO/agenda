"use client";

import { useState } from "react";
import { CATEGORIES, fmtDuration } from "@/lib/eventTemplates";
import { useEventTemplates } from "@/lib/useEventTemplates";
import { colorFor } from "@/lib/colors";

export default function EventTemplateSettings({ online }: { online: boolean }) {
  const { custom, setCustom, failed, loading } = useEventTemplates();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function update(form: HTMLFormElement | null, id?: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (form) {
        const data = new FormData(form);
        const response = await fetch("/api/event-templates", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: data.get("title"),
            category: data.get("category"),
            durationMin: Number(data.get("durationMin")),
          }),
        });
        if (!response.ok) throw new Error();
        const item = await response.json();
        setCustom((items) => [...items, item]);
        form.reset();
      } else if (id) {
        const response = await fetch("/api/event-templates?id=" + encodeURIComponent(id), {
          method: "DELETE",
        });
        if (!response.ok) throw new Error();
        setCustom((items) => items.filter((item) => item.id !== id));
      }
    } catch {
      setError("Impossible de modifier les modèles. Réessaie dans un instant.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="glass rounded-3xl p-4 sm:p-5">
      <summary className="cursor-pointer font-display font-bold text-ink">
        Événements pré-enregistrés
      </summary>
      <p className="my-3 text-xs text-ink-soft">
        Glisse un modèle sur la grille depuis la barre latérale ou choisis-le dans « + » sur mobile.
      </p>
      <form onSubmit={(e) => { e.preventDefault(); update(e.currentTarget); }}>
        <fieldset disabled={busy || loading || !online} className="grid min-w-0 grid-cols-2 gap-3">
          <label className="col-span-2">
            <span className="field-label">Titre</span>
            <input name="title" className="field" placeholder="Ex. Piscine" required maxLength={120} pattern=".*\S.*" />
          </label>
          <label>
            <span className="field-label">Catégorie</span>
            <select name="category" className="field">
              {CATEGORIES.map((category) => <option key={category}>{category}</option>)}
            </select>
          </label>
          <label>
            <span className="field-label">Durée (min)</span>
            <input name="durationMin" type="number" required min={1} max={1440} defaultValue={60} className="field" />
          </label>
          <button className="btn-primary col-span-2 justify-self-end">Ajouter le modèle</button>
        </fieldset>
      </form>
      {failed && <p className="text-sm text-amber-300">Chargement des modèles impossible.</p>}
      {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
      {custom.map((item) => (
        <div key={item.id} className="mt-3 flex items-center gap-2 border-t border-line pt-3 text-sm">
          <span className="h-3 w-3 shrink-0 rounded-full" style={{ backgroundColor: colorFor(item.category) }} />
          <span className="min-w-0 flex-1 break-words">{item.title} · {fmtDuration(item.durationMin)}</span>
          <button
            className="text-xs text-red-300"
            disabled={busy || !online}
            aria-label={`Supprimer le modèle ${item.title}`}
            onClick={() => {
              if (window.confirm(`Supprimer le modèle « ${item.title} » ?`)) update(null, item.id);
            }}
          >
            Supprimer
          </button>
        </div>
      ))}
    </details>
  );
}
