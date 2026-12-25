/**
 * The examples of the packages' READMEs compile under `strict`, against the source: the first of each README as it is
 * when it brings its own imports, the others but for the names they take from an app.
 */

import { expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const packages = fileURLToPath(new URL('../..', import.meta.url));
const names = readdirSync(packages).filter((name) => existsSync(join(packages, name, 'package.json')));

/** Of a part of a program: a name that is not declared, and a parameter that is `any` for it. */
const OF_THE_SURROUNDINGS = new Set([2304, 2552, 18004, 7006, 7031]);
/** Modules that have no types here: of Node. */
const ELSEWHERE = /^Cannot find module 'node:/;
/** Packages with a first example that is a whole program. */
const WHOLE = ['groups-core', 'groups-store-fs', 'groups-ui'];

const errorsIn = (name: string): string[] => {
  const folder = join(packages, name);
  const readme = readFileSync(join(folder, 'README.md'), 'utf-8');
  const blocks = [...readme.matchAll(/^```(?:typescript|tsx?)\n(.*?)^```/gms)];
  if (WHOLE.includes(name)) expect(blocks[0]?.[1], 'the first example brings its own imports').toMatch(/^import /);
  const examples = blocks.filter(([, code]) => /^import /m.test(code!) && !code!.includes('…')); // not an abridged one
  const files = new Map(examples.map(([, code], i) => [join(folder, `README.${i}.tsx`), code!]));
  const options: ts.CompilerOptions = {
    strict: true, noEmit: true, skipLibCheck: true, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'], types: [],
    paths: Object.fromEntries(names.flatMap((other) => [[`@zodal/${other}`, [join(packages, other, 'src/index.ts')]], [`@zodal/${other}/*`, [join(packages, other, 'src/*.ts')]]])),
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (path) => files.has(path) || fileExists(path);
  host.readFile = (path) => files.get(path) ?? readFile(path);
  host.getSourceFile = (path, target, ...rest) => (files.has(path) ? ts.createSourceFile(path, files.get(path)!, target) : getSourceFile(path, target, ...rest));
  const program = ts.createProgram([...files.keys()], options, host);
  return [...files.keys()].flatMap((path, i) => ts.getPreEmitDiagnostics(program, program.getSourceFile(path))
    .filter((d) => (i === 0 && WHOLE.includes(name)) || !OF_THE_SURROUNDINGS.has(d.code))
    .filter((d) => !ELSEWHERE.test(ts.flattenDiagnosticMessageText(d.messageText, '')))
    .map((d) => `${relative(packages, path)}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`));
};

it.each(names)('%s has a README, whose examples compile', (name) => {
  expect(errorsIn(name)).toEqual([]);
}, 60_000);
