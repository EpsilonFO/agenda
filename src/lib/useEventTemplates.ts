import { useEffect, useState } from "react";
import type { EventTemplate } from "./eventTemplates";

export function useEventTemplates() {
  const [custom, setCustom] = useState<EventTemplate[]>([]);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/event-templates", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        setCustom(await response.json());
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  return { custom, setCustom, failed, loading };
}
