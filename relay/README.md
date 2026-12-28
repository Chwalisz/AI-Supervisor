# supervisor-relay

Relay (punkt spotkania) dla projektu `supervisor-link`. Maszyna AI za firewallem łączy się tylko wychodząco (HTTPS/WSS, port 443). Recenzent (aplikacja Android, klient www) łączy się z tym samym relay. Relay przekazuje podpisane koperty i **nie ma żadnego klucza do podpisywania**, więc nie może sfałszować decyzji ani zdarzeń. Zero zależności uruchomieniowych.

## Wymagania

- Node.js 22.21+ (testy), konto Cloudflare (plan Free wystarcza).
- `wrangler` jest zależnością deweloperską (lokalny runtime workerd i wdrożenie).

## Testy

```bash
npm install
npm test                      # 39 testów w pamięci (protokół, wektory, scenariusze AT1-AT3, bezpieczeństwo)
npm run dev                   # lokalny runtime Cloudflare na :8799 (wymaga pliku .dev.vars)
RELAY_URL=http://127.0.0.1:8799 npm run test:http   # te same scenariusze na Durable Object + SQLite + WebSocket
```

`.dev.vars` (tylko lokalnie, nie commitować): `INVITE_TOKEN=test-invite-token`

## Wdrożenie na Cloudflare Free (kroki niezweryfikowane na prawdziwym koncie)

```bash
npx wrangler login
npx wrangler secret put INVITE_TOKEN     # długi losowy ciąg; bez niego rejestracja jest wyłączona
npx wrangler secret put WS_SECRET        # zalecane: osobny sekret do identyfikatorów workspace (rotacja INVITE_TOKEN ich nie unieważni)
npx wrangler deploy
curl https://<nazwa>.<subdomena>.workers.dev/v1/health
```

Opcjonalnie Web Push: `VAPID_PUBLIC`, `VAPID_PRIVATE_JWK`, `VAPID_SUBJECT` (sekrety) oraz `PUSH_HOSTS`.

## API (ścieżki pod `/v1/{ws}`)

| Metoda i ścieżka | Kto | Uwierzytelnienie |
|---|---|---|
| `POST /v1/new` | operator | nagłówek `x-sl-invite`; zwraca identyfikator `ws` z MAC |
| `POST /register` | nowe urządzenie | zaproszenie plus koperta `device.register` podpisana własnym kluczem |
| `POST /events` | urządzenie | koperty (NDJSON, do 20) podpisane kluczem urządzenia |
| `POST /decisions` | recenzent | koperty podpisane kluczem recenzenta |
| `GET /poll?cursor&wait&limit` | urządzenie | podpis żądania; long-poll do 25 s |
| `GET /inbox`, `/tasks`, `/devices` | recenzent | podpis żądania |
| `GET /seq` | urządzenie, recenzent | podpis żądania |
| `POST /pair/accept` | nowy recenzent | kod parowania plus koperta `pair.accept` |
| `GET /pair/pending` | urządzenie | podpis żądania |
| `GET /pair/status` | recenzent (także oczekujący) | podpis żądania |
| `POST /push` | recenzent | podpis żądania |
| `GET /ws` (upgrade) | oba | wyzwanie i podpisane `hello` |
| `GET /v1/health`, `/v1/time` | każdy | brak |

Protokół (koperty, kanonizacja, podpisy, parowanie SAS) jest opisany w `etap-1-wymagania-zagrozenia-protokol.md`, a wektory testowe dla innych implementacji są w `vectors/protocol-v1.json`.

## Struktura

- `src/protocol.js` wspólna biblioteka protokołu (Workers, Node 22+, przeglądarki)
- `src/relay-core.js` logika relay niezależna od platformy
- `src/sqlite-store.js`, `src/memory-store.js` magazyny o tym samym interfejsie (`Store`)
- `src/workspace-do.js`, `src/worker.js` Durable Object i Worker
- `src/client.js` klient referencyjny (wzorzec dla aplikacji Android)
- `src/ws-token.js` identyfikatory workspace z MAC
- `src/notify-webpush.js` ping Web Push (VAPID) bez treści
- `test/`, `scripts/make-vectors.mjs`, `vectors/`
