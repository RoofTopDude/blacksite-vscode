import * as fs from "node:fs";
import * as path from "node:path";

/** A scene with a camera move and two shots: the kind of thing a deck shows a clip of. */
export const SCENE = `
import * as THREE from "three";
import { stage } from "blacksite/stage";
const renderer = new THREE.WebGLRenderer({ antialias: true });
const scene = new THREE.Scene();
scene.background = new THREE.Color("#0c1220");
const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 60);
const racks = new THREE.Group();
for (let x = -3; x <= 3; x++) for (let z = -2; z <= 2; z++) {
  const rack = new THREE.Mesh(new THREE.BoxGeometry(0.7, 1.4 + ((x * 7 + z * 13) % 5) * 0.12, 0.9), new THREE.MeshStandardMaterial({ color: (x + z) % 3 === 0 ? "#3d8bff" : "#33415c", roughness: 0.4, metalness: 0.2 }));
  rack.position.set(x * 1.1, 0.7, z * 1.4);
  racks.add(rack);
}
const floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshStandardMaterial({ color: "#1a2333" }));
floor.rotation.x = -Math.PI / 2;
const sun = new THREE.DirectionalLight("#ffffff", 3);
sun.position.set(4, 8, 5);
scene.add(racks, floor, sun, new THREE.HemisphereLight("#9cc0ff", "#101820", 1.2));
stage({
  duration: 8, fps: 15, shots: [{ name: "Overview", at: 0 }, { name: "Racks", at: 4 }], view: renderer.domElement,
  resize({ width, height, pixelRatio }) { renderer.setPixelRatio(Math.min(pixelRatio, 1)); renderer.setSize(width, height); camera.aspect = width / height; camera.updateProjectionMatrix(); },
  draw(t, { shot, shotProgress }) {
    if (shot === "Overview") camera.position.set(Math.sin(t * 0.3) * 9, 6 - shotProgress, Math.cos(t * 0.3) * 9);
    else camera.position.set(3.4 - shotProgress * 2, 1.5, 4.2);
    camera.lookAt(0, 0.6, 0);
    renderer.render(scene, camera);
  },
  sound(ctx, out) { const o = ctx.createOscillator(); const g = ctx.createGain(); g.gain.value = 0.08; o.frequency.value = 180; o.connect(g).connect(out); o.start(0); o.stop(8); },
});`;

export const DECK = `---
title: Moving search off the monolith
subtitle: What we learned in twelve weeks, and what we ask for next
author: Platform team
date: January 2027
theme: light
accent: "#1f6feb"
footer: Platform review
---

# Moving search off the monolith

What we learned in twelve weeks, and what we ask for next

Notes: Welcome everyone. Two asks at the end: budget for a second region, and one hire.

---

## Search is faster, cheaper and quieter

\`\`\`stats
142 ms | p95 latency | was 610 ms
$18.4k | monthly cost | down 37%
3 | pages this quarter | down from 21
\`\`\`

Every number is measured on production traffic, twelve weeks after the switch.

Notes: The cost figure includes the new cache.

---

## Latency fell in two steps

- The **query cache** took out repeated work in week 4
- Moving the **index** to its own cluster did the rest
- Nothing regressed for other callers

\`\`\`chart
{"type":"line","title":"p95 search latency","x":"week","y":"ms","unit":" ms","file":"data/latency.csv","target":{"value":200,"label":"Target"},"notes":[{"x":"2026-10-26","text":"Cache on"},{"x":"2026-11-23","text":"Own cluster"}]}
\`\`\`

---

## How a query travels now

\`\`\`diagram
{"direction":"right","nodes":[{"id":"web","label":"Web app","kind":"browser"},{"id":"gw","label":"Gateway","kind":"gateway"},{"id":"cache","label":"Query cache","detail":"60 s, Redis","kind":"cache"},{"id":"search","label":"Search service","kind":"service","highlight":true},{"id":"index","label":"Index","detail":"3 replicas","kind":"database"},{"id":"feed","label":"Change feed","kind":"queue"},{"id":"mono","label":"Monolith","kind":"service"}],"links":[["web","gw"],["gw","cache","looks up"],["cache","search","on a miss"],["search","index"],["mono","feed","publishes"],{"from":"feed","to":"index","label":"updates","dashed":true}]}
\`\`\`

---

## Inside the new cluster

\`\`\`video
file: scenes/cluster.ts
shot: Racks
to: 2
sound: on
\`\`\`

- Seven nodes, two of them spare
- One node can fail without anyone noticing

Notes: This is rendered, not filmed.

---

## What it costs

| Item | Before | After | Change |
|---|---|---|---|
| Compute | $21,300 | $9,800 | -54% |
| Cache | $0 | $2,100 | new |
| Storage | $7,900 | $6,500 | -18% |
| **Total** | **$29,200** | **$18,400** | **-37%** |

---

## Two ways to do the second region

### Active and standby

- Ready in six weeks
- Fails over in about four minutes
- $6k a month

### Active in both

- Ready in four months
- No failover at all
- $14k a month

---

# What we ask for

---

> We stopped dreading Mondays.
> — On-call engineer, week 11

---

## Two decisions today

1. Approve $6k a month for a standby region
2. Open one search engineer role

\`\`\`mermaid
flowchart TD
  A[Approve] --> B[Build standby]
  B --> C{Drill passes?}
  C -- yes --> D[Go live]
  C -- no --> B
\`\`\`
`;

export function writeSample(workspace: string): string {
  for (const folder of ["data", "scenes"]) fs.mkdirSync(path.join(workspace, folder), { recursive: true });
  const start = Date.UTC(2026, 9, 5);
  const values = [610, 598, 621, 344, 331, 322, 318, 158, 149, 146, 141, 142];
  fs.writeFileSync(path.join(workspace, "data", "latency.csv"), `week,ms,ignored\n${values.map((value, index) => `${new Date(start + index * 7 * 86_400_000).toISOString().slice(0, 10)},${value},x`).join("\n")}\n`);
  fs.writeFileSync(path.join(workspace, "scenes", "cluster.ts"), SCENE);
  const file = path.join(workspace, "review.deck.md");
  fs.writeFileSync(file, DECK);
  return file;
}
