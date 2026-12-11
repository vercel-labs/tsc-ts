// The API harness and server handle two node-handle shapes: tsc 7.1's request form `index.#fileId`, and the
// reply form `index.kind.#fileId.path` that replies carry (older clients also sent `index.kind.path`). A
// getSourceFile reply for a file the project does not have has no payload, so it has no file-ID header.
import assert from 'node:assert/strict';
import { cpSync, existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Client } from './client.mjs';
import { Differential } from './differential.mjs';
import { tempDir } from './temp.mjs';
import { typescriptLib as bundledLib, tscTs, tscTsMissing } from './toolchain.mjs';

const typescriptLib = bundledLib !== undefined && existsSync(bundledLib) ? realpathSync(bundledLib) : '';
const env = { TSC_TS_LIB_DIR: typescriptLib };
const skip = typescriptLib === '' ? 'needs the scriptc toolchain' : tscTsMissing;

function copyProject() {
  const dir = tempDir('tsc-ts-api-handles-');
  cpSync(resolve('tests/fixtures/project'), dir, { recursive: true });
  return dir;
}

test('the differential harness takes a missing source file as an empty reply', { skip, timeout: 120_000 }, async () => {
  const dir = copyProject();
  const d = new Differential(tscTs, tscTs, dir, env);
  try {
    await d.call('initialize');
    const update = await d.snapshot({ openProjects: [join(dir, 'tsconfig.json')] });
    const reply = await d.call('getSourceFile', {
      snapshot: update.snapshot,
      project: update.projects[0].handle,
      file: join(dir, 'missing.ts'),
    });
    assert.equal(reply.length, 0);
    assert.deepEqual(d.failures, []);
  } finally {
    await d.close();
  }
});

test('path-form node handles resolve', { skip, timeout: 120_000 }, async () => {
  const dir = copyProject();
  const client = new Client(tscTs, dir, env);
  try {
    await client.json('initialize');
    const update = await client.snapshot({ openProjects: [join(dir, 'tsconfig.json')] });
    const base = { snapshot: update.snapshot, project: update.projects[0].handle };
    const file = join(dir, 'src/main.ts');
    const reply = await client.request('getSourceFile', { ...base, file });
    assert.equal(reply.type, 'response');
    const view = new DataView(reply.payload.buffer, reply.payload.byteOffset, reply.payload.byteLength);
    const nodes = view.getUint32(40, true);
    const fileId = view.getBigUint64(44, true).toString();
    // Index 1 is the source file, whose symbol the replies can name in every handle form.
    const index = 1;
    const kind = view.getUint32(nodes + index * 28, true);
    const handles = {
      request: `${index}.#${fileId}`,
      reply: `${index}.${kind}.#${fileId}.${file}`,
      legacy: `${index}.${kind}.${file}`,
    };
    for (const [form, handle] of Object.entries(handles)) {
      const answer = await client.request('getSymbolAtLocation', { ...base, location: handle });
      assert.equal(answer.type, 'response', `${form} handle ${handle}: ${answer.payload}`);
    }
  } finally {
    client.child.kill();
  }
});
