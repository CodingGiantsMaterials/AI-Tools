import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const vite = await createServer({
  root: fileURLToPath(new URL('../', import.meta.url)),
  configFile: false, base: '/AI-Tools/Player/',
  server: { middlewareMode: true, watch: null }, optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { LibraryController, demoTracks } = await vite.ssrLoadModule('/src/library/library-controller.ts');
const { defaultSession } = await vite.ssrLoadModule('/src/domain/playback.ts');

const mp3 = () => new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]));

function library() {
  const saved = {
    cover: { imageId: 'original', format: 'image/png', blob: new Blob() },
    tracks: [], slots: [], session: { ...defaultSession, muted: true }, pendingDemo: null,
  };
  return {
    saved,
    async load() { return structuredClone(saved); },
    async saveSession(session) { saved.session = session; },
    async savePendingDemo(indices) { saved.pendingDemo = indices; },
    async addTrack(track, file, index) {
      saved.tracks.push(track);
      saved.slots[index] = track.id;
    },
  };
}

async function open(repository, demo = true) {
  const audio = {
    onEvent: () => () => {}, setMuted() {},
    prepare(id, read, options) { this.current = { id, ...options }; },
  };
  const controller = new LibraryController(repository, audio, Math.random, demo);
  const ready = new Promise((resolve) => controller.subscribe(() => {
    if (controller.getSnapshot().phase !== 'loading') resolve();
  }));
  const disconnect = controller.connect();
  await ready;
  disconnect();
  const state = controller.getSnapshot();
  assert.equal(state.phase, 'ready');
  return { ...state, current: audio.current, names: state.slots.map((id) => state.tracks[id]?.name) };
}

test('a saved cover alone does not prevent recovery after an offline visit', async (t) => {
  const repository = library();
  let online = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (!online) throw new TypeError('Offline');
    return mp3();
  });
  assert.equal((await open(repository)).notice.code, 'demoIncomplete');
  online = true;
  const restored = await open(repository);
  assert.deepEqual(restored.names, demoTracks);
  assert.deepEqual(restored.current, { id: restored.slots[0], play: false, position: 0 });
  assert.equal(restored.cover.imageId, 'original');
  assert.equal(repository.saved.session.muted, true);
  assert.equal(restored.notice, null);
});

test('retry only missing files and respect subsequent edits to demo rows', async (t) => {
  const repository = library();
  const requests = [];
  let invalid = true;
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(url);
    return invalid && url.endsWith('/Club.mp3') ? new Response('invalid') : mp3();
  });
  const partial = await open(repository);
  assert.equal(partial.notice.code, 'demoIncomplete');
  assert.equal(partial.names[1], undefined);
  const { saved } = repository;
  saved.tracks = saved.tracks.filter((track) => track.id !== saved.slots[2]);
  saved.slots[2] = null;
  saved.session = { ...saved.session, currentTrackId: saved.slots[3], position: 42 };
  invalid = false;
  requests.length = 0;
  const restored = await open(repository);
  assert.deepEqual(requests, ['/AI-Tools/Player/demo/Club.mp3']);
  assert.equal(restored.names[1], 'Club.mp3');
  assert.equal(restored.names[2], undefined);
  assert.deepEqual(restored.current, { id: partial.slots[3], play: false, position: 42 });
  assert.equal(restored.notice, null);
});

test('resume an interrupted import in row order and retry a transient server error', async (t) => {
  const repository = library();
  const { saved } = repository;
  saved.pendingDemo = [0, 1];
  saved.tracks = [{ id: 'existing', name: demoTracks[0] }];
  saved.slots = ['existing'];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(url);
    return requests.length === 1 ? new Response(null, { status: 503 }) : mp3();
  });
  const restored = await open(repository);
  assert.deepEqual(restored.names, demoTracks.slice(0, 2));
  assert.equal(restored.current.id, 'existing');
  assert.deepEqual(requests, Array(2).fill('/AI-Tools/Player/demo/Club.mp3'));
  assert.equal(restored.notice, null);
});

test('ordinary Player and a demo emptied by its user stay empty', async (t) => {
  const repository = library();
  const fetch = t.mock.method(globalThis, 'fetch', mp3);
  assert.deepEqual((await open(repository, false)).names, []);
  repository.saved.pendingDemo = [];
  assert.deepEqual((await open(repository)).names, []);
  assert.equal(fetch.mock.callCount(), 0);
});
