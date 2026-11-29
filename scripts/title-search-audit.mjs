#!/usr/bin/env node
// Title search recall audit for highway-lyrics.
//
// For every song title in the Highway.lyrics collection, runs BOTH the
// legacy $text-only pipeline and the hybrid pipeline from
// src/lib/songs.ts `searchSongs()` (exact/contains title matches first,
// then $text with a relative score cut), and checks whether the song
// itself appears in the top N results of each. Reports recall for both
// plus per-title rank movement (improved / same / worse).
//
// NOTE: hybridSearch() below intentionally mirrors src/lib/songs.ts.
// If that function changes, update this file to match.
//
// Usage: node scripts/title-search-audit.mjs [--top N] [--minSimilarity X]
import { MongoClient } from "mongodb";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

// --- minimal .env loader (avoids adding a dotenv dependency) ---
function loadEnvFile(path) {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return;
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const i = trimmed.indexOf("=");
    const key = trimmed.slice(0, i).trim();
    let val = trimmed.slice(i + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadEnvFile(join(ROOT, ".env"));

const TOP_N = Number(process.argv.find((a) => a.startsWith("--top="))?.split("=")[1] ?? 10);
const MIN_SIMILARITY = Number(
  process.argv.find((a) => a.startsWith("--minSimilarity="))?.split("=")[1] ?? 0.5
);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Legacy pipeline: pure $text with an absolute score floor.
async function legacySearch(collection, searchKey, minSimilarity) {
  return collection
    .aggregate([
      { $match: { $text: { $search: searchKey } } },
      { $addFields: { score: { $meta: "textScore" } } },
      { $match: { score: { $gte: minSimilarity } } },
      { $sort: { score: { $meta: "textScore" } } },
    ])
    .toArray();
}

// Mirror of the hybrid searchSongs() in src/lib/songs.ts.
async function hybridSearch(collection, searchKey, minSimilarity) {
  const query = (searchKey ?? "").trim();
  if (!query) return [];
  const threshold = Math.min(Math.max(Number(minSimilarity) || 0, 0), 1);
  const escaped = escapeRegExp(query);
  const [exactTitleMatches, titleMatches, textMatches] = await Promise.all([
    collection.find({ title: { $regex: `^${escaped}$`, $options: "i" } }).toArray(),
    collection.find({ title: { $regex: escaped, $options: "i" } }).toArray(),
    collection
      .aggregate([
        { $match: { $text: { $search: query } } },
        { $addFields: { score: { $meta: "textScore" } } },
        { $sort: { score: { $meta: "textScore" } } },
      ])
      .toArray(),
  ]);
  const seen = new Set();
  const merged = [];
  const pushUnique = (doc) => {
    const id = String(doc._id);
    if (!seen.has(id)) {
      seen.add(id);
      merged.push(doc);
    }
  };
  exactTitleMatches.forEach(pushUnique);
  titleMatches.forEach(pushUnique);
  const topScore =
    textMatches.length > 0 && typeof textMatches[0].score === "number" ? textMatches[0].score : 0;
  textMatches.forEach((doc) => {
    const score = typeof doc.score === "number" ? doc.score : topScore;
    if (score >= threshold * topScore) pushUnique(doc);
  });
  return merged;
}

const rankOf = (results, id) => results.findIndex((r) => String(r._id) === id);

const client = new MongoClient(process.env.MONGODB_URI ?? "", {
  serverSelectionTimeoutMS: 20000,
});

try {
  await client.connect();
  const collection = client.db("Highway").collection("lyrics");
  const allSongs = await collection
    .find({}, { projection: { title: 1 } })
    .sort({ title: 1 })
    .toArray();
  console.log(`Auditing ${allSongs.length} titles (top=${TOP_N}, minSimilarity=${MIN_SIMILARITY})...`);

  const rows = [];
  let checked = 0;
  for (const song of allSongs) {
    const id = String(song._id);
    let legacy = [];
    let hybrid = [];
    try {
      legacy = await legacySearch(collection, song.title, MIN_SIMILARITY);
    } catch (err) {
      rows.push({ _id: id, title: song.title, legacyRank: "error", hybridRank: -2 });
      continue;
    }
    try {
      hybrid = await hybridSearch(collection, song.title, MIN_SIMILARITY);
    } catch (err) {
      rows.push({ _id: id, title: song.title, legacyRank: rankOf(legacy, id), hybridRank: "error" });
      continue;
    }
    rows.push({
      _id: id,
      title: song.title,
      legacyRank: rankOf(legacy, id),
      legacyTotal: legacy.length,
      hybridRank: rankOf(hybrid, id),
      hybridTotal: hybrid.length,
    });
    checked += 1;
    if (checked % 100 === 0) console.log(`  ...${checked}/${allSongs.length}`);
  }

  const inTop = (r) => typeof r === "number" && r >= 0 && r < TOP_N;
  const legacyHits = rows.filter((r) => inTop(r.legacyRank)).length;
  const hybridHits = rows.filter((r) => inTop(r.hybridRank)).length;
  const bothFound = rows.filter((r) => typeof r.legacyRank === "number" && r.legacyRank >= 0 && typeof r.hybridRank === "number" && r.hybridRank >= 0);
  const improved = bothFound.filter((r) => r.hybridRank < r.legacyRank);
  const worse = bothFound.filter((r) => r.hybridRank > r.legacyRank);
  const misses = rows.filter((r) => !inTop(r.hybridRank));

  const report = {
    generatedAt: new Date().toISOString(),
    topN: TOP_N,
    minSimilarity: MIN_SIMILARITY,
    totalTitles: allSongs.length,
    legacyRecallAtTop: legacyHits / allSongs.length,
    hybridRecallAtTop: hybridHits / allSongs.length,
    rankMovement: { improved: improved.length, same: bothFound.length - improved.length - worse.length, worse: worse.length },
    worseTitles: worse.map((r) => ({ title: r.title, legacyRank: r.legacyRank, hybridRank: r.hybridRank })),
    missCount: misses.length,
    misses: misses.map((r) => ({
      _id: r._id,
      title: r.title,
      reason: r.hybridTotal === 0 ? "zero-results" : "ranked-below-top",
      rank: r.hybridRank,
      totalResults: r.hybridTotal,
    })),
  };
  const outPath = join(HERE, "title-search-audit.report.json");
  writeFileSync(outPath, JSON.stringify(report, null, 2));

  console.log(`\nLegacy recall@${TOP_N}: ${legacyHits}/${allSongs.length} (${(report.legacyRecallAtTop * 100).toFixed(1)}%)`);
  console.log(`Hybrid recall@${TOP_N}: ${hybridHits}/${allSongs.length} (${(report.hybridRecallAtTop * 100).toFixed(1)}%)`);
  console.log(`Rank movement (both found): improved=${improved.length} same=${bothFound.length - improved.length - worse.length} worse=${worse.length}`);
  if (worse.length > 0) {
    console.log("Worse titles:");
    for (const r of report.worseTitles) console.log(`  legacy=${r.legacyRank} hybrid=${r.hybridRank} :: ${r.title}`);
  }
  console.log(`Hybrid misses: ${misses.length}`);
  for (const m of report.misses) console.log(`  rank=${m.rank} total=${m.totalResults} :: ${m.title}`);
  console.log(`\nFull report written to ${outPath}`);
} finally {
  await client.close();
}
