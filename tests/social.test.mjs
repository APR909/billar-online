import test from "node:test";
import assert from "node:assert/strict";
import { parseInvite, inviteLink, sanitizeName, filterName } from "../js/social.js";

test("?sala= is parsed, normalized and validated", () => {
  assert.equal(parseInvite(""), null);
  assert.equal(parseInvite("?otra=ABCDE"), null);
  assert.deepEqual(parseInvite("?sala=ABCDE"), { code: "ABCDE", valid: true });
  assert.deepEqual(parseInvite("?x=1&sala=abc23"), { code: "ABC23", valid: true });
  for (const bad of ["", "ABCD", "ABCDEF", "ABC01", "../xx", "<img>", "ABCDE/x"]) {
    assert.equal(parseInvite("?sala=" + encodeURIComponent(bad)).valid, false);
  }
  assert.equal(parseInvite("?sala").valid, false);
  const url = new URL(inviteLink("HJKL2"));
  assert.equal(url.href, "https://apr909.github.io/billar-online/?sala=HJKL2");
  assert.deepEqual(parseInvite(url.search), { code: "HJKL2", valid: true });
});

test("player names are sanitized and limited to 16 characters", () => {
  assert.equal(sanitizeName("  Ana   María  "), "Ana María");
  assert.equal(sanitizeName("<b>Ana</b>"), "bAna/b");
  assert.equal(sanitizeName("A\u0000\u202eB\nC"), "AB C");
  assert.equal(sanitizeName("12345678901234567890"), "1234567890123456");
  assert.equal(sanitizeName("123456789012345🔥"), "123456789012345");
  assert.equal(sanitizeName("   "), "");
  assert.equal(sanitizeName("   1234567890123456   "), "1234567890123456");
  assert.equal(sanitizeName("<>  Ana  "), "Ana");
  assert.equal(filterName("   1234567890123456"), "1234567890123456");
  assert.equal(filterName("   1234567890123456   "), "1234567890123456");
  assert.equal(filterName("Ana "), "Ana ");
  assert.equal(sanitizeName(null), "");
});
