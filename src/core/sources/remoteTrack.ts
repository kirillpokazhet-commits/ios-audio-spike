import type { ExternalTrackCandidate, LocalTrack } from '../types';

type SourceFields = Pick<LocalTrack, 'sourceTrackId' | 'remoteSourceId' | 'remoteDownloadUrl' | 'remoteCoverUrl'>;

// Храним исходный URL провайдера. Адрес Relay и пароль нужны только в момент запроса.
export function sourceFields(candidate: ExternalTrackCandidate): SourceFields {
  return {
    sourceTrackId: candidate.id,
    remoteSourceId: candidate.sourceId,
    remoteDownloadUrl: candidate.downloadUrl,
    remoteCoverUrl: candidate.coverUrl,
  };
}

export function remoteCandidate(track: SourceFields & Pick<LocalTrack, 'title' | 'artist' | 'album' | 'durationSec'>): ExternalTrackCandidate | null {
  const { sourceTrackId, remoteSourceId, remoteDownloadUrl } = track;
  if (!sourceTrackId || !remoteSourceId || !remoteDownloadUrl) return null;
  return {
    id: sourceTrackId,
    sourceId: remoteSourceId,
    sourceName: remoteSourceId,
    downloadUrl: remoteDownloadUrl,
    coverUrl: track.remoteCoverUrl || '',
    title: track.title,
    artist: track.artist,
    album: track.album,
    durationSec: track.durationSec,
  };
}
