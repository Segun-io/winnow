// macOS: drops the files of a benchmark dataset from the file cache without root, and proves it.
//
//   cc -O2 -o evict evict.c && ./evict <dir>            evict, then report what is still cached
//   ./evict <dir> --check                                only report
//
// msync(MS_INVALIDATE) on a mapping of the file discards its cached pages. mincore() says which pages are in memory.
// Reads `<dir>/manifest.json` only for the paths, which it finds by looking for `"path":"`.
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

static long long resident_pages(void *map, size_t length, size_t page) {
  size_t pages = (length + page - 1) / page;
  char *vector = malloc(pages);
  long long count = 0;
  if (mincore(map, length, vector) == 0)
    for (size_t i = 0; i < pages; i++) count += (vector[i] & MINCORE_INCORE) != 0;
  free(vector);
  return count;
}

int main(int argc, char **argv) {
  if (argc < 2) return fprintf(stderr, "usage: evict <dir> [--check]\n"), 2;
  int check_only = argc > 2 && strcmp(argv[2], "--check") == 0;
  char manifest_path[4096];
  snprintf(manifest_path, sizeof manifest_path, "%s/manifest.json", argv[1]);
  FILE *manifest = fopen(manifest_path, "r");
  if (!manifest) return perror(manifest_path), 1;
  fseek(manifest, 0, SEEK_END);
  long size = ftell(manifest);
  rewind(manifest);
  char *text = malloc(size + 1);
  fread(text, 1, size, manifest);
  text[size] = 0;
  fclose(manifest);

  size_t page = (size_t)getpagesize();
  long long files = 0, before = 0, after = 0, total = 0;
  const char *key = "\"path\":\"";
  for (char *at = strstr(text, key); at; at = strstr(at, key)) {
    at += strlen(key);
    char *end = strchr(at, '"');
    char path[4096];
    snprintf(path, sizeof path, "%s/%.*s", argv[1], (int)(end - at), at);
    int fd = open(path, O_RDONLY);
    if (fd < 0) return perror(path), 1;
    struct stat info;
    fstat(fd, &info);
    void *map = mmap(NULL, info.st_size, PROT_READ, MAP_SHARED, fd, 0);
    if (map == MAP_FAILED) return perror("mmap"), 1;
    total += (info.st_size + page - 1) / page;
    before += resident_pages(map, info.st_size, page);
    if (!check_only && msync(map, info.st_size, MS_INVALIDATE) != 0) return perror("msync"), 1;
    after += resident_pages(map, info.st_size, page);
    munmap(map, info.st_size);
    close(fd);
    files++;
  }
  fprintf(stderr, "%lld files, %lld pages: %.1f%% cached before, %.1f%% after\n", files, total,
          100.0 * before / total, 100.0 * after / total);
  return 0;
}
