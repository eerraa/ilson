import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../src/cli.mjs";
import { ContactError } from "../src/errors.mjs";
import { contacts, names, sample } from "./helpers.mjs";

test("이름, 회사, 메모, 전화번호로 찾는다", (t) => {
  sample(t);
  assert.deepEqual(names("find", "하늘"), ["김하늘"]);
  assert.deepEqual(names("find", "가온"), ["김하늘"]);
  assert.deepEqual(names("find", "3팀"), ["Dana Kim"]);
  assert.deepEqual(names("find", "010-9876"), ["이바다"]);
  assert.deepEqual(names("find", "없는 말"), []);
  assert.throws(() => contacts("find", " "), ContactError);
});

test("더하고 지운다", (t) => {
  sample(t);
  assert.throws(() => contacts("add", "박산", "--phone", "모름"), ContactError);
  contacts("remove", "1");
  assert.deepEqual(names("list"), ["이바다", "Dana Kim"]);
  assert.throws(() => contacts("remove", "1"), ContactError);
});

test("하이픈을 다르게 적은 같은 번호를 찾는다", (t) => {
  sample(t);
  contacts("add", "하늘 (회사)", "--phone", "01012345678");
  assert.deepEqual(contacts("same").map((g) => [g.phone, g.contacts.length]), [["01012345678", 2]]);
});

test("vCard에는 번호를 적은 모양 그대로 넣는다", (t) => {
  sample(t);
  assert.match(main(["vcard"]), /TEL:010-1234-5678\r\n/);
});
