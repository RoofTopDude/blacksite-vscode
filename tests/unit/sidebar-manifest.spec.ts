/* The sidebar is one icon and one view, with the pages as tabs inside it. The manifest, the
   navigation table and the host in extension.ts each describe part of that, and nothing else would
   notice if they drifted apart. */
import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import { WORKSPACE_DESTINATIONS, WORKSPACE_GROUPS, workspaceGroupOf, workspacePageFor, workspaceSurfaceId, workspaceTabs } from "../../src/shared/workspace-navigation.js";

const manifest = JSON.parse(fs.readFileSync("package.json", "utf8"));
const extension = fs.readFileSync("src/extension.ts", "utf8");
const surfaces = [...extension.matchAll(/\{ id: "(\w+)", label: "[^"]+", provider: /g)].map((match) => match[1]!);

describe("sidebar", () => {
  it("contributes one icon with one view, which is what lets VS Code drop its section headings", () => {
    expect(manifest.contributes.viewsContainers.activitybar).toHaveLength(1);
    const views = manifest.contributes.views.blacksite as { id: string; name: string; icon: string }[];
    expect(views.map((view) => view.id)).toEqual(["blacksite.main"]);
    expect(views[0]!.name).toBe(manifest.contributes.viewsContainers.activitybar[0].title);
    expect(fs.existsSync(views[0]!.icon)).toBe(true);
    expect(extension).toContain('new SurfaceHost("blacksite.main"');
  });

  it("gives every destination a command that exists", () => {
    const declared = new Set<string>(manifest.contributes.commands.map((entry: { command: string }) => entry.command));
    for (const id of surfaces) declared.add(`blacksite.${id}.focus`);
    expect(WORKSPACE_DESTINATIONS.filter((entry) => !declared.has(entry.command))).toEqual([]);
  });

  it("names every tabbed page the way the host knows it", () => {
    const tabbed = WORKSPACE_DESTINATIONS.filter((entry) => entry.id === "chat" || entry.id === "map" || workspaceTabs(entry.id).length);
    expect(tabbed.map((entry) => workspaceSurfaceId(entry.id)).sort()).toEqual([...surfaces].sort());
  });

  it("puts the pages of a tab together, and gives a page with its own tab no second row", () => {
    expect(workspaceTabs("runs").map((tab) => tab.id)).toEqual(["plans", "tickets", "loops", "runs"]);
    expect(workspaceTabs("skills").map((tab) => tab.id)).toEqual(["skills", "assets", "context", "data", "external-data", "pau"]);
    for (const id of ["chat", "map", "mcp", "hooks"] as const) expect(workspaceTabs(id)).toEqual([]);
    expect(WORKSPACE_GROUPS.map((group) => group.id)).toEqual(["chat", "map", "work", "library"]);
    expect(new Set(WORKSPACE_DESTINATIONS.map((entry) => workspaceGroupOf(entry.id)))).toEqual(new Set(WORKSPACE_GROUPS.map((group) => group.id)));
  });

  it("returns to the page of a tab that was last open, and never to one that opens in the editor", () => {
    expect(workspacePageFor("work", [])).toBe("plans");
    expect(workspacePageFor("work", ["map", "loops", "tickets"])).toBe("loops");
    expect(workspacePageFor("library", ["hooks", "mcp", "data"])).toBe("data");
    expect(workspacePageFor("chat", ["plans"])).toBe("chat");
  });
});
