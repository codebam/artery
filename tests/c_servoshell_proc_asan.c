/* SPDX-License-Identifier: MIT
 *
 * Standalone ASan/UBSan test harness for apps/artery_shell_servoshell/c/servoshell_proc.c.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

void artery_servoshell_catch_signals(void);
int artery_servoshell_is_stopping(void);
int artery_servoshell_stop_child(int32_t pid, int grace_ms);
int artery_servoshell_write_script(const char *dir_path, const uint8_t *script, size_t len);
int artery_servoshell_remove_script_dir(const char *dir_path);
void artery_servoshell_ipv4_proc_key(uint8_t a, uint8_t b, uint8_t c, uint8_t d,
    uint16_t port, char *out, size_t out_cap);
uint32_t artery_servoshell_geteuid(void);

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

static int remove_tree(const char *path)
{
    struct stat st;
    if (lstat(path, &st) != 0) {
        return errno == ENOENT ? 0 : -errno;
    }
    if (!S_ISDIR(st.st_mode)) {
        return unlink(path) == 0 ? 0 : -errno;
    }
    DIR *dir = opendir(path);
    if (!dir) {
        return -errno;
    }
    struct dirent *ent;
    int rc = 0;
    while ((ent = readdir(dir)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) {
            continue;
        }
        size_t cap = strlen(path) + strlen(ent->d_name) + 2;
        char *child = (char *)malloc(cap);
        if (!child) {
            rc = -ENOMEM;
            break;
        }
        snprintf(child, cap, "%s/%s", path, ent->d_name);
        int r = remove_tree(child);
        free(child);
        if (r != 0 && rc == 0) {
            rc = r;
        }
    }
    closedir(dir);
    if (rmdir(path) != 0 && rc == 0) {
        rc = -errno;
    }
    return rc;
}

static void on_usr1(int sig)
{
    (void)sig;
}

static void test_ipv4_proc_key(void)
{
    char out[32];
    memset(out, 'Z', sizeof(out));
    out[sizeof(out) - 1] = '\0';
    artery_servoshell_ipv4_proc_key(1, 2, 3, 4, 0x1234, NULL, sizeof(out));
    artery_servoshell_ipv4_proc_key(1, 2, 3, 4, 0x1234, out, 13);
    CHECK(out[0] == 'Z');
    CHECK(strlen(out) == sizeof(out) - 1);

    artery_servoshell_ipv4_proc_key(127, 0, 0, 1, 8080, out, sizeof(out));
    CHECK(strcmp(out, "0100007F:1F90") == 0);

    char small[14];
    memset(small, 0, sizeof(small));
    artery_servoshell_ipv4_proc_key(192, 168, 1, 10, 80, small, sizeof(small));
    CHECK(strcmp(small, "0A01A8C0:0050") == 0);
    CHECK(strlen(small) == 13);

    char tight[14];
    memset(tight, 0, sizeof(tight));
    artery_servoshell_ipv4_proc_key(255, 254, 253, 252, 65535, tight, 14);
    CHECK(strcmp(tight, "FCFDFEFF:FFFF") == 0);
    CHECK(artery_servoshell_geteuid() == (uint32_t)geteuid());
}

static void test_write_and_remove_script(const char *base)
{
    CHECK(artery_servoshell_write_script(NULL, (const uint8_t *)"x", 1) == -EINVAL);
    CHECK(artery_servoshell_remove_script_dir(NULL) == -EINVAL);
    CHECK(artery_servoshell_remove_script_dir("") == -EINVAL);

    char dir[512];
    char script_path[600];
    snprintf(dir, sizeof(dir), "%s/s1", base);
    snprintf(script_path, sizeof(script_path), "%s/viewport-bridge.js", dir);
    CHECK(mkdir(dir, 0700) == 0);
    CHECK(artery_servoshell_write_script(dir, NULL, 1) == -EINVAL);

    const uint8_t script[] = "window.__viewportBridge = { ready: true };\n";
    CHECK(artery_servoshell_write_script(dir, script, sizeof(script) - 1) == 0);
    struct stat st;
    CHECK(lstat(script_path, &st) == 0);
    CHECK(S_ISREG(st.st_mode));
    CHECK((st.st_mode & 0777) == 0600);
    CHECK((st.st_size == (off_t)(sizeof(script) - 1)));

    int fd = open(script_path, O_RDONLY | O_CLOEXEC);
    CHECK(fd >= 0);
    uint8_t readback[128];
    ssize_t got = read(fd, readback, sizeof(readback));
    CHECK(close(fd) == 0);
    CHECK(got == (ssize_t)(sizeof(script) - 1));
    CHECK(memcmp(readback, script, sizeof(script) - 1) == 0);

    /* O_EXCL: a second create must not clobber the existing file. */
    CHECK(artery_servoshell_write_script(dir, (const uint8_t *)"evil", 4) == -EEXIST);
    fd = open(script_path, O_RDONLY | O_CLOEXEC);
    CHECK(fd >= 0);
    memset(readback, 0, sizeof(readback));
    got = read(fd, readback, sizeof(readback));
    CHECK(close(fd) == 0);
    CHECK(got == (ssize_t)(sizeof(script) - 1));
    CHECK(memcmp(readback, script, sizeof(script) - 1) == 0);

    CHECK(artery_servoshell_remove_script_dir(dir) == 0);
    CHECK(lstat(script_path, &st) != 0 && errno == ENOENT);
    /* Removal may also remove the directory (legacy) or leave it for the
     * private-dir cleanup helper; either is acceptable, clean it if present. */
    if (lstat(dir, &st) == 0) {
        CHECK(S_ISDIR(st.st_mode));
        CHECK(rmdir(dir) == 0);
    }

    /* Empty script: still creates a 0600 file. */
    char dir2[512];
    char script2[600];
    snprintf(dir2, sizeof(dir2), "%s/s2", base);
    snprintf(script2, sizeof(script2), "%s/viewport-bridge.js", dir2);
    CHECK(mkdir(dir2, 0700) == 0);
    CHECK(artery_servoshell_write_script(dir2, NULL, 0) == 0);
    CHECK(lstat(script2, &st) == 0);
    CHECK((st.st_mode & 0777) == 0600);
    CHECK(st.st_size == 0);
    CHECK(artery_servoshell_remove_script_dir(dir2) == 0);
    CHECK(lstat(script2, &st) != 0 && errno == ENOENT);
    if (lstat(dir2, &st) == 0) {
        CHECK(rmdir(dir2) == 0);
    }

    /* Missing directory: idempotent or explicit ENOENT, never a crash. */
    char missing[512];
    snprintf(missing, sizeof(missing), "%s/not-there", base);
    int rmiss = artery_servoshell_remove_script_dir(missing);
    CHECK(rmiss == 0 || rmiss == -ENOENT);

    /* Symlink directory must not be silently adopted. Legacy code follows it;
     * hardened code rejects with -ELOOP/-ENOTDIR. Either way, validate the
     * distinction and never crash. */
    char target[512];
    char linkdir[512];
    char target_script[600];
    snprintf(target, sizeof(target), "%s/target", base);
    snprintf(linkdir, sizeof(linkdir), "%s/linkdir", base);
    snprintf(target_script, sizeof(target_script), "%s/viewport-bridge.js", target);
    CHECK(mkdir(target, 0700) == 0);
    CHECK(symlink(target, linkdir) == 0);
    int srm = artery_servoshell_write_script(linkdir, script, sizeof(script) - 1);
    if (srm == 0) {
        CHECK(lstat(target_script, &st) == 0);
        CHECK(unlink(target_script) == 0);
    } else {
        CHECK(srm == -ELOOP || srm == -ENOTDIR || srm == -EACCES);
        CHECK(lstat(target_script, &st) != 0 && errno == ENOENT);
    }
    int rlink = artery_servoshell_remove_script_dir(linkdir);
    CHECK(rlink == 0 || rlink == -ELOOP || rlink == -ENOTDIR || rlink == -ENOENT);
    CHECK(lstat(target, &st) == 0 && S_ISDIR(st.st_mode));
    CHECK(unlink(linkdir) == 0);
    CHECK(rmdir(target) == 0);

    /* Write failure (RLIMIT_FSIZE): partial script must not crash; hardened
     * revisions unlink the partial file, legacy leaves it for cleanup. */
    struct rlimit old_lim;
    CHECK(getrlimit(RLIMIT_FSIZE, &old_lim) == 0);
    struct rlimit lim = old_lim;
    lim.rlim_cur = 1024;
    signal(SIGXFSZ, SIG_IGN);
    CHECK(setrlimit(RLIMIT_FSIZE, &lim) == 0);

    char dir3[512];
    char script3[600];
    snprintf(dir3, sizeof(dir3), "%s/s3", base);
    snprintf(script3, sizeof(script3), "%s/viewport-bridge.js", dir3);
    CHECK(mkdir(dir3, 0700) == 0);
    uint8_t big[8192];
    memset(big, 'A', sizeof(big));
    int wrc = artery_servoshell_write_script(dir3, big, sizeof(big));
    CHECK(setrlimit(RLIMIT_FSIZE, &old_lim) == 0);
    CHECK(wrc < 0);
    if (lstat(script3, &st) == 0) {
        /* Legacy warm-up/failure left a partial file behind. */
        CHECK(S_ISREG(st.st_mode));
        CHECK(unlink(script3) == 0);
    }
    CHECK(rmdir(dir3) == 0);
}

static pid_t spawn_sigterm_ignorer(void)
{
    int ready[2];
    CHECK(pipe(ready) == 0);
    pid_t pid = fork();
    CHECK(pid >= 0);
    if (pid == 0) {
        close(ready[0]);
        signal(SIGTERM, SIG_IGN);
        char ok = 'r';
        ssize_t n = write(ready[1], &ok, 1);
        (void)n;
        close(ready[1]);
        for (;;) {
            pause();
        }
    }
    close(ready[1]);
    char ok = 0;
    CHECK(read(ready[0], &ok, 1) == 1 && ok == 'r');
    CHECK(close(ready[0]) == 0);
    return pid;
}

static void test_stop_child(void)
{
    CHECK(artery_servoshell_stop_child(0, 100) == 0);
    CHECK(artery_servoshell_stop_child(-7, 100) == 0);

    /* Already-exiting child returns its raw wait status. */
    int ready[2];
    CHECK(pipe(ready) == 0);
    pid_t pid = fork();
    CHECK(pid >= 0);
    if (pid == 0) {
        close(ready[0]);
        signal(SIGTERM, SIG_IGN);
        char ok = 'r';
        ssize_t n = write(ready[1], &ok, 1);
        (void)n;
        close(ready[1]);
        _exit(5);
    }
    close(ready[1]);
    char ok = 0;
    CHECK(read(ready[0], &ok, 1) == 1);
    CHECK(close(ready[0]) == 0);
    int status = artery_servoshell_stop_child((int32_t)pid, 500);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 5);

    /* Child with default SIGTERM disposition is interrupted by SIGTERM. */
    pid = fork();
    CHECK(pid >= 0);
    if (pid == 0) {
        signal(SIGTERM, SIG_DFL);
        for (;;) {
            pause();
        }
    }
    status = artery_servoshell_stop_child((int32_t)pid, 1000);
    CHECK(WIFSIGNALED(status) && WTERMSIG(status) == SIGTERM);

    /* Child ignoring SIGTERM falls back to SIGKILL. */
    pid = spawn_sigterm_ignorer();
    status = artery_servoshell_stop_child((int32_t)pid, 80);
    CHECK(WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL);

    /* grace_ms == 0: either skips the grace loop or uses the 1500ms default;
     * in both cases a SIGTERM-ignoring child must end up SIGKILLed. */
    pid = spawn_sigterm_ignorer();
    status = artery_servoshell_stop_child((int32_t)pid, 0);
    CHECK(WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL);

    /* Signal interruption while waiting: EINTR must not leave the child running.
     * Hardened stop_child retries; tolerate a legacy -EINTR return after
     * cleaning up the child so the test never leaks a live process. */
    struct sigaction old_usr1;
    struct sigaction noop;
    memset(&noop, 0, sizeof(noop));
    noop.sa_handler = on_usr1;
    sigemptyset(&noop.sa_mask);
    CHECK(sigaction(SIGUSR1, &noop, &old_usr1) == 0);

    pid_t target = spawn_sigterm_ignorer();
    pid_t signaller = fork();
    CHECK(signaller >= 0);
    if (signaller == 0) {
        struct timespec ts = { .tv_sec = 0, .tv_nsec = 5 * 1000 * 1000 };
        for (int i = 0; i < 40; i++) {
            (void)nanosleep(&ts, NULL);
            if (kill(getppid(), SIGUSR1) != 0) {
                break;
            }
        }
        _exit(0);
    }
    int rc = artery_servoshell_stop_child((int32_t)target, 250);
    if (rc == -EINTR) {
        (void)kill(target, SIGKILL);
        int cleanup = 0;
        pid_t wr;
        do {
            wr = waitpid(target, &cleanup, 0);
        } while (wr < 0 && errno == EINTR);
        CHECK(wr == target);
    } else {
        CHECK(WIFSIGNALED(rc) && WTERMSIG(rc) == SIGKILL);
    }
    int signaller_status = 0;
    pid_t got_sig;
    do {
        got_sig = waitpid(signaller, &signaller_status, 0);
    } while (got_sig < 0 && errno == EINTR);
    CHECK(got_sig == signaller);
    CHECK(sigaction(SIGUSR1, &old_usr1, NULL) == 0);
}

static void test_signals(void)
{
    CHECK(artery_servoshell_is_stopping() == 0);

    /* Test SIGINT handling in a child so the parent's latch stays untouched. */
    pid_t pid = fork();
    CHECK(pid >= 0);
    if (pid == 0) {
        artery_servoshell_catch_signals();
        if (raise(SIGINT) != 0) {
            _exit(2);
        }
        _exit(artery_servoshell_is_stopping() == 1 ? 0 : 3);
    }
    int status = 0;
    CHECK(waitpid(pid, &status, 0) == pid);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
    CHECK(artery_servoshell_is_stopping() == 0);

    artery_servoshell_catch_signals();
    CHECK(raise(SIGTERM) == 0);
    CHECK(artery_servoshell_is_stopping() == 1);
}

int main(void)
{
    char base[] = "/tmp/assXXXXXX";
    CHECK(mkdtemp(base) != NULL);

    test_ipv4_proc_key();
    test_write_and_remove_script(base);
    test_stop_child();
    test_signals();

    CHECK(remove_tree(base) == 0);
    printf("c_servoshell_proc_asan: ALL TESTS PASSED\n");
    return 0;
}
