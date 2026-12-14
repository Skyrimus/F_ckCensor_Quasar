import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { sourceAsset } from './database/source.mjs';

const initialLength = 128 * 1024;
const followupLength = 4096;

export function detectAudio(bytes) {
    const ascii = (offset, marker) => bytes.toString('ascii', offset, offset + marker.length) === marker;
    if (ascii(0, 'fLaC')) return 'flac';
    if (ascii(0, 'OggS')) return 'ogg';
    if (ascii(4, 'ftyp')) return 'mp4';
    if (ascii(0, 'RIFF') && ascii(8, 'WAVE')) return 'wav';
    if (bytes.length >= 7 && bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) return 'aac-adts';
    if (bytes.length >= 4 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) {
        const version = (bytes[1] >> 3) & 3;
        const layer = (bytes[1] >> 1) & 3;
        const bitrate = bytes[2] >> 4;
        const sampleRate = (bytes[2] >> 2) & 3;
        if (version !== 1 && layer === 1 && bitrate > 0 && bitrate < 15 && sampleRate !== 3) return 'mp3';
    }
    return null;
}

function id3End(bytes) {
    if (bytes.length < 10 || bytes.toString('ascii', 0, 3) !== 'ID3') return 0;
    const version = bytes[3];
    const size = bytes.subarray(6, 10);
    if (version < 2 || version > 4 || size.some((byte) => byte > 127)) return 0;
    const tagLength = size.reduce((length, byte) => (length << 7) + byte, 0);
    const footerLength = version === 4 && (bytes[5] & 0x10) ? 10 : 0;
    return 10 + tagLength + footerLength;
}

async function readPrefix(url, offset, length, fetcher) {
    const end = offset + length - 1;
    const response = await fetcher(url, {
        headers: { Range: `bytes=${offset}-${end}`, 'Accept-Encoding': 'identity' },
        redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(response.headers.get('content-range') || '');
    const validRange = response.status === 206 && range && Number(range[1]) === offset
        && Number(range[2]) >= offset && Number(range[2]) <= end;
    if ((!validRange && !(offset === 0 && response.status === 200)) || !response.body) {
        await response.body?.cancel();
        throw new Error(`Range ${offset}: HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const result = Buffer.alloc(length);
    let used = 0;
    try {
        while (used < result.length) {
            const { value, done } = await reader.read();
            if (done) break;
            const chunk = value.subarray(0, result.length - used);
            result.set(chunk, used);
            used += chunk.length;
        }
        if (validRange && used !== Number(range[2]) - offset + 1) {
            throw new Error('Неполный ответ на Range');
        }
        return result.subarray(0, used);
    } finally {
        await reader.cancel().catch(() => {});
    }
}

export async function probeAudio(value, fetcher = fetch) {
    const url = sourceAsset(value, 'audio');
    if (!url || url !== value) throw new Error('Недопустимый URL замены');
    let prefix = await readPrefix(url, 0, initialLength, fetcher);
    let offset = 0;
    for (let tags = 0; tags < 16; tags++) {
        const id3v1BeforeAudio = prefix.toString('ascii', 0, 3) === 'TAG';
        const skip = id3End(prefix) || (id3v1BeforeAudio ? 128 : 0);
        if (!skip) return detectAudio(prefix);
        offset += skip;
        prefix = skip + 12 <= prefix.length
            ? prefix.subarray(skip)
            : await readPrefix(url, offset, followupLength, fetcher);
    }
    return null;
}

export async function lookup(indexPath, id) {
    if (!/^\d{1,20}$/.test(id)) throw new Error('Некорректный ID трека');
    const [header, ...rows] = (await readFile(indexPath, 'utf8')).split('\n');
    if (header !== 'FKC1') throw new Error('Неизвестный формат индекса');
    const matches = rows.filter((row) => row.startsWith(`${id}\t`));
    if (!matches.length) return null;
    if (matches.length !== 1) throw new Error('Дублирующийся ID в индексе');
    const [, url, duration, ...extra] = matches[0].split('\t');
    if (!url || sourceAsset(url, 'audio') !== url || extra.length || !/^\d{1,10}$/.test(duration)
        || Number(duration) > 2147483647) throw new Error('Некорректная запись индекса');
    return { id, url, durationMs: Number(duration) || null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [id, index = new URL('./replacements.tsv', import.meta.url), ...extra] = process.argv.slice(2);
    try {
        if (!id || extra.length) throw new Error('Использование: node lookup.mjs TRACK_ID [replacements.tsv]');
        const entry = await lookup(index, id);
        console.log(JSON.stringify(entry && { ...entry, format: await probeAudio(entry.url) }));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
