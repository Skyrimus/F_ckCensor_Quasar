// Extracted from S4YN3X/F_ckCensor assets/inject.js (MIT, see LICENSE).
    const LISTS = [
        { name: 'FkCensorData', url: 'https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/list_v2.json' },
    ];
    const SYNC_MS  = 10 * 60 * 1000;
    const COMPAT_VERSION = '2.0.0';
    function compareVersions(a, b) {
        const pa = a.split('.').map(Number);
        const pb = b.split('.').map(Number);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
            const na = pa[i] || 0;
            const nb = pb[i] || 0;
            if (na !== nb) return na < nb ? -1 : 1;
        }
        return 0;
    }

    // Та же семантика, что у version-utils.ts в аддоне FckCensor
    function versionSatisfies(actual, constraint) {
        const m = String(constraint).trim().match(/^(>=|<=|!=|[><=^~])?\s*(\d+(?:\.\d+)*)$/);
        const op = m ? (m[1] || '>=') : '>=';
        const version = m ? m[2] : '0.0.0';
        const cmp = compareVersions(actual, version);

        switch (op) {
            case '>':  return cmp > 0;
            case '>=': return cmp >= 0;
            case '<':  return cmp < 0;
            case '<=': return cmp <= 0;
            case '=':  return cmp === 0;
            case '!=': return cmp !== 0;
            case '^':
            case '~': {
                if (cmp < 0) return false;
                const parts = version.split('.').map(Number);
                const [major = 0, minor = 0, patch = 0] = parts;
                let upper;
                if (op === '^') {
                    if (major > 0 || parts.length === 1) upper = `${major + 1}.0.0`;
                    else if (minor > 0 || parts.length === 2) upper = `0.${minor + 1}.0`;
                    else upper = `0.0.${patch + 1}`;
                } else {
                    upper = parts.length === 1 ? `${major + 1}.0.0` : `${major}.${minor + 1}.0`;
                }
                return compareVersions(actual, upper) < 0;
            }
            default: return false;
        }
    }

    function sourceSupported(source) {
        const sv = source.supportedVersions;
        if (!sv) return true;
        const constraints = Array.isArray(sv) ? sv : String(sv).split('&');
        return constraints.every((c) => versionSatisfies(COMPAT_VERSION, c));
    }

    function httpsify(url) {
        return url.includes('://') ? url : 'https://' + url;
    }

    // версия файла: при замене звука админка её меняет — адрес новый, старый файл из кэша не придёт
    function withV(url, v) {
        return v !== undefined && v !== null && v !== '' ? url + (url.includes('?') ? '&' : '?') + 'v=' + encodeURIComponent(String(v)) : url;
    }
    // версия файла из адреса (пусто — без версии)
    function versionOf(url) {
        try { return new URL(url).searchParams.get('v') || ''; } catch (_) { return ''; }
    }

    // Разбор list_v2.json в плоскую карту trackId -> { url, durationMs }.
    // Приоритет как в аддоне: хранилища более поздних источников проверяются первыми,
    // внутри хранилища явная запись в tracks важнее trackIds.
    // Как MinifiedRemoteSource в аддоне: при совпадении id побеждает более ранний источник
    function mergeFirst(target, src) {
        for (const [k, v] of Object.entries(src || {})) if (!(k in target)) target[k] = v;
    }

    function parseListV2(json) {
        let storages = [];
        const m = { tracks: {}, albums: {}, artists: {}, insertions: {}, trackAlbums: {} };
        for (const source of json.sources || []) {
            if (!sourceSupported(source)) continue;
            mergeFirst(m.tracks, source.tracks);
            mergeFirst(m.albums, source.albums);
            mergeFirst(m.artists, source.artists);
            mergeFirst(m.insertions, source.artistsInsertions);
            if (Array.isArray(source.tracksStorages)) {
                storages = [...source.tracksStorages, ...storages];
            }
        }
        const setDuration = (trackId, durationMs) => {
            if (typeof durationMs === 'number') m.tracks[trackId] = Object.assign({}, m.tracks[trackId], { durationMs });
        };

        const result = {};
        for (const storage of storages) {
            const template = storage.urlTemplate;
            const fromTemplate = (raw) => {
                if (typeof raw === 'number' || (typeof raw === 'string' && !raw.includes('://'))) {
                    return template ? template.replace('%%', String(raw)) : null;
                }
                return raw;
            };

            for (const [trackId, value] of Object.entries(storage.tracks || {})) {
                if (trackId in result) continue;
                const isObj = typeof value === 'object' && value !== null;
                const raw = fromTemplate(isObj ? value.url : value);
                const url = typeof raw === 'string' && raw && isObj ? withV(raw, value.v) : raw;
                if (typeof url === 'string' && url) {
                    result[trackId] = { url: httpsify(url), durationMs: isObj ? value.durationMs : undefined };
                    setDuration(trackId, isObj ? value.durationMs : undefined);
                }
            }

            if (!template) continue;
            for (const item of storage.trackIds || []) {
                const trackId = String(typeof item === 'number' ? item : item.id);
                if (trackId in result) continue;
                result[trackId] = {
                    url: httpsify(withV(template.replace('%%', trackId), typeof item === 'object' ? item.v : undefined)),
                    durationMs: typeof item === 'object' ? item.durationMs : undefined,
                };
                setDuration(trackId, typeof item === 'object' ? item.durationMs : undefined);
            }
        }
        postProcessMeta(m);
        return { replacements: result, meta: m };
    }

    const volumeId = (x) => String(x && typeof x === 'object' ? x.id : x);

    // То же, что postProcess в аддоне: треки и альбомы с подменой исполнителей попадают
    // в профили этих исполнителей, треки восстановленных альбомов наследуют обложку альбома
    function postProcessMeta(m) {
        // У альбома в записи нет исполнителей: берём самых частых среди подмен его треков.
        // Нужны, когда альбом удалён: показать исполнителя и вставить альбом в профиль
        for (const album of Object.values(m.albums)) {
            if ((Array.isArray(album.artists) && album.artists.length) || !Array.isArray(album.volumes)) continue;
            const count = {};
            const byKey = {};
            for (const vol of album.volumes) {
                for (const x of vol) {
                    const t = m.tracks[volumeId(x)];
                    if (!t || !Array.isArray(t.artists) || !t.artists.length) continue;
                    const key = t.artists.map((a) => a && a.id).join(',');
                    count[key] = (count[key] || 0) + 1;
                    byKey[key] = t.artists;
                }
            }
            const best = Object.keys(count).sort((a, b) => count[b] - count[a])[0];
            if (best) album.__fckCensor = Object.assign({}, album.__fckCensor, { trackArtists: byKey[best] });
        }
        for (const [type, map] of [['tracks', m.tracks], ['albums', m.albums]]) {
            for (const [id, e] of Object.entries(map)) {
                const fc = e.__fckCensor || {};
                const artists = Array.isArray(e.artists) && e.artists.length ? e.artists : fc.trackArtists;
                if (!Array.isArray(artists) || !artists.length || fc.insertionIndex === null) continue;
                for (const a of artists) {
                    if (!a || !a.id) continue;
                    const ins = m.insertions[a.id] = Object.assign({ tracks: [], albums: [] }, m.insertions[a.id]);
                    ins[type] = [...(ins[type] || []), { releaseId: id, index: fc.insertionIndex }];
                }
            }
        }
        for (const [albumId, album] of Object.entries(m.albums)) {
            if (!Array.isArray(album.volumes)) continue;
            for (const vol of album.volumes) {
                for (const x of vol) {
                    const id = volumeId(x);
                    if (!(id in m.trackAlbums)) m.trackAlbums[id] = albumId;
                    const t = m.tracks[id];
                    if (album.coverUri && t && Object.keys(t).length && !('coverUri' in t)) t.coverUri = album.coverUri;
                }
            }
        }
    }
    function githubParts(url) {
        const p = url.split('://').pop().split('/');
        if (p[0] !== 'raw.githubusercontent.com' || p[3] !== 'refs' || p[4] !== 'heads' || p.length < 7) return null;
        return { owner: p[1], repo: p[2], branch: p[5], path: p.slice(6).join('/') };
    }
    function mergeLists(parsedLists) {
        const out = { replacements: {}, meta: { tracks: {}, albums: {}, artists: {}, insertions: {}, trackAlbums: {} } };
        for (const p of parsedLists) {
            mergeFirst(out.replacements, p.replacements);
            for (const k of ['tracks', 'albums', 'artists', 'trackAlbums']) mergeFirst(out.meta[k], p.meta[k]);
            for (const [artistId, ins] of Object.entries(p.meta.insertions)) {
                const cur = out.meta.insertions[artistId] = out.meta.insertions[artistId] || { tracks: [], albums: [] };
                cur.tracks = [...cur.tracks, ...(ins.tracks || [])];
                cur.albums = [...cur.albums, ...(ins.albums || [])];
            }
        }
        return out;
    }

export { LISTS, SYNC_MS, parseListV2, mergeLists, githubParts };
