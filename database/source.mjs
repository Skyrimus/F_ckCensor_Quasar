import { LISTS, githubParts, mergeLists, parseListV2 } from '../original/list.mjs';

export const listUrl = LISTS[0].url;
const github = githubParts(listUrl);
export const headUrl = 'https://api.github.com/repos/' + github.owner + '/' + github.repo + '/commits/' + github.branch;
const rawRoot = 'https://raw.githubusercontent.com/' + github.owner + '/' + github.repo + '/';
const shaPattern = /^[0-9a-f]{40}$/;
const idPattern = /^\d{1,20}$/;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor']);
const maxBytes = 3_000_000;

function safeTree(value, depth = 0) {
    if (depth > 20) return false;
    if (value === null || typeof value !== 'object') return true;
    return Object.entries(value).every(([key, item]) => !forbiddenKeys.has(key) && safeTree(item, depth + 1));
}

export function sourceAsset(value, type) {
    try {
        const url = new URL(value.includes('://') ? value : 'https://' + value);
        const path = type === 'audio'
            ? /^\/fcensor-data\/FkCensorData(?:_\d+)?\/(?:refs\/heads\/main|main|[0-9a-f]{40})\/tracks\/[^/]+$/
            : /^\/fcensor-data\/FkCensorData\/(?:refs\/heads\/main|main|[0-9a-f]{40})\/lyrics\/[^/]+$/;
        if (url.origin === 'https://raw.githubusercontent.com' && !url.username && !url.password && path.test(url.pathname)) {
            return url.href;
        }
    } catch {}
    return null;
}

function checkMap(value, checkValue) {
    return isRecord(value) && Object.entries(value).every(([key, item]) => idPattern.test(key) && checkValue(item));
}

export function decodeList(json) {
    if (!isRecord(json) || !Array.isArray(json.sources) || !json.sources.length || !safeTree(json)) {
        throw new Error('Формат списка изменился');
    }
    for (const source of json.sources) {
        if (!isRecord(source)) throw new Error('Повреждён источник базы');
        for (const key of ['tracks', 'albums', 'artists', 'artistsInsertions']) {
            if (source[key] !== undefined && !checkMap(source[key], isRecord)) throw new Error('Повреждены метаданные');
        }
        if (source.tracksStorages !== undefined && (!Array.isArray(source.tracksStorages) || !source.tracksStorages.every(isRecord))) {
            throw new Error('Повреждён список хранилищ');
        }
    }
    const result = mergeLists([parseListV2(json)]);
    for (const [id, entry] of Object.entries(result.replacements)) {
        if (!idPattern.test(id) || !sourceAsset(entry.url, 'audio')) delete result.replacements[id];
    }
    for (const track of Object.values(result.meta.tracks)) {
        if (track.__fckCensor?.lyrics && !sourceAsset(track.__fckCensor.lyrics, 'lyrics')) delete track.__fckCensor.lyrics;
    }
    if (!Object.keys(result.replacements).length) throw new Error('В источнике нет совместимых записей');
    return result;
}

export function validCache(cache) {
    return cache?.format === 1 && typeof cache.revision === 'string' && Number.isFinite(cache.updatedAt)
        && safeTree(cache.data) && checkMap(cache.data?.replacements, (item) => isRecord(item) && Boolean(sourceAsset(item.url, 'audio')))
        && Object.keys(cache.data.replacements).length === cache.count && cache.count > 0
        && ['tracks', 'albums', 'artists', 'insertions'].every((key) => checkMap(cache.data.meta?.[key], isRecord))
        && checkMap(cache.data.meta.trackAlbums, (id) => typeof id === 'string' && idPattern.test(id));
}

export async function refreshList(cache, fetcher = fetch) {
    const get = (url, headers) => fetcher(url, {
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        cache: 'no-store', signal: AbortSignal.timeout(20000), headers,
    });
    let head;
    try {
        const headers = { Accept: 'application/vnd.github.sha' };
        if (cache?.headEtag) headers['If-None-Match'] = cache.headEtag;
        const response = await get(headUrl, headers);
        if (response.status === 304 && cache?.sha) return cache;
        if (response.ok) {
            const sha = (await response.text()).trim();
            if (shaPattern.test(sha)) head = { sha, headEtag: response.headers.get('etag') || '"' + sha + '"' };
        }
    } catch {
        // При сбое API проверяем исходный адрес ветки.
    }
    if (head && head.sha === cache?.sha) return { ...cache, ...head };
    const download = async (url) => {
        const headers = {};
        if (url === listUrl && cache?.branchEtag) headers['If-None-Match'] = cache.branchEtag;
        const response = await get(url, headers);
        if (response.status === 304 && cache && url === listUrl) return cache;
        if (!response.ok) throw new Error('Источник ответил HTTP ' + response.status);
        if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('Список слишком велик');
        const text = await response.text();
        if (text.length > maxBytes) throw new Error('Список слишком велик');
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
        const version = url === listUrl ? { branchEtag: response.headers.get('etag'), sha: null, headEtag: null } : head;
        if (cache?.revision === digest) return { ...cache, ...version };
        const data = decodeList(JSON.parse(text));
        return { format: 1, revision: digest, updatedAt: Date.now(), count: Object.keys(data.replacements).length, data, ...version };
    };
    if (head) {
        try { return await download(rawRoot + head.sha + '/' + github.path); }
        catch { /* Повторяем по адресу ветки, как при недоступности GitHub API. */ }
    }
    return download(listUrl);
}
