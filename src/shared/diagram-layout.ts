/* Where the parts of a `diagram` go, and how the links get between them.
 *
 * Everything here is in two directions that have no name on the screen: `along` runs through the
 * ranks, `across` lies within one. A diagram that reads down and one that reads to the right are the
 * same layout with the two swapped at the end.
 *
 * Links never cross a part. They run in the channels between ranks, each stretch on a track of its
 * own, and pass a rank through the gaps between its parts. A channel is as wide as its tracks need,
 * so the space between two ranks grows with the traffic in it.
 */
import type { DiagramLink, DiagramSpec } from "./diagram-spec.js";

export interface Size { across: number; along: number }
export interface PlacedNode extends Size { id: string; rank: number; at: Size }
export interface Point { across: number; along: number }
export interface PlacedLink { link: DiagramLink; points: Point[] }
export interface PlacedGroup { id: string; from: Point; to: Point }
export interface DiagramLayout extends Size {
  nodes: PlacedNode[];
  links: PlacedLink[];
  groups: PlacedGroup[];
  /** How many links run past the outermost parts of a rank, on the busier side. */
  outer: number;
}

export interface LayoutRules {
  /** The size of a part, by id. All parts of a rank get the longest `along` among them. */
  size: (id: string) => Size;
  /** The most room there is across; a rank that needs more is split. */
  room: number;
  /** Least space between two parts of a rank, and between two ranks. */
  gap: number;
  channel: number;
  /** Space inside a group's frame: at its two sides, before its first rank and after its last. */
  sides: readonly [number, number];
  head: number;
  tail: number;
  /** How wide a track is when the stretch on it carries words. */
  labelled: (link: DiagramLink) => number;
}

const TRACK = 10;

interface Rank { ids: string[]; group?: string }

/** Longest path from a start, with the links that close a circle left out of the count. */
function levels(spec: DiagramSpec, ids: readonly string[]): Map<string, number> {
  const inside = new Set(ids);
  const next = new Map(ids.map((id) => [id, spec.links.filter((link) => link.from === id && inside.has(link.to)).map((link) => link.to)]));
  const state = new Map<string, "open" | "done">();
  const order: string[] = [];
  const back = new Set<string>();
  const visit = (id: string): void => {
    state.set(id, "open");
    for (const to of next.get(id)!) {
      if (state.get(to) === "open") back.add(`${id}\0${to}`);
      else if (!state.has(to)) visit(to);
    }
    state.set(id, "done");
    order.unshift(id);
  };
  // From what nothing leads to, so that a circle is broken where it is entered.
  const starts = ids.filter((id) => !spec.links.some((link) => link.to === id && inside.has(link.from)));
  for (const id of [...starts, ...ids]) if (!state.has(id)) visit(id);
  const level = new Map(ids.map((id) => [id, 0]));
  for (const id of order) for (const to of next.get(id)!) if (!back.has(`${id}\0${to}`)) level.set(to, Math.max(level.get(to)!, level.get(id)! + 1));
  return level;
}

function ranksOf(spec: DiagramSpec, capacity: number): Rank[] {
  const split = (ids: string[], group?: string): Rank[] => {
    // Rows of nearly the same length, rather than full ones and a last one with a single part.
    const rows = Math.max(1, Math.ceil(ids.length / capacity));
    const per = Math.ceil(ids.length / rows);
    return Array.from({ length: rows }, (_, row) => ({ ids: ids.slice(row * per, (row + 1) * per), ...(group ? { group } : {}) }));
  };
  const byLevel = (ids: string[], group?: string): Rank[] => {
    const level = levels(spec, ids);
    return Array.from({ length: Math.max(...level.values()) + 1 }, (_, at) => ids.filter((id) => level.get(id) === at)).filter((row) => row.length).flatMap((row) => split(row, group));
  };
  const loose = spec.nodes.filter((node) => !node.group).map((node) => node.id);
  if (!spec.groups.length) return byLevel(loose);
  const sends = (id: string): boolean => !spec.links.some((link) => link.to === id);
  const [before, after] = [loose.filter(sends), loose.filter((id) => !sends(id))];
  return [
    ...(before.length ? byLevel(before) : []),
    ...spec.groups.flatMap((group) => split(spec.nodes.filter((node) => node.group === group.id).map((node) => node.id), group.id)),
    ...(after.length ? byLevel(after) : []),
  ];
}

/** Puts linked parts near each other, by moving each towards the middle of what it is linked to. */
function untangle(spec: DiagramSpec, ranks: Rank[]): void {
  const place = new Map<string, { rank: number; at: number }>();
  const settle = (): void => ranks.forEach((rank, r) => rank.ids.forEach((id, index) => place.set(id, { rank: r, at: (index + 0.5) / rank.ids.length })));
  const cost = (): number => {
    settle();
    let sum = 0;
    const ends = spec.links.map((link) => [place.get(link.from)!, place.get(link.to)!] as const);
    for (const [i, [a, b]] of ends.entries()) {
      sum += Math.abs(a.at - b.at) * 0.6;
      // Two parts of one rank that talk want to stand side by side.
      if (a.rank === b.rank) sum += (Math.abs(a.at - b.at) * ranks[a.rank]!.ids.length - 1) * 0.8;
      for (const [c, d] of ends.slice(i + 1)) if (Math.min(a.rank, b.rank) < Math.max(c.rank, d.rank) && Math.min(c.rank, d.rank) < Math.max(a.rank, b.rank) && (a.at - c.at) * (b.at - d.at) < 0) sum += 1;
    }
    return sum;
  };
  let best = cost();
  let kept = ranks.map((rank) => [...rank.ids]);
  for (let round = 0; round < 8; round++) {
    const sweep = round % 2 ? [...ranks].reverse() : ranks;
    for (const rank of sweep) {
      settle();
      const pull = new Map(rank.ids.map((id) => {
        const near = spec.links.flatMap((link) => (link.from === id ? [link.to] : link.to === id ? [link.from] : [])).map((other) => place.get(other)!.at);
        return [id, near.length ? near.reduce((sum, at) => sum + at, 0) / near.length : place.get(id)!.at];
      }));
      rank.ids.sort((a, b) => pull.get(a)! - pull.get(b)!);
    }
    const now = cost();
    if (now < best - 1e-9) { best = now; kept = ranks.map((rank) => [...rank.ids]); }
  }
  ranks.forEach((rank, index) => { rank.ids = kept[index]!; });
  // Neighbours change places while that helps, which the averages above cannot see.
  for (let improved = true, rounds = 0; improved && rounds < 6; rounds++) {
    improved = false;
    for (const rank of ranks) {
      for (let index = 0; index + 1 < rank.ids.length; index++) {
        const swap = (): void => { [rank.ids[index], rank.ids[index + 1]] = [rank.ids[index + 1]!, rank.ids[index]!]; };
        swap();
        const now = cost();
        if (now < best - 1e-9) { best = now; improved = true; } else swap();
      }
    }
  }
}

interface Stretch { link: number; channel: number; from: number; to: number; /** Where it leaves the channel, towards the rank before or after it. */ before: number[]; after: number[]; track: number }

export function layOutDiagram(spec: DiagramSpec, rules: LayoutRules): DiagramLayout {
  const { gap } = rules;
  const widest = Math.max(...spec.nodes.map((node) => rules.size(node.id).across));
  const [side, far] = rules.sides;
  const ranks = ranksOf(spec, Math.max(1, Math.floor((rules.room - side - far + gap + 0.5) / (widest + gap))));
  untangle(spec, ranks);

  // ── across ──
  const span = Math.max(...ranks.map((rank) => rank.ids.length * (widest + gap) - gap));
  const across = span + side + far;
  const nodes = new Map<string, PlacedNode>();
  const depth = ranks.map((rank) => Math.max(...rank.ids.map((id) => rules.size(id).along)));
  ranks.forEach((rank, r) => {
    const start = side + (span - (rank.ids.length * (widest + gap) - gap)) / 2;
    rank.ids.forEach((id, index) => nodes.set(id, { id, rank: r, across: widest, along: depth[r]!, at: { across: start + index * (widest + gap), along: 0 } }));
  });
  const middle = (id: string): number => nodes.get(id)!.at.across + widest / 2;

  // ── the way each link takes ──
  interface Way { link: DiagramLink; through: Array<{ rank: number; across: number }>; start: number; end: number; beside?: boolean }
  const usedGaps = new Map<string, number>();
  const pair = new Map<string, number>();
  const ways = spec.links.map((link): Way => {
    const [a, b] = [nodes.get(link.from)!, nodes.get(link.to)!];
    const way: Way = { link, through: [], start: middle(link.from), end: middle(link.to) };
    if (a.rank === b.rank) {
      const [i, j] = [ranks[a.rank]!.ids.indexOf(a.id), ranks[a.rank]!.ids.indexOf(b.id)];
      const key = [link.from, link.to].sort().join("\0");
      const beside = Math.abs(i - j) === 1 && !pair.has(key);
      pair.set(key, 1);
      if (beside) way.beside = true;
      return way;
    }
    const step = Math.sign(b.rank - a.rank);
    for (let r = a.rank + step; r !== b.rank; r += step) {
      const share = (r - a.rank) / (b.rank - a.rank);
      const ideal = way.start + (way.end - way.start) * share;
      const row = ranks[r]!.ids.map((id) => nodes.get(id)!);
      const gaps = [row[0]!.at.across - gap / 2, ...row.map((node) => node.at.across + widest + gap / 2)];
      const cost = (at: number, index: number): number => Math.abs(at - ideal) + (usedGaps.get(`${r}:${index}`) ?? 0) * 14;
      const index = gaps.reduce((best, at, each) => (cost(at, each) < cost(gaps[best]!, best) ? each : best), 0);
      usedGaps.set(`${r}:${index}`, (usedGaps.get(`${r}:${index}`) ?? 0) + 1);
      way.through.push({ rank: r, across: gaps[index]! });
    }
    return way;
  });
  // Links that share a gap stand beside each other in it, and one that goes through the same gap of
  // several ranks keeps its lane the whole way, or it would step aside at every rank.
  interface Run { passes: Way["through"]; from: number; to: number; towards: number; lane: number }
  const runs = new Map<number, Run[]>();
  for (const way of ways) {
    let run: Run | undefined;
    way.through.forEach((pass, index) => {
      if (run && Math.abs(run.passes[0]!.across - pass.across) < 0.5) { run.passes.push(pass); run.from = Math.min(run.from, pass.rank); run.to = Math.max(run.to, pass.rank); run.towards = way.through[index + 1]?.across ?? way.end; return; }
      run = { passes: [pass], from: pass.rank, to: pass.rank, towards: (way.through[index - 1]?.across ?? way.start) + (way.through[index + 1]?.across ?? way.end), lane: 0 };
      const at = Math.round(pass.across);
      runs.set(at, [...(runs.get(at) ?? []), run]);
    });
  }
  let outer = 0;
  for (const [at, sharing] of runs) {
    for (const run of sharing.sort((a, b) => a.towards - b.towards)) {
      const busy = new Set(sharing.filter((other) => other !== run && other.lane > 0 && other.from <= run.to && run.from <= other.to).map((other) => other.lane));
      run.lane = 1;
      while (busy.has(run.lane)) run.lane++;
    }
    const lanes = Math.max(...sharing.map((run) => run.lane));
    const edge = at < side || at > side + span;
    if (edge) outer = Math.max(outer, lanes);
    const wide = Math.min(8, (edge ? (at < side ? side : far) + gap / 2 : gap) / (lanes + 1));
    // At the edge of the drawing the lanes fill the frame's own margin, from the parts outwards.
    const first = edge ? (at < side ? side - 6 - (lanes - 1) * wide : side + span + 6) : at - ((lanes - 1) / 2) * wide;
    for (const run of sharing) for (const pass of run.passes) pass.across = first + (run.lane - 1) * wide;
  }

  // ── where on a part each link touches it ──
  const ports = new Map<string, Array<{ way: Way; end: "start" | "end"; towards: number }>>();
  for (const way of ways) {
    if (way.beside) continue;
    const [a, b] = [nodes.get(way.link.from)!, nodes.get(way.link.to)!];
    const [leave, arrive] = a.rank === b.rank ? ["after", "after"] : a.rank < b.rank ? ["after", "before"] : ["before", "after"];
    const add = (key: string, port: { way: Way; end: "start" | "end"; towards: number }): void => { ports.set(key, [...(ports.get(key) ?? []), port]); };
    add(`${a.id}\0${leave}`, { way, end: "start", towards: way.through[0]?.across ?? way.end });
    add(`${b.id}\0${arrive}`, { way, end: "end", towards: way.through.at(-1)?.across ?? way.start });
  }
  for (const [key, touching] of ports) {
    const centre = middle(key.split("\0")[0]!);
    const apart = Math.min(24, (widest - 24) / Math.max(1, touching.length - 1));
    touching.sort((a, b) => a.towards - b.towards);
    touching.forEach((port, index) => { port.way[port.end] = centre + (touching.length > 1 ? (index - (touching.length - 1) / 2) * apart : 0); });
  }
  // A link that nearly lines up is made to, as long as nothing else touches that side.
  for (const way of ways) {
    if (way.beside || way.through.length || Math.abs(way.start - way.end) > 14 || way.start === way.end) continue;
    const alone = (id: string, end: "start" | "end"): boolean => [...ports].some(([key, touching]) => key.startsWith(`${id}\0`) && touching.length === 1 && touching[0]!.way === way && touching[0]!.end === end);
    if (alone(way.link.to, "end")) way.end = way.start; else if (alone(way.link.from, "start")) way.start = way.end;
  }

  // ── tracks ──
  const stretches: Stretch[] = [];
  const channels: Stretch[][] = Array.from({ length: ranks.length + 1 }, () => []);
  ways.forEach((way, index) => {
    if (way.beside) return;
    const [a, b] = [nodes.get(way.link.from)!, nodes.get(way.link.to)!];
    const down = b.rank >= a.rank;
    const stops = [way.start, ...way.through.map((pass) => pass.across), way.end];
    for (let at = 0; at + 1 < stops.length; at++) {
      const channel = a.rank === b.rank ? a.rank + 1 : down ? a.rank + 1 + at : a.rank - at;
      const [from, to] = [stops[at]!, stops[at + 1]!];
      if (Math.abs(from - to) < 0.5 && a.rank !== b.rank) continue;
      const stretch: Stretch = { link: index, channel, from, to, before: a.rank === b.rank ? [from, to] : [down ? from : to], after: a.rank === b.rank ? [] : [down ? to : from], track: 0 };
      stretches.push(stretch);
      channels[channel]!.push(stretch);
    }
  });
  const near = (a: readonly number[], b: readonly number[]): boolean => a.some((x) => b.some((y) => Math.abs(x - y) < 5));
  for (const channel of channels) {
    const placed: Stretch[] = [];
    for (const stretch of channel.sort((a, b) => Math.abs(a.from - a.to) - Math.abs(b.from - b.to))) {
      const [lo, hi] = [Math.min(stretch.from, stretch.to), Math.max(stretch.from, stretch.to)];
      const clear = (track: number, strict: boolean): boolean => placed.every((other) => {
        const [l, h] = [Math.min(other.from, other.to), Math.max(other.from, other.to)];
        if (other.track === track) return hi + 8 < l || h + 8 < lo;
        // One that comes from before and one that goes on after, at the same place, must not pass each other.
        if (strict && near(stretch.before, other.after) && track > other.track) return false;
        if (strict && near(stretch.after, other.before) && track < other.track) return false;
        return true;
      });
      const tracks = Array.from({ length: placed.length + 1 }, (_, track) => track);
      stretch.track = tracks.find((track) => clear(track, true)) ?? tracks.find((track) => clear(track, false)) ?? placed.length;
      placed.push(stretch);
    }
  }

  // ── along ──
  const trackAt: number[][] = [];
  const starts: number[] = [];
  const groups: PlacedGroup[] = [];
  let along = 0;
  let open: PlacedGroup | undefined;
  for (let r = 0; r <= ranks.length; r++) {
    const rank = ranks[r];
    const changes = r > 0 && r < ranks.length && ranks[r - 1]!.group !== rank!.group;
    const edge = r === 0 || r === ranks.length;
    if (open && (r === ranks.length || changes)) { along += rules.tail; open.to = { across, along }; open = undefined; }
    const widths: number[] = [];
    for (const stretch of channels[r]!) widths[stretch.track] = Math.max(widths[stretch.track] ?? 0, rules.labelled(ways[stretch.link]!.link) || TRACK);
    const straight = !edge && ways.some((way) => !way.beside && way.link.label && rules.labelled(way.link));
    const used = Array.from(widths, (wide) => wide ?? TRACK);
    const traffic = used.reduce((sum, wide) => sum + wide, 0);
    const crossed = ways.some((way) => { const [a, b] = [nodes.get(way.link.from)!.rank, nodes.get(way.link.to)!.rank]; return Math.min(a, b) < r && Math.max(a, b) >= r; });
    const wide = edge && !traffic ? 0 : !crossed && !traffic ? 16 : Math.max(edge ? 0 : changes ? rules.channel * 0.7 : rules.channel, traffic + (edge ? 14 : 24), straight ? 30 : 0);
    let at = along + (wide - traffic) / 2;
    trackAt.push(used.map((width) => { const centre = at + width / 2; at += width; return centre; }));
    along += wide;
    if (!rank) break;
    if (rank.group && (r === 0 || ranks[r - 1]!.group !== rank.group)) { open = { id: rank.group, from: { across: 0, along }, to: { across, along } }; groups.push(open); along += rules.head; }
    starts.push(along);
    for (const id of rank.ids) nodes.get(id)!.at.along = along;
    along += depth[r]!;
  }

  const links = ways.map((way, index): PlacedLink => {
    const [a, b] = [nodes.get(way.link.from)!, nodes.get(way.link.to)!];
    if (way.beside) {
      const [left, right] = a.at.across < b.at.across ? [a, b] : [b, a];
      const level = a.at.along + a.along / 2;
      const ends = [{ across: left.at.across + widest, along: level }, { across: right.at.across, along: level }];
      return { link: way.link, points: left === a ? ends : ends.reverse() };
    }
    const down = b.rank >= a.rank;
    const points: Point[] = [{ across: way.start, along: down ? a.at.along + a.along : a.at.along }];
    for (const stretch of stretches.filter((each) => each.link === index)) {
      const level = trackAt[stretch.channel]![stretch.track]!;
      points.push({ across: stretch.from, along: level }, { across: stretch.to, along: level });
    }
    points.push({ across: way.end, along: a.rank === b.rank ? b.at.along + b.along : down ? b.at.along : b.at.along + b.along });
    return { link: way.link, points };
  });
  return { across, along, nodes: [...nodes.values()], links, groups, outer };
}
