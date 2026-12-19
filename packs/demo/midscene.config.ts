import { defineFileSetup, defineProjectSetup, defineTestProject } from '@midscene/test/config';
import type { NodeDefinition } from '@midscene/test';
import { chromium, type Browser, type Page } from 'playwright';
import { backend } from '../../src/backend.ts';
import type { LocalCase } from '../../console/local-cases.ts';

export const localTests: LocalCase[] = [{
  slug: 'console',
  title: 'Consola afișează motorul activ și deschide lista de cazuri',
  async run(page, step) {
    await step('Deschide consola locală', async () => {
      const port = Number(process.env.MSQA_PORT ?? 7427);
      const response = await page.goto(`http://127.0.0.1:${port}/runs`);
      if (response?.status() !== 200) throw new Error('Consola locală nu răspunde.');
    });
    await step('Verifică motorul afișat și alegerea etapei Playwright', async () => {
      const engine = backend();
      await page.locator('footer').filter({ hasText: 'Etape ' + engine.name }).first().waitFor();
      const next = engine.decide({
        largePassed: true, smallPassed: true, smallAfterLarge: true,
        replayPassed: false, replayAfterSmall: false, needsReplay: true,
      });
      if (next !== 'playwright') throw new Error('Expected Playwright after both model stages passed');
    });
    await step('Verifică lista cazurilor', async () => {
      await page.locator('a[href="/cases"]').first().click();
      await page.locator('[data-path="cases/local/console.ts"]').first().waitFor();
    });
  },
}];

type Project = { browser: Browser };
type Context = { page: Page };
export const setup = defineProjectSetup<Project>({
  name: 'browser',
  async setup({ onTeardown }) {
    const browser = await chromium.launch();
    onTeardown(() => browser.close());
    return { browser };
  },
});
export const fileSetup = defineFileSetup<Context, Project>({
  name: 'page',
  async setup({ projectContext, onTeardown }) {
    if (!projectContext) throw new Error('Missing browser');
    const page = await projectContext.browser.newPage();
    onTeardown(() => page.close());
    return { page };
  },
});
export const playwrightNodes: NodeDefinition<any, any, Context>[] = [];
export const targets = ['local'];
export const PORT_MODEL = '';
export const isPorted = (_path: string) => false;
export const isCatalogueEval = (_path: string) => false;
export const checkPort = async (_run: unknown, _pack: string, _signal: AbortSignal) => {};
export const prepare = async (_run: unknown, _dir: string, _signal: AbortSignal): Promise<Record<string, string>> => ({});
export const release = async (_run: unknown, _dir: string) => {};
export default defineTestProject<Context, Project>({
  projects: [{ name: 'demo', setup, fileSetup, files: { include: ['cases/**/*.yaml'] } }],
  nodes: playwrightNodes,
  test: { maxConcurrentFiles: 1, testTimeout: 30000 },
});
