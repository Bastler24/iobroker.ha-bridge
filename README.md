# ioBroker.ha-bridge (ioBroker → Home Assistant)

Überträgt ausgewählte ioBroker-Datenpunkte per MQTT an Home Assistant. Die Entitäten legt Home Assistant selbst an (MQTT Discovery), du brauchst dort **kein YAML** und keine zusätzliche Integration.

Das Gegenstück zur HA-Integration „Sensor MQTT Bridge" (Home Assistant → ioBroker).

## Voraussetzungen

- Ein MQTT-Broker (z. B. Mosquitto), den **Home Assistant und ioBroker gemeinsam** nutzen.
- In Home Assistant ist die **MQTT-Integration** eingerichtet, MQTT Discovery ist aktiv (Standard, Präfix `homeassistant`).
- Node.js 18 oder neuer, js-controller 5 oder neuer.

## Installation

Auf dem ioBroker-Rechner (Linux, als Benutzer `iobroker`):

```bash
cd /opt/iobroker
# Ordner iobroker.ha-bridge nach /opt/iobroker/node_modules/ kopieren, dann:
cd node_modules/iobroker.ha-bridge
npm install --omit=dev
cd /opt/iobroker
iobroker upload ha-bridge
iobroker add ha-bridge
```

Alternativ aus einem Tarball: `npm pack` im Adapterordner, dann `iobroker url /pfad/iobroker.ha-bridge-0.1.0.tgz`.

## Einrichtung

1. Instanz öffnen und Broker-Host, Port sowie ggf. Benutzer/Passwort eintragen. Topic-Präfix, Discovery-Präfix und Gerätename kannst du bei den Standardwerten lassen.
2. Im Reiter **Objekte** beim gewünschten Datenpunkt ganz rechts auf das **Zahnrad** klicken.
3. Beim Eintrag **ha-bridge.0** „An Home Assistant senden" aktivieren und den Typ wählen.
4. Speichern. Die Entität erscheint sofort in Home Assistant unter **Einstellungen → Geräte & Dienste → MQTT**, im Gerät „ioBroker".

## Typen

| Typ | Verhalten |
|---|---|
| Sensor | Zahl oder Text, optional mit Einheit, Geräteklasse und State-Class |
| Binärsensor | `true/false`, `1/0`, `on/off` werden zu an/aus |
| Schalter | Wie Binärsensor, Schalten in HA schreibt `ack: false` zurück nach ioBroker |

Optionale Felder:

- **Name**: leer = Name des Datenpunkts.
- **Einheit**: leer = Einheit des Datenpunkts.
- **Geräteklasse / State-Class**: nur sinnvoll bei passenden Werten. Ungültige Geräteklassen lehnt Home Assistant ab (Eintrag im HA-Log).

## MQTT-Topics

```
<präfix>/<datenpunkt-id mit / statt .>/state     Wert
<präfix>/<datenpunkt-id mit / statt .>/set       Befehl (nur Schalter)
<präfix>/status                                  online / offline
<discovery-präfix>/<typ>/iobroker_ha_bridge_<n>/<id>/config
```

## Verhalten

- Gesendet wird bei jeder Wertänderung (auch ohne `ack`).
- Beim Aktivieren, beim Adapterstart, nach einer Wiederverbindung zum Broker und wenn Home Assistant neu startet, werden Discovery und aktuelle Werte erneut gesendet.
- Deaktivieren oder Löschen eines Datenpunkts entfernt die Entität in Home Assistant wieder.
- Beim Adapterstart werden Discovery-Einträge entfernt, die nicht mehr aktiviert sind (z. B. wenn du etwas bei gestopptem Adapter deaktiviert hast).
- Fällt der Adapter aus, markiert der Broker (Last Will) alle Entitäten als „nicht verfügbar".
- `null`-Werte werden nicht gesendet.
- Der Entity-ID in HA beginnt mit dem Gerätenamen, z. B. `sensor.ioBroker_wohnzimmer_temperatur`. Ändern kannst du sie in HA unter den Entitäts-Einstellungen.

## Hinweise

- Sensoren mit Einheit, Geräteklasse oder State-Class müssen **numerische** Werte liefern, sonst meldet Home Assistant einen Fehler.
- Mehrere Instanzen sind möglich, jede bekommt ein eigenes Gerät in HA.
