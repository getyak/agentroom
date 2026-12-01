import assert from "node:assert/strict";
import { test } from "node:test";
import { insertComposerEmoji, isComposerSendKey } from "../apps/personal/src/composer-emoji.ts";

test("inserts complete emoji at the caret and returns its new position", () => {
  assert.deepEqual(insertComposerEmoji("中文继续", 2, 2, "👨‍👩‍👧‍👦"), {
    value: "中文👨‍👩‍👧‍👦继续",
    caret: 2 + "👨‍👩‍👧‍👦".length,
  });
});

test("replaces a selection and preserves surrounding emoji", () => {
  const text = "🇨🇳保留👍🏽";
  assert.deepEqual(insertComposerEmoji(text, 4, 6, "❤️"), {
    value: "🇨🇳❤️👍🏽",
    caret: 6,
  });
});

test("preserves existing clusters at a caret or range inside a grapheme", () => {
  assert.deepEqual(insertComposerEmoji("🇨🇳好", 2, 2, "✨"), { value: "🇨🇳✨好", caret: 5 });
  assert.deepEqual(insertComposerEmoji("🇨🇳好", 1, 2, "✨"), { value: "✨好", caret: 1 });
});

test("honors the pane's character limit without truncating the draft", () => {
  assert.equal(insertComposerEmoji("甲乙", 2, 2, "👍🏽", 5), undefined);
  assert.deepEqual(insertComposerEmoji("甲乙", 1, 2, "👍🏽", 5), { value: "甲👍🏽", caret: 5 });
});

test("reserves Enter in input composition or with a modifier", () => {
  const enter = { key: "Enter", keyCode: 13, isComposing: false, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false };
  assert.equal(isComposerSendKey(enter), true);
  assert.equal(isComposerSendKey({ ...enter, key: "Escape" }), false);
  assert.equal(isComposerSendKey({ ...enter, keyCode: 229 }), false);
  assert.equal(isComposerSendKey({ ...enter, isComposing: true }), false);
  for (const key of ["shiftKey", "metaKey", "ctrlKey", "altKey"]) assert.equal(isComposerSendKey({ ...enter, [key]: true }), false);
});
