import assert from "node:assert/strict";
import { test } from "node:test";
import { matchSlashCommand, slashHints } from "./slash.ts";

test("/new and /clear run the new-conversation command", () => {
	assert.equal(matchSlashCommand("/new")?.id, "new");
	assert.equal(matchSlashCommand("  /CLEAR \n")?.id, "new");
});

test("other text starting with / goes to the model", () => {
	assert.equal(matchSlashCommand("/new please"), undefined);
	assert.equal(matchSlashCommand("/newer"), undefined);
	assert.equal(matchSlashCommand("/tmp/notes is a path"), undefined);
	assert.equal(matchSlashCommand("new"), undefined);
});

test("hints show while typing a command name", () => {
	assert.equal(slashHints("/").length, 1);
	assert.equal(slashHints("/cl").length, 1);
	assert.equal(slashHints("/x").length, 0);
	assert.equal(slashHints("/new now").length, 0);
	assert.equal(slashHints("hello").length, 0);
});
