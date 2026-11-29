import { test, expect } from '@playwright/test';

// Read-only API checks for the hybrid title-first search
// (src/lib/songs.ts `searchSongs`). No test data is created.
test.describe('Search recall', () => {
  test('finds the stop-word-only title YOU', async ({ request }) => {
    const res = await request.get('/api/searchSongs?key=YOU');
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(body.songs.map((s: { title: string }) => s.title)).toContain('YOU');
  });

  test('finds the stop-word-only title ABOVE ALL', async ({ request }) => {
    const res = await request.get('/api/searchSongs?key=ABOVE%20ALL');
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(body.songs.map((s: { title: string }) => s.title)).toContain('ABOVE ALL');
  });

  test('ranks the exact title BREATHE first', async ({ request }) => {
    const res = await request.get('/api/searchSongs?key=BREATHE');
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(body.songs.length).toBeGreaterThan(0);
    expect(body.songs[0].title).toBe('BREATHE');
  });

  test('general lyric search still returns AMAZING GRACE results', async ({ request }) => {
    const res = await request.get('/api/searchSongs?key=AMAZING%20GRACE');
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    const titles = body.songs.map((s: { title: string }) => s.title);
    expect(titles).toContain('AMAZING GRACE');
    expect(titles).toContain('AMAZING GRACE (My chains are gone)');
  });

  test('strict duplicate-check threshold still returns matches', async ({ request }) => {
    const res = await request.get('/api/searchSongs?key=AMAZING%20GRACE&minSimilarity=1.0');
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(body.songs.length).toBeGreaterThan(0);
  });

  test('missing key returns 400', async ({ request }) => {
    const res = await request.get('/api/searchSongs');
    expect(res.status()).toBe(400);
  });
});
