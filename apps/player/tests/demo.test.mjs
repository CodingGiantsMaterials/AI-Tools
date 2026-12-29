import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { createServer } from 'vite';

const vite = await createServer({
  root: fileURLToPath(new URL('../', import.meta.url)),
  configFile: false, base: '/AI-Tools/Player/',
  server: { middlewareMode: true, watch: null }, optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { LibraryController, demoTracks } = await vite.ssrLoadModule('/src/library/library-controller.ts');
const { LibraryRepository } = await vite.ssrLoadModule('/src/library/library-repository.ts');

const mp3 = () => new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]));
const png = () => new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
const cover = { imageId: 'original', format: 'image/png', blob: new Blob() };
const names = (state) => state.slots.map((id) => state.tracks[id]?.name);
const files = (url) => url.endsWith('.png') ? png() : mp3();

function open(repository, demo = true) {
  const audio = {
    current: null,
    onEvent: () => () => {}, setMuted(value) { this.muted = value; },
    getSnapshot() { return { trackId: this.current?.id ?? null, position: this.current?.position, muted: this.muted }; },
    prepare(id, read, options) { this.current = { id, ...options }; },
    clear() { this.current = null; },
  };
  const controller = new LibraryController(repository, audio, Math.random, demo);
  const ready = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const unsubscribe = controller.subscribe(() => {
    const state = controller.getSnapshot();
    if (state.phase === 'loading') return;
    ready.resolve(state);
    if (!state.demoLoading) {
      finished.resolve(state);
      unsubscribe();
    }
  });
  controller.connect();
  return { controller, audio, ready: ready.promise, finished: finished.promise };
}

test('a saved cover alone does not prevent recovery after an offline visit', async (t) => {
  const repository = new LibraryRepository(new IDBFactory());
  await repository.replaceCover(cover);
  await repository.saveSession({ ...(await repository.load()).session, muted: true });
  let online = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (!online) throw new TypeError('Offline');
    return mp3();
  });
  assert.equal((await open(repository).finished).notice.code, 'demoIncomplete');
  online = true;
  const { audio, finished } = open(repository);
  const restored = await finished;
  assert.deepEqual(names(restored), demoTracks);
  assert.deepEqual(audio.current, { id: restored.slots[0], play: false, position: 0 });
  assert.equal(restored.cover.imageId, 'original');
  assert.equal((await repository.load()).session.muted, true);
  assert.equal(restored.notice, null);
});

test('retry missing files without restoring a deleted selection in a nonempty library', async (t) => {
  const repository = new LibraryRepository(new IDBFactory());
  const requests = [];
  let invalid = true;
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(url);
    return invalid && url.endsWith('/Club.mp3') ? new Response('invalid') : files(url);
  });
  const first = open(repository);
  assert.equal((await first.finished).notice.code, 'demoIncomplete');
  await first.controller.remove(0);
  await first.controller.saveSession();
  invalid = false;
  requests.length = 0;
  const next = open(repository);
  const restored = await next.finished;
  assert.deepEqual(requests, ['/AI-Tools/Player/demo/Club.mp3']);
  assert.deepEqual(names(restored), [undefined, ...demoTracks.slice(1)]);
  assert.equal(next.audio.current, null);
  assert.equal((await repository.load()).session.currentTrackId, null);
  assert.equal(restored.notice, null);
});

test('a late tab cannot reopen a finished row, even when it arrives after deletion', async (t) => {
  const factory = new IDBFactory();
  const repository = new LibraryRepository(factory);
  let delayClub = true;
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('/Club.mp3') && delayClub) {
      delayClub = false;
      blocked.resolve();
      await release.promise;
    }
    return files(url);
  });
  const slow = open(new LibraryRepository(factory));
  await blocked.promise;
  const fast = open(repository);
  assert.deepEqual(names(await fast.finished), demoTracks);
  await fast.controller.remove(1);
  release.resolve();
  await slow.finished;
  assert.deepEqual((await repository.load()).pendingDemo, []);
  assert.equal(names(await open(repository).finished)[1], undefined);
});

test('a user can fill and clear a row while its download is in flight', async (t) => {
  const repository = new LibraryRepository(new IDBFactory());
  const release = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url) => url.endsWith('/Club.mp3') ? release.promise : files(url));
  const first = open(repository);
  await first.ready;
  const local = new File([await mp3().blob()], 'Local.mp3');
  await first.controller.add(1, local);
  assert.equal(names(first.controller.getSnapshot())[1], local.name);
  await first.controller.remove(1);
  release.resolve(mp3());
  assert.equal(names(await first.finished)[1], undefined);
  assert.equal(names(await open(repository).finished)[1], undefined);
});

test('rolling back progress also rolls back the file and row', async (t) => {
  const repository = new LibraryRepository(new IDBFactory());
  t.mock.method(globalThis, 'fetch', files);
  const put = IDBObjectStore.prototype.put;
  const fault = t.mock.method(IDBObjectStore.prototype, 'put', function (value, ...args) {
    const request = put.call(this, value, ...args);
    if (value.id === 'demo' && value.pending.length === 0) this.transaction.abort();
    return request;
  });
  const partial = await open(repository).finished;
  assert.equal(partial.notice.code, 'demoIncomplete');
  const { tracks, slots, pendingDemo } = await repository.load();
  assert.equal(tracks.length, 5);
  assert.equal(pendingDemo.length, 1);
  assert.ok(!slots[pendingDemo[0]]);
  fault.mock.restore();
  assert.deepEqual(names(await open(repository).finished), demoTracks);
});

test('a pending default cover cannot overwrite a cover chosen in another tab', async (t) => {
  const factory = new IDBFactory();
  const repository = new LibraryRepository(factory);
  const release = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url) => url.endsWith('.png') ? release.promise : mp3());
  const slow = open(repository);
  await slow.ready;
  await new LibraryRepository(factory).replaceCover(cover);
  release.resolve(png());
  assert.equal((await slow.finished).cover.imageId, 'original');
  assert.equal((await repository.load()).cover.imageId, 'original');
});

test('a stalled cover leaves saved tracks playable and a timeout preserves the new selection', async (t) => {
  const repository = new LibraryRepository(new IDBFactory());
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  let stall = false;
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (!url.endsWith('.png')) return mp3();
    if (!stall) return new Response(null, { status: 404 });
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  const stored = await open(repository).finished;
  await repository.saveSession({ ...(await repository.load()).session, position: 42 });
  stall = true;
  const next = open(repository);
  const ready = await next.ready;
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.demoLoading, true);
  assert.deepEqual(names(ready), demoTracks);
  assert.deepEqual(next.audio.current, { id: stored.slots[0], position: 42, play: false });
  next.controller.select(stored.slots[3]);
  timeout.abort();
  assert.equal((await next.finished).notice.code, 'demoIncomplete');
  assert.equal(next.audio.current.id, stored.slots[3]);
});

test('a failed initialization write keeps an existing library readable', async (t) => {
  const repository = new LibraryRepository(new IDBFactory());
  await repository.addTrack({ id: 'existing', name: 'Local.mp3', size: 4, type: 'audio/mpeg', lastModified: 1 }, await mp3().blob(), 2);
  const put = IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype, 'put', function (value, ...args) {
    const request = put.call(this, value, ...args);
    if (value.id === 'demo') this.transaction.abort();
    return request;
  });
  const state = await open(repository).finished;
  assert.equal(state.phase, 'ready');
  assert.equal(names(state)[2], 'Local.mp3');
  assert.equal(state.notice.code, 'demoIncomplete');
});

test('retry a transient server error without redownloading successful files', async (t) => {
  const repository = new LibraryRepository(new IDBFactory());
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const fail = url.endsWith('/Club.mp3') && !requests.includes(url);
    requests.push(url);
    return fail ? new Response(null, { status: 503 }) : files(url);
  });
  assert.deepEqual(names(await open(repository).finished), demoTracks);
  assert.equal(requests.length, demoTracks.length + 2);
});

test('ordinary Player and a demo emptied by its user stay empty', async (t) => {
  const repository = new LibraryRepository(new IDBFactory());
  const fetch = t.mock.method(globalThis, 'fetch', files);
  assert.deepEqual(names(await open(repository, false).finished), []);
  const demo = open(repository);
  await demo.finished;
  for (const index of demoTracks.keys()) await demo.controller.remove(index);
  fetch.mock.resetCalls();
  assert.deepEqual(names(await open(repository).finished), []);
  assert.equal(fetch.mock.callCount(), 0);
});
