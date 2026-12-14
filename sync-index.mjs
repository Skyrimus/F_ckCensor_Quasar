import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { decodeList, refreshList, sourceAsset } from './database/source.mjs';

const [destination, input, ...extra] = process.argv.slice(2);
if (!destination || extra.length) {
    console.error('Usage: node sync-index.mjs OUTPUT.tsv [LIST_V2.json]');
    process.exitCode = 2;
} else {
    try {
        const data = input
            ? decodeList(JSON.parse(await readFile(input, 'utf8')))
            : (await refreshList(null)).data;
        const rows = ['FKC1'];
        for (const id of Object.keys(data.replacements).sort()) {
            const entry = data.replacements[id];
            const url = sourceAsset(entry.url, 'audio');
            if (!url || url.length > 2048) continue;
            const durationMs = Number.isSafeInteger(entry.durationMs) &&
                entry.durationMs > 0 && entry.durationMs <= 2147483647 ? entry.durationMs : 0;
            rows.push([id, url, durationMs].join('\t'));
        }
        if (rows.length === 1) throw new Error('Empty replacement index');
        const output = resolve(destination);
        const temporary = output + '.' + randomUUID() + '.tmp';
        try {
            await writeFile(temporary, rows.join('\n') + '\n', { flag: 'wx', mode: 0o644 });
            await rename(temporary, output);
        } finally {
            await rm(temporary, { force: true });
        }
        console.log(rows.length - 1 + ' replacements');
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
