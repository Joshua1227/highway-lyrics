import { vi } from "vitest";
import { searchSongs } from "../songs";

const state = vi.hoisted(() => ({
  exactMatches: [] as Record<string, unknown>[],
  titleMatches: [] as Record<string, unknown>[],
  textMatches: [] as Record<string, unknown>[],
  textThrows: false,
}));

// Mock the mongodb client promise with programmable per-tier results.
// The two find() calls are told apart by their filter: the exact-title
// lookup anchors its regex with ^...$.
vi.mock("../mongodb", () => ({
  __esModule: true,
  default: Promise.resolve({
    db: vi.fn().mockReturnValue({
      collection: vi.fn().mockReturnValue({
        find: vi.fn().mockImplementation((filter: Record<string, { $regex?: string }>) => ({
          toArray: async () => {
            const rx = String(filter?.title?.$regex ?? "");
            return rx.startsWith("^") ? state.exactMatches : state.titleMatches;
          },
        })),
        aggregate: vi.fn().mockImplementation(() => ({
          toArray: async () => {
            if (state.textThrows) {
              throw new Error("text index unavailable");
            }
            return state.textMatches;
          },
        })),
      }),
    }),
  }),
}));

const song = (_id: string, title: string, score?: number) => ({
  _id,
  title,
  lyrics: "lyrics",
  ...(score === undefined ? {} : { score }),
});

beforeEach(() => {
  state.exactMatches = [];
  state.titleMatches = [];
  state.textMatches = [];
  state.textThrows = false;
});

describe("searchSongs hybrid ranking", () => {
  test("puts the exact title match first even when $text ranks it lower", async () => {
    const target = song("2", "ALL I NEED IS YOU", 1.777);
    state.exactMatches = [song("2", "ALL I NEED IS YOU")];
    state.titleMatches = [song("2", "ALL I NEED IS YOU")];
    state.textMatches = [song("1", "ALL I NEED", 2.055), target];

    const result = await searchSongs("ALL I NEED IS YOU");

    expect(result.error).toBeUndefined();
    expect(result.songs?.map((s) => s._id)).toEqual(["2", "1"]);
  });

  test("finds stop-word-only titles that are invisible to $text", async () => {
    state.exactMatches = [song("9", "ABOVE ALL")];
    state.titleMatches = [song("9", "ABOVE ALL")];
    state.textMatches = [];

    const result = await searchSongs("ABOVE ALL");

    expect(result.error).toBeUndefined();
    expect(result.songs?.map((s) => s.title)).toEqual(["ABOVE ALL"]);
  });

  test("applies minSimilarity as a fraction of the best text score", async () => {
    state.textMatches = [song("a", "A", 3.0), song("b", "B", 2.0), song("c", "C", 1.0)];

    const relaxed = await searchSongs("something", 0.5);
    expect(relaxed.songs?.map((s) => s._id)).toEqual(["a", "b"]);

    const strict = await searchSongs("something", 1.0);
    expect(strict.songs?.map((s) => s._id)).toEqual(["a"]);
  });

  test("returns an error for an empty query", async () => {
    const result = await searchSongs("   ");
    expect(result.error).toBe("Failed to search songs");
  });

  test("returns an error when the database query fails", async () => {
    state.textThrows = true;
    const result = await searchSongs("grace");
    expect(result.error).toBe("Failed to search songs");
  });
});
