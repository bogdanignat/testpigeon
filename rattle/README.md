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

## Deciziile API din src/api.rt

Pe lângă cele 80 de reguli, [src/api.rt](src/api.rt) are 45 de funcții de decizie pentru consolă. Ele hotărăsc
gărzile HTTP pentru Host și Origin, verificarea formularelor, redirecționarea după fiecare formular, linkurile și căile
rapoartelor, intervalele de octeți ale filmelor, accesul public și gateway-ul LAN
([../console/access.ts](../console/access.ts), [../console/lan.ts](../console/lan.ts)) și filtrele istoricului.
În [../src/spec.ts](../src/spec.ts) fiecare are un nume `api_*` și o etichetă care începe cu `:`, de la `:A` la `:s`.
Pe fir, un cadru arată ca `:A1010` urmat de newline: eticheta, apoi câte o cifră 0 sau 1 pentru fiecare fapt.
Workerul le primește pe același canal ca regulile de bază. Un cadru `:` fără cifre, cu prea multe cifre, cu alt
caracter decât 0 și 1 sau cu o etichetă necunoscută oprește workerul cu codul 2.

## Export și comparare

`make export` compilează workerul și rescrie [../src/portable.ts](../src/portable.ts) cu răspunsurile tuturor celor
125 de funcții: 80 de reguli și 45 de decizii API. `make compare` verifică pe workerul reconstruit că toate cele 125 de
tabele sunt identice cu `src/portable.ts`.

[../test/api-decisions.test.ts](../test/api-decisions.test.ts) rulează în `pnpm test`. Pe Linux x86-64 compară Rattle cu
TypeScript pe fiecare combinație de intrări a celor 45 de decizii și verifică respingerea cadrelor `:` greșite. Apoi
pornește rutele consolei și ale rapoartelor pe porturi locale și le trimite cereri HTTP reale, la fel accesului și
celor două gateway-uri, și verifică filtrele istoricului pe o bază SQLite în memorie.

## Ce rămâne în TypeScript

Rattle primește doar fapte booleene și întoarce o etichetă. Restul rămâne în TypeScript:

- transportul HTTP și citirea antetelor (Host, Origin, Range, cookie, `x-midscene-client`);
- randarea HTML și CSS;
- citirile și scrierile SQLite;
- sistemul de fișiere, criptografia și semnăturile HMAC ale linkurilor de raport;
- Playwright și pornirea proceselor;
- [../console/mcp-client.ts](../console/mcp-client.ts), care nu cere nicio decizie de la `src/backend.ts`. Adaptorul MCP
  scrie doar JSON-RPC pe stdout, iar mesajul cu care pornește motorul ar strica fluxul.

## Ce verifici într-un PR

Un PR de implementare lasă [regulile](rules/) și [testele de referință](tests/)
intacte. Schimbarea logicii cere acord explicit și un PR separat cu testele aferente.
Pentru istoricul modificărilor, folosește `git log -p -- rattle/rules`.

Numerele regulilor urmează ordinea mesajelor dintre aplicație și Rattle.
Nu schimba ordinea sau etichetele rezultatelor când lucrezi la cod.
