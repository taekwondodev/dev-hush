import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

const relativeAgentDir = fileURLToPath(new URL("../../", import.meta.url));
const agentDir = existsSync(join(relativeAgentDir, "install/current-version"))
  ? relativeAgentDir
  : (process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent"));
const release = readFileSync(join(agentDir, "install/current-version"), "utf8").trim();
const modules = join(agentDir, "install/releases", release, "node_modules");
const { createJiti } = await import(join(modules, "jiti/lib/jiti.mjs"));
const piRoot = join(modules, "@earendil-works/pi-coding-agent");
const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": `${piRoot}/dist/index.js`,
    "@earendil-works/pi-tui": `${piRoot}/../pi-tui/dist/index.js`,
  },
});
const [pi, visibility, assistantAdapter, toolAdapter, workAdapter] = await Promise.all([
  import(`${piRoot}/dist/index.js`),
  jiti.import("./lib/visibility.ts"),
  jiti.import("./lib/collapsed-thinking.ts"),
  jiti.import("./lib/built-in-tool-shells.ts"),
  jiti.import("./lib/dev-work-messages.ts"),
]);
pi.initTheme("dark", false);
assistantAdapter.installHushCollapsedThinkingLayout();
toolAdapter.installHushBuiltInToolShellLayout();
workAdapter.installHushDevWorkMessageLayout();
visibility.setHushPresentation(true);

const intermediate = new pi.AssistantMessageComponent({ role: "assistant", content: [
  { type: "text", text: "working through it" },
], stopReason: "stop" });
assert.match(intermediate.render(100).join("\n"), /working through it/, "intermediate prose is visible immediately");
const finalMessage = { role: "assistant", content: [{ type: "text", text: "As reported above, do you agree?" }], stopReason: "stop" };
const final = new pi.AssistantMessageComponent();
final.updateContent(finalMessage, true);
assert.match(final.render(100).join("\n"), /As reported above/, "streaming prose is visible");
final.updateContent(finalMessage, false);
assert.match(final.render(100).join("\n"), /As reported above/, "completed prose stays visible");
const reportMessage = { role: "assistant", content: [
  { type: "thinking", thinking: "private reasoning" },
  { type: "text", text: "Standards: complete. Spec: complete. Adversarial: pending." },
  { type: "toolCall", id: "wait", name: "bash", arguments: { command: "wait-for-review" } },
], stopReason: "toolUse" };
const report = new pi.AssistantMessageComponent(reportMessage);
assert.match(report.render(100).join("\n"), /Standards: complete/, "a report attached to a tool call is visible");
assert.doesNotMatch(report.render(100).join("\n"), /private reasoning|wait-for-review/, "thinking and tool arguments remain hidden");
final.invalidate();
report.invalidate();
assert.match(report.render(100).join("\n"), /Standards: complete/, "continuation does not hide an earlier report");
assert.deepEqual(reportMessage.content.length, 3, "presentation leaves the semantic message intact");
visibility.setHushPresentation(false);
report.invalidate();
assert.match(report.render(100).join("\n"), /private reasoning/, "disabling Hush restores original thinking content");
visibility.setHushPresentation(true);
report.invalidate();
assert.match(report.render(100).join("\n"), /Standards: complete/, "re-enabling Hush preserves the report");
assert.doesNotMatch(report.render(100).join("\n"), /private reasoning|wait-for-review/, "re-enabling Hush hides thinking and tool arguments");
visibility.setHushStockExportRendering(true);
report.invalidate();
assert.match(report.render(100).join("\n"), /Standards: complete/, "export preserves the report");
assert.match(report.render(100).join("\n"), /private reasoning/, "export restores thinking");
visibility.setHushStockExportRendering(false);
report.invalidate();
const historicalToolUse = new pi.AssistantMessageComponent({ role: "assistant", content: [
  { type: "toolCall", id: "call", name: "bash", arguments: { command: "hidden-command" } },
], stopReason: "toolUse" });
assert.deepEqual(historicalToolUse.render(80), [], "tool-call-only assistant messages remain gapless");

const tool = new pi.ToolExecutionComponent("bash", "script-call", {
  command: "python3 intermediate-script.py",
}, {}, undefined, { requestRender() {} }, process.cwd());
assert.deepEqual(tool.render(80), [], "pending script commands are hidden");
tool.updateResult({ content: [{ type: "text", text: "script output" }], isError: false });
assert.deepEqual(tool.render(80), [], "successful customized tool rows are hidden");
visibility.setHushStockExportRendering(true);
assert.notDeepEqual(tool.render(80), [], "export rendering restores successful tool output");
visibility.setHushStockExportRendering(false);
tool.updateResult({ content: [{ type: "text", text: "Traceback in intermediate-script.py" }], isError: true });
const failureLines = tool.render(100).join("\n");
assert.equal(failureLines, "", "ordinary script failures stay completely hidden");
assert.doesNotMatch(failureLines, /python3|intermediate-script|Traceback/, "failed scripts do not leak commands or output");
visibility.setHushStockExportRendering(true);
assert.match(tool.render(100).join("\n"), /intermediate-script/, "export restores the failed script details");
visibility.setHushStockExportRendering(false);
visibility.setHushPresentation(false);
assert.match(tool.render(100).join("\n"), /Traceback/, "disabling Hush restores raw failure output");
visibility.setHushPresentation(true);

for (const renderShell of ["default", "self"]) {
  const custom = new pi.ToolExecutionComponent("codemode", `custom-${renderShell}`, {}, {}, {
    renderShell,
    renderCall: () => ({ render: () => ["intermediate script source"] }),
    renderResult: () => ({ render: () => ["raw script output"] }),
  }, { requestRender() {} }, process.cwd());
  assert.deepEqual(custom.render(80), [], `${renderShell} custom script calls remain hidden`);
  custom.updateResult({ content: [], isError: true });
  assert.deepEqual(custom.render(100), [], `${renderShell} ordinary custom failures stay hidden`);
  assert.doesNotMatch(custom.render(100).join("\n"), /script source|script output/, `${renderShell} custom failures do not expose scripts`);
}

for (const [stopReason, errorMessage, visible] of [
  ["error", "You have hit your ChatGPT usage limit. Try again in 20 min.", true],
  ["error", "insufficient_quota", true],
  ["error", "Connection error: ECONNREFUSED", true],
  ["error", "503 Service unavailable", true],
  ["error", "fetch failed", true],
  ["error", "Invalid API key", false],
  ["error", "Invalid request: unsupported model", false],
  ["aborted", "Request was aborted", false],
  ["length", "", false],
]) {
  const message = { role: "assistant", content: [], stopReason, errorMessage };
  const failed = new pi.AssistantMessageComponent(message);
  assert.equal(failed.render(100).length > 0, visible, `${stopReason}: ${errorMessage} diagnostic visibility`);
  visibility.setHushStockExportRendering(true);
  failed.invalidate();
  assert.notDeepEqual(failed.render(100), [], "export restores suppressed diagnostics");
  visibility.setHushStockExportRendering(false);
}

for (const name of ["edit", "write"]) {
  const row = new pi.ToolExecutionComponent(name, name, {}, {}, undefined, { requestRender() {} }, process.cwd());
  row.updateResult({ content: [{ type: "text", text: "permission denied" }], isError: true });
  assert.deepEqual(row.render(100), [], `${name} failures remain hidden`);
}

const childId = "12345678-1234-1234-1234-123456789abc";
const childFailure = { id: childId, kind: "agent", status: "failed", error: "raw child error", logs: ["raw script output"] };
const outcome = (items) => ({ role: "custom", customType: "dev/work-result", display: true,
  content: "Work results: verify against files or test output. Keep user approval steps; report remaining checkouts.\n" + JSON.stringify(items.map(({ id, kind, status, error }) => ({ id, kind, status, error }))),
  details: { attempts: items.map((item) => item.id), children: items.map(({ id, kind }) => ({ id, kind, startedAt: 0 })), outcomes: items }, timestamp: Date.now() });
const childRow = new pi.CustomMessageComponent(outcome([childFailure]));
const childNoticeLines = childRow.render(100);
assert.strictEqual(childRow.render(100), childNoticeLines, "unchanged child failure notices preserve array identity");
assert.match(childNoticeLines.join("\n"), /\x1b\[31mChild failed:/, "failed children are red");
assert.equal(childNoticeLines[0], "", "child notices add a blank row before the error");
assert.match(childNoticeLines.join("\n"), /12345678/, "child failure identifies the attempt");
assert.match(childNoticeLines.join("\n"), /Use \/hush to show details/, "child failures point to the renamed command");
assert.doesNotMatch(childNoticeLines.join("\n"), /raw child error|raw script output/, "child notices do not expose logs");
const wrappedChildNotice = childRow.render(30);
assert.notStrictEqual(wrappedChildNotice, childNoticeLines, "child failure notices re-wrap when width changes");
assert.ok(wrappedChildNotice.length > childNoticeLines.length, "narrow width wraps child failure notices onto more lines");
assert.strictEqual(childRow.render(30), wrappedChildNotice, "re-wrapped child failure notices cache at the new width");
const childId2 = "abcdefab-1234-1234-1234-123456789abc";
const updatedOutcome = new pi.CustomMessageComponent(outcome([childFailure]));
const beforeOutcomeUpdate = updatedOutcome.render(100);
updatedOutcome.message = outcome([{ ...childFailure, id: childId2 }]);
const afterOutcomeUpdate = updatedOutcome.render(100);
assert.notStrictEqual(afterOutcomeUpdate, beforeOutcomeUpdate, "updating outcome details invalidates cached notice");
assert.match(afterOutcomeUpdate.join("\n"), /abcdefab/, "updated outcome notice reflects new details");
for (const item of [
  { ...childFailure, kind: "process" },
  { ...childFailure, status: "completed" },
  { ...childFailure, status: "cancelled" },
]) {
  const hiddenOutcome = new pi.CustomMessageComponent(outcome([item]));
  const hiddenLines = hiddenOutcome.render(100);
  assert.deepEqual(hiddenLines, [], "non-child-failure outcomes stay hidden");
  assert.strictEqual(hiddenOutcome.render(100), hiddenLines, "hidden outcome rows preserve array identity");
}
visibility.setHushPresentation(false);
assert.match(childRow.render(200).join("\n"), /12345678/, "disabling Hush restores the outcome message");
const contentOnly = { ...outcome([childFailure]), details: { attempts: [childId] } };
visibility.setHushPresentation(true);
assert.deepEqual(new pi.CustomMessageComponent(contentOnly).render(100), [], "failures come from details, not model-visible content");
visibility.setHushPresentation(false);
visibility.setHushPresentation(true);
assert.strictEqual(tool.render(80), tool.render(80), "hidden non-work tool rows preserve array identity");
const workRow = new pi.ToolExecutionComponent("work", "inspect-child", {}, {}, undefined, { requestRender() {} }, process.cwd());
workRow.updateResult({ content: [{ type: "text", text: JSON.stringify(childFailure) }], details: { kind: "run", run: childFailure }, isError: false });
const workNoticeLines = workRow.render(100);
assert.strictEqual(workRow.render(100), workNoticeLines, "unchanged work failure notices preserve array identity");
assert.match(workNoticeLines.join("\n"), /\x1b\[31mChild failed:/, "work results show failed children in red even when the tool succeeded");
assert.equal(workNoticeLines[0], "", "work failure notices add a blank row before the error");
assert.doesNotMatch(workNoticeLines.join("\n"), /raw child error|raw script output/, "work result notices do not expose logs");
const wrappedWorkNotice = workRow.render(30);
assert.notStrictEqual(wrappedWorkNotice, workNoticeLines, "work failure notices re-wrap when width changes");
assert.ok(wrappedWorkNotice.length > workNoticeLines.length, "narrow width wraps work failure notices onto more lines");
assert.strictEqual(workRow.render(30), wrappedWorkNotice, "re-wrapped work failure notices cache at the new width");
const beforeWorkDetailsUpdate = workRow.render(100);
workRow.updateResult({ content: [], details: { kind: "runs", runs: { records: [{ ...childFailure, id: childId2 }, { ...childFailure, kind: "process" }] } }, isError: false });
const workRunsLines = workRow.render(100);
assert.notStrictEqual(workRunsLines, beforeWorkDetailsUpdate, "updating work details at the same width invalidates cached notice");
assert.match(workRunsLines.join("\n"), /Child failed: abcdefab/, "work list summaries reflect updated failed children");
workRow.updateResult({ content: [], details: { kind: "inspection", inspection: { run: childFailure, logs: [], record: {} } }, isError: false });
assert.match(workRow.render(100).join("\n"), /Child failed:/, "an inspection of a failed child is flagged");
workRow.updateResult({ content: [{ type: "text", text: JSON.stringify(childFailure) }], details: { kind: "log", log: { stream: "result", available: true, text: "" } }, isError: false });
const hiddenWorkLines = workRow.render(100);
assert.deepEqual(hiddenWorkLines, [], "stream pages are not failures, whatever their text");
assert.strictEqual(workRow.render(100), hiddenWorkLines, "hidden work rows preserve array identity");
visibility.setHushStockExportRendering(true);
assert.match(childRow.render(200).join("\n"), /raw child error/, "export restores full child outcome details");
visibility.setHushStockExportRendering(false);
assert.match(intermediate.render(100).join("\n"), /working through it/, "earlier assistant replies stay visible");
tool.result = { isError: false };
visibility.setHushPresentation(false);
assert.notDeepEqual(tool.render(80), [], "disabling Hush restores successful tool output");

// Final-reply background: zone markers stay in front of a grey just off userMessageBg.
{
  const tui = await import(`${piRoot}/../pi-tui/dist/index.js`);
  const { getThemeByName } = await import(`${piRoot}/dist/modes/interactive/theme/theme.js`);
  const background = await jiti.import("./lib/final-reply-background.ts");
  let theme;
  background.installFinalReplyBackground(() => theme);
  background.installFinalReplyBackground(() => theme);
  const expectedBg = (t, lift) => {
    const { h, l } = tui.colorToOkhsl(t.colors.userMessageBg);
    return tui.backgroundAnsi(tui.okhslColor(h, 0.08, l + lift), t.getColorMode());
  };
  const reply = new pi.AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" });
  const withTools = new pi.AssistantMessageComponent({ role: "assistant", content: [
    { type: "text", text: "checking" }, { type: "toolCall", id: "t", name: "bash", arguments: { command: "ls" } },
  ], stopReason: "stop" });
  const streaming = new pi.AssistantMessageComponent();
  streaming.updateContent({ role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "stop" }, true);
  const stock = reply.render(60);
  const stockNonFinal = [withTools.render(60), streaming.render(60)];
  assert.ok(stock.every((line) => !line.includes("\x1b[49m")), "the stock reply closes no background");
  let previousThemeLines;
  for (const [name, lift] of [["dark", 0.03], ["light", -0.03]]) {
    theme = getThemeByName(name);
    const bg = expectedBg(theme, lift);
    const lines = reply.render(60);
    assert.strictEqual(reply.render(60), lines, `unchanged ${name} final reply preserves array identity`);
    if (previousThemeLines !== undefined) {
      assert.notStrictEqual(lines, previousThemeLines, "switching theme invalidates the cached final reply");
    }
    previousThemeLines = lines;
    assert.equal(lines.length, stock.length, "the background adds no lines");
    for (const line of lines) {
      const markers = /^(?:\x1b\]133;[ABC]\x07)*/.exec(line)[0];
      assert.ok(line.slice(markers.length).startsWith(bg), `a ${name} final reply line starts with its background after the zone markers`);
      assert.equal(line.indexOf("\x1b]133;", markers.length), -1, "no zone marker sits behind the background");
      assert.ok(line.endsWith("\x1b[49m"), "the background is closed at the end of the line");
      assert.equal(line.split("\x1b[49m").length, 2, "installing twice still wraps the render once");
      assert.equal(tui.visibleWidth(line), 60, "the background spans the full width");
    }
    assert.ok(lines.some((line) => /^\x1b\]133;A\x07/.test(line)), "the rendered reply carries zone markers");
  }
  const widerLines = reply.render(80);
  assert.notStrictEqual(widerLines, previousThemeLines, "changing width invalidates the cached final reply");
  assert.strictEqual(reply.render(80), widerLines, "repeated renders at the new width preserve array identity");
  assert.ok(widerLines.every((line) => tui.visibleWidth(line) === 80), "the resized background spans the new width");
  const editable = new pi.AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" });
  const beforeEdit = editable.render(60);
  assert.strictEqual(editable.render(60), beforeEdit, "unchanged editable final reply preserves array identity");
  editable.updateContent({ role: "assistant", content: [{ type: "text", text: "second" }], stopReason: "stop" }, false);
  const afterEdit = editable.render(60);
  assert.notStrictEqual(afterEdit, beforeEdit, "updating message content invalidates the cached final reply");
  assert.match(afterEdit.join("\n"), /second/, "updated final reply renders new content");
  assert.deepEqual([withTools.render(60), streaming.render(60)], stockNonFinal, "only final replies get the background");
  theme = undefined;
  assert.deepEqual(reply.render(60), stock, "without a TUI theme the reply renders stock");
}
// Working scene: the backdrop lines Pi places, the actors the terminal holds as frames,
// the loop, the terminal background, freeze/resume, and the widget. Cell size 9x18 renders
// at 2x, so 40 columns is a 720x144 backdrop.
const piTui = await import(`${piRoot}/../pi-tui/dist/index.js`);
const scene = await jiti.import("./lib/working-scene.ts");
const backlit = await jiti.import("./lib/scene/backlit.ts");
const { Canvas } = await jiti.import("./lib/scene/paint.ts");
piTui.setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
piTui.setCellDimensions({ widthPx: 9, heightPx: 18 });
assert.equal(scene.hushWorkingSceneSupported(), true, "Kitty terminals support the scene");
const BG = [35, 33, 54];
const pngOf = (line) => Buffer.from(line.split("\x1b_G").slice(1).map((chunk) => chunk.slice(chunk.indexOf(";") + 1, chunk.indexOf("\x1b\\"))).join(""), "base64");
/** The top-left pixel of an RGB PNG from lib/scene/paint.ts, whose first pixel of each row is stored raw. */
const cornerPixel = (png) => {
  const idat = png.indexOf("IDAT");
  return [...inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4))).subarray(1, 4)];
};
/** The control strings of the Kitty commands in `data`, without payloads and without continuation chunks. */
const commandsOf = (data) => [...data.matchAll(/\x1b_G([^;\x1b]*)/g)].map((match) => match[1]).filter((controls) => controls.includes("i="));
const key = (controls, name) => Number(new RegExp(`(?:^|,)${name}=(\\d+)`).exec(controls)?.[1]);
const kinds = (data) => commandsOf(data).map((controls) => controls.slice(0, 3));
const LOOP = scene.HUSH_WORKING_SCENE_LOOP_TICKS;

const band = scene.createHushWorkingSceneAnimation();
assert.deepEqual(band.render(40), ["", "", "", ""], "until the terminal reports its background the band holds four empty rows");
assert.equal(band.tick(), undefined, "nothing is shown before the band exists");
assert.equal(band.ticks(), 0, "time stands still while nothing is shown");
assert.equal(band.setBackground(BG), true, "a first background must be rendered");
assert.equal(band.setBackground([...BG]), false, "the same background changes nothing");
assert.equal(band.setBackground(undefined), false, "a later query without an answer keeps the known background");
const bandLines = band.render(40);
assert.equal(bandLines.length, scene.HUSH_WORKING_SCENE_ROWS, "the band is four rows");
assert.match(bandLines[0], /^\x1b_Ga=T,f=100,q=2,C=1,c=40,r=4,i=\d+/, "the backdrop fills the width over four rows without moving the cursor");
assert.deepEqual(bandLines.slice(1), ["", "", ""], "the rows under the image stay empty, as in Pi's own Image component");
assert.deepEqual(piTui.getPngDimensions(pngOf(bandLines[0]).toString("base64")), { widthPx: 720, heightPx: 144 }, "the backdrop is rendered at 2x for small cells");
assert.deepEqual(cornerPixel(pngOf(bandLines[0])), BG, "the scene is painted over the terminal background, so the band has no visible edge");
assert.strictEqual(band.render(40), bandLines, "an unchanged size returns the same lines, so Pi redraws nothing");
// Pi 1.6+ fullscreen skips CSI 2 J when Kitty images are uploaded, so registering the backdrop
// via renderImage() lets Pi reuse a=p placements and keep all uploaded images alive across redraws.
const { getKittyImagePlacement } = await import(`${piRoot}/../pi-tui/dist/terminal-image.js`);
const { VIEWPORT_TUI } = await import(`${piRoot}/../pi-tui/dist/tui.js`);
const backdropId = key(commandsOf(bandLines[0])[0], "i");
assert.equal(band.backdropId(), backdropId, "backdropId matches the transmitted image id");
const backdropPlacement = getKittyImagePlacement(bandLines[0]);
assert.ok(backdropPlacement && backdropPlacement.imageId === backdropId, "Pi registers the backdrop so fullscreen redraws reuse placements");

const firstTick = band.tick();
const syncSplit = (data) => {
  const start = data.indexOf("\x1b[?2026h");
  assert.ok(start !== -1 && data.endsWith("\x1b[?2026l"), "visible updates are wrapped in synchronized output");
  return { preSync: data.slice(0, start), inSync: data.slice(start + 8, -8) };
};
const firstSplit = syncSplit(firstTick);
assert.ok(!/a=[ap],/.test(firstSplit.preSync), "only offscreen uploads precede synchronized output");
assert.ok(!/a=[tTf],/.test(firstSplit.inSync), "synchronized output holds no pixel uploads");
const transmitted = commandsOf(firstSplit.preSync).filter((controls) => controls.startsWith("a=t,"));
assert.equal(transmitted.length, backlit.BACKLIT_ACTORS.length, "the first tick sends each actor as an image of its own");
assert.ok(transmitted.every((controls) => /^a=t,i=\d+,s=\d+,v=144,f=32,o=z,q=2,m=[01]$/.test(controls)), "an actor is as high as the band, compressed RGBA, and transmitted without a placement");
const actorIds = transmitted.map((controls) => key(controls, "i"));
const spriteWidths = transmitted.map((controls) => key(controls, "s"));
assert.equal(new Set([backdropId, ...actorIds]).size, 3, "the backdrop and the actors are three images");
const placed = commandsOf(firstSplit.inSync).filter((controls) => controls.startsWith("a=p,"));
assert.deepEqual(placed.map((controls) => key(controls, "i")), actorIds, "each actor is placed in the tick that sends it");
assert.ok(placed.every((controls, layer) => new RegExp(`^a=p,i=\\d+,p=1,P=${backdropId},H=\\d+,X=\\d+,r=4,z=${layer + 1},C=1,q=2$`).test(controls)), "an actor stands relative to the backdrop, over four rows, EVE in front, and no cursor moves");
assert.ok(!kinds(firstTick).includes("a=a"), "a new image shows its first frame unasked");
const heldPose = band.tick();
assert.ok(heldPose === undefined || kinds(heldPose).every((k) => k === "a=p"), "while a pose lasts a tick only moves actors whose coordinates changed");
if (heldPose) assert.ok(heldPose.length < 220, "moving the actors takes a few bytes");
// Poses are staggered across ticks: EVE changes on tick 3, WALL-E on tick 5, never both at once.
const evePose = band.tick();
const eveSplit = syncSplit(evePose);
assert.deepEqual(kinds(eveSplit.preSync), ["a=f"], "EVE uploads its new pose before synchronized output");
assert.deepEqual(commandsOf(eveSplit.inSync).filter((controls) => controls.startsWith("a=a,")), [`a=a,i=${actorIds[1]},c=2,q=2`], "EVE selects its second frame inside synchronized output");
const tick4 = band.tick();
assert.ok(tick4 === undefined || kinds(tick4).every((k) => k === "a=p"), "tick 4 only moves actors that shifted");
const wallEPose = band.tick();
const wallESplit = syncSplit(wallEPose);
assert.deepEqual(kinds(wallESplit.preSync), ["a=f"], "WALL-E uploads its new pose on a separate tick before synchronized output");
for (const poseTick of [evePose, wallEPose]) {
  assert.ok(poseTick.split("\x1b_G").slice(1).every((chunk) => /^a=[fap],/.test(chunk)), "every continuation chunk of frame data repeats a=f, as the Kitty protocol requires");
}
const wallEFrame = commandsOf(wallESplit.preSync).find((controls) => controls.startsWith("a=f,"));
assert.match(wallEFrame, /^a=f,i=\d+,x=\d+,y=\d+,s=\d+,v=\d+,f=32,o=z,q=2,m=[01]$/, "a frame is a rectangle laid on a transparent frame");
assert.ok(key(wallEFrame, "s") < spriteWidths[0], "a frame carries only the pixels the actor covers");
assert.deepEqual(commandsOf(wallESplit.inSync).filter((controls) => controls.startsWith("a=a,")), [`a=a,i=${actorIds[0]},c=2,q=2`], "WALL-E selects its second frame inside synchronized output");

// One loop sends every pose once. From then on the terminal holds the scene and a tick only names and places.
while (band.ticks() < LOOP) band.tick();
const heldLoop = [];
for (let tick = 0; tick < LOOP; tick += 1) heldLoop.push(band.tick());
const heldNonEmpty = heldLoop.filter((commands) => commands !== undefined);
assert.ok(heldNonEmpty.every((commands) => !/a=[tTf],/.test(commands)), "a held loop sends no pixels");
assert.ok(heldNonEmpty.join("").length < LOOP * 220, "a held loop costs a few bytes per tick");
const heldPlacements = heldNonEmpty.flatMap((commands) => commandsOf(commands).filter((controls) => controls.startsWith("a=p,")));
assert.ok(heldPlacements.length < LOOP * 2, "redundant placements are skipped when an actor stays at the same coordinates");
assert.equal(Math.max(...heldNonEmpty.flatMap((commands) => commandsOf(commands).filter((controls) => controls.startsWith("a=a,")).map((controls) => key(controls, "c")))), 240, "an actor holds twelve poses per second of the loop");
assert.deepEqual(commandsOf(heldLoop[2]).filter((controls) => controls.startsWith("a=a,")), [`a=a,i=${actorIds[1]},c=2,q=2`], "the loop names EVE's cached frame on its staggered tick");
assert.deepEqual(commandsOf(heldLoop[4]).filter((controls) => controls.startsWith("a=a,")), [`a=a,i=${actorIds[0]},c=2,q=2`], "the loop names WALL-E's cached frame on its staggered tick");
for (const commands of heldNonEmpty) {
  for (const controls of commandsOf(commands).filter((c) => c.startsWith("a=p,"))) {
    const actor = actorIds.indexOf(key(controls, "i"));
    // Canvas pixels: a column is 18 wide, and X counts the 9 points of a cell.
    const left = key(controls, "H") * 18 + key(controls, "X") * 2;
    assert.ok(key(controls, "X") < 9 && left + spriteWidths[actor] <= 720, "an actor never leaves the backdrop, and its offset stays inside a cell");
  }
}
const secondHeldLoop = [];
for (let tick = 0; tick < 12; tick += 1) secondHeldLoop.push(band.tick());
assert.deepEqual(secondHeldLoop, heldLoop.slice(0, 12), "the scene repeats exactly after one loop");

// Multi-tick catch-up skips intermediate poses without rasterizing them.
const catchup = scene.createHushWorkingSceneAnimation();
catchup.setBackground(BG);
catchup.render(40);
catchup.tick();
const jumped = catchup.tick(20);
assert.equal(catchup.ticks(), 21, "catch-up advances by the requested number of ticks");
assert.equal(commandsOf(jumped).filter((controls) => controls.startsWith("a=f,")).length, 2, "catch-up uploads only the landed pose per actor, not skipped intermediate poses");

// Hiding between turns deletes only placements (d=i) and resumes without re-uploading any pixels.
const hiddenAt = band.ticks();
assert.deepEqual(commandsOf(band.hide()), [backdropId, ...actorIds].map((id) => `a=d,d=i,i=${id},q=2`), "hide deletes only placements so images stay hot in Rex");
assert.equal(band.tick(), undefined, "a hidden scene shows nothing");
assert.equal(band.ticks(), hiddenAt, "and keeps its time");
assert.strictEqual(band.render(40), bandLines, "resuming at the same size reuses the registered backdrop line");
const resumedHot = band.tick();
assert.ok(!/a=[tTf],/.test(resumedHot), "resuming after hide uploads zero pixels");
assert.equal(commandsOf(resumedHot).filter((controls) => controls.startsWith("a=p,")).length, 2, "resuming after hide re-places both actors");
assert.equal(band.ticks(), hiddenAt + 1, "resuming from the tick it froze at");

band.forgetActors();
assert.deepEqual(kinds(band.tick()), ["a=t", "a=t", "a=p", "a=p"], "actors the terminal freed are sent again on the next tick");
const frozenAt = band.ticks();
assert.deepEqual(commandsOf(band.release()), [backdropId, ...actorIds].map((id) => `a=d,d=I,i=${id},q=2`), "release deletes every image and frees its data");
assert.equal(band.tick(), undefined, "a released scene shows nothing");
assert.equal(band.ticks(), frozenAt, "and keeps its time");
const resumedLines = band.render(40);
assert.notStrictEqual(resumedLines, bandLines, "after release the next working period builds a fresh backdrop line");
assert.deepEqual(resumedLines, bandLines, "with the same backdrop bytes");
assert.deepEqual(kinds(band.tick()), ["a=t", "a=t", "a=p", "a=p"], "and re-sends the actors from cache");
assert.equal(band.ticks(), frozenAt + 1, "resuming from the tick it froze at");
assert.notStrictEqual(band.render(60), resumedLines, "a resize transmits a new backdrop");
assert.deepEqual(kinds(band.tick()), ["a=t", "a=t", "a=p", "a=p"], "and new actors, since the poses belong to the old size");
band.render(40);
const twin = scene.createHushWorkingSceneAnimation();
twin.setBackground(BG);
twin.render(40);
while (twin.ticks() < band.ticks()) twin.tick();
const anonymous = (commands) => commands.replace(/([iP])=\d+/g, "$1=ID");
assert.deepEqual(anonymous(twin.render(40)[0]), anonymous(band.render(40)[0]), "equal sizes render identical backdrops");
twin.forgetActors();
assert.equal(anonymous(twin.tick()), anonymous(band.tick()), "equal ticks show identical actors");
assert.equal(band.setBackground([250, 244, 237]), true, "a new terminal background must be rendered");
assert.deepEqual(cornerPixel(pngOf(band.render(40)[0])), [250, 244, 237], "a new background repaints the backdrop over it");
band.reset();
assert.equal(band.ticks(), 0, "reset restarts the scene");

// Rex enforces a 128 MiB per-terminal limit across all images, so tall cells budget backdrop + both actors together.
piTui.setCellDimensions({ widthPx: 40, heightPx: 120 });
const tall = scene.createHushWorkingSceneAnimation();
tall.setBackground(BG);
tall.render(40);
let tallFrames = "";
for (let tick = 0; tick < 40; tick += 1) tallFrames += tall.tick();
// At 40x120 cells, 6 poses/s would exceed 128 MiB combined; shared 96 MiB budget holds each pose for 20 ticks (3 poses/s).
assert.equal(commandsOf(tallFrames).filter((controls) => controls.startsWith("a=f,")).length, 2 * backlit.BACKLIT_ACTORS.length, "combined storage stays within the shared terminal budget");
piTui.setCellDimensions({ widthPx: 9, heightPx: 18 });

// The scene itself: layers compose to the picture, nothing leaves a sprite, and every motion closes the loop.
for (const actor of backlit.BACKLIT_ACTORS) {
  const width = backlit.backlitSpriteWidth(actor, 144);
  const sprite = new Canvas(width, 144, true);
  const other = new Canvas(width, 144, true);
  for (let pose = 0; pose < 240; pose += 1) {
    sprite.clear();
    backlit.paintBacklitActor(sprite, actor, pose / 12, 720, 144);
    const covered = sprite.coveredRect();
    assert.ok(covered && covered.x > 0 && covered.x + covered.width < width, `${actor} stays inside its sprite at every pose`);
  }
  for (const t of [0, 0.05, 7.3]) {
    sprite.clear();
    other.clear();
    backlit.paintBacklitActor(sprite, actor, t, 720, 144);
    backlit.paintBacklitActor(other, actor, t + backlit.BACKLIT_PERIOD_S, 720, 144);
    assert.ok(Buffer.from(sprite.data).equals(Buffer.from(other.data)), `${actor}'s pose repeats exactly one loop later`);
    assert.ok(Math.abs(backlit.backlitActorX(actor, t, 720, 144) - backlit.backlitActorX(actor, t + backlit.BACKLIT_PERIOD_S, 720, 144)) < 1e-6, `${actor} stands where it stood one loop earlier`);
    assert.equal(backlit.backlitActorPositions(t, 720, 144)[actor], backlit.backlitActorX(actor, t, 720, 144), `${actor} batch position matches single-actor x`);
  }
  // Painting on the terminal background directly, against the sprite laid over it as the terminal does.
  const direct = new Canvas(width, 144);
  direct.vgrad(0, 144, [[0, BG], [1, BG]]);
  backlit.paintBacklitActor(direct, actor, 8.6, 720, 144);
  sprite.clear();
  backlit.paintBacklitActor(sprite, actor, 8.6, 720, 144);
  const rgba = sprite.toRGBA({ x: 0, y: 0, width, height: 144 });
  let worst = 0;
  for (let pixel = 0; pixel < width * 144; pixel += 1) {
    const alpha = rgba[pixel * 4 + 3] / 255;
    for (let channel = 0; channel < 3; channel += 1) {
      worst = Math.max(worst, Math.abs(rgba[pixel * 4 + channel] * alpha + BG[channel] * (1 - alpha) - direct.data[pixel * 3 + channel]));
    }
  }
  assert.ok(worst <= 2, `${actor}'s sprite over the backdrop is the actor painted on the backdrop (off by ${worst})`);
}

piTui.setCapabilities({ images: null, trueColor: true, hyperlinks: true });
assert.equal(scene.hushWorkingSceneSupported(), false, "without Kitty graphics the scene is not offered");
const textOnly = scene.createHushWorkingSceneAnimation();
textOnly.setBackground(BG);
assert.deepEqual(textOnly.render(40), [], "without Kitty graphics nothing is drawn");
piTui.setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
const terminalWrites = [];
let renderRequests = 0;
let colorQueries = 0;
const fakeMainTui = (reply) => ({
  fullRedraws: 0,
  requestRender() { renderRequests += 1; },
  queryTerminalColors: async () => { colorQueries += 1; return reply; },
  onTerminalColorSchemeChange: () => () => {},
  terminal: { write(data) { terminalWrites.push(data); } },
});
const fakeFullscreenTui = (reply, schemeListeners = new Set()) => ({
  [VIEWPORT_TUI]: true,
  fullRedraws: 0,
  uploadedKittyImages: new Map(),
  requestRender() { renderRequests += 1; },
  queryTerminalColors: async () => { colorQueries += 1; return reply; },
  onTerminalColorSchemeChange(listener) {
    schemeListeners.add(listener);
    return () => { schemeListeners.delete(listener); };
  },
  terminal: { write(data) { terminalWrites.push(data); } },
});
const ticksElapsed = (count) => new Promise((resolve) => setTimeout(resolve, scene.HUSH_WORKING_SCENE_TICK_MS * count));

// Main-screen TUI: full redraws erase images so actors re-upload, and dispose frees data (d=I).
const widgetAnimation = scene.createHushWorkingSceneAnimation();
const widgetTui = fakeMainTui({ background: { r: 35, g: 33, b: 54 } });
const widget = scene.createHushWorkingSceneWidget(widgetTui, widgetAnimation);
assert.deepEqual(widget.render(40), ["", "", "", ""], "a first widget waits for the terminal background");
await new Promise((resolve) => setImmediate(resolve));
assert.equal(renderRequests, 1, "the reported background requests one Pi render");
assert.equal(colorQueries, 1, "the first widget queries terminal colors once");
assert.deepEqual(cornerPixel(pngOf(widget.render(40)[0])), BG, "the widget paints over the reported background");
await ticksElapsed(6);
assert.deepEqual(kinds(terminalWrites[0]), ["a=t", "a=t", "a=p", "a=p"], "the first tick writes the actors straight to the terminal");
assert.ok(terminalWrites.length >= 2 && terminalWrites.every((data) => data.includes("\x1b[?2026h\x1b_Ga=") && data.endsWith("\x1b[?2026l")), "ticks write synchronized Kitty commands");
assert.equal(renderRequests, 1, "ticks never request a Pi render");
terminalWrites.length = 0;
widgetTui.fullRedraws += 1;
await ticksElapsed(6);
assert.deepEqual(kinds(terminalWrites[0]), ["a=t", "a=t", "a=p", "a=p"], "after a main-screen full redraw the next tick re-sends the actors");
assert.ok(terminalWrites.slice(1).every((data) => !data.includes("a=t,")), "once");
assert.equal(renderRequests, 1, "the backdrop needs no render of its own: Pi's redraw carried its line");
terminalWrites.length = 0;
widget.dispose();
const shownTicks = widgetAnimation.ticks();
assert.deepEqual(commandsOf(terminalWrites.join("")).map((c) => c.slice(0, 7)), ["a=d,d=I", "a=d,d=I", "a=d,d=I"], "main-screen dispose frees image data");
await ticksElapsed(4);
assert.equal(widgetAnimation.ticks(), shownTicks, "dispose stops the clock");
assert.equal(terminalWrites.length, 1, "and the writes");
assert.deepEqual(widget.render(40), [], "a disposed widget renders nothing");
const again = scene.createHushWorkingSceneWidget(fakeMainTui({ background: { r: 35, g: 33, b: 54 } }), widgetAnimation);
assert.match(again.render(40)[0], /^\x1b_Ga=T,/, "the next working period draws at once with the known background");
assert.equal(colorQueries, 1, "subsequent widgets reuse the known background without re-querying");
await new Promise((resolve) => setImmediate(resolve));
assert.equal(renderRequests, 1, "an unchanged background requests no render");
again.dispose();

// Fullscreen TUI (Pi 1.7.0 default): fullRedraw keeps uploaded images alive, hide uses d=i,
// resume sends zero pixels while backdrop remains uploaded, and clear/eviction triggers cache re-upload.
terminalWrites.length = 0;
renderRequests = 0;
colorQueries = 0;
const schemeListeners = new Set();
const fsAnim = scene.createHushWorkingSceneAnimation();
let fsReply = { background: { r: 35, g: 33, b: 54 } };
const fsTui = fakeFullscreenTui(fsReply, schemeListeners);
fsTui.queryTerminalColors = async () => { colorQueries += 1; return fsReply; };
const origFsWrite = fsTui.terminal.write;
const fsWidget = scene.createHushWorkingSceneWidget(fsTui, fsAnim);
await new Promise((resolve) => setImmediate(resolve));
fsWidget.render(40);
fsTui.uploadedKittyImages.set(fsAnim.backdropId(), { transmissionGeneration: 1 });
await ticksElapsed(5);
assert.deepEqual(kinds(terminalWrites[0]), ["a=t", "a=t", "a=p", "a=p"], "fullscreen first tick uploads actors");
terminalWrites.length = 0;
// When TuiAltScreen clears all placements (a=d,d=a) and re-places the backdrop, actors are spliced atomically.
const piRedrawFrame = `\x1b[?2026h\x1b_Ga=d,d=a,q=2\x1b\\\x1b[20;1H\x1b_Ga=p,q=2,C=1,c=40,r=4,i=${fsAnim.backdropId()}\x1b\\\x1b[?2026l`;
fsTui.terminal.write(piRedrawFrame);
assert.equal(terminalWrites.length, 1, "atomic splice emits a single write");
assert.ok(terminalWrites[0].endsWith("\x1b[?2026l"), "atomic splice preserves synchronized output end");
assert.equal(
  commandsOf(terminalWrites[0]).filter((c) => c.startsWith("a=p,") && c.includes(`P=${fsAnim.backdropId()}`)).length,
  2,
  "atomic splice restores both actors in the same frame as the backdrop",
);
terminalWrites.length = 0;
fsTui.fullRedraws += 1;
await ticksElapsed(5);
assert.ok(terminalWrites.length >= 2 && terminalWrites.every((data) => !data.includes("a=t,")), "fullscreen fullRedraw keeps actors alive without re-uploading");
terminalWrites.length = 0;
fsWidget.dispose();
assert.strictEqual(fsTui.terminal.write, origFsWrite, "dispose restores the original terminal.write function");
assert.deepEqual(commandsOf(terminalWrites.join("")).map((c) => c.slice(0, 7)), ["a=d,d=i", "a=d,d=i", "a=d,d=i"], "fullscreen dispose deletes placements only (d=i)");
assert.equal(schemeListeners.size, 0, "dispose unsubscribes from color scheme notifications");
terminalWrites.length = 0;
const fsResume = scene.createHushWorkingSceneWidget(fsTui, fsAnim);
fsResume.render(40);
assert.equal(colorQueries, 1, "fullscreen resume does not re-query terminal colors");
await ticksElapsed(4);
assert.ok(terminalWrites.length >= 1 && terminalWrites.every((data) => !data.includes("a=t,")), "fullscreen resume reuses hot images in Rex");
// Theme change notification re-queries and repaints.
fsReply = { background: { r: 250, g: 244, b: 237 } };
for (const listener of schemeListeners) listener("light");
await new Promise((resolve) => setImmediate(resolve));
assert.equal(colorQueries, 2, "a terminal color scheme notification re-queries colors");
assert.deepEqual(cornerPixel(pngOf(fsResume.render(40)[0])), [250, 244, 237], "the theme switch repaints the backdrop");
fsResume.dispose();
// Suspend / external editor clears uploadedKittyImages while hidden -> next widget re-uploads from cache.
fsTui.uploadedKittyImages.clear();
terminalWrites.length = 0;
const fsAfterSuspend = scene.createHushWorkingSceneWidget(fsTui, fsAnim);
fsAfterSuspend.render(40);
await ticksElapsed(4);
assert.deepEqual(kinds(terminalWrites[0]), ["a=t", "a=t", "a=p", "a=p"], "cleared fullscreen uploads trigger actor re-upload on resume");
fsAfterSuspend.dispose();

const silent = scene.createHushWorkingSceneAnimation();
const silentWidget = scene.createHushWorkingSceneWidget(fakeMainTui({}), silent);
await new Promise((resolve) => setImmediate(resolve));
assert.deepEqual(cornerPixel(pngOf(silentWidget.render(40)[0])), [0, 0, 0], "a terminal that never reports its background gets black");
silentWidget.dispose();
// Queries whose answers the test releases by hand, including Pi's late replies after the timeout.
const deferredTui = () => {
  const query = {};
  const tui = {
    fullRedraws: 0,
    requestRender() { renderRequests += 1; },
    queryTerminalColors({ onLateReply }) {
      query.late = onLateReply;
      return new Promise((resolve) => { query.answer = resolve; });
    },
    onTerminalColorSchemeChange: () => () => {},
    terminal: { write() {} },
  };
  return { tui, query };
};
const slow = deferredTui();
const slowWidget = scene.createHushWorkingSceneWidget(slow.tui, scene.createHushWorkingSceneAnimation());
renderRequests = 0;
slow.query.answer({});
await new Promise((resolve) => setImmediate(resolve));
assert.deepEqual(cornerPixel(pngOf(slowWidget.render(40)[0])), [0, 0, 0], "a query that times out paints over black for now");
slow.query.late({ background: { r: 35, g: 33, b: 54 } });
assert.equal(renderRequests, 2, "a late reply after the timeout still requests a render");
assert.deepEqual(cornerPixel(pngOf(slowWidget.render(40)[0])), BG, "a late reply replaces the fallback background");
slow.query.late({ background: { r: 35, g: 33, b: 54 } });
assert.equal(renderRequests, 2, "a repeated late reply requests nothing");
slowWidget.dispose();
for (const resetBetween of [false, true]) {
  const shared = scene.createHushWorkingSceneAnimation();
  const retired = deferredTui();
  scene.createHushWorkingSceneWidget(retired.tui, shared).dispose();
  if (resetBetween) shared.reset();
  const active = deferredTui();
  const activeWidget = scene.createHushWorkingSceneWidget(active.tui, shared);
  renderRequests = 0;
  retired.query.answer({ background: { r: 0, g: 0, b: 0 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(activeWidget.render(40), ["", "", "", ""], "a retired widget's answer leaves the active widget waiting for its own reply");
  active.query.answer({ background: { r: 35, g: 33, b: 54 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(renderRequests, 1, "the active widget's own answer requests the render for the reported background");
  assert.deepEqual(cornerPixel(pngOf(activeWidget.render(40)[0])), BG, "the active widget paints over its reported background");
  assert.match(shared.tick(), /^\x1b_Ga=t,.*\x1b\[\?2026h\x1b_Ga=p,.*\x1b\[\?2026l$/, "the active widget animates after its own reply");
  activeWidget.dispose();
}

// Exercise the installed Pi loader and renamed command against disposable state.
const scratch = mkdtempSync(join(tmpdir(), "dev-hush-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
try {
  process.env.PI_CODING_AGENT_DIR = scratch;
  const { loadExtensions } = await import(`${piRoot}/dist/core/extensions/loader.js`);
  const loaded = await loadExtensions([fileURLToPath(new URL("./index.ts", import.meta.url))], scratch);
  assert.deepEqual(loaded.errors, [], "the renamed entry point loads through Pi");
  assert.deepEqual(loaded.warnings ?? [], [], "the renamed entry point has no loader warnings");
  assert.equal(loaded.extensions.length, 1);
  const extension = loaded.extensions[0];
  assert.deepEqual([...extension.commands.keys()], ["hush"], "only /hush is registered");
  assert.ok(extension.shortcuts.has("ctrl+alt+c"), "the existing shortcut is retained");
  let hiddenThinkingLabel;
  let nonTuiUiCalls = 0;
  const ctx = { mode: "tui", ui: {
    setWidget() {}, setWorkingVisible() {},
    setHiddenThinkingLabel(value) { hiddenThinkingLabel = value; },
    onTerminalInput() { return () => {}; },
    getToolsExpanded() { return false; }, setToolsExpanded() {},
  } };
  const nonTuiCtx = { mode: "print", ui: {
    setWidget() { nonTuiUiCalls += 1; },
    setWorkingVisible() { nonTuiUiCalls += 1; },
    setHiddenThinkingLabel() { nonTuiUiCalls += 1; },
    onTerminalInput() { nonTuiUiCalls += 1; return () => {}; },
  } };
  for (const handler of extension.handlers.get("session_start")) await handler({}, ctx);
  assert.equal(hiddenThinkingLabel, undefined, "a missing preference defaults to off");
  await extension.commands.get("hush").handler("", ctx);
  assert.equal(readFileSync(join(scratch, "dev-hush"), "utf8"), "on\n", "the new command persists the namespaced preference");
  assert.equal(hiddenThinkingLabel, "", "the new command enables the presentation filter");
  for (const handler of extension.handlers.get("session_start")) await handler({}, nonTuiCtx);
  for (const handler of extension.handlers.get("agent_start")) await handler({}, nonTuiCtx);
  for (const handler of extension.handlers.get("agent_settled")) await handler({}, nonTuiCtx);
  assert.equal(nonTuiUiCalls, 0, "non-TUI sessions skip Hush setup and working-scene updates");
  for (const handler of extension.handlers.get("session_start")) await handler({}, ctx);
  assert.equal(hiddenThinkingLabel, "", "a fresh session restores the persisted on state");
  await extension.commands.get("hush").handler("", ctx);
  assert.equal(readFileSync(join(scratch, "dev-hush"), "utf8"), "off\n", "the new command can disable the filter");
  for (const handler of extension.handlers.get("session_shutdown")) await handler({}, ctx);
} finally {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(scratch, { recursive: true, force: true });
}
console.log("dev-hush installed-Pi renderer, loader and preference checks passed");
