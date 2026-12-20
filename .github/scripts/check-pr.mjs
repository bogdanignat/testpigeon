#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

const FULL_HEX_SHA = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const CONTROL_CHAR = /[\x00-\x1f\x7f]/;
const RULES_DIR = 'rattle/rules';
const TESTS_DIR = 'rattle/tests';
const ALLOWED_RULES_EXTRAS = new Set([
  'src/spec.ts',
  'src/portable.ts',
  'native/linux-x64/core',
]);

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function fail(message) {
  console.error(message);
  process.exit(1);
}

// Acceptă doar căi relative UTF-8 valide, fără separatori ambigui, traversări sau caractere de control.
function isValidPath(filePath) {
  if (
    filePath.length === 0 ||
    filePath.startsWith('/') ||
    filePath.endsWith('/') ||
    filePath.includes('\\') ||
    CONTROL_CHAR.test(filePath)
  ) {
    return false;
  }

  for (const segment of filePath.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return false;
    }
  }

  return true;
}

// Folosește --no-renames și -z pentru a vedea ambele capete ale redenumirilor fără citarea căilor.
function listChangedFiles(baseSha, headSha) {
  let raw;
  try {
    raw = execFileSync(
      'git',
      ['diff', '--name-only', '-z', '--no-renames', `${baseSha}...${headSha}`, '--'],
      { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 },
    );
  } catch {
    fail('Eroare Git: diff-ul nu a putut fi calculat (commit lipsă, eroare Git sau lipsă de bază comună).');
  }

  if (raw.length === 0) {
    return [];
  }

  // Ieșirea -z trebuie să se încheie cu octetul NUL pentru fiecare cale raportată.
  if (raw[raw.length - 1] !== 0) {
    fail('Ieșire Git nevalidă: lista căilor modificate este trunchiată.');
  }

  const files = [];
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === 0) {
      let filePath;
      try {
        filePath = utf8Decoder.decode(raw.subarray(start, i));
      } catch {
        fail('Refuzat: lista de modificări conține o cale UTF-8 nevalidă.');
      }

      if (!isValidPath(filePath)) {
        fail('Refuzat: lista de modificări conține o cale nevalidă.');
      }

      files.push(filePath);
      start = i + 1;
    }
  }

  return files;
}

// Potrivește exact directorul cerut, inclusiv un fișier sau symlink cu numele directorului.
function matchesDirectory(filePath, dir) {
  return filePath === dir || filePath.startsWith(`${dir}/`);
}

function classifyPr(files) {
  let touchesRules = false;
  let touchesTests = false;
  let hasDisallowedForRules = false;

  for (const filePath of files) {
    const inRules = matchesDirectory(filePath, RULES_DIR);
    const inTests = matchesDirectory(filePath, TESTS_DIR);
    // Într-un PR de reguli sunt permise opțional doar fișierele .md și cele trei căi exacte de mai jos.
    const isAllowedExtra = filePath.endsWith('.md') || ALLOWED_RULES_EXTRAS.has(filePath);

    if (inRules) touchesRules = true;
    if (inTests) touchesTests = true;
    if (!inRules && !inTests && !isAllowedExtra) hasDisallowedForRules = true;
  }

  // PR obișnuit de implementare: nu atinge nici rattle/rules, nici rattle/tests.
  if (!touchesRules && !touchesTests) {
    return 'implementation';
  }

  // PR de reguli: trebuie să modifice AMBELE directoare, rattle/rules și rattle/tests.
  if (!touchesRules || !touchesTests) {
    fail(
      `Refuzat: modificările din ${RULES_DIR} și ${TESTS_DIR} trebuie să apară împreună într-un PR separat de reguli.`,
    );
  }

  // PR de reguli: nu permite alte fișiere de implementare (inclusiv prin redenumire între categorii).
  if (hasDisallowedForRules) {
    fail(
      `Refuzat: PR-ul de reguli poate modifica doar ${RULES_DIR}, ${TESTS_DIR}, fișiere .md, src/spec.ts, src/portable.ts și native/linux-x64/core.`,
    );
  }

  return 'rules';
}

const args = process.argv.slice(2);

// CLI-ul acceptă exact două argumente: BASE_SHA și HEAD_SHA.
if (args.length !== 2) {
  fail('Utilizare: check-pr.mjs BASE_SHA HEAD_SHA');
}

const [baseSha, headSha] = args;

// Verifică SHA-uri hex complete (SHA-1 de 40 sau SHA-256 de 64 de caractere).
if (!FULL_HEX_SHA.test(baseSha) || !FULL_HEX_SHA.test(headSha)) {
  fail('Refuzat: BASE_SHA și HEAD_SHA trebuie să fie SHA-uri hex complete (40 sau 64 de caractere).');
}

const files = listChangedFiles(baseSha, headSha);
console.log(classifyPr(files));
