import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
  vi,
} from "vitest";
import { mkdtemp, rm, mkdir, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { tmpdir, cpus } from "node:os";
import { join, basename, dirname } from "node:path";
import { EventEmitter } from "node:events";

// Reveal-in-Finder shells out to a file manager; stub the async launcher so
// tests never actually pop Finder/Explorer, while preserving execFileSync
// (used by db/volumes.js for `diskutil` during scans).
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    execFile: vi.fn((cmd, args, cb) => {
      if (typeof cb === "function") cb(null, "", "");
      return {};
    }),
  };
});
import sharp from "sharp";
import { createApp } from "./index.js";
import { getDb, _resetDbForTest } from "./db/connection.js";
import { getPhotoById, deleteFolderSubtree } from "./db/photos.js";
import { NodeProcessingService } from "./processing/NodeProcessingService.js";
import { registry } from "./jobs/registry.js";
import { sampleOffsets } from "./db/sampleGroup.js";
import { modelById } from "./ml/models.js";
import { markEmbedFailed, embedCounts } from "./db/embeddings.js";
import { _resetEmbedSweepForTest } from "./ml/embedSweep.js";

/**
 * Every scan in this file kicks a real background embed sweep
 * (kickEmbedSweep in api.js) as a fire-and-forget side effect — exactly like
 * the pre-existing hash sweep. createApp()'s default lazily-constructed
 * OnnxMLService would spawn a REAL child process (and attempt to download a
 * model) the moment that sweep called ml.configure(), which this suite must
 * never do — so every server built here gets SOME injected `ml`.
 *
 * This one is deliberately inert: `configure()` rejects immediately, so
 * embedAllPending's per-photo loop (thumbBytes -> processing.thumbnail)
 * never runs at all. That matters because it writes into the SAME on-disk
 * thumbnail cache the "cache management routes" tests assert exact file
 * counts against — a successful embed sweep racing one of those tests would
 * inflate its count non-deterministically. Rejecting fast also settles the
 * job (to "failed", auto-dismissed by the afterEach below) well before the
 * "jobs: []" assertion's own HTTP round trip, instead of leaving it
 * "running". The dedicated "/api/ml" describe block below proves the happy
 * path against its own isolated server + working stub instead.
 */
function inertMl() {
  return {
    configure: vi.fn().mockRejectedValue(new Error("no ml host in tests")),
    embedImages: vi.fn(),
  };
}

/**
 * A working fake ML host for tests that want the sweep to actually
 * succeed. `embedImages` returns a fixed nonzero vector sized to whichever
 * model was last configured, so quantize() (which rejects an all-zero
 * vector) never throws. Implements the same on/off progress-event API as
 * OnnxMLService (server/ml/OnnxMLService.js) via a plain EventEmitter —
 * exposed as `.events` too, so a test can fire a custom frame from ANY point
 * it controls (not just mid-configure via `duringConfigure`), e.g. by
 * wrapping `embedImages` itself to emit + pause mid-call.
 */
function workingMl({ duringConfigure } = {}) {
  let dim = 768;
  const events = new EventEmitter();
  return {
    events,
    configure: vi.fn(async ({ modelId }) => {
      dim = modelById(modelId).dim;
      await duringConfigure?.(events, modelId);
      return { ok: true };
    }),
    embedImages: vi.fn(async (buffers) =>
      buffers.map(() => Float32Array.from({ length: dim }, () => 1))
    ),
    on: (event, listener) => events.on(event, listener),
    off: (event, listener) => events.off(event, listener),
  };
}

/** Start the app on an ephemeral port; return { base, close, ml } — `ml` is
 * the exact injected mock, so callers can assert it was (or wasn't) used. */
async function startServer({ ml = inertMl() } = {}) {
  const app = createApp({ ml });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(r)),
    ml,
  };
}

async function scan(base, dir) {
  const res = await fetch(`${base}/api/scan`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ dir }),
  });
  return res.json();
}

/**
 * Un-index a scanned folder, THEN remove it from disk. Use this — never a
 * bare `rm(dir, {recursive:true, force:true})` — for any temp dir this file
 * scanned. A plain rm() leaves a permanently non-stale `photos` row pointing
 * at a folder that no longer exists: every LATER embed sweep's
 * pendingEmbedRows would still include it, and runSweep's reachability
 * check pauses the WHOLE sweep on the first unreachable row it hits
 * (marking nothing), before it ever reaches anything else pending. This
 * cost a full debugging round the first time it happened — a single test
 * doing a bare rm() silently broke six *other* tests' embed sweeps
 * (#161 fix round 1, Important 3 / fix round 2, Defensive). One helper,
 * used everywhere a scanned dir gets deleted, beats relying on every new
 * test remembering the two-line pattern (or on it happening to be
 * "probably fine" because the photo was already embedded by then).
 */
async function rmScannedDir(dir) {
  deleteFolderSubtree(getDb(), dir);
  await rm(dir, { recursive: true, force: true });
}

/** Poll the in-process registry until `id` leaves "running". */
async function waitJob(id, { timeoutMs = 5000 } = {}) {
  const start = Date.now();
  for (;;) {
    const job = registry.get(id);
    if (job && job.status !== "running") return job;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`job ${id} did not finish within ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * Poll the in-process registry (the same singleton the server's routes use,
 * since the app runs in this process) until no job of `type` is "running".
 * Used for the fire-and-forget embed kick, whose response carries no jobId
 * to hand to `waitJob`.
 */
async function waitNoRunningJobOfType(type, { timeoutMs = 5000 } = {}) {
  const start = Date.now();
  for (;;) {
    const stillRunning = registry
      .list()
      .some((j) => j.type === type && j.status === "running");
    if (!stillRunning) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`a "${type}" job was still running after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * Poll the in-process registry until a RUNNING job of `type` has a `phase`
 * satisfying `predicate`. Deterministic against a gated mock (the sweep is
 * parked and cannot proceed), not a settle-window sleep — this only waits as
 * long as the event loop needs to deliver a synchronous emit() through
 * kickEmbedSweep's listener. Returns the matching job snapshot.
 */
/**
 * Wait for a job to leave `running`. The two destructive library actions are
 * jobs now (#281), so a test that used to read the result off the response has
 * to watch the job instead.
 */
async function waitForJobDone(base, jobId, { timeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { jobs } = await (await fetch(`${base}/api/jobs`)).json();
    const job = jobs.find((j) => j.id === jobId);
    // A self-clearing job can vanish once done; absence means finished.
    if (!job || (job.status !== "running" && job.status !== "paused")) {
      return job ?? { status: "done" };
    }
    if (Date.now() > deadline) throw new Error(`job ${jobId} never finished`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitForJobPhase(type, predicate, { timeoutMs = 2000 } = {}) {
  const start = Date.now();
  for (;;) {
    const job = registry
      .list()
      .find((j) => j.type === type && j.status === "running");
    if (predicate(job?.phase)) return job;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`no "${type}" job ever matched the expected phase`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

let photosDir;
let cacheDir;
let srv;

beforeAll(async () => {
  // The embed sweep's single-flight latch (embedSweep.js) is a module
  // global, not per-server — clear it in case another suite in this worker
  // left it set.
  _resetEmbedSweepForTest();
  photosDir = await mkdtemp(join(tmpdir(), "ag-photos-"));
  cacheDir = await mkdtemp(join(tmpdir(), "ag-cache-"));
  process.env.AUTOGALLERY_HOME = cacheDir;
  _resetDbForTest();

  // Three tiny distinct JPEGs + a non-image that must be ignored.
  const colors = [
    { r: 200, g: 30, b: 30 },
    { r: 30, g: 200, b: 30 },
    { r: 30, g: 30, b: 200 },
  ];
  for (let i = 0; i < colors.length; i++) {
    await sharp({
      create: { width: 48, height: 32, channels: 3, background: colors[i] },
    })
      .jpeg()
      .toFile(join(photosDir, `img_${i}.jpg`));
  }
  await mkdir(join(photosDir, "subdir")); // must be skipped (non-recursive)
  await sharp({
    create: {
      width: 8,
      height: 8,
      channels: 3,
      background: { r: 0, g: 0, b: 0 },
    },
  })
    .png()
    .toFile(join(photosDir, "note.txt.png")); // a 4th image (png)

  srv = await startServer();
});

// Background-job tests (export/materialize/scan/undo-move) spawn real jobs
// via the shared `registry` singleton and don't dismiss them individually —
// dismiss every terminal job after each test so a later test asserting on
// `GET /api/jobs`'s full list (e.g. "returns {jobs: []} initially") isn't
// polluted by leftovers from an earlier one.
afterEach(() => {
  for (const j of registry.list()) {
    if (j.status !== "running") registry.dismiss(j.id);
  }
});

afterAll(async () => {
  await srv?.close();
  await rm(photosDir, { recursive: true, force: true });
  await rm(cacheDir, { recursive: true, force: true });
  delete process.env.AUTOGALLERY_HOME;
});

describe("POST /api/scan", () => {
  it("returns sorted image items with stable ids and ignores dirs", async () => {
    const body = await scan(srv.base, photosDir);
    expect(body.count).toBe(4); // 3 jpg + 1 png, subdir excluded
    const names = body.items.map((i) => i.name);
    expect(names).toEqual([...names].sort()); // sorted by name
    expect(body.items.every((i) => Number.isInteger(i.id))).toBe(true);
    expect(body.items[0]).toHaveProperty("size");
    expect(body.items[0]).toHaveProperty("mtimeMs");
    expect(typeof body.elapsedMs).toBe("number");
  });

  it("returns the same ids across a rescan of the same folder", async () => {
    const first = await scan(srv.base, photosDir);
    const second = await scan(srv.base, photosDir);
    expect(second.items.map((i) => i.id)).toEqual(first.items.map((i) => i.id));
  });

  it("404s a missing dir and 400s a file/empty dir", async () => {
    const missing = await fetch(`${srv.base}/api/scan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dir: join(photosDir, "nope") }),
    });
    expect(missing.status).toBe(404);
    const empty = await fetch(`${srv.base}/api/scan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dir: "" }),
    });
    expect(empty.status).toBe(400);
  });

  it("recursive:true runs as a background job — 202 {jobId}, job result has folders/count", async () => {
    // Drop an image into the (otherwise-skipped) subdir.
    await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 3,
        background: { r: 10, g: 10, b: 10 },
      },
    })
      .jpeg()
      .toFile(join(photosDir, "subdir", "deep.jpg"));

    const res = await fetch(`${srv.base}/api/scan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dir: photosDir, recursive: true }),
    });
    expect(res.status).toBe(202);
    const { jobId } = await res.json();
    expect(typeof jobId).toBe("string");

    const job = await waitJob(jobId);
    expect(job.status).toBe("done");
    expect(job.result.count).toBe(5); // 4 top-level + 1 in subdir
    expect(job.result.folders).toBe(2); // top-level + subdir
    expect(job.result.root).toBe(photosDir);
    expect(typeof job.result.elapsedMs).toBe("number");
  });

  it("marks rows stale when a previously-indexed folder is emptied on a recursive rescan", async () => {
    // Isolated root — never the shared photosDir, so this test's assertions
    // don't collide with the shared fixture's own rows.
    const root = await mkdtemp(join(tmpdir(), "ag-scan-empty-"));
    const sub = join(root, "sub");
    await mkdir(sub, { recursive: true });
    await writeFile(join(sub, "p.jpg"), "x");

    try {
      const first = await fetch(`${srv.base}/api/scan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dir: root, recursive: true }),
      });
      expect(first.status).toBe(202);
      const { jobId: firstJobId } = await first.json();
      await waitJob(firstJobId);

      const db = getDb();
      const staleBefore = db
        .prepare(
          `SELECT stale FROM photos
           JOIN folders ON folders.id = photos.folder_id
           WHERE folders.abs_path = ?`
        )
        .all(sub);
      expect(staleBefore).toHaveLength(1);
      expect(staleBefore[0].stale).toBe(0);

      // Empty the subfolder, then rescan recursively again.
      await rm(join(sub, "p.jpg"));
      const second = await fetch(`${srv.base}/api/scan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dir: root, recursive: true }),
      });
      expect(second.status).toBe(202);
      const { jobId: secondJobId } = await second.json();
      await waitJob(secondJobId);

      const staleAfter = db
        .prepare(
          `SELECT stale FROM photos
           JOIN folders ON folders.id = photos.folder_id
           WHERE folders.abs_path = ?`
        )
        .all(sub);
      expect(staleAfter).toHaveLength(1);
      expect(staleAfter[0].stale).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never touches the ML host, and creates no embed job, while embedding is disabled (the default)", async () => {
    // #161 fix round 1 (Critical): opt-in, off by default — no PUT has ever
    // set `enabled` for this shared server, so kickEmbedSweep must gate on
    // it silently. `srv.ml` is the EXACT mock object injected into this
    // server (see startServer), so this is a real assertion the host was
    // never called, not just "no visible symptom."
    expect(srv.ml.configure).not.toHaveBeenCalled();
    await scan(srv.base, photosDir);
    expect(srv.ml.configure).not.toHaveBeenCalled();
    expect(registry.list().some((j) => j.type === "embed")).toBe(false);
  });

  it("a synchronous failure inside kickEmbedSweep's setup does not fail the scan (Important 3)", async () => {
    // readMlSettings() itself does unguarded synchronous fs work
    // (settingsFile()'s mkdirSync) that CAN throw (EACCES/EROFS/EMFILE).
    // Reproducing THAT exact failure means breaking the shared cache root
    // (AUTOGALLERY_HOME) — but createApp() itself needs a working cache root
    // just to start (getDb() -> indexDbFile() does the same mkdirSync on the
    // same directory), so that specific line can't be broken in isolation
    // without also breaking server startup, which would prove nothing about
    // kickEmbedSweep specifically. Instead, inject a
    // synchronous throw at a DIFFERENT line inside kickEmbedSweep's SAME
    // try-block — `ml.on()`, called right after `getMl()` once `enabled` and
    // job-creation have already succeeded — to prove the general claim: once
    // embedding is enabled, nothing synchronous kickEmbedSweep does on the
    // way to `embedAllPending` may escape into the scan that triggered it.
    const brokenMl = {
      configure: vi.fn(),
      embedImages: vi.fn(),
      on: () => {
        throw new Error("simulated: ml.on() blew up");
      },
      off: vi.fn(),
    };
    const brokenSrv = await startServer({ ml: brokenMl });
    const scanDir = await mkdtemp(join(tmpdir(), "ag-mlthrow-"));
    await sharp({
      create: {
        width: 12,
        height: 12,
        channels: 3,
        background: { r: 5, g: 5, b: 5 },
      },
    })
      .jpeg()
      .toFile(join(scanDir, "q.jpg"));

    try {
      await fetch(`${brokenSrv.base}/api/ml/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });

      // Non-recursive path: nothing wraps this handler in a try/catch
      // (Express 4 does not catch a throw inside an async handler), so an
      // uncaught kickEmbedSweep throw here would take the request down
      // entirely rather than merely 500ing.
      const flat = await fetch(`${brokenSrv.base}/api/scan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dir: scanDir }),
      });
      expect(flat.status).toBe(200);
      expect((await flat.json()).count).toBe(1);

      // Recursive path: kickEmbedSweep runs inside the background job's OWN
      // try/catch — before the fix, an uncaught throw there would report a
      // completed scan as a FAILED job.
      const recursive = await fetch(`${brokenSrv.base}/api/scan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dir: scanDir, recursive: true }),
      });
      expect(recursive.status).toBe(202);
      const job = await waitJob((await recursive.json()).jobId);
      expect(job.status).toBe("done"); // the SCAN succeeded even though embedding blew up internally
      expect(job.result.count).toBe(1);
    } finally {
      // Reset the opt-in flag — AUTOGALLERY_HOME/ml.json is shared by every
      // server in this file, so leaving it "true" would make the shared
      // `srv`'s later scans try to embed for real.
      await fetch(`${brokenSrv.base}/api/ml/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      await brokenSrv.close();
      // Un-index before removing from disk — this photo was NEVER actually
      // embedded (the simulated ml.on() throw stops kickEmbedSweep before
      // embedAllPending ever runs), so a bare rm() here would poison every
      // later embed sweep in the file. See rmScannedDir's own doc comment.
      await rmScannedDir(scanDir);
    }
  });
});

describe("/api/ml", () => {
  // A SEPARATE server (own port, own injected `ml`), not the shared `srv`
  // above. The happy-path embed tests below need a WORKING ml host so the
  // sweep actually finishes and self-clears; `srv` deliberately runs an
  // inert one (see inertMl's comment) so the hundreds of unrelated scans
  // elsewhere in this file never race real thumbnail writes into the
  // "cache management routes" tests' counted cache dir.
  //
  // POSITION MATTERS (#161 fix round 1, Minor 3): this describe block must
  // run before any test that deletes a folder out from under an indexed,
  // non-stale photo. This server shares the one process-wide
  // getDb()/AUTOGALLERY_HOME with `srv`, so pendingEmbedRows can see
  // whatever the WHOLE shared DB has queued — if an earlier test left a
  // non-stale photo pointing at a folder that's since vanished from disk,
  // runSweep's reachability check would PAUSE the whole sweep (marking
  // nothing) instead of finishing cleanly, which would break the
  // self-clearing assertions below. Nothing before this block (only
  // "POST /api/scan", which only ever rm()s a scanned root AFTER marking it
  // stale via a rescan, or in its own test's own `finally`) does that. Full
  // isolation would mean a dedicated DB per describe block, which is more
  // than this fix round's scope — the mitigation actually in place is that
  // every assertion below is a DELTA against its own freshly-scanned photo
  // (embedCounts before/after, `mlHost.embedImages` called), not "the whole
  // DB embedded cleanly", so a stray unrelated row elsewhere wouldn't even
  // make these tests lie if it ever did pause the sweep — it would make them
  // fail loudly instead, which is what moving this block would need anyway.
  let mlSrv;
  let mlHost; // the exact ml instance mlSrv was built with — hoisted so
  // tests can assert on it directly (mlHost.embedImages etc.), not just on
  // job bookkeeping (#161 fix round 1, Important 1).
  let mlPhotosDir;

  beforeAll(async () => {
    mlHost = workingMl();
    mlSrv = await startServer({ ml: mlHost });
    mlPhotosDir = await mkdtemp(join(tmpdir(), "ag-ml-photos-"));
    await sharp({
      create: {
        width: 20,
        height: 14,
        channels: 3,
        background: { r: 40, g: 40, b: 40 },
      },
    })
      .jpeg()
      .toFile(join(mlPhotosDir, "e.jpg"));
    await scan(mlSrv.base, mlPhotosDir); // indexed, but never embedded (enabled defaults false)
  });

  afterAll(async () => {
    // Reset the opt-in flag — AUTOGALLERY_HOME/ml.json is shared by every
    // server in this file, so leaving it "true" would make `srv`'s later
    // scans try to embed for real.
    await fetch(`${mlSrv.base}/api/ml/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    await mlSrv?.close();
    // rmScannedDir, not a bare rm(): see its own doc comment — a scanned
    // folder deleted without un-indexing poisons every LATER embed sweep's
    // worklist (#161 fix round 2, Defensive).
    await rmScannedDir(mlPhotosDir);
  });

  it("reports the default model, available models, embedding OFF, and maxThreads", async () => {
    const res = await fetch(`${mlSrv.base}/api/ml/settings`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.modelId).toBe("Xenova/siglip-base-patch16-224");
    expect(body.models.map((m) => m.id)).toContain(
      "Xenova/clip-vit-base-patch32"
    );
    // #161 fix round 1 (Critical): opt-in, off by default.
    expect(body.enabled).toBe(false);
    // Minor 5: Task 12's threads slider needs the machine's core count.
    expect(body.maxThreads).toBe(cpus().length);
  });

  it("persists a settings change and round-trips it", async () => {
    const put = await fetch(`${mlSrv.base}/api/ml/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threads: 2 }),
    });
    expect(put.status).toBe(200);
    expect((await put.json()).threads).toBe(2);

    const get = await fetch(`${mlSrv.base}/api/ml/settings`);
    expect((await get.json()).threads).toBe(2);
  });

  it("persists enabled independently of the other fields", async () => {
    const put = await fetch(`${mlSrv.base}/api/ml/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(put.status).toBe(200);
    expect((await put.json()).enabled).toBe(true);
    const get = await (await fetch(`${mlSrv.base}/api/ml/settings`)).json();
    expect(get.enabled).toBe(true);

    // Reset immediately — this test's precondition must not leak into the
    // next one (see the describe-level afterAll for why that matters).
    await fetch(`${mlSrv.base}/api/ml/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
  });

  it("rejects an unknown model with a specific message, not a generic 500", async () => {
    const res = await fetch(`${mlSrv.base}/api/ml/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ modelId: "evil/model" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/unknown model/i);
    // The rejected write must not have persisted.
    const settled = await (await fetch(`${mlSrv.base}/api/ml/settings`)).json();
    expect(settled.modelId).toBe("Xenova/siglip-base-patch16-224");
  });

  it("reports embedded, failed and total counts, plus storage and the active provider", async () => {
    const res = await fetch(`${mlSrv.base}/api/ml/stats`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.counts).toHaveProperty("total");
    expect(body.counts).toHaveProperty("embedded");
    expect(body.counts).toHaveProperty("failed");
    expect(Array.isArray(body.storage)).toBe(true);
    // Minor 5: must be truthful, never claim an accelerator that isn't
    // running — see ML_PROVIDER's comment in api.js for why this is a
    // static fact about the current implementation, not a spawn-and-ask.
    expect(body.provider).toBe("onnxruntime-node (cpu)");
  });

  it("requires a model to purge", async () => {
    const res = await fetch(`${mlSrv.base}/api/ml/purge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("purges a model's stored vectors and sentinels", async () => {
    const res = await fetch(`${mlSrv.base}/api/ml/purge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "Xenova/siglip-base-patch16-224" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("rows");
  });

  it("POST /api/ml/embed actually embeds — the host is called and embedCounts increases, not just 'no job left over' (Important 1)", async () => {
    // A test asserting ONLY "no embed job remains" cannot fail for the
    // reason it claims: alreadyRunning -> finish() -> self-clear leaves the
    // exact same empty list, so a stale latch or a broken worklist query
    // would ALSO pass. Assert the host was actually driven, and that a real
    // count moved.
    const before = (await (await fetch(`${mlSrv.base}/api/ml/stats`)).json())
      .counts;

    const res = await fetch(`${mlSrv.base}/api/ml/embed`, { method: "POST" });
    expect(res.status).toBe(200);
    expect((await res.json()).started).toBe(true);

    await waitNoRunningJobOfType("embed");

    // "embed" is SELF_CLEARING (server/jobs/registry.js): a job that
    // finished SUCCESSFULLY removes its own row rather than leaving a
    // "done" entry behind — true, but only supporting evidence here.
    expect(registry.list().some((j) => j.type === "embed")).toBe(false);
    expect(mlHost.embedImages).toHaveBeenCalled();
    const after = (await (await fetch(`${mlSrv.base}/api/ml/stats`)).json())
      .counts;
    expect(after.embedded).toBeGreaterThan(before.embedded);
  });

  it("a scan embeds when enabled is ON, and does not when it's OFF (Critical)", async () => {
    // Its OWN dedicated folder — a fresh photo guaranteed to be pending,
    // independent of whatever else the shared DB has queued.
    const gatePhotosDir = await mkdtemp(join(tmpdir(), "ag-ml-gate-"));
    await sharp({
      create: {
        width: 18,
        height: 12,
        channels: 3,
        background: { r: 9, g: 80, b: 9 },
      },
    })
      .jpeg()
      .toFile(join(gatePhotosDir, "g.jpg"));
    const ml = workingMl();
    const gateSrv = await startServer({ ml });
    try {
      // OFF (explicit, though it's also the default): scanning this folder
      // must not touch the host or create a job.
      await fetch(`${gateSrv.base}/api/ml/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      await scan(gateSrv.base, gatePhotosDir);
      expect(ml.configure).not.toHaveBeenCalled();
      expect(registry.list().some((j) => j.type === "embed")).toBe(false);

      // ON: the SAME scan endpoint (rescanning the same, still-pending
      // photo) must now kick a real sweep that actually embeds it.
      await fetch(`${gateSrv.base}/api/ml/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      await scan(gateSrv.base, gatePhotosDir);
      await waitForJobPhase("embed", (p) => p !== undefined, {
        timeoutMs: 5000,
      }).catch(() => {}); // best-effort: the tiny 1-photo sweep may finish before we ever poll
      await waitNoRunningJobOfType("embed");
      expect(ml.embedImages).toHaveBeenCalled();
    } finally {
      await fetch(`${gateSrv.base}/api/ml/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      await gateSrv.close();
      await rmScannedDir(gatePhotosDir);
    }
  });

  it("POST /api/ml/embed while a sweep is already running answers alreadyRunning synchronously, instead of a job nobody can read (Important 2)", async () => {
    let releaseFirst;
    const gate = new Promise((r) => (releaseFirst = r));
    const ml = workingMl();
    const realEmbedImages = ml.embedImages;
    let firstCallStarted = false;
    ml.embedImages = vi.fn(async (buffers) => {
      if (!firstCallStarted) {
        firstCallStarted = true;
        await gate;
      }
      return realEmbedImages(buffers);
    });
    const gatedSrv = await startServer({ ml });
    const gatedPhotosDir = await mkdtemp(join(tmpdir(), "ag-ml-inflight-"));
    await sharp({
      create: {
        width: 10,
        height: 10,
        channels: 3,
        background: { r: 1, g: 2, b: 3 },
      },
    })
      .jpeg()
      .toFile(join(gatedPhotosDir, "h.jpg"));
    try {
      await scan(gatedSrv.base, gatedPhotosDir);

      const first = await fetch(`${gatedSrv.base}/api/ml/embed`, {
        method: "POST",
      });
      expect(first.status).toBe(200);
      expect((await first.json()).started).toBe(true);

      // Wait until the sweep is genuinely mid-flight (parked inside our
      // gated embedImages), then kick a SECOND time — simulating exactly
      // the scenario the single-flight latch (not keyed by model) predicts:
      // a kick while another is already running.
      const start = Date.now();
      while (!firstCallStarted) {
        if (Date.now() - start > 2000)
          throw new Error("first sweep never started");
        await new Promise((r) => setTimeout(r, 5));
      }
      const second = await fetch(`${gatedSrv.base}/api/ml/embed`, {
        method: "POST",
      });
      expect(second.status).toBe(200);
      const secondBody = await second.json();
      // Answered SYNCHRONOUSLY, not via a job row that would self-clear
      // before anyone could read it.
      expect(secondBody).toEqual({ started: false, alreadyRunning: true });
      // The second kick must not have created ANOTHER embed job either.
      expect(registry.list().filter((j) => j.type === "embed")).toHaveLength(1);

      releaseFirst();
      await waitNoRunningJobOfType("embed");
    } finally {
      await gatedSrv.close();
      await rmScannedDir(gatedPhotosDir);
    }
  });

  it("relays the model host's download-progress frames into the job's phase", async () => {
    // A first embed against a freshly-selected model can mean a real
    // download before any photo is touched (models.js's approxDownloadMB) —
    // embedAllPending's own onProgress has nothing to report during that
    // window, so kickEmbedSweep (api.js) separately relays OnnxMLService's
    // unsolicited "progress" frames into job.phase. Prove it deterministically
    // by parking the sweep INSIDE configure() (before it emits one frame)
    // rather than racing a real download.
    let releaseConfigure;
    const gate = new Promise((r) => (releaseConfigure = r));
    const ml = workingMl({
      duringConfigure: async (events, modelId) => {
        events.emit("progress", {
          modelId,
          status: "progress",
          file: "onnx/model.onnx",
          progress: 37,
        });
        await gate;
      },
    });
    const gatedSrv = await startServer({ ml });
    try {
      const res = await fetch(`${gatedSrv.base}/api/ml/embed`, {
        method: "POST",
      });
      expect(res.status).toBe(200);

      const job = await waitForJobPhase("embed", (p) =>
        p?.startsWith("downloading")
      );
      expect(job.phase).toBe("downloading onnx/model.onnx 37%");

      releaseConfigure();
      await waitNoRunningJobOfType("embed");
    } finally {
      await gatedSrv.close();
    }
  });

  it("filters non-download frames and throttles duplicate {file, rounded pct} updates (Minor 1)", async () => {
    let releaseEmbed;
    const gate = new Promise((r) => (releaseEmbed = r));
    const ml = workingMl();
    const realEmbedImages = ml.embedImages;
    let fired = false;
    ml.embedImages = vi.fn(async (buffers) => {
      if (!fired) {
        fired = true;
        const frames = [
          // "initiate"/"done" are not download chunks — must be ignored.
          {
            modelId: "Xenova/siglip-base-patch16-224",
            status: "initiate",
            file: "onnx/model.onnx",
          },
          {
            modelId: "Xenova/siglip-base-patch16-224",
            status: "progress",
            file: "onnx/model.onnx",
            progress: 10,
          },
          // Rounds to the SAME 10% as above — must be throttled (no-op).
          {
            modelId: "Xenova/siglip-base-patch16-224",
            status: "progress",
            file: "onnx/model.onnx",
            progress: 10.4,
          },
          {
            modelId: "Xenova/siglip-base-patch16-224",
            status: "progress",
            file: "onnx/model.onnx",
            progress: 20,
          },
          {
            modelId: "Xenova/siglip-base-patch16-224",
            status: "done",
            file: "onnx/model.onnx",
            progress: 100,
          },
        ];
        for (const f of frames) ml.events.emit("progress", f);
        await gate;
      }
      return realEmbedImages(buffers);
    });

    const updateSpy = vi.spyOn(registry, "update");
    const gatedSrv = await startServer({ ml });
    const gatedPhotosDir = await mkdtemp(join(tmpdir(), "ag-ml-throttle-"));
    await sharp({
      create: {
        width: 10,
        height: 10,
        channels: 3,
        background: { r: 4, g: 5, b: 6 },
      },
    })
      .jpeg()
      .toFile(join(gatedPhotosDir, "t.jpg"));
    try {
      await scan(gatedSrv.base, gatedPhotosDir);
      const res = await fetch(`${gatedSrv.base}/api/ml/embed`, {
        method: "POST",
      });
      expect(res.status).toBe(200);

      const start = Date.now();
      while (!fired) {
        if (Date.now() - start > 2000)
          throw new Error("embedImages never called");
        await new Promise((r) => setTimeout(r, 5));
      }

      const downloadPhases = updateSpy.mock.calls
        .map(([, patch]) => patch?.phase)
        .filter((phase) => phase?.startsWith("downloading"));
      expect(downloadPhases).toEqual([
        "downloading onnx/model.onnx 10%",
        "downloading onnx/model.onnx 20%",
      ]);

      releaseEmbed();
      await waitNoRunningJobOfType("embed");
    } finally {
      updateSpy.mockRestore();
      await gatedSrv.close();
      await rmScannedDir(gatedPhotosDir);
    }
  });

  it("hands the phase back to runSweep's own per-batch progress once embedding actually starts (Minor 2)", async () => {
    // Real download frames arrive during embedImages (the worker's
    // ensureModel is called from the "embed" op, not "configure" —
    // server/ml/worker/index.js), not configure() — unlike the plumbing
    // test above. Prove the relay survives that interleaving: the phase
    // shows "downloading…" while embedImages is still in flight, then is
    // overwritten by runSweep's own "N embedded" phase once the batch
    // completes — it must not get stuck on the download text forever.
    let releaseEmbed;
    const gate = new Promise((r) => (releaseEmbed = r));
    const ml = workingMl();
    const realEmbedImages = ml.embedImages;
    let fired = false;
    ml.embedImages = vi.fn(async (buffers) => {
      if (!fired) {
        fired = true;
        ml.events.emit("progress", {
          modelId: "Xenova/siglip-base-patch16-224",
          status: "progress",
          file: "onnx/model.onnx",
          progress: 80,
        });
        await gate;
      }
      return realEmbedImages(buffers);
    });

    const seenPhases = [];
    const onChange = (jobs) => {
      const j = jobs.find((x) => x.type === "embed");
      if (j) seenPhases.push(j.phase);
    };
    registry.on("change", onChange);

    const gatedSrv = await startServer({ ml });
    const gatedPhotosDir = await mkdtemp(join(tmpdir(), "ag-ml-interleave-"));
    await sharp({
      create: {
        width: 10,
        height: 10,
        channels: 3,
        background: { r: 7, g: 8, b: 9 },
      },
    })
      .jpeg()
      .toFile(join(gatedPhotosDir, "i.jpg"));
    try {
      await scan(gatedSrv.base, gatedPhotosDir);
      const res = await fetch(`${gatedSrv.base}/api/ml/embed`, {
        method: "POST",
      });
      expect(res.status).toBe(200);

      const midJob = await waitForJobPhase("embed", (p) =>
        p?.startsWith("downloading")
      );
      expect(midJob.phase).toBe("downloading onnx/model.onnx 80%");

      releaseEmbed();
      await waitNoRunningJobOfType("embed");

      expect(seenPhases.some((p) => p?.startsWith("downloading"))).toBe(true);
      // The LAST phase recorded before the job self-cleared must be
      // runSweep's own "N embedded" text, not the stale download phase.
      expect(seenPhases[seenPhases.length - 1]).toMatch(/embedded/);
      expect(seenPhases[seenPhases.length - 1]).not.toMatch(/downloading/);
    } finally {
      registry.off("change", onChange);
      await gatedSrv.close();
      await rmScannedDir(gatedPhotosDir);
    }
  });

  it("POST /api/ml/retry-failed clears the active model's sentinels so the next sweep tries them again (Critical 1)", async () => {
    // The recovery half of Critical 1. A sentinel is otherwise clearable
    // only by changing the file's bytes, deleting the photo, or pressing
    // Purge — and Purge is rendered per row of `storage`, so a sweep that
    // failed EVERYTHING and wrote no vectors leaves no button at all. This
    // route is the one control that always exists.
    const db = getDb();
    const { modelId } = await (
      await fetch(`${mlSrv.base}/api/ml/settings`)
    ).json();
    const photo = db
      .prepare(`SELECT id FROM photos WHERE stale = 0 LIMIT 1`)
      .get();
    markEmbedFailed(db, photo.id, modelId, new Error("host was down"));
    expect(embedCounts(db, modelId).failed).toBeGreaterThan(0);

    const res = await fetch(`${mlSrv.base}/api/ml/retry-failed`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.model).toBe(modelId);
    expect(body.cleared).toBeGreaterThan(0);
    expect(embedCounts(db, modelId).failed).toBe(0);
  });

  it("refuses to purge or retry WHILE a sweep is running, instead of crashing it (Important 2)", async () => {
    // Both routes delete ml_status rows. Doing that under a running sweep
    // trips runSweep's stall guard, and the user — who pressed a button the
    // panel offered them — gets "Embedding stopped: runSweep: row 42 was
    // marked failed but nextBatch() returned it again…". A 409 that names
    // the fix is the honest answer.
    let releaseFirst;
    const gate = new Promise((r) => (releaseFirst = r));
    const ml = workingMl();
    const realEmbedImages = ml.embedImages;
    let started = false;
    ml.embedImages = vi.fn(async (buffers) => {
      if (!started) {
        started = true;
        await gate;
      }
      return realEmbedImages(buffers);
    });
    const gatedSrv = await startServer({ ml });
    const gatedPhotosDir = await mkdtemp(join(tmpdir(), "ag-ml-guard-"));
    await sharp({
      create: {
        width: 10,
        height: 10,
        channels: 3,
        background: { r: 2, g: 2, b: 2 },
      },
    })
      .jpeg()
      .toFile(join(gatedPhotosDir, "g.jpg"));
    try {
      await scan(gatedSrv.base, gatedPhotosDir);
      await fetch(`${gatedSrv.base}/api/ml/embed`, { method: "POST" });
      const start = Date.now();
      while (!started) {
        if (Date.now() - start > 2000)
          throw new Error("sweep never reached the encoder");
        await new Promise((r) => setTimeout(r, 5));
      }

      const purge = await fetch(`${gatedSrv.base}/api/ml/purge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "Xenova/siglip-base-patch16-224" }),
      });
      expect(purge.status).toBe(409);
      expect((await purge.json()).error).toMatch(/sweep is running/i);

      const retry = await fetch(`${gatedSrv.base}/api/ml/retry-failed`, {
        method: "POST",
      });
      expect(retry.status).toBe(409);
      expect((await retry.json()).error).toMatch(/stop it in the jobs panel/i);

      releaseFirst();
      await waitNoRunningJobOfType("embed");
    } finally {
      await gatedSrv.close();
      await rmScannedDir(gatedPhotosDir);
    }
  });
});

describe("GET /api/meta", () => {
  it("returns dimensions and takenAt for the requested ids", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const ids = scanBody.items.slice(0, 2).map((i) => i.id);
    const res = await fetch(`${srv.base}/api/meta?ids=${ids.join(",")}`);
    expect(res.status).toBe(200);
    const metas = await res.json();
    expect(metas).toHaveLength(2);
    // Fixture JPEGs are 48x32.
    expect(metas[0]).toMatchObject({ id: ids[0], width: 48, height: 32 });
    expect(metas[0]).toHaveProperty("takenAt"); // null: fixtures carry no EXIF
  });

  it("persists extracted metadata and reuses it on a later request", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;
    await fetch(`${srv.base}/api/meta?ids=${id}`);

    const db = getDb();
    const row = db
      .prepare("SELECT width, height FROM photos WHERE id = ?")
      .get(id);
    expect(row).toMatchObject({ width: 48, height: 32 });

    const again = await (await fetch(`${srv.base}/api/meta?ids=${id}`)).json();
    expect(again[0]).toMatchObject({ id, width: 48, height: 32 });
  });

  it("stores width 0 (not null) for a RAW file, so a second request does not re-extract", async () => {
    // A plain invalid-but-.cr2-named file makes sharp fail its header read
    // exactly like a genuine RAW file does — see NodeProcessingService.test.js.
    await writeFile(join(photosDir, "shot.cr2"), Buffer.from([0]));
    const scanBody = await scan(srv.base, photosDir);
    const raw = scanBody.items.find((i) => i.name === "shot.cr2");
    expect(raw).toBeTruthy();

    const first = await (
      await fetch(`${srv.base}/api/meta?ids=${raw.id}`)
    ).json();
    expect(first[0]).toMatchObject({ id: raw.id, width: 0, height: 0 });

    const db = getDb();
    const row = db
      .prepare("SELECT width, height FROM photos WHERE id = ?")
      .get(raw.id);
    expect(row).toMatchObject({ width: 0, height: 0 }); // not null

    // A second request must not re-attempt extraction: spy on the shared
    // NodeProcessingService's metadata() and confirm it's not called again.
    const spy = vi
      .spyOn(NodeProcessingService.prototype, "metadata")
      .mockRejectedValue(
        new Error("must not re-attempt metadata for an already-tried RAW photo")
      );
    try {
      const second = await (
        await fetch(`${srv.base}/api/meta?ids=${raw.id}`)
      ).json();
      expect(second[0]).toMatchObject({ id: raw.id, width: 0, height: 0 });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("persists camera as '' (tried, none) for a photo with no EXIF Make/Model, and does not re-enrich on a later request", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;
    // Synthetic sharp-created fixtures carry no EXIF Make/Model.
    await fetch(`${srv.base}/api/meta?ids=${id}`);

    const db = getDb();
    const row = db.prepare("SELECT camera FROM photos WHERE id = ?").get(id);
    expect(row.camera).toBe(""); // not null — "tried, no camera EXIF"

    const spy = vi
      .spyOn(NodeProcessingService.prototype, "metadata")
      .mockRejectedValue(
        new Error("must not re-attempt metadata for an already-enriched photo")
      );
    try {
      const res = await fetch(`${srv.base}/api/meta?ids=${id}`);
      expect(res.status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("GET /api/meta — EXIF fields", () => {
  it("returns persisted EXIF for an already-extracted photo", async () => {
    const db = getDb();
    const folderId = db
      .prepare(`INSERT INTO folders (abs_path, last_scanned_at) VALUES (?, 0)`)
      .run("/p-exif-test").lastInsertRowid;
    // width + camera + lens all non-null → the handler must NOT re-extract.
    const photoId = db
      .prepare(
        `INSERT INTO photos
           (folder_id, filename, size, mtime, kind, width, height, camera,
            aperture, shutter, iso, focal_length, lens)
         VALUES (?, 'a.jpg', 2400000, 1, 'image', 3024, 4032, 'Canon EOS R6',
            2.8, 0.004, 400, 50, 'RF24-70mm F2.8')`
      )
      .run(folderId).lastInsertRowid;

    const { base, close } = await startServer();
    try {
      const res = await fetch(`${base}/api/meta?ids=${photoId}`);
      const [m] = await res.json();
      expect(m).toMatchObject({
        id: Number(photoId),
        camera: "Canon EOS R6",
        aperture: 2.8,
        shutter: 0.004,
        iso: 400,
        focalLength: 50,
        lens: "RF24-70mm F2.8",
        size: 2400000,
        folder: "/p-exif-test",
      });
    } finally {
      await close();
    }
  });

  it("returns GPS coordinates and the geocoded place names (#175 loupe follow-up)", async () => {
    // #154/#175 wrote lat/lon/place_country/place_city into the index and
    // surfaced them as feed/tree dimensions, but /api/meta never returned
    // them, so the loupe had no way to show a photo's location at all.
    const db = getDb();
    const folderId = db
      .prepare(`INSERT INTO folders (abs_path, last_scanned_at) VALUES (?, 0)`)
      .run("/p-place-test").lastInsertRowid;
    const photoId = db
      .prepare(
        `INSERT INTO photos
           (folder_id, filename, size, mtime, kind, width, height, camera, lens,
            lat, lon, place_country, place_region, place_city, gps_checked,
            place_version)
         VALUES (?, 'a.jpg', 100, 1, 'image', 10, 10, '', '',
            37.758, -122.426, 'United States', 'California', 'San Francisco',
            1, 3)`
      )
      .run(folderId).lastInsertRowid;

    const { base, close } = await startServer();
    try {
      const res = await fetch(`${base}/api/meta?ids=${photoId}`);
      const [m] = await res.json();
      expect(m).toMatchObject({
        id: Number(photoId),
        lat: 37.758,
        lon: -122.426,
        placeCountry: "United States",
        placeRegion: "California",
        placeCity: "San Francisco",
      });
    } finally {
      await close();
    }
  });

  it("returns the '' Unknown sentinel, not null, for a checked photo with no GPS", async () => {
    const db = getDb();
    const folderId = db
      .prepare(`INSERT INTO folders (abs_path, last_scanned_at) VALUES (?, 0)`)
      .run("/p-no-gps-test").lastInsertRowid;
    const photoId = db
      .prepare(
        `INSERT INTO photos
           (folder_id, filename, size, mtime, kind, width, height, camera, lens,
            gps_checked, place_version)
         VALUES (?, 'a.jpg', 100, 1, 'image', 10, 10, '', '', 1, 2)`
      )
      .run(folderId).lastInsertRowid;

    const { base, close } = await startServer();
    try {
      const res = await fetch(`${base}/api/meta?ids=${photoId}`);
      const [m] = await res.json();
      expect(m).toMatchObject({
        lat: null,
        lon: null,
        placeCountry: "",
        placeRegion: "",
        placeCity: "",
      });
    } finally {
      await close();
    }
  });
});

describe("GET /api/thumb/:id", () => {
  it("generates a JPEG, then serves from cache on the second request", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;

    const first = await fetch(`${srv.base}/api/thumb/${id}?size=64`);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("image/jpeg");
    expect(first.headers.get("x-cache")).toBe("miss");
    const bytes = Buffer.from(await first.arrayBuffer());
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes[0]).toBe(0xff); // JPEG magic number
    expect(bytes[1]).toBe(0xd8);

    const cached = await readdir(join(cacheDir, "cache", "thumbs"));
    expect(cached.some((f) => f.endsWith(".jpg"))).toBe(true);

    const second = await fetch(`${srv.base}/api/thumb/${id}?size=64`);
    expect(second.status).toBe(200);
    expect(second.headers.get("x-cache")).toBe("hit");
  });

  it("404s an unknown id", async () => {
    const res = await fetch(`${srv.base}/api/thumb/999999?size=64`);
    expect(res.status).toBe(404);
  });
});

describe("GET /api/preview/:id", () => {
  it("404s for an unknown id", async () => {
    const res = await fetch(`${srv.base}/api/preview/999999`);
    expect(res.status).toBe(404);
  });

  it("404s when the photo has no embedded EXIF thumbnail", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;
    // The fixtures under photosDir are synthetically created (no EXIF
    // segment) — see NodeProcessingService.test.js's own note on why a
    // genuine embedded-thumbnail extraction isn't unit-tested here.
    const res = await fetch(`${srv.base}/api/preview/${id}`);
    expect(res.status).toBe(404);
  });
});

describe("GET /api/image/:id", () => {
  it("streams the original bytes", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;
    const res = await fetch(`${srv.base}/api/image/${id}`);
    expect(res.status).toBe(200);
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.length).toBeGreaterThan(0);
  });
});

describe("rating round-trip", () => {
  it("persists a rating on the photo row across a rescan", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;

    const set = await fetch(`${srv.base}/api/rating`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, rating: 4 }),
    });
    expect(set.status).toBe(200);

    const rescan = await scan(srv.base, photosDir);
    expect(rescan.items.find((i) => i.id === id).rating).toBe(4);

    await fetch(`${srv.base}/api/rating`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, rating: 0 }),
    });
    const after = await scan(srv.base, photosDir);
    expect(after.items.find((i) => i.id === id).rating).toBe(0);
  });

  it("rejects an out-of-range rating", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;
    const res = await fetch(`${srv.base}/api/rating`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, rating: 9 }),
    });
    expect(res.status).toBe(400);
  });
});

describe("manual cover choice round-trip", () => {
  it("persists a manual cover choice across a rescan", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[1].id;

    const set = await fetch(`${srv.base}/api/cover`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, isCover: true }),
    });
    expect(set.status).toBe(200);

    const rescan = await scan(srv.base, photosDir);
    expect(rescan.items.find((i) => i.id === id).preferredCover).toBe(true);

    await fetch(`${srv.base}/api/cover`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, isCover: false }),
    });
    const after = await scan(srv.base, photosDir);
    expect(after.items.find((i) => i.id === id).preferredCover).toBe(false);
  });

  it("rejects a non-boolean isCover", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;
    const res = await fetch(`${srv.base}/api/cover`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, isCover: "yes" }),
    });
    expect(res.status).toBe(400);
  });
});

describe("POST /api/reveal/:id", () => {
  const realPlatform = process.platform;

  beforeEach(() => {
    vi.mocked(execFile).mockClear();
  });
  afterEach(() => {
    // Restore the real platform after any test that faked it.
    Object.defineProperty(process, "platform", { value: realPlatform });
  });

  it("404s for an unknown id", async () => {
    const res = await fetch(`${srv.base}/api/reveal/99999999`, {
      method: "POST",
    });
    expect(res.status).toBe(404);
    expect(execFile).not.toHaveBeenCalled();
  });

  it("404s when the file no longer exists on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ag-reveal-"));
    const f = join(dir, "gone.jpg");
    await sharp({
      create: {
        width: 8,
        height: 8,
        channels: 3,
        background: { r: 1, g: 2, b: 3 },
      },
    })
      .jpeg()
      .toFile(f);
    const body = await scan(srv.base, dir);
    const id = body.items[0].id;
    await rm(f);
    const res = await fetch(`${srv.base}/api/reveal/${id}`, { method: "POST" });
    expect(res.status).toBe(404);
    expect(execFile).not.toHaveBeenCalled();
    await rm(dir, { recursive: true, force: true });
  });

  it("spawns `open -R <path>` and returns ok on macOS", async () => {
    const body = await scan(srv.base, photosDir);
    const id = body.items[0].id;
    const raw = getPhotoById(getDb(), id);
    Object.defineProperty(process, "platform", { value: "darwin" });
    const res = await fetch(`${srv.base}/api/reveal/${id}`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(execFile).toHaveBeenCalledTimes(1);
    const [cmd, args] = vi.mocked(execFile).mock.calls[0];
    expect(cmd).toBe("open");
    expect(args).toEqual(["-R", raw.path]);
  });

  it("uses `explorer /select,` on Windows", async () => {
    const body = await scan(srv.base, photosDir);
    const id = body.items[0].id;
    const raw = getPhotoById(getDb(), id);
    Object.defineProperty(process, "platform", { value: "win32" });
    const res = await fetch(`${srv.base}/api/reveal/${id}`, { method: "POST" });
    expect(res.status).toBe(200);
    const [cmd, args] = vi.mocked(execFile).mock.calls[0];
    expect(cmd).toBe("explorer");
    expect(args).toEqual(["/select,", raw.path]);
  });

  it("opens the containing folder via `xdg-open` on Linux", async () => {
    const body = await scan(srv.base, photosDir);
    const id = body.items[0].id;
    const raw = getPhotoById(getDb(), id);
    Object.defineProperty(process, "platform", { value: "linux" });
    const res = await fetch(`${srv.base}/api/reveal/${id}`, { method: "POST" });
    expect(res.status).toBe(200);
    const [cmd, args] = vi.mocked(execFile).mock.calls[0];
    expect(cmd).toBe("xdg-open");
    expect(args).toEqual([dirname(raw.path)]);
  });

  it("501s on an unsupported platform", async () => {
    const body = await scan(srv.base, photosDir);
    const id = body.items[0].id;
    Object.defineProperty(process, "platform", { value: "sunos" });
    const res = await fetch(`${srv.base}/api/reveal/${id}`, { method: "POST" });
    expect(res.status).toBe(501);
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe("POST /api/reveal-selection", () => {
  const realPlatform = process.platform;

  beforeEach(() => {
    vi.mocked(execFile).mockClear();
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: realPlatform });
  });

  function post(ids) {
    return fetch(`${srv.base}/api/reveal-selection`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    });
  }

  it("400s for an empty or non-array ids", async () => {
    expect((await post([])).status).toBe(400);
    expect(execFile).not.toHaveBeenCalled();
  });

  it("reveals the first 500 and reports the rest omitted when over the cap (#140)", async () => {
    // A huge selection (the user's 1500) can't be highlighted file-by-file, so
    // reveal the first 500 and TELL the user the rest were omitted rather than
    // rejecting the whole action.
    const body = await scan(srv.base, photosDir);
    const realIds = body.items.slice(0, 2).map((i) => i.id);
    // Real ids first so they survive the truncation, then pad past the cap.
    const fake = Array.from({ length: 520 }, (_, i) => 900000 + i);
    const ids = [...realIds, ...fake];
    Object.defineProperty(process, "platform", { value: "darwin" });
    const res = await post(ids);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.revealed).toBe(realIds.length); // the real files highlighted
    expect(json.requested).toBe(ids.length); // what the user asked for
    expect(json.partial).toMatch(/first 500/i);
    expect(execFile).toHaveBeenCalled();
  });

  it("404s when none of the ids resolve to a file", async () => {
    expect((await post([99999998, 99999999])).status).toBe(404);
    expect(execFile).not.toHaveBeenCalled();
  });

  it("selects all files via AppleScript on macOS", async () => {
    const body = await scan(srv.base, photosDir);
    const ids = body.items.slice(0, 2).map((i) => i.id);
    const paths = ids.map((id) => getPhotoById(getDb(), id).path);
    Object.defineProperty(process, "platform", { value: "darwin" });
    const res = await post(ids);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, revealed: ids.length });
    const [cmd, args] = vi.mocked(execFile).mock.calls[0];
    expect(cmd).toBe("osascript");
    expect(args[0]).toBe("-e");
    for (const p of paths) expect(args[1]).toContain(`POSIX file "${p}"`);
  });

  it("caps the number of distinct FOLDERS (one window each) with a 413", async () => {
    // The 500-file cap protects the command line; this protects the desktop.
    const dirs = [];
    const ids = [];
    for (let d = 0; d < 14; d++) {
      const dir = await mkdtemp(join(tmpdir(), "ag-revealmany-"));
      dirs.push(dir);
      await sharp({
        create: {
          width: 8,
          height: 8,
          channels: 3,
          background: { r: 1, g: 2, b: 3 },
        },
      })
        .jpeg()
        .toFile(join(dir, "a.jpg"));
      const body = await scan(srv.base, dir);
      ids.push(body.items[0].id);
    }
    const res = await post(ids);
    expect(res.status).toBe(413);
    expect((await res.json()).error).toMatch(/different folders/i);
    expect(execFile).not.toHaveBeenCalled();
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  it("de-duplicates repeated ids", async () => {
    const body = await scan(srv.base, photosDir);
    const id = body.items[0].id;
    Object.defineProperty(process, "platform", { value: "darwin" });
    const res = await post([id, id, id]);
    expect(res.status).toBe(200);
    // one id -> the SINGLE-file reveal, not an AppleScript list
    const [cmd] = vi.mocked(execFile).mock.calls[0];
    expect(cmd).toBe("open");
    expect(await res.json()).toEqual({ ok: true, revealed: 1 });
  });

  it("highlights the first file on Windows", async () => {
    const body = await scan(srv.base, photosDir);
    const ids = body.items.slice(0, 2).map((i) => i.id);
    const first = getPhotoById(getDb(), ids[0]).path;
    Object.defineProperty(process, "platform", { value: "win32" });
    const res = await post(ids);
    expect(res.status).toBe(200);
    const [cmd, args] = vi.mocked(execFile).mock.calls[0];
    expect(cmd).toBe("explorer");
    expect(args).toEqual(["/select,", first]);
  });
});

describe("GET /api/library", () => {
  it("records the scanned folder and reports it as mounted", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(`${srv.base}/api/library`);
    expect(res.status).toBe(200);
    const entries = await res.json();
    const entry = entries.find((e) => e.path === photosDir);
    expect(entry).toBeDefined();
    expect(entry.mounted).toBe(true);
    expect(entry.name).toBe(basename(photosDir));
  });

  it("reports a since-removed folder as not mounted", async () => {
    const goneDir = join(photosDir, "does-not-exist-anymore");
    getDb()
      .prepare(
        `INSERT INTO folders (abs_path, last_scanned_at) VALUES (?, ?)
         ON CONFLICT(abs_path) DO NOTHING`
      )
      .run(goneDir, Date.now());
    const res = await fetch(`${srv.base}/api/library`);
    const entries = await res.json();
    const entry = entries.find((e) => e.path === goneDir);
    expect(entry).toBeDefined();
    expect(entry.mounted).toBe(false);
  });

  it("reports a deleted internal-disk folder as not mounted after a real scan", async () => {
    const removedDir = await mkdtemp(join(tmpdir(), "ag-removed-"));
    await sharp({
      create: {
        width: 8,
        height: 8,
        channels: 3,
        background: { r: 1, g: 2, b: 3 },
      },
    })
      .jpeg()
      .toFile(join(removedDir, "img.jpg"));

    await scan(srv.base, removedDir);
    await rm(removedDir, { recursive: true, force: true });

    const res = await fetch(`${srv.base}/api/library`);
    const entries = await res.json();
    const entry = entries.find((e) => e.path === removedDir);
    expect(entry).toBeDefined();
    expect(entry.mounted).toBe(false);
  });

  it("stays fast when many folders share one volume (dedupes diskutil calls per volume)", async () => {
    const db = getDb();
    const volumeId = db
      .prepare(
        `INSERT INTO volumes (label, uuid, last_mount_path, last_seen_at)
         VALUES ('shared-volume', 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE', '/Volumes/SharedTestVolume', ?)`
      )
      .run(Date.now()).lastInsertRowid;
    const insertFolder = db.prepare(
      `INSERT INTO folders (abs_path, last_scanned_at, volume_id) VALUES (?, ?, ?)
       ON CONFLICT(abs_path) DO NOTHING`
    );
    const insertManyFolders = db.transaction((count) => {
      for (let i = 0; i < count; i++) {
        insertFolder.run(
          join(photosDir, `shared-volume-folder-${i}`),
          Date.now(),
          volumeId
        );
      }
    });
    // 300 folders on one volume: at ~15-25ms/diskutil call on this machine, the
    // buggy (per-folder) path takes several seconds while the deduped (one
    // call per volume) path stays under ~100ms — a wide, non-flaky margin.
    insertManyFolders(300);

    const start = Date.now();
    const res = await fetch(`${srv.base}/api/library`);
    const elapsedMs = Date.now() - start;
    expect(res.status).toBe(200);
    expect(elapsedMs).toBeLessThan(500);
  });

  it("reports a folder as not mounted when its no-uuid volume's mount path is gone", async () => {
    const db = getDb();
    const missingMountPath = join(photosDir, "no-uuid-volume-does-not-exist");
    const volumeId = db
      .prepare(
        `INSERT INTO volumes (label, uuid, last_mount_path, last_seen_at)
         VALUES ('no-uuid-volume', NULL, ?, ?)`
      )
      .run(missingMountPath, Date.now()).lastInsertRowid;
    const folderPath = join(photosDir, "no-uuid-volume-folder");
    await mkdir(folderPath, { recursive: true });
    db.prepare(
      `INSERT INTO folders (abs_path, last_scanned_at, volume_id) VALUES (?, ?, ?)
       ON CONFLICT(abs_path) DO NOTHING`
    ).run(folderPath, Date.now(), volumeId);

    const res = await fetch(`${srv.base}/api/library`);
    const entries = await res.json();
    const entry = entries.find((e) => e.path === folderPath);
    expect(entry).toBeDefined();
    expect(entry.mounted).toBe(false);
  });
});

describe("GET /api/library id field", () => {
  it("includes each folder's id", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(`${srv.base}/api/library`);
    const body = await res.json();
    const entry = body.find((e) => e.path === photosDir);
    expect(entry).toBeDefined();
    expect(typeof entry.id).toBe("number");
  });
});

describe("DELETE /api/folders/:id", () => {
  it("404s for an unknown id", async () => {
    const res = await fetch(`${srv.base}/api/folders/999999`, {
      method: "DELETE",
    });
    expect(res.status).toBe(404);
  });

  it("removes the folder and its photos; real files on disk are untouched", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "ag-removeme-"));
    await sharp({
      create: {
        width: 40,
        height: 30,
        channels: 3,
        background: { r: 1, g: 2, b: 3 },
      },
    })
      .jpeg()
      .toFile(join(tempDir, "x.jpg"));

    await scan(srv.base, tempDir);
    const libRes = await fetch(`${srv.base}/api/library`);
    const lib = await libRes.json();
    const entry = lib.find((e) => e.path === tempDir);
    expect(entry).toBeDefined();

    const del = await fetch(`${srv.base}/api/folders/${entry.id}`, {
      method: "DELETE",
    });
    expect(del.status).toBe(200);

    const libRes2 = await fetch(`${srv.base}/api/library`);
    const lib2 = await libRes2.json();
    expect(lib2.some((e) => e.path === tempDir)).toBe(false);

    const stillOnDisk = await readdir(tempDir);
    expect(stillOnDisk).toEqual(["x.jpg"]);

    await rm(tempDir, { recursive: true, force: true });
  });
});

describe("POST /api/folders/remove", () => {
  it("removes an indexed folder by its on-disk path; files untouched", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "ag-rmpath-"));
    await sharp({
      create: {
        width: 40,
        height: 30,
        channels: 3,
        background: { r: 4, g: 5, b: 6 },
      },
    })
      .jpeg()
      .toFile(join(tempDir, "y.jpg"));

    await scan(srv.base, tempDir);
    const lib = await (await fetch(`${srv.base}/api/library`)).json();
    expect(lib.some((e) => e.path === tempDir)).toBe(true);

    const res = await fetch(`${srv.base}/api/folders/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: tempDir }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).removed).toBe(true);

    const lib2 = await (await fetch(`${srv.base}/api/library`)).json();
    expect(lib2.some((e) => e.path === tempDir)).toBe(false);
    expect(await readdir(tempDir)).toEqual(["y.jpg"]);

    await rm(tempDir, { recursive: true, force: true });
  });

  it("removing a PARENT folder takes its indexed sub-folders with it (subtree)", async () => {
    const parent = await mkdtemp(join(tmpdir(), "ag-rmtree-"));
    const child = join(parent, "sub cam");
    await mkdir(child);
    await sharp({
      create: {
        width: 20,
        height: 20,
        channels: 3,
        background: { r: 1, g: 2, b: 3 },
      },
    })
      .jpeg()
      .toFile(join(parent, "p.jpg"));
    await sharp({
      create: {
        width: 20,
        height: 20,
        channels: 3,
        background: { r: 4, g: 5, b: 6 },
      },
    })
      .jpeg()
      .toFile(join(child, "c.jpg"));
    // The non-recursive scan indexes one dir each — index BOTH so the parent has
    // its own row AND a child row (the real-library shape where removing only the
    // parent left the child behind and looked like a no-op).
    await scan(srv.base, parent);
    await scan(srv.base, child);
    let lib = await (await fetch(`${srv.base}/api/library`)).json();
    expect(lib.some((e) => e.path === parent)).toBe(true);
    expect(lib.some((e) => e.path === child)).toBe(true);

    const res = await fetch(`${srv.base}/api/folders/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: parent }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ removed: true, folders: 2, photos: 2 });

    lib = await (await fetch(`${srv.base}/api/library`)).json();
    expect(lib.some((e) => e.path === parent)).toBe(false);
    expect(lib.some((e) => e.path === child)).toBe(false);
    // Files on disk are untouched.
    expect(await readdir(child)).toEqual(["c.jpg"]);

    await rm(parent, { recursive: true, force: true });
  });

  it("404s for a path not in the index", async () => {
    const res = await fetch(`${srv.base}/api/folders/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "/nope/not/indexed" }),
    });
    expect(res.status).toBe(404);
  });

  it("400s when path is missing", async () => {
    const res = await fetch(`${srv.base}/api/folders/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });
});

describe("POST /api/folders/rename", () => {
  let base;
  let folderDir;

  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
    base = await mkdtemp(join(tmpdir(), "ag-ren-"));
    folderDir = join(base, "OldName");
    await mkdir(folderDir);
    await sharp({
      create: {
        width: 8,
        height: 8,
        channels: 3,
        background: { r: 1, g: 2, b: 3 },
      },
    })
      .jpeg()
      .toFile(join(folderDir, "p.jpg"));
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const rename = (path, newName) =>
    fetch(`${srv.base}/api/folders/rename`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, newName }),
    });

  it("renames the real folder on disk and updates the index", async () => {
    const scanBody = await scan(srv.base, folderDir);
    const id = scanBody.items[0].id;

    const res = await rename(folderDir, "NewName");
    expect(res.status).toBe(200);

    const newDir = join(base, "NewName");
    expect(existsSync(folderDir)).toBe(false); // disk: old gone
    expect(existsSync(join(newDir, "p.jpg"))).toBe(true); // disk: file moved with it
    // index: the photo's path now reflects the new folder (paths derive from folder_id)
    expect(getPhotoById(getDb(), id).path).toBe(join(newDir, "p.jpg"));
    // and the photo is still found under a rescan of the new location
    const rescan = await scan(srv.base, newDir);
    expect(rescan.items.some((i) => i.id === id)).toBe(true);
  });

  it("updates scanned SUBfolders' index rows too (prefix)", async () => {
    const sub = join(folderDir, "sub");
    await mkdir(sub);
    await sharp({
      create: {
        width: 8,
        height: 8,
        channels: 3,
        background: { r: 9, g: 9, b: 9 },
      },
    })
      .jpeg()
      .toFile(join(sub, "q.jpg"));
    await scan(srv.base, folderDir); // folderDir row + p.jpg
    const subScan = await scan(srv.base, sub); // sub gets its own folder row + q.jpg
    const subId = subScan.items[0].id;

    expect((await rename(folderDir, "Renamed")).status).toBe(200);
    // the subfolder photo repoints under the renamed parent (prefix update)
    expect(getPhotoById(getDb(), subId).path).toBe(
      join(base, "Renamed", "sub", "q.jpg")
    );
  });

  it("refuses a name containing a path separator", async () => {
    await scan(srv.base, folderDir);
    expect((await rename(folderDir, "a/b")).status).toBe(400);
    expect((await rename(folderDir, "..")).status).toBe(400);
  });

  it("409s when a folder with the new name already exists on disk", async () => {
    await mkdir(join(base, "Taken"));
    await scan(srv.base, folderDir);
    expect((await rename(folderDir, "Taken")).status).toBe(409);
    expect(existsSync(folderDir)).toBe(true); // not renamed
  });

  it("404s for a path not in the index", async () => {
    expect((await rename(join(base, "ghost"), "x")).status).toBe(404);
  });
});

describe("cache management routes", () => {
  it("GET /api/cache/stats reflects real cache dir contents", async () => {
    await fetch(`${srv.base}/api/cache/clear`, { method: "POST" });
    const before = await (await fetch(`${srv.base}/api/cache/stats`)).json();
    expect(before).toEqual({ totalBytes: 0, totalFiles: 0 });

    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;
    await fetch(`${srv.base}/api/thumb/${id}?size=64`);

    const after = await (await fetch(`${srv.base}/api/cache/stats`)).json();
    expect(after.totalFiles).toBe(1);
    expect(after.totalBytes).toBeGreaterThan(0);
  });

  it("GET /api/cache/breakdown attributes the cached thumbnail to its folder", async () => {
    await fetch(`${srv.base}/api/cache/clear`, { method: "POST" });
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;
    await fetch(`${srv.base}/api/thumb/${id}?size=320`);

    const breakdown = await (
      await fetch(`${srv.base}/api/cache/breakdown`)
    ).json();
    const entry = breakdown.folders.find((f) => f.path === photosDir);
    expect(entry).toBeDefined();
    expect(entry.cachedFiles).toBeGreaterThanOrEqual(1);
    expect(entry.cachedBytes).toBeGreaterThan(0);
  });

  it("POST /api/cache/clear empties the cache", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;
    await fetch(`${srv.base}/api/thumb/${id}?size=160`);
    expect(
      (await (await fetch(`${srv.base}/api/cache/stats`)).json()).totalFiles
    ).toBeGreaterThan(0);

    // A JOB now, not an awaited result (#281): 8.4 s for 125,000 files meant
    // the reply could not be sent until it finished.
    const result = await (
      await fetch(`${srv.base}/api/cache/clear`, { method: "POST" })
    ).json();
    expect(result).toMatchObject({ started: true });
    expect(result.jobId).toBeTruthy();
    await waitForJobDone(srv.base, result.jobId);

    expect(await (await fetch(`${srv.base}/api/cache/stats`)).json()).toEqual({
      totalBytes: 0,
      totalFiles: 0,
    });
  });

  it("POST /api/cache/prune removes an orphaned file left after folder removal", async () => {
    await fetch(`${srv.base}/api/cache/clear`, { method: "POST" });
    const tempDir = await mkdtemp(join(tmpdir(), "ag-prunetest-"));
    await sharp({
      create: {
        width: 40,
        height: 30,
        channels: 3,
        background: { r: 9, g: 9, b: 9 },
      },
    })
      .jpeg()
      .toFile(join(tempDir, "z.jpg"));

    const scanBody = await scan(srv.base, tempDir);
    const id = scanBody.items[0].id;
    await fetch(`${srv.base}/api/thumb/${id}?size=160`);
    expect(
      (await (await fetch(`${srv.base}/api/cache/stats`)).json()).totalFiles
    ).toBe(1);

    const lib = await (await fetch(`${srv.base}/api/library`)).json();
    const entry = lib.find((e) => e.path === tempDir);
    await fetch(`${srv.base}/api/folders/${entry.id}`, { method: "DELETE" });

    const pruneResult = await (
      await fetch(`${srv.base}/api/cache/prune`, { method: "POST" })
    ).json();
    expect(pruneResult.freedFiles).toBe(1);
    expect(await (await fetch(`${srv.base}/api/cache/stats`)).json()).toEqual({
      totalBytes: 0,
      totalFiles: 0,
    });

    await rm(tempDir, { recursive: true, force: true });
  });
});

describe("GET /api/feed", () => {
  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
  });

  it("returns items grouped by folder by default order, with group values", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(`${srv.base}/api/feed?groupBy=folder&after=50`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items[0]).toHaveProperty("groupValues.folder");
  });

  it("supports focusId + before/after keyset pagination", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const ids = scanBody.items.map((i) => i.id).sort((a, b) => a - b);
    const midId = ids[Math.floor(ids.length / 2)];
    const res = await fetch(
      `${srv.base}/api/feed?groupBy=folder&focusId=${midId}&before=1&after=1`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.every((i) => i.id !== midId)).toBe(true);
  });

  it("folds a collapsed folder into one in-place placeholder item", async () => {
    await scan(srv.base, photosDir);
    const collapsed = encodeURIComponent(
      JSON.stringify([[{ dimension: "folder", value: photosDir }]])
    );
    const res = await fetch(
      `${srv.base}/api/feed?groupBy=folder&collapsed=${collapsed}&after=50`
    );
    const body = await res.json();
    expect(body.items).toHaveLength(1);
    expect(body.items[0].collapsed).toBe(true);
    expect(body.items[0].count).toBeGreaterThan(0);
  });

  it("400s on an unknown groupBy dimension", async () => {
    const res = await fetch(`${srv.base}/api/feed?groupBy=bogus&after=10`);
    expect(res.status).toBe(400);
  });

  it("accepts the same query as a POST body, for a collapsed set too big for a URL", async () => {
    // Node rejects a request whose headers exceed 16KB with a 431, and the query
    // string is a header — so "Collapse all" on a real library (1,183 folders =
    // a 195KB URL) never reached Express at all. The POST twin has no such cap.
    // The set below is deliberately far past 16KB.
    await scan(srv.base, photosDir);
    const collapsed = [
      [{ dimension: "folder", value: photosDir }],
      ...Array.from({ length: 800 }, (_, i) => [
        {
          dimension: "folder",
          value: `/nonexistent/folder-${i}-${"x".repeat(40)}`,
        },
      ]),
    ];
    const asUrl = new URLSearchParams({
      groupBy: "folder",
      collapsed: JSON.stringify(collapsed),
      after: "50",
    }).toString();
    expect(asUrl.length).toBeGreaterThan(16 * 1024); // past the cliff

    // The GET this REPLACES: Node kills it before any handler runs.
    const getRes = await fetch(`${srv.base}/api/feed?${asUrl}`);
    expect(getRes.status).toBe(431);

    const res = await fetch(`${srv.base}/api/feed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ groupBy: "folder", collapsed, after: 50 }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    // No photos: the one real folder is collapsed, so it comes back as a
    // placeholder carrying its count. (The padding paths match no photos and
    // contribute empty placeholders — a real collapsed set only ever names
    // groups that exist.)
    expect(body.items.every((i) => i.collapsed)).toBe(true);
    const real = body.items.find((i) => i.groupValues.folder === photosDir);
    expect(real.count).toBeGreaterThan(0);
  });

  it("serves a flat feed of every photo when groupBy is empty", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(`${srv.base}/api/feed?after=50`);
    expect(res.status).toBe(200);
    const body = await res.json();
    // Flat feed: real photo items, no group dimensions in play.
    expect(Array.isArray(body.items)).toBe(true);
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items[0]).toHaveProperty("id");
    expect(body.items.every((i) => i.kind !== "header")).toBe(true);
  });

  it("respects an explicit after=0 instead of silently defaulting it to 50", async () => {
    // Regression test: `Number(req.query.after) || 50` treated an
    // explicitly-passed "0" (falsy in JS) the same as a missing param,
    // silently injecting 50 unrelated "after" items into what a caller
    // asked to be a pure before-page — this corrupted the client's
    // assembled feed order after a group-jump (see issues #36, #39).
    const scanBody = await scan(srv.base, photosDir);
    const ids = scanBody.items.map((i) => i.id).sort((a, b) => a - b);
    const midId = ids[Math.floor(ids.length / 2)];
    const res = await fetch(
      `${srv.base}/api/feed?groupBy=folder&focusId=${midId}&before=1&after=0`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items.length).toBe(1);
  });

  it("respects an explicit before=0 alongside a real after count", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const ids = scanBody.items.map((i) => i.id).sort((a, b) => a - b);
    const midId = ids[Math.floor(ids.length / 2)];
    const res = await fetch(
      `${srv.base}/api/feed?groupBy=folder&focusId=${midId}&before=0&after=1`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items.length).toBe(1);
  });

  it("supports startPath to jump to an arbitrary hierarchy path", async () => {
    await scan(srv.base, photosDir);
    const startPath = encodeURIComponent(
      JSON.stringify([{ dimension: "folder", value: photosDir }])
    );
    const res = await fetch(
      `${srv.base}/api/feed?groupBy=folder&startPath=${startPath}&after=50`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items.length).toBeGreaterThan(0);
  });
});

describe("GET /api/feed — sort param", () => {
  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
  });

  it("orders a flat feed by rating desc when sort=rating:desc", async () => {
    await scan(srv.base, photosDir);
    const db = getDb();
    const rows = db.prepare(`SELECT id FROM photos ORDER BY id`).all();
    const starredId = rows[0].id;
    db.prepare(`UPDATE photos SET rating = 5 WHERE id = ?`).run(starredId);

    const res = await fetch(
      `${srv.base}/api/feed?groupBy=folder&after=200&sort=rating:desc`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    // Real photo items only — collapsed group placeholders use a synthetic
    // string id, not a numeric one.
    const realItems = body.items.filter(
      (i) => typeof i.id === "number" && !i.collapsed
    );
    const starredIndex = realItems.findIndex((i) => i.id === starredId);
    const zeroRatedIndex = realItems.findIndex(
      (i) => i.id !== starredId && (i.rating ?? 0) === 0
    );
    expect(starredIndex).toBeGreaterThanOrEqual(0);
    expect(zeroRatedIndex).toBeGreaterThanOrEqual(0);
    // rating:desc must place the 5-star photo ahead of an unrated one.
    expect(starredIndex).toBeLessThan(zeroRatedIndex);
  });

  it("never 400s on a bad sort — falls back to the default", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(
      `${srv.base}/api/feed?groupBy=folder&sort=bogus:sideways`
    );
    expect(res.status).toBe(200);
  });
});

describe("/api/feed filter param", () => {
  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
  });

  it("400s on non-JSON filter", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(
      `${srv.base}/api/feed?groupBy=folder&filter=not-json&after=50`
    );
    expect(res.status).toBe(400);
  });

  it("400s on out-of-range minRating", async () => {
    await scan(srv.base, photosDir);
    const filter = encodeURIComponent(JSON.stringify({ minRating: 9 }));
    const res = await fetch(
      `${srv.base}/api/feed?groupBy=folder&filter=${filter}&after=50`
    );
    expect(res.status).toBe(400);
  });

  it("400s on unknown orientation", async () => {
    await scan(srv.base, photosDir);
    const filter = encodeURIComponent(
      JSON.stringify({ orientations: ["diagonal"] })
    );
    const res = await fetch(
      `${srv.base}/api/feed?groupBy=folder&filter=${filter}&after=50`
    );
    expect(res.status).toBe(400);
  });

  it("returns only photos meeting minRating once one photo is rated", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const ratedId = scanBody.items[0].id;

    const set = await fetch(`${srv.base}/api/rating`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: ratedId, rating: 4 }),
    });
    expect(set.status).toBe(200);

    const filter = encodeURIComponent(JSON.stringify({ minRating: 4 }));
    const res = await fetch(
      `${srv.base}/api/feed?groupBy=folder&filter=${filter}&after=50`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.every((i) => i.id === ratedId)).toBe(true);
  });

  it("treats filter=null as no filter instead of 500", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(
      `${srv.base}/api/feed?groupBy=folder&filter=null&after=50`
    );
    expect(res.status).toBe(200);
  });
});

describe("GET /api/feed/boundary", () => {
  it("finds the next group boundary", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const firstId = scanBody.items[0].id;
    const res = await fetch(
      `${srv.base}/api/feed/boundary?groupBy=folder&focusId=${firstId}&direction=next`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty("id");
  });

  it("returns { id: null } at the true end of the library", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const lastId = scanBody.items[scanBody.items.length - 1].id;
    const res = await fetch(
      `${srv.base}/api/feed/boundary?groupBy=folder&focusId=${lastId}&direction=next`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ id: null });
  });

  it("400s for a missing groupBy", async () => {
    const res = await fetch(
      `${srv.base}/api/feed/boundary?focusId=1&direction=next`
    );
    expect(res.status).toBe(400);
  });

  it("400s for an invalid direction", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const firstId = scanBody.items[0].id;
    const res = await fetch(
      `${srv.base}/api/feed/boundary?groupBy=folder&focusId=${firstId}&direction=sideways`
    );
    expect(res.status).toBe(400);
  });

  it("404s for an unknown focusId", async () => {
    const res = await fetch(
      `${srv.base}/api/feed/boundary?groupBy=folder&focusId=999999&direction=next`
    );
    expect(res.status).toBe(404);
  });
});

describe("GET /api/photos/ids", () => {
  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
  });

  it("returns every non-stale photo id with no filter", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const res = await fetch(`${srv.base}/api/photos/ids`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ids.sort((a, b) => a - b)).toEqual(
      scanBody.items.map((i) => i.id).sort((a, b) => a - b)
    );
  });

  it("respects a minRating filter", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const ratedId = scanBody.items[0].id;
    await fetch(`${srv.base}/api/rating`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: ratedId, rating: 5 }),
    });

    const filter = encodeURIComponent(JSON.stringify({ minRating: 5 }));
    const res = await fetch(`${srv.base}/api/photos/ids?filter=${filter}`);
    const body = await res.json();
    expect(body.ids).toEqual([ratedId]);
  });

  it("400s on malformed filter JSON", async () => {
    const res = await fetch(`${srv.base}/api/photos/ids?filter=not-json`);
    expect(res.status).toBe(400);
  });
});

describe("GET /api/photos/count", () => {
  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
  });

  it("counts every non-stale photo with no filter", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const res = await fetch(`${srv.base}/api/photos/count`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(scanBody.items.length);
  });

  it("counts only matches under a filter", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const ratedId = scanBody.items[0].id;
    await fetch(`${srv.base}/api/rating`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: ratedId, rating: 5 }),
    });
    const filter = encodeURIComponent(JSON.stringify({ minRating: 5 }));
    const res = await fetch(`${srv.base}/api/photos/count?filter=${filter}`);
    const body = await res.json();
    expect(body.count).toBe(1);
  });

  it("400s on malformed filter JSON", async () => {
    const res = await fetch(`${srv.base}/api/photos/count?filter=not-json`);
    expect(res.status).toBe(400);
  });
});

describe("POST /api/library/reset", () => {
  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
  });

  it("400s without confirm: DELETE", async () => {
    const res = await fetch(`${srv.base}/api/library/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("400s with the wrong confirm value", async () => {
    const res = await fetch(`${srv.base}/api/library/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: "yes" }),
    });
    expect(res.status).toBe(400);
  });

  it("clears the index and cache, and never touches source files", async () => {
    await fetch(`${srv.base}/api/cache/clear`, { method: "POST" });
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;
    await fetch(`${srv.base}/api/thumb/${id}?size=64`);

    const cacheBefore = await (
      await fetch(`${srv.base}/api/cache/stats`)
    ).json();
    expect(cacheBefore.totalFiles).toBeGreaterThan(0);

    const res = await fetch(`${srv.base}/api/library/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(res.status).toBe(200);
    // A JOB now (#281). It used to hold the reply for the whole wipe — 1.3 s
    // of DB plus 8.4 s of thumbnails at 125k photos — so the client timed out
    // and reported a lost connection about a server that was working.
    const body = await res.json();
    expect(body).toMatchObject({ started: true });
    expect(body.jobId).toBeTruthy();
    const job = await waitForJobDone(srv.base, body.jobId);
    expect(job.status).toBe("done");
    expect(job.result.folders).toBeGreaterThan(0);
    expect(job.result.photos).toBeGreaterThan(0);
    // One name per number across both destructive jobs — see the note in
    // api.js. Two names for the same count is how a summary drops a line.
    expect(job.result.freedFiles).toBeGreaterThan(0);
    expect(job.result.freedBytes).toBeGreaterThan(0);

    const lib = await (await fetch(`${srv.base}/api/library`)).json();
    expect(lib).toEqual([]);
    const cacheAfter = await (
      await fetch(`${srv.base}/api/cache/stats`)
    ).json();
    expect(cacheAfter).toEqual({ totalBytes: 0, totalFiles: 0 });

    // Real source files on disk are untouched.
    const stillOnDisk = await readdir(photosDir);
    expect(stillOnDisk.length).toBeGreaterThan(0);
  });
});

describe("POST /api/export", () => {
  let exportSrcDir;
  let exportDestDir;

  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
    exportSrcDir = await mkdtemp(join(tmpdir(), "ag-export-src-"));
    exportDestDir = await mkdtemp(join(tmpdir(), "ag-export-dest-"));
    await sharp({
      create: {
        width: 20,
        height: 20,
        channels: 3,
        background: { r: 5, g: 5, b: 5 },
      },
    })
      .jpeg()
      .toFile(join(exportSrcDir, "one.jpg"));
    await sharp({
      create: {
        width: 20,
        height: 20,
        channels: 3,
        background: { r: 6, g: 6, b: 6 },
      },
    })
      .jpeg()
      .toFile(join(exportSrcDir, "two.jpg"));
  });

  afterEach(async () => {
    await rm(exportSrcDir, { recursive: true, force: true });
    await rm(exportDestDir, { recursive: true, force: true });
  });

  it("runs as a background job: copies photos into a new dated folder and leaves sources untouched", async () => {
    const scanBody = await scan(srv.base, exportSrcDir);
    const photoIds = scanBody.items.map((i) => i.id);

    const res = await fetch(`${srv.base}/api/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        photoIds,
        destParent: exportDestDir,
        folderName: "2026-07-09 Trip",
      }),
    });
    expect(res.status).toBe(202);
    const { jobId } = await res.json();
    expect(typeof jobId).toBe("string");

    const job = await waitJob(jobId);
    expect(job.status).toBe("done");
    expect(job.result.copied).toBe(2);
    expect(job.result.skipped).toBe(0);
    expect(job.result.target).toBe(join(exportDestDir, "2026-07-09 Trip"));

    const copiedFiles = (await readdir(job.result.target)).sort();
    expect(copiedFiles).toEqual(["one.jpg", "two.jpg"]);

    // Sources untouched.
    const sourceFiles = (await readdir(exportSrcDir)).sort();
    expect(sourceFiles).toEqual(["one.jpg", "two.jpg"]);
  });

  it("never overwrites: suffixes ' (2)' on a filename collision", async () => {
    const scanBody = await scan(srv.base, exportSrcDir);
    const oneId = scanBody.items.find((i) => i.name === "one.jpg").id;

    const firstRes = await fetch(`${srv.base}/api/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        photoIds: [oneId],
        destParent: exportDestDir,
        folderName: "collide",
      }),
    });
    const first = await waitJob((await firstRes.json()).jobId);
    expect(first.result.copied).toBe(1);

    const secondRes = await fetch(`${srv.base}/api/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        photoIds: [oneId],
        destParent: exportDestDir,
        folderName: "collide",
      }),
    });
    const second = await waitJob((await secondRes.json()).jobId);
    expect(second.result.copied).toBe(1);

    const files = (await readdir(join(exportDestDir, "collide"))).sort();
    expect(files).toEqual(["one (2).jpg", "one.jpg"]);
  });

  it("skips a photo whose source file is missing on disk", async () => {
    const scanBody = await scan(srv.base, exportSrcDir);
    const missingId = scanBody.items.find((i) => i.name === "two.jpg").id;
    await rm(join(exportSrcDir, "two.jpg"));

    const res = await fetch(`${srv.base}/api/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        photoIds: [missingId],
        destParent: exportDestDir,
        folderName: "missing-src",
      }),
    });
    expect(res.status).toBe(202);
    const job = await waitJob((await res.json()).jobId);
    expect(job.result.copied).toBe(0);
    expect(job.result.skipped).toBe(1);
  });

  it("400s on an empty photoIds array", async () => {
    const res = await fetch(`${srv.base}/api/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        photoIds: [],
        destParent: exportDestDir,
        folderName: "empty",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("400s when destParent does not exist", async () => {
    const res = await fetch(`${srv.base}/api/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        photoIds: [1],
        destParent: join(exportDestDir, "nope"),
        folderName: "x",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("400s on a folderName that attempts path traversal", async () => {
    const scanBody = await scan(srv.base, exportSrcDir);
    const res = await fetch(`${srv.base}/api/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        photoIds: [scanBody.items[0].id],
        destParent: exportDestDir,
        folderName: "../escape",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("refuses a destParent inside the AutoGallery cache root", async () => {
    const scanBody = await scan(srv.base, exportSrcDir);
    const res = await fetch(`${srv.base}/api/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        photoIds: [scanBody.items[0].id],
        destParent: cacheDir,
        folderName: "sneaky",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("ALLOWS a target inside a scanned source folder (the user picked it — #5)", async () => {
    // Export is a deliberate, user-chosen copy/move, so writing into a scanned
    // source folder is permitted (unlike unattended writes). The cache and
    // traversal guards above still apply; only the source-folder block is lifted.
    const scanBody = await scan(srv.base, exportSrcDir);
    const res = await fetch(`${srv.base}/api/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        photoIds: [scanBody.items[0].id],
        destParent: exportSrcDir,
        folderName: "nested-in-source",
      }),
    });
    expect(res.status).toBe(202);
    expect((await res.json()).jobId).toBeTruthy();
  });
});

describe("POST /api/scope + keepScope filter", () => {
  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
    db.prepare("DELETE FROM keep_scope").run();
  });

  it("restricts feed/count to the stored scope, any size, no URL cap", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const ids = scanBody.items.map((i) => i.id);
    // Keep only the first photo.
    const setRes = await fetch(`${srv.base}/api/scope`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [ids[0]] }),
    });
    expect(setRes.status).toBe(200);
    expect((await setRes.json()).count).toBe(1);

    const filter = encodeURIComponent(JSON.stringify({ keepScope: true }));
    const countRes = await fetch(
      `${srv.base}/api/photos/count?filter=${filter}`
    );
    expect((await countRes.json()).count).toBe(1);

    const feedRes = await fetch(
      `${srv.base}/api/feed?groupBy=folder&after=100&filter=${filter}`
    );
    const feed = await feedRes.json();
    const feedIds = feed.items
      .filter((i) => i.kind !== undefined)
      .map((i) => i.id);
    expect(feedIds).toEqual([ids[0]]);
  });

  it("accepts a scope far larger than the old 5000 cap", async () => {
    const big = Array.from({ length: 15000 }, (_, i) => i + 1);
    const res = await fetch(`${srv.base}/api/scope`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: big }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).count).toBe(15000);
  });

  it("clears the scope on an empty POST", async () => {
    await fetch(`${srv.base}/api/scope`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [1, 2, 3] }),
    });
    const res = await fetch(`${srv.base}/api/scope`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [] }),
    });
    expect((await res.json()).count).toBe(0);
  });
});

describe("folderPath focus filter (end-to-end)", () => {
  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
  });

  it("scopes the count to the focused folder; a bogus path matches nothing", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const total = scanBody.items.length;
    expect(total).toBeGreaterThan(0);

    const focus = encodeURIComponent(JSON.stringify({ folderPath: photosDir }));
    const scoped = await fetch(`${srv.base}/api/photos/count?filter=${focus}`);
    expect((await scoped.json()).count).toBe(total);

    const bogus = encodeURIComponent(
      JSON.stringify({ folderPath: photosDir + "-nope" })
    );
    const none = await fetch(`${srv.base}/api/photos/count?filter=${bogus}`);
    expect((await none.json()).count).toBe(0);
  });

  it("rejects a non-string/empty folderPath with 400", async () => {
    for (const bad of [123, ""]) {
      const filter = encodeURIComponent(JSON.stringify({ folderPath: bad }));
      const res = await fetch(`${srv.base}/api/photos/count?filter=${filter}`);
      expect(res.status).toBe(400);
    }
  });
});

describe("GET /api/albums/timeline", () => {
  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
  });

  it("returns the working set as a time-ordered timeline", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(`${srv.base}/api/albums/timeline`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.photos)).toBe(true);
    expect(body.photos.length).toBeGreaterThan(0);
    expect(body).toHaveProperty("truncated");
    const ts = body.photos.map((p) => p.t);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
    expect(body.photos[0]).toHaveProperty("id");
    expect(body.photos[0]).toHaveProperty("mtimeMs");
  });

  it("400s on a malformed filter param", async () => {
    const res = await fetch(`${srv.base}/api/albums/timeline?filter=not-json`);
    expect(res.status).toBe(400);
  });

  it("honors a smaller limit and echoes it back", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(`${srv.base}/api/albums/timeline?limit=2`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.limit).toBe(2);
    expect(body.photos.length).toBeLessThanOrEqual(2);
  });

  it("clamps an over-large limit to the hard ceiling (200000)", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(`${srv.base}/api/albums/timeline?limit=999999999`);
    const body = await res.json();
    expect(body.limit).toBe(200000);
  });

  it("falls back to the default limit on a non-numeric value", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(`${srv.base}/api/albums/timeline?limit=abc`);
    const body = await res.json();
    expect(body.limit).toBe(2000);
  });
});

describe("POST /api/albums/materialize", () => {
  let srcDir;
  let destDir;

  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
    srcDir = await mkdtemp(join(tmpdir(), "ag-mat-src-"));
    destDir = await mkdtemp(join(tmpdir(), "ag-mat-dest-"));
    for (const [name, shade] of [
      ["a.jpg", 5],
      ["b.jpg", 6],
      ["c.jpg", 7],
    ]) {
      await sharp({
        create: {
          width: 20,
          height: 20,
          channels: 3,
          background: { r: shade, g: shade, b: shade },
        },
      })
        .jpeg()
        .toFile(join(srcDir, name));
    }
  });

  afterEach(async () => {
    await rm(srcDir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  });

  it("runs as a background job; move:false copies and leaves sources untouched", async () => {
    const scanBody = await scan(srv.base, srcDir);
    const ids = scanBody.items.map((i) => i.id);
    const res = await fetch(`${srv.base}/api/albums/materialize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        destParent: destDir,
        move: false,
        albums: [
          { name: "2026-01-01", photoIds: ids.slice(0, 2) },
          { name: "2026-01-05", photoIds: ids.slice(2) },
        ],
      }),
    });
    expect(res.status).toBe(202);
    const { jobId } = await res.json();
    expect(typeof jobId).toBe("string");

    const job = await waitJob(jobId);
    expect(job.status).toBe("done");
    expect(job.type).toBe("materialize");
    expect(job.result.move).toBe(false);
    expect(job.result.albums).toHaveLength(2);
    expect(job.result.albums[0].copied).toBe(2);
    expect(job.result.albums[1].copied).toBe(1);
    expect((await readdir(join(destDir, "2026-01-01"))).length).toBe(2);
    expect((await readdir(join(destDir, "2026-01-05"))).length).toBe(1);
    // Sources untouched.
    expect((await readdir(srcDir)).sort()).toEqual(["a.jpg", "b.jpg", "c.jpg"]);
  });

  it("defaults to move: sources are removed and the index is repointed", async () => {
    const scanBody = await scan(srv.base, srcDir);
    const ids = scanBody.items.map((i) => i.id);
    const res = await fetch(`${srv.base}/api/albums/materialize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        destParent: destDir,
        albums: [{ name: "2026-01-01", photoIds: ids }],
      }),
    });
    expect(res.status).toBe(202);
    const job = await waitJob((await res.json()).jobId);

    expect(job.status).toBe("done");
    expect(job.result.move).toBe(true);
    expect(job.result.albums[0].moved).toBe(3);
    expect(job.result.manifest).toHaveLength(3);
    // Sources gone; dest populated.
    expect((await readdir(srcDir)).sort()).toEqual([]);
    expect((await readdir(join(destDir, "2026-01-01"))).length).toBe(3);
  });

  it("cancel mid-run: fully-processed albums stay undoable via result.manifest", async () => {
    const scanBody = await scan(srv.base, srcDir);
    const ids = scanBody.items.map((i) => i.id);
    const res = await fetch(`${srv.base}/api/albums/materialize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        destParent: destDir,
        albums: [
          { name: "album-1", photoIds: [ids[0]] },
          { name: "album-2", photoIds: [ids[1]] },
          { name: "album-3", photoIds: [ids[2]] },
        ],
      }),
    });
    expect(res.status).toBe(202);
    const { jobId } = await res.json();

    // Cancel right away — the async job hasn't necessarily processed
    // album-1 yet, but whichever albums DO land before the abort check
    // fires must be reflected, undoably, in the terminal job's result.
    await fetch(`${srv.base}/api/jobs/${jobId}/cancel`, { method: "POST" });
    const job = await waitJob(jobId);

    expect(job.status).toBe("canceled");
    // Only meaningful if at least one album had already been moved when the
    // cancel was observed — assert the invariant, not an exact count, since
    // the exact cut point is a race between the fetch and the async loop.
    if (job.result) {
      expect(job.result.move).toBe(true);
      expect(Array.isArray(job.result.manifest)).toBe(true);
      // Every manifest entry's "to" must actually exist on disk and its
      // "from" must be gone — a real, undoable move, not a phantom entry.
      for (const entry of job.result.manifest) {
        expect(existsSync(entry.to)).toBe(true);
      }
    }
  });

  it("400s on an empty albums array", async () => {
    const res = await fetch(`${srv.base}/api/albums/materialize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ destParent: destDir, albums: [] }),
    });
    expect(res.status).toBe(400);
  });

  it("400s on an album with no photos", async () => {
    const res = await fetch(`${srv.base}/api/albums/materialize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        destParent: destDir,
        albums: [{ name: "empty", photoIds: [] }],
      }),
    });
    expect(res.status).toBe(400);
  });

  it("refuses an album name that attempts path traversal", async () => {
    const scanBody = await scan(srv.base, srcDir);
    const res = await fetch(`${srv.base}/api/albums/materialize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        destParent: destDir,
        albums: [{ name: "../escape", photoIds: [scanBody.items[0].id] }],
      }),
    });
    expect(res.status).toBe(400);
  });

  it("materializes IN PLACE: destParent may be a scanned source folder (move)", async () => {
    // The in-place default (Slice A): materialize into a subfolder of the
    // folder the photos already live in. /api/export still forbids this
    // (guard relaxed for materialize only, via allowInsideSource).
    const scanBody = await scan(srv.base, srcDir);
    const ids = scanBody.items.map((i) => i.id);
    const res = await fetch(`${srv.base}/api/albums/materialize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        destParent: srcDir, // same folder the photos already live in
        albums: [{ name: "2026-01-01", photoIds: ids.slice(0, 2) }],
        // move defaults to true
      }),
    });
    expect(res.status).toBe(202);
    const job = await waitJob((await res.json()).jobId);
    expect(job.status).toBe("done");
    expect(job.result.move).toBe(true);
    // The two photos now live inside srcDir/2026-01-01 …
    expect(await readdir(join(srcDir, "2026-01-01"))).toHaveLength(2);
    // … and were moved out of the source root (only the third .jpg remains).
    const rootNow = await readdir(srcDir);
    expect(rootNow).toContain("2026-01-01");
    expect(rootNow.filter((n) => n.endsWith(".jpg"))).toHaveLength(1);
  });

  it("keeps two albums with an identical (nested) target name in distinct folders — no merge, no loss", async () => {
    // Two DIFFERENT source folders, each with a same-named file, both
    // clustered by the client into an album that renders the SAME nested
    // name (e.g. a "%Y" template collapsing two gap-separated albums from
    // the same year into "2017/DCIM" twice). The client (AlbumsView's
    // namedAlbums()) normally disambiguates before submitting — this
    // guards the server itself, which must not silently merge two
    // logically-distinct albums into one physical folder just because
    // their names collide.
    const srcDirA = await mkdtemp(join(tmpdir(), "ag-mat-srcA-"));
    const srcDirB = await mkdtemp(join(tmpdir(), "ag-mat-srcB-"));
    try {
      for (const [dir, shade] of [
        [srcDirA, 10],
        [srcDirB, 20],
      ]) {
        await sharp({
          create: {
            width: 20,
            height: 20,
            channels: 3,
            background: { r: shade, g: shade, b: shade },
          },
        })
          .jpeg()
          .toFile(join(dir, "a.jpg"));
      }
      const idsA = (await scan(srv.base, srcDirA)).items.map((i) => i.id);
      const idsB = (await scan(srv.base, srcDirB)).items.map((i) => i.id);

      const res = await fetch(`${srv.base}/api/albums/materialize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          destParent: destDir,
          move: false,
          albums: [
            { name: "2017/DCIM", photoIds: idsA },
            { name: "2017/DCIM", photoIds: idsB },
          ],
        }),
      });
      expect(res.status).toBe(202);
      const job = await waitJob((await res.json()).jobId);
      expect(job.status).toBe("done");

      // The two albums' resolved targets must differ …
      const targets = job.result.albums.map((a) => a.target);
      expect(new Set(targets).size).toBe(2);
      // … and every file from both source folders must be present
      // somewhere under destDir, none lost and none clobbered.
      expect(job.result.albums[0].copied + job.result.albums[1].copied).toBe(2);
      const walk = async (dir) => {
        const out = [];
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const p = join(dir, entry.name);
          if (entry.isDirectory()) out.push(...(await walk(p)));
          else out.push(p);
        }
        return out;
      };
      const filesOnDisk = await walk(destDir);
      expect(filesOnDisk).toHaveLength(2);
    } finally {
      await rm(srcDirA, { recursive: true, force: true });
      await rm(srcDirB, { recursive: true, force: true });
    }
  });
});

describe("POST /api/albums/undo-move", () => {
  let srcDir;
  let destDir;

  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
    srcDir = await mkdtemp(join(tmpdir(), "ag-undo-src-"));
    destDir = await mkdtemp(join(tmpdir(), "ag-undo-dest-"));
    for (const [name, shade] of [
      ["a.jpg", 5],
      ["b.jpg", 6],
    ]) {
      await sharp({
        create: {
          width: 20,
          height: 20,
          channels: 3,
          background: { r: shade, g: shade, b: shade },
        },
      })
        .jpeg()
        .toFile(join(srcDir, name));
    }
  });

  afterEach(async () => {
    await rm(srcDir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  });

  /** Materialize (move, default) srcDir's photos into one album; return the manifest. */
  async function moveIntoAlbum(name) {
    const scanBody = await scan(srv.base, srcDir);
    const ids = scanBody.items.map((i) => i.id);
    const res = await fetch(`${srv.base}/api/albums/materialize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        destParent: destDir,
        albums: [{ name, photoIds: ids }],
      }),
    });
    const job = await waitJob((await res.json()).jobId);
    expect(job.status).toBe("done");
    return job.result.manifest;
  }

  it("restores every moved photo to its original location and repoints the index", async () => {
    const manifest = await moveIntoAlbum("2026-01-01");
    // Sanity: the move actually happened.
    expect((await readdir(srcDir)).sort()).toEqual([]);
    expect((await readdir(join(destDir, "2026-01-01"))).sort()).toEqual([
      "a.jpg",
      "b.jpg",
    ]);

    const res = await fetch(`${srv.base}/api/albums/undo-move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ manifest }),
    });
    expect(res.status).toBe(202);
    const { jobId } = await res.json();
    const job = await waitJob(jobId);

    expect(job.status).toBe("done");
    expect(job.type).toBe("undo-move");
    expect(job.result).toEqual({ restored: 2, skipped: 0 });

    // Originals restored, dest emptied.
    expect((await readdir(srcDir)).sort()).toEqual(["a.jpg", "b.jpg"]);
    expect((await readdir(join(destDir, "2026-01-01"))).sort()).toEqual([]);

    // Index repointed back.
    const db = getDb();
    for (const entry of manifest) {
      expect(getPhotoById(db, entry.id).path).toBe(entry.from);
    }
  });

  it("skips an entry whose destination no longer exists, without throwing", async () => {
    const manifest = await moveIntoAlbum("2026-01-02");
    // Simulate the user deleting/renaming the moved file via Finder.
    await rm(manifest[0].to);

    const res = await fetch(`${srv.base}/api/albums/undo-move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ manifest }),
    });
    const job = await waitJob((await res.json()).jobId);

    expect(job.status).toBe("done");
    expect(job.result).toEqual({ restored: 1, skipped: 1 });
  });

  it("400s on an empty manifest", async () => {
    const res = await fetch(`${srv.base}/api/albums/undo-move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ manifest: [] }),
    });
    expect(res.status).toBe(400);
  });

  it("400s on a manifest entry missing id/from/to", async () => {
    const res = await fetch(`${srv.base}/api/albums/undo-move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ manifest: [{ from: "/a", to: "/b" }] }),
    });
    expect(res.status).toBe(400);
  });
});

describe("GET /api/tree", () => {
  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
  });

  it("returns the library total and root-level nodes", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(`${srv.base}/api/tree?groupBy=folder,year`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBeGreaterThan(0);
    expect(body.nodes.length).toBeGreaterThan(0);
    expect(body.nodes[0]).toHaveProperty("value");
    expect(body.nodes[0]).toHaveProperty("count");
    expect(body.nodes[0].hasChildren).toBe(true);
  });

  it("scopes to a given path prefix", async () => {
    await scan(srv.base, photosDir);
    const path = encodeURIComponent(
      JSON.stringify([{ dimension: "folder", value: photosDir }])
    );
    const res = await fetch(
      `${srv.base}/api/tree?groupBy=folder,year&path=${path}`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.nodes.length).toBeGreaterThan(0);
    expect(body.nodes[0].hasChildren).toBe(false);
  });

  it("400s on an unknown groupBy dimension", async () => {
    const res = await fetch(`${srv.base}/api/tree?groupBy=bogus`);
    expect(res.status).toBe(400);
  });

  it("empty groupBy: no nodes, but reports the real matching total (flat feed)", async () => {
    await scan(srv.base, photosDir);
    const res = await fetch(`${srv.base}/api/tree`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.nodes).toEqual([]);
    // Flat feed has no hierarchy, but the sidebar header still needs a real count.
    expect(body.total).toBeGreaterThan(0);
  });

  it("400s on malformed path JSON", async () => {
    const res = await fetch(
      `${srv.base}/api/tree?groupBy=folder&path=not-json`
    );
    expect(res.status).toBe(400);
  });

  it("400s when path is already at the deepest grouping level", async () => {
    await scan(srv.base, photosDir);
    const path = encodeURIComponent(
      JSON.stringify([{ dimension: "folder", value: photosDir }])
    );
    const res = await fetch(`${srv.base}/api/tree?groupBy=folder&path=${path}`);
    expect(res.status).toBe(400);
  });
});

describe("GET /api/group/sample", () => {
  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM photos").run();
    db.prepare("DELETE FROM folders").run();
  });

  /** Insert `count` synthetic photo rows directly into `folderId`, spread
   * one second apart starting at `baseMs` — fast (no sharp round-trip) since
   * this endpoint only reads DB rows, never pixels. */
  function insertSyntheticPhotos(db, folderId, count, baseMs) {
    const insert = db.prepare(
      `INSERT INTO photos (folder_id, filename, size, mtime, taken_at, kind, stale)
       VALUES (?, ?, 1000, ?, ?, 'photo', 0)`
    );
    const insertMany = db.transaction((n) => {
      for (let i = 0; i < n; i++) {
        const t = baseMs + i * 1000;
        insert.run(folderId, `synthetic_${i}.jpg`, t, t);
      }
    });
    insertMany(count);
  }

  it("count/samples match the same-ordered slice of GET /api/feed's group order", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const db = getDb();
    const folder = db
      .prepare("SELECT id FROM folders WHERE abs_path = ?")
      .get(photosDir);
    insertSyntheticPhotos(db, folder.id, 40, Date.UTC(2024, 0, 1));

    const path = encodeURIComponent(
      JSON.stringify([{ dimension: "folder", value: photosDir }])
    );

    // Single folder ⇒ the whole feed IS the group; pull it in full composite
    // order as the ground truth to slice against.
    const feedRes = await fetch(
      `${srv.base}/api/feed?groupBy=folder&after=1000`
    );
    const feedBody = await feedRes.json();
    const orderedIds = feedBody.items.map((i) => i.id);
    // Whatever the fixture folder holds at scan time (other describe blocks
    // may have permanently added sibling files on disk) + the 40 synthetic
    // rows just inserted.
    expect(orderedIds.length).toBe(scanBody.items.length + 40);

    const sampleRes = await fetch(
      `${srv.base}/api/group/sample?groupBy=folder&path=${path}&slots=5`
    );
    expect(sampleRes.status).toBe(200);
    const sampleBody = await sampleRes.json();
    expect(sampleBody.count).toBe(orderedIds.length);
    expect(sampleBody.samples).toHaveLength(5);

    const { offsets, gaps } = sampleOffsets(orderedIds.length, 5);
    const expectedIds = offsets.map((o) => orderedIds[o]);
    expect(sampleBody.samples.map((s) => s.id)).toEqual(expectedIds);
    sampleBody.samples.forEach((s, i) => {
      expect(s.offset).toBe(offsets[i]);
      expect(s.gapAfter).toBe(gaps.includes(i));
    });
  });

  it("returns every item with no gaps when count <= slots", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const path = encodeURIComponent(
      JSON.stringify([{ dimension: "folder", value: photosDir }])
    );
    const res = await fetch(
      `${srv.base}/api/group/sample?groupBy=folder&path=${path}&slots=50`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(scanBody.items.length);
    expect(body.samples).toHaveLength(scanBody.items.length);
    expect(body.samples.every((s) => s.gapAfter === false)).toBe(true);
  });

  it("respects filter/sort scoping like the feed does", async () => {
    await scan(srv.base, photosDir);
    const db = getDb();
    const ids = db.prepare("SELECT id FROM photos ORDER BY id").all();
    db.prepare("UPDATE photos SET rating = 5 WHERE id = ?").run(ids[0].id);
    const path = encodeURIComponent(
      JSON.stringify([{ dimension: "folder", value: photosDir }])
    );
    const filter = encodeURIComponent(JSON.stringify({ minRating: 5 }));
    const res = await fetch(
      `${srv.base}/api/group/sample?groupBy=folder&path=${path}&slots=12&filter=${filter}`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.samples.map((s) => s.id)).toEqual([ids[0].id]);
  });

  it("400s when path is missing", async () => {
    const res = await fetch(`${srv.base}/api/group/sample?groupBy=folder`);
    expect(res.status).toBe(400);
  });

  it("400s on an unknown groupBy dimension", async () => {
    const path = encodeURIComponent(
      JSON.stringify([{ dimension: "folder", value: photosDir }])
    );
    const res = await fetch(
      `${srv.base}/api/group/sample?groupBy=bogus&path=${path}`
    );
    expect(res.status).toBe(400);
  });

  it("400s on malformed path JSON", async () => {
    const res = await fetch(
      `${srv.base}/api/group/sample?groupBy=folder&path=not-json`
    );
    expect(res.status).toBe(400);
  });

  describe("subtree=1 (aggregate snapshot across a folder's whole subtree)", () => {
    let cardsRoot;

    // <cardsRoot>/Cards/Cam 1/*.jpg (3), <cardsRoot>/Cards/Cam 10/*.jpg (3) —
    // "Cards" itself holds no photos of its own, only its camera subfolders
    // do, so it never gets a `folders` row and the exact-group query is
    // empty; that's exactly the case subtree=1 is for.
    beforeAll(async () => {
      cardsRoot = await mkdtemp(join(tmpdir(), "ag-cards-"));
      await mkdir(join(cardsRoot, "Cards", "Cam 1"), { recursive: true });
      await mkdir(join(cardsRoot, "Cards", "Cam 10"), { recursive: true });
      const jpg = (path, background) =>
        sharp({ create: { width: 16, height: 16, channels: 3, background } })
          .jpeg()
          .toFile(path);
      for (let i = 0; i < 3; i++) {
        await jpg(join(cardsRoot, "Cards", "Cam 1", `a${i}.jpg`), {
          r: 10 + i,
          g: 10,
          b: 10,
        });
        await jpg(join(cardsRoot, "Cards", "Cam 10", `b${i}.jpg`), {
          r: 20 + i,
          g: 20,
          b: 20,
        });
      }
    });

    afterAll(async () => {
      await rm(cardsRoot, { recursive: true, force: true });
    });

    async function scanCardsRoot() {
      const res = await fetch(`${srv.base}/api/scan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dir: cardsRoot, recursive: true }),
      });
      expect(res.status).toBe(202);
      const job = await waitJob((await res.json()).jobId);
      expect(job.status).toBe("done");
    }

    it("counts and samples across the whole subtree, drawing from both cameras — and the exact group is empty without the flag", async () => {
      await scanCardsRoot();
      const cardsPath = join(cardsRoot, "Cards");
      const path = encodeURIComponent(
        JSON.stringify([{ dimension: "folder", value: cardsPath }])
      );

      const subtreeRes = await fetch(
        `${srv.base}/api/group/sample?groupBy=folder&subtree=1&path=${path}&slots=4`
      );
      expect(subtreeRes.status).toBe(200);
      const subtreeBody = await subtreeRes.json();
      expect(subtreeBody.count).toBe(6);
      const sampleFolders = new Set(
        subtreeBody.samples.map((s) => s.groupValues.folder)
      );
      expect(sampleFolders.has(join(cardsPath, "Cam 1"))).toBe(true);
      expect(sampleFolders.has(join(cardsPath, "Cam 10"))).toBe(true);

      // Without subtree=1, the same path names the exact "/Cards" group,
      // which is empty — proving the flag (not groupBy or the fixture) is
      // what switches behavior.
      const exactRes = await fetch(
        `${srv.base}/api/group/sample?groupBy=folder&path=${path}&slots=4`
      );
      expect(exactRes.status).toBe(200);
      const exactBody = await exactRes.json();
      expect(exactBody.count).toBe(0);
      expect(exactBody.samples).toHaveLength(0);
    });
  });
});

describe("jobs endpoints", () => {
  // A scan in an earlier test kicks a fire-and-forget hash job. One still
  // running when the file-level afterEach fires is skipped by it, and then
  // PAUSES (its folder is gone) and stays listed. Let it settle first (#383).
  beforeAll(async () => {
    await waitNoRunningJobOfType("hash");
    for (const j of registry.list()) registry.dismiss(j.id);
  });

  it("GET /api/jobs returns {jobs: []} initially", async () => {
    const res = await fetch(`${srv.base}/api/jobs`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ jobs: [] });
  });

  it("GET /api/jobs lists a job created via the registry, without a controller field", async () => {
    const job = registry.create("scan", { label: "Test scan", total: 3 });
    try {
      const res = await fetch(`${srv.base}/api/jobs`);
      const body = await res.json();
      const entry = body.jobs.find((j) => j.id === job.id);
      expect(entry).toBeDefined();
      expect(entry.status).toBe("running");
      expect(entry.label).toBe("Test scan");
      expect(entry.controller).toBeUndefined();
    } finally {
      registry.cancel(job.id);
      registry.fail(job.id, new Error("test cleanup"));
      registry.dismiss(job.id);
    }
  });

  it("POST /api/jobs/:id/cancel STOPS a paused job (#282)", async () => {
    // The route gated on `status === "running"` while `registry.cancel` had
    // already been widened to accept `paused`. So the button existed, the
    // registry was ready, and the route in between answered 409 "not running"
    // — a Cancel that does nothing, on precisely the job a user is most
    // likely to want stopped, because it is the one visibly not moving.
    const job = registry.create("pipeline", { label: "Scanning" });
    try {
      registry.pause(job.id, "Waiting for something", { parked: true });
      const res = await fetch(`${srv.base}/api/jobs/${job.id}/cancel`, {
        method: "POST",
      });
      expect(res.status).toBe(200);
      expect(job.controller.signal.aborted).toBe(true);
    } finally {
      registry.fail(job.id, new Error("test cleanup"));
      registry.dismiss(job.id);
    }
  });

  it("POST /api/jobs/:id/dismiss refuses a PARKED job, and says why", async () => {
    // A parked job is running work waiting its turn. Hiding its row deletes
    // the only sign that the work still exists — and it resumes into a job
    // with no row to update.
    const job = registry.create("pipeline", { label: "Scanning" });
    try {
      registry.pause(
        job.id,
        "Waiting for \u201cFinding faces\u201d to finish",
        {
          parked: true,
        }
      );
      const res = await fetch(`${srv.base}/api/jobs/${job.id}/dismiss`, {
        method: "POST",
      });
      expect(res.status).toBe(409);
      const { error } = await res.json();
      // Specific over generic: it names the state AND the way out.
      expect(error).toMatch(/waiting its turn/i);
      expect(error).toMatch(/Finding faces/);
      expect(error).toMatch(/stop it/i);
      // Still there.
      const { jobs } = await (await fetch(`${srv.base}/api/jobs`)).json();
      expect(jobs.some((j) => j.id === job.id)).toBe(true);
    } finally {
      registry.cancel(job.id);
      registry.fail(job.id, new Error("test cleanup"));
      registry.dismiss(job.id);
    }
  });

  it("POST /api/jobs/:id/cancel 404s for an unknown id", async () => {
    const res = await fetch(`${srv.base}/api/jobs/job-does-not-exist/cancel`, {
      method: "POST",
    });
    expect(res.status).toBe(404);
  });

  it("POST /api/jobs/:id/cancel 200s for a running job", async () => {
    const job = registry.create("scan", { label: "Cancel me" });
    const res = await fetch(`${srv.base}/api/jobs/${job.id}/cancel`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect(job.controller.signal.aborted).toBe(true);
    // Simulate the aborted operation reporting back, then clean up.
    registry.fail(job.id, new Error("canceled"));
    registry.dismiss(job.id);
  });

  it("POST /api/jobs/:id/dismiss 409s while the job is running", async () => {
    const job = registry.create("scan", { label: "Still running" });
    try {
      const res = await fetch(`${srv.base}/api/jobs/${job.id}/dismiss`, {
        method: "POST",
      });
      expect(res.status).toBe(409);
    } finally {
      registry.cancel(job.id);
      registry.fail(job.id, new Error("test cleanup"));
      registry.dismiss(job.id);
    }
  });

  it("POST /api/jobs/:id/dismiss 200s for a terminal job and removes it", async () => {
    const job = registry.create("scan", { label: "Done" });
    registry.finish(job.id, { count: 1 });
    const res = await fetch(`${srv.base}/api/jobs/${job.id}/dismiss`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect(registry.get(job.id)).toBeUndefined();
  });

  it("POST /api/jobs/:id/dismiss 404s for an unknown id", async () => {
    const res = await fetch(`${srv.base}/api/jobs/job-does-not-exist/dismiss`, {
      method: "POST",
    });
    expect(res.status).toBe(404);
  });
});

describe("manual burst stacks (issue #24)", () => {
  async function feedItems() {
    const res = await fetch(`${srv.base}/api/feed?groupBy=folder&after=100`);
    const { items } = await res.json();
    return items.filter((i) => typeof i.id === "number");
  }

  beforeEach(async () => {
    const db = getDb();
    db.prepare("DELETE FROM manual_stacks").run();
    db.prepare("UPDATE photos SET no_auto_stack = 0").run();
  });

  it("creates a manual stack and exposes manualStackId on the feed", async () => {
    await scan(srv.base, photosDir);
    const ids = (await feedItems()).map((i) => i.id).slice(0, 2);
    const res = await fetch(`${srv.base}/api/stacks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids }),
    });
    expect(res.status).toBe(200);
    const { groupId, count } = await res.json();
    expect(count).toBe(2);

    const after = await feedItems();
    const grouped = after.filter((i) => ids.includes(i.id));
    expect(grouped.every((i) => i.manualStackId === groupId)).toBe(true);
  });

  it("dissolve sets keepSeparate on the feed", async () => {
    await scan(srv.base, photosDir);
    const ids = (await feedItems()).map((i) => i.id).slice(0, 2);
    const res = await fetch(`${srv.base}/api/stacks/dissolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids }),
    });
    expect((await res.json()).count).toBe(2);
    const after = await feedItems();
    expect(
      after.filter((i) => ids.includes(i.id)).every((i) => i.keepSeparate)
    ).toBe(true);
  });

  it("rejects a manual stack of fewer than 2 photos", async () => {
    await scan(srv.base, photosDir);
    const ids = (await feedItems()).map((i) => i.id).slice(0, 1);
    const res = await fetch(`${srv.base}/api/stacks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids }),
    });
    expect(res.status).toBe(400);
  });
});

describe("video support (ffmpeg) — scan, thumb, meta, Range", () => {
  let videoDir;
  let hasFfmpeg;

  beforeAll(async () => {
    const { default: ffmpegPath } = await import("ffmpeg-static");
    hasFfmpeg = await new Promise((resolve) => {
      if (!ffmpegPath) return resolve(false);
      const c = spawn(ffmpegPath, ["-version"], { stdio: "ignore" });
      c.on("error", () => resolve(false));
      c.on("close", (code) => resolve(code === 0));
    });
    if (!hasFfmpeg) return;
    videoDir = await mkdtemp(join(tmpdir(), "ag-video-"));
    await new Promise((resolve, reject) => {
      const c = spawn(
        ffmpegPath,
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc=duration=2:size=320x240:rate=10",
          join(videoDir, "clip.mp4"),
        ],
        { stdio: "ignore" }
      );
      c.on("error", reject);
      c.on("close", (code) =>
        code === 0 ? resolve() : reject(new Error(`gen ${code}`))
      );
    });
  });

  afterAll(async () => {
    if (videoDir) await rm(videoDir, { recursive: true, force: true });
  });

  it("scans an mp4 as kind:'video', posters it, probes duration, and streams Range", async () => {
    if (!hasFfmpeg) return; // ffmpeg-static binary unavailable → skip
    const body = await scan(srv.base, videoDir);
    const id = body.items[0].id;
    expect(body.items[0].kind).toBe("video");

    // Poster-frame thumbnail is a real JPEG.
    const thumb = await fetch(`${srv.base}/api/thumb/${id}?size=120`);
    expect(thumb.status).toBe(200);
    expect(thumb.headers.get("content-type")).toContain("image/jpeg");
    const bytes = new Uint8Array(await thumb.arrayBuffer());
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);

    // ffprobe metadata: duration + dimensions populated.
    const meta = await (await fetch(`${srv.base}/api/meta?ids=${id}`)).json();
    expect(meta[0].duration).toBeGreaterThan(1.5);
    expect(meta[0].width).toBe(320);
    expect(meta[0].height).toBe(240);

    // Full-file request advertises Range support.
    const full = await fetch(`${srv.base}/api/image/${id}`);
    expect(full.status).toBe(200);
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("content-type")).toBe("video/mp4");
    const totalSize = Number(full.headers.get("content-length"));

    // A byte-range request gets 206 with the right slice headers.
    const ranged = await fetch(`${srv.base}/api/image/${id}`, {
      headers: { Range: "bytes=0-99" },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe(`bytes 0-99/${totalSize}`);
    expect(ranged.headers.get("content-length")).toBe("100");

    // An unsatisfiable range → 416.
    const bad = await fetch(`${srv.base}/api/image/${id}`, {
      headers: { Range: `bytes=${totalSize + 10}-${totalSize + 20}` },
    });
    expect(bad.status).toBe(416);
  });
});

describe("GET /api/system/paths", () => {
  it("returns a non-empty home and a desktop under it", async () => {
    const res = await fetch(`${srv.base}/api/system/paths`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.home).toBe("string");
    expect(body.home.length).toBeGreaterThan(0);
    expect(body.desktop).toMatch(/Desktop$/);
  });
});

describe("GET /api/system/same-volume", () => {
  it("returns true for two paths under the same temp root", async () => {
    const root = await mkdtemp(join(tmpdir(), "ag-samevol-"));
    const a = join(root, "a");
    const b = join(root, "b");
    await mkdir(a);
    await mkdir(b);
    const res = await fetch(
      `${srv.base}/api/system/same-volume?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sameVolume).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it("returns null when a path doesn't exist, instead of 500ing", async () => {
    const root = await mkdtemp(join(tmpdir(), "ag-samevol-"));
    const missing = join(root, "does-not-exist");
    const res = await fetch(
      `${srv.base}/api/system/same-volume?a=${encodeURIComponent(root)}&b=${encodeURIComponent(missing)}`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sameVolume).toBeNull();
    await rm(root, { recursive: true, force: true });
  });
});

// --- The Add panel's subfolder checklist (choose what a recursive add imports)
//
// A recursive scan turns every directory with media into its own `folders` row,
// so the checklist is a 1:1 preview of those rows and `dirs` is the subset the
// user kept. The containment checks below are a security boundary, not a sanity
// check: `dirs` is user-supplied path input arriving over HTTP.
describe("subfolder selection", () => {
  let card;

  beforeAll(async () => {
    // <card>/DCIM/{a,b}.jpg, <card>/DCIM/raw/c.jpg, <card>/docs/notes.txt
    card = await mkdtemp(join(tmpdir(), "ag-card-"));
    await mkdir(join(card, "DCIM", "raw"), { recursive: true });
    await mkdir(join(card, "docs"), { recursive: true });
    const jpg = (path) =>
      sharp({
        create: {
          width: 16,
          height: 16,
          channels: 3,
          background: { r: 10, g: 10, b: 10 },
        },
      })
        .jpeg()
        .toFile(path);
    await jpg(join(card, "DCIM", "a.jpg"));
    await jpg(join(card, "DCIM", "b.jpg"));
    await jpg(join(card, "DCIM", "raw", "c.jpg"));
    await writeFile(join(card, "docs", "notes.txt"), "not a photo");
  });

  afterAll(async () => {
    await rm(card, { recursive: true, force: true });
  });

  const subdirs = (dir) =>
    fetch(`${srv.base}/api/fs/subdirs?dir=${encodeURIComponent(dir)}`);

  const scanDirs = (body) =>
    fetch(`${srv.base}/api/scan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const libraryPaths = async () =>
    (await (await fetch(`${srv.base}/api/library`)).json()).map((e) => e.path);

  describe("GET /api/fs/subdirs", () => {
    it("lists each directory with media, its depth and its count", async () => {
      const res = await subdirs(card);
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(body.map((d) => d.relPath).sort()).toEqual([
        "DCIM",
        join("DCIM", "raw"),
      ]);
      expect(body.find((d) => d.relPath === "DCIM").mediaCount).toBe(2);
      expect(body.find((d) => d.relPath === "DCIM").depth).toBe(1);
      expect(body.find((d) => d.relPath === join("DCIM", "raw")).depth).toBe(2);
    });

    it("omits a directory with no media — it would produce no folders row", async () => {
      const body = await (await subdirs(card)).json();
      expect(body.some((d) => d.relPath === "docs")).toBe(false);
    });

    it("404s a missing path, 400s a file, 400s a missing dir param", async () => {
      expect((await subdirs(join(card, "nope"))).status).toBe(404);
      expect((await subdirs(join(card, "DCIM", "a.jpg"))).status).toBe(400);
      expect((await fetch(`${srv.base}/api/fs/subdirs`)).status).toBe(400);
    });
  });

  describe("POST /api/scan with a dirs subset", () => {
    it("scans only the selected subdirs", async () => {
      const res = await scanDirs({
        dir: card,
        recursive: true,
        dirs: [join(card, "DCIM")], // deliberately excludes DCIM/raw
      });
      expect(res.status).toBe(202);
      const job = await waitJob((await res.json()).jobId);
      expect(job.status).toBe("done");

      const paths = await libraryPaths();
      expect(paths).toContain(join(card, "DCIM"));
      expect(paths).not.toContain(join(card, "DCIM", "raw"));
    });

    it("rejects an entry outside the scanned folder", async () => {
      const res = await scanDirs({
        dir: card,
        recursive: true,
        dirs: ["/etc"],
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/outside/i);
    });

    it("rejects a sibling that merely shares a name prefix", async () => {
      // The classic hole: a naive startsWith(card) would let `${card}X` through.
      const res = await scanDirs({
        dir: card,
        recursive: true,
        dirs: [card + "X"],
      });
      expect(res.status).toBe(400);
    });

    it("rejects a `..` traversal that escapes the scanned folder", async () => {
      const res = await scanDirs({
        dir: card,
        recursive: true,
        dirs: [join(card, "DCIM", "..", "..")],
      });
      expect(res.status).toBe(400);
    });

    it("rejects a non-array dirs", async () => {
      const res = await scanDirs({ dir: card, recursive: true, dirs: "DCIM" });
      expect(res.status).toBe(400);
    });

    it("without dirs, still scans the whole tree", async () => {
      const res = await scanDirs({ dir: card, recursive: true });
      expect(res.status).toBe(202);
      const job = await waitJob((await res.json()).jobId);
      expect(job.status).toBe("done");

      const paths = await libraryPaths();
      expect(paths).toContain(join(card, "DCIM"));
      expect(paths).toContain(join(card, "DCIM", "raw"));
    });
  });
});

describe("GET /api/video/:id — playable in the browser, or transcoded", () => {
  /** Build a real video with ffmpeg.
   *  `size` defaults to ODD (65x49) on purpose: H.264 4:2:0 rejects an odd width
   *  or height, and the first real file this feature met was 1200x675 — the
   *  transcode died with "height not divisible by 2". An even fixture would have
   *  sailed straight past it. (An H.264 SOURCE has to be even for the same
   *  reason — libx264 can't encode 65x49 either, which is how this comment got
   *  written twice.) */
  async function makeVideo(dir, name, args, size = "65x49") {
    const ffmpeg = (await import("ffmpeg-static")).default;
    const out = join(dir, name);
    await new Promise((resolve, reject) => {
      const p = spawn(ffmpeg, [
        "-nostdin",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `testsrc=size=${size}:rate=10:duration=1`,
        ...args,
        "-y",
        out,
      ]);
      p.on("error", reject);
      p.on("close", (c) =>
        c === 0 ? resolve() : reject(new Error(`ffmpeg ${c}`))
      );
    });
    return out;
  }

  it("transcodes an AVI/MPEG-4 clip — the one that plays sound and shows nothing", async () => {
    // The reported bug, end to end: Chromium has no MPEG-4 Part 2 decoder and
    // won't demux AVI, so this file is audible and invisible. It must come back
    // as a transcode job, not as a playable URL.
    const dir = await mkdtemp(join(tmpdir(), "ag-vid-"));
    await makeVideo(dir, "camcorder.avi", ["-c:v", "mpeg4"]);
    const body = await scan(srv.base, dir);
    const id = body.items[0].id;

    const res = await fetch(`${srv.base}/api/video/${id}`);
    expect(res.status).toBe(202);
    const { preparing, jobId, reason } = await res.json();
    expect(preparing).toBe(true);
    expect(reason).toMatch(/\.avi/); // tells the user WHY, not just "error"

    const job = await waitJob(jobId, { timeoutMs: 30000 });
    expect(job.status).toBe("done");

    // And now it plays: a real MP4 the browser can decode, servable with ranges.
    const play = await fetch(`${srv.base}${job.result.url}`, {
      headers: { range: "bytes=0-99" },
    });
    expect(play.status).toBe(206); // seeking works on the proxy, not just the original
    expect(play.headers.get("content-type")).toBe("video/mp4");

    // Asked again, it's already built — no second ffmpeg.
    const again = await fetch(`${srv.base}/api/video/${id}`);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ready: true });

    await rm(dir, { recursive: true, force: true });
  }, 40000);

  it("404s a preview request for a video instead of blowing up with a 500", async () => {
    // A video has no embedded EXIF preview — exifr THROWS when handed one — and
    // the grid falls back to /api/preview for any tile whose thumbnail is slow.
    // A video's thumbnail is an ffmpeg poster frame, so on a loaded machine it is
    // exactly the tile most likely to be slow: the fallback fired, the route 500'd,
    // and the page logged an error. It only ever showed up on CI, which is the
    // only machine slow enough — the failure was real, the timing was not.
    const dir = await mkdtemp(join(tmpdir(), "ag-vid-"));
    await makeVideo(dir, "camcorder.avi", ["-c:v", "mpeg4"]);
    const body = await scan(srv.base, dir);
    const id = body.items[0].id;

    const res = await fetch(`${srv.base}/api/preview/${id}`);
    expect(res.status).toBe(404); // "there is no preview here", not "we broke"

    await rm(dir, { recursive: true, force: true });
  }, 20000);

  it("plays an ordinary H.264 4:2:0 MP4 straight from disk — no transcode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ag-vid-"));
    await makeVideo(
      dir,
      "phone.mp4",
      ["-c:v", "libx264", "-pix_fmt", "yuv420p"],
      "64x48" // even: libx264 cannot ENCODE odd dimensions in the first place
    );
    const body = await scan(srv.base, dir);
    const id = body.items[0].id;

    const res = await fetch(`${srv.base}/api/video/${id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ready: true,
      url: `/api/image/${id}`, // the ORIGINAL: transcoding this would be waste
    });
    await rm(dir, { recursive: true, force: true });
  }, 30000);

  it("400s on a still image rather than pretending to prepare it", async () => {
    const body = await scan(srv.base, photosDir);
    const image = body.items.find((i) => i.kind === "image");
    const res = await fetch(`${srv.base}/api/video/${image.id}`);
    expect(res.status).toBe(400);
  });
});

describe("POST /api/enrich — the metadata sweep", () => {
  it("reads EXIF for every photo nobody has looked at, and reports it done", async () => {
    await scan(srv.base, photosDir);
    const db = getDb();
    const before = await (await fetch(`${srv.base}/api/enrich/pending`)).json();
    expect(before.pending).toBeGreaterThan(0);

    const res = await fetch(`${srv.base}/api/enrich`, { method: "POST" });
    expect(res.status).toBe(202);
    const { jobId, pending } = await res.json();
    expect(pending).toBe(before.pending);

    const job = await waitJob(jobId);
    expect(job.status).toBe("done");
    expect(job.result.read).toBe(before.pending);

    // Every photo now has dimensions — nothing is left un-read.
    const stillPending = db
      .prepare("SELECT COUNT(*) AS n FROM photos WHERE width IS NULL")
      .get().n;
    expect(stillPending).toBe(0);
    const after = await (await fetch(`${srv.base}/api/enrich/pending`)).json();
    expect(after.pending).toBe(0);
  });

  it("is a no-op when there is nothing left to read (no phantom job)", async () => {
    await scan(srv.base, photosDir);
    // Drain whatever is pending first (this file shares one DB across tests, so
    // an earlier sweep may already have read everything).
    const first = await (
      await fetch(`${srv.base}/api/enrich`, { method: "POST" })
    ).json();
    if (first.jobId) await waitJob(first.jobId);

    const res = await fetch(`${srv.base}/api/enrich`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jobId: null, pending: 0 });
  });

  it("marks an unreadable file as attempted, so the sweep can't loop on it forever", async () => {
    // Its OWN dir: dropping a file into the shared photosDir would reorder the
    // fixture and break every test that indexes into scanBody.items.
    const brokenDir = await mkdtemp(join(tmpdir(), "ag-broken-"));
    // A file sharp can't read (same shape as a genuine RAW header failure).
    await writeFile(join(brokenDir, "broken.cr2"), Buffer.from([0]));
    await scan(srv.base, brokenDir);

    const { jobId } = await (
      await fetch(`${srv.base}/api/enrich`, { method: "POST" })
    ).json();
    const job = await waitJob(jobId);
    expect(job.status).toBe("done");

    // width 0, not NULL: the sweep considers it read and never returns to it.
    const db = getDb();
    const row = db
      .prepare(
        `SELECT width FROM photos WHERE filename = 'broken.cr2' AND stale = 0`
      )
      .get();
    expect(row.width).toBe(0);
    const again = await (await fetch(`${srv.base}/api/enrich/pending`)).json();
    expect(again.pending).toBe(0);
    await rm(brokenDir, { recursive: true, force: true });
  });
});

describe("POST /api/enrich { ids } — re-read the selected photos", () => {
  it("re-reads photos it has ALREADY read (the sweep's sentinel must not block it)", async () => {
    const scanBody = await scan(srv.base, photosDir);
    const id = scanBody.items[0].id;
    const db = getDb();

    // Read it once, then corrupt the stored row behind the app's back — this
    // stands in for "the file changed on disk since we indexed it".
    await fetch(`${srv.base}/api/meta?ids=${id}`);
    db.prepare(`UPDATE photos SET width = 1, height = 1 WHERE id = ?`).run(id);

    // A sweep would skip this photo entirely: width is set, so it looks done.
    // The re-read must look again anyway.
    const res = await fetch(`${srv.base}/api/enrich`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [id] }),
    });
    expect(res.status).toBe(202);
    const { jobId, pending } = await res.json();
    expect(pending).toBe(1);
    const job = await waitJob(jobId);
    expect(job.status).toBe("done");
    expect(job.result.read).toBe(1);

    // Back to the truth on disk (the fixtures are 48x32).
    const row = db
      .prepare("SELECT width, height FROM photos WHERE id = ?")
      .get(id);
    expect(row).toMatchObject({ width: 48, height: 32 });
  });

  it("rejects a malformed or empty id list instead of silently doing nothing", async () => {
    const bad = await fetch(`${srv.base}/api/enrich`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: "3" }),
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/array/);

    const empty = await fetch(`${srv.base}/api/enrich`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [] }),
    });
    expect(empty.status).toBe(400);
  });
});

describe("GET /api/missing", () => {
  it("lists stale rows on a mounted volume; dismiss tombstones them", async () => {
    const db = getDb();
    // uuid = NULL → isVolumeMounted takes its existsSync(last_mount_path)
    // fallback (internal-disk style), which tmpdir() satisfies deterministically.
    db.prepare(
      `INSERT INTO volumes (id, label, uuid, last_mount_path, last_seen_at) VALUES (9, 'v', NULL, ?, ?)`
    ).run(tmpdir(), Date.now()); // a mounted path
    // Insert a folder on that volume with one stale photo.
    const fid = db
      .prepare(
        `INSERT INTO folders (abs_path, volume_id, last_scanned_at) VALUES (?, 9, ?)`
      )
      .run(tmpdir(), Date.now()).lastInsertRowid;
    const pid = db
      .prepare(
        `INSERT INTO photos (folder_id, filename, size, mtime, kind, stale) VALUES (?, 'g.jpg', 1, 1, 'image', 1)`
      )
      .run(fid).lastInsertRowid;

    const list = await (await fetch(`${srv.base}/api/missing`)).json();
    expect(list.items.some((r) => r.id === pid)).toBe(true);

    const res = await fetch(`${srv.base}/api/missing/dismiss`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [pid] }),
    });
    expect(await res.json()).toEqual({ dismissed: 1 });
    const after = await (await fetch(`${srv.base}/api/missing`)).json();
    expect(after.items.some((r) => r.id === pid)).toBe(false);
  });
});

describe("POST /api/missing/relocate + /api/missing/carry", () => {
  it("relocate repoints a stale row to a real file and clears stale", async () => {
    const db = getDb();
    const destDir = await mkdtemp(join(tmpdir(), "ag-reloc-"));
    const destFile = join(destDir, "moved.jpg");
    await writeFile(destFile, "x");
    const fid = db
      .prepare(
        `INSERT INTO folders (abs_path, volume_id, last_scanned_at) VALUES ('/gone/orig', NULL, ?)`
      )
      .run(Date.now()).lastInsertRowid;
    const pid = db
      .prepare(
        `INSERT INTO photos (folder_id, filename, size, mtime, kind, stale) VALUES (?, 'moved.jpg', 1, 1, 'image', 1)`
      )
      .run(fid).lastInsertRowid;
    try {
      const res = await fetch(`${srv.base}/api/missing/relocate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: pid, destAbsPath: destFile }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ relocated: true, id: pid });
      expect(
        db.prepare("SELECT stale FROM photos WHERE id = ?").get(pid).stale
      ).toBe(0);
    } finally {
      await rm(destDir, { recursive: true, force: true });
    }
  });

  it("relocate 409s when the destination holds a different rated photo of that name", async () => {
    const db = getDb();
    const destDir = await mkdtemp(join(tmpdir(), "ag-reloc-clash-"));
    const destFile = join(destDir, "clash.jpg");
    await writeFile(destFile, "x");
    // The destination folder already indexes a DIFFERENT, rated photo named clash.jpg.
    const destFid = db
      .prepare(
        `INSERT INTO folders (abs_path, volume_id, last_scanned_at) VALUES (?, NULL, ?)`
      )
      .run(destDir, Date.now()).lastInsertRowid;
    db.prepare(
      `INSERT INTO photos (folder_id, filename, size, mtime, kind, rating) VALUES (?, 'clash.jpg', 9, 9, 'image', 5)`
    ).run(destFid);
    // The vanished (stale) photo we're trying to relocate onto that slot.
    const srcFid = db
      .prepare(
        `INSERT INTO folders (abs_path, volume_id, last_scanned_at) VALUES ('/gone/src', NULL, ?)`
      )
      .run(Date.now()).lastInsertRowid;
    const pid = db
      .prepare(
        `INSERT INTO photos (folder_id, filename, size, mtime, kind, stale) VALUES (?, 'clash.jpg', 1, 1, 'image', 1)`
      )
      .run(srcFid).lastInsertRowid;
    try {
      const res = await fetch(`${srv.base}/api/missing/relocate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: pid, destAbsPath: destFile }),
      });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/already has/);
      // Stale row untouched.
      expect(
        db.prepare("SELECT stale FROM photos WHERE id = ?").get(pid).stale
      ).toBe(1);
    } finally {
      await rm(destDir, { recursive: true, force: true });
    }
  });

  it("carry copies metadata from one row to an unannotated other", async () => {
    const db = getDb();
    const fid = db
      .prepare(
        `INSERT INTO folders (abs_path, volume_id, last_scanned_at) VALUES ('/carry/src', NULL, ?)`
      )
      .run(Date.now()).lastInsertRowid;
    const fromId = db
      .prepare(
        `INSERT INTO photos (folder_id, filename, size, mtime, kind, rating) VALUES (?, 'c.jpg', 1, 1, 'image', 5)`
      )
      .run(fid).lastInsertRowid;
    const toId = db
      .prepare(
        `INSERT INTO photos (folder_id, filename, size, mtime, kind, rating) VALUES (?, 'c2.jpg', 1, 1, 'image', 0)`
      )
      .run(fid).lastInsertRowid;
    const res = await fetch(`${srv.base}/api/missing/carry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fromId, toId }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ carried: true });
    expect(
      db.prepare("SELECT rating FROM photos WHERE id = ?").get(toId).rating
    ).toBe(5);
  });
});

describe("the destructive library actions refuse a second run (#281)", () => {
  /**
   * NOT TESTED HERE: that a second reset while one runs gets a 409.
   *
   * The refusal exists (`resetInFlight` in `api.js`) and matters — a reset that
   * looked like a no-op is exactly what makes someone press it again. But it
   * cannot be asserted deterministically at this fixture's size: a handful of
   * photos wipes in well under a millisecond, so the first run has finished and
   * cleared the flag before a concurrently-issued second request is handled.
   * Both come back 200, and the test would be asserting the fixture's speed
   * rather than the latch.
   *
   * Making it deterministic needs either a library large enough to still be
   * running (slow, and sized by guesswork) or a seam to hold the first run
   * open. Recorded rather than shipped as a flake, and rather than deleted
   * silently.
   */
  it("knows its total the moment the job exists, not one tick later (#208)", async () => {
    // A bar that is indeterminate for the first batch is indeterminate at
    // exactly the moment the user is deciding whether the thing has hung —
    // which is the entire complaint in #281. So `total` is set at
    // `registry.create`, and the two phases share one running total rather
    // than each resetting the bar to zero.
    await scan(srv.base, photosDir);
    const photos = getDb().prepare(`SELECT COUNT(*) c FROM photos`).get().c;
    expect(photos).toBeGreaterThan(0);

    const res = await fetch(`${srv.base}/api/library/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    const { jobId } = await res.json();

    const { jobs } = await (await fetch(`${srv.base}/api/jobs`)).json();
    const job = jobs.find((j) => j.id === jobId);
    expect(job).toBeTruthy();
    // Photos plus thumbnails: one bar across both phases.
    expect(job.total).toBeGreaterThanOrEqual(photos);
    expect(job.done).toBeLessThanOrEqual(job.total);

    await waitForJobDone(srv.base, jobId);
  });

  it("still refuses without the confirmation, before creating any job", async () => {
    // The refusal must come BEFORE registry.create, or a rejected request
    // leaves a row that appears and immediately fails.
    const before = (await (await fetch(`${srv.base}/api/jobs`)).json()).jobs
      .length;
    const res = await fetch(`${srv.base}/api/library/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const after = (await (await fetch(`${srv.base}/api/jobs`)).json()).jobs
      .length;
    expect(after).toBe(before);
  });
});
