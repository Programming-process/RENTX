# Лабораторийн ажил 8: Тасралтгүй интеграци (CI)

Тохиргоо: [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)

`main`, `develop` руу push хийхэд болон `main` руу Pull Request нээхэд ажиллана.

| Job | Алхам |
|---|---|
| `lint` | `pnpm lint`, `pnpm typecheck`, `pnpm format:check` |
| `test` | `pnpm test:server`, `pnpm test:coverage` (доод хязгаар 80%), coverage тайлан хадгалах |
| `build` | `pnpm build` (дээрх хоёр тэнцсэний дараа) |
| `notify` | Аль нэг job унавал имэйл илгээх |

## GitHub дээр тохируулах (репогийн админ хийнэ)

Settings → Secrets and variables → Actions:

- Secret `EMAIL_USERNAME`: илгээгч Gmail хаяг.
- Secret `EMAIL_PASSWORD`: Gmail app password (жинхэнэ нууц үг биш).
- Variable `NOTIFY_EMAIL` (заавал биш): хүлээн авагч.

Secret тохируулаагүй бол имэйлийн алхам алгасагдана.

## Шалгасан байдал

Цэвэр хуулбар дээр Node 22-оор `lint`, `test`, `build` job-уудын командыг
ажиллуулж бүгд тэнцсэн (серверийн 58, frontend-ийн 175 тест). GitHub дээр
хараахан ажиллуулаагүй, имэйл илгээлтийг туршаагүй.

Нэмэлт даалгавар (Slack мэдэгдэл, аюулгүй байдлын скан, deploy preview) хийгээгүй.
