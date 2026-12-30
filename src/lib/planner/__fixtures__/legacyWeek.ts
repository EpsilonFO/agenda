import { testConfig } from "./testConfig";
import { parseLifeConfig } from "../config";

// Scénario historique des tests de rentrée, indépendant des réglages personnels.
const cfg = structuredClone(testConfig);
cfg.work.delos.presentielHalfDaysPerWeek = 2;
cfg.work.delos.remote = { hoursPerWeek: 4, placeId: "bibli", blockHours: [4, 2] };
cfg.work.monumia.preferredPlaceIds.push("maison");
cfg.places.push({ ...cfg.places.find(p => p.id === "fac")!, id: "fac-orsay" });
cfg.schedule.normalEnd = "23:00";
cfg.schedule.weekend.keepLight = false;
export const legacyWeek = parseLifeConfig(cfg);
