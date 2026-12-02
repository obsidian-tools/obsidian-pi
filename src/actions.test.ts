import assert from "node:assert/strict";
import { test } from "node:test";
import { actionSlug, buildActionRequest, DEFAULT_ACTIONS_TEXT, describeApply, parseActionResults, parseActions, serializeActions, type SelectionAction } from "./actions.ts";

test("parses the seeded defaults", () => {
	const r = parseActions(DEFAULT_ACTIONS_TEXT);
	assert.ok(r.ok);
	assert.deepEqual(
		r.file.actions.map((a) => [a.name, a.output]),
		[
			["Alternatives", { kind: "alternatives", count: 3 }],
			["Shorten", { kind: "replace" }],
			["Tighten", { kind: "replace" }],
		],
	);
	assert.equal(r.file.actions[1].prompt, "Cut this to about half its length without losing anything important.");
	assert.match(r.file.preamble, /^# Selection actions/);
});

test("serialize round-trips", () => {
	const r = parseActions(DEFAULT_ACTIONS_TEXT);
	assert.ok(r.ok);
	const again = parseActions(serializeActions(r.file));
	assert.ok(again.ok);
	assert.deepEqual(again.file, r.file);
	assert.equal(serializeActions(r.file), DEFAULT_ACTIONS_TEXT);
});

test("prompts keep ### headings and ignore ## inside code fences", () => {
	const r = parseActions("## Bullets\nTurn it into bullets like:\n\n```\n## not an action\n```\n### Sub\nmore");
	assert.ok(r.ok);
	assert.equal(r.file.actions.length, 1);
	assert.match(r.file.actions[0].prompt, /## not an action/);
	assert.match(r.file.actions[0].prompt, /### Sub\nmore$/);
});

test("output line: case, default count, errors with line numbers", () => {
	const ok = parseActions("## A\n\nOutput: Alternatives\nDo it");
	assert.ok(ok.ok);
	assert.deepEqual(ok.file.actions[0].output, { kind: "alternatives", count: 3 });

	const bad = parseActions("intro\n## A\noutput: sideways\nDo it\n## B\n\n## a\nx");
	assert.equal(bad.ok, false);
	if (bad.ok) return;
	assert.deepEqual(
		bad.errors.map((e) => e.line),
		[3, 5, 7],
	);
	assert.match(bad.errors[0].message, /Unknown output/);
	assert.match(bad.errors[1].message, /no prompt/);
	assert.match(bad.errors[2].message, /same name/);

	const tooMany = parseActions("## A\noutput: alternatives 50\nx");
	assert.equal(tooMany.ok, false);
});

test("slugs", () => {
	assert.equal(actionSlug("Make it formal!"), "make-it-formal");
	assert.equal(actionSlug("Café"), "cafe");
	assert.equal(actionSlug("!!!"), "action");
});

const alt: SelectionAction = { name: "Alt", output: { kind: "alternatives", count: 2 }, prompt: "Reword" };
const rep: SelectionAction = { name: "Rep", output: { kind: "replace" }, prompt: "Shorten" };

test("request includes the note, passage and instruction", () => {
	const req = buildActionRequest(alt, { selection: "hello", before: "A ", after: " B", notePath: "x.md" });
	assert.match(req.prompt, /<note path="x.md">\nA <selection>hello<\/selection> B\n<\/note>/);
	assert.match(req.prompt, /Instruction: Reword/);
	assert.match(req.prompt, /exactly 2 different versions/);
	const long = buildActionRequest(rep, { selection: "s", before: "x".repeat(10000), after: "", notePath: "x.md" });
	assert.ok(long.prompt.length < 7000);
});

test("parses options and keeps the selection's surrounding whitespace", () => {
	assert.deepEqual(parseActionResults("<option>one</option>\n<option> two </option><option>one</option>", alt, "orig\n"), ["one\n", "two\n"]);
	assert.deepEqual(parseActionResults("just text", alt, "x"), ["just text"]);
	assert.deepEqual(parseActionResults("```\nshort\n```", rep, "  long  "), ["  short  "]);
	assert.deepEqual(parseActionResults("<passage>short</passage>", rep, "long"), ["short"]);
	assert.deepEqual(parseActionResults("   ", rep, "long"), []);
});

test("describes an applied action for history: before → after, one line each, clipped", () => {
	assert.equal(describeApply("a  long\npassage", "short"), "“a long passage” → “short”");
	assert.equal(describeApply("x".repeat(100), "y", 10), `“${"x".repeat(9)}…” → “y”`);
});
