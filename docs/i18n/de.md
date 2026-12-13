# Qubitcent v0.1 auf Deutsch

> Translation pending payment terminology review. [English reference](../../README.md).

[Weitere Sprachen](README.md) · [Englische Projektdokumentation](../../README.md)

Qubitcent ist die TypeScript-Referenzimplementierung eines Zahlungsprotokolls mit zwei Post-Quanten-Signaturen. Jede Zahlung erfordert ML-DSA-65 und SLH-DSA-SHA2-192s. Software, Schlüsselaufbewahrung und Vertraulichkeit der Übertragung müssen gesondert geprüft werden.

[Diskutieren Sie Ihre Ideen zu Qubitcent auf Bitcointalk](https://bitcointalk.org/index.php?topic=5602770.0) (auf Englisch). Das Forum ist öffentlich. Veröffentlichen Sie dort keine vertraulichen Daten oder Sicherheitsmeldungen.

## Projektstand

- **Jetzt verfügbar** ist ein lokales Forschungsnetz mit vier Validatoren und simulierten Guthaben.
- **In Vorbereitung** ist das öffentliche Testnetz. Vor der Freigabe sollen die Genesis-Datei, unabhängige Zugangspunkte und die Regeln zum Zurücksetzen veröffentlicht werden.
- **Zurückgestellt** ist das Hauptnetz. Voraussetzung sind unabhängige Betreiber, eine signierte Erstverteilung, Wiederherstellungsübungen und eine externe Prüfung.

Es gibt keinen öffentlichen Verkauf. tQC haben keinen Geldwert. Senden Sie niemals echtes Geld und geben Sie weder private Schlüssel noch Wiederherstellungsdaten weiter. Verwenden Sie keine Schlüssel aus Produktivsystemen.

## Lokal starten

Verwenden Sie eine frische Arbeitskopie, Node.js 24 und OpenSSL 3.5. Führen Sie im Stammverzeichnis des Repositorys folgende Befehle aus.

```sh
npm ci
npm run check:public-files
npm run typecheck
npm run vectors
npm test
npm run devnet:init
npm run devnet:start
```

Starten Sie in einem zweiten Terminal im selben Verzeichnis `npm run web:dev` und öffnen Sie die angezeigte lokale Adresse. Mit `Ctrl+C` beenden Sie die Prozesse. Die Testschlüssel unter `devnet/wallets/` liegen im Klartext vor. Veröffentlichen Sie diese Dateien nie und verwenden Sie die Schlüssel ausschließlich für diesen lokalen Test.

## Ergebnisse einordnen

Zur endgültigen Bestätigung eines Blocks müssen mehr als zwei Drittel der Stimmkraft denselben Block signieren. Bei 64 gleich gewichteten Validatoren sind 43 Stimmen nötig. Ein Betreiber kann mehrere Schlüssel kontrollieren. Messungen auf einem Mac belegen daher keine Unabhängigkeit der Betreiber.

In zwei lokalen Durchläufen auf einem Mac mit 64 Validatorprozessen wurden jeweils 32 Testtransaktionen bestätigt. In jedem Durchlauf stimmten 640 Blockeinträge über zehn Höhen überein. Die Messungen erlauben keine Prognose für ein öffentliches Netz.

## Weiterführende Dokumente auf Englisch

[Protokoll](../../PROTOCOL.md) · [Beobachter mit Lesezugriff](../observer.md) · [Netzwerksicherheit](../network-security.md) · [Startkriterien](../genesis-mainnet.md) · [Sicherheitsproblem vertraulich melden](../../SECURITY.md)
