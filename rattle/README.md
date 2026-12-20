# Cele 80 de reguli TestPigeon

Numărul de lângă fiecare regulă ajută la verificarea modificărilor.
În fiecare fișier, explicația în română e urmată de rezultatele posibile.
Prima opțiune corespunde valorii 0, a doua valorii 1 și așa mai departe.

- [1–5. Etape și dovezi](rules/01-etape-si-dovezi.rt)
- [6–10. Alegerea modelului](rules/02-alegerea-modelului.rt)
- [11–16. Pornire și reluare](rules/03-pornire-si-reluare.rt)
- [17–24. Coada și anularea](rules/04-coada-si-anularea.rt)
- [25–28. Evaluatori](rules/05-evaluatori.rt)
- [29–34. Rezultate și blocaje](rules/06-rezultate-si-blocaje.rt)
- [35–38. Verificarea lotului](rules/07-verificarea-lotului.rt)
- [39–43. Cereri și înregistrări](rules/08-cereri-si-inregistrari.rt)
- [44–52. Validare și istoric](rules/09-validare-si-istoric.rt)
- [53–64. Execuție și recuperare](rules/10-executie-si-recuperare.rt)
- [65–69. Istoric și evaluări](rules/11-istoric-si-evaluari.rt)
- [70–75. Lansarea cazurilor](rules/12-lansarea-cazurilor.rt)
- [76–80. Catalog și setări](rules/13-catalog-si-setari.rt)

## Unde rulează regulile

La `GET /automation?batchId=…`, workerul din [src/worker.rt](src/worker.rt) (cu
[src/streams.rt](src/streams.rt)) aplică regulile 26, 35–37 și 78 pentru evaluări, verdict și
blocaje și selectează pagina de eșecuri. Consola citește SQLite și compune răspunsul.
La instalări fără motor nativ, adaptorul portabil (prin [../src/streams.ts](../src/streams.ts))
scanează în TypeScript folosind răspunsurile exportate din aceleași reguli.
Verificări locale: `make compare` (după compilare), `pnpm check`, `make check-pr BASE=main`.

## Ce verifici într-un PR

Un PR de implementare lasă [regulile](rules/) și [testele de referință](tests/)
intacte. Schimbarea logicii cere acord explicit și un PR separat cu testele aferente.
Pentru istoricul modificărilor, folosește `git log -p -- rattle/rules`.

Numerele regulilor urmează ordinea mesajelor dintre aplicație și Rattle.
Nu schimba ordinea sau etichetele rezultatelor când lucrezi la cod.
