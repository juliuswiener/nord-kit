
## Commands

- Alle Tests: `npm test` (faehrt `node --test` ohne Argumente — findet den Baum selbst
  ueber die Namensmuster `main_test.ts`/`handlers_test.ts`; Verzeichnisargumente
  scheitern auf Node 26). Nicht `node --test` direkt: ein Node ohne TypeScript findet
  dann null Tests und meldet gruen.
- Ein einzelner: `node --test 'atoms/<kategorie>/<name>/main_test.ts'`

Ein neues Atom: `mkdir -p atoms/<kategorie> && cp -r atoms/_template/example atoms/<kategorie>/<name>`
Ein neues Feature: `cp -r features/_template features/<name>`

**Kein Build-Schritt.** Node ab 22.18 fuehrt TypeScript direkt aus; Importe tragen deshalb die
echte Endung (`from "./main.ts"`), nicht `.js`. Importe sind **relativ** — keine Aliase,
keine `paths` in einer tsconfig: der Schichtenwaechter loest relative Pfade aus, Aliase
nicht.
