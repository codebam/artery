/* SPDX-License-Identifier: MIT
 *
 * DevTools pipe setup (pipe2(O_CLOEXEC)), WAYLAND_SOCKET relocation off fds 3/4,
 * async-signal-safe fd setup between fork and execvpe, and NUL-delimited CDP I/O
 * for artery_shell_chromium.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define ARTERY_CDP_READ_FD 3
#define ARTERY_CDP_WRITE_FD 4
#define ARTERY_CDP_MAX_MESSAGE (64u * 1024u * 1024u)

static volatile sig_atomic_t g_chromium_stopping = 0;

static void chromium_on_stop_signal(int sig)
{
    (void)sig;
    g_chromium_stopping = 1;
}

/* Install SIGTERM/SIGINT handlers that latch a stop flag for the Blood event loop. */
void artery_chromium_catch_signals(void)
{
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = chromium_on_stop_signal;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    (void)sigaction(SIGTERM, &sa, NULL);
    (void)sigaction(SIGINT, &sa, NULL);
    /* A dead browser closes the fd 3 pipe; surface EPIPE to write_cdp instead of
     * terminating the shell before it can stop the child and clean up its profile. */
    struct sigaction pipe_sa;
    memset(&pipe_sa, 0, sizeof(pipe_sa));
    pipe_sa.sa_handler = SIG_IGN;
    sigemptyset(&pipe_sa.sa_mask);
    pipe_sa.sa_flags = 0;
    (void)sigaction(SIGPIPE, &pipe_sa, NULL);
}

int artery_chromium_is_stopping(void)
{
    return g_chromium_stopping ? 1 : 0;
}

/* Create a pipe with O_CLOEXEC on both ends (uses pipe2 on Linux). */
int artery_chromium_pipe_cloexec(int *out_read, int *out_write)
{
    if (out_read == NULL || out_write == NULL) {
        return -EINVAL;
    }
    int fds[2] = {-1, -1};
#ifdef __linux__
    if (pipe2(fds, O_CLOEXEC) != 0) {
        return -errno;
    }
#else
    if (pipe(fds) != 0) {
        return -errno;
    }
    if (fcntl(fds[0], F_SETFD, FD_CLOEXEC) != 0 ||
        fcntl(fds[1], F_SETFD, FD_CLOEXEC) != 0) {
        int saved = errno;
        close(fds[0]);
        close(fds[1]);
        return -saved;
    }
#endif
    *out_read = fds[0];
    *out_write = fds[1];
    return 0;
}

/* Return 1 if fd collides with Chromium's fixed --remote-debugging-pipe fds (3 or 4). */
int artery_chromium_is_devtools_fd(int fd)
{
    return (fd == ARTERY_CDP_READ_FD || fd == ARTERY_CDP_WRITE_FD) ? 1 : 0;
}

/* Move a pipe descriptor off inherited stdio slots 0/1/2. */
static int relocate_off_stdio(int *fd)
{
    if (*fd < 0 || *fd > 2) {
        return 0;
    }
    int moved = fcntl(*fd, F_DUPFD_CLOEXEC, ARTERY_CDP_READ_FD);
    if (moved < 0) {
        return -errno;
    }
    close(*fd);
    *fd = moved;
    return 0;
}

/* Relocate a WAYLAND_SOCKET descriptor sitting on fd 3 or 4 to >= 5, clear
 * FD_CLOEXEC on the duplicate so libwayland inherits it, and mark the original
 * close-on-exec so Chromium does not inherit a duplicate socket.
 * Returns the new descriptor (>= 5), or -errno on failure. */
int artery_chromium_move_wayland_socket(int orig_fd)
{
    if (orig_fd < 0) {
        return -EINVAL;
    }
    int moved = fcntl(orig_fd, F_DUPFD_CLOEXEC, ARTERY_CDP_WRITE_FD + 1);
    if (moved < 0) {
        return -errno;
    }
    /* Make moved copy inheritable across exec. */
    if (fcntl(moved, F_SETFD, 0) != 0) {
        int saved = errno;
        close(moved);
        return -saved;
    }
    return moved;
}

/* Async-signal-safe setup of fds 3 (read) and 4 (write) in the child between
 * fork() and execvp(). Uses only fcntl() and dup2(): no malloc, no locks.
 * Both source fds are first duplicated to >= 5 so neither dup2 can clobber
 * the other even in the worst case (write on 3, read on 4), and dup2 clears
 * FD_CLOEXEC on destinations 3 and 4. */
int artery_chromium_enter_devtools_fds(int child_read, int child_write)
{
    int r_hi = fcntl(child_read, F_DUPFD_CLOEXEC, ARTERY_CDP_WRITE_FD + 1);
    if (r_hi < 0) {
        return -errno;
    }
    int w_hi = fcntl(child_write, F_DUPFD_CLOEXEC, ARTERY_CDP_WRITE_FD + 1);
    if (w_hi < 0) {
        int saved = errno;
        close(r_hi);
        return -saved;
    }
    if (dup2(r_hi, ARTERY_CDP_READ_FD) < 0) {
        int saved = errno;
        close(r_hi);
        close(w_hi);
        return -saved;
    }
    if (dup2(w_hi, ARTERY_CDP_WRITE_FD) < 0) {
        int saved = errno;
        close(r_hi);
        close(w_hi);
        return -saved;
    }
    close(r_hi);
    close(w_hi);
    return 0;
}

/* Spawn Chromium (or any test helper like /bin/sh) with:
 * - --remote-debugging-pipe wired to child fds 3 (read) and 4 (write)
 * - WAYLAND_SOCKET relocated to >= 5 and env rewritten if it sat on 3 or 4
 * Returns 0 on success, filling *out_pid, *out_write_fd, *out_read_fd. */
int artery_chromium_spawn(
    const char *binary,
    char *const argv[],
    int orig_wayland_fd,
    int32_t *out_pid,
    int *out_write_fd,
    int *out_read_fd)
{
    extern char **environ;

    if (binary == NULL || argv == NULL || out_pid == NULL ||
        out_write_fd == NULL || out_read_fd == NULL) {
        return -EINVAL;
    }

    int to_read = -1, to_write = -1;
    int from_read = -1, from_write = -1;
    int rc = artery_chromium_pipe_cloexec(&to_read, &to_write);
    if (rc != 0) {
        return rc;
    }
    rc = artery_chromium_pipe_cloexec(&from_read, &from_write);
    if (rc != 0) {
        close(to_read);
        close(to_write);
        return rc;
    }

    /* If inherited stdio was closed, pipe()/pipe2() may have reused fds 0/1/2.
     * Relocate those descriptors so they cannot masquerade as the child's stdio. */
    rc = relocate_off_stdio(&to_read);
    if (rc == 0) rc = relocate_off_stdio(&to_write);
    if (rc == 0) rc = relocate_off_stdio(&from_read);
    if (rc == 0) rc = relocate_off_stdio(&from_write);
    if (rc != 0) {
        close(to_read);
        close(to_write);
        close(from_read);
        close(from_write);
        return rc;
    }

    int moved_wayland = -1;
    char *wayland_entry = NULL;
    char **child_envp = NULL;
    int orig_wayland_fd_flags = -1;
    if (artery_chromium_is_devtools_fd(orig_wayland_fd)) {
        moved_wayland = artery_chromium_move_wayland_socket(orig_wayland_fd);
        if (moved_wayland < 0) {
            int saved = -moved_wayland;
            close(to_read);
            close(to_write);
            close(from_read);
            close(from_write);
            return -saved;
        }

        /* Build the child environment before fork() so the child never calls
         * setenv() (which takes malloc/environ locks) after fork(). */
        size_t env_count = 0;
        size_t wl_count = 0;
        for (char **e = environ; *e != NULL; e++) {
            env_count++;
            if (strncmp(*e, "WAYLAND_SOCKET=", 15) == 0) {
                wl_count++;
            }
        }

        size_t entry_len = (size_t)snprintf(NULL, 0, "WAYLAND_SOCKET=%d", moved_wayland) + 1;
        wayland_entry = (char *)malloc(entry_len);
        child_envp = (char **)malloc((env_count - wl_count + 2) * sizeof(char *));
        if (wayland_entry == NULL || child_envp == NULL) {
            free(wayland_entry);
            free(child_envp);
            close(moved_wayland);
            close(to_read);
            close(to_write);
            close(from_read);
            close(from_write);
            return -ENOMEM;
        }
        (void)snprintf(wayland_entry, entry_len, "WAYLAND_SOCKET=%d", moved_wayland);

        size_t out_idx = 0;
        bool added = false;
        for (char **e = environ; *e != NULL; e++) {
            if (strncmp(*e, "WAYLAND_SOCKET=", 15) == 0) {
                if (!added) {
                    child_envp[out_idx++] = wayland_entry;
                    added = true;
                }
            } else {
                child_envp[out_idx++] = *e;
            }
        }
        if (!added) {
            child_envp[out_idx++] = wayland_entry;
        }
        child_envp[out_idx] = NULL;

        /* Prevent child from inheriting the original fd 3/4 socket too. */
        orig_wayland_fd_flags = fcntl(orig_wayland_fd, F_GETFD);
        if (orig_wayland_fd_flags < 0 ||
            ((orig_wayland_fd_flags & FD_CLOEXEC) == 0 &&
             fcntl(orig_wayland_fd, F_SETFD, orig_wayland_fd_flags | FD_CLOEXEC) != 0)) {
            int saved = errno;
            free(wayland_entry);
            free(child_envp);
            close(moved_wayland);
            close(to_read);
            close(to_write);
            close(from_read);
            close(from_write);
            return -saved;
        }
    }

    pid_t pid = fork();
    if (pid < 0) {
        int saved = errno;
        free(wayland_entry);
        free(child_envp);
        if (moved_wayland >= 0) {
            close(moved_wayland);
            if (orig_wayland_fd_flags >= 0) {
                /* Restore the caller's descriptor flags when no child was created. */
                (void)fcntl(orig_wayland_fd, F_SETFD, orig_wayland_fd_flags);
            }
        }
        close(to_read);
        close(to_write);
        close(from_read);
        close(from_write);
        return -saved;
    }
    if (pid == 0) {
        /* Child: async-signal-safe fd setup only before execvpe(). */
        if (artery_chromium_enter_devtools_fds(to_read, from_write) != 0) {
            _exit(126);
        }
        execvpe(binary, argv, child_envp != NULL ? child_envp : environ);
        _exit(127);
    }

    /* Parent: release temporary env array and drop child ends / moved socket. */
    free(wayland_entry);
    free(child_envp);
    if (moved_wayland >= 0) {
        close(moved_wayland);
    }
    close(to_read);
    close(from_write);

    *out_pid = (int32_t)pid;
    *out_write_fd = to_write;
    *out_read_fd = from_read;
    return 0;
}

/* Write up to `len` NUL-framed CDP bytes to Chromium's fd 3 pipe without blocking.
 * The caller is responsible for including the trailing NUL terminator in `buf`;
 * an unterminated buffer is rejected so malformed framing never reaches Chromium.
 * Returns the number of bytes accepted (>= 0, 0 on EAGAIN/EWOULDBLOCK), or -errno. */
int artery_chromium_write_cdp(int write_fd, const uint8_t *buf, size_t len)
{
    if (write_fd < 0 || (buf == NULL && len > 0)) {
        return -EINVAL;
    }
    if (len == 0) {
        return 0;
    }
    if (buf[len - 1] != 0) {
        return -EINVAL;
    }
    size_t chunk = len > (size_t)INT_MAX ? (size_t)INT_MAX : len;
    for (;;) {
        ssize_t n = write(write_fd, buf, chunk);
        if (n >= 0) {
            return (int)n;
        }
        if (errno == EINTR) {
            continue;
        }
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            return 0;
        }
        return -errno;
    }
}

/* Read bytes from Chromium's fd 4 event pipe.
 * Returns >0 bytes read, 0 on EOF, -errno on error. */
int64_t artery_chromium_read_cdp(int read_fd, uint8_t *buf, size_t cap)
{
    if (read_fd < 0 || buf == NULL || cap == 0) {
        return -EINVAL;
    }
    for (;;) {
        ssize_t n = read(read_fd, buf, cap);
        if (n >= 0) {
            return (int64_t)n;
        }
        if (errno == EINTR) {
            continue;
        }
        return -errno;
    }
}

/* Stop Chromium gracefully by closing write_fd (EOF on fd 3), polling up to
 * grace_ms (default 3000ms) in 100ms steps, then SIGKILL + waitpid. */
int artery_chromium_stop(int32_t pid, int write_fd, int read_fd, int grace_ms)
{
    if (write_fd >= 0) {
        close(write_fd);
    }
    if (read_fd >= 0) {
        close(read_fd);
    }
    if (pid <= 0) {
        return 0;
    }
    int status = 0;
    int wait_ms = grace_ms > 0 ? grace_ms : 3000;
    int waited = 0;
    while (waited < wait_ms) {
        pid_t r;
        do {
            r = waitpid((pid_t)pid, &status, WNOHANG);
        } while (r < 0 && errno == EINTR);
        if (r == (pid_t)pid) {
            return status;
        }
        if (r < 0) {
            return -errno;
        }
        struct timespec ts = { .tv_sec = 0, .tv_nsec = 100 * 1000 * 1000 };
        struct timespec rem;
        while (nanosleep(&ts, &rem) != 0) {
            if (errno != EINTR) {
                break;
            }
            ts = rem;
        }
        waited += 100;
    }
    if (kill((pid_t)pid, SIGKILL) != 0 && errno != ESRCH) {
        return -errno;
    }
    for (;;) {
        pid_t r = waitpid((pid_t)pid, &status, 0);
        if (r == (pid_t)pid) {
            return status;
        }
        if (r < 0 && errno == EINTR) {
            continue;
        }
        if (r < 0) {
            return -errno;
        }
    }
}

/* Parse WAYLAND_SOCKET string into a non-negative fd, or -1 if unset/invalid. */
int artery_chromium_parse_wayland_fd(const char *env_val)
{
    if (env_val == NULL || env_val[0] < '0' || env_val[0] > '9') {
        return -1;
    }
    char *end = NULL;
    errno = 0;
    long v = strtol(env_val, &end, 10);
    if (errno != 0 || end == env_val || *end != '\0' || v < 0 || v > 1000000) {
        return -1;
    }
    return (int)v;
}

/* Set O_NONBLOCK on a pipe descriptor so parent-side I/O never stalls.
 * Returns 0 on success, -errno on failure. */
static int set_pipe_nonblock(int fd)
{
    if (fd < 0) {
        return 0;
    }
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0) {
        return -errno;
    }
    if (fcntl(fd, F_SETFL, fl | O_NONBLOCK) != 0) {
        return -errno;
    }
    return 0;
}

/* Spawn Chromium from a NUL-separated flat argument buffer (each arg NUL-terminated).
 * Sets O_NONBLOCK on both *out_read_fd and *out_write_fd so the Blood poll loop
 * never blocks on partial reads or a stalled fd 3 CDP write.
 * On failure after the child has been spawned (fcntl error), the child and its pipes
 * are torn down and the output parameters are reset to -1. */
int artery_chromium_spawn_flat(
    const char *binary,
    const uint8_t *args_nul,
    size_t args_len,
    int orig_wayland_fd,
    int32_t *out_pid,
    int *out_write_fd,
    int *out_read_fd)
{
    if (binary == NULL || binary[0] == '\0' || out_pid == NULL ||
        out_write_fd == NULL || out_read_fd == NULL) {
        return -EINVAL;
    }
    if (args_nul == NULL && args_len > 0) {
        return -EINVAL;
    }
    if (args_len == SIZE_MAX) {
        return -EOVERFLOW;
    }
    char *copy = NULL;
    size_t argc = 1;
    if (args_nul != NULL && args_len > 0) {
        copy = (char *)malloc(args_len + 1);
        if (!copy) return -ENOMEM;
        memcpy(copy, args_nul, args_len);
        copy[args_len] = '\0';
        size_t pos = 0;
        while (pos < args_len) {
            argc++;
            size_t slen = strlen(copy + pos);
            pos += slen + 1;
        }
    }
    char **argv = (char **)calloc(argc + 1, sizeof(char *));
    if (!argv) {
        free(copy);
        return -ENOMEM;
    }
    argv[0] = (char *)binary;
    size_t idx = 1;
    if (copy != NULL) {
        size_t pos = 0;
        while (pos < args_len && idx < argc) {
            argv[idx++] = copy + pos;
            pos += strlen(copy + pos) + 1;
        }
    }
    argv[idx] = NULL;
    int rc = artery_chromium_spawn(binary, argv, orig_wayland_fd, out_pid, out_write_fd, out_read_fd);
    free(argv);
    free(copy);
    if (rc != 0) {
        return rc;
    }
    int nb = set_pipe_nonblock(*out_read_fd);
    if (nb == 0) {
        nb = set_pipe_nonblock(*out_write_fd);
    }
    if (nb != 0) {
        int saved = -nb;
        if (*out_write_fd >= 0) {
            close(*out_write_fd);
        }
        if (*out_read_fd >= 0) {
            close(*out_read_fd);
        }
        if (*out_pid > 0) {
            kill((pid_t)*out_pid, SIGKILL);
            while (waitpid((pid_t)*out_pid, NULL, 0) < 0 && errno == EINTR) {
            }
        }
        *out_pid = -1;
        *out_write_fd = -1;
        *out_read_fd = -1;
        return -saved;
    }
    return 0;
}

/* Poll two fds simultaneously. Returns bitmask:
 *   bit 0 (1): fd_a readable, bit 1 (2): fd_b readable,
 *   bit 2 (4): fd_a hup/err,  bit 3 (8): fd_b hup/err. */
int artery_chromium_poll_two(int fd_a, int fd_b, int timeout_ms)
{
    struct pollfd pfds[2];
    pfds[0].fd = fd_a;
    pfds[0].events = POLLIN;
    pfds[0].revents = 0;
    pfds[1].fd = fd_b;
    pfds[1].events = POLLIN;
    pfds[1].revents = 0;
    int r;
    do {
        r = poll(pfds, 2, timeout_ms);
    } while (r < 0 && errno == EINTR);
    if (r < 0) return -errno;
    if (r == 0) return 0;
    int mask = 0;
    if (pfds[0].revents & POLLIN) mask |= 1;
    if (pfds[1].revents & POLLIN) mask |= 2;
    if (pfds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) mask |= 4;
    if (pfds[1].revents & (POLLHUP | POLLERR | POLLNVAL)) mask |= 8;
    return mask;
}

/* Poll three fds simultaneously: fd_a/fd_b readable, and fd_write writable when
 * want_write is nonzero (so POLLOUT is only requested while CDP bytes are queued).
 * Returns bitmask:
 *   bit 0 (1): fd_a readable, bit 1 (2): fd_b readable,
 *   bit 2 (4): fd_a hup/err,  bit 3 (8): fd_b hup/err,
 *   bit 4 (16): fd_write writable, bit 5 (32): fd_write hup/err. */
int artery_chromium_poll_three(
    int fd_a,
    int fd_b,
    int fd_write,
    int want_write,
    int timeout_ms)
{
    struct pollfd pfds[3];
    pfds[0].fd = fd_a;
    pfds[0].events = POLLIN;
    pfds[0].revents = 0;
    pfds[1].fd = fd_b;
    pfds[1].events = POLLIN;
    pfds[1].revents = 0;
    pfds[2].fd = fd_write;
    pfds[2].events = want_write ? POLLOUT : 0;
    pfds[2].revents = 0;
    int r = poll(pfds, 3, timeout_ms);
    if (r <= 0) return 0;
    int mask = 0;
    if (pfds[0].revents & POLLIN) mask |= 1;
    if (pfds[1].revents & POLLIN) mask |= 2;
    if (pfds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) mask |= 4;
    if (pfds[1].revents & (POLLHUP | POLLERR | POLLNVAL)) mask |= 8;
    if (want_write && (pfds[2].revents & POLLOUT)) mask |= 16;
    if (pfds[2].revents & (POLLHUP | POLLERR | POLLNVAL)) mask |= 32;
    return mask;
}
