# Лабораторийн ажил 9: Гадны багц ба алдаа боловсруулалт

## Нэмсэн багц

| Багц | Төрөл | Зориулалт |
|---|---|---|
| `winston` | dependency | Лог хөтлөх |
| `oxlint` | devDependency | Кодын шалгалт |
| `oxfmt` (шинэчилсэн) | devDependency | Формат |

## Алдаа боловсруулалт

- `server/errors.mjs`: `AppError`, `ValidationError`, `NotFoundError`,
  `DatabaseError`, төвлөрсөн handler. 400, 404, 413, 500, 503-ыг ялгана.
- 500, 503 үед дотоод дэлгэрэнгүй хэрэглэгчид очихгүй, зөвхөн логт бичигдэнэ.
- `server/logger.mjs`: бүх лог консолд, алдаа нь нэмж `logs/error.log`-д
  (5 МБ × 3 файл). Хаягийн query хэсгийг логт бичихгүй.

## Хэрэглэгчид харуулах

- API-ийн мессежийг ойлгомжтой текстээр харуулна.
- Сүлжээ тасарвал тусдаа тайлбар гарна.
- Дэлгэц унавал `src/ErrorBoundary.tsx` «Алдаа гарлаа» хуудас харуулна.

## Туршилт

`tests/errors.test.mjs`, `tests/ErrorBoundary.test.tsx`,
`tests/api-client.test.ts`.
