#!/usr/bin/env node
// Ensures the lyrics text index weights titles above lyrics.
//
// MongoDB cannot alter a text index in place, so this drops
// `title_text_lyrics_text` and recreates it. Run with --revert to restore
// the original weights (title 1 / lyrics 1).
//
// Usage:
//   node scripts/ensure-search-index.mjs          # weights title:10 lyrics:1
//   node scripts/ensure-search-index.mjs --revert # weights title:1  lyrics:1
import { MongoClient } from "mongodb";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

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
loadEnvFile(join(HERE, "..", ".env"));

const INDEX_NAME = "title_text_lyrics_text";
const revert = process.argv.includes("--revert");
const weights = revert ? { lyrics: 1, title: 1 } : { lyrics: 1, title: 10 };

const client = new MongoClient(process.env.MONGODB_URI ?? "", {
  serverSelectionTimeoutMS: 20000,
});

try {
  await client.connect();
  const collection = client.db("Highway").collection("lyrics");
  console.log("Before:", JSON.stringify((await collection.indexes()).filter((ix) => ix.name === INDEX_NAME)));
  try {
    await collection.dropIndex(INDEX_NAME);
    console.log(`Dropped index ${INDEX_NAME}`);
  } catch (err) {
    if (err?.codeName !== "IndexNotFound") throw err;
    console.log(`Index ${INDEX_NAME} did not exist, creating fresh`);
  }
  await collection.createIndex(
    { title: "text", lyrics: "text" },
    {
      name: INDEX_NAME,
      weights,
      default_language: "english",
      language_override: "language",
    }
  );
  console.log("After: ", JSON.stringify((await collection.indexes()).filter((ix) => ix.name === INDEX_NAME)));
} finally {
  await client.close();
}
