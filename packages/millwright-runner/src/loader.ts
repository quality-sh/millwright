import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { collection, Suite, type Spec } from './dsl.ts';
import './entry.ts';

const entry = new URL('./entry.ts', import.meta.url).href;
const core = import.meta.resolve('playwright-core');
export function install() {
  if (process.features.typescript !== 'strip') {
    throw Error('Enable native Node TypeScript stripping');
  }
  return registerHooks({
    resolve(name, context, next) {
      if (name === '@playwright/test') {
        return { url: entry, shortCircuit: true };
      }
      if (name === 'playwright' || name === 'playwright-core') {
        return { url: core, shortCircuit: true };
      }
      return next(name, context);
    },
  });
}
export async function collect(file: string, worker: number) {
  const url = pathToFileURL(file);
  url.searchParams.set('mw_slot', String(worker));
  const specs: Spec[] = [];
  await collection.run({ suites: [new Suite()], specs }, () => import(url.href));
  return specs;
}
