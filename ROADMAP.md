# ROADMAP — Персональное Offline-first музыкальное приложение для iPhone

> Репозиторий: `kirillpokazhet-commits/ios-audio-spike`
> Live PWA: https://kirillpokazhet-commits.github.io/ios-audio-spike/

## Уже реализовано (v0.3)
- [x] Гексагональная архитектура портов и адаптеров (`IStoragePort`, `IAudioEnginePort`, `ISourceProvider`)
- [x] Локальное хранилище OPFS (потоковая запись через Web Worker) + IndexedDB (`Dexie.js`)
- [x] Воспроизведение 100% локальных файлов + `navigator.audioSession = 'playback'` + `MediaSession` + режим перехода `Pre-end (-0.45s)`
- [x] Единый поиск по нескольким источникам (`iMusic`, `YouTube Music`, `Audius`, `Muzonov`, `Internet Archive`) с автоматическим удалением дублей (`src/core/sources/dedupe.ts`)
- [x] Предпрослушивание до скачивания (`▶ / ⏹`, поддержка `HTTP Range 206`)
- [x] Автоподтягивание HD-обложек через `iTunes Search API`
- [x] Медиатека, Плейлисты («Избранное» + пользовательские), Shuffle, Repeat, ручной импорт файлов
- [x] Готовый Stateless Cloudflare Worker (`relay/cloudflare-worker.js`) и локальный Relay (`relay/local-relay.mjs`)

---

## Этап 1. Автономность 24/7 (\$0/мес) — ЗАВЕРШЁН
- [x] Задеплоить `relay/cloudflare-worker.js` на бесплатный аккаунт Cloudflare (`https://personal-music-relay.peppered-meerkat.workers.dev`)
- [x] Прописать постоянный Cloudflare Worker адресом по умолчанию с автозаменой временных туннелей
- [x] Добавить опциональный секретный заголовок `X-Personal-Token` и временные подписанные ссылки для `<audio>` для защиты личного воркера
- [x] Добавить таймауты на каждый источник при едином поиске (5 сек для HTTP-каталогов, 10 сек для YouTube)

## Этап 2. Защита коллекции и бэкап на iPhone — ЗАВЕРШЁН
- [x] Экспорт/поделиться отдельным треком в «Файлы» iOS (`navigator.share`)
- [x] Полный бэкап и восстановление медиатеки + `playlists-backup.json` (iCloud Drive / «Файлы»)
- [x] Дедупликация внутри Медиатеки по хэшу файла (`SHA-256`) при импорте и скачивании

## Этап 3. Умные метаданные, ZIP-альбомы и тексты песен
- [ ] Чтение встроенных тегов при ручном импорте (`music-metadata`) и запись чистых ID3-тегов + обложки обратно в `.mp3` (`browser-id3-writer`)
- [ ] Ручное редактирование названия/артиста/обложки любого трека
- [ ] Импорт целых альбомов в `.zip` прямо на iPhone (`fflate`)
- [ ] Офлайн-тексты песен с синхронизацией (`LRCLIB API`)

## Этап 4. UX и дизайн уровня Apple Music / Spotify
- [ ] Очередь воспроизведения: «Играть далее» (Play Next), «Добавить в конец очереди», редактирование порядка
- [ ] Сортировка треков, группировка по артистам/альбомам, поиск внутри плейлистов, переименование плейлистов
- [ ] Визуальный редизайн под iPhone: адаптивный фон из цветов обложки, жесты свайпа, виртуализация длинных списков
- [ ] Кнопка принудительного обновления кэша PWA в настройках

## Этап 5. Опциональный запасной план (Native iOS)
- [ ] Упаковка текущей кодовой базы в Capacitor (`@capacitor/filesystem`, нативный `AVQueuePlayer`, `CapacitorHttp` без CORS)
- [ ] Облачная сборка `.ipa` через GitHub Actions (`macos-latest`) для установки через SideStore (\$0/год)
