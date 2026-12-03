import schedule from 'node-schedule';
import debug from 'debug';
import { appleMusic, AppleMusicAuthError, AppleMusicResource } from '@/clients';

const DEBUG = debug('services:datasources:music');

// /music.json keeps the shape Last.fm used, which tyler.vc already reads.
export interface MusicImage {
  size: 'small' | 'medium' | 'large' | 'extralarge' | 'mega';
  '#text': string;
}

export interface MusicArtist {
  mbid: string;
  url: string;
  name: string;
  image: MusicImage[];
  '@attr': { rank: string };
  playcount: string;
}

export interface MusicAlbum {
  artist: { mbid: string; url: string; name: string };
  mbid: string;
  url: string;
  name: string;
  '@attr': { rank: string };
  image: MusicImage[];
  playcount: string;
}

export interface Music {
  weeklyAlbum: MusicAlbum[];
  weeklyArtist: MusicArtist[];
  // Apple Music has no all-time rankings, so these stay empty.
  overallAlbum: MusicAlbum[];
  overallArtist: MusicArtist[];
}

const WEEKLY_ALBUMS = 12;
const WEEKLY_ARTISTS = 12;

const IMAGE_SIZES: [MusicImage['size'], number][] = [
  ['small', 64],
  ['medium', 128],
  ['large', 300],
  ['extralarge', 600],
  ['mega', 1200],
];

const top: Music = {
  weeklyAlbum: [],
  weeklyArtist: [],
  overallAlbum: [],
  overallArtist: [],
};

export function getTopMusic() {
  return top;
}

function searchUrl(term: string) {
  return `https://music.apple.com/search?term=${encodeURIComponent(term)}`;
}

function albumUrl(album: AppleMusicResource) {
  const a = album.attributes!;
  if (a.url) return a.url;
  // Library albums have no public URL, but most point at a catalog album.
  if (a.playParams?.catalogId) return `https://music.apple.com/album/${a.playParams.catalogId}`;
  return searchUrl(`${a.artistName ?? ''} ${a.name ?? ''}`.trim());
}

function images(artworkUrl?: string): MusicImage[] {
  if (!artworkUrl) return [];
  return IMAGE_SIZES.map(([size, px]) => ({
    size,
    '#text': artworkUrl.replace('{w}', String(px)).replace('{h}', String(px)).replace('{f}', 'jpg'),
  }));
}

function toAlbum(album: AppleMusicResource, rank: number): MusicAlbum {
  const a = album.attributes!;
  const artist = a.artistName ?? '';
  return {
    artist: { mbid: '', url: searchUrl(artist), name: artist },
    mbid: '',
    url: albumUrl(album),
    name: a.name ?? '',
    '@attr': { rank: String(rank) },
    image: images(a.artwork?.url),
    playcount: '',
  };
}

/** Albums in heavy rotation first, then recently played ones, without repeats. */
function pickAlbums(heavy: AppleMusicResource[], recent: AppleMusicResource[]) {
  const seen = new Set<string>();
  const albums: AppleMusicResource[] = [];
  for (const r of [...heavy, ...recent]) {
    if ((r.type !== 'albums' && r.type !== 'library-albums') || !r.attributes?.name) continue;
    const key = `${r.attributes.artistName ?? ''}\u0000${r.attributes.name}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    albums.push(r);
  }
  return albums;
}

/** Artists ranked by how many of the picked albums are theirs, ties kept in album order. */
function pickArtists(albums: MusicAlbum[]): MusicArtist[] {
  const counts = new Map<string, { name: string; count: number; image: MusicImage[] }>();
  for (const album of albums) {
    const name = album.artist.name;
    if (!name) continue;
    const entry = counts.get(name.toLowerCase());
    if (entry) entry.count++;
    // Apple returns no artist photos here, so the artist's first album cover stands in.
    else counts.set(name.toLowerCase(), { name, count: 1, image: album.image });
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, WEEKLY_ARTISTS)
    .map((a, i) => ({
      mbid: '',
      url: searchUrl(a.name),
      name: a.name,
      image: a.image,
      '@attr': { rank: String(i + 1) },
      playcount: '',
    }));
}

export async function musicUpdate() {
  if (!appleMusic) return;
  if (!(await appleMusic.isConnected())) {
    DEBUG('Apple Music isn\'t connected. Authorize at /music/connect.');
    return;
  }
  try {
    const [heavy, recent] = await Promise.all([appleMusic.heavyRotation(), appleMusic.recentlyPlayed()]);
    const albums = pickAlbums(heavy, recent).map((a, i) => toAlbum(a, i + 1));
    // Keeps the last good lists if Apple returns nothing, as the Last.fm version did.
    if (albums.length > 0) {
      top.weeklyAlbum = albums.slice(0, WEEKLY_ALBUMS);
      top.weeklyArtist = pickArtists(albums);
    }
  } catch (ex) {
    if (ex instanceof AppleMusicAuthError) DEBUG(ex.message);
    else throw ex;
  }
}

export async function scheduleMusicUpdate() {
  if (!appleMusic) {
    DEBUG('Apple Music isn\'t configured, so /music.json stays empty.');
    return;
  }
  await musicUpdate();
  schedule.scheduleJob('8 * * * *', () => musicUpdate().catch((ex) => DEBUG(ex)));
}
