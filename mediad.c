#define _GNU_SOURCE
#include <elf.h>
#include <link.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <pthread.h>
#include <sys/auxv.h>
#include <unistd.h>

#if !defined(__arm__) || !defined(__ARM_PCS_VFP) || __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error This adapter requires little-endian ARM hard float.
#endif

#ifndef INDEX
#define INDEX "/data/opt/fuckcensor/playback.tsv"
#endif
#define PLAY_AUDIO 0x018c8454u
#define SOURCE_DEFAULT 0x01a5b218u
#define MAX_ROWS 50000u
#define MAX_URL 2048u

struct replacement {
    char id[21];
    char *url;
    unsigned seconds;
};

struct text {
    const char *data;
    size_t length;
};

static uintptr_t base;
static struct replacement *rows;
static size_t row_count;
static pthread_mutex_t index_lock = PTHREAD_MUTEX_INITIALIZER;
static struct stat last_index;
static int (*play_audio)(void *, void *);

static uint32_t word(const void *object, size_t offset)
{
    uint32_t value;
    memcpy(&value, (const char *)object + offset, sizeof(value));
    return value;
}

static void put(void *object, size_t offset, uint32_t value)
{
    memcpy((char *)object + offset, &value, sizeof(value));
}

static void *pointer(const void *object, size_t offset, unsigned tag_mask)
{
    return (void *)(uintptr_t)(word(object, offset) & ~tag_mask);
}

static struct text read_string(const unsigned char *string)
{
    if (!string) return (struct text){0};
    if (string[0] & 1) return (struct text){pointer(string, 8, 0), word(string, 4)};
    return (struct text){(const char *)string + 1, string[0] >> 1};
}

static int compare_rows(const void *left, const void *right)
{
    const struct replacement *a = left;
    const struct replacement *b = right;
    return strcmp(a->id, b->id);
}

static bool decimal(const char *text, size_t maximum)
{
    size_t length = strspn(text, "0123456789");
    return length && length <= maximum && !text[length];
}

static bool approved_url(const char *url)
{
    static const char prefix[] = "https://raw.githubusercontent.com/fcensor-data/FkCensorData";
    if (strlen(url) > MAX_URL || strncmp(url, prefix, sizeof(prefix) - 1)) return false;
    const char *path = url + sizeof(prefix) - 1;
    if (*path == '_') {
        path++;
        size_t digits = strspn(path, "0123456789");
        if (!digits) return false;
        path += digits;
    }
    if (!strncmp(path, "/refs/heads/main/", 17)) path += 17;
    else if (!strncmp(path, "/main/", 6)) path += 6;
    else {
        if (*path++ != '/' || strspn(path, "0123456789abcdef") != 40 || path[40] != '/') return false;
        path += 41;
    }
    if (strncmp(path, "tracks/", 7)) return false;
    path += 7;
    const char *query = strchr(path, '?');
    const size_t asset_length = query ? (size_t)(query - path) : strlen(path);
    if (!asset_length || (asset_length == 1 && path[0] == '.')
        || (asset_length == 2 && !memcmp(path, "..", 2)) || memchr(path, '/', asset_length)) return false;
    return strspn(path, "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-._~%?=&+") == strlen(path);
}

static bool load_index(void)
{
    FILE *file = fopen(INDEX, "r");
    if (!file) return false;
    char line[MAX_URL + 80];
    bool ok = fgets(line, sizeof(line), file) && !strcmp(line, "FKC2\n");
    size_t capacity = 0;
    size_t lines = 0;
    while (ok && fgets(line, sizeof(line), file)) {
        if (++lines > MAX_ROWS) { ok = false; break; }
        char *end = strchr(line, '\n');
        if (!end) { ok = false; break; }
        *end = '\0';
        char *rest = line;
        char *id = strsep(&rest, "\t");
        char *url = strsep(&rest, "\t");
        char *duration = strsep(&rest, "\t");
        const char *format = rest;
        if (!format || strchr(format, '\t') || !decimal(id, 20) || !approved_url(url) || !decimal(duration, 10)) {
            ok = false;
            break;
        }
        unsigned long long ms = strtoull(duration, NULL, 10);
        if (ms > INT32_MAX) { ok = false; break; }
        if (strcmp(format, "mp3")) continue;
        if (row_count == capacity) {
            capacity = capacity ? capacity * 2 : 128;
            void *larger = realloc(rows, capacity * sizeof(*rows));
            if (!larger) { ok = false; break; }
            rows = larger;
        }
        char *copy = strdup(url);
        if (!copy) { ok = false; break; }
        struct replacement *row = &rows[row_count++];
        strcpy(row->id, id);
        row->url = copy;
        row->seconds = (unsigned)((ms + 999) / 1000);
    }
    ok = ok && !ferror(file) && row_count;
    fclose(file);
    if (ok) {
        qsort(rows, row_count, sizeof(*rows), compare_rows);
        for (size_t i = 1; i < row_count; i++) {
            if (!strcmp(rows[i - 1].id, rows[i].id)) { ok = false; break; }
        }
    }
    if (!ok) {
        for (size_t i = 0; i < row_count; i++) free(rows[i].url);
        free(rows);
        rows = NULL;
        row_count = 0;
    }
    return ok;
}

static bool copy_replacement(const struct replacement *key, char url[MAX_URL + 1], unsigned *seconds)
{
    pthread_mutex_lock(&index_lock);
    struct stat visible;
    if (!stat(INDEX, &visible)
        && (visible.st_dev != last_index.st_dev || visible.st_ino != last_index.st_ino
            || visible.st_size != last_index.st_size
            || visible.st_mtim.tv_sec != last_index.st_mtim.tv_sec
            || visible.st_mtim.tv_nsec != last_index.st_mtim.tv_nsec)) {
        struct replacement *old_rows = rows;
        size_t old_count = row_count;
        rows = NULL;
        row_count = 0;
        last_index = visible;
        if (load_index()) {
            for (size_t i = 0; i < old_count; i++) free(old_rows[i].url);
            free(old_rows);
            fprintf(stderr, "fkc: reloaded %u MP3 replacements\n", (unsigned)row_count);
        } else {
            rows = old_rows;
            row_count = old_count;
            fputs("fkc: could not reload index; keeping previous replacements\n", stderr);
        }
    }

    const struct replacement *row = bsearch(key, rows, row_count, sizeof(*rows), compare_rows);
    const bool found = row != NULL;
    if (found) {
        strcpy(url, row->url);
        *seconds = row->seconds;
    }
    pthread_mutex_unlock(&index_lock);
    return found;
}

static bool same_text(struct text value, const char *url)
{
    return value.data && value.length == strlen(url) && !memcmp(value.data, url, value.length);
}

static bool evict_old_client(unsigned char *map, const void *key, const char *url)
{
    void *(*find)(void *, const void *) = (void *)(base + 0x008c8fbbu);
    int (*erase)(void *, const void *) = (void *)(base + 0x00e8b737u);
    void *node = find(map, key);
    if (node == map + 4) return true;
    const unsigned char *client = pointer(node, 28, 0);
    if (client && (client[208] & 2) && same_text(read_string(pointer(client, 240, 3)), url)) return true;
    return erase(map, key) != 0;
}

static void change_source(unsigned char *controller, unsigned char *request)
{
    if (!request || !(request[8] & 0x40) || request[157]) return;
    const unsigned char *descriptor = pointer(request, 100, 0);
    if (!descriptor || word(descriptor, 32) != 1) return;
    bool extended_id = descriptor[8] & 2;
    if (extended_id && descriptor[28] == 1) return;
    const void *key = pointer(descriptor, extended_id ? 20 : 16, 3);
    struct text id = read_string(key);
    struct replacement lookup = {0};
    if (!id.data || !id.length || id.length >= sizeof(lookup.id)) return;
    if (memchr(id.data, '\0', id.length)) return;
    memcpy(lookup.id, id.data, id.length);
    char url[MAX_URL + 1];
    unsigned seconds;
    if (!copy_replacement(&lookup, url, &seconds)) return;

    void *source = pointer(request, 44, 0);
    if (!source || word(source, 0) != word((void *)base, SOURCE_DEFAULT) || !(word(source, 8) & 2)) return;
    const struct text old = read_string(pointer(source, 40, 3));
    if (!old.data || old.length < 8 || memcmp(old.data, "https://", 8)) return;
    if (!request[156] && (!evict_old_client(controller + 164, key, url)
                          || !evict_old_client(controller + 152, key, url))) return;

    int (*make_string)(void *, const void *, size_t) = (void *)(base + 0x00828c79u);
    void (*drop_string)(void *) = (void *)(base + 0x00828d37u);
    unsigned char *(*set_uri)(void *, const void *) = (void *)(base + 0x00e79425u);
    unsigned char *bytes = source;
    int (*clear_repeated)(void *) = (void *)(base + 0x008a6cc7u);
    unsigned char *(*clear_optional)(void *) = (void *)(base + 0x008ae029u);
    uint32_t replacement_string[3] = {0};
    make_string(replacement_string, url, strlen(url));
    set_uri(source, replacement_string);
    drop_string(replacement_string);
    if (!same_text(read_string(pointer(source, 40, 3)), url)) {
        fputs("fkc: replacement URL readback mismatch\n", stderr);
        return;
    }

    clear_repeated(bytes + 20);
    unsigned fields = word(source, 8);
    if (fields & 0x80) clear_optional(bytes + 64);
    if (fields & 0x400) clear_optional(bytes + 76);
    if (fields & 0x800) clear_optional(bytes + 80);
    fields = (fields & ~0x00080c80u) | 0x00040002u;
    put(source, 112, 1);  /* MP3 */
    put(source, 116, seconds);
    if (seconds) fields |= 0x80000u;
    put(source, 8, fields);
    put(source, 12, (word(source, 12) & ~0x68u) | 0x10u);
    put(source, 196, 3);
    fprintf(stderr, "fkc: replacement %s prefetch=%u\n", lookup.id, request[156]);
}

static int mediad_play_audio(void *controller, void *request)
{
    change_source(controller, request);
    return play_audio(controller, request);
}

static bool approved_image(uintptr_t image)
{
    static const unsigned char build_id[] = {
        0x28, 0xf5, 0x07, 0x76, 0x83, 0xc6, 0x48, 0x30, 0x3e, 0x7e,
        0xd9, 0x32, 0xfc, 0x1f, 0xfc, 0xba, 0x57, 0xb8, 0x15, 0x2f,
    };
    static const struct { unsigned offset; uint32_t value; } signatures[] = {
        {PLAY_AUDIO, 0x4ff0e92d}, {PLAY_AUDIO + 4, 0x7d31f5ad},
        {0x00828c78, 0xf112b5f8}, {0x00e79424, 0x2301e9d0},
        {0x008a6cc6, 0x29016841}, {0x008ae028, 0xf0206800},
        {0x008c8fba, 0x4604b570}, {0x00828d36, 0x4604b510}, {0x00e8b736, 0x4604b510},
    };
    if (memcmp((void *)(image + 0x0200), build_id, sizeof(build_id))) return false;
    for (size_t i = 0; i < sizeof(signatures) / sizeof(*signatures); i++) {
        if (word((void *)image, signatures[i].offset) != signatures[i].value) return false;
    }
    return true;
}

static int match_main(struct dl_phdr_info *info, size_t size, void *data)
{
    (void)size;
    (void)data;
    if (info->dlpi_name[0]) return 0;
    for (ElfW(Half) i = 0; i < info->dlpi_phnum; i++) {
        const ElfW(Phdr) *segment = &info->dlpi_phdr[i];
        if (segment->p_type == PT_LOAD && segment->p_vaddr == 0 && segment->p_flags == (PF_R | PF_X)
            && segment->p_filesz > PLAY_AUDIO + 8 && approved_image(info->dlpi_addr)) {
            base = info->dlpi_addr;
            break;
        }
    }
    return 1;
}

static bool install(void)
{
    size_t pagesize = getauxval(AT_PAGESZ);
    if (!pagesize) return false;
    unsigned char *entry = (void *)(base + PLAY_AUDIO);
    void *page = (void *)((uintptr_t)entry & ~(pagesize - 1));
    uint32_t *continuation = mmap(NULL, pagesize, PROT_READ | PROT_WRITE,
                                  MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (continuation == MAP_FAILED) return false;
    // The verified prologue is two fixed Thumb-2 instructions without PC operands.
    memcpy(continuation, entry, 8);
    continuation[2] = 0xf000f8dfu;  /* ldr.w pc, [pc, #0] */
    continuation[3] = (uint32_t)(uintptr_t)(entry + 8) | 1u;
    if (mprotect(continuation, pagesize, PROT_READ | PROT_EXEC)
        || mprotect(page, pagesize, PROT_READ | PROT_WRITE | PROT_EXEC)) {
        munmap(continuation, pagesize);
        return false;
    }
    __builtin___clear_cache((char *)continuation, (char *)continuation + 16);
    play_audio = (void *)((uintptr_t)continuation | 1u);
    put(entry, 4, (uint32_t)(uintptr_t)mediad_play_audio);
    put(entry, 0, 0xf000f8dfu);
    __builtin___clear_cache((char *)entry, (char *)entry + 8);
    if (mprotect(page, pagesize, PROT_READ | PROT_EXEC)) {
        memcpy(entry, continuation, 8);
        __builtin___clear_cache((char *)entry, (char *)entry + 8);
        mprotect(page, pagesize, PROT_READ | PROT_EXEC);
        munmap(continuation, pagesize);
        return false;
    }
    return true;
}

static bool is_mediad(void)
{
    FILE *command = fopen("/proc/self/cmdline", "r");
    if (!command) return false;
    char arguments[4096];
    size_t length = fread(arguments, 1, sizeof(arguments), command);
    fclose(command);
    const char *start = arguments;
    const char *end = arguments + length;
    while (start < end) {
        const char *nul = memchr(start, '\0', (size_t)(end - start));
        if (!nul) break;
        if (nul - start == 8 && !memcmp(start, "--mediad", 8)) return true;
        start = nul + 1;
    }
    return false;
}

__attribute__((constructor)) static void activate(void)
{
    if (!is_mediad()) return;
    dl_iterate_phdr(match_main, NULL);
    if (!base || stat(INDEX, &last_index) || !load_index() || !install()) {
        fputs("fkc: module inactive (firmware, index or hook check failed)\n", stderr);
        return;
    }
    fprintf(stderr, "fkc: native adapter active, %u MP3 replacements\n", (unsigned)row_count);
}
