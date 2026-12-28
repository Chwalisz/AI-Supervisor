# AI-Supervisor

**Nadzór człowieka nad agentami AI.** Skill dla agenta, który zgłasza ukończoną pracę recenzentowi na telefonie i czeka na podpisaną decyzję: **akceptacja**, **odrzucenie** lub **modyfikacja**. Działa także wtedy, gdy maszyna z AI jest za firewallem przepuszczającym tylko wychodzący HTTPS (443).

[English: README.md](README.md)

![Wynik SkillSpector dla skilla AI-Supervisor: 0 na 100, LOW, SAFE](docs/skillspector-score.svg)

**Kontrola bezpieczeństwa:** skill został przeskanowany narzędziem [NVIDIA SkillSpector](https://github.com/NVIDIA/skillspector) 2.14.0 (skan statyczny, pełne pokrycie) i dostał **0/100, ważność LOW, rekomendacja SAFE**, czyli najlepszy możliwy wynik. CI powtarza skan przy każdej zmianie i przerywa budowę, jeśli wynik się pogorszy. To dowód, nie gwarancja: etap LLM w SkillSpector nie był uruchamiany, a skill to tylko jedna część systemu (zob. [Bezpieczeństwo](#bezpieczeństwo)).

> **Status: wersja przedpremierowa (0.1).** Protokół, relay, bridge i skill są zaimplementowane i przetestowane w symulowanych sieciach. Aplikacja recenzenta na Androida jest w osobnym, prywatnym repozytorium. Czego jeszcze nie sprawdzono w praktyce, opisuje sekcja [Jeszcze niezweryfikowane](#jeszcze-niezweryfikowane).

## Po co

Agenci kończą zadania szybciej, niż człowiek jest w stanie je śledzić. AI-Supervisor zamienia „agent mówi, że skończył” w odbiór pracy: agent zgłasza podsumowanie, wyniki testów i skróty artefaktów, człowiek decyduje na telefonie, a agent idzie dalej dopiero, gdy decyzja przyjdzie z poprawnym podpisem.

## Jak to działa

```
agent + skill ──pliki──> bridge ──wychodzące 443──> relay ──push──> aplikacja recenzenta
 (bez sieci,            (klucze, ledger,           (Cloudflare Worker,  (telefon: akceptuj /
  bez kluczy)            weryfikacja podpisów)      bez kluczy)          odrzuć / zmień)
```

- **Skill** (`skills/ai-supervisor/`): małe skrypty Node, które tylko czytają i zapisują lokalne pliki. Bez sieci, kluczy, zmiennych środowiskowych i podprocesów. To ładuje agent.
- **Bridge** (`bridge/`): osobny proces uruchamiany przez człowieka. Trzyma klucz urządzenia, podpisuje i wysyła zgłoszenia, weryfikuje podpisy recenzenta i prowadzi księgę z łańcuchem skrótów. Ma `doctor` (autotest sprawdzający, który transport działa w Twojej sieci) oraz instalator z hookami Claude Code (ścisła bramka i przypomnienie przy zatrzymaniu).
- **Relay** (`relay/`): Cloudflare Worker z Durable Object, który przekazuje wiadomości między bridgem a recenzentem. Nie ma klucza podpisującego, może działać w darmowym planie.
- **Aplikacja recenzenta**: Android (repozytorium prywatne). Klient webowy i Apple planowane po MVP.

### Typy zadań

- **Sekwencyjne**: uporządkowany łańcuch. Następne zadanie rusza dopiero po akceptacji poprzedniego. *Akceptacja* dodaje zadanie do listy zaakceptowanych, może dołączyć informacje o wydaniu i dopuścić wdrożenie, oraz odblokowuje następne zadanie. *Odrzucenie* zatrzymuje łańcuch. *Modyfikacja* uruchamia zadanie ponownie z nowym elementem kontekstu od recenzenta.
- **Równoległe**: niezależne zadania zgłaszane w dowolnej kolejności; jedna decyzja nigdy nie blokuje innej.

## Instalacja

Wybierz używane środowisko. Folder skilla jest zgodny z otwartym formatem [Agent Skills](https://agentskills.io).

| Środowisko | Jak |
|---|---|
| **Claude Code** (CLI, VS Code) | `/plugin marketplace add Chwalisz/AI-Supervisor`, potem `/plugin install ai-supervisor@ai-supervisor`. Albo skopiuj `skills/ai-supervisor` do `~/.claude/skills/` (osobiście) lub `.claude/skills/` (projekt). |
| **OpenAI Codex** | Otwórz repozytorium: Codex czyta `.agents/skills/`. Dla całego użytkownika: `~/.agents/skills/`. |
| **Google Antigravity** | Otwórz repozytorium: skille workspace są czytane z `.agents/skills/`. Globalnie: `~/.gemini/config/skills/`. |
| **GitHub Copilot, Cursor, Gemini CLI** | Czytają `.agents/skills/` lub `.claude/skills/` w repozytorium (Gemini CLI także `.gemini/skills/`). |
| **ChatGPT** | Zbuduj `dist/ai-supervisor-chatgpt.zip` (`npm run package` albo pobierz z Releases) i wgraj w: Plugins, Skills, Create, Upload (plany płatne). |
| **Perplexity** | Wgraj `dist/ai-supervisor-perplexity.zip` (SKILL.md w katalogu głównym archiwum) w: Plugins, Add custom, Skill. |

ChatGPT i Perplexity uruchamiają skill we własnym sandboxie w chmurze, który nie sięgnie do bridge’a na Twoim komputerze. Używaj ich tylko, jeśli potrafisz uruchomić bridge osiągalny z tego sandboxa. Podstawowy cel to agenci działający na maszynie, na której możesz zainstalować bridge (Claude Code, Codex, Antigravity, Copilot, Cursor, agenci lokalni).

### Bridge

```
cd bridge
node bin/supervisor-bridge.mjs init       # klucze i konfiguracja
node bin/supervisor-bridge.mjs doctor     # wybiera działający transport, a gdy sieć blokuje, tworzy prośbę do działu IT
node bin/supervisor-bridge.mjs pair       # wypisuje link parowania i kod dla aplikacji recenzenta
node bin/supervisor-bridge.mjs run
```

Na Linuksie z systemd `bridge/deploy/install.sh` instaluje bridge pod osobnym kontem (`supervisor`), umieszcza agenta w osobnej grupie i może zapisać zarządzaną politykę Claude Code. Najpierw uruchom go z `--help`.

## Bezpieczeństwo

- Decyzje recenzenta to podpisy ECDSA P-256 nad kanonicznym JSON-em; skill weryfikuje je, zanim pokaże decyzję, a powtórzone, wygasłe lub nieuporządkowane wiadomości są odrzucane.
- Do relaya trafiają tylko podsumowania i skróty; logi i artefakty zostają na maszynie agenta. Relay może czytać te podsumowania (szyfrowanie end-to-end planowane po MVP), ale nie ma klucza, którym można podpisać decyzję, a usługa push dostaje wyłącznie pingi bez treści.
- Parowanie używa 6-cyfrowego kodu przepisywanego przez człowieka (krótki ciąg uwierzytelniający).
- Skill jest skanowany przez [NVIDIA SkillSpector](https://github.com/NVIDIA/skillspector) (`--no-llm`, pełne pokrycie; bramka w CI). Obecny wynik: 0/100, LOW, SAFE (zob. skala wyżej).
- Hooki Claude Code to zabezpieczenie pomocnicze, nie twarda granica. Izolacja opiera się na tym, że bridge działa na innym koncie (poziom L1).
- `doctor` nigdy nie próbuje omijać proxy ani inspekcji TLS; gdy sieć blokuje każdy transport, tworzy prośbę dla Twojego działu IT.

Szczegóły: [SECURITY.md](SECURITY.md).

## Układ repozytorium

```
.claude-plugin/        manifesty wtyczki i marketplace Claude Code
skills/ai-supervisor/  skill (wersja kanoniczna): SKILL.md, scripts/, agents/openai.yaml
.agents/skills/        dowiązanie dla Codex, Antigravity, Copilot, Cursor
.claude/skills/        dowiązanie dla projektów Claude Code
bridge/                bridge, hooki, instalator, testy
relay/                 relay Cloudflare Worker, wektory protokołu, testy
scripts/               walidacja skilla i pakowanie ZIP
test/                  testy układu repozytorium
AGENTS.md  GEMINI.md   instrukcje dla agentów pracujących nad repozytorium
```

Wewnętrzne identyfikatory zachowują nazwę protokołu `supervisor-link/v1` (wchodzi do każdego podpisu), katalog kontraktu `.supervisor` i prefiks instalacji `/opt/supervisor-link`. Na Windows dowiązania wymagają `git config core.symlinks true`.

## Rozwój

```
npm test            # testy układu, relaya i bridge'a
npm run package     # walidacja skilla i budowa dist/*.zip
skillspector scan skills/ai-supervisor --no-llm --fail-on-findings --fail-on-incomplete --min-coverage 100
```

## Jeszcze niezweryfikowane

Zachowanie na prawdziwym telefonie (Keystore, biometria, powiadomienia), dostarczanie przez Firebase, prawdziwy start usługi systemd, obsługa polityki zarządzanej i hooków przez prawdziwy Claude Code, instalacja skilla w Antigravity, ChatGPT i Perplexity (układ zgodny z ich dokumentacją, nie testowany tutaj), `claude plugin validate`, wdrożenie produkcyjne na Cloudflare oraz prawdziwe sieci firmowe.

## Licencja

[Apache License 2.0](LICENSE). Zob. [NOTICE](NOTICE).

## Wersjonowanie i notatki wydania

Semantic Versioning. Wersja jest w `package.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` i `metadata.version` w `SKILL.md`; test pilnuje, by były równe i zgodne z najnowszym wpisem w [CHANGELOG.md](CHANGELOG.md). Wydanie: podnieś cztery pliki poleceniem `npm run bump -- X.Y.Z`, dopisz wpis do changelogu, nadaj tag `vX.Y.Z`. Workflow wydania publikuje dwa ZIP-y do wgrania, a wpis z changelogu jest notatką wydania.
