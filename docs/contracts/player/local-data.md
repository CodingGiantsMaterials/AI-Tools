# Library and local data

## Database

`LibraryRepository` in `apps/player/src/library/library-repository.ts` owns the
IndexedDB database `ai-tools-player`, schema version 1. It opens a lazy
connection with the [shared](../shared.md#shared-package) `openDatabase`.

| Store | Key path | Record |
| --- | --- | --- |
| `tracks` | `id` | `{ id, name, size, type: 'audio/mpeg', lastModified }` |
| `audioBlobs` | `trackId` | `{ trackId, blob }`, where `blob` is the selected `File` |
| `slots` | `index` | `{ index, trackId }` for each occupied row; empty rows have no record |
| `cover` | `id` | `{ id: 'cover', imageId, format, blob }` |
| `session` | `id` | `{ id: 'session', currentTrackId, position, muted, repeat, shuffle, used }` |

Track identifiers come from `crypto.randomUUID()`, never from file names.
Language and theme are [preferences](interface.md#languages-and-preferences),
not database records. Migrations run in `onupgradeneeded` in order of
`oldVersion`: a new schema version adds a step that keeps stored data, and no
upgrade deletes the database. A connection closes on `versionchange`, so an open
older tab never blocks an upgrade; that tab cannot open the newer schema until
it reloads. The database name identifies the application; it is not an
isolation boundary from other
[same-origin applications](../shared.md#shared-origin).

## Demo library

`/AI-Tools/Player/demo/` uses a separate database, `ai-tools-player-demo`,
with the same schema. A second record in the `session` store holds
`{ id: 'demo', pending: number[] }`. Its row indices survive playback saves.
The initial `load(demoSize)` uses a read-write transaction to initialize the
list once and discard occupied rows left by interrupted imports. Adding or
removing a track clears its index in the same transaction. A demo download
must still be pending when it commits, even if another tab filled the row
and then cleared it. Only insertion into an empty library selects a track.
The transaction saves that selection with the file.

The controller makes the saved library available before downloading missing
files. Each request has a 15-second timeout including the response body.
Network errors and server errors get one retry. A timeout ends the attempt.
The default cover is saved only if the write transaction finds no valid
cover. Import completion keeps the active playback state and reports any
remaining missing files.

Older demo libraries have no progress record. An empty list, including one
with a saved cover, starts the import. Existing nonempty lists are preserved
because a missing row may have been cleared by the user.

## Transactions

Each operation validates and prepares its input before it starts one
transaction. The transaction issues only IndexedDB requests, and the operation
succeeds only on the transaction's `complete` event. Failures reject with
`LibraryError`, whose code is `unavailable`, `read`, `write`, `quota` (from
`QuotaExceededError`), `conflict` or `missing`.

- `load()` reads `tracks`, `slots`, `cover` and `session` in one read-only
  transaction and never reads `audioBlobs`. It shape-checks every record, drops
  invalid records and slots whose track is missing, and keeps only the first row
  of a track placed twice. It validates each session field separately, uses
  defaults for invalid ones, and keeps the current and used tracks only when
  they are placed.
- `addTrack(track, file, index, source = 'user')` writes the track, its file
  and its slot in one transaction covering `tracks`, `audioBlobs`, `slots` and
  `session`. It returns whether the transaction selected the first demo track.
  An occupied row aborts with `conflict`. A slot whose track is missing is
  reusable.
- `deleteTrack(trackId, index)` removes the track, its file and, while it still
  references the track, its slot in one transaction.
- `replaceCover(cover, mode = 'replace')` returns the stored cover. The demo
  uses `'ifMissing'` to preserve an existing cover.
- `saveSession(session)` writes the playback record.
- `readAudio(trackId)` returns the stored file or rejects with `missing`.

Tabs are not synchronized. Each tab shows the state it loaded, the session
record has no conflict detection, and the last write wins. Because every
library change is one transaction, no tab can leave a partial track or cover.

## Library controller

`LibraryController(repository, audio, random = Math.random, demo = false)` in
`apps/player/src/library/library-controller.ts` owns `LibraryState`: `phase`
(`loading`, `ready` or `unavailable`), `slots`, `tracks`, per-row `pending`
(`adding` or `deleting`), `cover`, `coverPending`, `demoLoading`, `repeat`, `shuffle`, `used`
and `notice`. React reads it with `getSnapshot()` and `subscribe()`. `connect()`
follows the [audio events](playback.md#audio-controller) and starts loading
once, also under Strict Mode. User commands and playback saves wait until
`phase` is `ready`. Unavailable storage sets `unavailable` and shows a notice.

`add(row, file)` skips a duplicate with a notice: a file with the same name,
size and `lastModified` as a stored track or an add in progress. It accepts a
file only when its first bytes are an ID3v2 header or an MPEG audio Layer III
frame header, independent of the name and MIME type. The row shows the track
only after the transaction commits. A refused or failed save leaves the library
unchanged and shows a `notMp3`, `quota`, `saveFailed` or `readFailed` notice.
After the first successful file save, the controller calls
`navigator.storage.persist()` once if `navigator.storage.persisted()` is false,
and ignores the result.

`replaceCover(file)` accepts JPEG, PNG and WebP signatures (`imageFormat`). A
refused or failed save keeps the previous cover, and `coverDisplayFailed()`
reports an image that the browser cannot decode without changing stored data.
`remove(row)` follows the [deletion rules](playback.md#deleting-tracks).
Playback errors show a message and never delete data. A notice stays until the
next notice, a successful add, a successful cover save or a later playback
error.

`saveSession()` writes the current track, its position, mute, repeat, shuffle
and the used tracks. Writes are serialized and coalesced, failures are ignored,
and the next trigger writes the newer state. The controller and `App` save:

- every 5 s while playing;
- on pause, at the end of a seek, on a track change, a deletion or a natural
  end;
- when repeat, shuffle, mute or the used tracks change;
- on `pagehide`, when the page becomes hidden, and before an update is applied.

Page-exit writes are best effort. Reopening restores the saved modes and
prepares the saved track at its position, paused; a position outside the
track's duration starts from 0.
