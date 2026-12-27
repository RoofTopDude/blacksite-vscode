import { describe, expect, it } from "vitest";
import { finishChart, nativeChart, numberFormat, type NativeChart } from "../../src/deck/native-chart.js";
import { parseChartSpec } from "../../src/shared/chart-spec.js";
import { deckTheme } from "../../src/shared/deck-html.js";

/* A chart of a deck as one of PowerPoint's own: the same numbers and the same emphasis, or a reason
   to use a picture instead. */

const theme = deckTheme({ theme: "light", accent: "#2a78d6" });
const BOX = { x: 0, y: 0, w: 720, h: 400 };
const convert = (spec: Record<string, unknown>, box = BOX): NativeChart | { reason: string } => {
  const parsed = parseChartSpec(JSON.stringify(spec));
  if (!parsed.ok) throw new Error(parsed.error);
  return nativeChart(parsed.spec, theme, box, "Segoe UI");
};
const native = (spec: Record<string, unknown>, box = BOX): NativeChart => {
  const made = convert(spec, box);
  if ("reason" in made) throw new Error(made.reason);
  return made;
};
const BARS = { type: "bar", x: "k", y: "v", unit: "ms", data: [{ k: "a", v: 30 }, { k: "b", v: 12.5 }, { k: "c", v: 7 }] };
const week = (index: number): string => new Date(Date.UTC(2026, 2, 2 + index * 7)).toISOString().slice(0, 10);
const LINE = { type: "line", x: "week", y: "ms", unit: "ms", data: [610, 598, 604, 320, 180, 176].map((ms, index) => ({ week: week(index), ms })) };

describe("a chart as PowerPoint's own", () => {
  it("has the numbers, the unit and a colour for what stands out", () => {
    const made = native({ ...BARS, highlight: "b" });
    expect(made).toMatchObject({ type: "bar", data: [{ labels: ["a", "b", "c"], values: [30, 12.5, 7] }] });
    expect(made.options.showValue).toBe(true);
    expect(made.options.dataLabelFormatCode).toBe('#,##0.0" ms"');
    const [a, b, c] = made.options.chartColors!;
    expect(a).toBe(c);
    expect(b).not.toBe(a);
    for (const colour of made.options.chartColors!) expect(colour).toMatch(/^[0-9A-F]{6}$/);
  });

  it("writes a year once, under the axis, when all the dates are of that year", () => {
    const made = native(LINE);
    expect(made.data[0]!.labels[0]).not.toContain("2026");
    expect(made.options.catAxisTitle).toBe("2026");
    expect(native({ ...LINE, xLabel: "Week" }).options.catAxisTitle).toBe("Week");
  });

  it("puts a target on as a dashed line, and a note beside its point and off the line", () => {
    const made = native({ ...LINE, target: { value: 200, label: "Target" }, notes: [{ x: week(3), text: "Cache on" }] });
    expect(made.levels).toEqual([1]);
    expect(made.labels).toMatchObject([{ series: 0, index: 3, text: "Cache on" }, { series: 1, index: 5, text: "Target 200 ms" }]);
    // The line falls through that point from the upper left, so the words go to its right.
    expect(made.labels[0]).toMatchObject({ position: "r" });
  });

  it("stacks shares to a hundred, and never puts a label where PowerPoint calls the file damaged", () => {
    const rows = ["a", "b"].flatMap((k) => ["x", "y"].map((s) => ({ k, s, v: 3 })));
    const made = native({ type: "bar", x: "k", y: "v", series: "s", stack: "percent", data: rows });
    expect(made.options).toMatchObject({ barGrouping: "percentStacked", showLegend: true });
    expect(made.options.dataLabelPosition).toBeUndefined();
    expect(native({ type: "donut", category: "k", value: "v", data: BARS.data })).toMatchObject({ type: "doughnut", options: { showPercent: true } });
  });

  it.each([
    ["small charts side by side", { ...BARS, facet: "k" }, "several"],
    ["dates an uneven time apart", { ...LINE, data: [...LINE.data, { week: "2026-09-01", ms: 170 }] }, "evenly"],
    ["shaded stretches", { ...LINE, bands: [{ from: week(1), to: week(2) }] }, "stretches"],
    ["a target over bars", { ...BARS, target: 10 }, "level"],
    ["a kind PowerPoint draws its own way", { type: "scatter", x: "a", y: "b", data: [{ a: 1, b: 2 }, { a: 2, b: 3 }] }, "PowerPoint"],
  ])("leaves %s to a picture, and says why", (_what, spec, said) => {
    expect(convert(spec)).toMatchObject({ reason: expect.stringContaining(said) });
  });

  it("writes numbers as they were given", () => {
    expect(numberFormat([1, 2], undefined)).toBe("#,##0");
    expect(numberFormat([1.25], "%")).toBe('#,##0.00"%"');
    expect(numberFormat([1200], "$")).toBe('"$"#,##0');
    expect(numberFormat([1], 'a "b"')).toBe(`#,##0" a 'b'"`);
  });
});

describe("what the library that writes the file leaves out", () => {
  const series = (name: string): string => `<c:ser><c:tx>${name}</c:tx><a:prstDash val="solid"/><c:marker><c:symbol val="circle"/><c:size val="6"/></c:marker><c:dLbls><c:showVal val="0"/></c:dLbls><c:val><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v></c:v></c:pt></c:val></c:ser>`;

  it("is added to the series it is about, in order, escaped", () => {
    const made = finishChart(series("one") + series("two"), {
      levels: [1],
      labels: [{ series: 0, index: 4, text: "later", position: "t", colour: "111111", size: 12 }, { series: 0, index: 1, text: "R&D <x>", position: "r", shift: -0.05, colour: "111111", size: 12 }],
    });
    const [one, two] = made.split("</c:ser>");
    expect(one!.indexOf('<c:idx val="1"/>')).toBeLessThan(one!.indexOf('<c:idx val="4"/>'));
    expect(one).toContain("R&amp;D &lt;x&gt;");
    expect(one).toContain('<c:y val="-0.0500"/>');
    expect(one).toContain('<a:prstDash val="solid"/>');
    expect(two).toContain('<a:prstDash val="dash"/>');
    expect(two).toContain('<c:symbol val="none"/>');
    expect(two).not.toContain("<c:dLbl>");
  });

  it("drops points that have no number, which some programs read as damage", () => {
    expect(finishChart(series("one"), { labels: [], levels: [] })).not.toContain("<c:v></c:v>");
  });
});
