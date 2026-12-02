import { Artist, Album } from 'lastfm-nodejs-client/dist/@types/lastfm.types';

// Last.fm is turned off (its API started answering 403 Forbidden), so the music route always returns empty lists.

const top: { weeklyAlbum: Album[], weeklyArtist: Artist[], overallAlbum: Album[], overallArtist: Artist[] } = {
  weeklyAlbum: [],
  weeklyArtist: [],
  overallAlbum: [],
  overallArtist: [],
};

export function getTopMusic() {
  return top;
}

export async function lastFmUpdate() {}

export async function scheduleLastFmUpdate() {}
