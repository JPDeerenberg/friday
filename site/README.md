# `site/` — publieke site-assets

Deze map is **geen onderdeel van de app-bundle**. Niets hier hoort in `static/`, `build/` of
de APK: de landingspagina, het crawler-materiaal en de sociale preview zijn marketing- en
documentatie-assets voor `fridayapp.nl`.

## Bestanden

| Bestand                    | Doel                                                                                                                        |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `welkom/index.html`        | Statische Nederlandse landingspagina op `/welkom/`. Geen framework, geen JavaScript.                                        |
| `welkom/welkom.css`        | Alle styling. Extern bestand, zodat de CSP geen inline styles hoeft toe te staan.                                           |
| `welkom/favicon.svg`       | Lokaal SVG-favicon.                                                                                                         |
| `og.svg`, `og.png`         | 1200×630 Open Graph-afbeelding voor `https://fridayapp.nl/og.png`. `og.png` is het bestand dat scraper-platforms gebruiken. |
| `robots.txt`               | Crawlerbeleid + sitemapverwijzing.                                                                                          |
| `sitemap.xml`              | `/`, `/welkom/`, de docs-pagina's en `SECURITY.md`.                                                                         |
| `.well-known/security.txt` | Volgens RFC 9116, met GitHub Security-policy en `SECURITY.md`.                                                              |

De pagina is met de hand geschreven. Er is **geen** JavaScript, geen externe font, geen CDN,
geen externe afbeelding en geen analytics. De CSP in de `<head>` is:

```text
default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self';
script-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

`frame-ancestors` werkt in een `<meta>`-CSP niet (de browser negeert hem daar); hij staat er
voor de volledigheid en moet in productie als **HTTP-header** worden gezet. Hetzelfde geldt
voor een echte `Content-Security-Policy`-header: de meta-CSP is de fallback voor GitHub Pages,
waar we geen headers kunnen zetten.

## Later in `deploy-web.yml` zetten (nu niet aangepast)

`workflow` en docs zijn eigendom van een andere taak. Deze map werkt pas op
`fridayapp.nl/welkom/` nadat de deploy hem meekopieert. De huidige workflow doet:

1. `pnpm build` naar `source/build/`;
2. `rsync -a --delete source/build/ pages/` met uitzonderingen voor `/fdroid`, `/.git`,
   `/.nojekyll` en `/CNAME`;
3. committen naar de `gh-pages`-branch.

Voorgestelde wijziging (één keer, in de workflow zelf):

1. **Trigger-paden** uitbreiden met `site/**`, `docs/**` en `SECURITY.md`, anders deployt een
   wijziging aan deze map nooit.
2. **Voorkom dat `--delete` de site-assets sloopt.** Voeg aan de `rsync`-stap toe:

   ```text
   --exclude='/welkom' \
   --exclude='/docs' \
   --exclude='/SECURITY.md' \
   --exclude='/robots.txt' \
   --exclude='/sitemap.xml' \
   --exclude='/og.png' \
   --exclude='/og.svg' \
   --exclude='/.well-known' \
   ```

3. **Kopieer ná de `rsync`** (dus niet vóór, want `--delete` ruimt anders op):

   ```bash
   # Openbaar deel van site/ (zonder deze README)
   install -d pages/welkom pages/.well-known
   cp -a source/site/welkom/. pages/welkom/
   cp -a source/site/.well-known/. pages/.well-known/
   install -m 644 source/site/robots.txt source/site/sitemap.xml \
     source/site/og.png source/site/og.svg pages/

   # De footer en sitemap verwijzen naar deze documenten.
   mkdir -p pages/docs
   cp -a source/docs/. pages/docs/
   install -m 644 source/SECURITY.md pages/SECURITY.md
   ```

   `cp -a source/site/. pages/` mag ook, maar dan komt deze README op `/README.md` te staan.
   De expliciete lijst hierboven voorkomt dat.

4. **Documenten als Markdown.** GitHub Pages serveert `.md` met `.nojekyll` als platte tekst.
   De footer linkt naar `/docs/PRIVACY.md` en `/SECURITY.md`, zoals de opdracht vroeg. Wil je
   mooi opgemaakte privacypagina's, publiceer dan HTML-versies onder dezelfde paden of laat de
   footer naar de GitHub-blob linken. De privacysectie op de landingspagina heeft al een
   GitHub-fallback naast de lokale link.

Zonder stap 3 bestaan `/welkom/`, `/docs/...` en `/SECURITY.md` niet en zijn de footerlinks
kapot. Dat is bewust hier gedocumenteerd in plaats van de workflow te wijzigen.

> **Niet terugdraaien:** de footer en sitemap gebruiken bewust de site-paden
> `/docs/PRIVACY.md` en `/SECURITY.md`. Vervang ze alleen door GitHub-URL's als je die
> documenten niet meedeployt, en werk dan ook `sitemap.xml` en deze README bij.

## Demo-CTA

`README.md` en `DEMO-MODE-PLAN.md` zeggen allebei dat demo mode **nog niet live** is. Daarom
staat er een zichtbare badge **“binnenkort”** naast _Probeer de demo_ en bij de footerlink.
Als D6 live gaat:

- verwijder `<span class="badge-soon">binnenkort</span>` uit de hero;
- verwijder `<span class="quiet">(binnenkort)</span>` uit de footer;
- controleer of `https://fridayapp.nl/?demo=1` inderdaad de demo opent;
- pas eventueel de demonstratiecopy aan.

De link zelf (`https://fridayapp.nl/?demo=1`) is nu al de afgesproken ingang.

## Open Graph-afbeelding

`og.png` is 1200×630, 8-bit, circa 150 KB, zonder externe assets. `og.svg` is een bewerkbare
SVG-versie van dezelfde boodschap; de PNG is het bestand dat scraper-platforms gebruiken en
daarom de bron van waarheid. Let op: ImageMagick's **interne** SVG-renderer (MSVG) verhaspelt
de tekst; de meegeleverde PNG is daarom met ImageMagick-primitieven getekend, niet met
`magick site/og.svg site/og.png`. Gebruik voor toekomstige wijzigingen een echte
SVG-renderer (librsvg, Inkscape, Chromium) of teken de PNG opnieuw. Verander de
`og:image:width`/`height` niet: die staan vast op 1200×630.

## Claims en bronnen

Elke bewering op de pagina is terug te vinden in de repo:

| Claim op de pagina                                                                                                                          | Bron                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cijfers als kaarten; 7 zeldzaamheden; zeldzaamheid volgt uit het cijfer, geen random loot; album en pakjes                                  | `README.md` (Waarom Friday), `src/lib/cards.ts` (`Rarity`, `rarityOf`), `src/lib/card-catalog.ts`                                                                                                                                                                    |
| Rooster delen met link of QR; alleen-lezen; snapshot in de link, geen Friday-server                                                         | `README.md`, `src/lib/friends-share.ts`, `docs/PRIVACY.md` (Friends links and QR codes)                                                                                                                                                                              |
| Wrapped, XP, seizoensniveau, dagelijkse missies; missies kosten nooit XP                                                                    | `README.md`, `src/lib/quests-store.ts`, `src/lib/components/QuestsCard.svelte`, `src/lib/components/WrappedStory.svelte`                                                                                                                                             |
| Gemiddelde, volgend cijfer simuleren, benodigd cijfer; AI-planning optioneel met eigen API-sleutel; bevestiging voor bericht/agenda         | `README.md`, `src/lib/components/QuickGradeSliders.svelte`, `src/routes/ai-schedule/`, `src/lib/ai.ts` (`confirmPendingAction`), `docs/PRIVACY.md`                                                                                                                   |
| Desktop/Android praten direct met Magister; tokens in beveiligde opslag                                                                     | `README.md`, `docs/PRIVACY.md`                                                                                                                                                                                                                                       |
| Web: wachtwoord één keer via de stateless API, niet opgeslagen; tokens in de browser; leesverzoeken en AI via de API; geen database/sessies | `README.md`, `docs/PRIVACY.md`, correctie 4 in `app-size-plan.md`                                                                                                                                                                                                    |
| AI optioneel, eigen sleutel, provider ziet prompts/geselecteerde data                                                                       | `README.md`, `docs/PRIVACY.md`                                                                                                                                                                                                                                       |
| MIT-licentie                                                                                                                                | `LICENSE`, `package.json`                                                                                                                                                                                                                                            |
| Geen advertenties, analytics of trackers                                                                                                    | `docs/PRIVACY.md`                                                                                                                                                                                                                                                    |
| Geen Google-diensten nodig; geen Play Services, Firebase of Google-account nodig                                                            | `src-tauri/gen/android/app/build.gradle.kts` (geen Play Services/Firebase-dependency), `docs/INSTALL.md` (GitHub/F-Droid/Obtainium). Material Components is een UI-bibliotheek, geen runtime-dienst; de AI-provider kan Gemini zijn als de gebruiker dat zelf kiest. |
| Zelf te hosten                                                                                                                              | `docs/SELF-HOSTING.md`, `Dockerfile.web`, `docker-compose.yml`, `crates/web-api`                                                                                                                                                                                     |
| Alleen arm64; 32-bit kan de APK niet installeren                                                                                            | `README.md`, `docs/INSTALL.md`, `.github/workflows/release.yml`                                                                                                                                                                                                      |
| iPhone: geen native app; Safari → Deel → Zet op beginscherm                                                                                 | `README.md`, `docs/INSTALL.md`                                                                                                                                                                                                                                       |
| F-Droid-repo op `fridayapp.nl/fdroid/repo`; Obtainium-link; Windows SmartScreen                                                             | `README.md`, `docs/INSTALL.md`, `.github/workflows/release.yml`                                                                                                                                                                                                      |
| Onofficieel, niet verbonden met Magister/Iddink                                                                                             | `README.md` (disclaimer, beide talen)                                                                                                                                                                                                                                |
| Geen Friday-account; demo straks zonder login                                                                                               | `DEMO-MODE-PLAN.md`, `docs/PRIVACY.md` ("no account of its own"); demo nog niet live, vandaar de badge                                                                                                                                                               |

De getallen op de kaarten (8,4 / 9,6 / 6,8), het niveau en de planregels zijn **illustraties**,
geen echte data en geen screenshots. Ze zijn met `aria-hidden="true"` van de accessibility tree
gehouden en met “voorbeeld” gemarkeerd. Er zijn bewust geen nagebootste app-screenshots of
loops toegevoegd; die komen uit demo mode (D6).

## Controleren

Zonder externe validator:

```bash
# HTML parsen (geen fouten, alle tags gesloten)
python3 - <<'PY'
from html.parser import HTMLParser
from pathlib import Path

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
        "param", "source", "track", "wbr"}

class Check(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []
    def handle_starttag(self, tag, attrs):
        if tag not in VOID:
            self.stack.append(tag)
    def handle_startendtag(self, tag, attrs):
        # XHTML-style self-closing tags (<path />, <meta />) are complete.
        pass
    def handle_endtag(self, tag):
        assert self.stack and self.stack[-1] == tag, (tag, self.stack[-3:])
        self.stack.pop()

p = Check()
p.feed(Path("site/welkom/index.html").read_text())
assert not p.stack, p.stack
print("HTML ok")
PY

# CSS-balans
python3 - <<'PY'
from pathlib import Path
css = Path("site/welkom/welkom.css").read_text()
assert css.count("{") == css.count("}"), (css.count("{"), css.count("}"))
print("CSS braces ok")
PY

# Geen externe bronnen in src= of url(...)
grep -RInE 'src="https?://|url\([^)]*https?://' site || true
```

Smoke-test lokaal:

```bash
cd site
python3 -m http.server 8765
# ander venster:
curl -sI http://127.0.0.1:8765/welkom/
curl -s http://127.0.0.1:8765/welkom/ | head
```

De pagina laadt alleen `welkom.css` en `favicon.svg` lokaal. De absolute
`og:image`/`twitter:image`-URL is metadata voor link-previews en wordt niet door de pagina
geladen; alle andere `http(s)`-URL's zijn gewone navigatielinks (GitHub, F-Droid,
fridayapp.nl), geen ingebedde resources.

`security.txt` verloopt op **2027-12-05**; werk `Expires` jaarlijks bij (RFC 9116).

## Bewust niet gedaan

- Geen echte screenshots, GIF's of videoloops: die wachten op demo mode (D6) en moeten met
  fictieve data worden opgenomen. Niets nagebootst.
- Geen wijzigingen aan `src/`, `static/`, `src-tauri/`, `package.json`, workflows, de
  root-README, docs of `fixes/app-size/baseline.md`.
- Geen build of commit uitgevoerd.
- Geen armv7/32-bit belofte: de pagina zegt juist dat alleen arm64 werkt.
- Geen claim dat demo mode al live is.
