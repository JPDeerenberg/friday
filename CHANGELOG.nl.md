# Changelog

Deze changelog is voor leerlingen geschreven. Nieuwe versies staan bovenaan.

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
