import { replanInput } from "./josiane";
import { expect, it } from "vitest";
import { toWeekInput } from "../agent";
import { testConfig } from "./__fixtures__/testConfig";
import { weeklyDefaults } from "./config";
import { eventsToFixed, runCouncil } from "./council";
import { buildTravelEvents } from "./solver";
import type { Violation } from "./types";

const cfg = weeklyDefaults(testConfig);
const fixed = eventsToFixed(cfg, [
  ["22","08:15","11:30","Cours A"],
  ["23","09:00","12:15","Cours B"],
  ["24","08:15","11:30","Examen A"],
  ["25","17:30","18:15","Natation"],
].map(([day,start,end,title]) => ({
  id: day, createdAt: "2026-12-01T10:00:00", updatedAt: "2026-12-01T10:00:00", title, start: `2026-12-${day}T${start}:00`, end: `2026-12-${day}T${end}:00`,
  category: day === "25" ? "sport" : "travail",
})));
const minutes = (s: {start:string; end:string}) => (Date.parse(s.end) - Date.parse(s.start)) / 60000;

it("réserve les révisions, le distanciel et les soirées sans chevauchement", async () => {
  const input = toWeekInput({
    weekStart:"2026-12-21",
    sortiesDatees:[
      {label:"Soirée",withWhom:"marine",day:"2026-12-22",start:"22:00"},
      {label:"Soirée",withWhom:"marine",day:"2026-12-23",start:"17:30",end:"20:30"},
    ],
    imprevus:[{label:"Révisions A",deadline:"2026-12-24",hoursNeeded:6}],
  }, "je vois Marine mardi après 22h et mercredi après 17h30 toute la soirée et je dois réviser A pour l'exam jeudi pendant 6h");
  const plan = await runCouncil(cfg,input,fixed);
  const all = [...fixed,...plan.sessions].sort((a,b) => a.start.localeCompare(b.start));
  expect(plan.summary).toContain("Natation × 2 (dont 1 déjà au calendrier)");
  expect(plan.summary).toContain("Delos à distance : 4h");
  expect(plan.blockingErrors).toBeUndefined();
  for (const day of ["21","22","23","24","25","26","27"]) {
    const trips = plan.sessions.filter(s => s.category === "trajet" && s.start.startsWith("2026-12-" + day));
    expect(trips.length).toBeLessThanOrEqual(1);
  }
  for (let i=1;i<all.length;i++) expect(all[i].start >= all[i-1].end).toBe(true);
  const revisions = all.filter(s => s.title === "Révisions A");
  expect(plan.sessions.filter(s => s.title === "Révisions A").map(s => s.category))
    .toEqual(revisions.map(() => "travail"));
  expect(plan.sessions.find(s => s.title === "Jevstral")?.category).toBe("jevstral");
  expect(revisions.reduce((n,s) => n + minutes(s),0)).toBe(360);
  expect(revisions.every(s => s.end < "2026-12-24")).toBe(true);
  expect(plan.sessions.filter(s => s.category === "delos" && s.placeId === "delos")).toHaveLength(2);
  expect(plan.sessions.filter(s => s.category === "delos" && s.placeId !== "delos").map(minutes)).toEqual([240]);
  expect(plan.sessions.some(s => s.category === "trajet" && s.start.startsWith("2026-12-22"))).toBe(false);
  expect(all.some(s => s.start.endsWith("23T17:30:00") && s.end === "2026-12-24T00:00:00")).toBe(true);
  expect(all.filter(s => s.title === "Natation")).toHaveLength(2);
  expect(all.find(s => s.title === "Jevstral")!.start < "2026-12-25").toBe(true);
  const lunch = all.find(s => s.title === "Déjeuner" && s.start.startsWith("2026-12-24"));
  expect(minutes(lunch!)).toBe(60);
});

it("refuse de superposer un trajet de 70 min à la course", () => {
  const violations: Violation[] = [];
  const travel = buildTravelEvents(cfg, [
    {id:"run",title:"Course",category:"sport",start:"2026-12-24T11:45:00",end:"2026-12-24T12:35:00"},
    {id:"meal",title:"Déjeuner",category:"repas",placeId:"delos",start:"2026-12-24T13:30:00",end:"2026-12-24T14:00:00"},
  ], [fixed[2]], [], violations);
  expect(travel).toEqual([]);
  expect(violations[0]?.rule).toBe("travel-time");
});

it("une révision ne peut pas augmenter silencieusement le quota d’un autre projet", async () => {
  const {input,patch} = await replanInput(cfg, {
    input: toWeekInput({weekStart:"2026-12-21"}), sessions: [], fixed,
    changeNote: "Je dois réviser 8h pour mon examen jeudi",
  }, {chat: async () => ({content: JSON.stringify({overrides:{projectHours:{jevstral:8}}})})});
  expect(input.overrides.projectHours?.jevstral).toBeUndefined();
  expect(patch.warnings.length).toBeGreaterThan(0);
});

it("migre aussi les réglages de la première version sans réinitialiser une modification ultérieure", () => {
  const previous = structuredClone(cfg);
  delete previous.work.hybridDelosConfigured;
  previous.work.delos = structuredClone(testConfig.work.delos);
  previous.work.projects![0].target = 7;
  const migrated = weeklyDefaults(previous);
  expect(migrated.work.delos.remote?.hoursPerWeek).toBe(4);
  expect(migrated.work.projects![0].target).toBe(7);
  migrated.work.delos = structuredClone(testConfig.work.delos);
  expect(weeklyDefaults(migrated).work.delos.presentielHalfDaysPerWeek).toBe(3);
});
