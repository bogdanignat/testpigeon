import { rule } from '../src/backend.ts';
import { isLocalCase, LOCAL } from './local-cases.ts';
import { reportEndpoint } from './site.ts';
// HTTP side of the Midscene console. Pages and forms answer on 127.0.0.1; reports on 127.0.0.2, since a report is an
// active HTML page from a test run: it gets its own origin, a link signed for a minute and a CSP with no network.
// Every request must name the listening host (no DNS rebinding); a POST also needs the console's Origin and csrf token.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, constants, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as NodeStream from '@effect/platform-node/NodeStream';
import * as ByteSize from 'effect/ByteSize';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as HttpEffect from 'effect/http/HttpEffect';
import * as HttpIncomingMessage from 'effect/http/HttpIncomingMessage';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as UrlParams from 'effect/http/UrlParams';
import { automationResponse, automationToken, correctionToken } from './automation-api.ts';
import { ARCHIVE, placement } from './categories.ts';
import { eligibleModels, executionModel, isReviewModel } from './models.ts';
import { CASE_PATH, playwrightSpec } from './playwright-plan.ts';
import { openScreenshot, openVideo, runArtifacts, videos } from './screenshots.ts';
import { isEval, openStore, scenarioState, stageModel, type Placement, type Run, type Store } from './store.ts';
import { css } from './style.ts';
import { areas, releases } from './run-tags.ts';
import { kindOf, render, renderRerun, script, tabHref, TEST_URL, type View } from './views.ts';

export class ConsoleState extends Context.Service<
  ConsoleState,
  {
    readonly store: Store;
    readonly version?: string;
    /** Absolute state dir (MSQA_DIR). */
    readonly dir: string;
    readonly port: number;
    /** Random per start; every form carries it. */
    readonly csrf: string;
    /** Random per start; signs report links. */
    readonly key: Buffer;
    /** Absolute dirs a report may sit in. */
    readonly roots: string[];
    readonly cases: () => View['cases'];
    readonly models: string[];
    readonly targets: string[];
  }
>()('midscene/console/ConsoleState') {}

// The state dir, private to this user, its coordinator lock and the run store. The lock is SQLite's exclusive lock
// on a file of its own: the OS drops it when the process ends, however it ends, so a restart takes it again.
export function openState(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) throw new Error(`${dir} is not a directory this user owns`);
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  const lock = new DatabaseSync(join(dir, 'coordinator.lock'));
  try {
    lock.exec('begin exclusive');
  } catch (error) {
    lock.close();
    throw new Error(`another console coordinates ${dir}`, { cause: error });
  }
  try {
    const store = openStore(join(dir, 'history.sqlite'));
    return {
      store,
      close: () => {
        store.close();
        lock.close();
      },
    };
  } catch (error) {
    lock.close();
    throw error;
  }
}

// The report's open file, when it is an .html regular file Midscene wrote to a report dir under a root and nothing below
// the root is a symlink: directly in a root named report (`pnpm test`) or in <root>/<run>/report (console). HTML a test
// left elsewhere in its run dir is page content, not a report.
// O_NOFOLLOW keeps the last part from turning into one after the check; O_NONBLOCK keeps a FIFO from hanging the open.
export function openReport(roots: string[], report: string | undefined): number | undefined {
  const root = report && isAbsolute(report) ? roots.find((root) => {
    const parts = relative(root, report).split(sep);
    if (parts.includes('..')) return false;
    return basename(root) === 'report' ? parts.length === 1 : parts.length === 3 && parts[1] === 'report';
  }) : undefined;
  const facts = { present: !!report, absolute: !!report && isAbsolute(report), html: !!report && /\.html?$/i.test(report),
    in_root: !!root, real_match: true, regular: true };
  if (rule('api_report_path', facts) !== 'ok' || !report || !root) return undefined;
  try {
    if (rule('api_report_path', { ...facts, real_match: realpathSync(report) === join(realpathSync(root), relative(root, report)) }) !== 'ok') return undefined;
    const fd = openSync(report, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (rule('api_report_path', { ...facts, regular: fstatSync(fd).isFile() }) === 'ok') return fd;
    closeSync(fd);
  } catch {
    // Missing or unreadable: no report.
  }
  return undefined;
}

const LINK_TTL_MS = 60_000;
const signature = (key: Buffer, id: string, expires: number) => createHmac('sha256', key).update(`${id}\n${expires}`).digest();

export function reportLink(state: ConsoleState['Service'], id: string, now = Date.now()): string {
  const expires = now + LINK_TTL_MS;
  const sig = signature(state.key, id, expires).toString('hex');
  return `http://${reportEndpoint(state.port).host}/report/${encodeURIComponent(id)}?expires=${expires}&sig=${sig}`;
}

const validLink = (key: Buffer, id: string, url: URL) => {
  const expires = Number(url.searchParams.get('expires'));
  const sig = Buffer.from(url.searchParams.get('sig') ?? '', 'hex');
  const expected = signature(key, id, expires);
  return rule('api_report_link', { valid_expires: Number.isSafeInteger(expires), not_expired: Date.now() <= expires,
    sig_ok: sig.length === expected.length && timingSafeEqual(sig, expected) }) === 'allow';
};

// One run per case of the form, under an id derived from the form's requestId and the case: a resent form (double
// click, reload, back) queues nothing new. 32 hex chars also make a safe directory name.
export const runId = (requestId: string, casePath: string) =>
  createHash('sha256').update(`${requestId}\n${casePath}`).digest('hex').slice(0, 32);

const hash = (source: string) => createHash('sha256').update(source).digest('base64');
const CONSOLE_HEADERS = {
  'content-security-policy':
    `default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(css)}'; img-src 'self' data:; media-src 'self'; connect-src 'self'; ` +
    "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  // no-referrer makes browsers send Origin: null on HTML form POSTs, which the guard refuses
  'referrer-policy': 'same-origin',
  'cache-control': 'no-store',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

// A Midscene report is one HTML file with inline scripts, WebAssembly and localStorage; it may reach no network.
const REPORT_HEADERS = {
  ...CONSOLE_HEADERS,
  // the URL carries the signed link; no page it opens may see it
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; style-src 'unsafe-inline' blob:; " +
    "img-src data: blob:; font-src data:; media-src data: blob:; connect-src data: blob:; worker-src blob:; " +
    "form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
};

// One check for every request of a server, unknown paths included, before any handler reads state.
const guard = (hostOf: (port: number) => string, headers: Record<string, string>) =>
  HttpRouter.middleware(
    Effect.gen(function* () {
      const host = hostOf((yield* ConsoleState).port);
      const append = HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.setHeaders(response, headers)),
      );
      return (httpEffect) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          const { host: requestHost, origin } = request.headers;
          return rule('api_http_guard', { host_ok: requestHost === host, origin_ok: origin === `http://${host}`,
            origin_present: origin !== undefined, is_post: request.method === 'POST' }) === 'allow'
            ? Effect.andThen(append, httpEffect)
            : Effect.succeed(HttpServerResponse.text('Refuzat: Host sau Origin străin', { status: 403, headers }));
        });
    }),
    { global: true },
  );

// The guard has checked the Host, so the URL keeps it; the path is appended, never parsed as a URL of its own.
const urlOf = (request: HttpServerRequest.HttpServerRequest) => new URL(`http://${request.headers.host}${request.url}`);

// The saved model and review settings every page and rerun dialog shows; a case missing from caseReviews inherits, [] is off.
const policies = (store: Store) => ({
  defaultModel: store.defaultModel(), caseModels: store.caseModels(),
  autoReviewModels: store.autoReviewModels(), caseReviews: store.caseReviews(),
});

const { releaseOf } = releases();

const page = Effect.fnUntraced(function* (url: URL, message?: string, status = 200, run?: Run) {
  const state = yield* ConsoleState;
  const groups = state.store.groups();
  // Copies: the catalog's entries stay as the catalog gave them.
  const cases = state.cases().map((entry) => {
    const placement = groups.get(entry.path);
    return placement ? { ...entry, placement } : entry;
  });
  const { store } = state;
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const filters = Object.fromEntries(url.searchParams);
  const history = path === '/runs' ? store.listRuns(filters, cases, groups) : undefined;
  const archive = rule('api_archive_scope', { has_run: !!run, run_archived: !!run && store.isArchived(run.id),
    is_runs: !!history, filter_archive: filters.archive === '1' }) === 'archive';
  // /cases?case= is one case's whole history, archived runs included: a catalog case, or a path that only has runs left.
  const named = path === '/cases' ? url.searchParams.get('case') ?? undefined : undefined;
  const found = named === undefined ? undefined : store.scenario(named);
  const scenarioCheck = rule('api_page_scenario', { named: named !== undefined, has_runs: !!found && found.runs.length > 0,
    in_catalog: named !== undefined && cases.some((entry) => entry.path === named) });
  const scenario = scenarioCheck === 'ok' ? found : undefined;
  if (scenarioCheck === 'missing') {
    status = 404;
    message ??= 'Scenariul nu e în catalog și nu are rulări.';
  }
  const overview = ['/', '/dashboard', '/cases'].includes(path);
  const runs = scenario?.runs ?? history?.runs ?? (overview || path === '/guide' ? store.listCurrent() : run ? [run, ...store.reruns(run.id)] : []);
  const kind = kindOf({ url, runs });
  const view: View = {
    version: state.version, useless: store.useless(),
    url, runs, cases, models: state.models, targets: state.targets, csrf: state.csrf, history,
    totals: store.totals(kind), archivedTotals: archive ? store.totals(kind, true) : undefined,
    media: history?.media ?? (overview ? store.mediaMap(runs.map(entry => entry.id)) : undefined),
    reviews: history || run || scenario ? store.reviews(runs.map(entry => entry.id)) : undefined,
    scenario, scenarioSummaries: path === '/cases' && named === undefined ? store.scenarioSummaries() : undefined,
    archive, ...(history && !archive ? { ...store.archiveBatch(), activeBatches: store.activeBatches() } : {}),
    ...policies(store), releaseOf, areas: areas(),
    // Archived and off-page runs too: the stage a launch or rerun proposes is the one POST /runs computes.
    qualificationRuns: overview || history || run ? store.qualificationRuns() : undefined,
  };
  if (message !== undefined) view.message = message;
  if (path === '/guide') {
    const recent = store.listRuns({ video: '1' }, cases, groups);
    for (const candidate of recent.runs) {
      const films = videos(state.roots, candidate);
      if (!films.length) continue;
      view.guideFilm = { run: candidate, films };
      break;
    }
  }
  if (run) {
    Object.assign(view, runArtifacts(state.roots, run), { analyses: store.analyses(run.id) });
    view.videos = videos(state.roots, run);
  }
  return HttpServerResponse.text(render(view), { status, contentType: 'text/html; charset=utf-8' });
});

const list = (request: HttpServerRequest.HttpServerRequest, message: string, status: number, path = '/runs') =>
  page(new URL(path, urlOf(request)), message, status);

const show = Effect.gen(function* () {
  return yield* page(urlOf(yield* HttpServerRequest.HttpServerRequest));
});

const showRun = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id = '' } = yield* HttpRouter.params;
  const run = (yield* ConsoleState).store.get(id);
  // views.ts renders its own page for a missing run.
  return yield* page(urlOf(request), undefined, run ? 200 : 404, run);
});

const reportRedirect = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id = '' } = yield* HttpRouter.params;
  const fd = openReport(state.roots, state.store.get(id)?.report);
  if (fd === undefined) return yield* list(request, 'Rularea nu are raport de deschis', 404);
  closeSync(fd);
  return HttpServerResponse.redirect(reportLink(state, id), { status: 303 });
});

// The open file as the body; the read stream closes the fd when it ends.
const streamFile = (fd: number, contentType: string) =>
  HttpServerResponse.stream(NodeStream.fromReadable({ evaluate: () => createReadStream('', { fd }) }), {
    contentType,
    contentLength: fstatSync(fd).size,
  });

const serveReport = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id = '' } = yield* HttpRouter.params;
  if (!validLink(state.key, id, urlOf(request))) return HttpServerResponse.text('Linkul a expirat. Deschide raportul din nou din consolă.', { status: 403 });
  const fd = openReport(state.roots, state.store.get(id)?.report);
  if (fd === undefined) return HttpServerResponse.text('Raport inexistent', { status: 404 });
  return streamFile(fd, 'text/html; charset=utf-8');
});

// GET /runs/:id/screenshots/:file on the console host, behind the same guard as the run page.
const serveScreenshot = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const { id = '', file = '' } = yield* HttpRouter.params;
  const run = state.store.get(id);
  const shot = run && openScreenshot(state.roots, run, file);
  if (!shot) return HttpServerResponse.text('Captură inexistentă', { status: 404 });
  return streamFile(shot.fd, shot.contentType);
});

// Ignore unsupported units and multipart requests. A bad single byte range gets a 416.
function byteRange(header: string | undefined, size: number) {
  const match = header ? /^bytes=(\d*)-(\d*)$/i.exec(header) : null;
  const start = !match || (!match[1] && !match[2]) ? 0 : match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match?.[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  const range = rule('api_byte_range', { present: !!header, bytes_unit: !!header && /^bytes=/i.test(header),
    multi: !!header && header.includes(','), syntax: !!match, has_bound: !!match && !!(match[1] || match[2]),
    ordered: !!match && start <= end });
  return range === 'full' ? undefined : range === 'invalid' ? false : { start, end };
}

const serveVideo = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id = '', file = '' } = yield* HttpRouter.params;
  const run = state.store.get(id);
  const video = run && openVideo(state.roots, run, file);
  if (!video) return HttpServerResponse.text('Film inexistent', { status: 404 });
  const { fd, size, contentType } = video;
  const range = byteRange(request.headers.range, size);
  const headers: Record<string, string> = { 'accept-ranges': 'bytes' };
  if (range === false) {
    closeSync(fd);
    headers['content-range'] = `bytes */${size}`;
    return HttpServerResponse.empty({ status: 416, headers });
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`;
  return HttpServerResponse.stream(NodeStream.fromReadable({ evaluate: () => createReadStream('', { fd, start, end }) }), {
    status: range ? 206 : 200, headers, contentType, contentLength: end - start + 1,
  });
});

const showRerun = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const { id = '' } = yield* HttpRouter.params;
  const run = state.store.get(id);
  const check = rule('api_rerun_page', { exists: !!run, has_targets: state.targets.length > 0,
    queued: run?.status === 'queued', running: run?.status === 'running' });
  if (check === 'missing' || !run) return HttpServerResponse.text('Rulare inexistentă', { status: 404 });
  if (check === 'unavailable') return HttpServerResponse.text('Reluarea nu este disponibilă', { status: 409 });
  const fragment = renderRerun({
    url: urlOf(yield* HttpServerRequest.HttpServerRequest), runs: [run],
    cases: state.cases(), models: state.models, targets: state.targets, csrf: state.csrf, ...policies(state.store),
    qualificationRuns: state.store.qualificationRuns(),
  }, run);
  return HttpServerResponse.text(fragment, { contentType: 'text/html; charset=utf-8' });
});

// A form is under a hundred bytes per case; 256 KiB fits a selection of ~1000 cases and keeps a client from making the
// console buffer an unbounded body.
const MAX_BODY_BYTES = 256 * 1024;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Case = View['cases'][number];

// The checks of every console form after the guard's Host and Origin: urlencoded, size, csrf (or the token passed). A
// refusal comes back as the page at path to send; otherwise the readers of the form's fields.
const readForm = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest, path: string, token?: string) {
  const state = yield* ConsoleState;
  const pre = rule('api_form', {
    content_type: /^application\/x-www-form-urlencoded\s*(;|$)/i.test(request.headers['content-type'] ?? ''),
    size_ok: !(Number(request.headers['content-length']) > MAX_BODY_BYTES), parsed: true, token_ok: true,
  });
  if (pre === 'media_type') return yield* list(request, 'Cererea nu e un formular', 415, path);
  if (pre === 'too_large') return yield* list(request, 'Formularul e prea mare', 413, path);
  const form = yield* request.urlParamsBody.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
    Effect.catch(() => Effect.succeed(undefined)),
  );
  const csrf = Buffer.from(form ? (UrlParams.getAll(form, 'csrf').length === 1 ? UrlParams.getAll(form, 'csrf')[0] : '') : '');
  const expected = Buffer.from(token ?? state.csrf);
  const post = rule('api_form', { content_type: true, size_ok: true, parsed: !!form,
    token_ok: csrf.length === expected.length && timingSafeEqual(csrf, expected) });
  if (post === 'bad_body' || !form) return yield* list(request, 'Formularul nu se poate citi', 400, path);
  if (post === 'bad_csrf') return yield* list(request, 'Formularul a expirat. Trimite-l din nou.', 403, path);
  const all = (name: string) => UrlParams.getAll(form, name);
  const one = (name: string) => (all(name).length === 1 ? all(name)[0] : undefined);
  return { all, one, names: form.params.map(([name]) => name) };
});

const SUBMIT_FIELDS = new Set(['csrf', 'requestId', 'casePath', 'model', 'target', 'parentId', 'verifyDb', 'engine', 'playwrightAll', 'mode']);
const MODES = ['large', 'small', 'full', 'playwright'];

const inactive = (entry: Case, useless: Set<string>, groups: Map<string, Placement>) => {
  const state = rule('activity', { useless: useless.has(entry.path),
    archived: placement({ ...entry, placement: groups.get(entry.path) ?? entry.placement }).zone === ARCHIVE });
  return { ok: undefined, inactive: `${entry.path} este marcat inutil.`, archived: `${entry.path} este în Arhivă.` }[state];
};

// Why the case may not run or export as Playwright now, or undefined: only a deterministic case, active and outside the
// archive, whose Midscene stages passed on its current version. The caller has checked that the catalog has it valid.
const playwrightRefusal = (entry: Case, history: readonly Run[], useless: Set<string>, groups: Map<string, Placement>) => {
  const next = scenarioState(entry, history).next;
  const gate = rule('replay_gate', { visual: entry.playwright === false, deterministic: entry.playwright === true,
    useless: useless.has(entry.path), archived: placement({ ...entry, placement: groups.get(entry.path) ?? entry.placement }).zone === ARCHIVE,
    ready: next === 'playwright', complete: next === 'complete' });
  return { ok: undefined, visual: `${entry.path} este vizual: rulează doar cu Midscene.`,
    missing: `${entry.path} nu are test Playwright.`, useless: `${entry.path} este marcat inutil.`,
    archived: `${entry.path} este în Arhivă.`,
    early: `${entry.path} trece întâi etapele Midscene mare și mică pe versiunea curentă.` }[gate];
};

// POST /runs and POST /runs/:id/rerun: csrf, requestId, casePath (repeated), model, target ('' = Auto), parentId,
// verifyDb (true|false, once; absent: the parent's on a rerun, else true; browser runs only, evaluations get none).
// The server picks each case's model from the saved settings: model=auto takes them as they are, so a selection may mix
// models; an explicit id only confirms them and must be the model of every case. Reviewers come from the settings too.
// A case whose catalog entry says playwright (true or false) runs Midscene in stages: large until it passed on this
// version, small after, each with stageModel. engine=playwright (model=auto, the test target, verifyDb true) runs the
// deterministic plan of the cases named, or with playwrightAll=1 instead of casePath of every case ready for it.
// mode (console page only, once, model=auto, no engine, parent, rerun or playwrightAll) names the stage instead: large and
// full start over at large even after a pass, small needs a large pass on this version, playwright is engine=playwright.
// full (ținta de test, verifyDb=true) also freezes the chain the scheduler continues: the small model and whether Playwright follows.
// The MCP adapter (x-midscene-client: stdio) launches with its own token, which opens only POST /runs.
const submit = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id: rerunOf } = yield* HttpRouter.params;
  const mcp = rerunOf === undefined && request.headers['x-midscene-client'] === 'stdio';
  const form = yield* readForm(request, '/runs', mcp ? automationToken(state) : undefined);
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, one, names } = form;
  const requestId = one('requestId');
  const model = one('model');
  const target = one('target');
  const verifyDb = one('verifyDb');
  const mode = one('mode');
  // The run keeps large, small or full; mode=playwright is a plain engine=playwright run.
  const runMode = mode === 'full' || mode === 'large' || mode === 'small' ? mode : undefined;
  const playwright = one('engine') === 'playwright' || mode === 'playwright';
  const everyPlaywright = all('playwrightAll').length > 0;
  // The disabled form in views.ts is not a guard: with no target no run could ever start, Auto included.
  const base = rule('api_submit_base', {
    has_targets: state.targets.length > 0, fields_ok: !names.some((name) => !SUBMIT_FIELDS.has(name)),
    request_id_ok: !!requestId && REQUEST_ID.test(requestId), model_ok: !!model && (model === 'auto' || state.models.includes(model)),
    target_ok: target !== undefined && (target === '' || state.targets.includes(target)),
    verify_db_ok: !all('verifyDb').length || verifyDb === 'true' || verifyDb === 'false',
  });
  if (base === 'no_targets') return yield* list(request, 'Nu există nicio țintă de execuție, deci consola nu pornește rulări.', 409);
  if (base === 'fields') return yield* list(request, 'Cererea are un câmp necunoscut.', 400);
  if (base === 'request_id' || !requestId) return yield* list(request, 'Lipsește requestId. Reîncarcă pagina.', 400);
  if (base === 'model') return yield* list(request, 'Model necunoscut', 400);
  if (base === 'target') return yield* list(request, 'Țintă necunoscută', 400);
  if (base === 'verify_db') return yield* list(request, 'verifyDb acceptă doar true sau false, o singură dată', 400);
  if (all('mode').length) {
    const modeCheck = rule('api_mode', { adapter: fromAdapter(request), known: !!mode && MODES.includes(mode),
      engine: all('engine').length > 0, parent: all('parentId').length > 0, bulk: everyPlaywright, rerun: rerunOf !== undefined,
      auto: model === 'auto', full: mode === 'full', replay: mode === 'playwright', test: target === TEST_URL, db: verifyDb === 'true' });
    if (modeCheck === 'adapter') return yield* list(request, 'Modul se alege doar din pagina consolei.', 403);
    if (modeCheck === 'unknown') return yield* list(request, 'mode acceptă doar large, small, full sau playwright, o singură dată', 400);
    if (modeCheck === 'mixed') return yield* list(request, 'Un mod nu se amestecă cu engine, playwrightAll sau o reluare.', 400);
    if (modeCheck === 'model') return yield* list(request, 'Un mod alege singur modelul: model=auto.', 400);
    if (modeCheck === 'target') {
      return yield* list(request, 'full și playwright rulează doar pe ținta de test, cu verifyDb=true.', 400);
    }
  }
  const replayCheck = rule('api_replay', { engine_ok: !all('engine').length || one('engine') === 'playwright',
    bulk: everyPlaywright, one: one('playwrightAll') === '1', replay: playwright, named: all('casePath').length > 0,
    parent: all('parentId').length > 0, rerun: rerunOf !== undefined, auto: model === 'auto', test: target === TEST_URL });
  if (replayCheck === 'engine') return yield* list(request, 'engine acceptă doar playwright, o singură dată', 400);
  if (replayCheck === 'bulk') {
    return yield* list(request, 'playwrightAll=1 cere engine=playwright și ține locul cazurilor; nu se amestecă cu casePath sau cu o reluare.', 400);
  }
  if (replayCheck === 'target') return yield* list(request, 'Playwright rulează fără model (model=auto) și doar pe ținta de test.', 400);
  // This batch's own runs stay out of the stages: a resent form computes what the first send did, never the next stage.
  const history = state.store.qualificationRuns().filter((run) => run.batchId !== requestId);
  const useless = state.store.useless();
  const groups = state.store.groups();
  const catalog = new Map(state.cases().map((entry) => [entry.path, entry]));
  // Every ready case skips one whose Playwright run, a full chain's included, is active on this version: else the busy
  // check below would refuse the whole batch for one case.
  const pending = (entry: Case) => history.some((run) => run.engine === 'playwright' && run.casePath === entry.path &&
    run.hash === entry.hash && rule('busy', { queued: run.status === 'queued', running: run.status === 'running' }) === 'yes');
  const picked = everyPlaywright
    ? state.cases().filter((entry) => rule('bulk_replay', { local: isLocalCase(entry.path), valid: entry.error === undefined,
      ready: !playwrightRefusal(entry, history, useless, groups), pending: pending(entry) }) === 'yes')
    : [...new Set(all('casePath'))].map((path) => catalog.get(path));
  const casesCheck = rule('api_cases', { bulk: everyPlaywright, any: picked.length > 0,
    valid: picked.every((entry): entry is Case => entry !== undefined && entry.error === undefined) });
  if (casesCheck === 'empty_bulk') return yield* list(request, 'Niciun test Playwright nu e gata pe versiunea curentă a cazului.', 409);
  if (casesCheck === 'invalid') return yield* list(request, 'Caz necunoscut sau invalid', 400);
  const cases = picked as Case[];
  const local = cases.filter(entry => isLocalCase(entry.path));
  if (local.length && rule('local_request', { auto: model === 'auto', disabled: verifyDb === 'false',
    explicit: !!runMode, inactive: local.some(entry => inactive(entry, useless, groups)) }) === 'no') {
    return yield* list(request, 'Scenariile locale active rulează cu Playwright, fără model, cu baza izolată.', 409);
  }
  // An explicit mode runs only an active root case the catalog stages (playwright true or false); small also needs a large pass.
  let gateError: string | undefined;
  let early: Case | undefined;
  for (const entry of cases) {
    const gate = rule('api_launch_gate', { local: isLocalCase(entry.path), explicit: !!mode, small: mode === 'small',
      staged: entry.playwright !== undefined, root: CASE_PATH.test(entry.path),
      needs_large: mode === 'small' && scenarioState(entry, history).next === 'large', useless: useless.has(entry.path),
      archived: placement({ ...entry, placement: groups.get(entry.path) ?? entry.placement }).zone === ARCHIVE });
    if (gate === 'early') early ??= entry;
    else if (gate !== 'ok') gateError ??= gate === 'root' ? `${entry.path} nu e un scenariu de calificare din rădăcina cases/.` : inactive(entry, useless, groups);
  }
  const refusal = gateError
    ?? (playwright ? cases.filter(entry => !isLocalCase(entry.path)).map((entry) => playwrightRefusal(entry, history, useless, groups)).find(Boolean) : undefined)
    ?? (early && `${early.path} trece întâi etapa mare pe versiunea curentă.`);
  if (refusal) return yield* list(request, refusal, 409);
  const defaultModel = state.store.defaultModel();
  const caseModels = state.store.caseModels();
  const preferred = (entry: Case) => caseModels.get(entry.path) ?? defaultModel;
  // A case without a Midscene stage (playwright absent, or a Playwright run) keeps the model rules it had before stages.
  const stages = cases.map(entry => {
    const stage = rule('launch', { replay: playwright, staged: entry.playwright !== undefined,
      force_large: runMode === 'large', full: runMode === 'full', needs_large: scenarioState(entry, history).next === 'large' });
    return stage === 'none' ? undefined : stage;
  });
  const models = cases.map((entry, index) => {
    const stage = stages[index];
    return stage ? stageModel(stage, state.models, preferred(entry), { ...entry, placement: groups.get(entry.path) ?? entry.placement })
      : executionModel(entry.path, state.models, defaultModel, caseModels.get(entry.path));
  });
  const chains = runMode === 'full'
    ? cases.map((entry) => ({ smallModel: stageModel('small', state.models, preferred(entry)), playwright: entry.playwright === true }))
    : undefined;
  const availability = cases.map((entry, i) => rule('launch_model', {
    replay: playwright, auto: model === 'auto', matches: models[i] === model, local: isLocalCase(entry.path),
    offered: state.models.includes(models[i]), full: !!chains, small: !!chains && state.models.includes(chains[i].smallModel),
  }));
  if (availability.includes('mismatch')) return yield* list(request, 'Modelul ales nu e modelul din setările cazurilor. Reîncarcă pagina.', 400);
  const unavailable = cases[availability.indexOf('missing')];
  if (unavailable) return yield* list(request, `Modelul pentru ${unavailable.path} nu este disponibil. Modifică setările cazului.`, 409);

  const parentIds = all('parentId');
  if (rule('api_parent', { multiple: parentIds.length > 1, rerun: rerunOf !== undefined, supplied: parentIds.length === 1,
    same: parentIds[0] === rerunOf }) === 'ambiguous') return yield* list(request, 'Rularea de reluat e ambiguă', 400);
  const parentId = rerunOf ?? parentIds[0];
  let inheritedOff = false;
  if (parentId !== undefined) {
    const parent = state.store.get(parentId);
    if (!parent) return yield* list(request, 'Rularea de reluat nu există', 404);
    const check = rule('rerun', { same: cases.every(entry => entry.path === parent.casePath),
      previous_replay: parent.engine === 'playwright', replay: playwright, local: isLocalCase(parent.casePath) });
    if (check === 'case') return yield* list(request, 'O reluare rulează doar cazul rulării ei', 400);
    if (check === 'replay') return yield* list(request, 'O rulare Playwright se reia tot cu Playwright.', 400);
    inheritedOff = parent.verifyDb === false;
  }
  const verification = rule('verify', { explicit: verifyDb !== undefined, checked: verifyDb === 'true',
    inherited_off: inheritedOff, replay: playwright });
  const checkDb = verification === 'enabled';
  if (verification === 'refuse') return yield* list(request, 'Playwright verifică mereu baza de date: verifyDb=true.', 400);

  const queuedAt = new Date().toISOString();
  const runs = cases.map(
    (entry, index): Run => ({
      id: runId(requestId, entry.path),
      casePath: entry.path,
      title: entry.title,
      status: 'queued',
      queuedAt,
      ...(rule('driver', { local_case: isLocalCase(entry.path), local_target: false, replay: playwright }) !== 'model' ? { engine: 'playwright' as const } : { model: models[index] }),
      ...(stages[index] ? { stage: stages[index] } : {}),
      // The case as it is now, not as it was when the parent ran.
      hash: entry.hash,
      batchId: requestId,
      ...(isLocalCase(entry.path) ? { target: LOCAL } : target ? { target } : {}),
      ...(parentId ? { parentId } : {}),
      ...(isEval(entry.path) ? {} : { verifyDb: checkDb }),
      ...(runMode ? { mode: runMode } : {}),
      ...(chains ? { chain: chains[index] } : {}),
    }),
  );
  // The same requestId with other choices (model, verifyDb, target, parent, cases, engine, stage, mode, chain) is another
  // request under a used key: refuse it before queueing any of it. A run left on Auto gets its target when claimed, so Auto
  // matches any stored target. A browser run stored before verifyDb existed checked the database: it counts as true. A staged
  // or Playwright run also keys on the case version its stage was computed for. The runs a full chain added later to the
  // batch (continuedFrom) are not the form's.
  const sent = state.store.batch(requestId).filter((run) => run.continuedFrom === undefined);
  const byId = new Map(sent.map((run) => [run.id, run]));
  const identical = sent.length === runs.length && runs.every((run) => {
    const stored = byId.get(run.id);
    return !!stored && rule('same_request', { model: stored.model === run.model, parent: stored.parentId === run.parentId,
      auto: run.target === undefined, target: stored.target === run.target, eval: isEval(run.casePath),
      db: (stored.verifyDb ?? true) === run.verifyDb, engine: stored.engine === run.engine, stage: stored.stage === run.stage,
      versioned: (run.engine ?? run.stage) !== undefined, hash: stored.hash === run.hash, mode: stored.mode === run.mode,
      chain: stored.chain?.smallModel === run.chain?.smallModel && stored.chain?.playwright === run.chain?.playwright }) === 'yes';
  });
  const retry = rule('api_retry', { sent: sent.length > 0, same_size: sent.length === runs.length, identical });
  if (retry === 'reject') return yield* list(request, 'Formularul a fost trimis deja cu alte alegeri. Reîncarcă pagina.', 409);
  if (retry === 'enqueue') {
    // A full chain, its continued runs included, runs alone on its case: nothing else starts while one of them is active.
    const busy = runs.find((run) => history.some((other) => rule('api_conflict', { same: other.casePath === run.casePath,
      queued: other.status === 'queued', running: other.status === 'running', full: run.mode === 'full',
      active_full: other.mode === 'full' }) === 'yes'));
    if (busy) return yield* list(request, `${busy.casePath} are deja o rulare în coadă sau în lucru, iar un lanț full nu se suprapune cu alta.`, 409);
    // enqueue freezes these reviewers on each browser run; one that is no longer available stops the whole form here.
    const rules = state.store.caseReviews();
    const global = state.store.autoReviewModels();
    const stale = runs.find((run) => rule('api_stale', { eval: isEval(run.casePath), local: isLocalCase(run.casePath),
      custom: rules.has(run.casePath), available: (rules.get(run.casePath) ?? global).every(isReviewModel) }) === 'yes');
    if (stale) {
      const at = rules.has(stale.casePath) ? '/settings?case=' + encodeURIComponent(stale.casePath) : '/settings';
      return yield* list(request, 'Un model de verificare nu mai este disponibil. Alege din nou verificatorii.', 409, at);
    }
    state.store.enqueue(runs);
  }
  // A full chain goes on past its first run: one case opens its scenario page, several the run list.
  const back = {
    case_page: '/cases?case=' + encodeURIComponent(runs[0].casePath), run_page: `/runs/${runs[0].id}`,
    runs_browser: tabHref('/runs', false), runs_eval: tabHref('/runs', true),
  }[rule('api_submit_redirect', { full: runMode === 'full', single: runs.length === 1, all_eval: runs.every((run) => isEval(run.casePath)) })];
  return HttpServerResponse.redirect(back, { status: 303 });
});

const unblock = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* readForm(request, '/runs');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const target = form.one('target');
  const id = form.one('runId');
  const check = rule('api_unblock', { present: !!target, local: target === LOCAL, known: !!target && state.targets.includes(target),
    scoped: form.all('runId').length > 0, run: !!id });
  if (check === 'target') return yield* list(request, 'Țintă necunoscută', 400);
  if (check === 'run') return yield* list(request, 'Rulare invalidă', 400);
  state.store.unblock(target!, id);
  return HttpServerResponse.redirect('/runs', { status: 303 });
});

// POST /runs/archive: csrf, archiveKey. Archives the finished runs the page counted; a set that changed since (a double
// click, a run that finished meanwhile) gets a 409 and nothing archived.
const archive = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* readForm(request, '/runs');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const key = form.one('archiveKey');
  const validKey = !!key && /^[0-9a-f]{64}$/.test(key);
  if (rule('api_archive', { valid_key: validKey, archived: true }) === 'bad_key') return yield* list(request, 'Cheie de arhivare lipsă sau invalidă. Reîncarcă pagina.', 400);
  const archived = Boolean(state.store.archive(key!));
  if (rule('api_archive', { valid_key: true, archived }) === 'changed') return yield* list(request, 'Rulările terminate s-au schimbat între timp. Reîncarcă pagina și arhivează din nou.', 409);
  return HttpServerResponse.redirect('/runs?archive=1', { status: 303 });
});

// POST /runs/cancel: csrf, batchId. Takes the batch's queued runs out of the queue and stops the one running.
const cancel = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* readForm(request, '/runs');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const batch = form.one('batchId');
  if (rule('api_cancel', { has_batch: !!batch, cancelled: true }) === 'missing') return yield* list(request, 'Lot lipsă sau invalid. Reîncarcă pagina.', 400);
  const cancelled = Boolean(state.store.cancel(batch!));
  if (rule('api_cancel', { has_batch: true, cancelled }) === 'finished') return yield* list(request, 'Lotul s-a terminat sau e deja anulat.', 409);
  return HttpServerResponse.redirect('/runs', { status: 303 });
});

const REVIEW_FIELDS = new Set(['csrf', 'runId', 'model', 'detail', 'archive']);

// POST /runs/review: csrf, runId (repeated, 1-50), model (repeated, 1-3), detail=1 (from one run's page), archive=1.
// Only records the request: no worker starts here, and the client sends no verdict, text or agent.
const review = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const refuse = (message: string) => list(request, message, 400);
  const form = yield* readForm(request, '/runs');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, one, names } = form;
  const ids = [...new Set(all('runId'))];
  const models = [...new Set(all('model'))];
  const detail = one('detail') === '1';
  const check = rule('api_review', { fields_ok: !names.some((name) => !REVIEW_FIELDS.has(name)),
    count_ok: ids.length > 0 && ids.length <= 50, any_model: models.length > 0, known_models: models.every(isReviewModel),
    flags_ok: !['detail', 'archive'].some((name) => all(name).length > 0 && one(name) !== '1'), detail, single: ids.length === 1 });
  if (check !== 'ok') {
    return yield* refuse({
      fields: 'Cererea de verificare are un câmp necunoscut.', count: 'Alege între 1 și 50 de rulări pentru verificare.',
      empty: 'Alege cel puțin un model pentru verificare.', unknown: 'Model necunoscut. Alege un model din listă.',
      flags: 'detail și archive acceptă doar valoarea 1, o singură dată', detail: 'Pe această pagină poți verifica doar rularea deschisă.',
    }[check]);
  }
  if (!state.store.requestReviews(ids, models)) {
    return yield* list(request, 'Nicio verificare nouă. Alege teste în browser deja încheiate și modele care nu le-au verificat încă.', 409);
  }
  const back = { detail: `/runs/${encodeURIComponent(ids[0])}`, archive: '/runs?archive=1', runs: '/runs' }[
    rule('api_review_redirect', { detail, archive: !!one('archive') })];
  return HttpServerResponse.redirect(back, { status: 303 });
});

// Settings change only from the console page: a request from the MCP adapter, which names itself in this header, is refused.
const fromAdapter = (request: HttpServerRequest.HttpServerRequest) => request.headers['x-midscene-client'] !== undefined;
const ADAPTER_REFUSED = 'Setările se schimbă doar din pagina consolei.';

// Mode on sends 1..N distinct available reviewers; any other mode sends none.
const reviewersError = (mode: string, models: readonly string[]) => ({
  ok: undefined, off: 'Verificatorii se aleg doar cu ON.', empty: 'ON cere cel puțin un verificator.',
  duplicate: 'Model trimis de două ori.', unknown: 'Model necunoscut. Alege un model din listă.',
}[rule('api_reviewers', { on: mode === 'on', any: models.length > 0, distinct: new Set(models).size === models.length,
  available: models.every(isReviewModel) })]);

const SETTINGS_FIELDS = new Set(['csrf', 'intent', 'runModel', 'mode', 'model']);

// POST /settings: csrf, intent=auto-review, runModel ('' = automatic, absent keeps the saved one), mode=on|off (absent:
// on when a model is sent), model (repeated, the reviewers of on). Run model and reviewers are saved together.
const settings = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (rule('api_global_settings', { adapter: fromAdapter(request), fields_ok: true, intent_ok: true, mode_ok: true, reviewers_ok: true,
    has_model: false, eligible: true }) === 'adapter') return yield* list(request, ADAPTER_REFUSED, 403, '/settings');
  const refuse = (message: string) => list(request, message, 400, '/settings');
  const form = yield* readForm(request, '/settings');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, one, names } = form;
  const fieldsOk = !names.some((name) => !SETTINGS_FIELDS.has(name)) && !['intent', 'runModel', 'mode'].some((name) => all(name).length > 1);
  const intentOk = one('intent') === 'auto-review';
  const models = all('model');
  const mode = one('mode') ?? (models.length ? 'on' : 'off');
  const modeOk = mode === 'on' || mode === 'off';
  // Safe for any mode: reviewersError only accepts reviewers with on.
  const wrong = reviewersError(mode, models);
  // The global model reaches every browser case without its own: it must run the native ones (any path outside
  // cases/e2e/ and cases/eval/ gets their list); cases/e2e/ may refuse it.
  const runModel = one('runModel');
  const check = rule('api_global_settings', { adapter: false, fields_ok: fieldsOk, intent_ok: intentOk, mode_ok: modeOk,
    reviewers_ok: !wrong, has_model: !!runModel, eligible: !!runModel && eligibleModels('cases/', state.models).includes(runModel) });
  if (check !== 'ok') {
    return yield* refuse({
      adapter: ADAPTER_REFUSED, fields: 'Setările au un câmp necunoscut sau trimis de două ori.', intent: 'Setare necunoscută.',
      mode: 'Alege ON sau OFF.', reviewers: wrong!, model: 'Modelul global trebuie să poată rula testele în browser.',
    }[check]);
  }
  state.store.setDefaults(runModel === undefined ? state.store.defaultModel() : runModel || undefined, mode === 'on' ? models : []);
  return HttpServerResponse.redirect('/settings?saved=1', { status: 303 });
});

const CASE_FIELDS = new Set(['csrf', 'intent', 'casePath', 'runModel', 'mode', 'model', 'back']);
const CASE_MODES = ['on', 'off', 'inherit', 'keep'];
// A page of the cases list; never another path or origin.
const BACK = /^\/cases(?:\?[!-~]*)?$/;

// POST /settings/case-review: csrf, intent=case-review, casePath (repeated), runModel (absent keeps each case's, ''
// inherits the global one, an id requires it), mode=on|off|inherit|keep (keep: each case's reviewers stay), model
// (repeated, the reviewers of on), back (optional). One write for the whole selection, or none. A case gone from the
// catalog may only have its saved settings reset.
const caseReview = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (rule('api_case_review_form', { adapter: fromAdapter(request), fields_ok: true, intent_ok: true, mode_ok: true, reviewers_ok: true,
    back_ok: true, any_path: true }) === 'adapter') return yield* list(request, ADAPTER_REFUSED, 403, '/settings');
  const form = yield* readForm(request, '/settings');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, one, names } = form;
  const paths = [...new Set(all('casePath'))];
  const at = paths.length === 1 ? '/settings?case=' + encodeURIComponent(paths[0]) : '/settings';
  const refuse = (message: string) => list(request, message, 400, at);
  const mode = one('mode') ?? '';
  const models = all('model');
  const wrong = reviewersError(mode, models);
  const back = one('back');
  const check = rule('api_case_review_form', { adapter: false,
    fields_ok: !names.some((name) => !CASE_FIELDS.has(name)) && !['intent', 'runModel', 'mode', 'back'].some((name) => all(name).length > 1),
    intent_ok: one('intent') === 'case-review', mode_ok: CASE_MODES.includes(mode), reviewers_ok: !wrong,
    back_ok: back === undefined || BACK.test(back), any_path: paths.length > 0 });
  if (check !== 'ok') {
    return yield* refuse({
      adapter: ADAPTER_REFUSED, fields: 'Regulă invalidă.', mode: 'Alege ON, OFF, moștenit sau păstrat.', reviewers: wrong!,
      back: 'Pagina de întoarcere nu e din consolă.', empty: 'Alege un test în browser.',
    }[check]);
  }
  const runModel = one('runModel');
  const valid = new Set(state.cases().filter((entry) => !entry.error).map((entry) => entry.path));
  const saved = new Set([...state.store.caseModels().keys(), ...state.store.caseReviews().keys()]);
  for (const path of paths) {
    const setting = rule('api_setting', { local: isLocalCase(path), eval: isEval(path), valid: valid.has(path), saved: saved.has(path),
      model: !!runModel, inherit: mode === 'inherit', keep: mode === 'keep',
      eligible: !!runModel && eligibleModels(path, state.models).includes(runModel) });
    if (setting !== 'ok') {
      return yield* refuse({
        local: 'Scenariile locale rulează fără model.', eval: 'Evaluările rulează doar cu modelul lor, fără verificare.',
        invalid: 'Test inexistent sau invalid.', model: `Modelul ${runModel} nu poate rula ${path}.`,
      }[setting]);
    }
  }
  state.store.setPolicies(paths, {
    runModel: runModel === undefined ? undefined : runModel || null,
    reviews: mode === 'on' ? models : mode === 'off' ? [] : mode === 'inherit' ? null : undefined,
  });
  const done = { back: back!, case_saved: at + '&saved=1', settings_saved: '/settings?saved=1' }[rule('api_case_review_redirect', {
    has_back: back !== undefined, single: paths.length === 1, valid_first: paths.length > 0 && valid.has(paths[0]) })];
  return HttpServerResponse.redirect(done, { status: 303 });
});

// GET /automation: the read API of the local MCP adapter. Without its header the path answers like an unknown one.
const automation = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (rule('api_automation_request', { is_stdio: request.headers['x-midscene-client'] === 'stdio', has_batch: false, valid_offset: true,
    valid_batch_id: true }) === 'deny') return HttpServerResponse.empty({ status: 404 });
  return automationResponse(yield* ConsoleState, urlOf(request));
});

// 1-64 characters after trim, none of them a control character.
const LABEL = /^\P{Cc}{1,64}$/u;

// POST /cases/group: csrf, casePath (repeated), zone, group (optional), reset=1. Moves the cases to the zone and group,
// or back to the catalog's place with reset; it writes only case_groups and never queues a run.
const regroup = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const refuse = (message: string) => list(request, message, 400, '/cases');
  const form = yield* readForm(request, '/cases');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const { all, one } = form;

  const known = new Set(state.cases().map((entry) => entry.path));
  const paths = [...new Set(all('casePath'))];
  const reset = one('reset');
  const zone = one('zone')?.trim() ?? '';
  const group = one('group')?.trim() ?? '';
  const check = rule('api_group', { paths: paths.length > 0 && paths.every((path) => known.has(path)),
    unique: !['zone', 'group', 'reset'].some((name) => all(name).length > 1), reset_field: reset !== undefined, reset: reset === '1',
    zone: LABEL.test(zone), group: group === '' || LABEL.test(group) });
  if (check === 'reset') state.store.setGroups(paths, null);
  else if (check === 'save') state.store.setGroups(paths, { zone, group });
  else {
    return yield* refuse({
      paths: 'Caz necunoscut', duplicate: 'Câmp trimis de două ori', invalid: 'reset acceptă doar 1',
      zone: 'Categoria are 1-64 caractere, fără caractere de control',
      group: 'Subcategoria are cel mult 64 de caractere, fără caractere de control',
    }[check]);
  }
  return HttpServerResponse.redirect(tabHref('/cases', paths.every(isEval)), { status: 303 });
});

const CORRECTION_FIELDS = ['csrf', 'casePath', 'hash', 'author', 'body'];

// POST /cases/correction: csrf, casePath, hash, author, body, each exactly once. Appends a note to the case's current
// YAML revision: a hash other than the catalog's is a page read before the file changed (409). The console page sends its
// csrf; the MCP adapter (x-midscene-client: stdio) only its correction token; any other client header is refused.
const correct = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const client = request.headers['x-midscene-client'];
  const gate = rule('api_correction_gate', { has_client: client !== undefined, is_stdio: client === 'stdio', fields_ok: true });
  if (gate === 'bad_client') return yield* list(request, 'Corecțiile se scriu doar din pagina consolei sau din adaptorul MCP.', 403, '/cases');
  const form = yield* readForm(request, '/cases', gate === 'stdio' ? correctionToken(state) : undefined);
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const [path = '', hash = '', author = '', body = ''] = CORRECTION_FIELDS.slice(1).map((name) => form.one(name));
  const entry = state.cases().find((candidate) => candidate.path === path);
  const back = tabHref('/cases?case=' + encodeURIComponent(path), isEval(path));
  const refuse = (message: string, status = 400) => list(request, message, status, entry ? back : '/cases');
  const fieldsOk = form.names.length === CORRECTION_FIELDS.length && !CORRECTION_FIELDS.some((name) => form.one(name) === undefined);
  if (rule('api_correction_gate', { has_client: client !== undefined, is_stdio: client === 'stdio', fields_ok: fieldsOk }) === 'bad_fields') {
    return yield* refuse('Corecția are un câmp lipsă, necunoscut sau trimis de două ori.');
  }
  const check = rule('api_correction', { known: !!entry, author: !!author.trim() && author.trim().length <= 100,
    body: !!body.trim() && body.trim().length <= 1200, current: !!entry && hash === entry.hash && /^[0-9a-f]{64}$/.test(hash),
    valid: !!entry && !entry.error });
  if (check === 'hash') return yield* refuse('Cazul s-a schimbat de când l-ai citit. Recitește-l și scrie corecția din nou.', 409);
  if (check !== 'ok') {
    return yield* refuse({
      path: 'Caz necunoscut', author: 'Autorul are 1-100 caractere.', body: 'Corecția are 1-1200 caractere.',
      yaml: 'Cazul nu are YAML valid. Repară fișierul înainte de corecție.',
    }[check]);
  }
  state.store.addCorrection(path, hash, author.trim(), body.trim());
  return HttpServerResponse.redirect(back, { status: 303 });
});

const triage = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* readForm(request, '/cases');
  if (HttpServerResponse.isHttpServerResponse(form)) return form;
  const path = form.one('casePath');
  const status = form.one('status');
  const id = form.one('runId');
  const decision = rule('api_triage', { known: !!path && state.cases().some(entry => entry.path === path), useless: status === 'useless',
    active: status === 'active', linked: form.all('runId').length > 0, matches: !!id && state.store.get(id)?.casePath === path });
  if (decision === 'reject') return yield* list(request, 'Caz sau stare invalidă', 400, '/cases');
  state.store.setUseless(path!, decision === 'useless');
  const back = {
    run_detail: `/runs/${encodeURIComponent(id!)}`,
    useless_browser: tabHref('/cases?useless=1', false), useless_eval: tabHref('/cases?useless=1', true),
    cases_browser: tabHref('/cases', false), cases_eval: tabHref('/cases', true),
  }[rule('api_triage_redirect', { has_run: !!id, active: decision === 'active', is_eval: isEval(path!) })];
  return HttpServerResponse.redirect(back, { status: 303 });
});

// GET /cases/playwright?case=: the case's deterministic plan as a spec file to download, only while it may run as Playwright.
const exportPlaywright = Effect.gen(function* () {
  const state = yield* ConsoleState;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const path = urlOf(request).searchParams.get('case') ?? '';
  const entry = state.cases().find((candidate) => candidate.path === path && candidate.error === undefined);
  const refusal = entry ? playwrightRefusal(entry, state.store.qualificationRuns(), state.store.useless(), state.store.groups()) : undefined;
  const check = rule('api_export_playwright', { found: !!entry, refused: !!refusal });
  if (check === 'missing' || !entry) return yield* list(request, 'Caz necunoscut sau invalid', 404, '/cases');
  if (check === 'refused') return yield* list(request, refusal!, 409, '/cases');
  const file = basename(path).replace(/\.ya?ml$/, '').replace(/[^\w.-]/g, '_') + '.spec.ts';
  return HttpServerResponse.text(playwrightSpec(path, entry.hash), {
    contentType: 'text/plain; charset=utf-8',
    headers: { 'content-disposition': `attachment; filename="${file}"` },
  });
});

export const consoleRoutes = HttpRouter.addAll([
  HttpRouter.route('GET', '/', show),
  HttpRouter.route('GET', '/dashboard', show),
  HttpRouter.route('GET', '/guide', show),
  HttpRouter.route('GET', '/runs/:id/videos/:file', serveVideo),
  HttpRouter.route('GET', '/runs/:id/rerun', showRerun),
  HttpRouter.route('GET', '/runs', show),
  HttpRouter.route('GET', '/cases', show),
  HttpRouter.route('GET', '/cases/playwright', exportPlaywright),
  HttpRouter.route('GET', '/settings', show),
  HttpRouter.route('POST', '/settings', settings),
  HttpRouter.route('POST', '/settings/case-review', caseReview),
  HttpRouter.route('GET', '/automation', automation),
  HttpRouter.route('POST', '/cases/group', regroup),
  HttpRouter.route('POST', '/cases/correction', correct),
  HttpRouter.route('POST', '/cases/triage', triage),
  HttpRouter.route('GET', '/runs/:id', showRun),
  HttpRouter.route('GET', '/runs/:id/report', reportRedirect),
  HttpRouter.route('GET', '/runs/:id/screenshots/:file', serveScreenshot),
  HttpRouter.route('POST', '/runs', submit),
  HttpRouter.route('POST', '/runs/unblock', unblock),
  HttpRouter.route('POST', '/runs/archive', archive),
  HttpRouter.route('POST', '/runs/cancel', cancel),
  HttpRouter.route('POST', '/runs/review', review),
  HttpRouter.route('POST', '/runs/:id/rerun', submit),
]).pipe(Layer.provide(guard((port) => `127.0.0.1:${port}`, CONSOLE_HEADERS)));

export const reportRoutes = HttpRouter.add('GET', '/report/:id', serveReport).pipe(
  Layer.provide(guard((port) => reportEndpoint(port).host, REPORT_HEADERS)),
);
