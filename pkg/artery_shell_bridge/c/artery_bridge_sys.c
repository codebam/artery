/* SPDX-License-Identifier: MIT
 *
 * Non-blocking UNIX domain socket helpers, /dev/urandom hex generator,
 * and exclusive 0700 private directory creation for artery_shell_bridge.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#define ARTERY_BRIDGE_MAX_BATCH (64u * 1024u)
#define ARTERY_BRIDGE_MAX_LINE (64u * 1024u * 1024u)

/* Line reader return codes. */
#define ARTERY_LINE_EOF 0
#define ARTERY_LINE_OK 1
#define ARTERY_LINE_AGAIN 2
#define ARTERY_LINE_ERR (-1)
#define ARTERY_LINE_OVERRUN (-2)

#if !defined(SOCK_NONBLOCK) || !defined(SOCK_CLOEXEC)
static int set_nonblock_cloexec(int fd)
{
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0) {
        return -1;
    }
    if (fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) {
        return -1;
    }
    int fd_fl = fcntl(fd, F_GETFD, 0);
    if (fd_fl < 0) {
        return -1;
    }
    if (fcntl(fd, F_SETFD, fd_fl | FD_CLOEXEC) < 0) {
        return -1;
    }
    return 0;
}
#endif

/* Create a non-blocking, close-on-exec AF_UNIX SOCK_STREAM socketpair.
 * Returns 0 on success, -errno on failure. */
int artery_bridge_socketpair(int *out_a, int *out_b)
{
    if (out_a == NULL || out_b == NULL) {
        return -EINVAL;
    }
    int fds[2] = {-1, -1};
#if defined(SOCK_NONBLOCK) && defined(SOCK_CLOEXEC)
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0, fds) != 0) {
        return -errno;
    }
#else
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, fds) != 0) {
        return -errno;
    }
    if (set_nonblock_cloexec(fds[0]) != 0 || set_nonblock_cloexec(fds[1]) != 0) {
        int saved = errno;
        close(fds[0]);
        close(fds[1]);
        return -saved;
    }
#endif
    *out_a = fds[0];
    *out_b = fds[1];
    return 0;
}

/* Connect a non-blocking, close-on-exec AF_UNIX SOCK_STREAM socket to path.
 * Returns fd >= 0 on success, -errno on failure. */
int artery_bridge_connect(const char *path)
{
    if (path == NULL || path[0] == '\0') {
        return -EINVAL;
    }
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    size_t len = strlen(path);
    if (len >= sizeof(addr.sun_path)) {
        return -ENAMETOOLONG;
    }
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, path, len + 1);

#if defined(SOCK_NONBLOCK) && defined(SOCK_CLOEXEC)
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return -errno;
    }
#else
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) {
        return -errno;
    }
    if (set_nonblock_cloexec(fd) != 0) {
        int saved = errno;
        close(fd);
        return -saved;
    }
#endif
    int rc;
    do {
        rc = connect(fd, (const struct sockaddr *)&addr, sizeof(addr));
    } while (rc != 0 && errno == EINTR);
    if (rc != 0) {
        int saved = errno;
        if (saved == EINPROGRESS) {
            /* Non-blocking connect must be confirmed via SO_ERROR; AF_UNIX
             * EAGAIN (backlog full) is a hard failure, not a pending connect. */
            int so_error = 0;
            socklen_t so_len = sizeof(so_error);
            if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_error, &so_len) != 0) {
                int opt_err = errno;
                close(fd);
                return -opt_err;
            }
            if (so_error != 0) {
                close(fd);
                return -so_error;
            }
        } else {
            close(fd);
            return -saved;
        }
    }
    return fd;
}

/* Write up to ARTERY_BRIDGE_MAX_BATCH bytes without blocking.
 * Returns bytes written >= 0 (0 on EAGAIN/EWOULDBLOCK), or -errno on error. */
int64_t artery_bridge_write_batch(int fd, const uint8_t *buf, size_t len)
{
    if (fd < 0 || (buf == NULL && len > 0)) {
        return -EINVAL;
    }
    if (len == 0) {
        return 0;
    }
    size_t chunk = len > ARTERY_BRIDGE_MAX_BATCH ? ARTERY_BRIDGE_MAX_BATCH : len;
    int flags = 0;
#ifdef MSG_NOSIGNAL
    flags |= MSG_NOSIGNAL;
#endif
    ssize_t n;
    do {
        n = send(fd, buf, chunk, flags);
    } while (n < 0 && errno == EINTR);
    if (n < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            return 0;
        }
        return -errno;
    }
    return (int64_t)n;
}

/* Non-blocking bounded read into caller buffer.
 * Returns bytes read > 0, ARTERY_LINE_EOF (0) on peer close,
 * ARTERY_LINE_AGAIN (-11 encoded? wait: use explicit out_status). */
int artery_bridge_read_chunk(int fd, uint8_t *buf, size_t cap, size_t *out_n)
{
    if (fd < 0 || buf == NULL || cap == 0 || out_n == NULL) {
        return ARTERY_LINE_ERR;
    }
    *out_n = 0;
    ssize_t n = recv(fd, buf, cap, 0);
    if (n > 0) {
        *out_n = (size_t)n;
        return ARTERY_LINE_OK;
    }
    if (n == 0) {
        return ARTERY_LINE_EOF;
    }
    if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) {
        return ARTERY_LINE_AGAIN;
    }
    return ARTERY_LINE_ERR;
}

/* Poll a single fd for readability/writability.
 * events: bit 0 = POLLIN, bit 1 = POLLOUT.
 * Returns ready bitmask (>= 0) or -errno on error. */
int artery_bridge_poll_fd(int fd, int want_events, int timeout_ms)
{
    if (fd < 0) {
        return -EINVAL;
    }
    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = 0;
    pfd.revents = 0;
    if (want_events & 1) {
        pfd.events |= POLLIN;
    }
    if (want_events & 2) {
        pfd.events |= POLLOUT;
    }
    int rc = poll(&pfd, 1, timeout_ms);
    if (rc < 0) {
        return -errno;
    }
    int out = 0;
    if ((want_events & 1) && (pfd.revents & (POLLIN | POLLHUP | POLLERR))) {
        out |= 1;
    }
    if (pfd.revents & POLLOUT) {
        out |= 2;
    }
    if (pfd.revents & (POLLHUP | POLLERR | POLLNVAL)) {
        out |= 4;
    }
    return out;
}

int artery_bridge_shutdown_write(int fd)
{
    if (fd < 0) {
        return -EINVAL;
    }
    if (shutdown(fd, SHUT_WR) != 0) {
        return -errno;
    }
    return 0;
}

int artery_bridge_close(int fd)
{
    if (fd < 0) {
        return -EINVAL;
    }
    if (close(fd) != 0) {
        return -errno;
    }
    return 0;
}

/* Read n_bytes from /dev/urandom and write 2*n_bytes lowercase hex chars into out.
 * out_cap must be >= 2 * n_bytes + 1. Returns 0 on success, -errno on failure. */
int artery_bridge_random_hex(size_t n_bytes, char *out, size_t out_cap)
{
    static const char hex[] = "0123456789abcdef";
    if (out == NULL || n_bytes > (SIZE_MAX - 1) / 2 || out_cap < n_bytes * 2 + 1) {
        return -EINVAL;
    }
    if (n_bytes == 0) {
        out[0] = '\0';
        return 0;
    }
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        return -errno;
    }
    size_t done = 0;
    while (done < n_bytes) {
        uint8_t raw[64];
        size_t want = n_bytes - done;
        if (want > sizeof(raw)) {
            want = sizeof(raw);
        }
        ssize_t n = read(fd, raw, want);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) {
                continue;
            }
            int saved = (n < 0) ? errno : EIO;
            close(fd);
            return -saved;
        }
        for (ssize_t i = 0; i < n; i++) {
            uint8_t b = raw[i];
            out[(done + (size_t)i) * 2] = hex[(b >> 4) & 0x0f];
            out[(done + (size_t)i) * 2 + 1] = hex[b & 0x0f];
        }
        done += (size_t)n;
    }
    close(fd);
    out[n_bytes * 2] = '\0';
    return 0;
}

/* Create a fresh 0700 directory under base_dir (or /tmp if NULL/empty).
 * Fails on EEXIST and retries up to 8 times with random 8-byte hex suffixes,
 * so a pre-existing directory or symlink can never be adopted. */
int artery_bridge_private_dir(const char *base_dir, const char *prefix, char *out_path, size_t out_cap)
{
    if (prefix == NULL || prefix[0] == '\0' || out_path == NULL || out_cap == 0) {
        return -EINVAL;
    }
    if (strchr(prefix, '/') != NULL || strchr(prefix, '\\') != NULL || strstr(prefix, "..") != NULL) {
        return -EINVAL;
    }
    const char *base = (base_dir != NULL && base_dir[0] != '\0') ? base_dir : "/tmp";
    for (int attempt = 0; attempt < 8; attempt++) {
        char suffix[17];
        int rc = artery_bridge_random_hex(8, suffix, sizeof(suffix));
        if (rc != 0) {
            return rc;
        }
        int written = snprintf(out_path, out_cap, "%s/%s-%s", base, prefix, suffix);
        if (written < 0 || (size_t)written >= out_cap) {
            return -ENAMETOOLONG;
        }
        if (mkdir(out_path, 0700) == 0) {
            return 0;
        }
        if (errno == EEXIST) {
            continue;
        }
        return -errno;
    }
    return -EEXIST;
}

/* Maximum directory nesting descended into during tree removal. */
#define ARTERY_BRIDGE_REMOVE_MAX_DEPTH 128

typedef struct {
    DIR *dir;
    char *name; /* entry name relative to parent (NULL for root) */
} BridgeRemoveFrame;

/* Iteratively remove a directory tree using fd-relative *at syscalls without
 * following symlinks (O_NOFOLLOW | O_DIRECTORY) and without recursion or
 * unbounded path concatenation. Returns 0 on success, -errno on failure. */
int artery_bridge_remove_dir_all(const char *path)
{
    if (path == NULL || path[0] == '\0') {
        return -EINVAL;
    }

    BridgeRemoveFrame stack[ARTERY_BRIDGE_REMOVE_MAX_DEPTH];
    size_t depth = 0;
    int first_err = 0;

    int root_fd = open(path, O_RDONLY | O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC);
    if (root_fd < 0) {
        int saved = errno;
        if (saved == ENOENT) {
            return 0;
        }
        if (saved == ELOOP || saved == ENOTDIR) {
            if (unlinkat(AT_FDCWD, path, 0) == 0 || errno == ENOENT) {
                return 0;
            }
            return -errno;
        }
        return -saved;
    }
    DIR *root_dir = fdopendir(root_fd);
    if (root_dir == NULL) {
        int saved = errno;
        close(root_fd);
        return -saved;
    }
    stack[depth].dir = root_dir;
    stack[depth].name = NULL;
    depth = 1;

    while (depth > 0) {
        BridgeRemoveFrame *top = &stack[depth - 1];
        int pfd = dirfd(top->dir);
        if (pfd < 0) {
            if (first_err == 0) {
                first_err = -errno;
            }
            closedir(top->dir);
            free(top->name);
            depth--;
            continue;
        }

        errno = 0;
        struct dirent *ent = readdir(top->dir);
        if (ent == NULL) {
            if (errno != 0 && first_err == 0) {
                first_err = -errno;
            }
            closedir(top->dir);
            if (depth == 1) {
                if (unlinkat(AT_FDCWD, path, AT_REMOVEDIR) != 0 && errno != ENOENT && first_err == 0) {
                    first_err = -errno;
                }
                free(top->name);
                depth--;
            } else {
                int parent_fd = dirfd(stack[depth - 2].dir);
                int rc_unlink = parent_fd >= 0 ? unlinkat(parent_fd, top->name, AT_REMOVEDIR) : -1;
                int saved = (rc_unlink != 0) ? errno : 0;
                free(top->name);
                depth--;
                if (rc_unlink != 0 && saved != ENOENT && first_err == 0) {
                    first_err = -saved;
                }
            }
            continue;
        }

        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) {
            continue;
        }

        int cfd = openat(pfd, ent->d_name, O_RDONLY | O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC);
        if (cfd >= 0) {
            if (depth >= ARTERY_BRIDGE_REMOVE_MAX_DEPTH) {
                close(cfd);
                if (first_err == 0) {
                    first_err = -ELOOP;
                }
                continue;
            }
            DIR *cdir = fdopendir(cfd);
            if (cdir == NULL) {
                int saved = errno;
                close(cfd);
                if (first_err == 0) {
                    first_err = -saved;
                }
                continue;
            }
            char *name_copy = strdup(ent->d_name);
            if (name_copy == NULL) {
                closedir(cdir);
                if (first_err == 0) {
                    first_err = -ENOMEM;
                }
                continue;
            }
            stack[depth].dir = cdir;
            stack[depth].name = name_copy;
            depth++;
        } else {
            int open_err = errno;
            if (open_err == ENOENT) {
                continue;
            }
            if (open_err == ELOOP || open_err == ENOTDIR) {
                /* Non-directory or symlink: unlinkat(..., 0) never follows symlinks. */
                if (unlinkat(pfd, ent->d_name, 0) != 0 && errno != ENOENT && first_err == 0) {
                    first_err = -errno;
                }
            } else if (first_err == 0) {
                first_err = -open_err;
            }
        }
    }

    return first_err;
}
