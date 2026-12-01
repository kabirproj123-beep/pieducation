// OpenNext adapter config for Cloudflare Workers.
// https://opennext.js.org/cloudflare/caching
//   R2 holds ISR / unstable_cache entries (the bucket is created automatically
//   on deploy). Tag revalidation (updateTag / revalidatePath) and background ISR
//   run on Durable Objects, which need no pre-created resources.
import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import r2IncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache";
import doShardedTagCache from "@opennextjs/cloudflare/overrides/tag-cache/do-sharded-tag-cache";
import doQueue from "@opennextjs/cloudflare/overrides/queue/do-queue";

export default {
  ...defineCloudflareConfig({
    incrementalCache: r2IncrementalCache,
    tagCache: doShardedTagCache({ baseShardSize: 4 }),
    queue: doQueue,
  }),
  // `npm run build` runs the OpenNext build, which in turn runs this — so any
  // build command (npm run build, or opennextjs-cloudflare build) works.
  buildCommand: "npx next build",
};
