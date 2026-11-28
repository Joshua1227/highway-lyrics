import { Collection, Db, MongoClient, ObjectId } from "mongodb";
import clientPromise from "./mongodb";

let db: Db;
let client: MongoClient;
let songs: Collection<Record<string, unknown>>;

async function init() {
  if (db) {
    return;
  }
  try {
    client = await clientPromise;
    db = client.db("Highway");
    songs = db.collection("lyrics");
    await ensureTitleTextIndex();
  } catch (e) {
    console.error(e);
    throw new Error("Failed to connect to the database");
  }
}

const TITLE_TEXT_INDEX_NAME = "title_text_lyrics_text";

// Weights live on the index, not the query ($text takes no weights
// parameter), so the app ensures them here on every cold start instead of
// requiring a manual migration script on production. createIndex with
// identical options is a server-side no-op; only a real spec change
// (code 85) triggers a drop + recreate. Any other failure (e.g. a
// least-privilege DB role without index rights) only warns: the
// title-regex tiers in searchSongs() don't depend on these weights.
export async function ensureTitleTextIndex() {
  const spec: { [key: string]: "text" } = { title: "text", lyrics: "text" };
  const options = {
    name: TITLE_TEXT_INDEX_NAME,
    weights: { title: 10, lyrics: 1 },
  };
  try {
    await songs.createIndex(spec, options);
  } catch (error) {
    const { code, codeName } = error as { code?: unknown; codeName?: unknown };
    if (code === 85 || codeName === "IndexOptionsConflict") {
      await songs.dropIndex(TITLE_TEXT_INDEX_NAME);
      await songs.createIndex(spec, options);
    } else {
      console.warn("Using existing search index as-is:", error);
    }
  }
}

(async () => {
  await init();
  console.log("Connected to the database");
})();

export async function getAllSongs() {
  try {
    if (!songs) {
      await init();
    }
    const allSongs = await songs
      .find({})
      .map((song) => ({ ...song, _id: song._id.toString() }))
      .sort({ title: 1 })
      .toArray();
    return { songs: allSongs };
  } catch (error) {
    console.error("Error fetching songs:", error);
    return { error: "Failed to fetch songs" };
  }
}

export async function getSongById(songId: string) {
  try {
    if (!songs) {
      await init();
    }
    const query = { _id: new ObjectId(songId) };
    const songWithLyrics = await songs.findOne(query);
    return { song: songWithLyrics };
  } catch (error) {
    console.error("Error fetching song:", error);
    return { error: "Failed to fetch song" };
  }
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function searchSongs(searchKey: string, minSimilarity = 0.5) {
  try {
    if (!songs) {
      await init();
    }
    const query = (searchKey ?? "").trim();
    if (!query) {
      return { error: "Failed to search songs" };
    }
    // minSimilarity is a relative cut in [0, 1]: a text match is kept when
    // its score is at least this fraction of the best text score. A raw
    // $meta textScore is an unbounded relevance value, not a 0-1 similarity,
    // so it must never be compared against a fixed threshold.
    const threshold = Math.min(Math.max(Number(minSimilarity) || 0, 0), 1);
    const escaped = escapeRegExp(query);
    // Exact title matches first: $text skips English stop words, so titles
    // made only of stop words (e.g. "ABOVE ALL", "YOU") are invisible to it.
    const [exactTitleMatches, titleMatches, textMatches] = await Promise.all([
      songs.find({ title: { $regex: `^${escaped}$`, $options: "i" } }).toArray(),
      songs.find({ title: { $regex: escaped, $options: "i" } }).toArray(),
      songs
        .aggregate([
          { $match: { $text: { $search: query } } },
          {
            $addFields: {
              score: { $meta: "textScore" },
            },
          },
          { $sort: { score: { $meta: "textScore" } } },
        ])
        .toArray(),
    ]);
    const seen = new Set<string>();
    const merged: Record<string, unknown>[] = [];
    const pushUnique = (doc: Record<string, unknown>) => {
      const id = String(doc._id);
      if (!seen.has(id)) {
        seen.add(id);
        merged.push(doc);
      }
    };
    exactTitleMatches.forEach(pushUnique);
    titleMatches.forEach(pushUnique);
    const topScore =
      textMatches.length > 0 && typeof textMatches[0].score === "number"
        ? (textMatches[0].score as number)
        : 0;
    textMatches.forEach((doc) => {
      const score = typeof doc.score === "number" ? (doc.score as number) : topScore;
      if (score >= threshold * topScore) {
        pushUnique(doc);
      }
    });
    return { songs: merged };
  } catch (error) {
    console.error("Error searching songs:", error);
    return { error: "Failed to search songs" };
  }
}

export async function postNewSong(title: string, lyrics: string) {
  try {
    if (!songs) {
      await init();
    }
    const newSong = {
      title,
      lyrics,
      createdAt: new Date(),
      updatedAt: new Date(),
      addedby: "frontend User",
      approvedby: "bo auth",
    };
    const result = await songs.insertOne(newSong);
    return { success: true, insertedId: result.insertedId.toString() };
  } catch (error) {
    console.error("Error posting new song:", error);
    return { success: false, error: "Failed to post new song" };
  }
}

export async function updateSong(songId: string, title: string, lyrics: string) {
  try {
    if (!songs) {
      await init();
    }
    const result = await songs.updateOne(
      { _id: new ObjectId(songId) },
      {
        $set: {
          title,
          lyrics,
          updatedAt: new Date(),
        },
      }
    );
    return { success: true, matchedCount: result.matchedCount, modifiedCount: result.modifiedCount };
  } catch (error) {
    console.error("Error updating song:", error);
    return { success: false, error: "Failed to update song" };
  }
}
