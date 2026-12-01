/**
 * College data access — Firestore is the source of truth.
 *
 * Documents live in the `colleges` collection, keyed by slug. The catalogue is
 * already loaded there; the admin panel at /admin/colleges is the way records
 * change.
 *
 * The bundled JSON stays as a fallback for two cases only: no Firebase
 * credentials (a fresh checkout, or a preview build), and an empty collection
 * (credentials present but not seeded yet). Both render the site rather than
 * showing an empty catalogue — but neither is editable, and the admin panel
 * says so.
 *
 * Reads are cached across requests and invalidated by tag, so a page render
 * doesn't pull 190 documents every time. Every mutation calls
 * `updateTag(COLLEGES_TAG)`, which gives the admin read-your-own-writes — the
 * page they land on after saving shows the edit, not a stale copy. That does
 * mean mutations must be called from a Server Action; nothing else may.
 */
import "server-only";
import { unstable_cache, unstable_noStore, updateTag } from "next/cache";
import { getAdminDb } from "./firebaseAdmin";
import seedJson from "@/data/colleges.json";
import {
  citiesIn,
  countByStreamIn,
  normaliseCollege,
  relatedIn,
  selectColleges,
  slugify,
  topInStream,
  type College,
  type Filters,
  type Stream,
} from "./colleges";

export const COLLECTION = "colleges";
export const COLLEGES_TAG = "colleges";

/**
 * How long a cached read survives without an explicit invalidation.
 *
 * This number is a quota decision, not a freshness one. A refresh reads the
 * whole collection, so it costs one Firestore document read per college — 192
 * at the time of writing. At the old five-minute TTL that was
 * `288 refreshes × 192 = 55,296` reads a day with nobody visiting the site,
 * against a free-tier allowance of 50,000. The project ran itself out of quota
 * every day, and once it did, every read failed with RESOURCE_EXHAUSTED: the
 * public site fell back to bundled data (losing the admin-uploaded Cloudinary
 * photos, which only exist on the Firestore records) and the admin login could
 * not count accounts, so it showed "Sign-in is unavailable".
 *
 * An hour brings that to 24 × 192 = 4,608 a day. Freshness does not suffer,
 * because every mutation calls `updateTag(COLLEGES_TAG)` and the next read
 * repopulates immediately — the TTL only governs edits made outside the admin
 * panel, straight in the Firebase console.
 */
const TTL_SECONDS = 3600;

export type Source = "firestore" | "bundled";
export type Result<T = void> = { ok: true; value: T } | { ok: false; error: string };

const bundled: College[] = (seedJson as unknown[]).map(normaliseCollege);

/* --------------------------------- reads -------------------------------- */

async function read(): Promise<{ colleges: College[]; source: Source }> {
  const db = getAdminDb();
  // Throw rather than return the bundled list: whatever this returns is cached
  // for the TTL. A build with no Firebase credentials (e.g. Cloudflare's build
  // step) would otherwise ship the bundled seed as the cached catalogue.
  if (!db) throw new Error("Firestore is not configured");

  // Deliberately unguarded: a read that fails has to propagate so the cache
  // below stores nothing. See `cachedRead`.
  const snap = await db.collection(COLLECTION).get();
  // An empty collection means "not seeded", not "no colleges" — showing the
  // bundled list beats showing an empty site.
  if (snap.empty) return { colleges: bundled, source: "bundled" };
  return { colleges: snap.docs.map((d) => normaliseCollege(d.data())), source: "firestore" };
}

const cachedRead = unstable_cache(read, ["colleges:all"], {
  tags: [COLLEGES_TAG],
  revalidate: TTL_SECONDS,
});

/**
 * The cached read, with the Firestore outage fallback wrapped *around* the
 * cache rather than inside it.
 *
 * The distinction matters. If `read()` swallowed the error and returned the
 * bundled list, that fallback would be cached for the full TTL — so a blip, or
 * a daily quota reset, would leave the site showing bundled data (no uploaded
 * photos, no admin edits) for an hour after Firestore was healthy again.
 * Letting the error out means nothing is stored and the very next request
 * tries Firestore afresh, so recovery is immediate.
 */
async function readOrFallBack(): Promise<{ colleges: College[]; source: Source }> {
  try {
    return await cachedRead();
  } catch (err) {
    console.error("Firestore college read failed; using bundled data:", err);
    // Don't let a page built from the fallback be cached or prerendered; the
    // next request should try Firestore again.
    unstable_noStore();
    return { colleges: bundled, source: "bundled" };
  }
}

export async function getAllColleges(): Promise<College[]> {
  return (await readOrFallBack()).colleges;
}

/** Which store the current list came from — surfaced in the admin panel. */
export async function collegesSource(): Promise<Source> {
  return (await readOrFallBack()).source;
}

/**
 * One college, read as one document.
 *
 * This used to be `(await getAllColleges()).find(...)`, which is a whole-
 * collection read — 192 billed document reads to return a single record. That
 * is what made editing expensive: opening a college in the admin cost 192
 * reads, saving it invalidated the collection cache, and the redirect back to
 * the list spent another 192. Editing the catalogue once, to add photos, ran
 * to roughly 384 reads per college and exhausted a day's free quota well
 * before the last one.
 *
 * Documents are keyed by slug, so the lookup is a direct `doc(slug).get()`:
 * one read, cached under its own key so a miss on one college does not drag
 * the other 191 along with it. The shared COLLEGES_TAG still clears it on
 * every save, so the admin keeps read-your-own-writes.
 */
export async function getCollege(slug: string): Promise<College | undefined> {
  const id = slugify(slug);
  if (!id) return undefined;

  const db = getAdminDb();
  if (!db) {
    unstable_noStore();
    return bundled.find((c) => c.slug === id);
  }

  try {
    const doc = await unstable_cache(
      async () => {
        const snap = await db.collection(COLLECTION).doc(id).get();
        return snap.exists ? (snap.data() as Record<string, unknown>) : null;
      },
      ["college", id],
      { tags: [COLLEGES_TAG], revalidate: TTL_SECONDS },
    )();

    // A slug Firestore does not know may still be in the bundled seed — a
    // college the catalogue has but nobody has saved through the admin yet.
    return doc ? normaliseCollege(doc) : bundled.find((c) => c.slug === id);
  } catch (err) {
    console.error(`Firestore read failed for college "${id}"; using bundled data:`, err);
    unstable_noStore();
    return bundled.find((c) => c.slug === id);
  }
}

export async function getCities(): Promise<string[]> {
  return citiesIn(await getAllColleges());
}

export async function countByStream(): Promise<Record<string, number>> {
  return countByStreamIn(await getAllColleges());
}

export async function filterColleges(f: Filters): Promise<College[]> {
  return selectColleges(await getAllColleges(), f);
}

export async function topByStream(stream: Stream, limit = 10): Promise<College[]> {
  return topInStream(await getAllColleges(), stream, limit);
}

export async function relatedColleges(c: College, limit = 6): Promise<College[]> {
  return relatedIn(await getAllColleges(), c, limit);
}

/* ------------------------------- mutations ------------------------------ */

/**
 * Firestore rejects `undefined` values outright, and the College type uses
 * `undefined` for absent optional fields. Drop them rather than storing nulls,
 * which would change how `fee_source` reads back.
 */
function forFirestore(c: College): Record<string, unknown> {
  return Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined));
}

/**
 * Create or replace a college. `previousSlug` is the slug the form was opened
 * with: when the admin renames a college its slug changes, and the old document
 * has to go or the site shows both.
 */
export async function saveCollege(
  input: unknown,
  opts: { previousSlug?: string; by?: string } = {},
): Promise<Result<College>> {
  const db = getAdminDb();
  if (!db) {
    return {
      ok: false,
      error:
        "Firebase is not configured, so colleges can't be edited. Set the FIREBASE_* variables " +
        "in .env.local and restart the server.",
    };
  }

  const college = normaliseCollege(input);
  if (!college.name.trim() || college.name === "Untitled college") {
    return { ok: false, error: "A college needs a name." };
  }
  if (!college.slug) {
    return { ok: false, error: "Couldn't build a URL slug from that name. Add one manually." };
  }

  const previous = opts.previousSlug ? slugify(opts.previousSlug) : null;

  // Renaming onto an existing slug would silently overwrite that college.
  if (college.slug !== previous) {
    const clash = await db.collection(COLLECTION).doc(college.slug).get();
    if (clash.exists) {
      return { ok: false, error: `A college already uses the URL "/colleges/${college.slug}".` };
    }
  }

  const record: College = {
    ...college,
    updatedAt: new Date().toISOString(),
    updatedBy: opts.by ?? "admin",
  };

  await db.collection(COLLECTION).doc(record.slug).set(forFirestore(record));
  if (previous && previous !== record.slug) {
    await db.collection(COLLECTION).doc(previous).delete();
  }

  updateTag(COLLEGES_TAG);
  return { ok: true, value: record };
}

export async function deleteCollege(slug: string): Promise<Result> {
  const db = getAdminDb();
  if (!db) return { ok: false, error: "Firebase is not configured." };

  const id = slugify(slug);
  if (!id) return { ok: false, error: "No such college." };

  await db.collection(COLLECTION).doc(id).delete();
  updateTag(COLLEGES_TAG);
  return { ok: true, value: undefined };
}
