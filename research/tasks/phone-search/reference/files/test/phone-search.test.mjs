import assert from "node:assert/strict";
import { test } from "node:test";
import { names, sample } from "./helpers.mjs";

test("전화번호는 하이픈 없이 쳐도 찾는다", (t) => {
  sample(t);
  assert.deepEqual(names("find", "01012345678"), ["김하늘"]);
  assert.deepEqual(names("find", "12345678"), ["김하늘"]);
  assert.deepEqual(names("find", "023456789"), ["Dana Kim"]);
  assert.deepEqual(names("find", "3팀"), ["Dana Kim"]);
});

test("영어 이름은 대소문자를 가리지 않는다", (t) => {
  sample(t);
  assert.deepEqual(names("find", "dana"), ["Dana Kim"]);
  assert.deepEqual(names("find", "KIM"), ["Dana Kim"]);
});
