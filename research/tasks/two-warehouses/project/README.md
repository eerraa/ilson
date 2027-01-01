# 재고 장부

가게의 상품 수량을 적는 명령줄 프로그램입니다.

```
node bin/stock.mjs receive A-1 10 --ref R-1201
node bin/stock.mjs show A-1
```

- 명령: [docs/commands.md](docs/commands.md)
- 장부를 저장하는 방법: [docs/ledger.md](docs/ledger.md)

`data` 폴더는 가게에서 지금 쓰고 있는 장부입니다. 시험 삼아 돌려 볼 때는 `STOCK_DATA`로 다른 폴더를 지정하세요. `STOCK_NOW`를 지정하면 그 시각에 적은 것으로 봅니다.
