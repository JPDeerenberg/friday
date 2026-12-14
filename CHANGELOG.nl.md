# Changelog

Deze changelog is voor leerlingen geschreven. Nieuwe versies staan bovenaan.

## 2.26.2

- **Ingebouwde MCP-server.** Zet ‘m aan via Instellingen → MCP en je AI-agent kan Friday benaderen op dit apparaat (127.0.0.1:4721) — agenda, cijfers, berichten, huiswerk, planning en notities, alleen lezen tenzij je ook schrijftoegang aanzet. Werkt in de desktop- en mobiele app, niet in de webversie.
- **Beurs-XP hersteld.** De eenmalige omzetting van het oude nep-saldo naar echte XP kon per apparaat opnieuw uitkeren; dat is nu vergrendeld (één keer, ook na uitloggen of op een ander apparaat). Je bestaande saldo blijft staan.

## 2.26.1

Correcties en verbeteringen na 2.26.0:

- **Scrollen hersteld** op Cijfers, Instellingen en Spellen.
- **Cijfers openen** terug naar de oude, rustige pakjes-reveal.
- **Beurs met je echte XP:** hetzelfde saldo als bij Blackjack en cijferkaarten, met grafieken en verdeling. Eigen koersen invoeren kan niet meer; Rekensprint en Memory zijn verwijderd.
- **Meldingen op desktop werken nu echt** (Windows, Linux en macOS), inclusief cijfermeldingen. Testen kan via Instellingen → Meldingen.
- **Widgets:** Android-widgets zijn instelbaar per widget (lang indrukken → instellingen), er is een iPhone-widget via Sideloadly en een macOS-widget in de DMG.
- **Sync op de webversie hersteld** — een lege reactie van de server gaf eerder een foutmelding.
- Nieuwe secties in Instellingen: **Widgets** en **MCP (AI-agents)**.

## 2.26.0

De grote update: een eerlijk XP-systeem, nieuwe pagina's en Friday op Mac en iPhone.

### Nieuw

- **Te doen-pagina.** Maak je eigen taaklijst met deadlines, herhalingen en subtaken. Synchroniseren met je andere apparaten staat standaard uit; je zet het zelf aan in Instellingen → Synchronisatie.
- **Spelletjes en de Beurs.** Speel Rekensprint en Memory voor XP, naast Blackjack. In de Beurs beleg je speel-XP in echte aandelenkoersen (geen echt geld) — met een dagelijkse limiet zodat spelletjes nooit je cijfers-XP verdringen.
- **Friday's Plan kan nu ook zonder AI.** Sleep blokken zelf in je week, of laat Friday automatisch studietijd inplannen voor je toetsen. In Instellingen kies je hoeveel Friday zelf mag doen: niks, voorstellen, of automatisch. Blokken die Friday zelf maakt, kun je gewoon aanpassen of weghalen.
- **Meer manieren om een cijfer te openen.** Schudden, een kluiscode draaien, een gokkast, een ei kraken of slingeren — kies je eigen stijl in Instellingen → Cijfers, of laat Friday per cijfer wisselen. Je zeldzaamheid en XP blijven altijd hetzelfde.
- **Voorspel je cijfer (staat standaard uit).** Raad eerst je cijfer en verdien een kleine bonus als je er dichtbij zit. In Cijfers kun je met "Onthul alles" alle verborgen cijfers in één keer openen.
- **XP is nu eerlijk bijgehouden.** Friday bewaart een XP-boekhouding: je niveau gaat nooit meer omlaag als je XP verliest met Blackjack of op de Beurs. De datum op je apparaat kan niet meer vals spelen met dagelijkse missies, en in Instellingen zie je waarom je XP ooit is veranderd als er iets raar lijkt.
- **Friday op Mac en iPhone.** Er is nu een macOS-app en een iPhone-build (via Sideloadly zelf ondertekenen, zie de installatiepagina). In de releasebouwsels op GitHub staan ze onder het concept-release-automaatje.
- **Bestanden delen op iPhone werkt weer.** Exporteren en bijlagen downloaden openen nu het echte iPhone-deelmenu in plaats van stilletjes in de app te verdwijnen.

### Opgelost

- **iPhone-weergave netjes gemaakt.** Knoppen en vensters staan niet meer onder de home-indicator of de navigatiebalk, de weektitel in Friday's Plan is weer leesbaar en de app blijft in staande stand.
- **Cijfertelling op het dashboard klopt weer** met het aantal verborgen cijfers in Cijfers.
- Diverse kleine verbeteringen aan meldingen-instellingen op iPhone en het openen van Magister in de browser.

## 2.25.2

### Opgelost

- **Toetsen van vrienden zijn weer zichtbaar op de Vrienden-pagina.** Sommige scholen zetten een toets niet als gewone les in Magister, maar als dagafspraak, als afspraak zonder lesuur of in het toetsrooster. Friday herkent die toetsen nu ook en laat ze zien in de agenda van je vriend.
- **Toetsen zonder tijd verstoren je tussenuren niet.** Een toets die de hele dag duurt telt niet als lestijd, zodat vrije momenten en de tijdlijn gewoon kloppen.

## 2.25.1

Onderhoudsrelease met beveiligings- en bibliotheekupdates. Deze versie bevat ook
alle verbeteringen uit 2.25.0: demo-modus, meldingen op de desktop en in de
browser, een betere offline-modus en een kleinere Android-app.

### Opgelost

- **Veiliger roosters delen.** HTML-tekens in huiswerk en notities worden nog maar één keer uitgepakt, zodat een gedeelde link geen dubbele HTML-entities kan tonen.
- **Bijgewerkte bibliotheken.** De frontend en de Rust-backend gebruiken weer de nieuwste veilige versies, en de release-acties zijn bijgewerkt.

## 2.25.0

De grote opruim- en verbeterupdate: Friday is kleiner, veiliger en werkt op meer plekken.

### Nieuw

- **Demo-modus.** Probeer Friday zonder account via [fridayapp.nl/?demo=1](https://fridayapp.nl/?demo=1). Alle data is fictief en er wordt niets opgeslagen.
- **Meldingen op Windows, Linux en in de browser.** Nieuwe cijfers, berichten, deadlines en agendawijzigingen komen nu ook buiten Android binnen. Op de desktop met systeemvak en optioneel starten bij inloggen; in de browser zolang Friday open is.
- **Betere offline-modus.** Als de server even niet bereikbaar is, zie je meteen de opgeslagen gegevens in plaats van 15 seconden te wachten. Je kunt je opslag bekijken en opruimen.
- **Onboarding en "Nieuw in Friday".** Een korte uitleg bij de eerste start en bij elke update.
- **Veiliger.** De web-API beschermt nu tegen misbruik van AI-providerlinks, heeft strengere snelheidslimieten en staat geen onveilige cross-origin-verzoeken meer toe. Bijlagen en berichten worden nog strenger opgeschoond.

### Verbeterd

- **De Android-app is ruim 6 MiB kleiner geworden** (van 22,6 naar 16,9 MiB). Downloaden en bewaren kost minder ruimte.
- **Alleen het lettertype dat de app echt gebruikt.** Eén latin-lettertypebestand in plaats van tientallen bestanden met onder andere Cyrillische, Griekse en Vietnamese tekens.
- **Pdf's en Word-bestanden lezen blijft beschikbaar.** Op de webversie in de browser; in de Android-app leest de app de bestanden zelf.
- **Lichtere en snellere technische basis.** Een lichtere HTTPS-bibliotheek, één gedeelde HTTP-verbinding voor AI en minder tijdzone-code.
- **AI-fouten zijn duidelijker.** Groq-, Gemini- en OpenCode-fouten krijgen een Nederlandse uitleg met een volgende stap; Gemini-modellen en tool-calls werken beter.
- **Vloeiendere animaties.** Zware effecten zijn vervangen door vloeiendere varianten; in Instellingen kun je kiezen voor "Minder effecten".

### Opgelost

- **Synchronisatie stopt niet meer stil.** Een gedeeltelijk leesbare tokenopslag herstelt zichzelf, en als synchroniseren echt niet lukt krijg je één melding in plaats van urenlang stilte.
- **Geen 0-seconden-retries meer** bij Magister-snelheidslimieten; achtergrond-sync probeert het vaker en met een verstandige wachttijd.
- **Huiswerk-sync haalt alleen wat nodig is.** Nieuw huiswerk en bijlagen krijgen voorrang; een mislukte pagina gooit de rest niet meer weg.
- **Geen dubbele of verouderde AI-planningen** meer voor huiswerk dat al klaar is.
- **Diverse kleine fixes** aan agenda, cijfers, berichten, vrienden en de app-link.

