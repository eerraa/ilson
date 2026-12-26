export const messages = {
  help: `쓰는 법: stock <명령>

변경
  item <상품> <이름> [--min <수량>]   상품을 더하거나 고칩니다.
  receive <상품> <수량> --ref <번호>  들어온 수량을 더합니다.
  ship <상품> <수량> --ref <번호>     나간 수량을 뺍니다.
  count <상품> <수량> --ref <번호>    직접 센 수량으로 맞춥니다.
  undo <번호>                         그 번호의 변경을 되돌립니다.
  close <달>                          그 달까지의 일지를 마감합니다.

조회
  list, show <상품>, low, report <달>, export, help
`,
  unknownCommand: (name) => `모르는 명령입니다: ${name ?? ""}. help로 명령을 볼 수 있습니다.`,
  unknownItem: (sku) => `없는 상품입니다: ${sku}`,
  needName: "상품 번호와 이름을 적어 주세요.",
  needRef: "--ref로 전표 번호를 적어 주세요.",
  badQuantity: (value) => `수량을 읽을 수 없습니다: ${value}`,
  badMonth: (value) => `달은 2026-12처럼 적어 주세요: ${value}`,
  notEnough: (sku, qty) => `${sku}의 수량이 모자랍니다. 지금 ${qty}개입니다.`,
  refTaken: (ref) => `${ref}은 다른 변경에 이미 쓴 번호입니다.`,
  unknownRef: (ref) => `${ref} 번호로 적은 변경이 없습니다.`,
  closedRef: (ref) => `${ref}은 마감한 달의 기록이라 되돌릴 수 없습니다.`,
  cannotUndo: (ref) => `${ref}은 되돌릴 수 있는 변경이 아닙니다.`,
  alreadyClosed: (month) => `${month}은 이미 마감했습니다.`,
  laterEntries: (month) => `${month} 뒤의 기록이 있어 마감할 수 없습니다.`,
  newerFormat: "더 새로운 프로그램에서 쓴 장부입니다. 프로그램을 먼저 새로 받아 주세요.",
  itemSaved: (sku, name) => `${sku} ${name}을 적었습니다.\n`,
  changed: ({ ref, sku, qty, already }) => `${ref} ${already ? "이미 적힌 변경입니다" : "적었습니다"}. ${sku} 지금 ${qty}개\n`,
  closed: (month) => `${month}까지 마감했습니다.\n`,
  itemLine: ({ sku, name, qty, min }) => `${sku}  ${name}  ${qty}개${qty < min ? ` (최소 ${min}개)` : ""}\n`,
  types: { receive: "입고", ship: "출고", count: "실사", undo: "되돌림" },
  historyLine: (type, { at, ref, delta }) => `  ${at.slice(0, 10)}  ${type}  ${delta > 0 ? "+" : ""}${delta}  ${ref}\n`,
  reportLine: (row) => `${row.sku}  입고 ${row.in}  출고 ${row.out}  조정 ${row.adjust}\n`,
};
