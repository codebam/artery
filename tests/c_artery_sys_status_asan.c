/* Standalone ASan/UBSan and TSan harness for artery_sys.c status/volume/async routines.
 * Build (from repo root):
 *   clang -Wall -Wextra -Werror -fsanitize=address,undefined \
 *     -Iapps/artery/c tests/c_artery_sys_status_asan.c apps/artery/c/artery_sys.c \
 *     -ldl -lpthread -o c_artery_sys_status_asan
 *   clang -Wall -Wextra -Werror -fsanitize=thread \
 *     -Iapps/artery/c tests/c_artery_sys_status_asan.c apps/artery/c/artery_sys.c \
 *     -ldl -lpthread -o status_tsan
 */
#define _GNU_SOURCE
#include "artery_sys.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <locale.h>
#include <poll.h>
#include <pthread.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

#define ST_BUF_CAP 16384u

static int g_failures = 0;

static void check(int cond, const char *what) {
    if (!cond) {
        g_failures++;
        fprintf(stderr, "FAIL: %s\n", what);
    }
}

/* ---- Minimal strict JSON validator ---- */
static const char *jws(const char *p) {
    while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
    return p;
}

static int jstr(const char **pp) {
    const char *p = *pp;
    if (*p != '"') return 0;
    p++;
    while (*p && *p != '"') {
        unsigned char c = (unsigned char)*p;
        if (c < 0x20) return 0;
        if (c == '\\') {
            p++;
            if (*p == 'u') {
                for (int i = 0; i < 4; i++) {
                    char c1 = p[1 + i];
                    if (!((c1 >= '0' && c1 <= '9') || (c1 >= 'a' && c1 <= 'f') || (c1 >= 'A' && c1 <= 'F'))) return 0;
                }
                p += 4;
            } else if (!strchr("\"\\/bfnrt", *p)) {
                return 0;
            }
        }
        p++;
    }
    if (*p != '"') return 0;
    *pp = p + 1;
    return 1;
}

static int jval(const char **pp, int depth) {
    if (depth > 64) return 0;
    const char *p = jws(*pp);
    if (*p == '"') {
        if (!jstr(&p)) return 0;
        *pp = p;
        return 1;
    }
    if (*p == '[') {
        p = jws(p + 1);
        if (*p == ']') { *pp = p + 1; return 1; }
        for (;;) {
            if (!jval(&p, depth + 1)) return 0;
            p = jws(p);
            if (*p == ']') { *pp = p + 1; return 1; }
            if (*p != ',') return 0;
            p = jws(p + 1);
        }
    }
    if (*p == '{') {
        p = jws(p + 1);
        if (*p == '}') { *pp = p + 1; return 1; }
        for (;;) {
            if (!jstr(&p)) return 0;
            p = jws(p);
            if (*p != ':') return 0;
            p = jws(p + 1);
            if (!jval(&p, depth + 1)) return 0;
            p = jws(p);
            if (*p == '}') { *pp = p + 1; return 1; }
            if (*p != ',') return 0;
            p = jws(p + 1);
        }
    }
    if (strncmp(p, "true", 4) == 0) { *pp = p + 4; return 1; }
    if (strncmp(p, "false", 5) == 0) { *pp = p + 5; return 1; }
    if (strncmp(p, "null", 4) == 0) { *pp = p + 4; return 1; }
    if (*p == '-') p++;
    if (*p == '0') {
        p++;
    } else if (*p >= '1' && *p <= '9') {
        while (*p >= '0' && *p <= '9') p++;
    } else {
        return 0;
    }
    if (*p == '.') {
        p++;
        if (*p < '0' || *p > '9') return 0;
        while (*p >= '0' && *p <= '9') p++;
    }
    if (*p == 'e' || *p == 'E') {
        p++;
        if (*p == '+' || *p == '-') p++;
        if (*p < '0' || *p > '9') return 0;
        while (*p >= '0' && *p <= '9') p++;
    }
    *pp = p;
    return 1;
}

static int json_valid_n(const char *s, int32_t n) {
    if (n <= 0 || s[n - 1] != '}') return 0;
    const char *p = jws(s);
    if (!jval(&p, 0)) return 0;
    return *jws(p) == '\0';
}

/* Run localedef quietly (stdout/stderr -> /dev/null) to build a comma locale locally. */
static int run_localedef_build(const char *out_dir) {
    int devnull = open("/dev/null", O_RDWR);
    if (devnull < 0) return -1;
    posix_spawn_file_actions_t fa;
    int init_rc = posix_spawn_file_actions_init(&fa);
    if (init_rc != 0) { close(devnull); return -1; }
    (void)posix_spawn_file_actions_adddup2(&fa, devnull, STDOUT_FILENO);
    (void)posix_spawn_file_actions_adddup2(&fa, devnull, STDERR_FILENO);
    if (devnull != STDOUT_FILENO) (void)posix_spawn_file_actions_addclose(&fa, devnull);

    char *argv[] = {
        (char *)"localedef", (char *)"--no-archive", (char *)"-f", (char *)"UTF-8",
        (char *)"-i", (char *)"de_DE", (char *)out_dir, NULL
    };
    pid_t pid = -1;
    int rc = posix_spawnp(&pid, "localedef", &fa, NULL, argv, environ);
    (void)posix_spawn_file_actions_destroy(&fa);
    close(devnull);
    if (rc != 0 || pid <= 0) return -1;
    int wst = 0;
    while (waitpid(pid, &wst, 0) < 0) {
        if (errno != EINTR) return -1;
    }
    return (WIFEXITED(wst) && WEXITSTATUS(wst) == 0) ? 0 : -1;
}

static int try_comma_locale(char *chosen, size_t chosen_cap) {
    static const char *names[] = {
        "de_DE.UTF-8", "de_DE.utf8", "fr_FR.UTF-8", "fr_FR.utf8",
        "it_IT.UTF-8", "es_ES.UTF-8", "nl_NL.UTF-8", NULL
    };
    for (int i = 0; names[i]; i++) {
        if (setlocale(LC_NUMERIC, names[i]) != NULL) {
            const struct lconv *lc = localeconv();
            if (lc && lc->decimal_point && strcmp(lc->decimal_point, ",") == 0) {
                snprintf(chosen, chosen_cap, "%s", names[i]);
                return 1;
            }
        }
    }
    return 0;
}

static void test_comma_locale_json(const char *tmpdir) {
    char chosen[64] = { 0 };
    char locroot[1024], locout[1100], lcpath[1100];
    snprintf(locroot, sizeof(locroot), "%s/locales", tmpdir);
    snprintf(locout, sizeof(locout), "%s/de_DE.UTF-8", locroot);
    int have_local = 0;
    if (mkdir(locroot, 0755) == 0 || errno == EEXIST) {
        if (run_localedef_build(locout) == 0) {
            snprintf(lcpath, sizeof(lcpath), "%s/LC_NUMERIC", locout);
            if (access(lcpath, R_OK) == 0 && setenv("LOCPATH", locroot, 1) == 0) {
                have_local = 1;
            }
        }
    }
    (void)have_local;
    int found = try_comma_locale(chosen, sizeof(chosen));
    if (!found) {
        unsetenv("LOCPATH");
        found = try_comma_locale(chosen, sizeof(chosen));
    }

    if (!found) {
        setlocale(LC_NUMERIC, "C");
        printf("SKIP: comma locale unavailable (setlocale and local localedef both failed)\n");
        return;
    }

    const struct lconv *lc_before = localeconv();
    check(lc_before && strcmp(lc_before->decimal_point, ",") == 0,
          "LC_NUMERIC decimal_point is comma before sample_status");

    uint8_t *buf = (uint8_t *)calloc(1, ST_BUF_CAP);
    if (!buf) exit(2);
    unsetenv("ARTERY_STATUS_PROBE_GAMES");
    for (int i = 0; i < 3; i++) {
        memset(buf, 0, ST_BUF_CAP);
        int32_t n = artery_sys_sample_status(buf, ST_BUF_CAP);
        check(n > 0 && n < (int32_t)ST_BUF_CAP && json_valid_n((char *)buf, n),
              "sample_status emits strictly valid JSON under comma locale");
        const char *ld = strstr((char *)buf, "\"load\":");
        int dot_ok = 0;
        if (ld) {
            const char *comma = strchr(ld, ',');
            const char *dot = strchr(ld, '.');
            dot_ok = comma && dot && dot < comma;
        }
        check(dot_ok, "sample_status 'load' float uses '.' decimal point under comma locale");
        const struct lconv *lc_after = localeconv();
        check(lc_after && strcmp(lc_after->decimal_point, ",") == 0,
              "thread LC_NUMERIC restored to comma locale after sample_status");
    }
    check(artery_sys_sample_status(buf, 0) == -EINVAL, "sample_status(out_cap=0) -> -EINVAL");
    check(artery_sys_sample_status(buf, 31) == -EINVAL, "sample_status(out_cap=31) -> -EINVAL");
    check(artery_sys_sample_status(NULL, ST_BUF_CAP) == -EINVAL, "sample_status(NULL) -> -EINVAL");
    check(artery_sys_sample_status(buf, 32) < 0, "sample_status tiny out_cap=32 fails cleanly");
    free(buf);

    setlocale(LC_NUMERIC, "C");
    unsetenv("LOCPATH");
    printf("Comma-locale JSON validation passed with LC_NUMERIC=%s\n", chosen);
}

static char *read_entire_file(const char *path, size_t *out_len) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    char *buf = (char *)malloc(65536);
    if (!buf) { fclose(f); return NULL; }
    size_t n = fread(buf, 1, 65535, f);
    fclose(f);
    buf[n] = '\0';
    if (out_len) *out_len = n;
    return buf;
}

static void setup_fake_wpctl(const char *tmpdir, char *log_path_out, size_t log_cap) {
    char wp_path[1024], script[2048];
    snprintf(wp_path, sizeof(wp_path), "%s/wpctl", tmpdir);
    snprintf(log_path_out, log_cap, "%s/wpctl.log", tmpdir);
    snprintf(script, sizeof(script),
             "#!/bin/sh\n"
             "if [ \"$1\" = \"get-volume\" ]; then\n"
             "  printf 'Volume: 0.42\\n'\n"
             "  exit 0\n"
             "fi\n"
             "printf '%%s\\n' \"$*\" >> '%s'\n"
             "exit 0\n", log_path_out);
    FILE *f = fopen(wp_path, "wb");
    if (!f) exit(2);
    size_t slen = strlen(script);
    if (fwrite(script, 1, slen, f) != slen) exit(2);
    if (fclose(f) != 0) exit(2);
    if (chmod(wp_path, 0755) != 0) exit(2);

    const char *old_path = getenv("PATH");
    char *new_path = (char *)malloc(strlen(tmpdir) + (old_path ? strlen(old_path) : 0) + 2);
    if (!new_path) exit(2);
    size_t npsz = strlen(tmpdir) + (old_path ? strlen(old_path) : 0) + 2;
    snprintf(new_path, npsz, "%s:%s", tmpdir, old_path ? old_path : "");
    if (setenv("PATH", new_path, 1) != 0) exit(2);
    if (setenv("WPCTL_LOG", log_path_out, 1) != 0) exit(2);
    free(new_path);
}

static void test_set_volume_clamping(const char *log_path) {
    check(artery_sys_set_volume(NULL, 5, 0) == -EINVAL, "set_volume(NULL) -> -EINVAL");
    check(artery_sys_set_volume("", 5, 0) == -EINVAL, "set_volume(\"\") -> -EINVAL");
    check(artery_sys_set_volume("bogus", 5, 0) == -EINVAL, "set_volume(\"bogus\") -> -EINVAL");
    check(artery_sys_set_volume("Speaker", 5, 0) == -EINVAL, "set_volume case-sensitive target rejected");
    check(artery_sys_set_volume("sink ", 5, 0) == -EINVAL, "set_volume trailing space target rejected");

    /* Truncate log for exact argument assertions. */
    FILE *tf = fopen(log_path, "wb");
    if (tf) fclose(tf);

    check(artery_sys_set_volume("sink", INT32_MIN, 0) == 0, "set_volume(sink, INT32_MIN) returns 0");
    check(artery_sys_set_volume("sink", INT32_MAX, 0) == 0, "set_volume(sink, INT32_MAX) returns 0");
    check(artery_sys_set_volume("mic", INT32_MIN + 1, 0) == 0, "set_volume(mic, INT32_MIN+1) returns 0");
    check(artery_sys_set_volume("source", INT32_MAX - 1, 0) == 0, "set_volume(source, INT32_MAX-1) returns 0");
    check(artery_sys_set_volume("sink", -1000, 0) == 0, "set_volume(-1000) clamped");
    check(artery_sys_set_volume("sink", 0, 1) == 0, "set_volume mute_toggle on sink returns 0");
    check(artery_sys_set_volume("mic", 0, 1) == 0, "set_volume mute_toggle on mic returns 0");
    check(artery_sys_set_volume("sink", 0, 0) == 0, "set_volume(delta=0,mute=0) no-op returns 0");

    size_t llen = 0;
    char *log = read_entire_file(log_path, &llen);
    check(log != NULL, "wpctl log file readable");
    if (log) {
        check(strstr(log, "set-volume -l 1.0 @DEFAULT_AUDIO_SINK@ 100%-\n") != NULL,
              "INT32_MIN delta clamped to 100%-");
        check(strstr(log, "set-volume -l 1.0 @DEFAULT_AUDIO_SINK@ 100%+\n") != NULL,
              "INT32_MAX delta clamped to 100%+");
        check(strstr(log, "set-volume -l 1.0 @DEFAULT_AUDIO_SOURCE@ 100%-\n") != NULL &&
              strstr(log, "set-volume -l 1.0 @DEFAULT_AUDIO_SOURCE@ 100%+\n") != NULL,
              "source/mic extreme deltas clamped to 100%");
        check(strstr(log, "set-mute @DEFAULT_AUDIO_SINK@ toggle\n") != NULL &&
              strstr(log, "set-mute @DEFAULT_AUDIO_SOURCE@ toggle\n") != NULL,
              "mute_toggle uses expected wpctl set-mute args");
        /* 7 mutating calls above (4 delta clamp + 1 -1000 + 2 mute), 0-delta no-op omitted. */
        int lines = 0;
        for (char *p = log; *p; p++) if (*p == '\n') lines++;
        check(lines == 7, "delta_pct=0 with mute=0 did not spawn wpctl");
        free(log);
    }
}

struct thread_args {
    int id;
    int is_writer;
    int errors;
};

static void *async_worker_client(void *arg) {
    struct thread_args *ta = (struct thread_args *)arg;
    uint8_t *buf = (uint8_t *)calloc(1, ST_BUF_CAP);
    uint8_t *copy = (uint8_t *)calloc(1, ST_BUF_CAP);
    if (!buf || !copy) { free(buf); free(copy); ta->errors += 1000; return NULL; }

    for (int i = 0; i < 120; i++) {
        if (ta->is_writer) {
            const char *targets[3] = { "sink", "source", "mic" };
            const char *t = targets[(i + ta->id) % 3];
            int32_t d = (i % 3 == 0) ? INT32_MAX : (i % 3 == 1) ? INT32_MIN : (i - 60);
            int mute = (i % 11 == 0) ? 1 : 0;
            if (artery_sys_status_async_set_volume(t, d, mute) != 0) ta->errors++;
            if (artery_sys_status_async_set_volume("invalid_target", d, 0) != -EINVAL) ta->errors++;
            if (artery_sys_status_async_request() != 0) ta->errors++;
        } else {
            memset(copy, 0, ST_BUF_CAP);
            int32_t np = artery_sys_status_async_poll(copy, ST_BUF_CAP);
            if (np < 0) ta->errors++;
            if (np > 0 && !json_valid_n((char *)copy, np)) ta->errors++;

            memset(copy, 0, ST_BUF_CAP);
            int32_t nc = artery_sys_status_async_cached(copy, ST_BUF_CAP);
            if (nc < 0) ta->errors++;
            if (nc > 0 && !json_valid_n((char *)copy, nc)) ta->errors++;

            if (i % 4 == 0) {
                memset(buf, 0, ST_BUF_CAP);
                int32_t ns = artery_sys_sample_status(buf, ST_BUF_CAP);
                if (ns <= 0 || !json_valid_n((char *)buf, ns)) ta->errors++;
            }
            int wfd = artery_sys_status_async_wake_fd();
            if (wfd < 0) ta->errors++;
            struct pollfd pfd = { .fd = wfd, .events = POLLIN, .revents = 0 };
            int pr = poll(&pfd, 1, 0);
            if (pr < 0) ta->errors++;
        }
    }

    free(buf);
    free(copy);
    return NULL;
}

static void test_status_async_concurrency(const char *log_path) {
    check(artery_sys_status_async_set_volume(NULL, 1, 0) == -EINVAL, "async_set_volume(NULL) -> -EINVAL");
    check(artery_sys_status_async_set_volume("", 1, 0) == -EINVAL, "async_set_volume(\"\") -> -EINVAL");
    check(artery_sys_status_async_set_volume("headset", 1, 0) == -EINVAL, "async_set_volume(\"headset\") -> -EINVAL");
    check(artery_sys_status_async_set_volume("SINK", 1, 0) == -EINVAL, "async_set_volume uppercase rejected");
    check(artery_sys_status_async_poll(NULL, 64) == -EINVAL, "status_async_poll(NULL) -> -EINVAL");
    check(artery_sys_status_async_cached(NULL, 64) == -EINVAL, "status_async_cached(NULL) -> -EINVAL");

    uint8_t *buf = (uint8_t *)calloc(1, ST_BUF_CAP);
    if (!buf) exit(2);
    check(artery_sys_status_async_poll(buf, 0) == -EINVAL, "status_async_poll(cap=0) -> -EINVAL");
    check(artery_sys_status_async_cached(buf, 0) == -EINVAL, "status_async_cached(cap=0) -> -EINVAL");
    check(artery_sys_status_async_poll(buf, ST_BUF_CAP) == 0, "async_poll before requests returns 0");
    check(artery_sys_status_async_cached(buf, ST_BUF_CAP) == 0, "async_cached before requests returns 0");

    int wfd = artery_sys_status_async_wake_fd();
    check(wfd >= 0, "status_async_wake_fd returns fd >= 0");
    check(artery_sys_status_async_wake_fd() == wfd, "status_async_wake_fd idempotent");
    check((fcntl(wfd, F_GETFL, 0) & O_NONBLOCK) != 0, "wake eventfd has O_NONBLOCK");
    check((fcntl(wfd, F_GETFD, 0) & FD_CLOEXEC) != 0, "wake eventfd has FD_CLOEXEC");

    /* Coalesced burst of requests. */
    for (int i = 0; i < 64; i++) {
        check(artery_sys_status_async_request() == 0, "status_async_request returns 0");
    }

    /* Queue overflow burst (>16 ring capacity, coalescing on matching tail target). */
    for (int i = 0; i < 400; i++) {
        const char *t = (i % 2 == 0) ? "sink" : "source";
        int32_t d = (i % 2 == 0) ? INT32_MAX : INT32_MIN;
        if (artery_sys_status_async_set_volume(t, d, 0) != 0) g_failures++;
        if (i % 17 == 0) {
            if (artery_sys_status_async_set_volume("sink", i, 1) != 0) g_failures++;
        }
    }

    /* Wait for a result and wake eventfd notification. */
    struct pollfd pfd = { .fd = wfd, .events = POLLIN, .revents = 0 };
    int pr = poll(&pfd, 1, 5000);
    check(pr > 0 && (pfd.revents & POLLIN) != 0, "wake eventfd signaled POLLIN on published status");

    int got_result = 0;
    for (int i = 0; i < 200 && !got_result; i++) {
        memset(buf, 0, ST_BUF_CAP);
        int32_t n = artery_sys_status_async_poll(buf, ST_BUF_CAP);
        if (n > 0) {
            got_result = 1;
            check(n < (int32_t)ST_BUF_CAP && json_valid_n((char *)buf, n),
                  "status_async_poll returns valid JSON snapshot");
        } else if (n < 0) {
            break;
        } else {
            usleep(10 * 1000);
        }
    }
    check(got_result, "status_async_poll eventually delivers snapshot");

    /* Wait for cached snapshot, then verify -ENOSPC behavior and cached persistence. */
    int have_cached = 0;
    for (int i = 0; i < 300; i++) {
        memset(buf, 0, ST_BUF_CAP);
        int32_t nc = artery_sys_status_async_cached(buf, ST_BUF_CAP);
        if (nc > 0) { have_cached = 1; break; }
        usleep(10 * 1000);
    }
    check(have_cached, "status_async_cached returns >0 once a sample has completed");
    if (have_cached) {
        uint8_t tiny[16];
        check(artery_sys_status_async_cached(tiny, sizeof(tiny)) == -ENOSPC,
              "status_async_cached tiny buffer -> -ENOSPC");
        int32_t cp = artery_sys_status_async_poll(tiny, sizeof(tiny));
        check(cp == -ENOSPC || cp == 0, "status_async_poll tiny buffer -> -ENOSPC or 0 (none pending)");
        memset(buf, 0, ST_BUF_CAP);
        int32_t again = artery_sys_status_async_cached(buf, ST_BUF_CAP);
        check(again > 0 && json_valid_n((char *)buf, again),
              "status_async_cached non-destructive and -ENOSPC preserves snapshot");
    }

    /* Concurrent multi-threaded producers/consumers for TSan verification. */
    pthread_t tids[4] = { 0, 0, 0, 0 };
    int created[4] = { 0, 0, 0, 0 };
    struct thread_args tas[4];
    for (int i = 0; i < 4; i++) {
        tas[i].id = i;
        tas[i].is_writer = (i < 2);
        tas[i].errors = 0;
        int trc = pthread_create(&tids[i], NULL, async_worker_client, &tas[i]);
        check(trc == 0, "pthread_create for status stress thread");
        if (trc == 0) created[i] = 1;
    }
    int total_errors = 0;
    for (int i = 0; i < 4; i++) {
        if (created[i]) {
            if (pthread_join(tids[i], NULL) != 0 || tas[i].errors > 0) total_errors += 1;
        }
    }
    check(total_errors == 0, "concurrent status_async_poll/cached/set_volume/request stress had zero errors");

    /* Drain pending result snapshots until worker goes idle. */
    for (int i = 0; i < 100; i++) {
        memset(buf, 0, ST_BUF_CAP);
        int32_t n = artery_sys_status_async_poll(buf, ST_BUF_CAP);
        if (n > 0) {
            check(json_valid_n((char *)buf, n), "drained async snapshot valid JSON");
            break;
        }
        usleep(20 * 1000);
    }
    /* Let worker finish any queued volume jobs so temp log cleanup is quiet. */
    usleep(300 * 1000);
    free(buf);

    /* Clean up fake wpctl files (leave wake eventfd open for the process lifetime). */
    unlink(log_path);
    char wp_path[1024];
    snprintf(wp_path, sizeof(wp_path), "%s", log_path);
    char *slash = strrchr(wp_path, '/');
    if (slash) {
        snprintf(slash + 1, 16, "wpctl");
        unlink(wp_path);
    }
}

int main(void) {
    char tmpl[] = "/tmp/c_status_asan_XXXXXX";
    char *tmpdir = mkdtemp(tmpl);
    if (!tmpdir) return 2;

    /* Run single-threaded locale + sync volume tests before worker thread starts. */
    test_comma_locale_json(tmpdir);
    setlocale(LC_NUMERIC, "C");

    char log_path[1200];
    setup_fake_wpctl(tmpdir, log_path, sizeof(log_path));
    test_set_volume_clamping(log_path);
    test_status_async_concurrency(log_path);

    if (rmdir(tmpdir) != 0) {
        /* Log file may have late writes from worker before idle; retry unlink quietly. */
        unlink(log_path);
        rmdir(tmpdir);
    }

    if (g_failures != 0) {
        fprintf(stderr, "STATUS_ASAN FAILED: %d failures\n", g_failures);
        return 1;
    }
    printf("STATUS_ASAN OK: all sample_status/set_volume/status_async checks passed\n");
    return 0;
}
