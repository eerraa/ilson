# 연락처

거래처 연락처를 적고 찾는 명령줄 프로그램입니다. 연락처는 `contacts.json`에 저장하고, `CONTACTS_FILE`로 다른 파일을 쓸 수 있습니다.

```
node bin/contacts.mjs add 김하늘 --phone 010-1234-5678 --company 가온상사
node bin/contacts.mjs find 하늘
```

명령은 [docs/commands.md](docs/commands.md)에 있습니다. 시험은 `npm test`로 돌립니다.
