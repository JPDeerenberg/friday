<p align="center">
  <img src="static/logo.png" alt="Friday-logo" width="120" />
</p>

# Friday

<p align="center"><strong>Jouw Magister, als een spel dat je wint.</strong></p>

<p align="center">Een open-source Magister-client voor je rooster, cijfers, berichten en huiswerk — op Windows, Linux, macOS, Android, iPhone en in je browser.</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="Licentie: MIT" /></a>
  <img src="https://img.shields.io/badge/versie-2.28.0-blue" alt="Versie 2.28.0" />
  <img src="https://img.shields.io/badge/platforms-Windows%20%7C%20Linux%20%7C%20macOS%20%7C%20Android%20%7C%20iOS%20%7C%20Web-6f42c1" alt="Windows, Linux, macOS, Android, iOS en web" />
</p>

<p align="center"><a href="#english-version"><strong>English version ↓</strong></a></p>

> **Onofficiële client.** Friday is een open-source, onofficiële client en is niet verbonden met, goedgekeurd door of ondersteund door Magister, Iddink, Somtoday of Topicus. Gebruik kan in strijd zijn met de voorwaarden van je school, Magister of Somtoday; die afweging en verantwoordelijkheid zijn van jou.

## Waarom Friday

- **Cijfers als kaarten.** Elk cijfer is een verzamelkaart. De zeldzaamheid volgt uit het cijfer zelf (geen random loot), je opent pakjes, houdt een album bij en bekijkt je kaarten.
- **Wrapped, XP en missies.** Je schooljaar als verhaal: bekijk je Wrapped, verdien XP met missies en geopende kaarten en klim in seizoensniveau.
- **Vrienden delen en vergelijken.** Deel je rooster met een link of QR-code. Een vriend opent hem, jij ziet jullie roosters naast elkaar. Alleen-lezen, zonder Friday-server.
- **Cijfercalculator.** Bereken je gemiddelde, simuleer een volgend cijfer of kijk welk cijfer je nog nodig hebt.
- **AI-assistent en Friday's Plan.** Stel vragen over je schoolwerk en laat Friday een studieplanning maken. Optioneel, met je eigen API-sleutel; een bericht versturen of een agenda-afspraak aanpassen/verwijderen vraagt eerst om bevestiging. Met MCP (optioneel, ook via je lokale netwerk) kan je eigen AI-agent Friday doorzoeken en bedienen.
- **Dashboard naar je zin.** Kies in Instellingen → Dashboard welke blokken je ziet en in welke volgorde; verborgen blokken halen geen data op.
- **Snelle updates.** Friday laat weten wanneer er een nieuwe versie is (met release-opmerkingen) en werkt de webversie direct bij.
- **Offline verder.** Recente agenda, cijfers, berichten en opdrachten blijven beschikbaar uit de cache, ook als het even niet lukt om Magister te bereiken.
- **Alles van Magister.** Agenda, cijfers, berichten, opdrachten, afwezigheid, activiteiten, bronnen, leermiddelen en studiewijzers in één Nederlandse app.
- **Ook Somtoday (web, alleen lezen).** Rooster, cijfers, huiswerk, berichten en afwezigheid van Somtoday met een eigen Somtoday-login; wijzigingen en niet-ondersteunde onderdelen blijven verborgen.
- **Android-extra's.** Achtergrondsynchronisatie met meldingen voor nieuwe cijfers en huiswerk, plus automatische Niet storen tijdens lessen.
- **Meldingen op desktop en web.** Op Windows en Linux krijg je systeemmeldingen voor nieuwe cijfers, berichten, deadlines en agendawijzigingen, met een systeemvakpictogram, optioneel starten bij inloggen en een optionele achtergrondservice die ook meldt als het venster dicht is. In de browser werken meldingen zolang Friday open is.
- **Overal.** Windows, Linux, macOS, Android, iPhone (via Sideloadly) en de webversie/PWA.

<p align="center">
  <img src="docs/img/friday-dashboard.png" alt="Friday-dashboard met rooster en cijfers" width="240" />
  <img src="docs/img/friday-agenda.png" alt="Friday-agenda met lessen" width="240" />
  <img src="docs/img/friday-cijfers.png" alt="Cijfers als kaarten" width="240" />
</p>
<p align="center">
  <img src="docs/img/friday-berichten.png" alt="Berichten uit Magister" width="240" />
  <img src="docs/img/friday-vrienden.png" alt="Vrienden: zien wanneer jullie samen vrij zijn" width="240" />
  <img src="docs/img/friday-instellingen.png" alt="Instellingen" width="240" />
</p>

## Installeren

| Platform                    | Hoe                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Android**                 | Voeg de [F-Droid-repo](https://fridayapp.nl/fdroid/repo) toe in F-Droid (Instellingen → Repositories → **+**), of gebruik [Obtainium](https://apps.obtainium.imranr.dev/redirect.html?r=obtainium://add/https://github.com/JPDeerenberg/friday), of download de [APK](https://github.com/JPDeerenberg/friday/releases/latest). **Alleen arm64**; 32-bit telefoons worden niet ondersteund.                          |
| **Windows / Linux / macOS** | Download de installer, AppImage of DMG (universeel, ad-hoc gesigneerd, niet genotariseerd) uit [GitHub Releases](https://github.com/JPDeerenberg/friday/releases/latest). Bij een Gatekeeper-waarschuwing: rechtsklik → Open, of `xattr -dr com.apple.quarantine Friday.app`.                                                                                                                                       |
| **Web / PWA**               | Open [fridayapp.nl](https://fridayapp.nl) in een moderne browser. Via het browsermenu kun je Friday als app op je startscherm zetten.                                                                                                                                                                                                                                                                               |
| **iPhone / iPad**           | Native app via sideloaden: download de ongetekende IPA (`Friday-<versie>.ipa`) uit [GitHub Releases](https://github.com/JPDeerenberg/friday/releases/latest) en signeer hem met [Sideloadly](https://sideloadly.io/) op een Mac met een gratis Apple ID (ca. 7 dagen geldig, max. ~3 apps). Of gebruik de webversie in Safari: **Deel → Zet op beginscherm**. |
| **Zelf hosten**             | Zie [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).                                                                                                                                                                                                                                                                                                                                                                   |

F-Droid toevoegen: [open de repo](https://fridayapp.nl/fdroid/repo) of [scan de QR-code](https://fridayapp.nl/fdroid/repo/index.png).

Meer uitleg per platform, inclusief de F-Droid-QR en de SmartScreen-melding op Windows, staat in [docs/INSTALL.md](docs/INSTALL.md).

### macOS en iPhone

- **macOS:** de DMG uit GitHub Releases is een universele build (Intel + Apple silicon), ad-hoc gesigneerd en niet genotariseerd. macOS kan hem als "niet gecontroleerd" markeren — open hem met rechtsklik → **Open**, of verwijder de quarantaine met `xattr -dr com.apple.quarantine /Applications/Friday.app`. Zelf bouwen kan met `bash scripts/build-mac.sh`.
- **iPhone/iPad (Sideloadly):** de Release-workflow publiceert een ongetekende IPA als artifact. Download `Friday-<versie>.ipa`, open Sideloadly op een Mac, log in met een gratis Apple ID, sleep de IPA erin en installeer op je iPhone (USB of wifi). Gratis accounts: de app verloopt na ca. 7 dagen en je kunt max. ~3 apps tegelijk sideloaden; hernieuw door opnieuw te signeren. Volledige checklist: [docs/INSTALL.md](docs/INSTALL.md). Zelf bouwen: `bash scripts/build-ios-ipa.sh` (volledige Xcode vereist).

### Meldingen op desktop en web

- **Web/PWA:** meldingen werken alleen zolang Friday in een tabblad of als geïnstalleerde PWA open is. Er is bewust **geen** server-side webpush: daarvoor zou de server je Magister-tokens moeten bewaren, en dat past niet bij de stateless API. Zet meldingen aan via **Instellingen → Meldingen → Meldingen aanzetten**; de browser vraagt dan om toestemming.
- **Windows:** toastmeldingen werken in de geïnstalleerde app (NSIS/MSI). Een `tauri dev`-build heeft geen geregistreerde AppUserModelID en kan ze missen.
- **Linux:** de tray heeft `libayatana-appindicator3` nodig (Debian/Ubuntu: `sudo apt install libayatana-appindicator3-1`). Op Wayland werkt de tray via StatusNotifier; op oudere desktops kan het pictogram ontbreken terwijl meldingen wel werken.
- **Flatpak:** geef de app toegang tot `org.freedesktop.Notifications` en `org.kde.StatusNotifierWatcher` (bijvoorbeeld met `--talk-name=` voor beide). Zonder die toegang blijven tray en meldingen stil.
- **Sluiten naar systeemvak** en **starten bij inloggen** staan standaard uit. Bij automatisch starten opent Friday verborgen in het systeemvak; via het tray-menu open je het venster of start je direct een controle.
- **Achtergrondservice (desktop):** in Instellingen → Meldingen kun je de kleine `friday-notifier`-service installeren (zonder beheerdersrechten, start mee met je account). Die stuurt meldingen ook wanneer het venster dicht is; zodra hij draait, neemt hij de gezien-status over zodat je nooit dubbele meldingen krijgt. Zie [docs/NOTIFIER.md](docs/NOTIFIER.md).
- De gezien-status van de laatste controle (de laatst geziene items) staat lokaal in IndexedDB (`friday-notify`) of in `notify_state.json` van de service en wordt bij uitloggen gewist. Er gaat niets naar een server. Meldingen tonen nooit verborgen cijferwaarden.

> **Demo:** [fridayapp.nl/?demo=1](https://fridayapp.nl/?demo=1) opent Friday met fictieve data — geen account nodig. Er wordt niets opgeslagen.

## Privacy en veiligheid

Op desktop en Android praat Friday rechtstreeks met Magister; je wachtwoord gaat naar de Magister-login en je tokens blijven in de beveiligde opslag van je toestel. Op de webversie gaat je wachtwoord één keer via onze stateless API naar Magister en wordt daar niet opgeslagen; je tokens en lokale kopieën blijven in je browser, maar leesverzoeken en AI-opdrachten lopen wel via die API. De server bewaart geen database of sessies, en bij self-hosting beheert de beheerder de server; AI-providers zien alleen de gegevens die je AI-opdracht meestuurt — lees precies wat waar staat in [docs/PRIVACY.md](docs/PRIVACY.md).

## Documentatie

- [Installatie per platform](docs/INSTALL.md)
- [Zelf hosten en lokaal ontwikkelen](docs/SELF-HOSTING.md)
- [Architectuur en inlogflow](docs/ARCHITECTURE.md)
- [MCP-server voor AI-agents](docs/MCP.md)
- [Achtergrondmeldingen op desktop](docs/NOTIFIER.md)
- [Privacy per platform](docs/PRIVACY.md)
- [Beveiliging en kwetsbaarheden melden](SECURITY.md)
- [Bijdragen](CONTRIBUTING.md)
- [Changelog voor leerlingen](CHANGELOG.nl.md)
- [AGENTS.md](AGENTS.md) — uitgebreide referentie voor ontwikkelaars en AI-agents

## Bijdragen

Bijdragen zijn welkom via issues en kleine, gerichte pull requests. Lees [CONTRIBUTING.md](CONTRIBUTING.md) voor de checks en afspraken, en [AGENTS.md](AGENTS.md) voor de auth- en Android-syncregels voordat je daaraan komt.

## Licentie

MIT — zie [LICENSE](LICENSE). Copyright © 2024 Friday contributors.

## Met dank aan

- [Discipulus](https://github.com/Discipulus) — alternatieve Magister-client die Friday's ontwikkeling en logica sterk heeft geïnspireerd.
- [MagisterPy](https://github.com/magisterpy) — eerder werk op de onofficiële Magister-API.

---

## English version

[↑ Nederlandse versie](#friday)

An open-source Magister client for your timetable, grades, messages and homework — on Windows, Linux, macOS, Android, iPhone and in your browser.

> **Unofficial client.** Friday is an open-source, unofficial client and is not affiliated with, endorsed by, or supported by Magister, Iddink, Somtoday or Topicus. Using it may conflict with your school's, Magister's or Somtoday's terms of service; that choice and responsibility are yours.

### Why Friday

- **Grades as cards.** Every grade is a collectible card. Rarity follows from the grade itself (no random loot); you open packs, keep an album and view your cards in it.
- **Wrapped, XP and missions.** Your school year as a story: open Wrapped, earn XP with missions and opened cards, and climb the season level.
- **Share and compare with friends.** Share your timetable with a link or QR code. A friend opens it and you see both timetables side by side. Read-only, with no Friday server.
- **Grade calculator.** Calculate your average, simulate a next grade, or see what grade you still need.
- **AI assistant and Friday's Plan.** Ask questions about your schoolwork and let Friday build a study plan. Optional, with your own API key; sending a message or changing/deleting a calendar item asks for confirmation first. With MCP (optional, including local-network access) your own AI agent can search and operate Friday.
- **Dashboard your way.** Choose which blocks appear and in what order in Settings → Dashboard; hidden blocks fetch no data.
- **Update popup.** Friday tells you when a new version is available (with release notes) and updates the web version in place.
- **Works offline.** Recent timetable, grades, messages and assignments stay available from the cache when Magister cannot be reached.
- **All of Magister.** Timetable, grades, messages, assignments, absences, activities, sources, learning materials and study guides in one Dutch app.
- **Also Somtoday (web, read-only).** Timetable, grades, homework, messages and absences from Somtoday with a separate Somtoday login; writes and unsupported sections stay hidden.
- **Android extras.** Background sync with notifications for new grades and homework, plus automatic Do Not Disturb during lessons.
- **Desktop and web notifications.** Windows and Linux get system notifications for new grades, messages, deadlines and timetable changes, plus a tray icon, optional start-at-login and an optional background service that keeps notifying when the window is closed. In the browser notifications work while Friday is open.
- **Everywhere.** Windows, Linux, macOS, Android, iPhone (via Sideloadly) and the web version/PWA.

<p align="center">
  <img src="docs/img/friday-taken.png" alt="Your own todo list" width="240" />
  <img src="docs/img/friday-beurs.png" alt="The XP stock market game with charts" width="240" />
</p>

### Install

| Platform                    | How                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Android**                 | Add the [F-Droid repo](https://fridayapp.nl/fdroid/repo) in F-Droid (Settings → Repositories → **+**), use [Obtainium](https://apps.obtainium.imranr.dev/redirect.html?r=obtainium://add/https://github.com/JPDeerenberg/friday), or download the [APK](https://github.com/JPDeerenberg/friday/releases/latest). **arm64 only**; 32-bit phones are not supported.                                       |
| **Windows / Linux / macOS** | Download the installer, AppImage or DMG (universal, ad-hoc signed, not notarized) from [GitHub Releases](https://github.com/JPDeerenberg/friday/releases/latest). If Gatekeeper blocks it: right-click → Open, or `xattr -dr com.apple.quarantine Friday.app`.                                                                                                                                          |
| **Web / PWA**               | Open [fridayapp.nl](https://fridayapp.nl) in a modern browser. Use the browser menu to add Friday to your home screen.                                                                                                                                                                                                                                                                                  |
| **iPhone / iPad**           | Native app via sideloading: download the unsigned IPA (`Friday-<version>.ipa`) from [GitHub Releases](https://github.com/JPDeerenberg/friday/releases/latest) and sign it with [Sideloadly](https://sideloadly.io/) on a Mac using a free Apple ID (valid ~7 days, max ~3 apps). Or use the web version in Safari: **Share → Add to Home Screen**. |
| **Self-host**               | See [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).                                                                                                                                                                                                                                                                                                                                                       |

Add F-Droid: [open the repo](https://fridayapp.nl/fdroid/repo) or [scan the QR code](https://fridayapp.nl/fdroid/repo/index.png).

Per-platform details, including the F-Droid QR code and the Windows SmartScreen note, are in [docs/INSTALL.md](docs/INSTALL.md).

### macOS and iPhone

- **macOS:** the DMG in GitHub Releases is a universal build (Intel + Apple silicon), ad-hoc signed and not notarized. macOS may flag it as unverified — open it with right-click → **Open**, or remove quarantine with `xattr -dr com.apple.quarantine /Applications/Friday.app`. Build it yourself with `bash scripts/build-mac.sh`.
- **iPhone/iPad (Sideloadly):** the Release workflow publishes an unsigned IPA as an artifact. Download `Friday-<version>.ipa`, open Sideloadly on a Mac, sign in with a free Apple ID, drag the IPA in and install it on your iPhone (USB or Wi-Fi). Free accounts: the app expires after ~7 days and you can sideload at most ~3 apps at a time; renew by signing again. Full checklist: [docs/INSTALL.md](docs/INSTALL.md). Build it yourself with `bash scripts/build-ios-ipa.sh` (full Xcode required).

Desktop/web notifications are foreground-only on the web (no server push and no tokens on the server). Windows toasts need an installed build; Linux needs `libayatana-appindicator3` for the tray; Flatpak needs the notification and StatusNotifier talk names. Details are in the Dutch section above.

> **Demo:** [fridayapp.nl/?demo=1](https://fridayapp.nl/?demo=1) opens Friday with fictional data — no account needed. Nothing is stored.

### Privacy and safety

On desktop and Android, Friday talks to Magister directly; your password goes to the Magister login and your tokens stay in your device's secure storage. On the web version, your password passes through our stateless API to Magister once and is not stored there; your tokens and local copies stay in your browser, but reads and AI requests do pass through that API. The server keeps no database or sessions, and on a self-hosted instance the operator controls the server; AI providers only see the data your AI request includes — read exactly what is stored where in [docs/PRIVACY.md](docs/PRIVACY.md).

### Documentation

- [Install per platform](docs/INSTALL.md)
- [Self-hosting and local development](docs/SELF-HOSTING.md)
- [Architecture and login flow](docs/ARCHITECTURE.md)
- [MCP server for AI agents](docs/MCP.md)
- [Desktop background notifications](docs/NOTIFIER.md)
- [Privacy per platform](docs/PRIVACY.md)
- [Security and reporting vulnerabilities](SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [Changelog for students](CHANGELOG.nl.md)
- [AGENTS.md](AGENTS.md) — detailed reference for developers and AI agents

### Contributing

Contributions are welcome through issues and small, focused pull requests. Read [CONTRIBUTING.md](CONTRIBUTING.md) for the checks and conventions, and [AGENTS.md](AGENTS.md) for the auth and Android sync rules before touching those areas.

### License

MIT — see [LICENSE](LICENSE). Copyright © 2024 Friday contributors.

### Acknowledgements

- [Discipulus](https://github.com/Discipulus) — alternative Magister client that heavily inspired Friday's development and logic.
- [MagisterPy](https://github.com/magisterpy) — prior art on the unofficial Magister API.
