import { describe, expect, it } from "vitest";
import { renderDiagramSvg } from "../../src/shared/diagram-render.js";
import { describeDiagram, isDiagramSpec, parseDiagramSpec, type DiagramSpec } from "../../src/shared/diagram-spec.js";

/* The `diagram` block: read however a model happens to write it, and drawn so that no part ever lies
   on another, whatever the width. */

const read = (spec: unknown): DiagramSpec => {
  const parsed = parseDiagramSpec(JSON.stringify(spec));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.spec;
};
interface Box { x: number; y: number; w: number; h: number }
const boxes = (svg: string): Box[] => [...svg.matchAll(/<rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.]+)" height="([\d.]+)" rx="7"/g)].map(([, x, y, w, h]) => ({ x: Number(x), y: Number(y), w: Number(w), h: Number(h) }));
const overlaps = (all: readonly Box[]): number => all.flatMap((a, index) => all.slice(index + 1).filter((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h)).length;
const size = (svg: string): { width: number; height: number } => { const [, width, height] = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg)!; return { width: Number(width), height: Number(height) }; };
/** A system of `count` parts in `groups` areas, each part calling one or two later ones. */
const system = (count: number, groups: number): unknown => ({
  groups: Array.from({ length: groups }, (_, index) => ({ id: `g${index}`, label: `Area ${index}` })),
  nodes: Array.from({ length: count }, (_, index) => ({ id: `n${index}`, label: `Service number ${index}`, kind: "service", ...(groups ? { group: `g${Math.floor((index / count) * groups)}` } : {}) })),
  links: Array.from({ length: count - 1 }, (_, index) => [`n${index}`, `n${Math.min(count - 1, index + 1 + (index % 3))}`, index % 2 ? "calls" : ""]),
});

describe("reading a diagram", () => {
  it("tells it from Mermaid by its first letter", () => {
    expect(isDiagramSpec(' {"nodes": []}')).toBe(true);
    expect(isDiagramSpec("flowchart TD\nA-->B")).toBe(false);
  });

  it("understands links as lists, as objects and as arrows, under the names other tools use", () => {
    const spec = read({ nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }], edges: [["a", "b", "reads"], { source: "b", target: "c", label: "writes", style: "dashed" }, "a -> c: SQL"] });
    expect(spec.links).toMatchObject([{ from: "a", to: "b", label: "reads" }, { from: "b", to: "c", label: "writes", dashed: true }, { from: "a", to: "c", label: "SQL" }]);
  });

  it("knows a product by what it is", () => {
    const spec = read({ nodes: [{ id: "a", label: "A", kind: "postgres" }, { id: "b", label: "B", kind: "kafka" }], links: [["a", "b"]] });
    expect(spec.nodes.map(({ kind }) => kind)).toEqual(["database", "queue"]);
  });

  it("names the part a link is missing, and those there are", () => {
    const parsed = parseDiagramSpec(JSON.stringify({ nodes: [{ id: "api", label: "API" }], links: [["api", "db"]] }));
    expect(parsed).toMatchObject({ ok: false, error: expect.stringMatching(/db[\s\S]*api/) });
  });

  it("says what it is in a sentence, for somebody who cannot see it", () => {
    expect(describeDiagram(read(system(4, 2)))).toMatch(/4 parts/);
  });
});

describe("drawing a diagram", () => {
  it.each([[3, 0], [8, 2], [16, 4], [30, 5]])("keeps %i parts in %i areas apart, and inside the width of the chat", (count, groups) => {
    const svg = renderDiagramSvg(read(system(count, groups)), { width: 420 });
    expect(boxes(svg)).toHaveLength(count);
    expect(overlaps(boxes(svg))).toBe(0);
    expect(size(svg).width).toBeLessThanOrEqual(420 * 1.35);
  });

  it("fits the space of a slide", () => {
    const svg = renderDiagramSvg(read({ ...(system(9, 3) as object), direction: "right" }), { width: 760, height: 380, theme: "light" });
    const { width, height } = size(svg);
    expect(Math.min(760 / width, 380 / height)).toBeGreaterThan(0.7);
    expect(overlaps(boxes(svg))).toBe(0);
  });

  it("writes the name of an area over the links that come into it", () => {
    const svg = renderDiagramSvg(read(system(8, 2)), { width: 420 });
    expect(svg.lastIndexOf('stroke-width="1.4"')).toBeLessThan(svg.indexOf(">Area 1<"));
  });

  it("escapes what it is given", () => {
    expect(renderDiagramSvg(read({ nodes: [{ id: "a", label: "<script>x</script>" }], links: [] }))).not.toContain("<script>");
  });
});
