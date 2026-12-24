/* Opens every Blacksite page in a real VS Code window. The unit tests drive the page host with a
   stand-in for VS Code; this is where the manifest, the generated focus commands and the webviews
   have to agree with the real thing. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const SURFACES = ["chat", "map", "plans", "tickets", "loops", "runs", "skills", "baseContext", "data", "pau"];

async function run() {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "extension", "package.json"), "utf8"));
  const extension = vscode.extensions.getExtension(`${manifest.publisher}.${manifest.name}`);
  assert.ok(extension, "the extension should be installed in the test window");
  await extension.activate();

  const known = new Set(await vscode.commands.getCommands(true));
  const missing = SURFACES.map((name) => `blacksite.${name}.focus`).filter((command) => !known.has(command));
  assert.deepEqual(missing, [], "every surface should have its focus command");
  const undeclared = manifest.contributes.commands.map((entry) => entry.command).filter((command) => !known.has(command));
  assert.deepEqual(undeclared, [], "every contributed command should be registered");

  for (const name of [...SURFACES, "plans", "chat"]) {
    await vscode.commands.executeCommand(`blacksite.${name}.focus`);
    await new Promise((resolve) => setTimeout(resolve, 400));
  }

  // A page moves to an editor tab and back, and the Map, which has a panel of its own, does too.
  for (const [page, label] of [["tickets", "Blacksite: Tickets"], ["map", "Blacksite: Codebase Map"]]) {
    const inEditor = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs).some((tab) => tab.label === label);
    const settles = async (expected) => {
      for (let i = 0; i < 40 && inEditor() !== expected; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(inEditor(), expected, `${label} should ${expected ? "" : "not "}be open in the editor`);
    };
    await vscode.commands.executeCommand("blacksite.openPageInEditor", page);
    await settles(true);
    await vscode.commands.executeCommand("blacksite.showPageInSidebar", page);
    await settles(false);
  }
  console.log(`smoke: opened ${SURFACES.length} surfaces in VS Code ${vscode.version}`);
}

module.exports = { run };
