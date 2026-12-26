/* Standalone ASan/UBSan harness for artery_sys.c desktop app discovery/launch.
 * Build (from repo root):
 *   clang -Wall -Wextra -Werror -fsanitize=address,undefined \
 *     -Iapps/artery/c tests/c_artery_sys_desktop_asan.c apps/artery/c/artery_sys.c \
 *     -ldl -lpthread -o c_artery_sys_desktop_asan
 */
#define _GNU_SOURCE
#include "artery_sys.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <ftw.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

static int g_failures = 0;

static void check(int cond, const char *what) {
    if (!cond) {
        g_failures++;
        fprintf(stderr, "FAIL: %s\n", what);
    }
}

/* ---- Minimal strict JSON validator (strings, numbers, bool, null, arrays, objects) ---- */
static const char *jws(const char *p) {
    while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
    return p;
}

static int jhex(char c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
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
                    if (!jhex(p[1 + i])) return 0;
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

static int json_valid(const char *s) {
    const char *p = jws(s);
    if (!jval(&p, 0)) return 0;
    return *jws(p) == '\0';
}

static void mkdir_p(const char *path) {
    char tmp[1024];
    if (strlen(path) >= sizeof(tmp)) exit(2);
    snprintf(tmp, sizeof(tmp), "%s", path);
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(tmp, 0755) != 0 && errno != EEXIST) exit(2);
            *p = '/';
        }
    }
    if (mkdir(tmp, 0755) != 0 && errno != EEXIST) exit(2);
}

static void write_text_file(const char *path, const char *content) {
    FILE *f = fopen(path, "wb");
    if (!f) { perror("fopen"); exit(2); }
    size_t len = strlen(content);
    if (len > 0 && fwrite(content, 1, len, f) != len) exit(2);
    if (fclose(f) != 0) exit(2);
}

static void write_bytes_file(const char *path, size_t size) {
    FILE *f = fopen(path, "wb");
    if (!f) { perror("fopen bytes"); exit(2); }
    uint8_t block[4096];
    memset(block, 0x5c, sizeof(block));
    size_t left = size;
    while (left > 0) {
        size_t chunk = left > sizeof(block) ? sizeof(block) : left;
        if (fwrite(block, 1, chunk, f) != chunk) exit(2);
        left -= chunk;
    }
    if (fclose(f) != 0) exit(2);
}

static void write_desktop_full(const char *apps_dir, const char *fname,
                               const char *name, const char *body_lines) {
    char path[1024];
    snprintf(path, sizeof(path), "%s/%s", apps_dir, fname);
    FILE *f = fopen(path, "wb");
    if (!f) { perror("fopen desktop"); exit(2); }
    fprintf(f, "[Desktop Entry]\nType=Application\nName=%s\n", name ? name : "FallbackName");
    if (!body_lines || !strstr(body_lines, "Exec=")) {
        fputs("Exec=/bin/true\n", f);
    }
    if (body_lines) fputs(body_lines, f);
    fclose(f);
}

static int count_substr(const char *hay, const char *needle) {
    int n = 0;
    size_t nl = strlen(needle);
    const char *p = hay;
    while ((p = strstr(p, needle)) != NULL) {
        n++;
        p += nl;
    }
    return n;
}

static int count_json_ids(const char *json, char ids[][300], int max_ids) {
    int n = 0;
    const char *p = json;
    while ((p = strstr(p, "\"id\":\"")) != NULL) {
        p += 6;
        size_t l = 0;
        while (p[l] && p[l] != '"' && l < 299) l++;
        if (p[l] != '"') break;
        if (n < max_ids) {
            memcpy(ids[n], p, l);
            ids[n][l] = '\0';
        }
        n++;
        p += l + 1;
    }
    return n;
}

static int ids_all_unique(char ids[][300], int n) {
    for (int i = 0; i < n && i < 256; i++) {
        for (int j = i + 1; j < n && j < 256; j++) {
            if (strcmp(ids[i], ids[j]) == 0) return 0;
        }
    }
    return 1;
}

static int rm_tree_cb(const char *fpath, const struct stat *sb, int typeflag, struct FTW *ftwbuf) {
    (void)sb; (void)typeflag; (void)ftwbuf;
    return remove(fpath);
}

static void remove_tree(const char *root) {
    nftw(root, rm_tree_cb, 16, FTW_DEPTH | FTW_PHYS);
}

int main(void) {
    char tmpl[] = "/tmp/c_desktop_asan_XXXXXX";
    char *root = mkdtemp(tmpl);
    if (!root) return 2;

    char home[512], home_apps[512], user_sub[512], abs_a[512], apps_a[512], abs_b[512], apps_b[512];
    snprintf(home, sizeof(home), "%s/home", root);
    snprintf(home_apps, sizeof(home_apps), "%s/.local/share/applications", home);
    snprintf(user_sub, sizeof(user_sub), "artery_no_such_user_%ld", (long)getpid());
    snprintf(abs_a, sizeof(abs_a), "%s/xdg_a", root);
    snprintf(apps_a, sizeof(apps_a), "%s/applications", abs_a);
    snprintf(abs_b, sizeof(abs_b), "%s/xdg_b", root);
    snprintf(apps_b, sizeof(apps_b), "%s/applications", abs_b);
    mkdir_p(home_apps);
    mkdir_p(apps_a);
    mkdir_p(apps_b);

    if (setenv("HOME", home, 1) != 0) return 2;
    if (setenv("USER", user_sub, 1) != 0) return 2;
    char xdg_ab[1100];
    snprintf(xdg_ab, sizeof(xdg_ab), "%s:%s", abs_a, abs_b);
    if (setenv("XDG_DATA_DIRS", xdg_ab, 1) != 0) return 2;
    if (chdir(root) != 0) return 2;

    uint8_t *buf = (uint8_t *)malloc(131072);
    if (!buf) return 2;

    /* 1) Invalid parameters. */
    check(artery_sys_scan_desktop_apps("", NULL, 0) == -EINVAL, "scan(NULL out_buf) -> -EINVAL");
    check(artery_sys_scan_desktop_apps("", buf, 0) == -EINVAL, "scan(out_cap=0) -> -EINVAL");
    check(artery_sys_scan_desktop_apps("", buf, 1) == -EINVAL, "scan(out_cap=1) -> -EINVAL");
    check(artery_sys_scan_desktop_apps("", buf, 3) == -EINVAL, "scan(out_cap=3) -> -EINVAL");

    /* 2) Quotes and backslashes in Name/Comment escaped into valid JSON. */
    write_desktop_full(apps_a, "zq_esc.desktop", "ZqEsc \"Alpha\" \\Beta\\ Path",
                       "Comment=Detail \"Q\" \\Back\\End\n");
    memset(buf, 0, 131072);
    int32_t rc = artery_sys_scan_desktop_apps("ZqEsc", buf, 131072);
    check(rc > 0 && (size_t)rc == strlen((char *)buf) && json_valid((char *)buf),
          "scan with quotes/backslashes emits valid JSON");
    check(strstr((char *)buf, "\\\"Alpha\\\"") != NULL && strstr((char *)buf, "\\\\Beta\\\\") != NULL,
          "JSON escapes double quotes and backslashes");

    /* 3) NoDisplay / Hidden / Type / group / missing-key filtering. */
    write_desktop_full(apps_a, "zq_nodisp.desktop", "ZqNoDisplayApp", "NoDisplay=true\n");
    write_desktop_full(apps_a, "zq_hidden.desktop", "ZqHiddenApp", "Hidden=true\n");
    write_desktop_full(apps_a, "zq_visible_flags.desktop", "ZqVisibleFlagsApp", "Hidden=false\nNoDisplay=false\n");
    char tmpfile[600];
    snprintf(tmpfile, sizeof(tmpfile), "%s/zq_type_link.desktop", apps_a);
    write_text_file(tmpfile, "[Desktop Entry]\nType=Link\nName=ZqTypeLinkApp\nExec=/bin/true\n");
    snprintf(tmpfile, sizeof(tmpfile), "%s/zq_no_exec.desktop", apps_a);
    write_text_file(tmpfile, "[Desktop Entry]\nType=Application\nName=ZqNoExecApp\n");
    snprintf(tmpfile, sizeof(tmpfile), "%s/zq_no_name.desktop", apps_a);
    write_text_file(tmpfile, "[Desktop Entry]\nType=Application\nExec=/bin/true\n");
    snprintf(tmpfile, sizeof(tmpfile), "%s/zq_wrong_group.desktop", apps_a);
    write_text_file(tmpfile, "[Desktop Action foo]\nType=Application\nName=ZqWrongGroupApp\nExec=/bin/true\n");

    rc = artery_sys_scan_desktop_apps("Zq", buf, 131072);
    check(rc > 0 && json_valid((char *)buf), "combined filter scan valid JSON");
    check(strstr((char *)buf, "ZqVisibleFlagsApp") != NULL, "Hidden=false NoDisplay=false app included");
    check(strstr((char *)buf, "ZqNoDisplayApp") == NULL, "NoDisplay=true filtered out");
    check(strstr((char *)buf, "ZqHiddenApp") == NULL, "Hidden=true filtered out");
    check(strstr((char *)buf, "ZqTypeLinkApp") == NULL, "Type=Link filtered out");
    check(strstr((char *)buf, "ZqNoExecApp") == NULL, "missing Exec filtered out");
    check(strstr((char *)buf, "ZqNoName") == NULL, "missing Name filtered out");
    check(strstr((char *)buf, "ZqWrongGroupApp") == NULL, "keys outside [Desktop Entry] ignored");

    /* Case-insensitive filter and filename filter. */
    rc = artery_sys_scan_desktop_apps("zqvisibleflags", buf, 131072);
    check(rc > 0 && strstr((char *)buf, "ZqVisibleFlagsApp") != NULL, "case-insensitive Name filter");
    rc = artery_sys_scan_desktop_apps("zq_hidden.desktop", buf, 131072);
    check(rc > 0 && count_substr((char *)buf, "zq_hidden.desktop") == 0,
          "Hidden=true app excluded even when filtering by filename");
    rc = artery_sys_scan_desktop_apps("Detail", buf, 131072);
    check(rc > 0 && strstr((char *)buf, "ZqEsc") != NULL, "filter matches Comment detail");

    /* 4) >1023-byte lines: overlong Name truncation + tail Hidden=true must not hide app. */
    char long_xdg[512], long_apps[512];
    snprintf(long_xdg, sizeof(long_xdg), "%s/long_xdg", root);
    snprintf(long_apps, sizeof(long_apps), "%s/applications", long_xdg);
    mkdir_p(long_apps);

    char lpath[600];
    snprintf(lpath, sizeof(lpath), "%s/zq_long_name.desktop", long_apps);
    FILE *lf = fopen(lpath, "wb");
    if (!lf) return 2;
    fputs("[Desktop Entry]\nType=Application\nName=ZqLongLineApp", lf);
    for (int i = 0; i < 5000; i++) fputc('L', lf);
    fputs("\nExec=/bin/true\nHidden=false\n", lf);
    fclose(lf);

    snprintf(lpath, sizeof(lpath), "%s/zq_pad_tail.desktop", long_apps);
    lf = fopen(lpath, "wb");
    if (!lf) return 2;
    fputs("[Desktop Entry]\nType=Application\nName=ZqPadTailApp\nExec=/bin/true\nX-Pad=", lf);
    for (int i = 0; i < 1017; i++) fputc('A', lf); /* 6 + 1017 = 1023 bytes */
    fputs("Hidden=true\n", lf); /* must be discarded as part of overlong line */
    fputs("Comment=AfterLongLine\n", lf);
    fclose(lf);

    char long_xdg_env[520];
    snprintf(long_xdg_env, sizeof(long_xdg_env), "%s", long_xdg);
    if (setenv("XDG_DATA_DIRS", long_xdg_env, 1) != 0) return 2;
    rc = artery_sys_scan_desktop_apps("Zq", buf, 131072);
    check(rc > 0 && json_valid((char *)buf), "long-line desktop files produce valid JSON");
    check(strstr((char *)buf, "ZqLongLineApp") != NULL, ">5000-byte Name= line still discovers app with truncated name");
    check(strstr((char *)buf, "ZqPadTailApp") != NULL &&
          strstr((char *)buf, "AfterLongLine") != NULL, ">1023-byte line tail Hidden=true discarded, next line parsed");

    /* 5) >128 .desktop files: HOME decoys populate seen[128+] before XDG dirs; cross-dir dedup. */
    for (int i = 0; i < 200; i++) {
        char fn[64], nm[64];
        snprintf(fn, sizeof(fn), "zz_decoy_%03d.desktop", i);
        snprintf(nm, sizeof(nm), "ZzDecoy%03d", i);
        write_desktop_full(home_apps, fn, nm, NULL);
    }
    for (int i = 0; i < 40; i++) {
        char fn[64], nm[64];
        snprintf(fn, sizeof(fn), "zq_target_%03d.desktop", i);
        snprintf(nm, sizeof(nm), "ZqTarget%03d", i);
        write_desktop_full(apps_a, fn, nm, NULL);
        write_desktop_full(apps_b, fn, nm, NULL);
    }
    char long_fn[180];
    memset(long_fn, 'z', 130);
    memcpy(long_fn + 130, "_dup.desktop", 13);
    write_desktop_full(apps_a, long_fn, "ZqLongFilenameDup", NULL);
    write_desktop_full(apps_b, long_fn, "ZqLongFilenameDup", NULL);

    if (setenv("XDG_DATA_DIRS", xdg_ab, 1) != 0) return 2;
    memset(buf, 0, 131072);
    rc = artery_sys_scan_desktop_apps("ZqTarget", buf, 131072);
    char ids[512][300];
    int nid = count_json_ids((char *)buf, ids, 512);
    check(rc > 0 && json_valid((char *)buf) && nid == 40 && ids_all_unique(ids, nid),
          ">128 seen entries: 40 unique targets across 2 dirs emitted without duplicates");
    for (int i = 0; i < 40; i++) {
        char needle[64];
        snprintf(needle, sizeof(needle), "zq_target_%03d.desktop", i);
        check(count_substr((char *)buf, needle) == 1, "each target id emitted exactly once");
    }

    rc = artery_sys_scan_desktop_apps("ZqLongFilenameDup", buf, 131072);
    check(rc > 0 && count_substr((char *)buf, long_fn) == 1, ">127-char filename deduplicated across dirs");

    /* Unfiltered scan over >128 desktop files caps at 64 unique emitted ids and valid JSON. */
    rc = artery_sys_scan_desktop_apps(NULL, buf, 131072);
    nid = count_json_ids((char *)buf, ids, 512);
    check(rc > 0 && json_valid((char *)buf) && nid > 0 && nid <= 64 && ids_all_unique(ids, nid),
          "unfiltered scan over >128 apps emits <=64 unique ids and valid JSON");

    /* 6) Tight out_cap sweep: never overflow, always NUL-terminated valid JSON array. */
    for (size_t cap = 4; cap <= 900; cap++) {
        uint8_t *small = (uint8_t *)malloc(cap); /* ASan redzone directly after cap */
        if (!small) return 2;
        memset(small, 0xcc, cap);
        int32_t src = artery_sys_scan_desktop_apps("ZqTarget", small, cap);
        if (src < 0 || (size_t)src >= cap || small[src] != '\0' || !json_valid((char *)small)) {
            fprintf(stderr, "tight out_cap=%zu rc=%d bytes='%.*s'\n", cap, src, (int)cap, (char *)small);
            check(0, "tight out_cap produces bounded NUL-terminated JSON");
            free(small);
            break;
        }
        check(small[src - 1] == ']', "tight out_cap JSON closes with ']'");
        free(small);
    }

    /* 7) Relative XDG_DATA_DIRS ignored for apps and icons; absolute icons resolved. */
    char rel_apps[512], rel_pixmaps[512], abs_pixmaps[512];
    snprintf(rel_apps, sizeof(rel_apps), "%s/relshare/applications", root);
    snprintf(rel_pixmaps, sizeof(rel_pixmaps), "%s/relshare/pixmaps", root);
    snprintf(abs_pixmaps, sizeof(abs_pixmaps), "%s/pixmaps", abs_a);
    mkdir_p(rel_apps);
    mkdir_p(rel_pixmaps);
    mkdir_p(abs_pixmaps);
    write_desktop_full(rel_apps, "rel_only.desktop", "ZqRelOnlyApp", NULL);
    write_desktop_full(apps_a, "rel_icon_app.desktop", "ZqRelIconApp", "Icon=zqrelonlyicon\n");
    char p1[600], p2[600];
    snprintf(p1, sizeof(p1), "%s/zqrelonlyicon.png", rel_pixmaps);
    write_bytes_file(p1, 64);

    char xdg_rel[1100];
    snprintf(xdg_rel, sizeof(xdg_rel), "relshare:%s", abs_a);
    if (setenv("XDG_DATA_DIRS", xdg_rel, 1) != 0) return 2;
    if (chdir(root) != 0) return 2;
    rc = artery_sys_scan_desktop_apps("ZqRelOnlyApp", buf, 131072);
    check(rc > 0 && strstr((char *)buf, "ZqRelOnlyApp") == NULL,
          "relative XDG_DATA_DIRS entry ignored for app discovery");
    rc = artery_sys_scan_desktop_apps("ZqRelIconApp", buf, 131072);
    check(rc > 0 && strstr((char *)buf, "ZqRelIconApp") != NULL && strstr((char *)buf, "\"icon\":") == NULL,
          "relative XDG_DATA_DIRS entry ignored for icon lookup");

    /* Copy icon into absolute XDG pixmaps -> now resolved as base64 PNG data URL. */
    snprintf(p2, sizeof(p2), "%s/zqrelonlyicon.png", abs_pixmaps);
    write_bytes_file(p2, 64);
    char xdg_abs_only[520];
    snprintf(xdg_abs_only, sizeof(xdg_abs_only), "%s", abs_a);
    if (setenv("XDG_DATA_DIRS", xdg_abs_only, 1) != 0) return 2;
    rc = artery_sys_scan_desktop_apps("ZqRelIconApp", buf, 131072);
    check(rc > 0 && strstr((char *)buf, "\"icon\":\"data:image/png;base64,") != NULL && json_valid((char *)buf),
          "absolute XDG pixmaps icon encoded as data:image/png;base64");

    /* 8) Malformed / oversized icons rejected cleanly. */
    char icpath[600];
    snprintf(icpath, sizeof(icpath), "%s/zq_zero.png", abs_pixmaps);
    write_bytes_file(icpath, 0);
    snprintf(icpath, sizeof(icpath), "%s/zq_over.png", abs_pixmaps);
    write_bytes_file(icpath, 16385);
    snprintf(icpath, sizeof(icpath), "%s/zq_maxok.png", abs_pixmaps);
    write_bytes_file(icpath, 16384);
    snprintf(icpath, sizeof(icpath), "%s/zq_badext.txt", abs_pixmaps);
    write_bytes_file(icpath, 64);
    snprintf(icpath, sizeof(icpath), "%s/zq_dir.png", abs_pixmaps);
    mkdir_p(icpath);

    write_desktop_full(apps_a, "zq_ic_zero2.desktop", "ZqIcZero2", "Icon=zq_zero\n");
    write_desktop_full(apps_a, "zq_ic_over.desktop", "ZqIcOver", "Icon=zq_over\n");
    write_desktop_full(apps_a, "zq_ic_maxok.desktop", "ZqIcMaxOk", "Icon=zq_maxok\n");
    write_desktop_full(apps_a, "zq_ic_ext.desktop", "ZqIcExt", "Icon=zq_badext\n");
    write_desktop_full(apps_a, "zq_ic_dir.desktop", "ZqIcDir", "Icon=zq_dir\n");
    write_desktop_full(apps_a, "zq_ic_missing.desktop", "ZqIcMissing", "Icon=/nonexistent/path/icon.png\n");
    write_desktop_full(apps_a, "zq_ic_longname.desktop", "ZqIcLongName", "Icon=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n");

    rc = artery_sys_scan_desktop_apps("ZqIc", buf, 131072);
    check(rc > 0 && json_valid((char *)buf), "mixed malformed/oversized icons scan valid JSON");
    check(strstr((char *)buf, "ZqIcZero2") != NULL, "zero-size icon app still listed");
    check(strstr((char *)buf, "ZqIcOver") != NULL && strstr((char *)buf, "ZqIcMaxOk") != NULL, "oversize + max icon apps listed");

    struct { const char *filter; int want_icon; } icon_cases[] = {
        { "ZqIcZero2", 0 }, { "ZqIcOver", 0 }, { "ZqIcMaxOk", 1 }, { "ZqIcExt", 0 },
        { "ZqIcDir", 0 }, { "ZqIcMissing", 0 }, { "ZqIcLongName", 0 },
    };
    for (size_t i = 0; i < sizeof(icon_cases) / sizeof(icon_cases[0]); i++) {
        memset(buf, 0, 131072);
        rc = artery_sys_scan_desktop_apps(icon_cases[i].filter, buf, 131072);
        check(rc > 0 && strstr((char *)buf, icon_cases[i].filter) != NULL &&
              json_valid((char *)buf) &&
              ((strstr((char *)buf, "\"icon\":") != NULL) == icon_cases[i].want_icon),
              icon_cases[i].want_icon ? "icon within limit accepted" : "malformed/oversized/wrong-type icon rejected");
    }

    /* 9) launch_desktop_app: arg checks, field-code stripping, spawn execution, hidden refusal. */
    check(artery_sys_launch_desktop_app(NULL) == -EINVAL, "launch(NULL) -> -EINVAL");
    check(artery_sys_launch_desktop_app("") == -EINVAL, "launch(\"\") -> -EINVAL");
    check(artery_sys_launch_desktop_app("zq_no_such_app_987654.desktop") == -ENOENT, "launch(missing) -> -ENOENT");

    char helper[512], marker[512], launch_body[1024];
    snprintf(helper, sizeof(helper), "%s/launch_helper.sh", root);
    snprintf(marker, sizeof(marker), "%s/launch_marker.txt", root);
    snprintf(launch_body, sizeof(launch_body), "#!/bin/sh\nprintf 'ARGS:%%s' \"$@\" > '%s'\n", marker);
    write_text_file(helper, launch_body);
    if (chmod(helper, 0755) != 0) return 2;

    char exec_line[1200];
    snprintf(exec_line, sizeof(exec_line), "Exec=%s %%f %%u %%%% %%i\n", helper);
    write_desktop_full(apps_a, "zqlaunch_ok.desktop", "ZqLaunchOk", exec_line);
    write_desktop_full(apps_a, "zqlaunch_hid.desktop", "ZqLaunchHid", "Hidden=true\nExec=/bin/false\n");

    check(artery_sys_launch_desktop_app("zqlaunch_hid.desktop") == -ENOENT,
          "launch(Hidden=true app) refused with -ENOENT");

    int lrc = artery_sys_launch_desktop_app("zqlaunch_ok.desktop");
    check(lrc == 0, "launch(valid app) returns 0");
    int marker_ok = 0;
    for (int iter = 0; iter < 100; iter++) {
        FILE *mf = fopen(marker, "rb");
        if (mf) {
            char mbuf[256] = { 0 };
            size_t mr = fread(mbuf, 1, sizeof(mbuf) - 1, mf);
            fclose(mf);
            if (mr > 0 && strcmp(mbuf, "ARGS:%") == 0) {
                marker_ok = 1;
                break;
            }
        }
        usleep(20 * 1000);
    }
    check(marker_ok, "launch spawned Exec command with %f/%u stripped and %% unescaped");
    for (int i = 0; i < 200; i++) {
        int wst = 0;
        pid_t wp = waitpid(-1, &wst, WNOHANG);
        if (wp != 0) break;
        usleep(10 * 1000);
    }

    /* 10) Symlinked .desktop entries and icons (NixOS/Flatpak layout) work while
           symlinks escaping trusted XDG/store roots are rejected, and PNG beats SVG. */
    char store_dir[512], store_desktop[600], sym_desktop[600], sym_marker[512], sym_helper[512];
    snprintf(store_dir, sizeof(store_dir), "%s/mock_store", root);
    mkdir_p(store_dir);
    snprintf(sym_helper, sizeof(sym_helper), "%s/sym_launch_helper.sh", root);
    snprintf(sym_marker, sizeof(sym_marker), "%s/sym_launch_marker.txt", root);
    char sym_helper_body[1024];
    snprintf(sym_helper_body, sizeof(sym_helper_body), "#!/bin/sh\necho SYM_OK > '%s'\n", sym_marker);
    write_text_file(sym_helper, sym_helper_body);
    if (chmod(sym_helper, 0755) != 0) return 2;

    char sym_exec[1024];
    snprintf(sym_exec, sizeof(sym_exec), "Exec=%s\nIcon=zqsymicon\n", sym_helper);
    write_desktop_full(store_dir, "zq_symlinked.desktop", "ZqSymlinkedApp", sym_exec);
    snprintf(store_desktop, sizeof(store_desktop), "%s/zq_symlinked.desktop", store_dir);
    snprintf(sym_desktop, sizeof(sym_desktop), "%s/zq_symlinked.desktop", apps_a);
    if (symlink(store_desktop, sym_desktop) != 0) return 2;

    /* Allowed symlinked icon (target inside abs_a/icons/hicolor/48x48/apps). */
    char ic_dir_48[600], ic_dir_svg[600], real_ic[700], link_ic[700];
    snprintf(ic_dir_48, sizeof(ic_dir_48), "%s/icons/hicolor/48x48/apps", abs_a);
    snprintf(ic_dir_svg, sizeof(ic_dir_svg), "%s/icons/hicolor/scalable/apps", abs_a);
    mkdir_p(ic_dir_48);
    mkdir_p(ic_dir_svg);
    snprintf(real_ic, sizeof(real_ic), "%s/zqsymicon_real.png", abs_pixmaps);
    write_bytes_file(real_ic, 64);
    snprintf(link_ic, sizeof(link_ic), "%s/zqsymicon.png", ic_dir_48);
    if (symlink(real_ic, link_ic) != 0) return 2;

    /* SVG in scalable/apps vs PNG in pixmaps: raster PNG must win over SVG. */
    char svg_ic[700], png_pix[700];
    snprintf(svg_ic, sizeof(svg_ic), "%s/zqrasterwins.svg", ic_dir_svg);
    write_text_file(svg_ic, "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\"/>");
    snprintf(png_pix, sizeof(png_pix), "%s/zqrasterwins.png", abs_pixmaps);
    write_bytes_file(png_pix, 64);
    write_desktop_full(apps_a, "zq_raster_wins.desktop", "ZqRasterWinsApp", "Icon=zqrasterwins\n");

    /* Malicious symlinked icon pointing outside XDG/store roots must be rejected. */
    char outside_secret[600], evil_link[700];
    snprintf(outside_secret, sizeof(outside_secret), "%s/outside_secret.png", root);
    write_bytes_file(outside_secret, 64);
    snprintf(evil_link, sizeof(evil_link), "%s/zqevilicon.png", abs_pixmaps);
    if (symlink(outside_secret, evil_link) != 0) return 2;
    write_desktop_full(apps_a, "zq_evil_sym.desktop", "ZqEvilSymApp", "Icon=zqevilicon\n");

    memset(buf, 0, 131072);
    rc = artery_sys_scan_desktop_apps("ZqSymlinkedApp", buf, 131072);
    check(rc > 0 && strstr((char *)buf, "zq_symlinked.desktop") != NULL &&
          strstr((char *)buf, "\"icon\":\"data:image/png;base64,") != NULL && json_valid((char *)buf),
          "symlinked desktop app and symlinked XDG icon resolved as PNG data URL");

    memset(buf, 0, 131072);
    rc = artery_sys_scan_desktop_apps("ZqRasterWinsApp", buf, 131072);
    check(rc > 0 && strstr((char *)buf, "\"icon\":\"data:image/png;base64,") != NULL &&
          strstr((char *)buf, "image/svg+xml") == NULL && json_valid((char *)buf),
          "raster PNG icon preferred over SVG");

    memset(buf, 0, 131072);
    rc = artery_sys_scan_desktop_apps("ZqEvilSymApp", buf, 131072);
    check(rc > 0 && strstr((char *)buf, "ZqEvilSymApp") != NULL &&
          strstr((char *)buf, "\"icon\":") == NULL && json_valid((char *)buf),
          "symlinked icon escaping trusted XDG/store roots rejected");

    int sym_lrc = artery_sys_launch_desktop_app("zq_symlinked.desktop");
    check(sym_lrc == 0, "launch(symlinked .desktop) returns 0");
    int sym_marker_ok = 0;
    for (int iter = 0; iter < 100; iter++) {
        FILE *mf = fopen(sym_marker, "rb");
        if (mf) {
            char mbuf[64] = { 0 };
            size_t mr = fread(mbuf, 1, sizeof(mbuf) - 1, mf);
            fclose(mf);
            if (mr > 0 && strstr(mbuf, "SYM_OK") != NULL) {
                sym_marker_ok = 1;
                break;
            }
        }
        usleep(20 * 1000);
    }
    check(sym_marker_ok, "launch(symlinked .desktop) spawned target Exec");
    for (int i = 0; i < 200; i++) {
        int wst = 0;
        pid_t wp = waitpid(-1, &wst, WNOHANG);
        if (wp != 0) break;
        usleep(10 * 1000);
    }

    free(buf);
    if (chdir("/") != 0) return 2;
    remove_tree(root);

    if (g_failures != 0) {
        fprintf(stderr, "DESKTOP_ASAN FAILED: %d failures\n", g_failures);
        return 1;
    }
    printf("DESKTOP_ASAN OK: all desktop scan/launch checks passed\n");
    return 0;
}
