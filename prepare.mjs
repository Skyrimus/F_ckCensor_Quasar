import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { sourceAsset } from './database/source.mjs';
import { probeAudio } from './lookup.mjs';

const args = process.argv.slice(2);
const resume = args[0] === '--resume';
if (resume) args.shift();
const [source, destination, selection, ...extra] = args;
try {
    if (!source || !destination || extra.length || source === destination) {
        throw new Error('Использование: node prepare.mjs [--resume] replacements.tsv playback.tsv [ID,ID,...]');
    }
    const [header, ...lines] = (await readFile(source, 'utf8')).trimEnd().split('\n');
    if (header !== 'FKC1') throw new Error('Ожидался индекс FKC1');
    const wanted = selection && new Set(selection.split(','));
    const entries = [];
    const seen = new Set();
    for (const line of lines) {
        const [id, url, duration, ...extraColumns] = line.split('\t');
        if (!/^\d{1,20}$/.test(id) || !url || url.length > 2048 || sourceAsset(url, 'audio') !== url
            || !/^\d{1,10}$/.test(duration) || Number(duration) > 2147483647 || extraColumns.length || seen.has(id)) {
            throw new Error(`Повреждён индекс около ID ${id}`);
        }
        seen.add(id);
        if (!wanted || wanted.has(id)) entries.push({ id, url, duration });
    }
    if (!entries.length || (wanted && entries.length !== wanted.size)) throw new Error('Выбранных ID нет в базе');

    const cache = new Map();
    const formats = /^(mp3|flac|ogg|mp4|wav|aac-adts)$/;
    try {
        const [previousHeader, ...previousLines] = (await readFile(destination, 'utf8')).trimEnd().split('\n');
        if (previousHeader !== 'FKC2') throw new Error('Ожидался индекс FKC2');
        for (const line of previousLines) {
            const [id, url, , format] = line.split('\t');
            // Неизменные адреса с ?v= и ссылки на коммиты можно переиспользовать.
            if (formats.test(format) && (resume || new URL(url).searchParams.has('v') || /\/[0-9a-f]{40}\/tracks\//.test(url))) {
                cache.set(id, { url, format });
            }
        }
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }

    const counts = new Map();
    let completed = 0;
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(10, entries.length) }, async () => {
        while (next < entries.length) {
            const entry = entries[next++];
            try {
                const cached = cache.get(entry.id);
                entry.format = cached?.url === entry.url ? cached.format : (await probeAudio(entry.url) || 'unknown');
            } catch {
                entry.format = 'unavailable';
            }
            counts.set(entry.format, (counts.get(entry.format) || 0) + 1);
            completed += 1;
            if (completed % 100 === 0) console.error(`${completed}/${entries.length}`);
        }
    }));
    console.log(Object.fromEntries(counts));
    if (counts.get('unavailable') === entries.length) throw new Error('Все URL недоступны. Индекс не обновлён.');
    if (counts.has('unavailable')) console.error('Недоступные записи будут проверены при следующей подготовке.');
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporary, ['FKC2', ...entries.map(({ id, url, duration, format }) =>
            [id, url, duration, format].join('\t')), ''].join('\n'), { flag: 'wx' });
        await rename(temporary, destination);
    } finally {
        await rm(temporary, { force: true });
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
