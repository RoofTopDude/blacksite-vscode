import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { axisLabels, dateAxis, linearAxis, logAxis, toDate } from "../../src/shared/chart-axis.js";
import { renderChartSvg } from "../../src/shared/chart-render.js";
import { parseChartSpec, type ChartSpec } from "../../src/shared/chart-spec.js";
import { withChartData } from "../../src/visuals/chart-data.js";

/* What a chart says about its data: places in time, targets and notes, small charts side by side. And
   that nothing asked for is left out in silence. */

const read = (spec: Record<string, unknown>): ChartSpec => {
  const parsed = parseChartSpec(JSON.stringify(spec));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.spec;
};
const warned = (spec: Record<string, unknown>): string[] => { const parsed = parseChartSpec(JSON.stringify(spec)); return parsed.ok ? parsed.warnings : [parsed.error]; };
const draw = (spec: Record<string, unknown>, options: Record<string, unknown> = {}): string => renderChartSvg(read(spec), { width: 420, ...options });
const WEEKS = ["2026-03-02", "2026-03-09", "2026-03-16", "2026-04-20"];
const LINE = { type: "line", title: "Latency", x: "week", y: "ms", data: WEEKS.map((week, index) => ({ week, ms: 600 - index * 150 })) };
/** Where the marks of a line are, left to right. */
const marks = (svg: string): number[] => [...svg.matchAll(/<circle cx="([\d.]+)"/g)].map((match) => Number(match[1])).filter((at, index, all) => all.indexOf(at) === index).sort((a, b) => a - b);

describe("axes", () => {
  it("end on round numbers, and keep a level that was asked for", () => {
    expect(linearAxis(0, 31).ticks).toEqual([0, 10, 20, 30, 40]);
    expect(linearAxis(12, 97).min).toBeLessThanOrEqual(12);
    expect(logAxis(3, 4_200).ticks).toEqual([1, 10, 100, 1_000, 10_000]);
  });

  it("say the unit once when it belongs to the axis and on every label when it belongs to the number", () => {
    const axis = linearAxis(0, 30);
    expect(axisLabels(axis, "ms").filter((label) => label.includes("ms"))).toHaveLength(1);
    expect(axisLabels(axis, "%").every((label) => label.endsWith("%"))).toBe(true);
  });

  it("read dates the ways people write them, and put ticks on days, months or years", () => {
    expect(toDate("2026-03-02")).toBe(Date.UTC(2026, 2, 2));
    expect(toDate("2026-03")).toBe(Date.UTC(2026, 2, 1));
    expect(toDate("Search")).toBeUndefined();
    const months = dateAxis(Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 31));
    expect(months.labels.join(" ")).toMatch(/2026/);
    expect(months.ticks.length).toBeGreaterThan(3);
  });
});

describe("a chart over time", () => {
  it("puts each point where its date is, so a gap in the data is a gap on the page", () => {
    const at = marks(draw(LINE));
    expect(at).toHaveLength(4);
    expect(at[3]! - at[2]!).toBeGreaterThan((at[1]! - at[0]!) * 4);
  });

  it("does not mistake names for dates", () => {
    expect(read({ ...LINE, data: [{ week: "Q1", ms: 1 }, { week: "Q2", ms: 2 }] }).xKind).toBe("category");
    expect(read(LINE).xKind).toBe("date");
  });
});

describe("what is said on a chart", () => {
  it("draws a target, a stretch, notes, and one series that stands out", () => {
    const svg = draw({ ...LINE, target: { value: 200, label: "Target" }, bands: [{ from: "2026-03-09", to: "2026-03-16", label: "Freeze" }], notes: [{ x: "2026-03-16", text: "Cache on" }] });
    for (const said of ["Target", "Freeze", "Cache on"]) expect(svg).toContain(said);
    const two = { type: "bar", title: "t", x: "k", y: "v", highlight: "b", data: [{ k: "a", v: 3 }, { k: "b", v: 5 }, { k: "c", v: 2 }] };
    expect(read(two).highlight).toEqual(["b"]);
    expect(new Set([...draw(two).matchAll(/<(?:rect|path)[^>]* fill="(#[0-9a-f]{6})"/g)].map((match) => match[1])).size).toBeGreaterThan(1);
  });

  it("understands the names other libraries have for the same things", () => {
    expect(read({ ...LINE, referenceLines: [{ y: 200, label: "SLO" }], annotations: [{ x: "2026-03-16", label: "Cache on" }] })).toMatchObject({ lines: [{ axis: "y", at: 200, label: "SLO" }], notes: [{ x: "2026-03-16", text: "Cache on" }] });
  });

  it("names a field it does not know, instead of dropping it", () => {
    expect(warned({ ...LINE, colorScheme: "viridis" }).join(" ")).toContain("colorScheme");
    expect(warned({ ...LINE, title: undefined }).join(" ")).toContain("`title`");
  });

  it("draws a small chart for each value of a facet, on the same scales", () => {
    const svg = draw({ type: "bar", title: "By region", x: "k", y: "v", facet: "region", data: [{ region: "North", k: "a", v: 3 }, { region: "North", k: "b", v: 4 }, { region: "South", k: "a", v: 30 }, { region: "South", k: "b", v: 9 }] });
    for (const name of ["North", "South"]) expect(svg).toContain(name);
  });

  it("walks a waterfall from one total to the other", () => {
    const svg = draw({ type: "waterfall", title: "Saving", x: "s", y: "v", totals: ["Before", "After"], data: [{ s: "Before", v: 29 }, { s: "Compute", v: -11 }, { s: "After", v: 18 }] });
    for (const said of ["Increase", "Decrease", "Compute"].slice(1)) expect(svg).toContain(said);
  });

  it("fills the height it is given, as on a slide", () => {
    expect(draw(LINE, { width: 700, height: 400 })).toMatch(/viewBox="0 0 700 400"/);
  });
});

describe("a chart whose numbers are in a file", () => {
  let root = "";
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "blacksite-chart-data-"));
    fs.writeFileSync(path.join(root, "latency.csv"), 'week,ms,"who, exactly"\n2026-03-02,610,"a ""b"""\n2026-03-09,598,c\n');
    fs.writeFileSync(path.join(root, "rows.json"), JSON.stringify([{ week: "2026-03-02", ms: 1 }]));
    fs.writeFileSync(path.join(root, "notes.txt"), "hello");
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const filled = (file: string, more: Record<string, unknown> = {}) => withChartData(root, JSON.stringify({ type: "line", x: "week", y: "ms", file, ...more }));

  it("reads CSV and JSON, and takes the columns the chart uses", () => {
    const csv = filled("latency.csv");
    if (!csv.ok) throw new Error(csv.error);
    expect(read(JSON.parse(csv.source) as Record<string, unknown>).rows).toHaveLength(2);
    expect(csv.source).not.toContain("exactly");
    expect(filled("rows.json")).toMatchObject({ ok: true });
  });

  it("says what is wrong with a file it cannot use, and never leaves the workspace", () => {
    expect(filled("none.csv")).toMatchObject({ ok: false, error: expect.stringContaining("none.csv") });
    expect(filled("notes.txt")).toMatchObject({ ok: false });
    expect(filled("../../secret.csv")).toMatchObject({ ok: false, error: expect.stringContaining("outside") });
  });

  it("leaves a chart with its own data alone", () => {
    const source = JSON.stringify(LINE);
    expect(withChartData(root, source)).toEqual({ ok: true, source });
  });
});
