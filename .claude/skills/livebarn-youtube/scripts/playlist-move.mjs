// Move a video from one playlist to another. Reels carry no "Game #" marker, so
// `upload` cannot route them by franchise and drops them in the default playlist.
import fs from 'node:fs';
import path from 'node:path';
import { google } from 'googleapis';

const SECRETS = path.join(process.env.LOCALAPPDATA, 'livebarn-youtube', 'secrets');
const [id, from, to] = process.argv.slice(2);
if (!id || !from) {
  console.error('usage: node playlist-move.mjs <videoId> <fromPlaylistId> [toPlaylistId]');
  console.error('       omit <toPlaylistId> to only remove it from <fromPlaylistId>');
  process.exit(1);
}

const cs = JSON.parse(fs.readFileSync(path.join(SECRETS, 'client_secret.json'), 'utf8'));
const c = cs.installed || cs.web;
const oauth = new google.auth.OAuth2(c.client_id, c.client_secret, 'http://127.0.0.1:8089/');
oauth.setCredentials(JSON.parse(fs.readFileSync(path.join(SECRETS, 'token.json'), 'utf8')));
const yt = google.youtube({ version: 'v3', auth: oauth });

// find the item id for this video inside `from` (paging: a film playlist gets long)
let pageToken, item = null;
do {
  const r = await yt.playlistItems.list({
    part: 'id,snippet', playlistId: from, maxResults: 50, pageToken,
  });
  item = r.data.items?.find((i) => i.snippet?.resourceId?.videoId === id) || null;
  pageToken = item ? null : r.data.nextPageToken;
} while (pageToken && !item);

if (!item) {
  console.log(`${id} is not in ${from} — nothing to remove.`);
} else {
  await yt.playlistItems.delete({ id: item.id });
  console.log(`Removed "${item.snippet.title}" from ${from}.`);
}

if (to) {
  const r = await yt.playlistItems.insert({
    part: 'snippet',
    requestBody: { snippet: { playlistId: to, resourceId: { kind: 'youtube#video', videoId: id } } },
  });
  console.log(`Added to ${to} at position ${r.data.snippet.position}.`);
}
